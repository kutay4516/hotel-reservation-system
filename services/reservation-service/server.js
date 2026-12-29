import crypto from "node:crypto";
import express from "express";
import pg from "pg";
import amqp from "amqplib";
import { calculatePrice, dateRange, isCancellationAllowed } from "./domain.js";

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 8082);
const internalToken = process.env.INTERNAL_API_TOKEN;
const hotelServiceUrl = process.env.HOTEL_SERVICE_URL || "http://localhost:8081";
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
let rabbitChannel;
let publishing = false;

if (!internalToken) throw new Error("INTERNAL_API_TOKEN is required");

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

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
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));
app.use(internalOnly);

function requireCustomer(req, _res, next) {
  if (!req.auth.sub || !req.auth.groups.includes("CUSTOMER")) {
    return next(new ApiError(403, "CUSTOMER_ROLE_REQUIRED", "A customer account is required."));
  }
  next();
}
function requireAdmin(req, _res, next) {
  if (!req.auth.sub || !req.auth.groups.includes("HOTEL_ADMIN")) {
    return next(new ApiError(403, "HOTEL_ADMIN_REQUIRED", "Hotel administrator role required."));
  }
  next();
}

async function hotelRoom(hotelId, roomTypeId) {
  const response = await fetch(
    hotelServiceUrl + "/internal/hotels/" + encodeURIComponent(hotelId) + "/room-types/" + encodeURIComponent(roomTypeId),
    { headers: { "x-internal-token": internalToken }, signal: AbortSignal.timeout(5000) }
  );
  if (response.status === 404) throw new ApiError(404, "ROOM_NOT_FOUND", "Hotel or room type was not found.");
  if (!response.ok) throw new ApiError(503, "HOTEL_SERVICE_UNAVAILABLE", "Could not verify hotel room details.");
  return response.json();
}

async function adminOwnsHotel(hotelId, sub) {
  const response = await fetch(
    hotelServiceUrl + "/internal/hotels/" + encodeURIComponent(hotelId) + "/admins/" + encodeURIComponent(sub),
    { headers: { "x-internal-token": internalToken }, signal: AbortSignal.timeout(5000) }
  );
  if (!response.ok) throw new ApiError(503, "HOTEL_SERVICE_UNAVAILABLE", "Could not verify hotel ownership.");
  return (await response.json()).authorized === true;
}

async function enqueueOutbox(client, type, payload) {
  const id = crypto.randomUUID();
  await client.query(
    "INSERT INTO outbox_events (id, event_type, payload) VALUES ($1, $2, $3::jsonb)",
    [id, type, JSON.stringify({ id, type, occurredAt: new Date().toISOString(), data: payload })]
  );
}

function sendConfirmed(channel, exchange, routingKey, content, id) {
  return new Promise((resolve, reject) => {
    channel.publish(exchange, routingKey, Buffer.from(JSON.stringify(content)), {
      persistent: true, contentType: "application/json", messageId: id
    }, (error) => error ? reject(error) : resolve());
  });
}

async function flushOutbox() {
  if (publishing || !rabbitChannel) return;
  publishing = true;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query(
      "SELECT id, event_type, payload FROM outbox_events WHERE published_at IS NULL ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 20"
    );
    for (const row of pending.rows) {
      try {
        await sendConfirmed(rabbitChannel, "reservation.events", row.event_type, row.payload, row.id);
        await client.query("UPDATE outbox_events SET published_at = now() WHERE id = $1", [row.id]);
      } catch (error) {
        await client.query("UPDATE outbox_events SET attempts = attempts + 1 WHERE id = $1", [row.id]);
        console.error("Outbox publish failed; event remains pending", { eventId: row.id, message: error.message });
        break;
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Outbox dispatch failed", error.message);
  } finally {
    client.release();
    publishing = false;
  }
}

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ service: "reservation-service", status: "ok", postgres: "ok", rabbitmq: rabbitChannel ? "ok" : "down" });
  } catch {
    res.status(503).json({ service: "reservation-service", status: "degraded" });
  }
});

app.get("/api/v1/reservations", requireCustomer, async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT id, reservation_ref, hotel_id, room_type_id, check_in, check_out, rooms, guests, subtotal, discount_amount, total_amount, status, created_at, cancelled_at " +
      "FROM reservations WHERE customer_sub = $1 ORDER BY created_at DESC LIMIT 100",
      [req.auth.sub]
    );
    res.json({ items: result.rows });
  } catch (error) { next(error); }
});

app.post("/api/v1/reservations", requireCustomer, async (req, res, next) => {
  const idempotencyKey = String(req.get("idempotency-key") || "").trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return res.status(400).json({ error: { code: "IDEMPOTENCY_KEY_REQUIRED", message: "Provide an Idempotency-Key of 8 to 128 characters." } });
  }
  const { hotelId, roomTypeId } = req.body || {};
  const rooms = Number(req.body?.rooms);
  const guests = Number(req.body?.guests);
  let dates;
  try {
    const parsed = dateRange(req.body?.checkIn, req.body?.checkOut);
    if (!parsed.ok) throw new ApiError(400, parsed.code, parsed.code === "STAY_TOO_LONG" ? "A demo reservation can be at most 30 nights." : "Use valid YYYY-MM-DD dates with checkOut after checkIn.");
    dates = parsed.dates;
    if (!hotelId || !roomTypeId || !Number.isInteger(rooms) || rooms < 1 || rooms > 5 ||
        !Number.isInteger(guests) || guests < 1 || guests > rooms * 8) {
      throw new ApiError(400, "INVALID_RESERVATION", "Hotel, room, dates, rooms and guests must be valid.");
    }
    const roomType = await hotelRoom(hotelId, roomTypeId);
    if (guests > Number(roomType.capacity) * rooms) {
      throw new ApiError(400, "ROOM_CAPACITY_EXCEEDED", "The selected room capacity is too small for this group.");
    }
  } catch (error) { return next(error); }

  const sameRequest = (reservation) => reservation.customer_sub === req.auth.sub && reservation.hotel_id === hotelId && reservation.room_type_id === roomTypeId &&
    String(reservation.check_in).slice(0, 10) === req.body.checkIn && String(reservation.check_out).slice(0, 10) === req.body.checkOut &&
    Number(reservation.rooms) === rooms && Number(reservation.guests) === guests;
  const existing = await pool.query("SELECT * FROM reservations WHERE idempotency_key = $1", [idempotencyKey]);
  if (existing.rowCount) {
    if (!sameRequest(existing.rows[0])) throw new ApiError(409, "IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used for a different request.");
    return res.status(200).json({ reservation: existing.rows[0], idempotentReplay: true });
  }

  const client = await pool.connect();
  let reservation;
  try {
    await client.query("BEGIN");
    const rows = await client.query(
      "SELECT inventory_date, available_rooms, nightly_price FROM room_inventory " +
      "WHERE hotel_id = $1 AND room_type_id = $2 AND inventory_date >= $3 AND inventory_date < $4 " +
      "ORDER BY inventory_date FOR UPDATE",
      [hotelId, roomTypeId, req.body.checkIn, req.body.checkOut]
    );
    if (rows.rowCount !== dates.length) {
      throw new ApiError(409, "INVENTORY_NOT_CONFIGURED", "Room inventory is not available for every requested night.");
    }
    if (rows.rows.some((row) => row.available_rooms < rooms)) {
      throw new ApiError(409, "ROOMS_UNAVAILABLE", "There are not enough rooms for every requested night.");
    }

    const { subtotalCents, discountCents, totalCents } = calculatePrice(rows.rows.map((row) => Number(row.nightly_price)), rooms);
    const id = crypto.randomUUID();
    const reservationRef = "HR-" + crypto.randomBytes(5).toString("hex").toUpperCase();
    const created = await client.query(
      "INSERT INTO reservations (id, reservation_ref, idempotency_key, customer_sub, hotel_id, room_type_id, check_in, check_out, rooms, guests, subtotal, discount_amount, total_amount, nightly_price_snapshot, status) " +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,'CONFIRMED') RETURNING *",
      [id, reservationRef, idempotencyKey, req.auth.sub, hotelId, roomTypeId, req.body.checkIn, req.body.checkOut, rooms, guests,
        (subtotalCents / 100).toFixed(2), (discountCents / 100).toFixed(2), (totalCents / 100).toFixed(2),
        JSON.stringify(rows.rows.map((row) => ({ date: String(row.inventory_date).slice(0, 10), nightlyPrice: String(row.nightly_price), rooms })))]
    );
    reservation = created.rows[0];
    await client.query(
      "UPDATE room_inventory SET available_rooms = available_rooms - $1, reserved_rooms = reserved_rooms + $1 WHERE hotel_id = $2 AND room_type_id = $3 AND inventory_date >= $4 AND inventory_date < $5",
      [rooms, hotelId, roomTypeId, req.body.checkIn, req.body.checkOut]
    );
    await enqueueOutbox(client, "ReservationCreated", {
      reservationId: id, reservationRef, customerSub: req.auth.sub, hotelId, roomTypeId,
      checkIn: req.body.checkIn, checkOut: req.body.checkOut, rooms, totalAmount: reservation.total_amount
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      const replay = await pool.query("SELECT * FROM reservations WHERE idempotency_key = $1", [idempotencyKey]);
      if (replay.rowCount && sameRequest(replay.rows[0])) return res.status(200).json({ reservation: replay.rows[0], idempotentReplay: true });
      if (replay.rowCount) return next(new ApiError(409, "IDEMPOTENCY_KEY_REUSED", "This idempotency key was already used for a different request."));
    }
    return next(error);
  } finally {
    client.release();
  }
  void flushOutbox();
  res.status(201).json({ reservation, idempotentReplay: false });
});

app.post("/api/v1/reservations/:reservationId/cancel", requireCustomer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT * FROM reservations WHERE id = $1 FOR UPDATE", [req.params.reservationId]);
    if (!found.rowCount) throw new ApiError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
    const reservation = found.rows[0];
    if (reservation.customer_sub !== req.auth.sub) throw new ApiError(403, "RESERVATION_NOT_OWNED", "This reservation belongs to another customer.");
    if (reservation.status === "CANCELLED") {
      await client.query("COMMIT");
      return res.json({ reservation, alreadyCancelled: true });
    }
    if (!isCancellationAllowed(reservation.check_in)) throw new ApiError(409, "CANCELLATION_WINDOW_CLOSED", "Reservations must be cancelled at least 24 hours before check-in.");
    const updated = await client.query(
      "UPDATE reservations SET status = 'CANCELLED', cancelled_at = now() WHERE id = $1 RETURNING *",
      [reservation.id]
    );
    await client.query(
      "UPDATE room_inventory SET available_rooms = available_rooms + $1, reserved_rooms = reserved_rooms - $1 WHERE hotel_id = $2 AND room_type_id = $3 AND inventory_date >= $4 AND inventory_date < $5",
      [reservation.rooms, reservation.hotel_id, reservation.room_type_id, reservation.check_in, reservation.check_out]
    );
    await enqueueOutbox(client, "ReservationCancelled", {
      reservationId: reservation.id, reservationRef: reservation.reservation_ref,
      customerSub: reservation.customer_sub, hotelId: reservation.hotel_id,
      roomTypeId: reservation.room_type_id, checkIn: reservation.check_in,
      checkOut: reservation.check_out, rooms: reservation.rooms
    });
    await client.query("COMMIT");
    void flushOutbox();
    res.json({ reservation: updated.rows[0], alreadyCancelled: false });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.get("/api/v1/admin/reservations", requireAdmin, async (req, res, next) => {
  try {
    const hotelId = String(req.query.hotelId || "");
    if (!hotelId) throw new ApiError(400, "HOTEL_ID_REQUIRED", "hotelId is required.");
    if (!(await adminOwnsHotel(hotelId, req.auth.sub))) throw new ApiError(403, "HOTEL_NOT_OWNED", "This administrator does not manage the hotel.");
    const result = await pool.query(
      "SELECT reservation_ref, customer_sub, room_type_id, check_in, check_out, rooms, guests, total_amount, status, created_at " +
      "FROM reservations WHERE hotel_id = $1 ORDER BY created_at DESC LIMIT 100",
      [hotelId]
    );
    res.json({ items: result.rows });
  } catch (error) { next(error); }
});

app.put("/api/v1/admin/inventory", requireAdmin, async (req, res, next) => {
  const { hotelId, roomTypeId, dateFrom, dateTo } = req.body || {};
  const totalRooms = Number(req.body?.totalRooms);
  const nightlyPrice = Number(req.body?.nightlyPrice);
  let dates;
  try {
    const parsed = dateRange(dateFrom, dateTo);
    if (!parsed.ok) throw new ApiError(400, parsed.code, parsed.code === "STAY_TOO_LONG" ? "Inventory updates are limited to 30 days at a time." : "Use valid YYYY-MM-DD dates with dateTo after dateFrom.");
    dates = parsed.dates;
    if (!hotelId || !roomTypeId || !Number.isInteger(totalRooms) || totalRooms < 0 || totalRooms > 1000 ||
        !Number.isFinite(nightlyPrice) || nightlyPrice < 0) {
      throw new ApiError(400, "INVALID_INVENTORY", "Hotel, room type, date range, room count and price are required.");
    }
    await hotelRoom(hotelId, roomTypeId);
    if (!(await adminOwnsHotel(hotelId, req.auth.sub))) {
      throw new ApiError(403, "HOTEL_NOT_OWNED", "This administrator does not manage the hotel.");
    }
  } catch (error) { return next(error); }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const day of dates) {
      const result = await client.query(
        "INSERT INTO room_inventory (room_type_id, hotel_id, inventory_date, total_rooms, reserved_rooms, available_rooms, nightly_price) VALUES ($1,$2,$3,$4,0,$4,$5) " +
        "ON CONFLICT (room_type_id, inventory_date) DO UPDATE SET total_rooms = EXCLUDED.total_rooms, available_rooms = EXCLUDED.total_rooms - room_inventory.reserved_rooms, nightly_price = EXCLUDED.nightly_price " +
        "WHERE room_inventory.reserved_rooms <= EXCLUDED.total_rooms",
        [roomTypeId, hotelId, day, totalRooms, nightlyPrice.toFixed(2)]
      );
      if (result.rowCount === 0) throw new ApiError(409, "TOTAL_BELOW_RESERVED", "Total room count cannot be lower than rooms already reserved.");
    }
    await enqueueOutbox(client, "RoomAvailabilityChanged", { hotelId, roomTypeId, dateFrom, dateTo, totalRooms, nightlyPrice });
    await client.query("COMMIT");
    void flushOutbox();
    res.json({ hotelId, roomTypeId, dateFrom, dateTo, totalRooms, nightlyPrice });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally { client.release(); }
});

app.post("/internal/availability/check", async (req, res, next) => {
  try {
    const { hotelId, roomTypeIds, rooms } = req.body || {};
    const parsed = dateRange(req.body?.checkIn, req.body?.checkOut);
    if (!parsed.ok) throw new ApiError(400, parsed.code, "Use valid YYYY-MM-DD dates with checkOut after checkIn.");
    const dates = parsed.dates;
    if (!hotelId || !Array.isArray(roomTypeIds) || !Number.isInteger(Number(rooms)) || Number(rooms) < 1) {
      throw new ApiError(400, "INVALID_AVAILABILITY_QUERY", "Hotel, room types and room count are required.");
    }
    if (roomTypeIds.length === 0) return res.json({ available: false, roomTypeIds: [], startingPrice: null });
    const result = await pool.query(
      "SELECT room_type_id, inventory_date, available_rooms, nightly_price FROM room_inventory " +
      "WHERE hotel_id = $1 AND room_type_id = ANY($2::text[]) AND inventory_date >= $3 AND inventory_date < $4",
      [hotelId, roomTypeIds, dates[0], req.body.checkOut]
    );
    const byRoom = new Map();
    for (const row of result.rows) {
      if (!byRoom.has(row.room_type_id)) byRoom.set(row.room_type_id, []);
      byRoom.get(row.room_type_id).push(row);
    }
    const availableRoomTypeIds = [];
    let startingPrice = null;
    for (const roomTypeId of roomTypeIds) {
      const roomRows = byRoom.get(roomTypeId) || [];
      if (roomRows.length === dates.length && roomRows.every((row) => row.available_rooms >= Number(rooms))) {
        availableRoomTypeIds.push(roomTypeId);
        const min = Math.min(...roomRows.map((row) => Number(row.nightly_price)));
        startingPrice = startingPrice === null ? min : Math.min(startingPrice, min);
      }
    }
    res.json({ available: availableRoomTypeIds.length > 0, availableRoomTypeIds, startingPrice });
  } catch (error) { next(error); }
});

app.get("/internal/hotels/:hotelId/prices", async (req, res, next) => {
  try {
    const result = await pool.query(
      "SELECT room_type_id, MIN(nightly_price) AS starting_price FROM room_inventory WHERE hotel_id = $1 AND inventory_date >= CURRENT_DATE GROUP BY room_type_id",
      [req.params.hotelId]
    );
    res.json({ hotelId: req.params.hotelId, roomPrices: result.rows });
  } catch (error) { next(error); }
});

app.get("/internal/reviews/eligible", async (req, res, next) => {
  try {
    const sub = req.get("x-auth-sub") || "";
    if (!sub || !req.query.hotelId) throw new ApiError(400, "REVIEW_CHECK_INVALID", "Customer and hotel are required.");
    const result = await pool.query(
      "SELECT 1 FROM reservations WHERE customer_sub = $1 AND hotel_id = $2 AND status = 'CONFIRMED' AND check_out <= CURRENT_DATE LIMIT 1",
      [sub, req.query.hotelId]
    );
    res.json({ eligible: result.rowCount > 0 });
  } catch (error) { next(error); }
});

app.get("/internal/reports/occupancy", async (req, res, next) => {
  try {
    const periodDays = Math.min(90, Math.max(1, Number(req.query.periodDays || 30)));
    const result = await pool.query(
      "SELECT COUNT(*) FILTER (WHERE status = 'CONFIRMED')::int AS confirmed, " +
      "COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled, " +
      "COALESCE(SUM(total_amount) FILTER (WHERE status = 'CONFIRMED'), 0)::numeric(12,2) AS revenue " +
      "FROM reservations WHERE created_at >= now() - ($1::text || ' days')::interval",
      [periodDays]
    );
    res.json({
      periodDays,
      totalReservations: Number(result.rows[0].confirmed) + Number(result.rows[0].cancelled),
      confirmedReservations: Number(result.rows[0].confirmed),
      cancelledReservations: Number(result.rows[0].cancelled),
      revenue: String(result.rows[0].revenue),
      generatedAt: new Date().toISOString()
    });
  } catch (error) { next(error); }
});

app.use((error, _req, res, _next) => {
  const status = Number(error.status || 500);
  const code = error.code || "RESERVATION_SERVICE_ERROR";
  if (status >= 500) console.error("Reservation service error", error.message);
  res.status(status).json({ error: { code, message: status >= 500 ? "The reservation request could not be completed." : error.message } });
});

async function start() {
  await pool.query("SELECT 1");
  const connection = await amqp.connect(process.env.RABBITMQ_URL || "amqp://guest:guest@localhost:5672");
  rabbitChannel = await connection.createConfirmChannel();
  await rabbitChannel.assertExchange("reservation.events", "topic", { durable: true });
  setInterval(() => void flushOutbox(), 2000).unref();
  app.listen(port, () => console.log("Reservation Service listening on " + port));
}
start().catch((error) => {
  console.error("Reservation Service startup failed", error);
  process.exit(1);
});
