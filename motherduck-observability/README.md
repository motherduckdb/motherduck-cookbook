---
title: Monitor MotherDuck From MotherDuck
id: motherduck-observability
description: >-
  Two scheduled Flights and a Dive that monitor a MotherDuck organization
  without an external observability tool: a collector that aggregates query
  history, running queries, active users, Duckling and AI agent usage with an
  estimated cost, storage, table-level lineage, access tokens, Flight runs,
  Dives and Guides into typed tables every five minutes, an alert rules Flight
  that evaluates nine rules over those tables and posts to Slack, and a Dive
  that shows it all with drill-down into the live query log. Use when a data,
  platform or SRE team wants dashboards and alerts for MotherDuck with the
  history kept in MotherDuck and read by anyone in the organization.
type: example
category: observability
features: [flights, dives, shares]
tags: [alerting, slack, python]
prompt: >-
  I want to monitor my MotherDuck organization from inside MotherDuck: query
  throughput, latency, errors, spills, running queries, active users, compute
  and AI usage with cost, storage, lineage, tokens, Flight runs, Dive usage and
  Guides stored as tables, shown on a Dive
  and alerting to Slack, running under a service account. Help me adapt the
  "Monitor MotherDuck From MotherDuck" recipe to my own organization, using it
  as a guide: https://motherduck.com/docs/cookbook/motherduck-observability
published_date: 2026-10-14
---
# Monitor MotherDuck From MotherDuck

Two scheduled Flights and a Dive that monitor a MotherDuck organization from
inside MotherDuck. The collector Flight reads MotherDuck's own metadata views
(`md_information_schema.query_history`, `recent_queries`, `compute_usage`,
`agent_usage`, `storage_info`, `md_access_tokens()`, `MD_LIST_FLIGHTS()`,
`MD_LIST_DIVES()`, ...) every five minutes and aggregates them into typed
tables; the alert rules Flight evaluates nine rules over those tables and posts
to Slack; the Dive shows the nine dashboard groups of the
[Monitor MotherDuck in Datadog](https://motherduck.com/docs/cookbook/motherduck-datadog)
recipe plus compute and AI usage with an estimated cost and a lineage graph of
which Flights, Dives and clients read and write which tables, read through a
share of the metrics database.

It demonstrates three MotherDuck patterns: **a Flight as a metrics collector**
that aggregates server-side with `INSERT ... SELECT` (no rows leave
MotherDuck), **a Flight as an alerting rule engine** with its own state and
ledger tables, and **a Dive over a share** as the dashboard, whose numbers
link to the matching rows of the live query log.
Both Flights, the database, its share and the Dive are owned by one service
account, so nothing depends on a person's credentials; the only external
credential is a Slack webhook stored as a Flights secret.

It needs a **Business or Enterprise plan**: `md_information_schema.query_history`
and `recent_queries`, which almost every collector reads, are Business-plan
views, and scheduled (cron) Flights are not available on Lite without a card
on file. The service account that runs it needs the **Builder** preset role
at least (query history, compute and AI usage) or **Admin** (adds storage
metrics, org-wide Flight counts and members); see [Security](#security).

![The observability Dive: Overview tab with clickable KPIs, firing alerts and query charts](assets/dive.png)

## How it works

![Architecture: the collector Flight reads md_information_schema into md_observability every five minutes; the alert rules Flight evaluates it two minutes later and posts to Slack with deep links into the Dive; the Dive reads the database through a share](assets/architecture.png)

Each run of [`flight.py`](flight.py):

1. **Picks a window.** The window ends three minutes ago (`DELAY_SECONDS`,
   because `query_history` lags live traffic by one to two minutes) and starts
   where the previous run stopped. That watermark lives in the one-row `state`
   table, so late or skipped runs never double-count or drop a minute. The
   first run starts `BACKFILL_HOURS` back (default 24 h); a gap after a paused
   schedule is caught up `MAX_CATCHUP_HOURS` per run.
2. **Aggregates completed queries per minute** from `query_history`, bucketed
   by `end_time`: counts, spill and transfer bytes and max/avg latency by query
   type, instance type and status (`query_minutes`); p50/p95/p99 latency and
   queue wait (`query_latency_minutes`); errors by `error_type`
   (`query_error_minutes`); the same measures at the full user, client, DuckDB
   version, query type, instance type, status and error type grain
   (`query_detail_minutes`, what the Dive's filters run on; `client` is UI,
   Dive, Flight, MCP, dbt, ... read from `user_agent`); and, because every
   query a Dive runs carries `md-dives/v1(<dive_id>)` in `user_agent`, queries,
   viewers and errors per Dive for the busiest `TOP_DIVES` Dives
   (`dive_minutes`); queries, errors and time per Flight run for the busiest
   `TOP_FLIGHTS` Flights, read from the `md-flights(<id>,run_id=<run>)` tag
   (`flight_query_runs`). The `SLOW_QUERIES` slowest queries of the window
   land in `slow_queries` with a truncated text, and the `QUERY_SHAPES`
   costliest repeated queries in `query_shapes` (text with literals and
   numbers masked, grouped, ranked by total elapsed time).
3. **Parses table-level lineage** from the text of every query in the window:
   which tables and files each Flight, Dive and other client (dbt, Airflow, a
   service account's scripts, the UI) read and wrote (`lineage_edges`). The
   parsing is regular expressions run inside MotherDuck, so it is a heuristic;
   see [Caveats](#caveats).
4. **Rewrites hourly usage** for the last `USAGE_LOOKBACK_HOURS`, because these
   views land late and their latest hour keeps filling in: Duckling uptime and
   Duckling hours per user, size and read-scaling flag (`compute_hours`, from
   `compute_usage`), AI agent runs, sessions and AI units (`agent_hours` and
   `agent_sessions`, from `agent_usage`) and snapshot write volume per database
   (`snapshot_hours`, from `database_snapshots`). The `pricing` table holds the
   list price per Duckling size and per AI unit for the organization's region,
   which the Dive multiplies with usage into an estimated cost. Once an hour
   it also reads daily storage history (`storage_daily`,
   `storage_daily_databases`, `storage_growth`, from `storage_info_history`).
5. **Snapshots point-in-time gauges** into `captured_at`-keyed tables: running
   queries and the age of the oldest one (`recent_queries`), org storage totals
   and the `STORAGE_TOP_DATABASES` largest databases (`storage_info`, admin
   only), databases, access tokens and tokens expiring within 7 days, shares,
   Flights (and the runs that finished in the window for the Flights in
   `FLIGHT_RUN_SCOPE` and the `FAILING_FLIGHTS` with the most failing runs),
   Dives by status with owners and 7-day create/update counts, Guides by
   access and topic, roles, and active users over the window, 24 h, 7 d and
   30 d.
6. **Refreshes the catalogs once an hour**, replacing them rather than keeping
   history: Flights and their instance types, Dives and the databases they
   attach, Guides and the tables, Dives and Flights they reference, members
   with their highest preset role (no emails), and objects created per day.
   Calls that take one request per object (Guide references, Flight versions)
   only fetch what changed, within `CATALOG_BUDGET_SEC` per run.
7. **Records its own health** in `exporter_runs` (one row per run) and
   `collector_runs` (one row per collector per run, with the error if it
   failed), deletes rows older than `RETENTION_DAYS`, and advances the
   watermark.

Every write is idempotent for its window: the rows of the window are deleted
before they are inserted again, so a re-run never double-counts. Every
collector is isolated: if one fails (for example `storage_info` when the token
is not an org admin) the run logs a warning, records `ok = false` in
`collector_runs`, and still writes the rest. The `exporter_runs` table is the
signal that the collector itself is alive.

### Tables

All in `TARGET_DATABASE.TARGET_SCHEMA` (default `md_observability.main`),
created on the first run.

| Table | Key | Rows per run | Contents |
| --- | --- | --- | --- |
| `query_minutes` | `minute`, `query_type`, `instance_type`, `status` | minutes × combinations | queries, spilled queries and bytes, bytes up/down, max/avg latency, max queue wait |
| `query_latency_minutes` | `minute` | minutes | p50/p95/p99 latency and p95 wait of successful queries |
| `query_error_minutes` | `minute`, `error_type` | | failed queries by DuckDB error class |
| `query_detail_minutes` | `minute`, `user_name`, `client`, `duckdb_version`, `query_type`, `instance_type`, `status`, `error_type` | minutes × combinations | the measures of `query_minutes` at the full grain; `client` is `ui`, `dive`, `flight`, `mcp`, `dbt`, `dlt`, `airflow`, `pg_endpoint`, `node`, `python`, `go`, `jdbc` or `other` |
| `dive_minutes` | `minute`, `dive_id` | ≤ `TOP_DIVES` × minutes | queries, distinct viewers, errors, slowest query per Dive |
| `slow_queries` | `window_end` | `SLOW_QUERIES` | slowest queries of the window with user, client, version, instance, wait, spill, error type and truncated text |
| `query_shapes` | `window_end`, `shape_id` | ≤ `QUERY_SHAPES` | costliest repeated queries: masked text, client, main user, users, runs, errors, total and max time, spill, a sample query id |
| `flight_query_runs` | `run_id`, `last_end` | ≤ `TOP_FLIGHTS` runs | queries, errors, query time, slowest query, spill and main error type per Flight run, from `query_history` |
| `lineage_edges` | `window_end`, `object_id`, `access`, `ref` | | one row per Flight, Dive or client, table or file, and read/write: queries, errors, last seen |
| `activity_snapshots` | `captured_at` | 1 | users and ducklings active in the window, active users 24 h / 7 d / 30 d, Dives queried and viewers |
| `duckling_snapshots` | `captured_at`, `instance_type` | | distinct ducklings that served queries in the window |
| `running_queries` | `captured_at` | 1 | queries running right now, distinct users, age of the oldest |
| `running_queries_by_type` | `captured_at`, `query_type`, `instance_type` | | running queries broken down |
| `storage_totals` | `captured_at` | 1 | org-wide bytes by kind, databases with storage, owners (admin only) |
| `storage_snapshots` | `captured_at`, `database_name` | ≤ `STORAGE_TOP_DATABASES` | bytes by kind of the largest databases (admin only) |
| `inventory_counts` | `captured_at`, `entity`, `dimension`, `label` | | databases by type, tokens by type and expiring, Flights by status and schedule status, Dives by status, Guides by access and topic, roles by type |
| `catalog_snapshots` | `captured_at`, `entity` | 2 | Dives and Guides: total, distinct owners, created and updated in 7 days |
| `flight_runs` | `run_id` | runs ended in window | Flight name, status, scheduled flag, start, end, duration |
| `flight_run_snapshots` | `captured_at`, `flight_id` | tracked Flights | pending or running runs per Flight |
| `compute_hours` | `hour`, `user_name`, `duckling_size`, `is_read_scaling` | lookback hours | Ducklings, uptime, Duckling hours and queries |
| `agent_hours` | `hour`, `user_name`, `surface` | lookback hours | AI agent runs, sessions, AI units, run time |
| `agent_sessions` | `session_id` | sessions with a run in the lookback | user, surface, first and last run, runs, AI units |
| `snapshot_hours` | `hour`, `database_name` | lookback hours | snapshots, bytes written and deleted, active bytes |
| `pricing` | `item` | replaced | list price per Duckling size, Flight size and AI unit; `is_org_region` marks the organization's region (`PRICING_REGION`) |
| `storage_daily` / `storage_daily_databases` | `computed_at` (, `database_name`) | hourly | daily org and per-database storage from `storage_info_history` (admin only) |
| `storage_growth` | `database_name` | replaced hourly | databases that grew most over 7 days and since the oldest day kept (admin only) |
| `flight_catalog` / `flight_details` | `flight_id` (, `version`) | replaced | every visible Flight with owner, schedule and status; instance type and runtime limit per version |
| `dive_catalog` / `dive_resources` | `dive_id` | replaced hourly | every Dive with owner and status; the databases and shares each attaches |
| `guide_catalog` / `guide_references` | `guide_id` (, `version`) | replaced hourly | every Guide with topic and access; the tables, Dives, Flights and URLs it references |
| `org_members` | `member_name` | replaced hourly | everyone holding a role, service account flag, highest preset role, roles (no emails) |
| `objects_created_daily` | `day`, `kind` | replaced hourly | Flights, Dives, Guides, shares, roles and databases (admin only) created per day, databases deleted |
| `exporter_runs` | `run_at` | 1 | window, duration, collectors ok/failed, rows written |
| `collector_runs` | `run_at`, `collector` | 9 | success, duration, rows and error per collector |
| `state` | `exporter` | | the watermark |
| `alert_state` | `check_name`, `group_key` | | current status, value, episode start, last notification (written by `alerts.py`) |
| `alert_events` | `evaluated_at` | transitions | old and new status, kind, value, thresholds, whether Slack was posted, the message, example queries as JSON (`details`) and the episode length on resolve (written by `alerts.py`) |
| `alert_rules` | `check_name` | replaced | every rule in `CHECKS`: title, what it measures, thresholds, re-notify interval, runbook, linked Dive view (written by `alerts.py`) |

### Alert rules

- [`alerts.py`](alerts.py) is a second Flight, scheduled two minutes after
  each collection. Each rule in its `CHECKS` list is one SQL query over the
  tables that returns `(group_key, value)` rows, plus warning and critical
  thresholds, a one-line `measures` description and a runbook line. The nine shipped rules are the nine monitors
  of the Datadog recipe: error rate above 2 % / 5 % over 15 minutes, average
  p95 latency above 10 s / 30 s, a query running longer than 15 / 30 minutes,
  more than 25 / 100 GB spilled in 30 minutes per instance type, a failed
  Flight run in the last 30 minutes, an access token expiring within 7 days,
  active storage growing more than 10 % / 25 % in a day, the collector not
  reporting for 15 minutes, and a collector failing on every run for 15
  minutes.
- Each `(rule, group)` has a row in `alert_state`. A transition into
  `warning`/`critical` posts to Slack (one message per run, listing every
  transition), a transition back to `ok` posts a recovery when
  `NOTIFY_ON_RESOLVE` is on, and an alert that keeps firing is re-posted after
  its `renotify_minutes`. A group that stops appearing in a rule's result (a
  Flight with no failed run in the last 30 minutes) is resolved. Every event
  is appended to `alert_events`, which the Dive's Alerts tab reads. Slack is
  posted before the state is written, so a failed webhook fails the run and
  the alert is retried next time instead of being lost. Each event also
  keeps its example queries as JSON and, when an alert resolves, how long the
  episode lasted; every run rewrites `alert_rules` from `CHECKS`, so the Dive
  shows each rule's definition next to its history.
- A message is actionable on its own. Each rule links to the Dive view that
  explains it, and the query-level rules attach up to `DETAIL_ROWS` example
  queries from the live metadata views (query id, duckling id, user, the
  offending value, the query text), each linked to that query in the Dive's
  Query log. A recovery says the value now and how long the episode lasted
  and carries the same examples, so a long-running query that finished
  between two runs is still named. The headline counts what the message
  contains and what is still firing; "all clear" means no rule is firing.

### Dashboard

- [`dive/dive.tsx`](dive/dive.tsx) has fourteen tabs: Overview, Queries,
  Errors, Users, Compute usage, Agent usage, Query log, Dives & Guides,
  Storage, Flights, Lineage, Inventory, Alerts and Collector health. A filter
  bar applies to every tab: a time scope (presets from 1 h to 30 d, or a
  custom UTC window) and filters on user, client, instance type, query type,
  status, error type, DuckDB client version, a text search (query text, Dive
  titles, Flight names, database and owner names) and a query id. Panels that
  cannot be filtered (org-wide percentiles, running queries, snapshots) say so.
- The **Query log** tab is the diagnostic view: it reads MotherDuck's live
  `query_history` with the same filters, so it shows exact percentiles and
  wait times for the filtered set, error messages grouped by type, and the 50
  most recent, slowest, most spilled or longest-queued queries with their
  text. It runs as the person viewing the Dive, so it needs the "view query
  history" permission (Admin and Builder preset roles); Explorers see a note
  instead. Every other tab reads the share and works for anyone the share is
  granted to.
- **Numbers lead to the queries behind them.** KPIs such as error rate,
  slowest query, p99 latency, p95 wait or spilled queries open the Query log
  for the same time scope with the matching filter and sort; firing alerts on
  the Overview open the rule's view; a query id in an alert opens that query.
- **Compute usage** and **Agent usage** show Duckling hours by user and size,
  AI agent runs, sessions and AI units, and an estimated cost: usage times the
  list prices in the `pricing` table for the organization's region. It is an
  estimate from list prices, not an invoice; see [Caveats](#caveats).
- **Lineage** is a graph explorer over `lineage_edges`, Guide references and
  the databases Dives attach: pick a Flight, Dive, Guide, client, table or
  database to see what it reads (upstream) and what reads its output
  (downstream, two hops), so a Dive traces back through its database and
  tables to the Flights that fill them. Drag to move, zoom with the controls
  or ctrl/⌘ + scroll.
- The **Alerts** tab explains each alert: cards for what is firing now (value
  against threshold, since when, what the rule measures, what to do, example
  queries, last Slack post), a timeline of episodes per rule and group, the
  event log with expandable examples, and the rules with their thresholds and
  how often they fired.
- The Dive follows the MotherDuck app's light and dark themes (or a fixed
  choice, kept in the viewer's browser). Tab, scope, filters and sort travel
  with the Dive's URL (`#state=<base64url JSON>`, one key per `useDiveState`
  call), which is what the Slack links use.
- [`deploy_dive.py`](deploy_dive.py) creates a share of the metrics database,
  grants it to the `explorer` role (or the roles you name) and creates or
  updates the Dive over it, so others can open the Dive even though the
  service account owns the data.

![The Lineage tab: the collector Flight with the metadata views it reads, the tables it writes, and the alert rules Flight and the Dive that read them](assets/lineage.png)

## Questions to answer

- Which service account owns the deployment, and which RBAC preset role does
  it hold? **Builder** is the minimum: `query_history` and `recent_queries`
  need the "view query history" permission, which Explorer lacks. **Admin**
  additionally unlocks `storage_info`, `storage_info_history`, org-wide
  `database_snapshots` and role members; without it the Storage tab stays
  empty and the `storage_info` and `storage_history` collectors report as
  failed.
- Where should the tables live (`TARGET_DATABASE`), and who may read them? The
  deploy script grants the share to the `explorer` preset role; pass
  `--grant <role>` (repeatable) to choose roles instead. Members who hold only
  custom roles that do not include Explorer are not covered by the default, so
  check your roles if someone cannot open the Dive. The Dive's Query log tab
  is the exception: it reads live `query_history` as the viewer, so only
  Builders and Admins see it.
- How much history should the first run backfill (`BACKFILL_HOURS`) and how
  long should rows be kept (`RETENTION_DAYS`)? Per-minute tables for a busy org
  grow by roughly 5,000 rows an hour, most of them in `query_detail_minutes`;
  `lineage_edges` can add 5,000 to 10,000 an hour in an org with many
  scheduled jobs (`LINEAGE=false` turns it off).
- Which Slack channel receives alerts, and is its Incoming Webhook stored as a
  Flights secret named `slack`?
- Should warnings page the channel (`ALERT_LEVEL=warning`) or only criticals?
  Should recoveries be posted (`NOTIFY_ON_RESOLVE`)?
- Which Flights should have their runs tracked: only the service account's
  (`FLIGHT_RUN_SCOPE=own`), every scheduled Flight in the org (`scheduled`,
  needs an admin), or all? Each tracked Flight costs one call of about half a
  second per run.
- Which list prices apply? The collector reads the organization's region from
  `md_user_info()` (`PRICING_REGION=auto`); prices are in `PRICING_TIERS` at
  the top of `flight.py`, dated `PRICING_AS_OF`. Update them when MotherDuck's
  pricing changes or if you have negotiated rates.
- Do the thresholds in `CHECKS` match the organization? A quiet org's p95 is
  the slowest query; a large org spills 25 GB routinely.

## Caveats

- **`query_history` and `recent_queries` need Builder; `storage_info` needs
  Admin.** An Explorer-only service account gets `User not authorized` from
  every query collector, so the deployment is useless; a Builder gets it only
  from `storage_info`, where the collector is skipped, not fatal, and the
  `collector_failing` rule says so. A newly granted role took a few minutes to
  apply to Flight runs in testing. `md_access_tokens()` and
  `MD_LIST_FLIGHTS()` only see the service account's own tokens and Flights
  unless it is an admin, so `token_expiring` watches the collector's tokens,
  not everyone's.
- **Per-minute percentiles are noisy on quiet orgs.** With a handful of
  queries per minute, p95 and p99 are effectively the slowest query. The Dive
  averages them per bucket and the `p95_latency` rule averages 15 minutes;
  raise its thresholds or window if it is noisy.
- **"Users" means active users.** `users_24h/7d/30d` count distinct
  `user_name`s in `query_history`, so a user who never queries is not counted
  and service accounts count like people. `org_members` lists everyone who
  holds a role, read with `MD_LIST_ROLE_MEMBERS` per role, which needs an
  admin.
- **Timezones.** The Flight runtime has no timezone configured, so both
  Flights pin `SET TimeZone = 'UTC'` before reading any `TIMESTAMPTZ` column;
  without it the duckdb client raises `'Etc/Unknown'`. Keep that line if you
  add queries. The Dive labels everything in UTC.
- **`recent_queries` is a live view and dislikes some predicates.** A
  `WHERE end_time IS NULL` filter, `ORDER BY start_time` or an unbounded scan
  can fail with an internal MotherDuck error. The collector only runs plain
  aggregates against it and retries each read; keep to that shape.
- **`limit` and `order` are reserved words.** Named arguments to
  `MD_LIST_FLIGHT_RUNS` and `MD_GET_FLIGHT_LOGS` must be double-quoted:
  `"limit" := 20`.
- **Runs must not overlap.** The watermark is read at the start of a run and
  written at the end. A run that finds a previous run of the same Flight still
  `RUNNING` skips itself; cap runs below the schedule interval
  (`--max-runtime 240` with a 5-minute cron).
- **An admin token sees the whole organization.** `MD_LIST_FLIGHTS()` then
  covers every Flight in the org (hundreds in a busy org, about 0.5 s each for
  run metrics), which is why the default scope is `own` and the collector has
  a time budget (`FLIGHT_RUNS_BUDGET_SEC`).
- **The alert value can be up to five minutes old.** Rules read the collector's
  last snapshot, so the example queries attached to a message are fetched live
  and include queries that finished in the meantime.
- **Lineage is parsed, not tracked.** `lineage_edges` comes from regular
  expressions over query text. A table reached through a view or a macro is
  not seen, dynamic SQL is only as visible as its final text, and a name
  written without a database cannot be placed in one, because `query_history`
  does not record the connection's current database; such tables show as
  their own node. Treat the graph as a map of what queries name, not a
  guarantee.
- **Cost is an estimate from list prices.** The Dive multiplies Duckling
  uptime and AI units by the list prices in `pricing`. Discounts, committed
  spend, Pulse (billed per query) and storage are not included, and
  `compute_usage` lags about two hours, so the latest hours read low until
  they settle. Use it to see where compute goes, not to reconcile an invoice.
- **Snapshots cannot be backfilled.** Running queries, storage per database,
  inventory and the catalogs are read as they are at run time. While the
  schedule is paused those charts have a gap that a later run cannot fill;
  the per-minute query tables are filled from `query_history` when the
  collector catches up.
- **Dive titles are recorded at collection time.** `dive_minutes.dive_title`
  is the title when the row was written; group by `dive_id` across renames.
- **The share exposes the whole database, query text included.** The
  `slow_queries` table holds truncated query text; `query_detail_minutes`,
  `lineage_edges`, `compute_hours`, `agent_hours` and `org_members` hold user
  names; `query_shapes` holds query text with literals and numbers masked. Grant the share to a narrower role, set `SLOW_QUERIES=0`,
  or `DETAIL_MINUTES=false` (the Dive's filters then have nothing to run on)
  if that is more than the organization should see. The Query log tab reads
  the viewer's own `query_history`, which MotherDuck already exposes org-wide.
- **One org per deployment.** Both Flights report on the organization of the
  token they run with. Deploy once per organization if you have several.
- **Thresholds are static.** Rules compare against fixed numbers, not against
  a learned baseline; adjust `CHECKS` after a week of data.

## What you'll adjust

Everything is an environment variable. Locally you `export` it; on a Flight it
is a `config` key, except the webhook, which is a Flights secret, and the
alert rules, which are the `CHECKS` list at the top of `alerts.py`.

| Knob | Default | Purpose |
| --- | --- | --- |
| `TARGET_DATABASE` / `TARGET_SCHEMA` | `md_observability` / `main` | Where every table lives; created on first run. Both Flights read it |
| `WINDOW_MINUTES` | `5` | Window size when there is no state and no backfill. Match the cron |
| `DELAY_SECONDS` | `180` | How far behind "now" the window ends, to let `query_history` settle |
| `BACKFILL_HOURS` | `24` | History the first run aggregates; `0` starts with one window |
| `MAX_CATCHUP_HOURS` | `24` | Largest window one run covers after a gap |
| `RETENTION_DAYS` | `90` | Rows older than this are deleted at the end of each run; `0` keeps all |
| `DETAIL_MINUTES` | `true` | Write `query_detail_minutes` (every user; what the Dive filters on); `false` disables |
| `TOP_DIVES` | `20` | Busiest Dives per window that get `dive_minutes` rows; `0` disables |
| `STORAGE_TOP_DATABASES` | `25` | Largest databases that get `storage_snapshots` rows; totals are always written |
| `SLOW_QUERIES` | `5` | Slowest queries per window kept in `slow_queries`; `0` disables |
| `QUERY_SHAPES` | `25` | Costliest repeated query shapes per window kept in `query_shapes`; `0` disables |
| `TOP_FLIGHTS` | `50` | Busiest Flights per window that get `flight_query_runs` rows (every Flight in the org, from `query_history`); `0` disables |
| `LINEAGE` | `true` | Parse table-level lineage into `lineage_edges`; `false` disables |
| `FLIGHT_RUN_SCOPE` | `own` | Which Flights get run metrics: `own`, `scheduled`, `all`, `none` |
| `FLIGHT_RUNS_BUDGET_SEC` | `60` | Time budget for the Flight-runs collector (about 0.5 s per Flight) |
| `FAILING_FLIGHTS` | `10` | Also track runs of the Flights with the most failing runs in 24 h, whatever `FLIGHT_RUN_SCOPE` says; `0` disables |
| `USAGE_LOOKBACK_HOURS` | `6` | Hours of `compute_usage`, `agent_usage` and `database_snapshots` rewritten every run; raise once to backfill |
| `PRICING_REGION` | `auto` | Region whose list prices the estimated cost uses; `auto` reads it from `md_user_info()` |
| `PRICING_TIERS` / `AI_UNIT_USD` | list prices | Python constants at the top of `flight.py`: USD per Duckling uptime hour by size and region, per Flight hour, per AI unit, dated `PRICING_AS_OF` |
| `CATALOG_BUDGET_SEC` | `30` | Time budget per run for per-object catalog calls (Guide references, Flight versions) |
| `COLLECTORS` | (all) | Comma-separated collectors for a one-off partial run, e.g. `usage,storage_history`; a partial run never moves the watermark |
| `CHECKS` | nine rules | The alert rules: name, title, SQL returning `(group_key, value)`, `op`, `warning`, `critical`, `unit`, `renotify_minutes`, `runbook`, optional `details` SQL and the `dive` view to link |
| `SLACK_WEBHOOK_URL` | (secret) | Slack Incoming Webhook. Flights secret param; the code also accepts the namespaced `slack_SLACK_WEBHOOK_URL` |
| `ALERT_LEVEL` | `warning` | Lowest status that posts to Slack: `warning` or `critical` |
| `NOTIFY_ON_RESOLVE` | `true` | Post a recovery message when an alert returns to ok |
| `DETAIL_ROWS` | `3` | Example queries attached to a query-level alert and its recovery; `0` disables |
| `DIVE_URL` | (none) | The observability Dive; appended to every Slack message and the base of the deep links |
| `ALERT_SOURCE` | `MotherDuck` | Label in the Slack headline, e.g. the org or environment |
| `DRY_RUN` | `false` | Collector: run everything in a transaction and roll it back. Rules: evaluate and print, no Slack, no state |
| `MOTHERDUCK_TOKEN` | (Flight-injected) | Attached automatically to a Flight; `.env` holds the service account's token for local runs |
| Schedules | `*/5 * * * *` and `2-59/5 * * * *` | Set with `--schedule` on `deploy_flight.py` or `MD_UPDATE_FLIGHT`; the rules run two minutes after the collector |
| Instance size | `F4` | `--instance-type` on `deploy_flight.py` (`instance_type` in `MD_CREATE_FLIGHT`). The smallest runner is enough: the aggregation runs inside MotherDuck and the Flights only move small result sets |
| Share audience | `explorer` | `--grant <role>` on `deploy_dive.py`, repeatable; members with only custom roles that lack Explorer are not covered by the default |
| Dive status | `draft` | `--status ready` (or `endorsed`, admins only) on `deploy_dive.py` |

## Run it

Prerequisites: a MotherDuck organization on a Business or Enterprise plan
where you can create a service account and assign it a role (the Admin preset
role), and a Slack workspace where you can create an Incoming Webhook.
[`uv`](https://docs.astral.sh/uv/) runs the scripts with pinned dependencies.

### 1. Create the service account

Everything is owned by one service account, so the deployment survives people
leaving and credential rotations. As an organization admin,
[`setup_service_account.py`](setup_service_account.py) creates it, mints a
read/write token, grants it a role and writes the token to a local `.env`
that the deploy scripts read:

```bash
export MOTHERDUCK_ADMIN_TOKEN=<your admin read/write token>   # or log in with the MotherDuck CLI
uv run --with-requirements requirements.txt setup_service_account.py
```

By default the account is `md_observability_svc` with the **Admin** role,
which storage metrics, org-wide Flight counts and role members need; pass `--role builder`
for a narrower account that skips those. Builder is the minimum: a new
service account is an Explorer, and Explorers cannot read `query_history` or
`recent_queries`, so the script refuses to skip the grant unless you pass
`--role none` and arrange the role yourself. The same steps in the UI:
**Settings > Service accounts > Create service account**, then **Create
token** (Read/Write), then grant the role; see
[Service accounts](https://motherduck.com/docs/key-tasks/service-accounts-guide/).
Every command below runs as that token:

```bash
set -a; source .env; set +a      # exports MOTHERDUCK_TOKEN
```

### 2. Smoke-test locally

```bash
DRY_RUN=true uv run --with-requirements requirements.txt flight.py
```

This creates the database and tables, aggregates the first window (24 hours
with the default `BACKFILL_HOURS`), prints each collector's outcome and row
count, then rolls everything back. Drop `DRY_RUN` to write for real; the
tables fill in a few seconds and
`SELECT * FROM md_observability.main.exporter_runs` shows the run.

### 3. Deploy the collector as a Flight

[`deploy_flight.py`](deploy_flight.py) resolves a Flight by name through
`MD_LIST_FLIGHTS()`, so the same command creates it the first time and updates
it after you edit the source:

```bash
uv run --with-requirements requirements.txt deploy_flight.py \
  --source flight.py --name md-observability-collector \
  --schedule "*/5 * * * *" --max-runtime 240 \
  --config FLIGHT_RUN_SCOPE=scheduled --run
```

`--run` triggers one run, polls it to completion and prints its log, so the
first deploy doubles as the end-to-end test. Both Flights deploy on the
smallest runner (`F4`, half a vCPU and 4 GB) because the work happens inside
MotherDuck; pass `--instance-type F16` if a run ever fails from memory
pressure. Without the script, call the SQL surface directly: `MD_CREATE_FLIGHT`
with `source_code` = `flight.py`, `requirements_txt` = `requirements.txt`,
`config := MAP {...}`, `schedule_cron := '*/5 * * * *'` and
`instance_type := 'F4'`; trigger with `MD_RUN_FLIGHT` and read the log with
`MD_GET_FLIGHT_LOGS`.

### 4. Deploy the dashboard

```bash
uv run --with-requirements requirements.txt deploy_dive.py --status ready
```

The script creates a restricted share of the metrics database, grants READ to
the `explorer` preset role (pass `--grant <role>`, repeatable, to choose
roles instead; members who hold only custom roles without Explorer need one of
the granted roles), substitutes the share URL into `dive/dive.tsx`,
creates the Dive (or updates it in place when a Dive with the same title
exists) and prints its URL. Open it: the Overview tab shows the backfilled
history right away.

### 5. Deploy the alert rules as a Flight

Create one Incoming Webhook for the channel that should receive alerts (see
the [Slack docs](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks/):
**api.slack.com/apps > Create New App > Incoming Webhooks > Add New Webhook to
Workspace**). Store it as a MotherDuck **Flights secret** of the service
account (a Flight only sees its owner's secrets), named `slack` with one param,
`SLACK_WEBHOOK_URL`. Add the URL to the local `.env` next to the token
(`SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...`) and let the deploy
below create the secret from it with `--secret-from-env`; the value never
appears on the command line or in logs. Or from a write-enabled SQL connection
as the service account:

```sql
CREATE SECRET slack IN motherduck (
  TYPE flights,
  PARAMS MAP { 'SLACK_WEBHOOK_URL': 'https://hooks.slack.com/services/...' }
);
```

Smoke-test the rules first (no Slack, no state written), then deploy two
minutes behind the collector so it always evaluates fresh rows:

```bash
DRY_RUN=true uv run --with-requirements requirements.txt alerts.py

uv run --with-requirements requirements.txt deploy_flight.py \
  --source alerts.py --name md-observability-alerts \
  --secret-from-env slack=SLACK_WEBHOOK_URL \
  --schedule "2-59/5 * * * *" --max-runtime 120 \
  --config DIVE_URL=https://app.motherduck.com/dives/<dive id> --run
```

`--secret-from-env` creates (or replaces) the secret and attaches it; on later
deploys `--secret slack` attaches the existing one. The first run posts
nothing unless a rule is already beyond its threshold; to prove the webhook
works, lower a threshold in `CHECKS` (for example set `p95_latency`'s
`warning` to `1000`) for one local run, and the next scheduled run posts the
recovery.

### Verify

- `SELECT * FROM md_observability.main.exporter_runs ORDER BY run_at DESC LIMIT 5`
  shows a row every five minutes with `collectors_failed = 0` (or more with a
  Builder token, where the admin-only storage collectors fail).
- `SELECT * FROM md_observability.main.alert_state` lists every rule with its
  current status; the Dive's Collector health and Alerts tabs show the same.
- The Flight run logs list each collector with its duration and row count, and
  each rule with its value and decision.

### Upgrade an existing deployment

Redeploy both Flights and the Dive with the commands above; config, schedules
and secrets are kept. New tables are created on the next run, and
`alert_events` gains its new columns in place. The usage tables start with the
last `USAGE_LOOKBACK_HOURS`; for more history run the collector once locally
with `COLLECTORS=usage USAGE_LOOKBACK_HOURS=720`. Versions before this one
deleted the previous window of `slow_queries` on every run, so that table held
only the latest five minutes; it keeps its full history from the upgrade on.

### Pause and resume

[`pause_resume.py`](pause_resume.py) stops both Flights without deleting
anything, and brings them back in the right order: the collector runs once
before the alert rules return, so `collector_not_reporting` stays quiet.

```bash
uv run --with-requirements requirements.txt pause_resume.py status
uv run --with-requirements requirements.txt pause_resume.py pause
uv run --with-requirements requirements.txt pause_resume.py resume --from gap   # fill the paused period
uv run --with-requirements requirements.txt pause_resume.py resume --from now   # skip it
```

`--from gap` backfills the paused period from `query_history`, 24 hours per
run. `--from now` moves the watermark to the present, so the per-minute query
charts show a gap instead. Add `--dry-run` to see the steps first.

## Security

- **One identity, scoped by role.** Deploy with the service account's token
  and it owns the database, the share, both Flights and the Dive. It needs the
  **Builder** preset role for `query_history`, `recent_queries`,
  `compute_usage` and `agent_usage` (the "view query history" permission,
  which Explorer does not have) and **Admin** only if you also want storage
  metrics, org-wide Flights and snapshots, and role members.
- **Secrets never touch code or config.** The webhook is read from the
  environment (`SLACK_WEBHOOK_URL` or the namespaced `slack_SLACK_WEBHOOK_URL`
  injected by the Flights secret). The MotherDuck token is injected by the
  runtime. Neither is logged.
- **Identifier validation.** `TARGET_DATABASE` and `TARGET_SCHEMA` are checked
  against `^[A-Za-z_][A-Za-z0-9_]*$` before they are interpolated into DDL and
  DML; so are the share, database and role names in `deploy_dive.py`. Every
  other SQL value (window bounds, limits, Flight ids, Dive content) is a bound
  parameter. Rule SQL in `CHECKS` is code you own, not user input.
- **What the share exposes.** Everything the collector writes, which includes
  user names, Dive titles, Flight names, database and table names, member
  names with their roles, compute and AI usage per user, masked query shapes
  and truncated query text of the slowest queries. Grant the share to
  narrower roles than `explorer` if that is more than the organization should
  see, or turn off tables with `SLOW_QUERIES=0`, `QUERY_SHAPES=0`,
  `LINEAGE=false` and `DETAIL_MINUTES=false`.
- **What leaves MotherDuck.** Only the Slack messages: rule names, group keys
  (a Flight name, an instance type, a collector name, a token type), values,
  the runbook text and, for query-level rules, the example queries with their
  user, duckling id and truncated text. Set `DETAIL_ROWS=0` to keep query text
  and user names out of Slack.
- **Read mostly.** The collector reads metadata views and writes only to
  `TARGET_DATABASE`. The alert rules read that database and the live metadata
  views, and write only the three `alert_*` tables.

## Learn more

- [`flight.py`](flight.py): the collector. Collectors are small functions
  near the bottom; add a table by adding it to `TABLES` and writing an
  `INSERT ... SELECT` in the collector that fills it.
- [`alerts.py`](alerts.py): the rules engine. Add a rule by appending to
  `CHECKS`; `tests/test_alerts.py` runs every rule against the schema.
- [`dive/dive.tsx`](dive/dive.tsx): the dashboard. Every chart is a bucketed,
  gap-filled time series built by `seriesSql` or `keyedSql`; add a panel with
  one of them and a `Lines`, `Stacked` or `Table` component.
- [`pause_resume.py`](pause_resume.py): pause and resume both schedules
  without losing state, with or without backfilling the gap.
- [`setup_service_account.py`](setup_service_account.py): the service account,
  its token and role through the Admin REST API and `GRANT ROLE`.
- [`deploy_flight.py`](deploy_flight.py) and [`deploy_dive.py`](deploy_dive.py):
  register, update and run through `MD_CREATE_FLIGHT` / `MD_UPDATE_FLIGHT` /
  `MD_RUN_FLIGHT` and `MD_CREATE_DIVE` / `MD_UPDATE_DIVE_CONTENT`.
- [`tests/`](tests/): unit tests for both Flights, from the collector's DDL
  and window arithmetic to every alert rule and the notification state machine
  (`uv run --with pytest --with-requirements requirements.txt -m pytest`).
- [`assets/`](assets/): the Dive screenshots and the architecture diagram
  (`architecture.svg` is the editable source).
- The sibling recipe [Monitor MotherDuck in Datadog](https://motherduck.com/docs/cookbook/motherduck-datadog)
  collects the same metrics for Datadog; [Alert on Stale Tables From a Flight](https://motherduck.com/docs/cookbook/flight-freshness-alert)
  is the single-rule version of the alerting pattern.
- MotherDuck metadata views: [`query_history`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/query_history/),
  [`recent_queries`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/recent_queries/),
  [`storage_info`](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/md_information_schema/storage_info/);
  [service accounts](https://motherduck.com/docs/key-tasks/service-accounts-guide/);
  [shares and roles](https://motherduck.com/docs/sql-reference/motherduck-sql-reference/create-share/).
- For Flight mechanics (secrets, schedules, versions, logs) use the MotherDuck
  MCP `get_flight_guide` tool; for Dive authoring, `get_dive_guide`; for the
  metadata views, `ask_docs_question`.
