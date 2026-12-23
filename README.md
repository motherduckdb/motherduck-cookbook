# MotherDuck cookbook

<p align="center">
  <img src="assets/cookbook-duck.png" width="320" alt="MotherDuck Cookbook — a chef duck cooking code" />
</p>

A cookbook of opinionated, ready-to-use examples for building with MotherDuck.
Each example is a self-contained folder with working code and a README that
reads like an agent skill: minimal front matter for discovery, plus a body that
tells an agent (and a human) exactly what to adapt, what to ask, and how to run
or deploy it.

Browse the rendered cookbook at **[motherduck.com/docs/cookbook](https://motherduck.com/docs/cookbook/)**.

The same source feeds several surfaces from one place: GitHub, the
[docs site](https://motherduck.com/docs/cookbook/), and an agent via the
MotherDuck MCP server.

There are two kinds of entry:

- **Examples** at the repo root are standalone projects: dbt projects, app and
  edge integrations, ingestion scripts, and UI walkthroughs.
- **Flight templates** live under [`flight-plans/`](flight-plans): reusable,
  single-file Flight programs (`type: template`) that an agent adapts to a user's
  situation and deploys. This directory is reserved for template-style Flight
  files.

## Quick start

Pull a single example into a new folder with the get-starter script (short name
works for both top-level examples and Flight Plans):

```bash
curl -fsSL https://get.motherduck.com | bash -s <name>
# e.g.
curl -fsSL https://get.motherduck.com | bash -s dbt-ingestion-s3
```

## Examples

### dbt and transformation

- [query-optimization](query-optimization) - Optimize SQL queries and dbt projects with generated profiles, isolated experiments, and resumable evidence.
- [dbt-ingestion-s3](dbt-ingestion-s3) - Build Hacker News models from Parquet in S3 with dbt, run locally or on MotherDuck.
- [dbt-churn-prediction](dbt-churn-prediction) - Build churn feature and label tables with dbt, plus a Python model trained on top.
- [dbt-ducklake](dbt-ducklake) - Run TPC-DS dbt models on a DuckLake-backed database (`features: ducklake`).
- [dbt-duckdb-dwh-starter](dbt-duckdb-dwh-starter) - Build a MotherDuck warehouse with dbt-duckdb (Common Crawl + Hacker News) and deploy a Dive (`features: dives`).
- [dbt-ai-prompt](dbt-ai-prompt) - Extract structured data from review text with dbt and `prompt()`.
- [dbt-dual-execution](dbt-dual-execution) - Run dbt models across local DuckDB and MotherDuck.
- [dbt-local-ducklake](dbt-local-ducklake) - Run dbt on a local DuckLake catalog (`features: ducklake`).
- [dbt-metricflow](dbt-metricflow) - Define and query metrics with dbt MetricFlow.
- [sqlmesh-demo](sqlmesh-demo) - Transform stock data with SQLMesh and dlt.

### Ingestion and replication

- [s3-private-bucket](s3-private-bucket) - Connect a private S3 bucket with a read-only IAM user and a MotherDuck secret.
- [python-ingestion](python-ingestion) - Ingest API data into MotherDuck with the Python client.
- [dlt-db-replication](dlt-db-replication) - Replicate PostgreSQL tables to MotherDuck with dlt.

### Apps, serverless, and edge

- [cloudflare-workers](cloudflare-workers) - Query MotherDuck from Cloudflare Workers via the Postgres endpoint (`features: pg_endpoint`).
- [cloudflare-workers-duckoffee](cloudflare-workers-duckoffee) - Full-stack Worker: world map, live chart, and Durable Object voting on a MotherDuck share (`features: pg_endpoint, shares`).
- [vercel-nextjs](vercel-nextjs) - Query MotherDuck from Vercel and Next.js API routes (`features: pg_endpoint`).
- [vercel-agent-analytics](vercel-agent-analytics) - Capture a Vercel log drain and classify AI-agent traffic in MotherDuck.
- [nodejs-motherduck](nodejs-motherduck) - Connect from Node.js with the DuckDB Neo driver, including a connection pool.
- [nba-box-scores](nba-box-scores) - Ingest NBA box scores with scheduled Flights and ship a Dive frontend over the data (`features: flights, dives`).

### Integrations and UI

- [postgres-demo](postgres-demo) - Bridge local Postgres and MotherDuck with pg_duckdb (`features: pg_duckdb`).
- [motherduck-grafana](motherduck-grafana) - Visualize MotherDuck data in Grafana.
- [motherduck-datadog](motherduck-datadog) - Export MotherDuck query, storage, token and Flight metrics to Datadog from a scheduled Flight, with a dashboard and monitors (`features: flights`).
- [motherduck-performance-benchmark](motherduck-performance-benchmark) - Benchmark your own queries serially and concurrently with read scaling over the Postgres endpoint, with results in a Dive (`features: dives, pg_endpoint, shares`).
- [motherduck-observability](motherduck-observability) - Monitor MotherDuck from MotherDuck: a collector Flight stores query, storage, token and Flight metrics as tables, an alert rules Flight posts to Slack, and a Dive shows the dashboard over an organization share (`features: flights, dives, shares`).
- [motherduck-ui](motherduck-ui) - Clean and analyze a CSV in the MotherDuck UI.

## Flight templates

Reusable, single-file Flights under [`flight-plans/`](flight-plans)
(`type: template`) that an agent adapts and deploys. Deploy them with the Flight
SQL functions (`MD_CREATE_FLIGHT`, then `MD_RUN_FLIGHT`); each README lists the
config knobs to set. The runtime attaches a MotherDuck token automatically and
injects it as `MOTHERDUCK_TOKEN`.

- [flight-scheduled-s3-ingest](flight-plans/flight-scheduled-s3-ingest) - Refresh a MotherDuck table from Hive-partitioned S3 Parquet on a schedule, reading only the partition that changes.
- [flight-commoncrawl-web-graph](flight-plans/flight-commoncrawl-web-graph) - Build a fixed Common Crawl host-rank time series and verify each release against its domain-rank counts.
- [flight-dlt-ingest](flight-plans/flight-dlt-ingest) - Run a dlt pipeline into MotherDuck on a schedule, with Parquet loader files and schema evolution.
- [flight-provision-user-databases](flight-plans/flight-provision-user-databases) - Admin Flight that provisions a per-user database and restricted share from a users control table, and revokes access for inactive users (`features: shares`).
- [flight-sync-service-account-secrets](flight-plans/flight-sync-service-account-secrets) - Admin Flight that copies DuckDB secrets such as S3 credentials into every service account on a schedule (`features: admin_api`).

## Anatomy of an example

Every example README starts with YAML front matter holding these nine keys,
plus the optional `featured` and `refs`:

```yaml
---
title: Build Hacker News Models From S3 With dbt
id: dbt-ingestion-s3            # must equal the folder name
description: >-
  One or two sentences on what it does, then a "Use when ..." clause so an
  agent can route to it.
type: example                   # example | template
category: ingestion             # one primary navigation category (see list below)
features: []                    # MotherDuck capabilities used; [] if none (see list below)
tags: [dbt]                     # curated lowercase slugs: significant third-party tools
prompt: >-                      # first-person, copy-paste prompt to adapt the recipe
  I want to build dbt models directly on Parquet/CSV in S3 without copying the
  data first, running locally against DuckDB or in the cloud against MotherDuck.
  Help me adapt the "Build Hacker News Models From S3 With dbt" recipe to my own
  data and use case, using it as a guide:
  https://motherduck.com/docs/cookbook/dbt-ingestion-s3
published_date: 2024-12-11      # publish date (YYYY-MM-DD); downstream orders by it
---
```

- `type` is `example` (a concrete, worked instance) or `template` (a generic plan
  an agent parameterizes).
- `category` is one primary navigation bucket: `getting-started`, `ingestion`,
  `analytics`, `integrations`, `end-to-end`, `automation`, or `observability`.
  Pick by primary intent: Flights are categorized by what they do, not by being
  Flights. `observability` is for recipes whose point is monitoring MotherDuck
  itself (dashboards, metrics, alerts on the organization).
- `features` names the MotherDuck capabilities the code actually uses, from:
  `admin_api`, `dives`, `ducklake`, `flights`, `mcp`, `pg_duckdb`, `pg_endpoint`,
  `shares`, `wasm`. Note `pg_endpoint` (MotherDuck's Postgres wire endpoint) and
  `pg_duckdb` (the pg_duckdb extension) are different features.
- `tags` come from a curated list (`ALLOWED_TAGS` in `scripts/build-catalog.py`)
  of significant third-party tools, frameworks, languages, and platforms (for
  example `dbt`, `dlt`, `cloudflare`, `vercel`, `nextjs`, `pandas`,
  `node-postgres`). They are not for datasets, generic concepts (`sql`, `etl`),
  the DuckDB engine, redundant variants, or things already covered by `features`.
  Tags may be empty. Add a new tag only for a significant new tool.
- `prompt` is a first-person, copy-paste prompt that points an agent at the
  recipe. Lead with the user's goal, name the recipe by title, keep the "use it
  as a guide / adapt it to my own data and use case" message, and end with the
  recipe's docs URL (`https://motherduck.com/docs/cookbook/<id>`).
- `published_date` is the publish date as `YYYY-MM-DD`, so downstream surfaces
  can order recipes by recency.
- `featured` (optional) is `true` for recipes the MotherDuck product highlights.
  Omit it otherwise; the catalog emits `featured: false` by default.
- `refs` (optional) lists what the recipe uses that links in its body don't
  capture, most often a dataset it queries in SQL. Agents reading the recipe
  through the docs Library API get these alongside the recipe's files and
  links. Each entry has a `kind`:

  ```yaml
  refs:
    - kind: dataset                 # needs database, plus docs or url
      database: sample_data
      tables: [hn.hacker_news]      # optional
      attach: ATTACH '...' AS x     # optional: SQL that makes it available
      docs: /getting-started/sample-data-queries/hacker-news
    - kind: doc                     # a docs page, path without /docs
      path: /key-tasks/flights
    - kind: url                     # anything else, link only
      url: https://dlthub.com/docs/intro
      title: dlt docs
    - kind: skill                   # an agent skill by name
      id: motherduck-create-flight
    - kind: recipe                  # another recipe in this catalog
      id: dbt-ingestion-s3
  ```

  There is no need to repeat links already in the body; those become refs on
  their own.

The body follows a consistent, skimmable structure:

1. `# <title>` and one paragraph on what it is and the MotherDuck pattern it shows.
2. `## How it works` - the concrete pattern, architecture, or files that explain
   what the example does before readers start changing values.
3. `## Questions to answer` - the inputs needed before adapting the example.
4. `## Caveats` - footguns, limitations, and cases where the example is the
   wrong tool.
5. `## What you'll adjust` - a table of the real knobs found in the code, each
   with its purpose and options or an example value.
6. `## Run it` - exact commands for the project's runtime (plus a
   `### Deploy as a Flight` subsection for any flight-capable example).
7. `## Security` - credential handling, SQL safety, access-control notes, and
   other security-specific concerns when relevant.
8. `## Learn more` - progressive disclosure: links to extra in-folder files, and
   pointers to the MotherDuck MCP guides (`get_flight_guide`, `get_dive_guide`)
   and `ask_docs_question` instead of duplicating them.

## Authoring and validation

- `flight-plans/` is only for reusable, single-file Flight templates
  (`type: template`). Concrete examples live at the repo root, even when they can
  deploy as a Flight (`features: [flights]`).
- Validate front matter and build the catalog with:

  ```bash
  uv run scripts/build-catalog.py                 # validate only
  uv run scripts/build-catalog.py --output catalog.json   # write the catalog
  ```

  The catalog shape is defined by [`catalog.schema.json`](catalog.schema.json).
  Besides the front matter, each item carries a generated `files` manifest
  (path and size of every file in the folder, minus `.gitkeep`), so a consumer
  can fetch any file of a recipe at the catalog's `source.ref` without listing
  the repository.
- On every push to `main`, CI publishes `catalog.json` as a GitHub Release asset.
  Download the latest catalog from
  `https://github.com/motherduckdb/motherduck-cookbook/releases/latest/download/catalog.json`;
  earlier versions remain available on earlier catalog releases.

## Getting an example

Each example is self-contained. You can:

1. **Use the get-starter script** (recommended):
   ```bash
   curl -fsSL https://get.motherduck.com | bash -s dbt-ingestion-s3
   ```
   It uses git sparse checkout to fetch only that folder (resolving a template
   under `flight-plans/` automatically) and drops it into a clean folder without
   git history.

   **Testing from a PR branch**: set `BRANCH` and fetch the script from that
   branch (since `get.motherduck.com` always serves `main`):
   ```bash
   BRANCH=my-branch curl -fsSL https://raw.githubusercontent.com/motherduckdb/motherduck-cookbook/my-branch/scripts/get-starter.sh | bash -s dbt-ingestion-s3
   ```

2. **Clone the repo** and navigate to a folder:
   ```bash
   git clone https://github.com/motherduckdb/motherduck-cookbook.git
   cd motherduck-cookbook/dbt-ingestion-s3
   ```

3. **Copy a folder** to start your project:
   ```bash
   cp -r dbt-ingestion-s3 my-new-project
   ```

## Requirements

Most examples require:

- **MotherDuck account** - [sign up](https://motherduck.com) (free tier available)
- **MotherDuck token** - from [Settings -> Access Tokens](https://app.motherduck.com)
- Tooling specific to each example (dbt, Node.js, Docker, etc.)

See each example's README for its exact prerequisites and commands.
