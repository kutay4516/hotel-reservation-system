import amqp from "amqplib";
import { createClient } from "redis";
import { Meilisearch } from "meilisearch";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";

const connectionUrl = process.env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672";
const redis = createClient({ url: process.env.REDIS_URL || "redis://localhost:6379" });
const search = new Meilisearch({ host: process.env.MEILI_URL || "http://localhost:7700", apiKey: process.env.MEILI_MASTER_KEY || "local-development-key" });
const eventBridge = new EventBridgeClient({ region: process.env.AWS_REGION || "us-east-1" });
let hotelsIndex;
const hotelServiceUrl = process.env.HOTEL_SERVICE_URL || "http://hotel-service:8081";
const internalToken = process.env.INTERNAL_API_TOKEN || "local-hotel-internal-token";

async function invalidateSearch() {
  for await (const key of redis.scanIterator({ MATCH: "search:*", COUNT: 100 })) await redis.del(key);
}

async function hotelFromService(hotelId) {
  const response = await fetch(hotelServiceUrl + "/internal/hotels/" + encodeURIComponent(hotelId), { headers: { "x-internal-token": internalToken } });
  if (!response.ok) throw new Error("Hotel Service could not return hotel details for indexing");
  return response.json();
}

async function refreshHotelIndex(hotel) {
  if (!hotel?.hotelId) throw new Error("Hotel event must include hotelId");
  const prices = await fetch((process.env.RESERVATION_SERVICE_URL || "http://reservation-service:8082") + "/internal/hotels/" + encodeURIComponent(hotel.hotelId) + "/prices", { headers: { "x-internal-token": internalToken } });
  if (!prices.ok) throw new Error("Could not read current room prices");
  const priceRows = (await prices.json()).roomPrices || [];
  const startingPrice = priceRows.length ? Math.min(...priceRows.map((row) => Number(row.starting_price))) : 0;
  await hotelsIndex.addDocuments([{ id: hotel.hotelId, name: hotel.name, destination: hotel.destination, address: hotel.address, description: hotel.description, starRating: hotel.starRating, facilities: hotel.facilities || [], imageKeys: hotel.imageKeys || [], roomTypes: hotel.roomTypes || [], startingPrice, version: hotel.version }]);
}

async function handle(event) {
  if (!event?.id || !event?.type) throw new Error("Event must include id and type");
  if (await redis.exists("event:processed:" + event.id)) return;
  if (event.type === "HotelUpdated") {
    await refreshHotelIndex(event.data);
    await redis.del("hotel:" + event.data.hotelId);
    await invalidateSearch();
  } else if (event.type === "HotelDeleted") {
    await search.index("hotels").deleteDocument(event.data.hotelId);
    await redis.del("hotel:" + event.data.hotelId);
    await invalidateSearch();
  } else if (event.type === "ReservationCreated" || event.type === "ReservationCancelled" || event.type === "RoomAvailabilityChanged") {
    await invalidateSearch();
    // Reservation and availability events intentionally invalidate cached search results.
    // Availability is always confirmed against PostgreSQL before a booking is accepted.
    if (event.type === "ReservationCreated" && process.env.AWS_EVENTBRIDGE_ENABLED === "true") {
      const result = await eventBridge.send(new PutEventsCommand({ Entries: [{ Source: "hotel.reservation", DetailType: "ReservationCreated", Detail: JSON.stringify(event), EventBusName: "default" }] }));
      if (result.FailedEntryCount) throw new Error("EventBridge rejected reservation-created event");
    }
    if (event.type === "RoomAvailabilityChanged") await refreshHotelIndex(await hotelFromService(event.data.hotelId));
  } else {
    console.warn("No handler for event type", event.type);
  }
  await redis.set("event:processed:" + event.id, "1", { EX: 60 * 60 * 24 * 90 });
}

async function main() {
  await redis.connect();
  const connection = await amqp.connect(connectionUrl);
  const channel = await connection.createChannel();
  try { await search.createIndex("hotels", { primaryKey: "id" }); } catch (error) { if (!String(error.message).toLowerCase().includes("already exists")) throw error; }
  hotelsIndex = search.index("hotels");
  await hotelsIndex.updateSettings({ searchableAttributes: ["name", "destination", "description", "facilities", "roomTypes.name"], filterableAttributes: ["destination", "starRating", "facilities", "startingPrice"], sortableAttributes: ["startingPrice", "starRating", "name"] });
  await channel.assertExchange("hotel.events", "topic", { durable: true });
  await channel.assertExchange("reservation.events", "topic", { durable: true });
  await channel.assertQueue("hotel-search-index", { durable: true, deadLetterExchange: "hotel.events.dlx" });
  await channel.assertQueue("hotel-search-index.dlq", { durable: true });
  await channel.assertExchange("hotel.events.dlx", "topic", { durable: true });
  await channel.bindQueue("hotel-search-index", "hotel.events", "HotelUpdated");
  await channel.bindQueue("hotel-search-index", "hotel.events", "HotelDeleted");
  await channel.bindQueue("hotel-search-index", "reservation.events", "ReservationCreated");
  await channel.bindQueue("hotel-search-index", "reservation.events", "ReservationCancelled");
  await channel.bindQueue("hotel-search-index", "reservation.events", "RoomAvailabilityChanged");
  await channel.bindQueue("hotel-search-index.dlq", "hotel.events.dlx", "#");
  await channel.prefetch(1);
  console.log("Event worker ready; search index and cache invalidation queue is consuming.");
  await channel.consume("hotel-search-index", async (message) => {
    if (!message) return;
    try {
      await handle(JSON.parse(message.content.toString()));
      channel.ack(message);
    } catch (error) {
      console.error("Event processing failed", error.message);
      const attempts = Number(message.properties.headers?.["x-retry-count"] || 0);
      if (attempts < 3) {
        channel.publish(message.fields.exchange, message.fields.routingKey, message.content, { persistent: true, contentType: "application/json", headers: { "x-retry-count": attempts + 1 } });
        channel.ack(message);
      } else {
        channel.publish("hotel.events.dlx", message.fields.routingKey, message.content, { persistent: true, contentType: "application/json", headers: { "x-retry-count": attempts } });
        channel.ack(message);
      }
    }
  });
  const stop = async () => { await channel.close().catch(() => {}); await connection.close().catch(() => {}); await redis.quit().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
main().catch((error) => { console.error("Event worker startup failed", error); process.exit(1); });
