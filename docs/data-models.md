# Data models and ownership

## PostgreSQL: Reservation Service

### room_inventory
One row per room type and local calendar date.

- room_type_id — stable ID issued by Hotel Service
- hotel_id
- inventory_date
- total_rooms, reserved_rooms, available_rooms
- nightly_price
- Primary key: (room_type_id, inventory_date)
- Index: (hotel_id, inventory_date)

### reservations
- id — UUID
- reservation_ref — unique human-readable reference
- idempotency_key — unique request key
- customer_sub — Cognito subject
- hotel_id, room_type_id
- check_in, check_out, rooms, guests
- subtotal, discount_amount, total_amount
- nightly_price_snapshot — per-night amount at the time the reservation was confirmed
- status — confirmed or cancelled
- created_at, cancelled_at
- Indexes: (customer_sub, created_at), (hotel_id, check_in)

Each reservation currently contains one room type. The JSON nightly price snapshot preserves its per-night price values even if the hotel changes future prices later.

## MongoDB: Hotel Service

### hotels
- _id — stable hotel ID
- name, destination, address, description
- starRating, facilities, imageKeys
- roomTypes — room type IDs, names, capacity and display metadata
- adminSubs — Cognito subjects authorized to manage this hotel
- updated_at, version

Indexes support destination/name lookup and admin ownership checks. Searchable fields are copied to Meilisearch by event consumers.

### reviews
- _id, hotel_id, customer_sub, rating, comment, created_at
- Unique index on (hotel_id, customer_sub) if one review per customer is the selected policy.
- Index: (hotel_id, created_at)

## Redis and Meilisearch

Redis stores disposable hotel/search responses with a short TTL and processed RabbitMQ event IDs for 90 days. Cache invalidation follows hotel and reservation events. Meilisearch contains derived hotel documents used for full-text search, filters, sorting and pagination. The Event Worker receives hotel document fields through HotelUpdated messages or through a private Hotel Service API call; it does not connect to the Hotel Service database.
