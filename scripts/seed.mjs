import mongoose from "mongoose";
import pg from "pg";
import crypto from "node:crypto";
import amqp from "amqplib";

const { Pool } = pg;
const hotels = [
  {
    _id: "hotel-bosphorus-view",
    name: "Bosphorus View Hotel",
    destination: "Istanbul",
    address: "Besiktas, Istanbul",
    description: "A small demo hotel near the Bosphorus waterfront.",
    starRating: 4,
    facilities: ["wifi", "restaurant", "sea-view"],
    imageKeys: [],
    adminSubs: [process.env.DEMO_ADMIN_SUB || "local-admin-1"],
    roomTypes: [
      { id: "room-bosphorus-standard", name: "Standard Room", capacity: 2, description: "One double bed." },
      { id: "room-bosphorus-family", name: "Family Room", capacity: 4, description: "Two beds with extra space." }
    ]
  },
  {
    _id: "hotel-cappadocia-stone",
    name: "Cappadocia Stone House",
    destination: "Nevsehir",
    address: "Goreme, Nevsehir",
    description: "A fictional cave-style stay for reservation testing.",
    starRating: 5,
    facilities: ["wifi", "breakfast", "pool"],
    imageKeys: [],
    adminSubs: [process.env.DEMO_ADMIN_SUB || "local-admin-1"],
    roomTypes: [
      { id: "room-cappadocia-queen", name: "Queen Cave Room", capacity: 2, description: "A quiet room for two guests." }
    ]
  },
  {
    _id: "hotel-aegean-garden",
    name: "Aegean Garden Inn",
    destination: "Izmir",
    address: "Alsancak, Izmir",
    description: "A fictional city hotel with garden facilities.",
    starRating: 3,
    facilities: ["wifi", "garden", "parking"],
    imageKeys: [],
    adminSubs: [process.env.DEMO_ADMIN_SUB || "local-admin-1"],
    roomTypes: [
      { id: "room-aegean-twin", name: "Twin Room", capacity: 2, description: "Two single beds." }
    ]
  }
];

const hotelConn = await mongoose.createConnection(process.env.MONGODB_URI || "mongodb://localhost:27017/hotels").asPromise();
const hotelCollection = hotelConn.collection("hotels");
for (const hotel of hotels) {
  await hotelCollection.replaceOne({ _id: hotel._id }, { ...hotel, updatedAt: new Date(), version: 1 }, { upsert: true });
}
await hotelConn.collection("reviews").createIndex({ hotelId: 1, createdAt: -1 });
await hotelConn.collection("reviews").createIndex({ hotelId: 1, customerSub: 1 }, { unique: true });

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || "postgres://hotel_app:local-only-change-this@localhost:5432/hotel_reservations"
});
const inventory = [
  ["room-bosphorus-standard", "hotel-bosphorus-view", 24.00, 24],
  ["room-bosphorus-family", "hotel-bosphorus-view", 42.00, 8],
  ["room-cappadocia-queen", "hotel-cappadocia-stone", 35.00, 12],
  ["room-aegean-twin", "hotel-aegean-garden", 18.00, 18]
];
const client = await pool.connect();
try {
  await client.query("BEGIN");
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() + 1);
  for (const [roomTypeId, hotelId, price, count] of inventory) {
    for (let i = 0; i < 365; i += 1) {
      const day = new Date(start);
      day.setUTCDate(day.getUTCDate() + i);
      await client.query(
        "INSERT INTO room_inventory (room_type_id, hotel_id, inventory_date, total_rooms, reserved_rooms, available_rooms, nightly_price) " +
        "VALUES ($1, $2, $3, $4, 0, $4, $5) ON CONFLICT (room_type_id, inventory_date) DO NOTHING",
        [roomTypeId, hotelId, day.toISOString().slice(0, 10), count, price]
      );
    }
  }
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
  await hotelConn.close();
}
const broker = await amqp.connect(process.env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672");
const eventChannel = await broker.createConfirmChannel();
await eventChannel.assertExchange("hotel.events", "topic", { durable: true });
for (const hotel of hotels) {
  const event = { id: crypto.randomUUID(), type: "HotelUpdated", occurredAt: new Date().toISOString(), data: {
    hotelId: hotel._id, name: hotel.name, destination: hotel.destination, address: hotel.address,
    description: hotel.description, starRating: hotel.starRating, facilities: hotel.facilities,
    imageKeys: hotel.imageKeys, roomTypes: hotel.roomTypes, version: 1
  } };
  eventChannel.publish("hotel.events", "HotelUpdated", Buffer.from(JSON.stringify(event)), { persistent: true, contentType: "application/json", messageId: event.id });
}
await eventChannel.waitForConfirms();
await eventChannel.close();
await broker.close();
console.log("Seeded " + hotels.length + " hotels and 365 nights of inventory for " + inventory.length + " room types; search indexing events were published.");
