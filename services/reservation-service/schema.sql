CREATE TABLE IF NOT EXISTS room_inventory (
  room_type_id TEXT NOT NULL,
  hotel_id TEXT NOT NULL,
  inventory_date DATE NOT NULL,
  total_rooms INTEGER NOT NULL CHECK (total_rooms >= 0),
  reserved_rooms INTEGER NOT NULL DEFAULT 0 CHECK (reserved_rooms >= 0),
  available_rooms INTEGER NOT NULL CHECK (available_rooms >= 0),
  nightly_price NUMERIC(10,2) NOT NULL CHECK (nightly_price >= 0),
  CHECK (available_rooms + reserved_rooms = total_rooms),
  PRIMARY KEY (room_type_id, inventory_date)
);
CREATE INDEX IF NOT EXISTS room_inventory_hotel_date_idx
  ON room_inventory (hotel_id, inventory_date);

CREATE TABLE IF NOT EXISTS reservations (
  id UUID PRIMARY KEY,
  reservation_ref TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  customer_sub TEXT NOT NULL,
  hotel_id TEXT NOT NULL,
  room_type_id TEXT NOT NULL,
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  rooms INTEGER NOT NULL CHECK (rooms > 0),
  guests INTEGER NOT NULL CHECK (guests > 0),
  subtotal NUMERIC(10,2) NOT NULL,
  discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(10,2) NOT NULL,
  nightly_price_snapshot JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('CONFIRMED', 'CANCELLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at TIMESTAMPTZ,
  CHECK (check_out > check_in)
);
CREATE INDEX IF NOT EXISTS reservations_customer_created_idx
  ON reservations (customer_sub, created_at DESC);
CREATE INDEX IF NOT EXISTS reservations_hotel_dates_idx
  ON reservations (hotel_id, check_in, check_out);

CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox_events (created_at) WHERE published_at IS NULL;
