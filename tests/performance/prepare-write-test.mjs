import fs from "node:fs/promises";

const base = process.env.API_BASE_URL || "http://localhost:8080";
const identity = { "content-type": "application/json", "x-dev-sub": "performance-admin", "x-dev-groups": "HOTEL_ADMIN" };
async function call(path, options = {}) {
  const response = await fetch(base + path, { ...options, headers: { ...identity, ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(path + " failed: " + response.status + " " + JSON.stringify(body));
  return body;
}
const hotel = await call("/api/v1/admin/hotels", { method: "POST", body: JSON.stringify({
  name: "Performance Test Lodge", destination: "Load Test", address: "Local test dataset", description: "Disposable load-test hotel.",
  starRating: 3, facilities: ["wifi"], roomTypes: [{ id: "ignored", name: "Performance room", capacity: 2 }]
}) });
const start = new Date();
start.setUTCHours(0, 0, 0, 0);
start.setUTCDate(start.getUTCDate() + 1);
const end = new Date(start);
end.setUTCDate(end.getUTCDate() + 30);
const dateFrom = start.toISOString().slice(0, 10);
const dateTo = end.toISOString().slice(0, 10);
const room = hotel.roomTypes[0];
await call("/api/v1/admin/inventory", { method: "PUT", body: JSON.stringify({ hotelId: hotel._id || hotel.id, roomTypeId: room.id, dateFrom, dateTo, totalRooms: 1000, nightlyPrice: 100 }) });
await fs.writeFile(new URL("./write-config.json", import.meta.url), JSON.stringify({ hotelId: hotel._id || hotel.id, roomTypeId: room.id, dateFrom }, null, 2) + "\n");
console.log("Prepared a disposable 30-day reservation load-test hotel.");
