# Test and performance run record

This file records the commands and fields to capture for the final results. Results are intentionally left blank until they are measured on a running deployment.

## Unit and API integration

From the repository root:

```powershell
npm run test:unit
npm run test:integration
```

The integration suite expects Docker Compose running in local development mode. It verifies gateway health, Swagger, public search, parameter validation, missing authentication, role rejection, authenticated reservation listing, hotel detail, and image route access. The separate authorization failure scenario below must be run to demonstrate hotel ownership enforcement.

## Reservation write load

Prepare a disposable hotel with 30 days of 1,000-room inventory, then run the reservation scenario at the same three target arrival rates. The prep command only works against the local development gateway:

```powershell
npm run prepare:performance
$env:TARGET_RATE = "5";  k6 run tests/performance/reservations.js --summary-export tests/performance/results-write-5.json
$env:TARGET_RATE = "20"; k6 run tests/performance/reservations.js --summary-export tests/performance/results-write-20.json
$env:TARGET_RATE = "50"; k6 run tests/performance/reservations.js --summary-export tests/performance/results-write-50.json
```

These tests create reservation data. Recreate the local volumes before each independent run if a clean data set is needed; do not point the script at a production gateway.

## Failure scenarios to demonstrate and record

1. **Overbooking race:** set one room for a date, submit two reservations concurrently for that same room/date, and confirm only one succeeds. Capture both responses and the final PostgreSQL inventory row.
2. **Broker outage:** stop RabbitMQ, create a hotel or reservation, and capture the service/outbox behavior. Restart RabbitMQ and confirm pending reservation events publish and search cache invalidation resumes.
3. **Search outage:** stop Meilisearch and run a hotel search. Capture the controlled `503`; restart it and confirm the event worker repopulates the index.
4. **Authorization/ownership:** make an admin update request for a hotel owned by a different subject and capture `403`.

Do not describe a failure scenario as passed until it has been run and its evidence saved.

## Performance experiment

Install k6, start the stack, and run at three arrival rates. Repeat every run with Redis cache enabled and bypassed:

```powershell
$env:TARGET_RATE = "5";  $env:CACHE_MODE = "on";  k6 run tests/performance/search.js --summary-export tests/performance/results-5-cache-on.json
$env:TARGET_RATE = "20"; $env:CACHE_MODE = "on";  k6 run tests/performance/search.js --summary-export tests/performance/results-20-cache-on.json
$env:TARGET_RATE = "50"; $env:CACHE_MODE = "on";  k6 run tests/performance/search.js --summary-export tests/performance/results-50-cache-on.json
$env:TARGET_RATE = "5";  $env:CACHE_MODE = "off"; k6 run tests/performance/search.js --summary-export tests/performance/results-5-cache-off.json
$env:TARGET_RATE = "20"; $env:CACHE_MODE = "off"; k6 run tests/performance/search.js --summary-export tests/performance/results-20-cache-off.json
$env:TARGET_RATE = "50"; $env:CACHE_MODE = "off"; k6 run tests/performance/search.js --summary-export tests/performance/results-50-cache-off.json
```

Record date, machine size, request rate, total requests, error rate, p50/p95/p99 latency, and cache hit ratio in the final report. Runs use the same dataset and duration. Do not compare results collected on different hosts or with different seeded data.
