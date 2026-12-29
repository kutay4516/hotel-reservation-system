import crypto from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import { createClient } from "redis";
import amqp from "amqplib";
import { Meilisearch } from "meilisearch";
import { S3Client, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const app = express();
const port = Number(process.env.PORT || 8081);
const internalToken = process.env.INTERNAL_API_TOKEN;
const reservationServiceUrl = process.env.RESERVATION_SERVICE_URL || "http://localhost:8082";
const cache = createClient({ url: process.env.REDIS_URL || "redis://localhost:6379" });
const meili = new Meilisearch({
  host: process.env.MEILI_URL || "http://localhost:7700",
  apiKey: process.env.MEILI_MASTER_KEY || "local-development-key"
});
const s3 = new S3Client({ region: process.env.AWS_REGION || "us-east-1" });
const bucket = process.env.IMAGE_BUCKET || "";
let rabbitChannel;

if (!internalToken) throw new Error("INTERNAL_API_TOKEN is required");

const hotelSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  name: { type: String, required: true, trim: true },
  destination: { type: String, required: true, trim: true },
  address: { type: String, required: true },
  description: { type: String, required: true },
  starRating: { type: Number, required: true, min: 1, max: 5 },
  facilities: { type: [String], default: [] },
  imageKeys: { type: [String], default: [] },
  adminSubs: { type: [String], default: [] },
  roomTypes: {
    type: [{
      id: { type: String, required: true },
      name: { type: String, required: true },
      capacity: { type: Number, required: true, min: 1 },
      description: { type: String, default: "" }
    }],
    default: []
  },
  version: { type: Number, default: 1 }
}, { timestamps: true, versionKey: false });

hotelSchema.index({ destination: 1, name: 1 });
hotelSchema.index({ adminSubs: 1 });
const Hotel = mongoose.model("Hotel", hotelSchema);

const reviewSchema = new mongoose.Schema({
  hotelId: { type: String, required: true },
  customerSub: { type: String, required: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, required: true, maxlength: 1000 },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
reviewSchema.index({ hotelId: 1, createdAt: -1 });
reviewSchema.index({ hotelId: 1, customerSub: 1 }, { unique: true });
const Review = mongoose.model("Review", reviewSchema);

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

function internalOnly(req, res, next) {
  if (req.get("x-internal-token") !== internalToken) {
    return res.status(403).json({ error: { code: "FORBIDDEN", message: "Internal gateway token required." } });
  }
  req.auth = {
    sub: req.get("x-auth-sub") || "",
    groups: (req.get("x-auth-groups") || "").split(",").filter(Boolean),
    email: req.get("x-auth-email") || ""
  };
  next();
}
app.use(internalOnly);

function requireAdmin(req, res, next) {
  if (!req.auth.groups.includes("HOTEL_ADMIN")) {
    return res.status(403).json({ error: { code: "FORBIDDEN", message: "Hotel administrator role required." } });
  }
  next();
}

function ownsHotel(hotel, sub) {
  return Boolean(hotel && sub && hotel.adminSubs.includes(sub));
}

async function publishHotelUpdated(hotel) {
  const event = {
    id: crypto.randomUUID(),
    type: "HotelUpdated",
    occurredAt: new Date().toISOString(),
    data: {
      hotelId: hotel._id,
      name: hotel.name,
      destination: hotel.destination,
      address: hotel.address,
      description: hotel.description,
      starRating: hotel.starRating,
      facilities: hotel.facilities,
      imageKeys: hotel.imageKeys,
      roomTypes: hotel.roomTypes.map((room) => ({
        id: room.id, name: room.name, capacity: room.capacity, description: room.description
      })),
      version: hotel.version
    }
  };
  rabbitChannel.publish("hotel.events", "HotelUpdated", Buffer.from(JSON.stringify(event)), {
    persistent: true, contentType: "application/json", messageId: event.id
  });
  await rabbitChannel.waitForConfirms();
}

function validateHotel(body) {
  const problems = [];
  if (!body || typeof body !== "object") return ["A JSON object is required."];
  if (!String(body.name || "").trim()) problems.push("name is required.");
  if (!String(body.destination || "").trim()) problems.push("destination is required.");
  if (!String(body.address || "").trim()) problems.push("address is required.");
  if (!String(body.description || "").trim()) problems.push("description is required.");
  if (!Number.isInteger(Number(body.starRating)) || Number(body.starRating) < 1 || Number(body.starRating) > 5) {
    problems.push("starRating must be an integer from 1 to 5.");
  }
  if (body.facilities !== undefined && (!Array.isArray(body.facilities) || body.facilities.some((x) => typeof x !== "string"))) {
    problems.push("facilities must be an array of strings.");
  }
  if (body.roomTypes !== undefined && (!Array.isArray(body.roomTypes) || body.roomTypes.some((r) => !r.id || !r.name || !Number.isInteger(Number(r.capacity)) || Number(r.capacity) < 1))) {
    problems.push("each room type needs id, name and a positive integer capacity.");
  }
  return problems;
}

async function invalidateHotelCache(hotelId) {
  for await (const key of cache.scanIterator({ MATCH: "hotel:*" + hotelId + "*", COUNT: 100 })) {
    await cache.del(key);
  }
  for await (const key of cache.scanIterator({ MATCH: "search:*", COUNT: 100 })) {
    await cache.del(key);
  }
}

app.get("/health", async (_req, res) => {
  const meiliHealth = await meili.health().then(() => "ok").catch(() => "down");
  res.json({ service: "hotel-service", status: "ok", mongo: mongoose.connection.readyState === 1 ? "ok" : "down", redis: cache.isReady ? "ok" : "down", meilisearch: meiliHealth });
});

app.get("/api/v1/hotels", async (req, res) => {
  const page = Number(req.query.page || 1);
  const pageSize = Number(req.query.pageSize || 10);
  const guests = req.query.guests === undefined ? undefined : Number(req.query.guests);
  const rooms = Number(req.query.rooms || 1);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    return res.status(400).json({ error: { code: "INVALID_PAGINATION", message: "page and pageSize are out of range." } });
  }
  if ((guests !== undefined && (!Number.isInteger(guests) || guests < 1)) || !Number.isInteger(rooms) || rooms < 1) {
    return res.status(400).json({ error: { code: "INVALID_GUESTS", message: "guests and rooms must be positive integers." } });
  }
  if ((req.query.checkIn && !req.query.checkOut) || (!req.query.checkIn && req.query.checkOut)) {
    return res.status(400).json({ error: { code: "INVALID_DATES", message: "checkIn and checkOut must be provided together." } });
  }
  const validSearchDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value)) && !Number.isNaN(Date.parse(String(value) + "T00:00:00Z")) && new Date(String(value) + "T00:00:00Z").toISOString().slice(0, 10) === String(value);
  if (req.query.checkIn && (!validSearchDate(req.query.checkIn) || !validSearchDate(req.query.checkOut) || String(req.query.checkOut) <= String(req.query.checkIn))) {
    return res.status(400).json({ error: { code: "INVALID_DATES", message: "checkOut must be later than checkIn." } });
  }
  if (req.query.minStars !== undefined && (!Number.isInteger(Number(req.query.minStars)) || Number(req.query.minStars) < 1 || Number(req.query.minStars) > 5)) {
    return res.status(400).json({ error: { code: "INVALID_STARS", message: "minStars must be an integer from 1 to 5." } });
  }
  for (const key of ["minPrice", "maxPrice"]) {
    if (req.query[key] !== undefined && (!Number.isFinite(Number(req.query[key])) || Number(req.query[key]) < 0)) {
      return res.status(400).json({ error: { code: "INVALID_PRICE", message: "Price filters must be non-negative numbers." } });
    }
  }
  if (req.query.sort && !["price_asc", "price_desc", "rating_desc"].includes(req.query.sort)) {
    return res.status(400).json({ error: { code: "INVALID_SORT", message: "sort must be price_asc, price_desc or rating_desc." } });
  }

  const query = {
    q: String(req.query.q || ""),
    destination: String(req.query.destination || ""),
    minStars: req.query.minStars ? Number(req.query.minStars) : undefined,
    facility: String(req.query.facility || ""),
    minPrice: req.query.minPrice ? Number(req.query.minPrice) : undefined,
    maxPrice: req.query.maxPrice ? Number(req.query.maxPrice) : undefined,
    page,
    pageSize,
    sort: String(req.query.sort || ""),
    checkIn: String(req.query.checkIn || ""),
    checkOut: String(req.query.checkOut || ""),
    guests: guests || 1,
    rooms
  };
  const cacheKey = "search:" + crypto.createHash("sha256").update(JSON.stringify(query)).digest("hex");
  if (req.query.cache !== "off") {
    const cached = await cache.get(cacheKey);
    if (cached) {
      res.set("x-cache", "HIT");
      return res.json(JSON.parse(cached));
    }
  }
  res.set("x-cache", req.query.cache === "off" ? "BYPASS" : "MISS");

  try {
    const filters = [];
    const quoteFilterValue = (value) => String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    if (query.destination) filters.push('destination = "' + quoteFilterValue(query.destination) + '"');
    if (Number.isInteger(query.minStars)) filters.push("starRating >= " + query.minStars);
    if (query.facility) filters.push('facilities = "' + quoteFilterValue(query.facility) + '"');
    if (Number.isFinite(query.minPrice)) filters.push("startingPrice >= " + query.minPrice);
    if (Number.isFinite(query.maxPrice)) filters.push("startingPrice <= " + query.maxPrice);
    const sorts = [];
    if (query.sort === "price_asc") sorts.push("startingPrice:asc");
    if (query.sort === "price_desc") sorts.push("startingPrice:desc");
    if (query.sort === "rating_desc") sorts.push("starRating:desc");
    const result = await meili.index("hotels").search(query.q, {
      filter: filters.length ? filters : undefined,
      sort: sorts.length ? sorts : undefined,
      limit: pageSize,
      offset: (page - 1) * pageSize
    });
    let hits = result.hits.map((hotel) => ({
      ...hotel,
      capacityMatchedRoomTypeIds: (hotel.roomTypes || []).filter((room) => Number(room.capacity) * query.rooms >= query.guests).map((room) => room.id)
    })).filter((hotel) => hotel.capacityMatchedRoomTypeIds.length > 0);
    if (query.checkIn) {
      const checked = await Promise.all(hits.map(async (hotel) => {
        const response = await fetch(reservationServiceUrl + "/internal/availability/check", {
          method: "POST",
          headers: { "content-type": "application/json", "x-internal-token": internalToken },
          body: JSON.stringify({ hotelId: hotel.id, roomTypeIds: hotel.capacityMatchedRoomTypeIds, checkIn: query.checkIn, checkOut: query.checkOut, rooms: query.rooms, guests: query.guests })
        });
        if (!response.ok) throw new Error("Reservation availability check failed");
        return { hotel, availability: await response.json() };
      }));
      hits = checked.filter((entry) => entry.availability.available).map((entry) => ({ ...entry.hotel, availableRoomTypeIds: entry.availability.availableRoomTypeIds, startingPrice: entry.availability.startingPrice }));
    }
    const output = {
      page,
      pageSize,
      estimatedTotalHits: result.estimatedTotalHits,
      hits
    };
    if (req.query.cache !== "off") await cache.set(cacheKey, JSON.stringify(output), { EX: 30 });
    return res.json(output);
  } catch (error) {
    console.error("Hotel search failed", error.message);
    return res.status(503).json({ error: { code: "SEARCH_UNAVAILABLE", message: "Hotel search is temporarily unavailable." } });
  }
});

app.get("/api/v1/hotels/:hotelId", async (req, res) => {
  const cacheKey = "hotel:" + req.params.hotelId;
  const cached = await cache.get(cacheKey);
  if (cached) {
    res.set("x-cache", "HIT");
    return res.json(JSON.parse(cached));
  }
  const hotel = await Hotel.findById(req.params.hotelId).lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  res.set("x-cache", "MISS");
  await cache.set(cacheKey, JSON.stringify(hotel), { EX: 120 });
  res.json(hotel);
});

app.get("/api/v1/hotels/:hotelId/reviews", async (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(50, Math.max(1, Number(req.query.pageSize || 10)));
  const [items, total] = await Promise.all([
    Review.find({ hotelId: req.params.hotelId }).sort({ createdAt: -1 }).skip((page - 1) * pageSize).limit(pageSize).lean(),
    Review.countDocuments({ hotelId: req.params.hotelId })
  ]);
  res.json({ page, pageSize, total, items });
});

app.post("/api/v1/admin/hotels", requireAdmin, async (req, res) => {
  const problems = validateHotel(req.body);
  if (problems.length) return res.status(400).json({ error: { code: "VALIDATION_ERROR", details: problems } });
  const hotelId = "hotel-" + crypto.randomUUID();
  const roomTypes = (req.body.roomTypes || []).map((room) => ({
    id: hotelId + "-" + String(room.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) + "-" + crypto.randomBytes(3).toString("hex"),
    name: String(room.name).trim(), capacity: Number(room.capacity), description: String(room.description || "")
  }));
  const hotel = await Hotel.create({
    _id: hotelId,
    name: String(req.body.name).trim(), destination: String(req.body.destination).trim(),
    address: String(req.body.address).trim(), description: String(req.body.description).trim(),
    starRating: Number(req.body.starRating), facilities: req.body.facilities || [], imageKeys: [], roomTypes,
    adminSubs: [req.auth.sub], version: 1
  });
  try {
    await publishHotelUpdated(hotel);
  } catch (error) {
    console.error("HotelUpdated publish failed", { hotelId: hotel.id, message: error.message });
  }
  await invalidateHotelCache(hotel.id);
  res.status(201).json(hotel.toObject());
});

app.patch("/api/v1/admin/hotels/:hotelId", requireAdmin, async (req, res) => {
  const problems = validateHotel({ ...req.body, name: req.body.name || "present", destination: req.body.destination || "present", address: req.body.address || "present", description: req.body.description || "present", starRating: req.body.starRating ?? 3 });
  if (problems.length) return res.status(400).json({ error: { code: "VALIDATION_ERROR", details: problems } });
  const current = await Hotel.findById(req.params.hotelId);
  if (!current) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  if (!ownsHotel(current, req.auth.sub)) return res.status(403).json({ error: { code: "HOTEL_NOT_OWNED", message: "This administrator does not manage this hotel." } });
  const allowed = ["name", "destination", "address", "description", "starRating", "facilities", "roomTypes"];
  for (const field of allowed) if (req.body[field] !== undefined) current[field] = req.body[field];
  current.version += 1;
  await current.save();
  try {
    await publishHotelUpdated(current);
  } catch (error) {
    console.error("HotelUpdated publish failed", { hotelId: current.id, message: error.message });
  }
  await invalidateHotelCache(current.id);
  res.json(current.toObject());
});

app.post("/api/v1/hotels/:hotelId/reviews", async (req, res) => {
  if (!req.auth.sub || !req.auth.groups.includes("CUSTOMER")) {
    return res.status(403).json({ error: { code: "CUSTOMER_ROLE_REQUIRED", message: "A customer account is required." } });
  }
  const rating = Number(req.body.rating);
  const comment = String(req.body.comment || "").trim();
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || !comment || comment.length > 1000) {
    return res.status(400).json({ error: { code: "INVALID_REVIEW", message: "Use a rating from 1 to 5 and a comment up to 1000 characters." } });
  }
  const hotel = await Hotel.findById(req.params.hotelId).lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  const eligibleUrl = reservationServiceUrl + "/internal/reviews/eligible?hotelId=" + encodeURIComponent(hotel._id);
  const eligibility = await fetch(eligibleUrl, { headers: { "x-internal-token": internalToken, "x-auth-sub": req.auth.sub } });
  if (!eligibility.ok) return res.status(503).json({ error: { code: "ELIGIBILITY_CHECK_FAILED", message: "Could not verify review eligibility." } });
  if (!(await eligibility.json()).eligible) {
    return res.status(403).json({ error: { code: "REVIEW_NOT_ELIGIBLE", message: "A completed stay is required before reviewing a hotel." } });
  }
  try {
    const review = await Review.create({ hotelId: hotel._id, customerSub: req.auth.sub, rating, comment });
    res.status(201).json(review.toObject());
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ error: { code: "REVIEW_EXISTS", message: "This customer has already reviewed this hotel." } });
    throw error;
  }
});

app.post("/api/v1/admin/hotels/:hotelId/images/presign", requireAdmin, async (req, res) => {
  if (!bucket) return res.status(503).json({ error: { code: "IMAGE_STORAGE_NOT_CONFIGURED", message: "S3 image storage is not configured." } });
  const hotel = await Hotel.findById(req.params.hotelId);
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  if (!ownsHotel(hotel, req.auth.sub)) return res.status(403).json({ error: { code: "HOTEL_NOT_OWNED", message: "This administrator does not manage this hotel." } });
  const contentType = String(req.body.contentType || "");
  if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {
    return res.status(400).json({ error: { code: "INVALID_IMAGE_TYPE", message: "Only JPEG, PNG and WebP are accepted." } });
  }
  const fileName = String(req.body.fileName || "image").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  const key = "hotels/" + hotel._id + "/" + crypto.randomUUID() + "-" + fileName;
  const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType });
  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 900 });
  res.json({ uploadUrl, key, expiresInSeconds: 900 });
});

app.post("/api/v1/admin/hotels/:hotelId/images/complete", requireAdmin, async (req, res) => {
  const hotel = await Hotel.findById(req.params.hotelId);
  const key = String(req.body.key || "");
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  if (!ownsHotel(hotel, req.auth.sub)) return res.status(403).json({ error: { code: "HOTEL_NOT_OWNED", message: "This administrator does not manage this hotel." } });
  if (!key.startsWith("hotels/" + hotel._id + "/")) return res.status(400).json({ error: { code: "INVALID_IMAGE_KEY", message: "Image key does not belong to this hotel." } });
  try { await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })); }
  catch { return res.status(400).json({ error: { code: "IMAGE_NOT_UPLOADED", message: "Upload the image to the signed URL before completing it." } }); }
  hotel.imageKeys = [...new Set([...(hotel.imageKeys || []), key])];
  hotel.version += 1;
  await hotel.save();
  try { await publishHotelUpdated(hotel); } catch (error) { console.error("HotelUpdated publish failed", error.message); }
  await invalidateHotelCache(hotel._id);
  res.status(200).json({ imageKeys: hotel.imageKeys });
});

app.get("/api/v1/hotels/:hotelId/images", async (req, res) => {
  if (!bucket) return res.status(503).json({ error: { code: "IMAGE_STORAGE_NOT_CONFIGURED", message: "S3 image storage is not configured." } });
  const hotel = await Hotel.findById(req.params.hotelId).select("_id imageKeys").lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  const images = await Promise.all((hotel.imageKeys || []).map(async (key) => ({ key, url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 900 }) })));
  res.json({ images });
});

app.get("/api/v1/hotels/:hotelId/images/primary", async (req, res) => {
  if (!bucket) return res.status(503).json({ error: { code: "IMAGE_STORAGE_NOT_CONFIGURED", message: "S3 image storage is not configured." } });
  const hotel = await Hotel.findById(req.params.hotelId).select("imageKeys").lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND", message: "Hotel not found." } });
  if (!hotel.imageKeys?.length) return res.status(404).json({ error: { code: "IMAGE_NOT_FOUND", message: "No hotel image is available." } });
  res.redirect(302, await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: hotel.imageKeys[0] }), { expiresIn: 900 }));
});

app.get("/internal/hotels/:hotelId", async (req, res) => {
  const hotel = await Hotel.findById(req.params.hotelId).lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND" } });
  res.json({
    hotelId: hotel._id, name: hotel.name, destination: hotel.destination, address: hotel.address,
    description: hotel.description, starRating: hotel.starRating, facilities: hotel.facilities || [],
    imageKeys: hotel.imageKeys || [], roomTypes: hotel.roomTypes || [], version: hotel.version
  });
});

app.get("/internal/hotels/:hotelId/admins/:sub", async (req, res) => {
  const hotel = await Hotel.findById(req.params.hotelId).select("_id adminSubs").lean();
  if (!hotel) return res.status(404).json({ authorized: false });
  res.json({ authorized: hotel.adminSubs.includes(req.params.sub) });
});

app.get("/internal/hotels/:hotelId/room-types/:roomTypeId", async (req, res) => {
  const hotel = await Hotel.findById(req.params.hotelId).lean();
  if (!hotel) return res.status(404).json({ error: { code: "HOTEL_NOT_FOUND" } });
  const roomType = hotel.roomTypes.find((room) => room.id === req.params.roomTypeId);
  if (!roomType) return res.status(404).json({ error: { code: "ROOM_TYPE_NOT_FOUND" } });
  res.json({ hotelId: hotel._id, ...roomType });
});

app.use((error, _req, res, _next) => {
  console.error("Hotel service request failed", error.message);
  res.status(500).json({ error: { code: "HOTEL_SERVICE_ERROR", message: "The hotel request could not be completed." } });
});

async function start() {
  await mongoose.connect(process.env.MONGODB_URI || "mongodb://localhost:27017/hotels");
  await mongoose.connection.collection("hotels").createIndex({ destination: 1, name: 1 });
  await cache.connect();
  const connection = await amqp.connect(process.env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672");
  rabbitChannel = await connection.createConfirmChannel();
  await rabbitChannel.assertExchange("hotel.events", "topic", { durable: true });
  app.listen(port, () => console.log("Hotel Service listening on " + port));
}

start().catch((error) => {
  console.error("Hotel Service startup failed", error);
  process.exit(1);
});
