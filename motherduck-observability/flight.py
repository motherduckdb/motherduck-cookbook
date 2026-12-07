"""Collect MotherDuck operational metrics into MotherDuck tables.

A single-file MotherDuck Flight. Each run:

1. picks a time window contiguous with the previous run (the watermark lives
   in a one-row `state` table in the target database);
2. aggregates `md_information_schema.query_history` for that window into
   per-minute tables: org-wide query counts and latency percentiles, a
   detailed table at the (user, client, DuckDB version, query type,
   instance type, status, error type) grain that the Dive filters on, and
   per-Dive activity, per-Flight-run activity and the costliest query shapes;
   plus table-level lineage (which tables and files each Flight, Dive and
   client read and wrote, parsed from the query text). The aggregation runs
   server-side as `INSERT ... SELECT`, so no query rows leave MotherDuck;
3. rewrites the last USAGE_LOOKBACK_HOURS of hourly usage from
   `compute_usage` (Duckling uptime and Duckling hours), `agent_usage` (AI
   agent runs and AI units) and `database_snapshots` (writes per database),
   plus daily storage from `storage_info_history`;
4. snapshots point-in-time gauges into timestamped tables: running queries,
   storage per database, databases, access tokens, Flights (and their recent
   runs), Dives, Guides, roles, shares, active users; and once an hour
   refreshes the catalogs: Dives and the databases they attach, Guides and what
   they reference, members, objects created per day, Flight instance types;
5. records its own health in `exporter_runs` and `collector_runs`, prunes rows
   older than `RETENTION_DAYS`, and advances the watermark.

Every collector is isolated: if one fails (for example `storage_info` needs an
org admin), the run logs a warning, records `ok = false` for that collector in
`collector_runs`, and still writes the rest.

Every write is idempotent for its window: a table's rows for the window are
deleted before they are inserted again, so a re-run of a window (after a
failed run, or a manual backfill) never double-counts.

Configuration is read from environment variables so the same file runs locally
(`uv run --with-requirements requirements.txt flight.py`) and as a Flight
(where `config` keys arrive as env vars). See the README "What you'll adjust".
"""

from __future__ import annotations

import datetime as dt
import os
import re
import sys
import time

import duckdb

# ---- Configuration (env vars; set them as Flight `config`) -----------------
# Database and schema that hold every metrics table. Created on first run.
TARGET_DATABASE = os.environ.get("TARGET_DATABASE", "md_observability")
TARGET_SCHEMA = os.environ.get("TARGET_SCHEMA", "main")
# Size of the window a run covers when there is no state yet and BACKFILL_HOURS
# is 0. Match the cron interval (a `*/5 * * * *` schedule pairs with 5).
WINDOW_MINUTES = int(os.environ.get("WINDOW_MINUTES", "5"))
# query_history lags live traffic by one to two minutes (measured); the window
# ends this many seconds before "now" so every query in it has landed.
DELAY_SECONDS = int(os.environ.get("DELAY_SECONDS", "180"))
# On the very first run (no watermark yet) start this many hours back, so the
# Dive has history as soon as the Flight is deployed. query_history keeps
# months of history, so this can be large; a day of a busy org aggregates in
# seconds because the work happens inside MotherDuck.
BACKFILL_HOURS = int(os.environ.get("BACKFILL_HOURS", "24"))
# Upper bound on the window one run may cover when catching up after a gap
# (schedule paused, failed runs). A longer gap is covered a chunk per run.
MAX_CATCHUP_HOURS = int(os.environ.get("MAX_CATCHUP_HOURS", "24"))
# Rows older than this are deleted from every time-indexed table at the end of
# a run. 0 keeps everything.
RETENTION_DAYS = int(os.environ.get("RETENTION_DAYS", "90"))
# Per-minute rows at the (user, client, DuckDB version, query type, instance
# type, status, error type) grain, for every user. This is what the Dive's
# filters run on; roughly 2-5x the rows of query_minutes. "false" disables it.
DETAIL_MINUTES = os.environ.get("DETAIL_MINUTES", "true").lower() == "true"
# Per-Dive activity (queries, viewers, errors) for the busiest N Dives per
# window, identified from the `md-dives/v1(<dive_id>)` tag in user_agent.
TOP_DIVES = int(os.environ.get("TOP_DIVES", "20"))
# Per-database storage rows are kept for the N largest databases by active
# bytes (org totals are always written). 0 disables per-database rows.
STORAGE_TOP_DATABASES = int(os.environ.get("STORAGE_TOP_DATABASES", "25"))
# The slowest N queries of each window are stored with a truncated query text
# for triage. 0 disables the table.
SLOW_QUERIES = int(os.environ.get("SLOW_QUERIES", "5"))
# Which Flights get run metrics: "own" (the token's), "scheduled" (every
# scheduled Flight the token can see; org-wide for an admin), "all", or "none".
# Each Flight costs one MD_LIST_FLIGHT_RUNS call (~0.5 s), bounded by
# FLIGHT_RUNS_BUDGET_SEC per run.
FLIGHT_RUN_SCOPE = os.environ.get("FLIGHT_RUN_SCOPE", "own").lower()
FLIGHT_RUNS_BUDGET_SEC = int(os.environ.get("FLIGHT_RUNS_BUDGET_SEC", "60"))
# The hourly usage views (compute_usage, agent_usage, database_snapshots) are
# re-aggregated for this many hours back on every run: compute_usage lands
# about two hours late and its latest hour fills in over time, so a fixed
# window would freeze partial hours. Raise it for a one-off backfill.
USAGE_LOOKBACK_HOURS = int(os.environ.get("USAGE_LOOKBACK_HOURS", "6"))
# Region whose list prices apply to the estimated cost. "auto" reads the
# organization's region from md_user_info(); set a region to override it.
PRICING_REGION = os.environ.get("PRICING_REGION", "auto")
# Busiest Flights per window whose runs land in flight_query_runs (queries a
# Flight sends carry md-flights(<flight_id>,run_id=<run_id>) in user_agent, so
# this covers every Flight in the org without a call per Flight). 0 disables.
TOP_FLIGHTS = int(os.environ.get("TOP_FLIGHTS", "50"))
# Table-level lineage: the tables and files each Flight, Dive and other client
# (dbt, Airflow, a service account's scripts) reads and writes, parsed from the
# query text of every completed query in the window. "false" disables it.
LINEAGE = os.environ.get("LINEAGE", "true").lower() == "true"
# The Dive, Guide and member catalogs are refreshed in the first run of each
# hour. Guide references and Flight instance types take one call per object, so
# only objects whose version changed are fetched, within this budget per run.
CATALOG_BUDGET_SEC = int(os.environ.get("CATALOG_BUDGET_SEC", "30"))
# Repeated queries: the N query shapes (text with literals and numbers masked)
# with the most total elapsed time per window. 0 disables the table.
QUERY_SHAPES = int(os.environ.get("QUERY_SHAPES", "25"))
# Besides FLIGHT_RUN_SCOPE, fetch run status from the runs API for the N Flights
# with the most runs with query errors in the last 24 hours. 0 disables it.
FAILING_FLIGHTS = int(os.environ.get("FAILING_FLIGHTS", "10"))
# Run only these collectors (comma-separated names, e.g. "usage,storage_history")
# for a targeted backfill. A partial run never advances the watermark, so the
# query-history windows are left exactly where they were. Empty runs all.
COLLECTORS = [c.strip() for c in os.environ.get("COLLECTORS", "").split(",") if c.strip()]
# Compute and log everything but roll back instead of committing, and leave the
# watermark alone. Lets you smoke-test against a real org without writing.
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() == "true"
# ---------------------------------------------------------------------------

# List price per hour of Duckling uptime by region and size (Business plan, USD),
# from https://motherduck.com/docs/about-motherduck/billing/pricing/ . Written
# to the `pricing` table on every run; edit here when prices change. Pulse is
# billed per query, not per uptime hour, so its rate is listed but the Dive
# does not apply it to uptime.
PRICING_AS_OF = "2026-12-03"
# Agent chat / Agent Harness usage is billed in AI units at this price in every region.
AI_UNIT_USD = 1.00
PRICING_TIERS = {
    # tier: (label, regions, {size: USD per uptime hour}, {Flight size: USD per runtime hour})
    "tier-1": ("US", ["us-east-1", "us-west-2"],
               {"Pulse": 0.60, "Standard": 2.40, "Jumbo": 4.80, "Mega": 12.00, "Giga": 24.00},
               {"F4": 0.15, "F16": 0.60, "F32": 1.20}),
    "tier-2": ("Europe", ["eu-central-1", "eu-west-1"],
               {"Pulse": 0.73, "Standard": 2.93, "Jumbo": 5.86, "Mega": 14.65, "Giga": 29.30},
               {"F4": 0.18, "F16": 0.73, "F32": 1.46}),
    "tier-3": ("Asia Pacific", ["ap-northeast-1", "ap-southeast-2"],
               {"Pulse": 0.77, "Standard": 3.10, "Jumbo": 6.19, "Mega": 15.48, "Giga": 30.96},
               {"F4": 0.19, "F16": 0.77, "F32": 1.55}),
}
PRICING = [("aws", region, tier, label, size, rate)
           for tier, (label, regions, rates, _flight) in PRICING_TIERS.items()
           for region in regions for size, rate in rates.items()]
# The Python runtime a Flight runs in, billed per hour of run time (the SQL it
# sends runs on a Duckling and is priced as compute).
FLIGHT_PRICING = [("aws", region, tier, label, size, rate)
                  for tier, (label, regions, _rates, flight_rates) in PRICING_TIERS.items()
                  for region in regions for size, rate in flight_rates.items()]

EXPORTER = "md_observability"
RUN_STARTED = time.monotonic()
RETRY_BUDGET_SEC = 90  # no more retries of a flaky view once the run is this old
IDENTIFIER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# Which client issued a query, derived from query_history.user_agent. MotherDuck
# appends a tag per surface (md-dives/v1(<id>), md-flights(<id>,run_id=..),
# mcp-server-motherduck-remote, motherduck-wasm for the UI) after the duckdb
# version; tools such as dbt, dlt and Airflow add their own. Runtime tags win
# over tool tags, so a dbt build inside a Flight counts as "flight".
CLIENT_SQL = """
    CASE
        WHEN user_agent LIKE '%md-flights(%' THEN 'flight'
        WHEN user_agent LIKE '%md-dive%' THEN 'dive'
        WHEN user_agent LIKE '%mcp-server-motherduck%' THEN 'mcp'
        WHEN user_agent LIKE '%motherduck-wasm%' THEN 'ui'
        WHEN user_agent LIKE '% dbt/%' OR user_agent LIKE '%dbt-duckdb%' THEN 'dbt'
        WHEN user_agent LIKE '%dlt/%' THEN 'dlt'
        WHEN user_agent LIKE '%airflow%' THEN 'airflow'
        WHEN user_agent LIKE '%pgendpoint%' THEN 'pg_endpoint'
        WHEN user_agent LIKE '%node-neo-api%' OR user_agent LIKE '%nodejs%' THEN 'node'
        WHEN user_agent LIKE '%jdbc%' THEN 'jdbc'
        WHEN user_agent LIKE '% python/%' THEN 'python'
        WHEN user_agent LIKE '% go%' THEN 'go'
        ELSE 'other'
    END"""
COLLECTOR_NAMES = ("query_history", "lineage", "usage", "storage_info", "storage_history", "inventory",
                   "catalog", "flight_runs", "recent_queries")
FLIGHT_ID_SQL = "lower(regexp_extract(user_agent, 'md-flights\\(([0-9a-fA-F-]{36})', 1))"
FLIGHT_RUN_SQL = "lower(regexp_extract(user_agent, 'run_id=([0-9a-fA-F-]{36})', 1))"
# Dives tag their queries md-dives/v1(<id>) in the app, md-dive-embed/v1(<id>)
# when embedded, and md-dives-mcp-app/v1/v1(<id>,...) inside an MCP client.
DIVE_UA = "user_agent LIKE '%md-dive%'"
DIVE_ID_SQL = "lower(regexp_extract(user_agent, 'md-dives?(?:-embed|-mcp-app)?/v[0-9]+(?:/v[0-9]+)?\\(([0-9a-fA-F-]{36})', 1))"

# Lineage: table names after FROM/JOIN (reads) and after INSERT INTO, CREATE
# TABLE, UPDATE, MERGE INTO, DELETE FROM, ... (writes), parsed with regular
# expressions in MotherDuck after comments and string literals are stripped.
# CTE names and temporary tables are dropped; a name followed by "(" is a table
# function. Files are the bucket and first path segment of a URL read by
# FROM '<url>', read_*(...) or *_scan(...). It is a heuristic: a table a query
# reaches through a view or a macro is not seen, and a name without a database
# resolves to whatever database the connection had selected, which
# query_history does not record (database_name stays NULL).
_IDENT = r'(?:"[^"]+"|[a-z_][a-z0-9_$]*)'
_NAME = _IDENT + r'(?:\s*\.\s*' + _IDENT + r'){0,2}'
LINEAGE_RE = {
    "comment_block": r'(?s)/\*.*?\*/',
    "comment_line": r'--[^\n]*',
    "literal": r"'[^']*'",
    "copy_to": r'(?i)\bcopy\s+(' + _NAME + r')\s+to\b',
    "not_a_read": r'(?i)\b(delete|distinct|is)\s+from\b',
    "from_in_call": r'(?i)\b(extract|trim|substring|overlay)\s*\(\s*[a-z_ ]*\s+from\b',
    "cte": r'(?i)(?:\bwith\s+(?:recursive\s+)?|,)\s*(' + _IDENT + r')\s*(?:\([^()]*\))?\s+as\s+(?:not\s+)?(?:materialized\s+)?\(',
    "temp": r'(?i)\bcreate\s+(?:or\s+replace\s+)?(?:temp|temporary)\s+(?:table|view)\s+(?:if\s+not\s+exists\s+)?(' + _NAME + r')',
    "write": r'(?i)\b(?:insert\s+(?:or\s+(?:replace|ignore)\s+)?into|create\s+(?:or\s+replace\s+)?(?:table|view)|update|merge\s+into'
             r'|delete\s+from|truncate(?:\s+table)?|drop\s+(?:table|view)|alter\s+table|copy)\s+(?:if\s+(?:not\s+)?exists\s+)?(' + _NAME + r')',
    "read": r'(?i)\b(?:from|join)\s+(' + _NAME + r'\s*\(?)',
    "file": r"(?i)(?:\bfrom|read_[a-z_]+\s*\(\s*\[?|_scan\s*\(\s*\[?)\s*'((?:s3a?|gcs?|r2|az|azure|abfss|hf|https?)://[^'/]+(?:/[^'/*{]+)?)",
}
# Words the patterns can pick up that are never tables (ON CONFLICT DO UPDATE SET, FROM VALUES, ...).
LINEAGE_STOPWORDS = ["set", "select", "values", "lateral", "unnest", "only", "where", "on", "using", "as"]

# Every table the Flight owns, with the column that orders it in time (used for
# retention). Tables keyed by `minute` hold per-minute aggregates for a window;
# tables keyed by `captured_at` hold one snapshot per run.
TABLES: dict[str, tuple[str, str]] = {
    "state": ("", "exporter VARCHAR PRIMARY KEY, last_window_end TIMESTAMPTZ, updated_at TIMESTAMPTZ"),
    "exporter_runs": ("run_at", """
        run_at TIMESTAMPTZ, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
        duration_sec DOUBLE, ok BOOLEAN, collectors_ok INTEGER, collectors_failed INTEGER,
        rows_written BIGINT, flight_run_id VARCHAR"""),
    "collector_runs": ("run_at", """
        run_at TIMESTAMPTZ, collector VARCHAR, ok BOOLEAN, duration_sec DOUBLE,
        rows_written BIGINT, error VARCHAR"""),
    "query_minutes": ("minute", """
        minute TIMESTAMPTZ, query_type VARCHAR, instance_type VARCHAR, status VARCHAR,
        queries BIGINT, spilled_queries BIGINT, spilled_bytes BIGINT,
        bytes_uploaded BIGINT, bytes_downloaded BIGINT,
        max_ms DOUBLE, avg_ms DOUBLE, max_wait_ms DOUBLE"""),
    "query_latency_minutes": ("minute", """
        minute TIMESTAMPTZ, ok_queries BIGINT,
        p50_ms DOUBLE, p95_ms DOUBLE, p99_ms DOUBLE, wait_p95_ms DOUBLE"""),
    "query_error_minutes": ("minute", "minute TIMESTAMPTZ, error_type VARCHAR, errors BIGINT"),
    "query_detail_minutes": ("minute", """
        minute TIMESTAMPTZ, user_name VARCHAR, client VARCHAR, duckdb_version VARCHAR,
        query_type VARCHAR, instance_type VARCHAR, status VARCHAR, error_type VARCHAR,
        queries BIGINT, spilled_queries BIGINT, spilled_bytes BIGINT,
        bytes_uploaded BIGINT, bytes_downloaded BIGINT,
        max_ms DOUBLE, avg_ms DOUBLE, max_wait_ms DOUBLE"""),
    "dive_minutes": ("minute", """
        minute TIMESTAMPTZ, dive_id VARCHAR, dive_title VARCHAR,
        queries BIGINT, viewers BIGINT, errors BIGINT, max_ms DOUBLE"""),
    "slow_queries": ("window_end", """
        window_end TIMESTAMPTZ, end_time TIMESTAMPTZ, query_id VARCHAR, user_name VARCHAR, client VARCHAR,
        duckdb_version VARCHAR, instance_type VARCHAR, query_type VARCHAR, status VARCHAR, error_type VARCHAR,
        total_ms DOUBLE, wait_ms DOUBLE, spilled_bytes BIGINT, query_text VARCHAR"""),
    "activity_snapshots": ("captured_at", """
        captured_at TIMESTAMPTZ, window_start TIMESTAMPTZ, window_end TIMESTAMPTZ,
        active_users BIGINT, active_ducklings BIGINT,
        users_24h BIGINT, users_7d BIGINT, users_30d BIGINT,
        dives_active BIGINT, dive_viewers BIGINT"""),
    "duckling_snapshots": ("captured_at", "captured_at TIMESTAMPTZ, instance_type VARCHAR, ducklings BIGINT"),
    "running_queries": ("captured_at", """
        captured_at TIMESTAMPTZ, running BIGINT, running_users BIGINT, oldest_age_sec DOUBLE"""),
    "running_queries_by_type": ("captured_at", """
        captured_at TIMESTAMPTZ, query_type VARCHAR, instance_type VARCHAR, running BIGINT"""),
    "storage_snapshots": ("captured_at", """
        captured_at TIMESTAMPTZ, database_name VARCHAR, owner VARCHAR, transient BOOLEAN,
        active_bytes BIGINT, historical_bytes BIGINT, retained_for_clone_bytes BIGINT, failsafe_bytes BIGINT"""),
    "storage_totals": ("captured_at", """
        captured_at TIMESTAMPTZ, databases BIGINT, owners BIGINT,
        active_bytes BIGINT, historical_bytes BIGINT, retained_for_clone_bytes BIGINT,
        failsafe_bytes BIGINT, total_bytes BIGINT"""),
    "inventory_counts": ("captured_at", """
        captured_at TIMESTAMPTZ, entity VARCHAR, dimension VARCHAR, label VARCHAR, count BIGINT"""),
    "catalog_snapshots": ("captured_at", """
        captured_at TIMESTAMPTZ, entity VARCHAR, total BIGINT, owners BIGINT,
        created_7d BIGINT, updated_7d BIGINT"""),
    "flight_runs": ("ended_at", """
        flight_id VARCHAR, flight_name VARCHAR, run_id VARCHAR, run_number BIGINT, status VARCHAR,
        is_scheduled BOOLEAN, started_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, duration_sec DOUBLE"""),
    "flight_run_snapshots": ("captured_at", """
        captured_at TIMESTAMPTZ, flight_id VARCHAR, flight_name VARCHAR, in_flight BIGINT"""),
    # Hourly usage, re-aggregated for the last USAGE_LOOKBACK_HOURS every run.
    "compute_hours": ("hour", """
        hour TIMESTAMPTZ, user_name VARCHAR, duckling_size VARCHAR, is_read_scaling BOOLEAN,
        ducklings BIGINT, uptime_sec DOUBLE, duckling_hours DOUBLE, queries BIGINT"""),
    "agent_hours": ("hour", """
        hour TIMESTAMPTZ, user_name VARCHAR, surface VARCHAR,
        runs BIGINT, sessions BIGINT, ai_units DOUBLE, run_sec DOUBLE, max_run_sec DOUBLE"""),
    "snapshot_hours": ("hour", """
        hour TIMESTAMPTZ, database_name VARCHAR, user_name VARCHAR,
        snapshots BIGINT, named_snapshots BIGINT, bytes_written BIGINT, bytes_deleted BIGINT,
        active_bytes BIGINT"""),
    # List prices for provisional cost (from PRICING; rewritten every run).
    "pricing": ("", """
        cloud VARCHAR, region VARCHAR, tier VARCHAR, tier_label VARCHAR, item VARCHAR, unit VARCHAR,
        usd DOUBLE, billed_per_uptime BOOLEAN, is_org_region BOOLEAN, as_of DATE"""),
    # The organization's Flights as of the last run (replaced every run; no history).
    "flight_catalog": ("", """
        captured_at TIMESTAMPTZ, flight_id VARCHAR, flight_name VARCHAR, owner_name VARCHAR, status VARCHAR,
        schedule_cron VARCHAR, schedule_status VARCHAR, current_version BIGINT,
        created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ"""),
    # Flight runs seen in query_history, one row per run and window (a run that
    # spans two windows has two rows; group by run_id to merge them).
    "flight_query_runs": ("last_end", """
        last_end TIMESTAMPTZ, first_start TIMESTAMPTZ, flight_id VARCHAR, flight_name VARCHAR, owner_name VARCHAR,
        run_id VARCHAR, user_name VARCHAR, queries BIGINT, errors BIGINT, query_sec DOUBLE, max_ms DOUBLE,
        spilled_bytes BIGINT, error_type VARCHAR"""),
    # Daily storage from storage_info_history (org admins only).
    "storage_daily": ("computed_at", """
        computed_at TIMESTAMPTZ, databases BIGINT, owners BIGINT,
        active_bytes BIGINT, historical_bytes BIGINT, retained_for_clone_bytes BIGINT,
        failsafe_bytes BIGINT, total_bytes BIGINT"""),
    "storage_daily_databases": ("computed_at", """
        computed_at TIMESTAMPTZ, database_name VARCHAR, owner VARCHAR, transient BOOLEAN,
        active_bytes BIGINT, historical_bytes BIGINT, retained_for_clone_bytes BIGINT, failsafe_bytes BIGINT"""),
    # Databases that grew the most over the last 7 days of storage_info_history (replaced hourly).
    "storage_growth": ("", """
        computed_at TIMESTAMPTZ, database_name VARCHAR, owner VARCHAR, active_bytes BIGINT,
        bytes_7d_ago BIGINT, growth_7d BIGINT, oldest_at TIMESTAMPTZ, bytes_oldest BIGINT, growth_oldest BIGINT"""),
    # Lineage: one row per (object, table or file, read/write) and window. An
    # object is a Flight (object_id = flight id), a Dive (dive id) or any other
    # client (object_id = '<client> · <user>'). database_name is NULL when the
    # SQL did not name a database.
    "lineage_edges": ("window_end", """
        window_end TIMESTAMPTZ, object_type VARCHAR, object_id VARCHAR, client VARCHAR, user_name VARCHAR,
        access VARCHAR, ref_kind VARCHAR, ref VARCHAR, database_name VARCHAR,
        queries BIGINT, errors BIGINT, last_seen TIMESTAMPTZ"""),
    # Repeated queries: the costliest query shapes per window. shape_text has
    # string literals and numbers masked, so the share holds no literal values.
    "query_shapes": ("window_end", """
        window_end TIMESTAMPTZ, shape_id VARCHAR, client VARCHAR, top_user VARCHAR, users BIGINT,
        queries BIGINT, errors BIGINT, total_sec DOUBLE, max_ms DOUBLE, spilled_bytes BIGINT,
        sample_query_id VARCHAR, shape_text VARCHAR"""),
    # One row per AI agent session, recomputed whenever the session has a run in the usage lookback.
    "agent_sessions": ("first_start", """
        session_id VARCHAR, user_name VARCHAR, surface VARCHAR, first_start TIMESTAMPTZ, last_end TIMESTAMPTZ,
        runs BIGINT, ai_units DOUBLE, run_sec DOUBLE, max_run_sec DOUBLE"""),
    # Catalogs, replaced in the first run of each hour (no history).
    "dive_catalog": ("", """
        captured_at TIMESTAMPTZ, dive_id VARCHAR, title VARCHAR, owner_name VARCHAR, status VARCHAR,
        current_version BIGINT, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ"""),
    "dive_resources": ("", """
        dive_id VARCHAR, alias VARCHAR, resource_name VARCHAR, resource_type VARCHAR, url VARCHAR"""),
    "guide_catalog": ("", """
        captured_at TIMESTAMPTZ, guide_id VARCHAR, title VARCHAR, topic VARCHAR, owner_name VARCHAR,
        access VARCHAR, current_version BIGINT, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ"""),
    # What each Guide's declared references point at, kept per Guide version and
    # refetched only when the version changes (ref_type 'none': no references).
    "guide_references": ("", """
        guide_id VARCHAR, version BIGINT, ref_type VARCHAR, database_name VARCHAR, schema_name VARCHAR,
        object_name VARCHAR, column_name VARCHAR, url VARCHAR, ref_guide_id VARCHAR, ref_dive_id VARCHAR,
        ref_flight_id VARCHAR, description VARCHAR"""),
    # Instance type and runtime limit per Flight version (fetched for Flights that ran).
    "flight_details": ("", """
        flight_id VARCHAR, version BIGINT, instance_type VARCHAR, max_runtime_sec BIGINT, fetched_at TIMESTAMPTZ"""),
    # Organization members: everyone holding a role (emails are not stored).
    "org_members": ("", """
        captured_at TIMESTAMPTZ, member_name VARCHAR, is_service_account BOOLEAN, preset_role VARCHAR,
        roles VARCHAR, granted_at TIMESTAMPTZ"""),
    # Objects created (and databases deleted) per day over the last RETENTION_DAYS.
    "objects_created_daily": ("", "day DATE, kind VARCHAR, created BIGINT, deleted BIGINT"),
}


class Run:
    """State shared by the collectors of one run."""

    def __init__(self, con: duckdb.DuckDBPyConnection, window_start: dt.datetime,
                 window_end: dt.datetime, captured_at: dt.datetime) -> None:
        self.con = con
        self.start = window_start
        self.end = window_end
        self.captured_at = captured_at
        self.rows_written = 0
        self.status: dict[str, tuple[bool, float, int, str]] = {}

    def run(self, name: str, fn) -> None:
        t0 = time.monotonic()
        rows_before = self.rows_written
        try:
            fn()
            ok, error = True, ""
        except Exception as exc:  # one broken source must not hide the others
            ok, error = False, first_line(exc)
            print(f"WARNING collector {name} failed: {error}", file=sys.stderr)
        elapsed = time.monotonic() - t0
        rows = self.rows_written - rows_before
        self.status[name] = (ok, elapsed, rows, error)
        print(f"  collector {name}: {'ok' if ok else 'FAILED'} in {elapsed:.1f}s, {rows} row(s)")

    # -- write helpers ------------------------------------------------------
    def replace_window(self, table: str, time_column: str) -> None:
        """Delete the rows this run is about to rewrite, so a re-run never double-counts.

        Most tables hold event times inside the window: [start, end). Tables stamped with
        `window_end` hold the run's end, so this window's rows sit at `end` and the previous
        run's at `start`: delete (start, end], or each run would erase the window before it.
        """
        if time_column == "window_end":
            cond = f"{time_column} > ? AND {time_column} <= ?"
        else:
            cond = f"{time_column} >= ? AND {time_column} < ?"
        self.con.execute(f"DELETE FROM {qualified(table)} WHERE {cond}", [self.start, self.end])

    def insert_select(self, table: str, select_sql: str, params: list) -> int:
        """INSERT ... SELECT inside MotherDuck; returns the number of rows written."""
        row = self.con.execute(f"INSERT INTO {qualified(table)} {select_sql}", params).fetchone()
        n = int(row[0]) if row else 0
        self.rows_written += n
        return n

    def insert_rows(self, table: str, columns: list[str], rows: list[tuple]) -> int:
        """One multi-row INSERT with bound parameters (never executemany), chunked."""
        if not rows:
            return 0
        placeholders = "(" + ", ".join("?" * len(columns)) + ")"
        chunk = max(1, 400 // len(columns))
        for i in range(0, len(rows), chunk):
            batch = rows[i:i + chunk]
            params = [v for r in batch for v in r]
            self.con.execute(
                f"INSERT INTO {qualified(table)} ({', '.join(columns)}) VALUES "
                + ", ".join([placeholders] * len(batch)),
                params,
            )
        self.rows_written += len(rows)
        return len(rows)


def main() -> None:
    started = time.monotonic()
    # Flight logs are captured from a pipe; line-buffer stdout so progress lines
    # carry real timestamps instead of appearing all at once at exit.
    sys.stdout.reconfigure(line_buffering=True)
    validate_config()

    con = duckdb.connect("md:")
    # The Flight container has no timezone configured, which makes DuckDB
    # report 'Etc/Unknown' and fail to hand TIMESTAMPTZ values to Python.
    # Pin UTC so timestamps round-trip the same locally and in a Flight.
    con.execute("SET TimeZone = 'UTC'")
    ensure_tables(con)
    if not DRY_RUN:
        write_pricing(con)

    if another_run_is_active(con):
        print("A previous run of this Flight is still running; skipping so windows stay contiguous.")
        return

    now = dt.datetime.now(dt.timezone.utc)
    window_start, window_end = resolve_window(con, now)
    if window_start >= window_end:
        print(f"Window is empty ({window_start:%H:%M} >= {window_end:%H:%M}); run again later.")
        return
    print(f"Collecting window [{window_start:%Y-%m-%d %H:%M}, {window_end:%Y-%m-%d %H:%M}) UTC "
          f"into {TARGET_DATABASE}.{TARGET_SCHEMA}")
    run = Run(con, window_start, window_end, now.replace(microsecond=0))

    if DRY_RUN:
        con.execute("BEGIN TRANSACTION")

    # recent_queries goes last: a failing read of that view can take close to a
    # minute to error out, and the other collectors should not wait behind it.
    collectors = [
        ("query_history", lambda: collect_query_history(run)),
        ("lineage", lambda: collect_lineage(run)),
        ("usage", lambda: collect_usage(run)),
        ("storage_info", lambda: collect_storage(run)),
        ("storage_history", lambda: collect_storage_history(run)),
        ("inventory", lambda: collect_inventory(run)),
        ("catalog", lambda: collect_catalog(run)),
        ("flight_runs", lambda: collect_flight_runs(run)),
        ("recent_queries", lambda: collect_running_queries(run)),
    ]
    partial = bool(COLLECTORS)
    if partial:
        print(f"COLLECTORS={','.join(COLLECTORS)}: partial run, the watermark stays where it is.")
    for name, fn in collectors:
        if not partial or name in COLLECTORS:
            run.run(name, fn)

    failed = [name for name, (ok, *_rest) in run.status.items() if not ok]
    run.insert_rows("collector_runs", ["run_at", "collector", "ok", "duration_sec", "rows_written", "error"],
                    [(run.captured_at, name, ok, elapsed, rows, error)
                     for name, (ok, elapsed, rows, error) in run.status.items()])
    # exporter_runs means "a full collection happened" (the Dive's staleness
    # banner and the collector_stale rule read it), so partial runs skip it.
    if not partial:
        run.insert_rows("exporter_runs",
                        ["run_at", "window_start", "window_end", "duration_sec", "ok", "collectors_ok",
                         "collectors_failed", "rows_written", "flight_run_id"],
                        [(run.captured_at, window_start, window_end, time.monotonic() - started, not failed,
                          len(run.status) - len(failed), len(failed), run.rows_written,
                          os.environ.get("MOTHERDUCK_FLIGHT_RUN_ID", ""))])
    if RETENTION_DAYS > 0:
        prune(con, now - dt.timedelta(days=RETENTION_DAYS))

    if DRY_RUN:
        con.execute("ROLLBACK")
        print(f"DRY_RUN: rolled back {run.rows_written} row(s); watermark not advanced.")
    elif partial:
        print(f"Wrote {run.rows_written} row(s) in {time.monotonic() - started:.1f}s; watermark unchanged.")
    else:
        # Advance the watermark only after every write succeeded, so a failed
        # run is retried over the same window next time (writes are idempotent).
        save_window_end(con, window_end)
        print(f"Wrote {run.rows_written} row(s) in {time.monotonic() - started:.1f}s; "
              f"watermark -> {window_end:%Y-%m-%d %H:%M} UTC.")
    con.close()


# ---- Schema ----------------------------------------------------------------

def qualified(table: str) -> str:
    return f'"{TARGET_DATABASE}"."{TARGET_SCHEMA}"."{table}"'


def validate_config() -> None:
    for name, value in (("TARGET_DATABASE", TARGET_DATABASE), ("TARGET_SCHEMA", TARGET_SCHEMA)):
        if not IDENTIFIER_RE.fullmatch(value):
            raise ValueError(f"{name} must be a plain SQL identifier, got {value!r}")
    if FLIGHT_RUN_SCOPE not in ("own", "scheduled", "all", "none"):
        raise ValueError(f"FLIGHT_RUN_SCOPE must be own, scheduled, all or none, got {FLIGHT_RUN_SCOPE!r}")
    if PRICING_REGION != "auto" and PRICING_REGION not in {region for _c, region, *_rest in PRICING}:
        raise ValueError(f"PRICING_REGION must be auto or one of the regions in PRICING, got {PRICING_REGION!r}")
    unknown = set(COLLECTORS) - set(COLLECTOR_NAMES)
    if unknown:
        raise ValueError(f"COLLECTORS has unknown names {sorted(unknown)}; known: {', '.join(COLLECTOR_NAMES)}")


def ensure_tables(con: duckdb.DuckDBPyConnection) -> None:
    con.execute(f'CREATE DATABASE IF NOT EXISTS "{TARGET_DATABASE}"')
    con.execute(f'CREATE SCHEMA IF NOT EXISTS "{TARGET_DATABASE}"."{TARGET_SCHEMA}"')
    for table, (_time_column, columns) in TABLES.items():
        con.execute(f"CREATE TABLE IF NOT EXISTS {qualified(table)} ({columns})")


def org_region(con: duckdb.DuckDBPyConnection) -> str:
    """The region the estimated cost is priced in: PRICING_REGION, or the organization's own."""
    if PRICING_REGION != "auto":
        return PRICING_REGION
    try:
        region = con.execute("SELECT region FROM md_user_info()").fetchone()[0]
    except duckdb.Error as exc:
        print(f"WARNING md_user_info() failed ({first_line(exc)}); pricing with us-east-1", file=sys.stderr)
        return "us-east-1"
    if region not in {r for _c, r, *_rest in PRICING}:
        print(f"WARNING region {region!r} has no prices in PRICING; pricing with us-east-1", file=sys.stderr)
        return "us-east-1"
    return region


def write_pricing(con: duckdb.DuckDBPyConnection) -> None:
    """Replace the pricing table with PRICING plus the AI unit price, flagging the organization's region."""
    region_now = org_region(con)
    rows = [(cloud, region, tier, label, size, "uptime hour", rate, size != "Pulse", region == region_now, PRICING_AS_OF)
            for cloud, region, tier, label, size, rate in PRICING]
    rows += [(cloud, region, tier, label, "AI unit", "AI unit", AI_UNIT_USD, False, region == region_now, PRICING_AS_OF)
             for cloud, region, tier, label in sorted({r[:4] for r in PRICING})]
    rows += [(cloud, region, tier, label, size, "runtime hour", rate, False, region == region_now, PRICING_AS_OF)
             for cloud, region, tier, label, size, rate in FLIGHT_PRICING]
    # No history in this table, so it is recreated: a deployment from before a column change upgrades itself.
    con.execute(f"CREATE OR REPLACE TABLE {qualified('pricing')} ({TABLES['pricing'][1]})")
    con.execute(f"INSERT INTO {qualified('pricing')} VALUES " + ", ".join(["(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"] * len(rows)),
                [v for r in rows for v in r])


def prune(con: duckdb.DuckDBPyConnection, older_than: dt.datetime) -> None:
    for table, (time_column, _columns) in TABLES.items():
        if time_column:
            con.execute(f"DELETE FROM {qualified(table)} WHERE {time_column} < ?", [older_than])


# ---- Window / state --------------------------------------------------------

def resolve_window(con: duckdb.DuckDBPyConnection, now: dt.datetime) -> tuple[dt.datetime, dt.datetime]:
    window_end = (now - dt.timedelta(seconds=DELAY_SECONDS)).replace(second=0, microsecond=0)
    last_end = load_window_end(con)
    if last_end is None:
        hours_back = BACKFILL_HOURS if BACKFILL_HOURS > 0 else WINDOW_MINUTES / 60
        start = window_end - dt.timedelta(hours=hours_back)
        if BACKFILL_HOURS > 0:
            print(f"No watermark yet; backfilling {BACKFILL_HOURS}h from {start:%Y-%m-%d %H:%M} UTC.")
        return start, window_end
    # Contiguous with the previous run, but at most MAX_CATCHUP_HOURS per run;
    # a longer gap is covered one chunk per run until the Flight has caught up.
    cap = dt.timedelta(hours=MAX_CATCHUP_HOURS)
    if window_end - last_end > cap:
        capped_end = last_end + cap
        print(f"State is {now - last_end} old; catching up [{last_end:%Y-%m-%d %H:%M}, "
              f"{capped_end:%Y-%m-%d %H:%M}) this run (MAX_CATCHUP_HOURS={MAX_CATCHUP_HOURS}).")
        return last_end, capped_end
    return last_end, window_end


def load_window_end(con: duckdb.DuckDBPyConnection) -> dt.datetime | None:
    row = con.execute(
        f"SELECT last_window_end FROM {qualified('state')} WHERE exporter = ?", [EXPORTER]
    ).fetchone()
    if row is None or row[0] is None:
        return None
    return as_utc(row[0])


def save_window_end(con: duckdb.DuckDBPyConnection, window_end: dt.datetime) -> None:
    con.execute(f"INSERT OR REPLACE INTO {qualified('state')} VALUES (?, ?, now())", [EXPORTER, window_end])


# ---- Collectors ------------------------------------------------------------

def collect_query_history(run: Run) -> None:
    """Per-minute aggregates of completed queries, bucketed by end_time, computed in MotherDuck."""
    # Bucketing by end_time means a query is counted once, in the minute it
    # finished, with its final latency and error status. Queries still running
    # are covered by collect_running_queries.
    w = [run.start, run.end]
    run.replace_window("query_minutes", "minute")
    run.insert_select("query_minutes", """
        SELECT date_trunc('minute', end_time) AS minute,
               coalesce(query_type, 'UNKNOWN') AS query_type,
               coalesce(instance_type, 'unknown') AS instance_type,
               CASE WHEN error_type IS NULL THEN 'ok' ELSE 'error' END AS status,
               count(*) AS queries,
               count(*) FILTER (WHERE bytes_spilled_to_disk > 0) AS spilled_queries,
               coalesce(sum(bytes_spilled_to_disk), 0)::BIGINT AS spilled_bytes,
               coalesce(sum(bytes_uploaded), 0)::BIGINT AS bytes_uploaded,
               coalesce(sum(bytes_downloaded), 0)::BIGINT AS bytes_downloaded,
               max(epoch_ms(total_elapsed_time)) AS max_ms,
               avg(epoch_ms(total_elapsed_time)) AS avg_ms,
               max(epoch_ms(wait_time)) AS max_wait_ms
        FROM md_information_schema.query_history
        WHERE end_time >= ? AND end_time < ?
        GROUP BY ALL
        """, w)

    # Percentiles are only meaningful over the whole population, so they are
    # computed once per minute over successful queries.
    run.replace_window("query_latency_minutes", "minute")
    run.insert_select("query_latency_minutes", """
        SELECT date_trunc('minute', end_time) AS minute, count(*) AS ok_queries,
               quantile_cont(epoch_ms(total_elapsed_time), 0.50) AS p50_ms,
               quantile_cont(epoch_ms(total_elapsed_time), 0.95) AS p95_ms,
               quantile_cont(epoch_ms(total_elapsed_time), 0.99) AS p99_ms,
               quantile_cont(epoch_ms(wait_time), 0.95) AS wait_p95_ms
        FROM md_information_schema.query_history
        WHERE end_time >= ? AND end_time < ? AND error_type IS NULL
        GROUP BY ALL
        """, w)

    run.replace_window("query_error_minutes", "minute")
    run.insert_select("query_error_minutes", """
        SELECT date_trunc('minute', end_time) AS minute, error_type, count(*) AS errors
        FROM md_information_schema.query_history
        WHERE end_time >= ? AND end_time < ? AND error_type IS NOT NULL
        GROUP BY ALL
        """, w)

    # The detailed grain the Dive filters on: who ran what, from which client
    # and DuckDB version, on which instance type, and how it ended. Every
    # other query table is a roll-up of this one, kept because it is cheaper
    # to read when no filter is active.
    run.replace_window("query_detail_minutes", "minute")
    if DETAIL_MINUTES:
        run.insert_select("query_detail_minutes", f"""
            SELECT date_trunc('minute', end_time) AS minute, user_name, {CLIENT_SQL} AS client,
                   coalesce(duckdb_version, 'unknown') AS duckdb_version,
                   coalesce(query_type, 'UNKNOWN') AS query_type,
                   coalesce(instance_type, 'unknown') AS instance_type,
                   CASE WHEN error_type IS NULL THEN 'ok' ELSE 'error' END AS status, error_type,
                   count(*) AS queries,
                   count(*) FILTER (WHERE bytes_spilled_to_disk > 0) AS spilled_queries,
                   coalesce(sum(bytes_spilled_to_disk), 0)::BIGINT AS spilled_bytes,
                   coalesce(sum(bytes_uploaded), 0)::BIGINT AS bytes_uploaded,
                   coalesce(sum(bytes_downloaded), 0)::BIGINT AS bytes_downloaded,
                   max(epoch_ms(total_elapsed_time)) AS max_ms,
                   avg(epoch_ms(total_elapsed_time)) AS avg_ms,
                   max(epoch_ms(wait_time)) AS max_wait_ms
            FROM md_information_schema.query_history
            WHERE end_time >= ? AND end_time < ?
            GROUP BY ALL
            """, w)

    # Dive usage: every query a Dive runs is tagged with the Dive id, so query
    # volume, distinct viewers and errors per Dive fall out of query_history.
    # Titles come from MD_LIST_DIVES; a Dive the token cannot see keeps its id.
    run.replace_window("dive_minutes", "minute")
    if TOP_DIVES > 0:
        run.insert_select("dive_minutes", f"""
            WITH d AS (
                SELECT date_trunc('minute', end_time) AS minute, {DIVE_ID_SQL} AS dive_id,
                       user_name, error_type, epoch_ms(total_elapsed_time) AS total_ms
                FROM md_information_schema.query_history
                WHERE end_time >= ? AND end_time < ? AND {DIVE_UA}
            ), top AS (SELECT dive_id FROM d GROUP BY 1 ORDER BY count(*) DESC LIMIT ?),
            titles AS (SELECT lower(id::VARCHAR) AS dive_id, title FROM MD_LIST_DIVES(include_org_shares := true))
            SELECT d.minute, d.dive_id, coalesce(any_value(t.title), 'unknown') AS dive_title,
                   count(*) AS queries, count(DISTINCT d.user_name) AS viewers,
                   count(*) FILTER (WHERE d.error_type IS NOT NULL) AS errors, max(d.total_ms) AS max_ms
            FROM d LEFT JOIN titles t ON t.dive_id = lower(d.dive_id)
            WHERE d.dive_id IN (SELECT dive_id FROM top)
            GROUP BY d.minute, d.dive_id
            """, [run.start, run.end, TOP_DIVES])

    # The slowest queries of the window, with a truncated text, for triage.
    run.replace_window("slow_queries", "window_end")
    if SLOW_QUERIES > 0:
        run.insert_select("slow_queries", f"""
            SELECT ? AS window_end, end_time, query_id::VARCHAR, user_name, {CLIENT_SQL} AS client,
                   coalesce(duckdb_version, 'unknown'), coalesce(instance_type, 'unknown'),
                   coalesce(query_type, 'UNKNOWN'),
                   CASE WHEN error_type IS NULL THEN 'ok' ELSE 'error' END AS status, error_type,
                   epoch_ms(total_elapsed_time) AS total_ms, epoch_ms(wait_time) AS wait_ms,
                   coalesce(bytes_spilled_to_disk, 0)::BIGINT AS spilled_bytes,
                   left(regexp_replace(query_text, '\\s+', ' ', 'g'), 300) AS query_text
            FROM md_information_schema.query_history
            WHERE end_time >= ? AND end_time < ?
            ORDER BY total_elapsed_time DESC LIMIT ?
            """, [run.end, run.start, run.end, SLOW_QUERIES])

    collect_query_shapes(run)

    # Flight runs: every query a Flight sends is tagged with its Flight and run
    # id, so runs, queries, errors and query time per run fall out of
    # query_history for every Flight in the org (names from MD_LIST_FLIGHTS).
    run.replace_window("flight_query_runs", "last_end")
    if TOP_FLIGHTS > 0:
        run.insert_select("flight_query_runs", f"""
            WITH q AS (
                SELECT {FLIGHT_ID_SQL} AS flight_id, {FLIGHT_RUN_SQL} AS run_id, user_name, start_time, end_time,
                       error_type, epoch(total_elapsed_time) AS sec, bytes_spilled_to_disk
                FROM md_information_schema.query_history
                WHERE end_time >= ? AND end_time < ? AND user_agent LIKE '%md-flights(%'
            ), top AS (SELECT flight_id FROM q GROUP BY 1 ORDER BY count(*) DESC LIMIT ?),
            names AS (SELECT lower(flight_id::VARCHAR) AS flight_id, flight_name, owner_name FROM MD_LIST_FLIGHTS())
            SELECT max(q.end_time) AS last_end, min(q.start_time) AS first_start, q.flight_id,
                   coalesce(any_value(n.flight_name), 'unknown') AS flight_name, any_value(n.owner_name) AS owner_name,
                   q.run_id, any_value(q.user_name) AS user_name, count(*) AS queries,
                   count(*) FILTER (WHERE q.error_type IS NOT NULL) AS errors, sum(q.sec) AS query_sec,
                   max(q.sec) * 1000 AS max_ms, coalesce(sum(q.bytes_spilled_to_disk), 0)::BIGINT AS spilled_bytes,
                   mode(q.error_type) AS error_type
            FROM q LEFT JOIN names n ON n.flight_id = lower(q.flight_id)
            WHERE q.flight_id IN (SELECT flight_id FROM top)
            GROUP BY q.flight_id, q.run_id
            """, [run.start, run.end, TOP_FLIGHTS])

    # Window-level gauges: distinct users and ducklings in the window, Dives
    # queried, and active users over 1/7/30 days (members who hold a role are in
    # org_members, written by the catalog collector).
    run.insert_select("activity_snapshots", f"""
        SELECT ? AS captured_at, ? AS window_start, ? AS window_end,
               count(DISTINCT user_name) FILTER (WHERE end_time >= ? AND end_time < ?) AS active_users,
               count(DISTINCT duckling_id) FILTER (WHERE end_time >= ? AND end_time < ?) AS active_ducklings,
               count(DISTINCT user_name) FILTER (WHERE start_time >= ? - INTERVAL 24 HOUR) AS users_24h,
               count(DISTINCT user_name) FILTER (WHERE start_time >= ? - INTERVAL 7 DAY) AS users_7d,
               count(DISTINCT user_name) AS users_30d,
               count(DISTINCT {DIVE_ID_SQL}) FILTER (WHERE end_time >= ? AND end_time < ? AND {DIVE_UA}) AS dives_active,
               count(DISTINCT user_name) FILTER (WHERE end_time >= ? AND end_time < ? AND {DIVE_UA}) AS dive_viewers
        FROM md_information_schema.query_history
        WHERE start_time >= ? - INTERVAL 30 DAY
        """, [run.captured_at, run.start, run.end, run.start, run.end, run.start, run.end,
              run.end, run.end, run.start, run.end, run.start, run.end, run.end])
    run.insert_select("duckling_snapshots", """
        SELECT ? AS captured_at, coalesce(instance_type, 'unknown') AS instance_type,
               count(DISTINCT duckling_id) AS ducklings
        FROM md_information_schema.query_history
        WHERE end_time >= ? AND end_time < ? GROUP BY ALL
        """, [run.captured_at, run.start, run.end])

def collect_query_shapes(run: Run) -> None:
    """The costliest query shapes of the window (part of the query_history collector)."""
    # Repeated queries: queries grouped by their shape (lowercased text with
    # comments, string literals, numbers and IN lists masked), the costliest
    # shapes by total elapsed time per window. Only the masked text is stored.
    run.replace_window("query_shapes", "window_end")
    if QUERY_SHAPES > 0:
        run.insert_select("query_shapes", f"""
            WITH q AS (
                SELECT query_id, user_name, {CLIENT_SQL} AS client, error_type, epoch(total_elapsed_time) AS sec,
                       bytes_spilled_to_disk,
                       trim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
                           lower(query_text), ?, ' ', 'g'), ?, ' ', 'g'), ?, '?', 'g'),
                           '\\b[0-9]+(\\.[0-9]+)?\\b', '?', 'g'), '\\(\\s*\\?(\\s*,\\s*\\?)+\\s*\\)', '(?, ...)', 'g'),
                           '\\s+', ' ', 'g')) AS shape
                FROM md_information_schema.query_history
                WHERE end_time >= ? AND end_time < ? AND query_type IN ('QUERY', 'DML', 'DDL') AND query_text IS NOT NULL
            )
            SELECT ? AS window_end, left(md5(shape), 16) AS shape_id, mode(client) AS client, mode(user_name) AS top_user,
                   count(DISTINCT user_name) AS users, count(*) AS queries,
                   count(*) FILTER (WHERE error_type IS NOT NULL) AS errors, sum(sec) AS total_sec, max(sec) * 1000 AS max_ms,
                   coalesce(sum(bytes_spilled_to_disk), 0)::BIGINT AS spilled_bytes,
                   arg_max(query_id::VARCHAR, sec) AS sample_query_id, left(any_value(shape), 2000) AS shape_text
            FROM q GROUP BY shape ORDER BY total_sec DESC LIMIT ?
            """, [LINEAGE_RE["comment_block"], LINEAGE_RE["comment_line"], LINEAGE_RE["literal"],
                  run.start, run.end, run.end, QUERY_SHAPES])


def known_databases(con) -> str:
    """SQL for the database names a two-part name can start with: every database in the org (storage_info,
    admin only), the token's own databases and visible shares, and the aliases Dives attach shares as."""
    parts = ["SELECT lower(name) AS db FROM md_information_schema.databases",
             "SELECT lower(name) AS db FROM md_information_schema.shared_with_me",
             f"SELECT lower(alias) AS db FROM {qualified('dive_resources')}",
             "SELECT 'md_information_schema' AS db"]
    try:
        con.execute("SELECT 1 FROM md_information_schema.storage_info LIMIT 1").fetchall()
        parts.insert(0, "SELECT lower(database_name) AS db FROM md_information_schema.storage_info WHERE deleted_ts IS NULL")
    except duckdb.Error:
        pass  # not an admin: two-part names resolve against the token's own databases and shares only
    return " UNION ".join(parts)


def collect_lineage(run: Run) -> None:
    """Which tables and files each Flight, Dive and client read and wrote in the window (see LINEAGE_RE)."""
    run.replace_window("lineage_edges", "window_end")
    if not LINEAGE:
        return
    r = LINEAGE_RE
    run.insert_select("lineage_edges", f"""
        WITH q AS (
            SELECT end_time, user_name, error_type, query_text,
                   CASE WHEN user_agent LIKE '%md-flights(%' AND {FLIGHT_ID_SQL} <> '' THEN 'flight'
                        WHEN {DIVE_UA} AND {DIVE_ID_SQL} <> '' THEN 'dive' ELSE 'client' END AS object_type,
                   {FLIGHT_ID_SQL} AS flight_id, {DIVE_ID_SQL} AS dive_id, {CLIENT_SQL} AS client
            FROM md_information_schema.query_history
            WHERE end_time >= $start AND end_time < $end AND query_type IN ('QUERY', 'DML', 'DDL') AND query_text IS NOT NULL
        ), s AS (
            SELECT *, regexp_replace(regexp_replace(regexp_replace(query_text, $comment_block, ' ', 'g'),
                          $comment_line, ' ', 'g'), $literal, ' ', 'g') AS s0
            FROM q
        ), x AS MATERIALIZED (
            SELECT end_time, user_name, error_type, object_type, client,
                   CASE object_type WHEN 'flight' THEN flight_id WHEN 'dive' THEN dive_id
                        ELSE client || ' · ' || user_name END AS object_id,
                   list_transform(regexp_extract_all(s0, $cte, 1), n -> lower(replace(n, '"', ''))) AS ctes,
                   list_transform(regexp_extract_all(s0, $temp, 1), n -> lower(regexp_replace(n, '[\\s"]', '', 'g'))) AS temps,
                   regexp_extract_all(s0, $write, 1) AS writes,
                   list_filter(regexp_extract_all(
                       regexp_replace(regexp_replace(regexp_replace(s0, $copy_to, 'copy_to from \\1 ', 'g'),
                                                     $not_a_read, ' ', 'g'), $from_in_call, '\\1(', 'g'),
                       $read, 1), n -> NOT n LIKE '%(') AS reads,
                   regexp_extract_all(query_text, $file, 1) AS files
            FROM s
        ), refs AS (
            SELECT * EXCLUDE (writes, reads, files), 'table' AS ref_kind, 'write' AS access,
                   lower(regexp_replace(unnest(writes), '[\\s"]', '', 'g')) AS ref FROM x
            UNION ALL
            SELECT * EXCLUDE (writes, reads, files), 'table', 'read', lower(regexp_replace(unnest(reads), '[\\s"]', '', 'g')) FROM x
            UNION ALL
            SELECT * EXCLUDE (writes, reads, files), 'file', 'read', unnest(files) FROM x
        ), known AS ({known_databases(run.con)}),
        kept AS (
            SELECT *, CASE WHEN ref_kind <> 'table' THEN NULL
                           WHEN len(string_split(ref, '.')) = 3 THEN split_part(ref, '.', 1)
                           WHEN len(string_split(ref, '.')) = 2 AND split_part(ref, '.', 1) IN (SELECT db FROM known)
                               THEN split_part(ref, '.', 1) END AS database_name
            FROM refs
            WHERE ref <> '' AND NOT list_contains(ctes, ref) AND NOT list_contains(temps, ref)
              AND NOT list_contains($stopwords, ref)
              AND NOT regexp_matches(ref, '^(memory|temp|system|pg_catalog|information_schema)\\.|^(duckdb_|sqlite_|pragma_)')
        )
        SELECT $window_end AS window_end, object_type, object_id, any_value(client) AS client, user_name, access,
               ref_kind, ref, database_name, count(*) AS queries, count(*) FILTER (WHERE error_type IS NOT NULL) AS errors,
               max(end_time) AS last_seen
        FROM kept
        GROUP BY object_type, object_id, user_name, access, ref_kind, ref, database_name
        """, {"comment_block": r["comment_block"], "comment_line": r["comment_line"], "literal": r["literal"],
              "cte": r["cte"], "temp": r["temp"], "write": r["write"], "copy_to": r["copy_to"],
              "not_a_read": r["not_a_read"], "from_in_call": r["from_in_call"], "read": r["read"], "file": r["file"],
              "stopwords": LINEAGE_STOPWORDS, "start": run.start, "end": run.end, "window_end": run.end})


def usage_start(run: Run, table: str) -> dt.datetime:
    """First hour a usage table rewrites this run.

    Normally the last USAGE_LOOKBACK_HOURS, so late and partial hours settle.
    After a gap (schedule paused) it starts at the table's last stored hour, so
    the gap is filled from the view's own history; an empty table starts
    BACKFILL_HOURS back. Independent of the query-history watermark.
    """
    lookback = run.captured_at - dt.timedelta(hours=USAGE_LOOKBACK_HOURS)
    last = run.con.execute(f"SELECT max(hour) FROM {qualified(table)}").fetchone()[0]
    if last is None:
        start = min(lookback, run.captured_at - dt.timedelta(hours=BACKFILL_HOURS))
    else:
        start = min(lookback, as_utc(last))
    return start.replace(minute=0, second=0, microsecond=0)


def collect_usage(run: Run) -> None:
    """Hourly compute, AI agent and snapshot usage from the usage views, rewritten for the lookback."""
    # These views are hourly (compute_usage) or arrive with a delay, and recent
    # hours keep changing until they settle, so every run deletes and rewrites
    # every hour from `start` on instead of appending a fixed window.
    con = run.con

    # Duckling compute per hour, user, size and read-scaling flag. For Standard
    # and larger, uptime x size multiplier / 3600 approximates billed Duckling
    # hours; Pulse is billed per query, so the Dive reports it separately.
    t0 = time.monotonic()
    start = usage_start(run, "compute_hours")
    con.execute(f"DELETE FROM {qualified('compute_hours')} WHERE hour >= ?", [start])
    run.insert_select("compute_hours", """
        SELECT date_trunc('hour', start_time) AS hour, user_name,
               coalesce(duckling_size, 'unknown') AS duckling_size, coalesce(is_read_scaling, false),
               count(DISTINCT duckling_id) AS ducklings,
               sum(uptime_seconds)::DOUBLE AS uptime_sec,
               sum(uptime_seconds * duckling_size_multiplier)::DOUBLE / 3600 AS duckling_hours,
               coalesce(sum(queries), 0) AS queries
        FROM md_information_schema.compute_usage
        WHERE start_time >= ?
        GROUP BY ALL
        """, [start])
    print(f"    compute_hours: {time.monotonic() - t0:.1f}s")

    # AI agent runs (one row per run; for chat, one turn) bucketed by start hour.
    t0 = time.monotonic()
    start = usage_start(run, "agent_hours")
    con.execute(f"DELETE FROM {qualified('agent_hours')} WHERE hour >= ?", [start])
    run.insert_select("agent_hours", """
        SELECT date_trunc('hour', start_time) AS hour, user_name, coalesce(surface, 'unknown') AS surface,
               count(*) AS runs, count(DISTINCT session_id) AS sessions,
               coalesce(sum(ai_units), 0)::DOUBLE AS ai_units,
               sum(epoch(end_time - start_time)) AS run_sec, max(epoch(end_time - start_time)) AS max_run_sec
        FROM md_information_schema.agent_usage
        WHERE start_time >= ?
        GROUP BY ALL
        """, [start])
    # Sessions with a run since `start` are recomputed over their whole history,
    # so a session that spans more than the lookback keeps its full totals. An
    # empty table (first run) takes every session the view has.
    if not con.execute(f"SELECT count(*) > 0 FROM {qualified('agent_sessions')}").fetchone()[0]:
        start = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
    con.execute(f"""DELETE FROM {qualified('agent_sessions')} WHERE session_id IN (
                        SELECT DISTINCT session_id::VARCHAR FROM md_information_schema.agent_usage WHERE start_time >= ?)""",
                [start])
    run.insert_select("agent_sessions", """
        SELECT session_id::VARCHAR, any_value(user_name), any_value(coalesce(surface, 'unknown')),
               min(start_time), max(end_time), count(*), coalesce(sum(ai_units), 0)::DOUBLE,
               sum(epoch(end_time - start_time)), max(epoch(end_time - start_time))
        FROM md_information_schema.agent_usage
        WHERE session_id IN (SELECT session_id FROM md_information_schema.agent_usage WHERE start_time >= ?)
        GROUP BY session_id
        """, [start])
    print(f"    agent_hours + sessions: {time.monotonic() - t0:.1f}s")

    # Write activity per database: every commit creates a snapshot, so snapshot
    # counts and bytes written/deleted per hour show who writes how much where.
    # created_ts is a TIMESTAMP in UTC, hence the naive bound and timezone().
    # The view takes 7-35 s to read however it is filtered, so like
    # storage_history it is refreshed in the first run of each hour (or when
    # empty, or when COLLECTORS names "usage").
    if (run.captured_at.minute >= WINDOW_MINUTES and "usage" not in COLLECTORS
            and con.execute(f"SELECT count(*) > 0 FROM {qualified('snapshot_hours')}").fetchone()[0]):
        return
    t0 = time.monotonic()
    start = usage_start(run, "snapshot_hours")
    con.execute(f"DELETE FROM {qualified('snapshot_hours')} WHERE hour >= ?", [start])
    run.insert_select("snapshot_hours", """
        SELECT timezone('UTC', date_trunc('hour', created_ts)) AS hour, database_name, user_name,
               count(*) AS snapshots, count(snapshot_name) AS named_snapshots,
               coalesce(sum(bytes_written), 0)::BIGINT AS bytes_written,
               coalesce(sum(bytes_deleted), 0)::BIGINT AS bytes_deleted,
               arg_max(active_bytes, created_ts)::BIGINT AS active_bytes
        FROM md_information_schema.database_snapshots
        WHERE created_ts >= ?
        GROUP BY ALL
        """, [start.replace(tzinfo=None)])
    print(f"    snapshot_hours: {time.monotonic() - t0:.1f}s")


def collect_storage_history(run: Run) -> None:
    """Daily org storage from storage_info_history (org admins only), refreshed once an hour."""
    # storage_info_history keeps one computation a day per database (about 30
    # days, deleted databases included), so storage history exists from the
    # first run on. Every read of the view costs several seconds however it is
    # filtered, so it is read once, in the first run of each hour (or when the
    # table is empty, or the collector is named in COLLECTORS), and the last
    # stored day is rewritten in case a day's figure was recomputed. A database
    # counts on a day while it was not yet deleted.
    con = run.con
    last = con.execute(f"SELECT max(computed_at) FROM {qualified('storage_daily')}").fetchone()[0]
    if last is not None and run.captured_at.minute >= WINDOW_MINUTES and "storage_history" not in COLLECTORS:
        return
    start = as_utc(last) - dt.timedelta(days=1) if last is not None else dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
    rows = con.execute("""
        WITH h AS MATERIALIZED (
            SELECT * FROM md_information_schema.storage_info_history
            WHERE (deleted_ts IS NULL OR deleted_ts > computed_ts) AND computed_ts >= ?
        ), totals AS (
            SELECT 'total' AS kind, computed_ts, NULL AS database_name, NULL AS owner, NULL::BOOLEAN AS transient,
                   count(*) AS databases, count(DISTINCT user_name) AS owners,
                   coalesce(sum(active_bytes), 0) AS active_bytes, coalesce(sum(historical_bytes), 0) AS historical_bytes,
                   coalesce(sum(retained_for_clone_bytes), 0) AS retained_for_clone_bytes,
                   coalesce(sum(failsafe_bytes), 0) AS failsafe_bytes
            FROM h GROUP BY computed_ts
        ), top AS (
            SELECT 'database' AS kind, computed_ts, database_name, user_name AS owner, transient,
                   NULL AS databases, NULL AS owners, active_bytes, historical_bytes,
                   retained_for_clone_bytes, failsafe_bytes
            FROM h QUALIFY row_number() OVER (PARTITION BY computed_ts ORDER BY active_bytes DESC NULLS LAST) <= ?
        )
        SELECT * FROM totals UNION ALL SELECT * FROM top
        """, [start.replace(tzinfo=None), STORAGE_TOP_DATABASES]).fetchall()
    con.execute(f"DELETE FROM {qualified('storage_daily')} WHERE computed_at >= ?", [start])
    con.execute(f"DELETE FROM {qualified('storage_daily_databases')} WHERE computed_at >= ?", [start])
    totals, dbs = [], []
    for kind, computed_ts, name, owner, transient, databases, owners, active, historical, clone, failsafe in rows:
        at = as_utc(computed_ts)
        if kind == "total":
            totals.append((at, databases, owners, active, historical, clone, failsafe,
                           active + historical + clone + failsafe))
        elif STORAGE_TOP_DATABASES > 0:
            dbs.append((at, name, owner, transient, active, historical, clone, failsafe))
    run.insert_rows("storage_daily", ["computed_at", "databases", "owners", "active_bytes", "historical_bytes",
                                      "retained_for_clone_bytes", "failsafe_bytes", "total_bytes"], totals)
    run.insert_rows("storage_daily_databases", ["computed_at", "database_name", "owner", "transient", "active_bytes",
                                                "historical_bytes", "retained_for_clone_bytes", "failsafe_bytes"], dbs)

    # Fastest-growing databases: active bytes at the newest computation against
    # the last computation at least 7 days older, and against the oldest one
    # kept (about 30 days). A database created since then grew from zero.
    # Another full read of the view, so it shares the once-an-hour cadence.
    con.execute(f"DELETE FROM {qualified('storage_growth')}")
    run.insert_select("storage_growth", """
        WITH h AS MATERIALIZED (
            SELECT database_id, database_name, user_name, timezone('UTC', computed_ts) AS ts, active_bytes
            FROM md_information_schema.storage_info_history
            WHERE deleted_ts IS NULL OR deleted_ts > computed_ts
        ), t AS MATERIALIZED (SELECT max(ts) AS newest FROM h),
        d AS (
            SELECT database_id, arg_max(database_name, ts) AS database_name, arg_max(user_name, ts) AS owner,
                   max(ts) AS last_at, arg_max(active_bytes, ts) AS active_bytes,
                   arg_max(active_bytes, ts) FILTER (WHERE ts <= (SELECT newest FROM t) - INTERVAL 7 DAY) AS bytes_7d_ago,
                   min(ts) AS oldest_at, arg_min(active_bytes, ts) AS bytes_oldest
            FROM h GROUP BY database_id
        )
        SELECT (SELECT newest FROM t), database_name, owner, active_bytes, coalesce(bytes_7d_ago, 0),
               active_bytes - coalesce(bytes_7d_ago, 0), oldest_at, bytes_oldest, active_bytes - bytes_oldest
        FROM d WHERE last_at = (SELECT newest FROM t)
        ORDER BY active_bytes - coalesce(bytes_7d_ago, 0) DESC LIMIT ?
        """, [max(STORAGE_TOP_DATABASES, 25)])


def collect_running_queries(run: Run) -> None:
    """Point-in-time gauges from recent_queries (updated every few seconds)."""
    # recent_queries is a live view; keep the SQL to plain aggregates. A
    # `WHERE end_time IS NULL` predicate or an unbounded row scan of it can
    # fail server-side, so "running" is derived as count(*) - count(end_time).
    # The view also fails intermittently with an internal error, so each read
    # is retried a few times before the collector gives up for this run.
    con = run.con
    running, users, oldest = with_retry(lambda: con.execute(
        """
        SELECT count(*) - count(end_time),
               count(DISTINCT CASE WHEN end_time IS NULL THEN user_name END),
               min(start_time) FILTER (WHERE end_time IS NULL)
        FROM md_information_schema.recent_queries
        """
    ).fetchone(), label="recent_queries")
    age = (dt.datetime.now(dt.timezone.utc) - as_utc(oldest)).total_seconds() if oldest else 0.0
    run.insert_rows("running_queries", ["captured_at", "running", "running_users", "oldest_age_sec"],
                    [(run.captured_at, running, users, age)])
    by_type = with_retry(lambda: con.execute(
        """
        SELECT coalesce(query_type, 'UNKNOWN'), coalesce(instance_type, 'unknown'),
               count(*) - count(end_time)
        FROM md_information_schema.recent_queries GROUP BY ALL
        """
    ).fetchall(), label="recent_queries by type")
    run.insert_rows("running_queries_by_type", ["captured_at", "query_type", "instance_type", "running"],
                    [(run.captured_at, qtype, itype, n) for qtype, itype, n in by_type if n > 0])


def collect_storage(run: Run) -> None:
    """Storage per database from storage_info (org admins only)."""
    run.insert_select("storage_totals", """
        SELECT ? AS captured_at, count(*) AS databases, count(DISTINCT user_name) AS owners,
               coalesce(sum(active_bytes), 0), coalesce(sum(historical_bytes), 0),
               coalesce(sum(retained_for_clone_bytes), 0), coalesce(sum(failsafe_bytes), 0),
               coalesce(sum(active_bytes + historical_bytes + retained_for_clone_bytes + failsafe_bytes), 0)
        FROM md_information_schema.storage_info WHERE deleted_ts IS NULL
        """, [run.captured_at])
    # Per-database rows only for the largest databases, to bound table growth
    # (an org with 15,000 databases would otherwise add 15,000 rows per run).
    if STORAGE_TOP_DATABASES > 0:
        run.insert_select("storage_snapshots", """
            SELECT ? AS captured_at, database_name, user_name AS owner, transient,
                   active_bytes, historical_bytes, retained_for_clone_bytes, failsafe_bytes
            FROM md_information_schema.storage_info WHERE deleted_ts IS NULL
            ORDER BY active_bytes DESC NULLS LAST LIMIT ?
            """, [run.captured_at, STORAGE_TOP_DATABASES])


def collect_inventory(run: Run) -> None:
    """Counts of the things an org accumulates: databases, tokens, Flights, Dives, Guides, roles."""
    con = run.con
    counts: list[tuple] = []

    def add(entity: str, dimension: str, rows: list[tuple]) -> None:
        counts.extend((run.captured_at, entity, dimension, str(label), int(n)) for label, n in rows)

    add("database", "type", con.execute(
        "SELECT coalesce(type, 'unknown'), count(*) FROM md_information_schema.databases GROUP BY 1").fetchall())
    tokens = con.execute(
        """
        SELECT coalesce(token_type, 'unknown'), count(*),
               count(*) FILTER (WHERE expire_at IS NOT NULL AND expire_at < now() + INTERVAL 7 DAY)
        FROM md_access_tokens() GROUP BY 1
        """).fetchall()
    add("access_token", "token_type", [(t, n) for t, n, _e in tokens])
    add("access_token", "expiring_7d", [(t, e) for t, _n, e in tokens])
    add("flight", "status", con.execute(
        "SELECT coalesce(status, 'unknown'), count(*) FROM MD_LIST_FLIGHTS() GROUP BY 1").fetchall())
    add("flight", "schedule_status", con.execute(
        "SELECT coalesce(schedule_status, 'none'), count(*) FROM MD_LIST_FLIGHTS() GROUP BY 1").fetchall())
    add("dive", "status", con.execute(
        "SELECT coalesce(status, 'unknown'), count(*) FROM MD_LIST_DIVES(include_org_shares := true) GROUP BY 1"
    ).fetchall())
    add("guide", "access", con.execute(
        "SELECT coalesce(access, 'unknown'), count(*) FROM MD_LIST_GUIDES() GROUP BY 1").fetchall())
    add("guide", "topic", con.execute(
        "SELECT coalesce(nullif(split_part(topic, '/', 1), ''), 'none'), count(*) FROM MD_LIST_GUIDES() GROUP BY 1"
    ).fetchall())
    add("role", "role_type", con.execute(
        "SELECT coalesce(role_type, 'unknown'), count(*) FROM md_information_schema.roles GROUP BY 1").fetchall())
    # Shares the collector can see (discoverable org shares plus those granted
    # to it), and the shares it owns, by access level.
    add("share", "access", con.execute(
        "SELECT coalesce(access, 'unknown'), count(*) FROM md_information_schema.shared_with_me GROUP BY 1").fetchall())
    add("share", "update_mode", con.execute(
        "SELECT coalesce(update_mode, 'unknown'), count(*) FROM md_information_schema.shared_with_me GROUP BY 1"
    ).fetchall())
    add("share", "owned_access", con.execute(
        "SELECT coalesce(access, 'unknown'), count(*) FROM md_information_schema.owned_shares GROUP BY 1").fetchall())
    # Org-wide database counts (storage_info lists every database for an org
    # admin; md_information_schema.databases above only lists the token's own).
    try:
        total, transient, owners = con.execute(
            "SELECT count(*), count(*) FILTER (WHERE transient), count(DISTINCT user_name) "
            "FROM md_information_schema.storage_info WHERE deleted_ts IS NULL").fetchone()
        add("database", "org", [("total", total), ("transient", transient), ("owners", owners)])
    except duckdb.Error as exc:
        print(f"WARNING org database counts skipped: {first_line(exc)}", file=sys.stderr)
    run.insert_rows("inventory_counts", ["captured_at", "entity", "dimension", "label", "count"], counts)

    # The current Flight catalog (every Flight for an org admin), replaced each run.
    con.execute(f"DELETE FROM {qualified('flight_catalog')}")
    run.insert_select("flight_catalog", """
        SELECT ? AS captured_at, lower(flight_id::VARCHAR), flight_name, owner_name, status, schedule_cron,
               schedule_status, current_version, created_at, updated_at
        FROM MD_LIST_FLIGHTS()
        """, [run.captured_at])

    # Dives (the token's plus every Dive shared with the organization) and
    # Guides: totals, distinct owners, and 7-day create/update counts.
    catalog = []
    for entity, source in (("dive", "MD_LIST_DIVES(include_org_shares := true)"), ("guide", "MD_LIST_GUIDES()")):
        total, owners, created_7d, updated_7d = con.execute(
            f"""
            SELECT count(*), count(DISTINCT owner_name),
                   count(*) FILTER (WHERE created_at > now() - INTERVAL 7 DAY),
                   count(*) FILTER (WHERE updated_at > now() - INTERVAL 7 DAY)
            FROM {source}
            """).fetchone()
        catalog.append((run.captured_at, entity, total, owners, created_7d, updated_7d))
    run.insert_rows("catalog_snapshots", ["captured_at", "entity", "total", "owners", "created_7d", "updated_7d"],
                    catalog)


def collect_catalog(run: Run) -> None:
    """Dives, Guides (and what they reference), members, objects created per day, Flight instance types."""
    # The lists are cheap but change slowly, so they are rewritten in the first
    # run of each hour (or when empty, or when COLLECTORS names "catalog"). The
    # per-object calls (Guide references, Flight versions) are incremental:
    # only objects whose version changed since the last fetch, within
    # CATALOG_BUDGET_SEC, so a first run with hundreds of Guides fills in over
    # a few runs.
    con = run.con
    t0 = time.monotonic()
    hourly_due = (run.captured_at.minute < WINDOW_MINUTES or "catalog" in COLLECTORS
                  or not con.execute(f"SELECT count(*) > 0 FROM {qualified('dive_catalog')}").fetchone()[0])
    if hourly_due:
        con.execute(f"DELETE FROM {qualified('dive_catalog')}")
        run.insert_select("dive_catalog", """
            SELECT ? AS captured_at, lower(id::VARCHAR), title, owner_name, status, current_version, created_at, updated_at
            FROM MD_LIST_DIVES(include_org_shares := true)
            """, [run.captured_at])
        con.execute(f"DELETE FROM {qualified('dive_resources')}")
        run.insert_select("dive_resources", """
            SELECT lower(id::VARCHAR), r.alias, r.name, r.resource_type, r.url
            FROM (SELECT id, unnest(required_resources) AS r FROM MD_LIST_DIVES(include_org_shares := true))
            """, [])
        con.execute(f"DELETE FROM {qualified('guide_catalog')}")
        run.insert_select("guide_catalog", """
            SELECT ? AS captured_at, lower(id::VARCHAR), title, topic, owner_name, access, current_version, created_at, updated_at
            FROM MD_LIST_GUIDES()
            """, [run.captured_at])
        collect_members(run)
        collect_created_daily(run)

    # Guide references, for Guides whose current version has not been fetched yet.
    stale = con.execute(f"""
        SELECT g.guide_id, g.current_version FROM {qualified('guide_catalog')} g
        WHERE NOT EXISTS (SELECT 1 FROM {qualified('guide_references')} r
                          WHERE r.guide_id = g.guide_id AND r.version = g.current_version)
        ORDER BY g.updated_at DESC""").fetchall()
    fetched = 0
    for guide_id, version in stale:
        if time.monotonic() - t0 > CATALOG_BUDGET_SEC:
            break
        refs = con.execute('SELECT "references" FROM MD_GET_GUIDE(id := ?::UUID)', [guide_id]).fetchone()
        rows = [(guide_id, version, r["type"], guide_database(r.get("url")), r.get("schema"),
                 r.get("table") or r.get("view") or r.get("macro"), r.get("column"), r.get("url"),
                 lower_id(r.get("guide_id")), lower_id(r.get("dive_id")), lower_id(r.get("flight_id")), r.get("description"))
                for r in ((refs[0] if refs else None) or [])]
        con.execute(f"DELETE FROM {qualified('guide_references')} WHERE guide_id = ?", [guide_id])
        run.insert_rows("guide_references", ["guide_id", "version", "ref_type", "database_name", "schema_name",
                                             "object_name", "column_name", "url", "ref_guide_id", "ref_dive_id",
                                             "ref_flight_id", "description"],
                        rows or [(guide_id, version, "none") + (None,) * 9])
        fetched += 1
    con.execute(f"""DELETE FROM {qualified('guide_references')}
                    WHERE guide_id NOT IN (SELECT guide_id FROM {qualified('guide_catalog')})""")

    # Instance type of the Flights that ran in the last day (for runtime cost), per version.
    flights = con.execute(f"""
        SELECT c.flight_id, c.current_version FROM {qualified('flight_catalog')} c
        WHERE c.flight_id IN (SELECT flight_id FROM {qualified('flight_query_runs')} WHERE last_end > now() - INTERVAL 1 DAY)
          AND NOT EXISTS (SELECT 1 FROM {qualified('flight_details')} d
                          WHERE d.flight_id = c.flight_id AND d.version = c.current_version)""").fetchall()
    details = 0
    for flight_id, version in flights:
        if time.monotonic() - t0 > CATALOG_BUDGET_SEC:
            break
        row = con.execute("SELECT instance_type, max_runtime_sec FROM MD_GET_FLIGHT_VERSION("
                          "flight_id := ?::UUID, version_number := ?)", [flight_id, version]).fetchone()
        con.execute(f"DELETE FROM {qualified('flight_details')} WHERE flight_id = ?", [flight_id])
        run.insert_rows("flight_details", ["flight_id", "version", "instance_type", "max_runtime_sec", "fetched_at"],
                        [(flight_id, version, row[0] if row else None, row[1] if row else None, run.captured_at)])
        details += 1
    left = len(stale) - fetched + len(flights) - details
    print(f"    catalog: {fetched} Guide(s), {details} Flight version(s) fetched"
          + (f"; {left} left for later runs (CATALOG_BUDGET_SEC)" if left else ""))


def guide_database(url: str | None) -> str | None:
    """The database a Guide's catalog reference names: md:_share/<share>/<id> or md:<database>."""
    if not url:
        return None
    m = re.match(r"md:(?:_share/)?([^/?]+)", url)
    return m.group(1).lower() if m else None


def lower_id(value) -> str | None:
    return str(value).lower() if value is not None else None


def collect_members(run: Run) -> None:
    """Everyone who holds a role, with their highest preset role (emails are not stored)."""
    con = run.con
    roles = [r[0] for r in con.execute("SELECT role_name FROM md_information_schema.roles").fetchall()]
    members: dict[str, list] = {}
    rank = {"admin": 3, "builder": 2, "explorer": 1}
    for role in roles:
        for name, member_type, is_svc, granted_at in con.execute(
                "SELECT member_name, member_type, is_service_account, granted_at FROM MD_LIST_ROLE_MEMBERS(?)",
                [role]).fetchall():
            if member_type != "user" or not name:
                continue
            m = members.setdefault(name, [bool(is_svc), None, [], granted_at])
            m[2].append(role)
            if role in rank and (m[1] is None or rank[role] > rank[m[1]]):
                m[1] = role
            if granted_at is not None and (m[3] is None or granted_at < m[3]):
                m[3] = granted_at
    con.execute(f"DELETE FROM {qualified('org_members')}")
    run.insert_rows("org_members", ["captured_at", "member_name", "is_service_account", "preset_role", "roles", "granted_at"],
                    [(run.captured_at, name, svc, preset or "custom only", ", ".join(sorted(rs)), granted)
                     for name, (svc, preset, rs, granted) in sorted(members.items())])


def collect_created_daily(run: Run) -> None:
    """Objects created per day (databases also deleted per day) over the retention period."""
    con = run.con
    days = RETENTION_DAYS or 90
    sources = [
        ("flight", f"SELECT created_at, NULL::TIMESTAMPTZ FROM {qualified('flight_catalog')}"),
        ("dive", f"SELECT created_at, NULL::TIMESTAMPTZ FROM {qualified('dive_catalog')}"),
        ("guide", f"SELECT created_at, NULL::TIMESTAMPTZ FROM {qualified('guide_catalog')}"),
        ("share", "SELECT created_ts, NULL::TIMESTAMPTZ FROM md_information_schema.shared_with_me"),
        ("role", "SELECT created_at, NULL::TIMESTAMPTZ FROM md_information_schema.roles"),
    ]
    try:
        con.execute("SELECT 1 FROM md_information_schema.storage_info LIMIT 1").fetchall()
        sources.append(("database", "SELECT timezone('UTC', created_ts), timezone('UTC', deleted_ts) "
                                    "FROM md_information_schema.storage_info"))
    except duckdb.Error:
        pass
    union = " UNION ALL ".join(
        f"SELECT '{kind}' AS kind, c::DATE AS day, 1 AS created, 0 AS deleted FROM ({sql}) AS t(c, d) "
        f"WHERE c >= now() - INTERVAL {days} DAY "
        f"UNION ALL SELECT '{kind}', d::DATE, 0, 1 FROM ({sql}) AS t(c, d) WHERE d >= now() - INTERVAL {days} DAY"
        for kind, sql in sources)
    con.execute(f"DELETE FROM {qualified('objects_created_daily')}")
    run.insert_select("objects_created_daily", f"""
        SELECT day, kind, sum(created), sum(deleted) FROM ({union}) GROUP BY ALL
        """, [])


def collect_flight_runs(run: Run) -> None:
    """Runs that finished in the window, plus currently running/pending runs, per Flight."""
    if FLIGHT_RUN_SCOPE == "none":
        return
    con = run.con
    if FLIGHT_RUN_SCOPE == "own":
        flights = con.execute("SELECT flight_id, flight_name FROM MD_LIST_FLIGHTS(owner_only := true)").fetchall()
    elif FLIGHT_RUN_SCOPE == "scheduled":
        flights = con.execute(
            "SELECT flight_id, flight_name FROM MD_LIST_FLIGHTS() WHERE schedule_cron IS NOT NULL").fetchall()
    else:
        flights = con.execute("SELECT flight_id, flight_name FROM MD_LIST_FLIGHTS()").fetchall()
    # Plus the Flights with the most runs with query errors over the last day,
    # so the Dive can show whether those runs actually failed.
    if FAILING_FLIGHTS > 0:
        seen = {str(f[0]).lower() for f in flights}
        flights += [f for f in con.execute(f"""
            SELECT flight_id, any_value(flight_name) FROM {qualified('flight_query_runs')}
            WHERE last_end > now() - INTERVAL 1 DAY AND errors > 0
            GROUP BY flight_id ORDER BY count(DISTINCT run_id) DESC LIMIT ?""", [FAILING_FLIGHTS]).fetchall()
            if str(f[0]).lower() not in seen]
    # An org admin sees every Flight in the organization, which can be hundreds;
    # stop at the time budget rather than let this collector eat the interval.
    t0, tracked = time.monotonic(), 0
    finished: list[tuple] = []
    snapshots: list[tuple] = []
    for flight_id, flight_name in flights:
        if time.monotonic() - t0 > FLIGHT_RUNS_BUDGET_SEC:
            print(f"WARNING flight_runs: budget of {FLIGHT_RUNS_BUDGET_SEC}s spent after {tracked}/{len(flights)} "
                  "Flights; narrow FLIGHT_RUN_SCOPE or raise FLIGHT_RUNS_BUDGET_SEC", file=sys.stderr)
            break
        tracked += 1
        runs = con.execute(
            'SELECT run_id, run_number, status, is_scheduled, started_at, ended_at '
            'FROM MD_LIST_FLIGHT_RUNS(flight_id := ?::UUID, "limit" := 20)',
            [str(flight_id)],
        ).fetchall()
        in_flight = 0
        for run_id, run_number, status, is_scheduled, started_at, ended_at in runs:
            status = (status or "unknown").lower()
            if status in ("pending", "running"):
                in_flight += 1
                continue
            if ended_at is None:
                continue
            ended = as_utc(ended_at)
            if not (run.start <= ended < run.end):
                continue
            duration = (ended - as_utc(started_at)).total_seconds() if started_at is not None else None
            finished.append((str(flight_id).lower(), flight_name, str(run_id).lower(), int(run_number), status,
                             bool(is_scheduled), started_at, ended, duration))
        snapshots.append((run.captured_at, str(flight_id).lower(), flight_name, in_flight))
    run.replace_window("flight_runs", "ended_at")
    run.insert_rows("flight_runs", ["flight_id", "flight_name", "run_id", "run_number", "status",
                                    "is_scheduled", "started_at", "ended_at", "duration_sec"], finished)
    run.insert_rows("flight_run_snapshots", ["captured_at", "flight_id", "flight_name", "in_flight"], snapshots)


# ---- Helpers ---------------------------------------------------------------

def as_utc(value) -> dt.datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc)


def another_run_is_active(con) -> bool:
    """True when another run of this same Flight is still RUNNING (Flight runtime only)."""
    # The watermark is read at the start of a run and written at the end, so two
    # overlapping runs would write the same window twice (idempotently, but the
    # second would also delete rows the first just wrote). Only skip when this
    # run can positively identify itself in the RUNNING list, so a surprise in
    # the id format can never make every run skip.
    flight_id = os.environ.get("MOTHERDUCK_FLIGHT_ID", "")
    run_id = os.environ.get("MOTHERDUCK_FLIGHT_RUN_ID", "").lower()
    if not flight_id or not run_id:
        return False
    try:
        rows = con.execute(
            'SELECT run_id FROM MD_LIST_FLIGHT_RUNS(flight_id := ?::UUID, "limit" := 10) '
            "WHERE status = 'RUNNING'", [flight_id]).fetchall()
    except duckdb.Error as exc:
        print(f"WARNING could not check for concurrent runs: {first_line(exc)}", file=sys.stderr)
        return False
    running = {str(r[0]).lower() for r in rows}
    return run_id in running and len(running) > 1


def with_retry(fn, label: str, attempts: int = 3):
    """Call fn(), retrying a MotherDuck error a few times with a short backoff."""
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except duckdb.Error as exc:
            # A failing read can take most of a minute to come back, so stop
            # retrying once the run is old enough that another attempt would
            # push it past the schedule interval.
            if attempt == attempts or time.monotonic() - RUN_STARTED > RETRY_BUDGET_SEC:
                raise
            print(f"WARNING {label} attempt {attempt} failed ({first_line(exc)}); retrying", file=sys.stderr)
            time.sleep(2 * attempt)


def first_line(exc: Exception) -> str:
    return str(exc).splitlines()[0] if str(exc) else type(exc).__name__


if __name__ == "__main__":
    main()
