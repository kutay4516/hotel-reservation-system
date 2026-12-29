import test from "node:test";
import assert from "node:assert/strict";
import { calculatePrice, dateRange, isCancellationAllowed } from "../../services/reservation-service/domain.js";

test("date range includes check-in and excludes check-out", () => {
  assert.deepEqual(dateRange("2027-01-10", "2027-01-13").dates, ["2027-01-10", "2027-01-11", "2027-01-12"]);
});
test("date range accepts a one-night stay", () => {
  assert.equal(dateRange("2027-01-10", "2027-01-11").dates.length, 1);
});
test("date range rejects check-in equal to check-out", () => {
  assert.equal(dateRange("2027-01-10", "2027-01-10").code, "INVALID_DATES");
});
test("date range rejects check-out before check-in", () => {
  assert.equal(dateRange("2027-01-11", "2027-01-10").code, "INVALID_DATES");
});
test("date range rejects impossible calendar dates", () => {
  assert.equal(dateRange("2027-02-29", "2027-03-02").code, "INVALID_DATES");
});
test("date range rejects malformed date strings", () => {
  assert.equal(dateRange("10/01/2027", "2027-01-11").code, "INVALID_DATES");
});
test("date range accepts the configured maximum number of nights", () => {
  assert.equal(dateRange("2027-01-01", "2027-01-31").dates.length, 30);
});
test("date range rejects stays longer than the configured maximum", () => {
  assert.equal(dateRange("2027-01-01", "2027-02-01").code, "STAY_TOO_LONG");
});
test("price calculation multiplies nightly price by room count", () => {
  assert.deepEqual(calculatePrice([100, 80], 2), { subtotalCents: 36000, discountCents: 5400, totalCents: 30600 });
});
test("price calculation rounds each nightly amount to cents", () => {
  assert.equal(calculatePrice([12.345], 1, 0).subtotalCents, 1235);
});
test("price calculation supports zero discount", () => {
  assert.deepEqual(calculatePrice([50], 1, 0), { subtotalCents: 5000, discountCents: 0, totalCents: 5000 });
});
test("price calculation rejects empty, negative or malformed inputs", () => {
  assert.throws(() => calculatePrice([], 1), TypeError);
  assert.throws(() => calculatePrice([-1], 1), TypeError);
  assert.throws(() => calculatePrice([10], 0), TypeError);
});
test("cancellation is allowed before the 24-hour cutoff", () => {
  assert.equal(isCancellationAllowed("2027-01-12", new Date("2027-01-10T23:00:00Z")), true);
});
test("cancellation is denied at or after the 24-hour cutoff", () => {
  assert.equal(isCancellationAllowed("2027-01-12", new Date("2027-01-11T00:00:00Z")), false);
});
