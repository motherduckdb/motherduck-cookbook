---
title: Monitor MotherDuck in Datadog
id: motherduck-datadog
description: >-
  A scheduled Flight that exports MotherDuck query history, running queries,
  active users, Duckling usage, MotherDuck agent usage (AI units), write
  activity, storage, access tokens, Flight runs, Dive usage and Guides as
  Datadog custom metrics,
  plus an importable Datadog dashboard and a set of monitors. Use when an SRE,
  DevOps or data team wants to observe and alert on a MotherDuck organization
  from Datadog.
type: example
category: observability
features: [flights]
tags: [alerting, datadog, python]
prompt: >-
  I want to monitor my MotherDuck organization from Datadog: query throughput,
  latency, errors, spills, running queries, active users, Duckling-hours,
  agent AI units, bytes written, storage, tokens, Flight runs, Dive usage and
  Guides on a dashboard with alerts. Help me adapt
  the "Monitor MotherDuck in Datadog" recipe to my own data and use case, using
  it as a guide: https://motherduck.com/docs/cookbook/motherduck-datadog
published_date: 2026-10-01
---

# Monitor MotherDuck in Datadog

A single-file Flight that runs every five minutes, reads MotherDuck's own
metadata views (`md_information_schema.query_history`, `recent_queries`,
`compute_usage`, `agent_usage`, `database_snapshots`, `storage_info`,
`md_access_tokens()`, `MD_LIST_FLIGHTS()`, ...), turns them into Datadog custom
metrics, and posts them to the Datadog metrics API. Next to it sit an
importable Datadog dashboard and eleven ready-made monitors.

It demonstrates the MotherDuck pattern of **using a Flight as a metrics
exporter**: no agent, no host, no Datadog integration to install. The Flight
runtime provides the compute, the MotherDuck token and the schedule; the only
external credential is a Datadog API key stored as a Flights secret.

![The MotherDuck dashboard in Datadog](datadog/dashboard.png)

## How it works

![Architecture: a Flight reads the md_information_schema views every five minutes, keeps its watermark in a one-row state table, and posts motherduck.* custom metrics to the Datadog metrics API, where the dashboard and eleven monitors read them](assets/architecture.png)

Each run of [`flight.py`](flight.py):

1. **Picks a window.** The window ends three minutes ago (`DELAY_SECONDS`, because
   `query_history` lags live traffic by one to two minutes) and starts where the previous
   run stopped. That watermark lives in a one-row table (`STATE_TABLE`, created
   on first run), so late or skipped runs never double-count or drop a minute.
   If the watermark is more than 55 minutes old the run catches up from there,
   because Datadog rejects points older than one hour.
2. **Aggregates completed queries per minute** from `query_history`, bucketed
   by `end_time`: counts by query type, instance type and status; errors by
   `error_type`; p50/p95/p99 latency and queue wait; spill, upload and download
   bytes; distinct users and ducklings; per-user counts for the busiest
   `TOP_USERS` users; a per-client breakdown (UI, Dive, Flight, MCP, dbt, ...)
   read from `user_agent`; and, because every query a Dive runs carries
   `md-dives/v1(<dive_id>)` in `user_agent`, queries, viewers and errors per
   Dive for the busiest `TOP_DIVES` Dives. The five slowest queries of the
   window are printed to the run log for triage.
   The same window drives two more per-minute sources: **MotherDuck agent
   runs and AI units** from `agent_usage` (by surface, and for the busiest
   `TOP_USERS` users), and **write activity** from `database_snapshots`
   (snapshots, bytes written and bytes deleted, org-wide and for the
   `STORAGE_TOP_DATABASES` databases that wrote the most).
3. **Reads Duckling usage** from `compute_usage`, which has one row per user,
   Duckling and complete hour and publishes each hour one to two hours late.
   Each run reports the latest hour the view has, stamped with the run time:
   uptime hours, billable Duckling-hours (uptime x size multiplier), Ducklings,
   users and queries by Duckling size and read scaling, plus trailing 24-hour
   totals per size and for the busiest users.
4. **Snapshots point-in-time gauges**: running queries and the age of the
   oldest one (`recent_queries`), org storage totals and the largest databases
   (`storage_info`, admin only), databases, access tokens and tokens expiring
   within 7 days, Flights (and the runs that finished in the window for the
   Flights in `FLIGHT_RUN_SCOPE`), Dives by status with owners and 7-day
   create/update counts, Guides by access and topic, roles, active users
   over 24 h, 7 d and 30 d, and agent AI units and users over 24 h, 7 d and
   30 d.
5. **Posts to Datadog** in gzip-compressed batches of 500 series with retries
   on 429/5xx, then advances the watermark. A failed post leaves the watermark
   untouched, so the next run retries the same window.

Every collector is isolated. If one fails (for example `storage_info` when the
token is not an org admin) the run logs a warning, reports it as
`motherduck.exporter.collector_ok{collector:storage_info} = 0`, and still ships
everything else. The `exporter.heartbeat` gauge is the signal that the exporter
itself is alive.

Counts are sent as Datadog `count` metrics with a 60 s interval (query them
with `.as_count()`); everything else is a `gauge`. Every series carries
`md_org:<organization>` (when `md_user_info()` is available) plus any
`DD_TAGS` you configure.

### Metrics

All names are prefixed with `METRIC_PREFIX` (default `motherduck`).

| Metric | Type | Tags | Meaning |
| --- | --- | --- | --- |
| `queries.count` | count | `query_type`, `instance_type`, `status` | Queries finished per minute (`status` is `ok` or `error`) |
| `queries.errors` | count | `error_type` | Failed queries per minute by DuckDB error class |
| `queries.latency.p50_ms` / `p95_ms` / `p99_ms` | gauge | | Latency percentiles of successful queries per minute |
| `queries.latency.max_ms` / `avg_ms` | gauge | `query_type`, `instance_type` | Slowest and mean successful query per minute |
| `queries.wait.p95_ms` / `wait.max_ms` | gauge | (`query_type`, `instance_type` for max) | Time spent queued before execution |
| `queries.spilled.count` / `spilled.bytes` | count | `query_type`, `instance_type` | Queries that spilled to disk and how much |
| `queries.bytes_uploaded` / `bytes_downloaded` | count | `query_type`, `instance_type` | Bytes moved between client and MotherDuck |
| `queries.by_user.count` / `errors` / `latency.max_ms` / `spilled.bytes` | count, gauge | `user_name` | Per-user activity for the busiest `TOP_USERS` users of the window |
| `queries.by_client.count` | count | `client`, `status` | Queries per minute by the client that issued them (`ui`, `dive`, `flight`, `agent`, `mcp`, `dbt`, `dlt`, `airflow`, `pg_endpoint`, `node`, `python`, `go`, `jdbc`, `other`), derived from `user_agent` |
| `queries.running` / `running.users` / `running.oldest_age_sec` | gauge | | Queries in flight right now, distinct users, age of the oldest |
| `queries.running_by_type` | gauge | `query_type`, `instance_type` | Running queries broken down |
| `users.active` / `users.active_24h` / `active_7d` / `active_30d` | gauge | | Distinct users who ran a query in the window, last day, week and month (MotherDuck has no API that lists members, so this is the user count) |
| `ducklings.active` / `ducklings.active_by_type` | gauge | (`instance_type`) | Distinct ducklings that served queries in the window |
| `compute.duckling_hours` | gauge | `duckling_size`, `read_scaling` | Billable Duckling-hours (uptime x size multiplier) in the latest hour `compute_usage` has reported; Standard, Jumbo, Mega and Giga only |
| `compute.uptime_hours` | gauge | `duckling_size`, `read_scaling` | Duckling uptime in that hour, Pulse included |
| `compute.ducklings` / `compute.users` / `compute.queries` | gauge | `duckling_size`, `read_scaling` | Ducklings that ran, their users and the queries they served in that hour |
| `compute.duckling_hours_24h` / `uptime_hours_24h` | gauge | `duckling_size` | The same over the last 24 reported hours |
| `compute.by_user.duckling_hours_24h` / `uptime_hours_24h` | gauge | `user_name`, `duckling_size` | Last 24 reported hours for the `TOP_USERS` users with the most weighted uptime |
| `compute.report_lag_sec` | gauge | | How long ago the latest reported hour ended (one to two hours normally) |
| `agent.runs` / `agent.ai_units` | count | `surface` | MotherDuck agent runs (one chat turn each) and the AI units they used, per minute by `end_time` |
| `agent.run_duration.max_sec` | gauge | `surface` | Slowest agent run per minute |
| `agent.by_user.runs` / `agent.by_user.ai_units` | count | `user_name` | The same for the `TOP_USERS` users with the most AI units in the window |
| `agent.ai_units_24h` / `ai_units_7d` / `runs_24h` / `sessions_24h` | gauge | | Trailing agent totals; they also catch runs whose row landed after their minute was exported |
| `agent.users_24h` / `users_7d` / `users_30d` | gauge | | Distinct users of the agent |
| `snapshots.count` / `bytes_written` / `bytes_deleted` | count | | Snapshots written (one per committed write) and the bytes they added and removed, per minute |
| `snapshots.by_database.count` / `bytes_written` / `bytes_deleted` | count | `database_name` | The same for the `STORAGE_TOP_DATABASES` databases that wrote the most bytes in the window |
| `snapshots.databases_written` / `snapshots.named` | gauge | | Databases written in the window, and named snapshots that exist |
| `storage.bytes` | gauge | `database_name`, `owner`, `kind`, `transient` | Storage of the `STORAGE_TOP_DATABASES` largest databases; `kind` is `active`, `historical`, `retained_for_clone` or `failsafe` |
| `storage.total_bytes` | gauge | `kind` (incl. `all`) | Org-wide storage by kind |
| `storage.databases` / `storage.owners` | gauge | | Databases with storage and distinct owners |
| `databases.count` | gauge | `database_type` | Databases visible to the token (`default`, `ducklake`, ...) |
| `access_tokens.count` / `access_tokens.expiring_7d` | gauge | `token_type` | Access tokens of the Flight's user, and how many expire within 7 days |
| `flights.count` | gauge | `status`, `schedule_status` | Flights visible to the token |
| `flights.runs` | count | `flight_name`, `status` | Flight runs that ended in the window |
| `flights.run_duration_sec` | gauge | `flight_name` | Duration of each finished run |
| `flights.runs_in_flight` | gauge | `flight_name` | Pending or running runs right now |
| `flights.tracked` | gauge | | Flights the run-metrics collector covered this run (compare with `flights.count` to spot a spent budget) |
| `dives.count` | gauge | `status` | Dives visible to the token plus those shared with the org (`draft`, `ready`, `endorsed`, `archived`) |
| `dives.owners` / `dives.created_7d` / `dives.updated_7d` | gauge | | Distinct Dive owners and Dives created or updated in the last 7 days |
| `dives.active` / `dives.viewers` | gauge | | Dives that ran queries in the window and distinct users viewing them |
| `dives.queries` / `dives.query_errors` | count | `dive_id`, `dive_title` | Queries per minute issued by the busiest `TOP_DIVES` Dives, and how many failed |
| `dives.viewers_by_dive` / `dives.latency.max_ms` | gauge | `dive_id`, `dive_title` | Distinct viewers and slowest query per Dive per minute |
| `guides.count` / `guides.by_topic` | gauge | `access` / `topic` | Guides by access level and by top-level topic folder |
| `guides.owners` / `guides.created_7d` / `guides.updated_7d` | gauge | | Distinct Guide owners and Guides created or updated in the last 7 days |
| `roles.count` | gauge | `role_type` | Roles defined in the organization |
| `exporter.heartbeat` / `duration_sec` / `series_count` | gauge | | Exporter liveness and cost |
| `exporter.collector_ok` / `collector_duration_sec` | gauge | `collector` | 1 when that collector succeeded this run, and how long it took |

### Dashboard and monitors

- [`datadog/dashboard.json`](datadog/dashboard.json) is a Datadog dashboard
  (ordered layout, `md_org` template variable) with twelve groups: Overview;
  Query throughput and latency; Errors; Users and compute; Duckling usage;
  Dives, Guides and users; Storage; Write activity; MotherDuck agent; Flights;
  Inventory; Exporter health.
- [`datadog/monitors.json`](datadog/monitors.json) holds eleven metric monitors:
  error rate above 5 %, p95 latency above 30 s, a query running longer than
  30 min, heavy spill to disk, a failed Flight run, an access token expiring
  within 7 days, active storage growing more than 25 % in a day, Duckling-hours
  up more than 50 % on the week, agent AI units over a daily budget (100 by
  default), the exporter not reporting, and a collector failing.
- [`datadog/setup_datadog.py`](datadog/setup_datadog.py) creates both through
  the Datadog API and updates them in place on re-runs (matched by title and
  name). You can also paste `dashboard.json` into **Dashboards > New Dashboard
  > Import** in the Datadog UI.

## Questions to answer

- Which Datadog site is the account on (`datadoghq.com`, `datadoghq.eu`,
  `us3.datadoghq.com`, `us5.datadoghq.com`, `ap1.datadoghq.com`)? It changes
  both the API host and the dashboard URL.
- Does the user who owns the Flight hold the RBAC preset **Admin** role? Run
  the Flight as an admin for an org-wide view. Only admins can read
  `storage_info`; without it the Storage group stays empty and the
  `storage_info` collector reports as failed. `query_history`, `compute_usage`
  and `agent_usage` are org-wide and need the permission to view query history
  (the **Admin** and **Builder** presets have it, **Explorer** does not).
  `database_snapshots`, `md_access_tokens()` and `MD_LIST_FLIGHTS()` do not
  fail for a non-admin: they silently return only that user's own databases,
  tokens and Flights, so the snapshot, token and Flight metrics look complete
  but cover one user.
- How many databases and users does the organization have? Each database in
  `STORAGE_TOP_DATABASES` adds four `storage.bytes` series (and up to three
  `snapshots.by_database.*` series), and each user in `TOP_USERS` adds four
  query series, two agent series and two compute series per Duckling size they
  used, which is what Datadog bills custom metrics on.
  Keep both small; totals are always emitted regardless.
- Which tags should every series carry (`env`, `team`, ...), via `DD_TAGS`?
- Who should the monitors notify? The `@slack-data-platform` handle in
  `monitors.json` is a placeholder.
- What daily AI-unit budget should the agent alert use? The default of 100 is
  a placeholder.
- How many databases does the organization have? `database_snapshots` is read
  in full every run; above roughly 10,000 databases consider
  `SNAPSHOT_METRICS=false` (see Caveats).
- Which Flights should have their runs tracked: only the exporter owner's
  (`FLIGHT_RUN_SCOPE=own`), every scheduled Flight in the org (`scheduled`, needs
  an admin), or none? Each tracked Flight costs one call per run.

## Caveats

- **Datadog accepts points at most one hour old.** The exporter cannot backfill
  history, so a schedule gap longer than an hour loses data. Run it every 5
  minutes and alert on `exporter.heartbeat` (the "Exporter is not reporting"
  monitor does this).
- **Duckling usage trails by one to two hours.** `compute_usage` only holds
  complete hours and publishes each one 1-2 hours after it ends, already past
  Datadog's documented one-hour limit. The `compute.*` gauges therefore carry
  the latest reported hour at each run's timestamp: they step once an hour,
  read as "per hour", and should be averaged, not summed, over time.
  `compute.report_lag_sec` shows the delay. It also grows while no Duckling
  runs at all, because idle hours have no rows.
- **Pulse is not in Duckling-hours.** Pulse Ducklings are billed per query, not
  per uptime hour, so `compute.duckling_hours*` cover Standard, Jumbo, Mega
  and Giga only; Pulse shows up in `compute.uptime_hours*`. Duckling-hours
  approximate the bill; they are not an invoice.
- **`database_snapshots` is read in full.** The view has no time index, so even
  a five-minute filter scans every snapshot. In an organization with ~20,000
  databases it takes about a minute per run in a Flight, most of the run's
  time. Set `SNAPSHOT_METRICS=false` to skip it.
- **Pin a recent duckdb.** `compute_usage`, `agent_usage` and
  `database_snapshots` need duckdb 1.5.6 or later on the client; with 1.5.5
  those collectors fail with `Table ... does not exist`. The recipe pins 2.0.1.
- **`storage_info` needs the RBAC preset `Admin` role.** Other users get
  `User not authorized`; the collector is skipped, not fatal. A newly granted
  role took a few minutes to apply to Flight runs in testing. `md_access_tokens()` and
  `MD_LIST_FLIGHTS()` only see the Flight owner's own tokens and Flights unless
  the owner is an admin.
- **Custom-metric cardinality is the cost driver.** Tags were chosen so the
  core `queries.*` metrics stay at (query types × instance types × 2) series.
  Per-user and per-database metrics are capped (`TOP_USERS`,
  `STORAGE_TOP_DATABASES`): an org with 15,000 databases would otherwise emit
  60,000 storage series per run. Leave `user_name` and `database_name` off
  anything new you add unless you need it.
- **Per-minute percentiles are noisy on quiet orgs.** With a handful of queries
  per minute, p95 and p99 are effectively the slowest query. Smooth them on the
  dashboard (`.rollup(avg, 300)`) or alert on `avg(last_15m)`, as the shipped
  monitor does.
- **Timezones.** The Flight runtime has no timezone configured, so the exporter
  pins `SET TimeZone = 'UTC'` before reading any `TIMESTAMPTZ` column; without
  it the duckdb client raises `'Etc/Unknown'`. Keep that line if you add
  queries.
- **`recent_queries` is a live view and dislikes some predicates.** A
  `WHERE end_time IS NULL` filter, `ORDER BY start_time` or an unbounded row
  scan on it can fail with an internal MotherDuck error. The exporter only runs
  plain aggregates against it (`count(*) - count(end_time)`) and retries each
  read (while the run is under 90 s old), because the view also fails
  intermittently and a failing read can take most of a minute to error; keep
  to that shape if you extend it.
- **`limit` and `order` are reserved words.** Named arguments to
  `MD_LIST_FLIGHT_RUNS` and `MD_GET_FLIGHT_LOGS` must be double-quoted:
  `"limit" := 100`.
- **The state table needs a writable database.** `STATE_TABLE` defaults to
  `datadog_exporter.main.state`, which the Flight creates. Set it to `""` for a
  stateless exporter (each run then exports the previous `WINDOW_MINUTES`,
  which can double-count a minute if a run starts late).
- **Runs must not overlap.** The watermark is read at the start of a run and
  written at the end, so two concurrent runs would export the same window
  twice. A run that finds a previous run of the same Flight still `RUNNING`
  skips itself and logs why; the next run covers the window. Cap runs below the
  schedule interval too (`--max-runtime 240` with a 5-minute cron).
- **An admin token sees the whole organization.** `MD_LIST_FLIGHTS()`,
  `flights.count` and `FLIGHT_RUN_SCOPE=all` then cover every Flight in the org
  (hundreds in a busy org, at ~0.5 s per Flight for run metrics), which is why
  the default scope is `own` and the collector has a time budget.
- **"Users" means active users.** MotherDuck has no SQL view or REST endpoint
  that lists an organization's members, so `users.active_24h/7d/30d` count
  distinct `user_name`s in `query_history`. A member who never queries is
  invisible; service accounts count like people.
- **Dive titles become tag values.** `dives.*` series are tagged with
  `dive_title` (lower-cased, non-alphanumerics replaced) and `dive_id`. Renaming
  a Dive starts a new series; filter on `dive_id` for continuity.
- **One org per Flight.** The exporter reports on the organization of the token
  it runs with. Deploy one Flight per organization if you have several and let
  the `md_org` tag separate them.

## What you'll adjust

Everything is an environment variable. Locally you `export` it; on a Flight it
is a `config` key, except the API key, which is a Flights secret.

| Knob | Default | Purpose |
| --- | --- | --- |
| `DD_API_KEY` | (secret) | Datadog API key. Flights secret param; the code also accepts the namespaced `<secret>_DD_API_KEY` |
| `DD_SITE` | `datadoghq.com` | Datadog site for the intake endpoint `https://api.<site>/api/v2/series` |
| `DD_TAGS` | (none) | Comma-separated tags added to every series, e.g. `env:prod,team:data` |
| `METRIC_PREFIX` | `motherduck` | Metric namespace. If you change it, pass `--prefix` to `setup_datadog.py` |
| `WINDOW_MINUTES` | `5` | Window size for the first run and for stateless mode. Match the cron |
| `DELAY_SECONDS` | `180` | How far behind "now" the window ends, to let `query_history` settle |
| `STATE_TABLE` | `datadog_exporter.main.state` | Watermark table (`database.schema.table`); `""` disables state |
| `TOP_USERS` | `20` | Busiest users per window that get `queries.by_user.*` series; `0` disables |
| `TOP_DIVES` | `20` | Busiest Dives per window that get `dives.queries` / `viewers_by_dive` / `latency.max_ms` series; `0` disables |
| `STORAGE_TOP_DATABASES` | `25` | Largest databases (by active bytes) that get per-database `storage.bytes` series; `0` disables. Totals are always sent |
| `FLIGHT_RUN_SCOPE` | `own` | Which Flights get run metrics: `own`, `scheduled` (every scheduled Flight the token can see), `all`, or `none` |
| `FLIGHT_RUNS_BUDGET_SEC` | `60` | Time budget for the Flight-runs collector (about 0.5 s per Flight); it stops and warns when spent |
| `SNAPSHOT_METRICS` | `true` | Read `database_snapshots` for write activity; set `false` in very large organizations |
| `DRY_RUN` | `false` | Print the series and skip the POST; smoke-test without a key |
| `MOTHERDUCK_TOKEN` | (Flight-injected) | Attached automatically to a Flight; export it for local runs |
| Schedule | `*/5 * * * *` | Set with `--schedule` on `deploy_flight.py` or `MD_UPDATE_FLIGHT` |
| Monitor thresholds and `@` handles | see `monitors.json` | Edit the JSON, re-run `setup_datadog.py` |

## Run it

Prerequisites: a MotherDuck account and access token, a Datadog API key, and
for the dashboard/monitors a Datadog application key with `dashboards_write`
and `monitors_write`. [`uv`](https://docs.astral.sh/uv/) runs the scripts with
pinned dependencies.

### 1. Smoke-test locally

```bash
export MOTHERDUCK_TOKEN=<your-motherduck-token>
DRY_RUN=true uv run --with-requirements requirements.txt flight.py
```

This prints the window, each collector's outcome, the slowest queries and a
sample of the series without posting anything, and leaves the watermark where
it was, so the first real run still exports this window. Then post for real:

```bash
export DD_API_KEY=<datadog-api-key>
export DD_SITE=datadoghq.com
uv run --with-requirements requirements.txt flight.py
```

Metrics appear under `motherduck.*` in **Metrics > Explorer** within a minute.

### 2. Deploy as a Flight

Store the API key as a MotherDuck **Flights secret** named `datadog` with one
param, `DD_API_KEY`. The quickest path is the UI, which prefills the names
without the value ever leaving your browser:
<https://app.motherduck.com/settings/secrets?action=create&type=flights&name=datadog&params=DD_API_KEY>.
Or from a write-enabled SQL connection:

```sql
CREATE SECRET datadog IN motherduck (
  TYPE flights,
  PARAMS MAP { 'DD_API_KEY': '<datadog-api-key>' }
);
```

Then register the Flight. [`deploy_flight.py`](deploy_flight.py) resolves it by
name through `MD_LIST_FLIGHTS()`, so the same command creates it the first time
and updates it after you edit `flight.py`:

```bash
export MOTHERDUCK_TOKEN=<token that can manage Flights>
uv run --with-requirements requirements.txt deploy_flight.py \
  --secret datadog \
  --config DD_SITE=datadoghq.com --config DD_TAGS=env:prod \
  --schedule "*/5 * * * *" --max-runtime 240 \
  --run
```

`--run` triggers one run, polls it to completion and prints its log, so the
first deploy doubles as the end-to-end test. Pass `--token-name <label>` to run
with a specific access token (an org admin's token unlocks storage metrics;
list labels with `SELECT * FROM md_access_tokens()`), and `--max-runtime` to cap a run
(keep it below the schedule interval, see Caveats).

Without the script, call the SQL surface directly: `MD_CREATE_FLIGHT` with
`source_code` = `flight.py`, `requirements_txt` = `requirements.txt`,
`flight_secret_names := ['datadog']`, `config := MAP {'DD_SITE': 'datadoghq.com'}`
and `schedule_cron := '*/5 * * * *'`; trigger with `MD_RUN_FLIGHT` and read the
log with `MD_GET_FLIGHT_LOGS`.

### 3. Create the dashboard and monitors

```bash
export DD_API_KEY=<datadog-api-key>
export DD_APP_KEY=<datadog-application-key>
export DD_SITE=datadoghq.com
uv run --with httpx datadog/setup_datadog.py
```

The script prints the dashboard URL and the monitor ids. Edit the JSON (for
instance the `@slack-...` handles and thresholds in `monitors.json`) and re-run
it to update in place; add `--no-monitors` to touch only the dashboard, or
`--prefix <METRIC_PREFIX>` if you renamed the metrics.

### Verify

- `SELECT * FROM datadog_exporter.main.state` shows the last exported window
  advancing every five minutes.
- In Datadog, `motherduck.exporter.heartbeat` is 1 on every run and
  `motherduck.exporter.collector_ok` is 1 for every collector you expect
  (`storage_info` will be 0 for a non-admin token).
- The Flight's run log lists each metric with its point count and the five
  slowest queries of the window.

## Common errors

A failing collector logs `WARNING collector <name> failed: <message>` in the
Flight's run log and sets `exporter.collector_ok` to 0 for that collector; the
other collectors still ship. Search for the message text:

- **`Query History is not available on your plan. Consider upgrading to the
  Business Plan.`** (`query_history`, `compute_usage`, `agent_usage`): the
  organization is not on the Business plan. The other collectors keep working.
- **`Missing permission for query history. Ask an organization admin to grant
  you access.`** (`query_history`, `compute_usage`, `agent_usage`): the Flight
  token's user lacks the permission to view query history. Give it the
  **Admin** or **Builder** preset.
- **`Table ... does not exist`** (`compute_usage`, `agent_usage`,
  `database_snapshots`): the duckdb client is older than 1.5.6. Keep the pin in
  `requirements.txt`.
- **`User not authorized`** (`storage_info`): the Flight owner is not an admin
  (see Caveats).
- **`The AI session cap was reached. An organization admin can raise the cap
  under Settings > AI Features, or contact MotherDuck support.`** This one is not
  an exporter failure: it shows up in `query_history.error_message` (and in
  `queries.errors`) for users' queries that call the AI SQL functions
  (`prompt()`, `embedding()`, `prompt_jev()`). That cap is separate from the
  agent AI-unit budget that the `agent.ai_units_24h` monitor watches, which is
  only an alert threshold in Datadog and blocks nothing.

## Security

- **Secrets never touch code or config.** The Datadog API key is read from the
  environment (`DD_API_KEY` or the namespaced `datadog_DD_API_KEY` injected by
  the Flights secret). The MotherDuck token is injected by the runtime. Neither
  is logged; the one place a Datadog error body is printed is truncated and
  never echoes the key.
- **Identifier validation.** `STATE_TABLE` is split on `.` and each part is
  checked against `^[A-Za-z_][A-Za-z0-9_]*$` before it is interpolated into
  `CREATE`/`INSERT` statements. Every other SQL value (window bounds, user
  limits, Flight ids) is a bound parameter.
- **Tag sanitising.** User names, database names and error types become
  Datadog tag values; they are lower-cased and restricted to
  `[a-z0-9_\-:./]` so a strange name cannot break a query or inject a tag.
- **Read mostly.** The exporter reads metadata views and writes exactly one
  row to the state table. A read-write token is needed only for that table;
  the MotherDuck UI's Flights default token works.
- **What leaves MotherDuck.** Metric values and tags, including user names,
  database names, Flight names and agent usage per user, are sent to Datadog.
  Agent prompts and answers never are; `agent_usage` holds only timings and
  AI units. Query text never is;
  only the Flight log shows the slowest queries, and only to people who can
  read the Flight.
- **Datadog keys.** The Flight needs only an API key (write metrics). The
  application key for `setup_datadog.py` is for a one-off local run; scope it
  to `dashboards_write` and `monitors_write`.

## Learn more

- [`flight.py`](flight.py): the exporter. Collectors are small functions near
  the bottom; add a metric by writing a query and calling `series.add(...)`.
- [`deploy_flight.py`](deploy_flight.py): register, update and run the Flight
  through `MD_CREATE_FLIGHT` / `MD_UPDATE_FLIGHT` / `MD_RUN_FLIGHT`.
- [`datadog/`](datadog/): `dashboard.json`, `monitors.json`, `setup_datadog.py`, and the
  dashboard screenshot.
- [`assets/`](assets/): the architecture diagram (`architecture.svg` is the
  editable source).
- [`tests/`](tests/): unit tests for series batching, tag cleaning, window
  arithmetic, and the usage collectors run against local stand-ins of the
  views (`uv run --with pytest --with-requirements requirements.txt -m pytest`).
- MotherDuck metadata views: [`query_history`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/query_history/),
  [`recent_queries`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/recent_queries/),
  [`compute_usage`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/compute_usage/),
  [`agent_usage`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/agent_usage/),
  [`database_snapshots`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/database_snapshots/),
  [`storage_info`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/storage_info/).
- Datadog: [Submit metrics API](https://docs.datadoghq.com/api/latest/metrics/#submit-metrics),
  [custom metrics billing](https://docs.datadoghq.com/account_management/billing/custom_metrics/),
  [Dashboards API](https://docs.datadoghq.com/api/latest/dashboards/),
  [Monitors API](https://docs.datadoghq.com/api/latest/monitors/).
- For Flight mechanics (secrets, schedules, versions, logs) use the MotherDuck
  MCP `get_flight_guide` tool; for anything about the metadata views, `ask_docs_question`.
