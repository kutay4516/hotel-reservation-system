export function dateRange(checkIn, checkOut, maximumNights = 30) {
  const valid = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value + "T00:00:00.000Z")) && new Date(value + "T00:00:00.000Z").toISOString().slice(0, 10) === value;
  if (!valid(checkIn) || !valid(checkOut) || checkOut <= checkIn) return { ok: false, code: "INVALID_DATES", dates: [] };
  const start = new Date(checkIn + "T00:00:00.000Z");
  const end = new Date(checkOut + "T00:00:00.000Z");
  const nights = Math.round((end - start) / 86400000);
  if (nights > maximumNights) return { ok: false, code: "STAY_TOO_LONG", dates: [] };
  const dates = [];
  for (let offset = 0; offset < nights; offset += 1) {
    const day = new Date(start);
    day.setUTCDate(day.getUTCDate() + offset);
    dates.push(day.toISOString().slice(0, 10));
  }
  return { ok: true, dates };
}

export function calculatePrice(nightlyPrices, rooms, discountPercent = 15) {
  if (!Array.isArray(nightlyPrices) || nightlyPrices.length === 0 || !Number.isInteger(rooms) || rooms < 1 ||
      nightlyPrices.some((price) => !Number.isFinite(Number(price)) || Number(price) < 0) ||
      !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw new TypeError("Price inputs are invalid");
  }
  const subtotalCents = nightlyPrices.reduce((sum, price) => sum + Math.round(Number(price) * 100) * rooms, 0);
  const discountCents = Math.round(subtotalCents * discountPercent / 100);
  return { subtotalCents, discountCents, totalCents: subtotalCents - discountCents };
}

export function isCancellationAllowed(checkIn, now = new Date()) {
  const checkInTime = new Date(String(checkIn).slice(0, 10) + "T00:00:00.000Z").getTime();
  return Number.isFinite(checkInTime) && now.getTime() < checkInTime - 24 * 60 * 60 * 1000;
}
