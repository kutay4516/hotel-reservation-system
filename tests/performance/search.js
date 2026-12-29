import http from "k6/http";
import { check, sleep } from "k6";

const base = __ENV.API_BASE_URL || "http://localhost:8080";
export const options = {
  scenarios: {
    search_load: {
      executor: "ramping-arrival-rate",
      startRate: Number(__ENV.START_RATE || 5),
      timeUnit: "1s",
      preAllocatedVUs: 10,
      maxVUs: Number(__ENV.MAX_VUS || 50),
      stages: [{ target: Number(__ENV.TARGET_RATE || 20), duration: "2m" }, { target: Number(__ENV.TARGET_RATE || 20), duration: "3m" }, { target: 0, duration: "30s" }]
    }
  },
  thresholds: { http_req_failed: ["rate<0.02"], http_req_duration: ["p(95)<1000"] }
};

export default function () {
  const cacheMode = __ENV.CACHE_MODE || "on";
  const response = http.get(`${base}/api/v1/hotels?destination=Istanbul&page=1&pageSize=10&cache=${cacheMode}`);
  check(response, { "search returns 200": (r) => r.status === 200, "cache mode is visible": (r) => ["HIT", "MISS", "BYPASS"].includes(r.headers["X-Cache"]) });
  sleep(0.2);
}
