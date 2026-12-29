import http from "k6/http";
import { check, sleep } from "k6";
const config = JSON.parse(open("./write-config.json"));

const base = __ENV.API_BASE_URL || "http://localhost:8080";
export const options = {
  scenarios: {
    reservation_load: {
      executor: "ramping-arrival-rate",
      startRate: Number(__ENV.START_RATE || 2),
      timeUnit: "1s",
      preAllocatedVUs: 10,
      maxVUs: Number(__ENV.MAX_VUS || 80),
      stages: [{ target: Number(__ENV.TARGET_RATE || 20), duration: "2m" }, { target: Number(__ENV.TARGET_RATE || 20), duration: "3m" }, { target: 0, duration: "30s" }]
    }
  },
  thresholds: { http_req_failed: ["rate<0.02"], http_req_duration: ["p(95)<1500"] }
};

export default function () {
  const dayOffset = (__VU + __ITER) % 29;
  const checkIn = new Date(config.dateFrom + "T00:00:00Z");
  checkIn.setUTCDate(checkIn.getUTCDate() + dayOffset);
  const checkOut = new Date(checkIn);
  checkOut.setUTCDate(checkOut.getUTCDate() + 1);
  const response = http.post(`${base}/api/v1/reservations`, JSON.stringify({ hotelId: config.hotelId, roomTypeId: config.roomTypeId, checkIn: checkIn.toISOString().slice(0, 10), checkOut: checkOut.toISOString().slice(0, 10), rooms: 1, guests: 1 }), {
    headers: { "Content-Type": "application/json", "x-dev-sub": `performance-customer-${__VU}`, "x-dev-groups": "CUSTOMER", "Idempotency-Key": `${__VU}-${__ITER}-${Math.random()}` }
  });
  check(response, { "reservation accepted": (r) => r.status === 201 });
  sleep(0.1);
}
