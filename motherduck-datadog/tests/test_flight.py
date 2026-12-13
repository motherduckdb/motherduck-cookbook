import datetime as dt
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import flight  # noqa: E402

UTC = dt.timezone.utc


def test_series_groups_points_by_metric_and_tags():
    s = flight.Series("md", ["env:test"])
    t0 = dt.datetime(2026, 10, 1, 10, 0, tzinfo=UTC)
    s.add("queries.count", flight.COUNT, t0, 3, {"query_type": "QUERY"})
    s.add("queries.count", flight.COUNT, t0 + dt.timedelta(minutes=1), 5, {"query_type": "QUERY"})
    s.add("queries.count", flight.COUNT, t0, 1, {"query_type": "DML"})
    s.add("queries.running", flight.GAUGE, t0, None)  # ignored
    batches = s.payload_batches()
    assert len(batches) == 1
    metrics = {(e["metric"], tuple(e["tags"])): e for e in batches[0]["series"]}
    assert len(metrics) == 2
    entry = metrics[("md.queries.count", ("env:test", "query_type:query"))]
    assert entry["type"] == flight.COUNT and entry["interval"] == 60
    assert [p["value"] for p in entry["points"]] == [3.0, 5.0]
    assert entry["points"][0]["timestamp"] == int(t0.timestamp())


def test_series_batches_respect_batch_size(monkeypatch):
    monkeypatch.setattr(flight, "BATCH_SIZE", 2)
    s = flight.Series("md", [])
    for i in range(5):
        s.add("m", flight.GAUGE, dt.datetime.now(UTC), i, {"i": str(i)})
    assert [len(b["series"]) for b in s.payload_batches()] == [2, 2, 1]


def test_clean_tag_normalises_values():
    assert flight.clean_tag("Mega") == "mega"
    assert flight.clean_tag("ryan@motherduck-com") == "ryan_motherduck-com"
    assert flight.clean_tag("") == "unknown"
    assert flight.clean_tag("a" * 300) == "a" * 200


def test_resolve_window_without_state(monkeypatch):
    monkeypatch.setattr(flight, "STATE_TABLE", "")
    monkeypatch.setattr(flight, "WINDOW_MINUTES", 5)
    monkeypatch.setattr(flight, "DELAY_SECONDS", 60)
    now = dt.datetime(2026, 10, 1, 10, 5, 7, tzinfo=UTC)
    start, end = flight.resolve_window(con=None, now=now)
    assert end == dt.datetime(2026, 10, 1, 10, 4, tzinfo=UTC)
    assert start == dt.datetime(2026, 10, 1, 9, 59, tzinfo=UTC)


def test_resolve_window_continues_from_state_and_caps_catch_up(monkeypatch):
    monkeypatch.setattr(flight, "DELAY_SECONDS", 60)
    now = dt.datetime(2026, 10, 1, 10, 5, 7, tzinfo=UTC)
    monkeypatch.setattr(flight, "load_window_end", lambda con: dt.datetime(2026, 10, 1, 9, 57, tzinfo=UTC))
    assert flight.resolve_window(None, now) == (
        dt.datetime(2026, 10, 1, 9, 57, tzinfo=UTC), dt.datetime(2026, 10, 1, 10, 4, tzinfo=UTC))
    monkeypatch.setattr(flight, "load_window_end", lambda con: dt.datetime(2026, 10, 1, 7, 0, tzinfo=UTC))
    start, end = flight.resolve_window(None, now)
    assert end - start == flight.MAX_POINT_AGE


def test_resolve_secret_accepts_namespaced_name(monkeypatch):
    monkeypatch.delenv("DD_API_KEY", raising=False)
    monkeypatch.setenv("datadog_DD_API_KEY", " abc ")
    assert flight.resolve_secret("DD_API_KEY") == "abc"
    monkeypatch.setenv("DD_API_KEY", "bare")
    assert flight.resolve_secret("DD_API_KEY") == "bare"


def test_state_parts_validates_identifiers(monkeypatch):
    monkeypatch.setattr(flight, "STATE_TABLE", "db.main.state")
    assert flight.state_parts() == ("db", "main", "state")
    monkeypatch.setattr(flight, "STATE_TABLE", "db.main.state; DROP TABLE x")
    try:
        flight.state_parts()
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError")


# ---- New usage collectors, run against local stand-ins of the views --------

import duckdb  # noqa: E402


def usage_db():
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("ATTACH ':memory:' AS md_information_schema")
    con.execute("""
        CREATE TABLE md_information_schema.compute_usage (
            start_time TIMESTAMPTZ, end_time TIMESTAMPTZ, user_id UUID, user_name VARCHAR,
            duckling_size VARCHAR, duckling_id VARCHAR, is_read_scaling BOOLEAN,
            uptime_seconds DECIMAL(18,3), duckling_size_multiplier DOUBLE, queries BIGINT)""")
    con.execute("""
        CREATE TABLE md_information_schema.agent_usage (
            start_time TIMESTAMPTZ, end_time TIMESTAMPTZ, user_id UUID, user_name VARCHAR,
            surface VARCHAR, session_id UUID, run_seq BIGINT, ai_units DECIMAL(18,9))""")
    con.execute("""
        CREATE TABLE md_information_schema.database_snapshots (
            database_name VARCHAR, database_id UUID, snapshot_id UUID, snapshot_name VARCHAR,
            created_ts TIMESTAMP, active_bytes UBIGINT, bytes_written UBIGINT, bytes_deleted UBIGINT,
            user_name VARCHAR, user_id UUID)""")
    return con


def points(series, metric):
    """{tags tuple: [values]} for one metric."""
    return {tuple(e["tags"]): [p["value"] for p in e["points"]]
            for b in series.payload_batches() for e in b["series"] if e["metric"] == f"md.{metric}"}


def test_compute_usage_reports_latest_hour_and_excludes_pulse_from_duckling_hours():
    con = usage_db()
    rows = [  # hour, user, size, duckling, uptime, multiplier
        ("2026-12-07 07:00", "ann", "Jumbo", "ann.rw", 3600, 2),
        ("2026-12-07 08:00", "ann", "Jumbo", "ann.rw", 1800, 2),
        ("2026-12-07 08:00", "bob", "Pulse", "bob.rw", 3600, 0.25),
        ("2026-12-07 08:00", "cy", "Standard", "cy.rs.0", 900, 1),
    ]
    for hour, user, size, duckling, uptime, mult in rows:
        con.execute(
            "INSERT INTO md_information_schema.compute_usage VALUES "
            "(?::TIMESTAMPTZ, ?::TIMESTAMPTZ + INTERVAL 1 HOUR, NULL, ?, ?, ?, ?, ?, ?, 10)",
            [hour, hour, user, size, duckling, ".rs." in duckling, uptime, mult])
    s = flight.Series("md", [])
    now = dt.datetime(2026, 12, 7, 10, 15, tzinfo=UTC)
    flight.collect_compute_usage(con, s, now)
    assert points(s, "compute.report_lag_sec") == {(): [75 * 60.0]}  # the 08:00-09:00 hour, 75 min old
    hours = points(s, "compute.duckling_hours")
    assert hours[("duckling_size:jumbo", "read_scaling:false")] == [1.0]
    assert hours[("duckling_size:standard", "read_scaling:true")] == [0.25]
    assert not any("duckling_size:pulse" in tags for tags in hours)
    assert points(s, "compute.uptime_hours")[("duckling_size:pulse", "read_scaling:false")] == [1.0]
    assert points(s, "compute.duckling_hours_24h")[("duckling_size:jumbo",)] == [3.0]
    assert ("duckling_size:jumbo", "user_name:ann") in points(s, "compute.by_user.duckling_hours_24h")


def test_compute_usage_without_rows_emits_nothing():
    s = flight.Series("md", [])
    flight.collect_compute_usage(usage_db(), s, dt.datetime(2026, 12, 7, 10, 0, tzinfo=UTC))
    assert len(s) == 0


def test_agent_usage_counts_runs_in_window_and_trailing_totals():
    con = usage_db()
    for end, user, units in [("2026-12-07 10:01:30", "ann", 0.5), ("2026-12-07 10:01:50", "bob", 0.25),
                             ("2026-12-07 09:00:00", "ann", 1.0), ("2026-12-01 09:00:00", "cy", 2.0)]:
        con.execute(
            "INSERT INTO md_information_schema.agent_usage VALUES "
            "(?::TIMESTAMPTZ - INTERVAL 20 SECOND, ?::TIMESTAMPTZ, NULL, ?, 'chat', uuid(), 1, ?)",
            [end, end, user, units])
    s = flight.Series("md", [])
    start, end = dt.datetime(2026, 12, 7, 10, 0, tzinfo=UTC), dt.datetime(2026, 12, 7, 10, 5, tzinfo=UTC)
    flight.collect_agent_usage(con, s, start, end)
    assert points(s, "agent.runs") == {("surface:chat",): [2.0]}
    assert points(s, "agent.ai_units") == {("surface:chat",): [0.75]}
    assert points(s, "agent.ai_units_24h") == {(): [1.75]}
    assert points(s, "agent.users_24h") == {(): [2.0]}
    assert points(s, "agent.users_7d") == {(): [3.0]}
    assert points(s, "agent.by_user.ai_units")[("user_name:ann",)] == [0.5]


def test_snapshots_aggregate_window_and_cap_per_database(monkeypatch):
    monkeypatch.setattr(flight, "STORAGE_TOP_DATABASES", 1)
    con = usage_db()
    for db, ts, written, name in [("big", "2026-12-07 10:01:10", 900, None), ("big", "2026-12-07 10:01:40", 100, None),
                                  ("small", "2026-12-07 10:02:00", 5, None), ("old", "2026-12-07 08:00:00", 1, "v1")]:
        con.execute(
            "INSERT INTO md_information_schema.database_snapshots VALUES "
            "(?, NULL, uuid(), ?, ?::TIMESTAMP, 0, ?, 1, 'ann', NULL)", [db, name, ts, written])
    s = flight.Series("md", [])
    start, end = dt.datetime(2026, 12, 7, 10, 0, tzinfo=UTC), dt.datetime(2026, 12, 7, 10, 5, tzinfo=UTC)
    flight.collect_snapshots(con, s, start, end)
    assert points(s, "snapshots.bytes_written") == {(): [1000.0, 5.0]}
    assert points(s, "snapshots.count") == {(): [2.0, 1.0]}
    assert points(s, "snapshots.databases_written") == {(): [2.0]}
    assert points(s, "snapshots.named") == {(): [1.0]}
    assert list(points(s, "snapshots.by_database.bytes_written")) == [("database_name:big",)]


def test_client_sql_separates_agent_from_other_mcp_traffic():
    agents = {
        "duckdb/v2.0.1(linux_arm64) node-neo-api mcp-server-motherduck-remote/1.0.0(agent-harness)": "agent",
        "duckdb/v2.0.1(linux_arm64) node-neo-api mcp-server-motherduck-remote/1.0.0(claude-user)": "mcp",
        "duckdb/v1.5.6(linux_amd64) python/3.12 md-flights(x,run_id=y) agent-skills/3.3.0(h)": "flight",
    }
    con = duckdb.connect()
    for ua, expected in agents.items():
        assert con.execute(f"SELECT {flight.CLIENT_SQL} FROM (SELECT ? AS user_agent)", [ua]).fetchone()[0] == expected
