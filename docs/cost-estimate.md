# AWS cost estimate

**Estimate date:** 29 December 2026 · **Region:** US East (N. Virginia), `us-east-1` · **Currency:** USD · **Month:** 730 hours.

These are list-price estimates, not an AWS bill or a quote. Actual charges vary by account credits, Free Tier eligibility, exact configuration, data transfer, and tax. I used the AWS pages below for service billing and public price-list rates available on the estimate date. Recheck the design in the [AWS Pricing Calculator](https://calculator.aws/) before creating resources.

## Demo deployment

One continuously running Linux `t3.large` host runs the Docker Compose services. One 40 GiB gp3 volume stores images for containers and local databases. One public IPv4 address serves the gateway. This small deployment is for a low-traffic class demo; it is not highly available.

| Item | Assumption | Monthly estimate |
| --- | --- | ---: |
| EC2 | 1 × `t3.large`, $0.0832/hour × 730 | $60.74 |
| EBS | 40 GiB gp3 × $0.08/GiB-month | $3.20 |
| Public IPv4 | 1 × $0.008/hour × 730 | $5.84 |
| S3 | 5 GB Standard objects × about $0.023/GB-month | $0.12 |
| Cognito | Up to 10,000 direct-sign-in MAUs on Lite or Essentials | $0.00 within the listed free tier |
| Lambda and Scheduler | About 3,000 Lambda calls and 31 schedule invocations/month; low function duration | $0.00 within the listed free tiers |
| **Estimated base total** | Before data transfer, requests, logs, and tax | **about $69.90/month** |

The always-on EC2 host is the main demo cost. Stopping the host when it is not being used reduces compute and public-IP hours, while the EBS volume still incurs storage charges. Keep an eye on sustained T3 CPU usage because surplus CPU credits can add cost.

## Production-style reference workload

For a larger deployment with separate availability zones and managed data services, this rough baseline assumes two `t3.large` application nodes, Multi-AZ PostgreSQL, a three-node DocumentDB cluster, two small Valkey-compatible cache nodes, two OpenSearch data nodes, a three-node RabbitMQ broker, 1 TB of S3 storage, and the same low-volume Cognito/report workload.

| Item | Assumption | Monthly estimate |
| --- | --- | ---: |
| EC2 application hosts | 2 × `t3.large`, 730 hours | $121.47 |
| EBS and public IPv4 | 2 × 100 GiB gp3 and 2 public IPv4 addresses | $27.68 |
| PostgreSQL | 2 × `db.t3.medium` for Multi-AZ plus 200 GB storage | about $128 |
| Document database | 3 × `db.t3.medium` plus 100 GB storage | about $181 |
| Cache | 2 × `cache.t3.small` Valkey-compatible nodes | about $40 |
| Search | 2 × `t3.medium.search` plus 100 GB gp3 | about $119 |
| RabbitMQ | 3 × `mq.m7g.medium` plus 45 GB broker storage | about $301 |
| S3 | 1 TB Standard storage | about $23 |
| Cognito, Lambda, Scheduler | Same low-volume assumptions as the demo | about $0 within free tiers |
| **Estimated base total** | Before transfer, backups, logs, and tax | **about $940/month** |

This is a planning figure, not a production recommendation or reservation. It assumes small nodes and modest traffic. RDS backup retention, DocumentDB I/O and backups, OpenSearch storage, broker traffic, CloudWatch logs/metrics, internet egress, load balancing, and support can raise the total. The demo does not create this production footprint.

## Pricing references

- [EC2 T3 instance details and US East pricing](https://aws.amazon.com/ec2/instance-types/t3/)
- [EBS pricing](https://aws.amazon.com/ebs/pricing/) and [gp3 price guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/optimize-costs-microsoft-workloads/ebs-migrate-gp2-gp3.html)
- [VPC public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)
- [S3 pricing](https://aws.amazon.com/s3/pricing/)
- [Cognito pricing and monthly-active-user free tier](https://aws.amazon.com/cognito/pricing/)
- [Lambda pricing](https://aws.amazon.com/lambda/pricing/)
- [EventBridge pricing and Scheduler free tier](https://aws.amazon.com/eventbridge/pricing/)
- [RDS pricing](https://aws.amazon.com/rds/postgresql/pricing/)
- [DocumentDB pricing](https://aws.amazon.com/documentdb/pricing/)
- [ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/)
- [OpenSearch pricing](https://aws.amazon.com/opensearch-service/pricing/)
- [Amazon MQ pricing](https://aws.amazon.com/amazon-mq/pricing/)
