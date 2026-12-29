# Test and evidence plan

The assignment requires unit tests, integration/functional tests, at least three failure simulations, two performance experiments, and cost estimates. Results will be recorded only after running them against the deployed app.

## Unit tests
At least ten focused tests: search/date validation, room-night calculation, 15% customer discount, invalid ranges, unavailable room, last-room concurrent updates, cancellation eligibility, cancellation inventory restoration, duplicate idempotency key, hotel-admin ownership, event idempotency, and error response shape.

## Integration scenarios

| Scenario | Expected evidence |
| --- | --- |
| Authorized/unauthorized hotel edits | Owner edit persists; another admin receives 403 |
| Search and hotel update | Search filters work; HotelUpdated changes Meilisearch result |
| Cache hit and invalidation | Repeated request hits Redis; hotel update invalidates key |
| Valid reservation and cancellation | Final price and reservation persist; inventory changes then restores |
| No availability / repeated reservation | Rejected or idempotent; no overbooking or duplicate row |
| Concurrent last-room requests | Exactly one request succeeds |
| Reservation event and search/cache sync | RabbitMQ publish/consume log, cache invalidation, and EventBridge event |
| Scheduled operation | Scheduler starts Lambda and S3 receives report JSON |
| Hotel image upload | Presigned upload, stored S3 object, and accessible authorized reference |

## Failure simulations
1. Stop the event worker, publish a reservation event, then restart and show queued processing behavior.
2. Deliver the same event twice and show one notification/index update due to event-ID idempotency.
3. Stop Meilisearch and show a controlled search error; restart it and rebuild/synchronize the index.
4. Optional: stop Redis and show a controlled database fallback or a documented degraded response.

## Performance experiments
Use k6 against a read-heavy search endpoint and a write-heavy reservation endpoint at three documented user levels. Export request count, average and p95 latency, throughput, error rate and environment details. Repeat the same search workload with Redis cache enabled and bypassed, and report observed cache hits/misses and database requests.

## Evidence
Save sanitized console screenshots/log excerpts, test output and CSV/JSON exports under docs/evidence/. Do not include credentials or real customer data.
