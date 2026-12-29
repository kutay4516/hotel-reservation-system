# Deployment plan

## Demonstration layout

- One EC2 instance runs Docker Compose services: API gateway, Hotel Service, Reservation Service, event worker, PostgreSQL, MongoDB, Redis, RabbitMQ and Meilisearch.
- Only the gateway port is internet-facing. Database, cache, broker and search ports stay on the Docker network.
- The frontend is hosted in S3 with CloudFront for an HTTPS URL.
- Cognito User Pool and groups provide customer/admin sign-in.
- S3 stores uploaded hotel images and scheduled reports.
- AWS Lambda plus EventBridge Scheduler runs the selected scheduled business operation.
- The project will provide frontend, API and Swagger URLs in the README after deployment.

The local `compose.yaml` keeps PostgreSQL, MongoDB, Redis, RabbitMQ and Meilisearch ports bound to loopback. Only the API gateway and web app publish ports. For AWS, the API gateway runs behind an HTTPS reverse proxy on the EC2 host; its internal services remain on the private Compose network. Attach an EC2 instance profile for the worker's `events:PutEvents` call and the hotel service's scoped S3 upload/read operations.

## Deployment work

1. Build and verify Docker Compose locally.
2. Create Cognito pool/groups, S3 buckets and scheduled report Lambda with AWS infrastructure-as-code.
3. Deploy the container host with only the gateway exposed.
4. Deploy the web frontend and configure API/Cognito endpoints.
5. Seed fictional hotels, room inventory and demonstration users.
6. Run smoke, integration, failure and performance tests; save evidence and cost inputs.

The SAM template's `ReportApiUrl` must point at the HTTPS gateway report endpoint. `ReportApiToken` is a separate high-entropy value shared only by the Lambda and gateway environment. Cognito users created through the public sign-up flow must be assigned a Cognito group by an administrator before protected actions are available. The frontend must be built with the deployed `VITE_COGNITO_USER_POOL_ID`, `VITE_COGNITO_CLIENT_ID`, `VITE_AWS_REGION`, and `VITE_API_URL` values.

Do not store credentials in Git. Use .env locally and AWS-managed parameters/secrets for deployment. The published cost estimate will name the AWS region, resource sizes, usage assumptions, source/date and total for both demo and production cases.
