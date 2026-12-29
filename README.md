# Harborlight Hotel Reservation System

SE4458 Final Project · Case 1: Hotel Reservation System · Individual project

I built this project around three flows: a guest finding a stay, a guest managing a reservation, and a hotel administrator maintaining a listing. The UI is called Harborlight. Hotels and reviews live in MongoDB; room inventory and reservations live in PostgreSQL. The two services communicate through APIs and events, and each service owns its own data.

## What is in the repository

- `apps/web`: React interface for search, booking, cancellation, and hotel administration.
- `services/api-gateway`: the `/api/v1` entry point, Cognito JWT verification, role checks, and Swagger UI.
- `services/hotel-service`: hotel and review APIs, MongoDB, Redis response caching, and signed S3 image URLs.
- `services/reservation-service`: PostgreSQL inventory, reservation, cancellation, idempotency, and transactional outbox APIs.
- `services/event-worker`: RabbitMQ consumer for Meilisearch synchronization, Redis invalidation, retries, and dead-letter handling.
- `infra/aws/reporting`: Cognito groups, private S3 image/report buckets, an EventBridge rule, an EventBridge Scheduler, and the scheduled Lambda.
- `docs/mockups`: my three screen mockups. `docs/architecture.md` contains the architecture diagram.
- `tests`: unit, API integration, failure, and k6 performance material.

## Local run

Requirements: Docker Desktop running and Node.js 22 or newer.

```powershell
npm install
docker compose up --build -d
npm run seed
```

Open `http://localhost:5173` for the web app, `http://localhost:8080/api/v1/docs/` for Swagger UI, and `http://localhost:15672` for RabbitMQ management (`guest` / `guest`).

The local gateway uses development identity headers so I can demo both roles without a Cognito deployment. This mode is restricted to `NODE_ENV=development`; the gateway refuses to start with it in production. Choose “Demo customer” or “Demo hotel admin” from the top right. Real AWS sign-in uses the Cognito User Pool values from the infrastructure stack. New AWS users need to be added to the `CUSTOMER` or `HOTEL_ADMIN` Cognito group before role-protected actions work.

To stop the stack, run `docker compose down`. To also remove its local data, run `docker compose down -v`.

## Main behavior

- Hotel search supports destination, star rating, facilities, price, sort, pagination, guest capacity, and date availability filters.
- Meilisearch and Redis are derived/read-optimization components. The reservation service checks PostgreSQL while holding inventory rows in a transaction before confirming any booking.
- Reservations keep the nightly price snapshot, subtotal, discount, and final amount from booking time. A 15% demo accommodation discount is applied.
- A unique idempotency key protects retries. Customers can see and cancel only their own reservations. Cancellation returns inventory if requested at least 24 hours before check-in.
- Hotel administrators can edit only hotels assigned to their Cognito subject. Inventory updates cannot lower total rooms below the number already reserved.
- RabbitMQ carries `HotelUpdated`, `ReservationCreated`, `ReservationCancelled`, and `RoomAvailabilityChanged`. The worker retries failed messages, records processed IDs, refreshes search/cache state, and forwards reservation-created events to EventBridge.
- Hotel images use short-lived presigned S3 uploads and signed reads. The scheduled Lambda requests an occupancy summary through the gateway and saves JSON reports in a private S3 bucket.

## API and checks

Swagger UI: `http://localhost:8080/api/v1/docs/`

```powershell
npm run test:unit
npm run test:integration
```

The unit suite covers date, pricing, and cancellation rules. Integration tests require the local Compose stack. Failure-simulation steps and the six cache-on/cache-bypassed k6 runs are in [docs/test-execution.md](docs/test-execution.md). Measured test results and deployment links will be added after those checks run against the final deployment.

## AWS deployment

The SAM template in `infra/aws/reporting/template.yaml` creates Cognito, private image/report buckets, a daily EventBridge Scheduler, a reservation-created EventBridge rule, and the reporting Lambda. The Docker Compose services can run on one EC2 host for a small demo; only the API gateway should be internet-facing. Attach an instance role with the specific S3 image and `events:PutEvents` permissions needed by the worker, and configure the gateway and frontend with the stack outputs. Do not use local development authentication in that deployment.

The AWS deployment and measured cost estimates are not claimed as complete in this source snapshot. The assignment document stays local and is ignored by Git.

An assumptions-based AWS demo and production estimate is in [docs/cost-estimate.md](docs/cost-estimate.md). It is not a quote; I will check the exact stack in the AWS Pricing Calculator before deployment.

## Links

- GitHub repository: https://github.com/kutay4516/hotel-reservation-system
- Demo video: add the shareable Drive URL after recording the final AWS walkthrough.
