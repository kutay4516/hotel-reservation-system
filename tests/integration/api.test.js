import test, { after } from "node:test";
import assert from "node:assert/strict";

const base = process.env.API_BASE_URL || "http://localhost:8080";
async function call(path, options = {}) {
  return fetch(base + path, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
}
const customerHeaders = { "x-dev-sub": "integration-customer", "x-dev-groups": "CUSTOMER" };
const adminHeaders = { "x-dev-sub": "integration-admin", "x-dev-groups": "HOTEL_ADMIN" };

test("gateway health endpoint responds", async () => {
  const response = await call("/health");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).service, "api-gateway");
});
test("Swagger UI is available at the versioned documentation path", async () => {
  const response = await call("/api/v1/docs/");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
});
test("hotel search is public and returns a page shape", async () => {
  const response = await call("/api/v1/hotels?page=1&pageSize=5");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.page, 1);
  assert.ok(Array.isArray(body.hits));
});
test("invalid hotel search pagination is rejected", async () => {
  const response = await call("/api/v1/hotels?page=0&pageSize=500");
  assert.equal(response.status, 400);
});
test("reservation endpoint requires an identity", async () => {
  const response = await call("/api/v1/reservations", { method: "GET" });
  assert.equal(response.status, 401);
});
test("customer cannot create an administrator hotel", async () => {
  const response = await call("/api/v1/admin/hotels", { method: "POST", headers: customerHeaders, body: JSON.stringify({}) });
  assert.equal(response.status, 403);
});
test("admin cannot create an invalid hotel", async () => {
  const response = await call("/api/v1/admin/hotels", { method: "POST", headers: adminHeaders, body: JSON.stringify({ name: "" }) });
  assert.equal(response.status, 400);
});
test("customer reservation list requires a customer identity", async () => {
  const response = await call("/api/v1/reservations", { headers: customerHeaders });
  assert.equal(response.status, 200);
  assert.ok(Array.isArray((await response.json()).items));
});
test("hotel detail returns either a known hotel or a not-found response", async () => {
  const response = await call("/api/v1/hotels/hotel-bosphorus-view");
  assert.ok([200, 404].includes(response.status));
});
test("public hotel images route does not require a token", async () => {
  const response = await call("/api/v1/hotels/hotel-bosphorus-view/images");
  assert.ok([200, 404, 503].includes(response.status));
});

after(() => { console.log("Integration tests use the development gateway identity headers. They must never be enabled in production."); });
