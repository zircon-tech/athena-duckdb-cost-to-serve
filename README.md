# Cost-to-serve for a 3PL on Athena powered by DuckDB

Companion code for the blog post *¿Qué cliente te hace perder plata? Cost-to-serve en un 3PL con Athena y DuckDB*.

Most third-party logistics operators spread labor cost across customers in proportion to revenue, which gives every customer the same margin. This project computes margin per customer with labor allocated by activity instead, using the WMS movements, the time clock hours and a rate card whose prices change on effective dates. The rate lookup is a single `ASOF JOIN`, which is why it runs on [Amazon Athena powered by DuckDB](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-athena-now-powered-by-duckdb/).

The data is synthetic. The generator plants a story (a group of e-commerce customers with single-unit orders and a discounted picking rate), so the results are illustrative and will differ from the numbers in the post.

> **Preview service.** The DuckDB engine for Athena is in preview (announced December 2026) and only available in a few regions. AWS recommends not using it for production workloads until GA. This repo targets `us-east-1`.

## Architecture

![Architecture](docs/architecture.png)

Every night the WMS and the time clock drop CSV files into a landing bucket, partitioned by day. EventBridge Scheduler starts a Step Functions state machine that runs six statements on the `wg-ingest` workgroup (DuckDB engine, capped at 4 DPU). For each table it deletes the day and inserts it again from `read_csv()`, because the engine doesn't support `MERGE INTO`. It also rebuilds a daily aggregate per customer, warehouse and activity.

Analysis runs on `wg-analytics` (DuckDB engine, capped at 40 DPU). Queries with an `ASOF JOIN` run on a single worker, so they read the small daily aggregate instead of the raw movements. The tables are Iceberg format v2 in S3, registered in the Glue Data Catalog under the `ops` database. They're created once with plain DDL on a small engine v3 workgroup (`wg-setup`), which also keeps them readable by engine v3 if you need to fall back.

DuckDB workgroups don't publish DPU usage to CloudWatch and don't enforce `BytesScannedCutoffPerQuery`. A small Lambda reads `DpuConsumedInMillis` from recent queries every 15 minutes, publishes a `DpuHours` custom metric per workgroup, and a CloudWatch alarm notifies an SNS topic when `wg-analytics` goes over a daily threshold.

## Repository layout

```
infra/                  CDK app (TypeScript): buckets, Glue database, workgroups,
                        state machine, schedule, DPU meter and alarm
lambda/dpu_meter/       Lambda that turns per-query DPU usage into a CloudWatch metric
scripts/
  generate_data.py      synthetic WMS movements, labor hours and rate card
  setup_tables.py       creates the Iceberg tables and loads the rate card
  backfill.py           runs the nightly load once per day for a date range
  run_query.py          runs a .sql file on wg-analytics and prints its DPU cost
sql/athena/             DDL, rate card load and the analysis queries
sql/local/              DuckDB views over the generated files, and the Athena extension setup
docs/architecture.png   diagram above
```

## Prerequisites

- An AWS account and credentials for `us-east-1`, with permissions to deploy CloudFormation, S3, Glue, Athena, Step Functions, EventBridge Scheduler, Lambda, CloudWatch and SNS. The first DuckDB workgroup in an account creates a service-linked role, so `iam:CreateServiceLinkedRole` is needed too.
- The Glue database must use IAM access control. The DuckDB engine fails on locations registered with Lake Formation.
- Node.js 20+, Python 3.11+, AWS CLI v2 updated after December 1, 2026, and AWS CDK v2 (installed by `npm install`).
- Optional: DuckDB 2.0.1 for local development and the Athena extension.

## Setup

**1. Deploy the infrastructure**

```bash
cd infra
npm install
npx cdk bootstrap            # once per account and region
npx cdk deploy -c alertEmail=you@example.com
cd ..
```

`alertEmail` is optional. `dailyDpuHoursAlarm` (default 10) sets the alarm threshold in DPU-hours per day. If CloudFormation in your account doesn't accept the `DuckDB` engine version yet, create the two DuckDB workgroups with the AWS CLI using the same settings and remove them from the stack.

**2. Generate synthetic data and upload it**

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt

python scripts/generate_data.py --days 30 --rows-per-day 200000 --out out
LANDING=$(aws cloudformation describe-stacks --stack-name AthenaDuckdbCostToServe \
  --query "Stacks[0].Outputs[?OutputKey=='LandingBucket'].OutputValue" --output text)
aws s3 sync out/ "s3://$LANDING/"
```

30 days at 200,000 rows a day is about 5 million movements and a few hundred MB of CSV. Increase `--days` and `--rows-per-day` to test bigger volumes.

**3. Create the tables and load the rate card**

```bash
python scripts/setup_tables.py
```

**4. Load the days you generated**

```bash
python scripts/backfill.py --start 2026-06-01 --days 30
```

Each day runs the state machine with `{"day": "2026-06-01", "offsetDays": 0}`. The nightly schedule is created disabled. Enable it in the EventBridge Scheduler console once the backfill is done. It runs at 02:30 in Montevideo and loads the previous day.

**5. Run the analysis**

```bash
python scripts/run_query.py sql/athena/10_cost_to_serve.sql     # margin per customer
python scripts/run_query.py sql/athena/11_worst_activity.sql    # activity that eats the most margin
```

The script prints the result and then waits for `DpuConsumedInMillis`, which can take a few minutes to show up during the preview, to estimate what the query cost.

**6. Develop locally (optional)**

```bash
duckdb -init sql/local/views.sql
D .read sql/athena/10_cost_to_serve.sql
```

The views use the same names as the Glue tables, so the queries run unchanged on your laptop against the generated files. `sql/local/attach_athena.sql` shows how to send queries to `wg-analytics` from the same DuckDB session with the Athena extension.

## What it costs

Rough estimates with preview pricing in `us-east-1` (USD 0.35 per DPU-hour, billed per millisecond with a 100 ms minimum per query). A full run of this demo (deploy, 30-day backfill and a few dozen queries) should stay in the single-digit dollars. For a production-like workload of three years of history (about 30 GB of Parquet), 4,000 BI queries and a monthly close, the estimate in the post is around USD 40 a month, mostly compute for the heavy month-end queries. Check the [Athena pricing page](https://aws.amazon.com/athena/pricing/) before relying on these numbers.

## Clean up

```bash
cd infra && npx cdk destroy
```

The buckets are configured to be emptied and deleted with the stack, and the workgroups are deleted with their query history.

## Known limitations

- Preview service, with the limits of the preview: no Lake Formation, no cross-account catalogs or federated queries, no `MERGE INTO`, no partition projection, one statement per query, time zone fixed to UTC.
- The load computes the business date once, from the local timestamp in the CSV. Don't route timestamps through `TIMESTAMPTZ` or late-night movements will land on the next day.
- The DPU meter is an approximation for alerting, not a billing source. Use Cost Explorer for actual spend.
- Table compaction is not configured. For long-running use, enable the Glue Data Catalog table optimizers on the Iceberg tables.

## References

- [Amazon Athena powered by DuckDB (What's New)](https://aws.amazon.com/about-aws/whats-new/2026/12/amazon-athena-now-powered-by-duckdb/)
- [Athena User Guide, Use DuckDB](https://docs.aws.amazon.com/athena/latest/ug/use-duckdb.html)
- [Athena User Guide, DuckDB workgroups](https://docs.aws.amazon.com/athena/latest/ug/duckdb-workgroups.html)
- [Athena User Guide, DuckDB usage and costs](https://docs.aws.amazon.com/athena/latest/ug/duckdb-usage-and-costs.html)
- [Athena User Guide, Athena extension for DuckDB](https://docs.aws.amazon.com/athena/latest/ug/connect-with-duckdb-extension.html)
