# Architecture and deployment decisions

## System view

~~~mermaid
flowchart LR
  Browser[React web client] -->|HTTPS, Cognito tokens| Gateway[API gateway /api/v1]
  Browser -->|Presigned image upload/download| S3[(S3 images)]
  Cognito[Cognito User Pool CUSTOMER / HOTEL_ADMIN] -. issues JWT .-> Browser
  Gateway --> Hotel[Hotel Service]
  Gateway --> Reservation[Reservation Service]
  Hotel --> Mongo[(MongoDB hotel catalog and reviews)]
  Reservation --> Postgres[(PostgreSQL room inventory and reservations)]
  Hotel --> Redis[(Redis cache)]
  Hotel -->|HotelUpdated| Rabbit[(RabbitMQ)]
  Reservation -->|ReservationCreated / ReservationCancelled| Rabbit
  Rabbit --> Worker[Event Worker]
  Worker --> Meili
  Worker --> Redis
  Worker -->|ReservationCreated via PutEvents| EventBridge[EventBridge event rule]
  EventBridge --> ReportLambda
  Scheduler[EventBridge Scheduler] --> ReportLambda[Report Lambda]
  ReportLambda --> Gateway
  ReportLambda --> S3
~~~

The browser sends business requests through one versioned API entry point. It never connects directly to a database, cache, broker, search engine, or internal service. The gateway validates Cognito JWTs and passes verified subject and role claims to backend services. The local-only development mode uses mock identity headers and must remain disabled in a production deployment.

## Service boundaries and data ownership

- Hotel Service / MongoDB: hotel descriptions, facilities, room type metadata and reviews. It publishes hotel changes; it does not write reservation data.
- Reservation Service / PostgreSQL: dated inventory, reservations, cancellation state and final purchase price. It is the authoritative source for room availability.
- Search and cache: Meilisearch is a derived index for discovery; Redis stores short-lived search/details responses. A HotelUpdated event refreshes the index and invalidates related cache keys. Reservation confirmation checks PostgreSQL, not the search index.
- Event Worker: consumes RabbitMQ messages, performs search/cache synchronization, and forwards reservation-created events to EventBridge. Consumers use event IDs for idempotency and retry failures before routing to a dead-letter queue.
- S3 and Lambda: S3 stores hotel images and generated occupancy reports. EventBridge Scheduler invokes a Lambda that requests a report from the reservation service through the gateway and writes the JSON report to S3.

## Reservation consistency

The reservation service performs availability checks and inventory changes in a PostgreSQL transaction. It locks the dated inventory rows for the requested room type, verifies each requested night, decrements the rows, and inserts one reservation. A unique idempotency key prevents repeated requests from creating another booking. Cancellation applies the documented policy and restores inventory in a transaction. The saved reservation price is never recalculated from later catalog prices.

## Assumptions and limits

- Check-in is inclusive and check-out is exclusive; every occupied night needs an inventory row.
- The 15% discount applies to the accommodation subtotal for an authenticated customer before any separately documented fees.
- A hotel administrator can modify only hotels assigned to that user.
- Search availability and prices can be briefly stale; PostgreSQL decides whether a booking succeeds.
- The Event Worker uses Redis to keep a 90-day processed-event key so broker redelivery does not repeat completed work.
- The demo uses one EC2 host for containerized components, so it does not provide production high availability. Production would separate failure domains and use managed databases, broker, cache and search where the cost is justified.
