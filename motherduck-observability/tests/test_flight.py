import datetime as dt
import sys
from pathlib import Path

import duckdb
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import flight  # noqa: E402

UTC = dt.timezone.utc


def test_every_table_ddl_is_valid_duckdb(monkeypatch):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    monkeypatch.setattr(flight, "TARGET_SCHEMA", "main")
    for table, (time_column, columns) in flight.TABLES.items():
        con.execute(f'CREATE TABLE "{table}" ({columns})')
        names = {r[0] for r in con.execute(f'DESCRIBE "{table}"').fetchall()}
        if time_column:
            assert time_column in names, f"{table}: retention column {time_column} missing"
    # retention touches every time-indexed table without error
    flight.prune(con, dt.datetime(2026, 1, 1, tzinfo=UTC))


def test_client_classification_from_user_agent():
    con = duckdb.connect()
    cases = {
        "duckdb/v1.5.6(osx_arm64) md-flights(abc,run_id=def) dbt/1.9": "flight",
        "duckdb/v1.5.6(wasm_eh) md-dives/v1(0f1e2d3c-0000-0000-0000-000000000000)": "dive",
        "duckdb/v1.5.6 mcp-server-motherduck-remote": "mcp",
        "duckdb/v1.5.6(wasm_eh) motherduck-wasm": "ui",
        "duckdb/v1.5.6(linux_amd64) dbt/1.9.0 dbt-duckdb/1.9.1": "dbt",
        "duckdb/v1.5.6(linux_amd64) dlt/1.4": "dlt",
        "duckdb/v1.5.6 pgendpoint(dbt)": "pg_endpoint",
        "duckdb/v1.5.6(linux_amd64) python/3.12": "python",
        "duckdb/v1.5.6(osx_arm64) jdbc": "jdbc",
        "something else": "other",
    }
    rows = con.execute(
        f"SELECT user_agent, {flight.CLIENT_SQL} FROM (SELECT unnest(?::VARCHAR[]) AS user_agent)",
        [list(cases)],
    ).fetchall()
    assert dict(rows) == cases


def test_dive_id_extraction():
    con = duckdb.connect()
    (dive_id,) = con.execute(
        f"SELECT {flight.DIVE_ID_SQL} FROM (SELECT 'duckdb/v1 md-dives/v1(0f1e2d3c-1111-2222-3333-444455556666)' AS user_agent)"
    ).fetchone()
    assert dive_id == "0f1e2d3c-1111-2222-3333-444455556666"


def test_resolve_window_backfills_on_first_run(monkeypatch):
    monkeypatch.setattr(flight, "load_window_end", lambda con: None)
    monkeypatch.setattr(flight, "DELAY_SECONDS", 60)
    monkeypatch.setattr(flight, "BACKFILL_HOURS", 24)
    now = dt.datetime(2026, 10, 1, 10, 5, 7, tzinfo=UTC)
    start, end = flight.resolve_window(None, now)
    assert end == dt.datetime(2026, 10, 1, 10, 4, tzinfo=UTC)
    assert start == dt.datetime(2026, 9, 30, 10, 4, tzinfo=UTC)


def test_resolve_window_without_backfill_uses_window_minutes(monkeypatch):
    monkeypatch.setattr(flight, "load_window_end", lambda con: None)
    monkeypatch.setattr(flight, "DELAY_SECONDS", 60)
    monkeypatch.setattr(flight, "BACKFILL_HOURS", 0)
    monkeypatch.setattr(flight, "WINDOW_MINUTES", 5)
    now = dt.datetime(2026, 10, 1, 10, 5, 7, tzinfo=UTC)
    start, end = flight.resolve_window(None, now)
    assert (start, end) == (dt.datetime(2026, 10, 1, 9, 59, tzinfo=UTC), dt.datetime(2026, 10, 1, 10, 4, tzinfo=UTC))


def test_resolve_window_continues_from_state_and_caps_catch_up(monkeypatch):
    monkeypatch.setattr(flight, "DELAY_SECONDS", 60)
    monkeypatch.setattr(flight, "MAX_CATCHUP_HOURS", 2)
    now = dt.datetime(2026, 10, 1, 10, 5, 7, tzinfo=UTC)
    monkeypatch.setattr(flight, "load_window_end", lambda con: dt.datetime(2026, 10, 1, 9, 57, tzinfo=UTC))
    assert flight.resolve_window(None, now) == (
        dt.datetime(2026, 10, 1, 9, 57, tzinfo=UTC), dt.datetime(2026, 10, 1, 10, 4, tzinfo=UTC))
    # a week-old watermark is caught up two hours per run, contiguously
    monkeypatch.setattr(flight, "load_window_end", lambda con: dt.datetime(2026, 9, 24, 7, 0, tzinfo=UTC))
    assert flight.resolve_window(None, now) == (
        dt.datetime(2026, 9, 24, 7, 0, tzinfo=UTC), dt.datetime(2026, 9, 24, 9, 0, tzinfo=UTC))


def test_insert_rows_is_chunked_and_bound(monkeypatch):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    con.execute('CREATE TABLE "memory"."main"."t" (a INTEGER, b VARCHAR)')
    run = flight.Run(con, dt.datetime(2026, 1, 1, tzinfo=UTC), dt.datetime(2026, 1, 2, tzinfo=UTC),
                     dt.datetime(2026, 1, 2, tzinfo=UTC))
    n = run.insert_rows("t", ["a", "b"], [(i, f"it's {i}") for i in range(1000)])
    assert n == 1000 and run.rows_written == 1000
    assert con.execute('SELECT count(*), max(a), min(b) FROM "memory"."main"."t"').fetchone() == (1000, 999, "it's 0")


def test_replace_window_then_insert_is_idempotent(monkeypatch):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    con.execute('CREATE TABLE "memory"."main"."query_minutes" (minute TIMESTAMPTZ, queries BIGINT)')
    start, end = dt.datetime(2026, 1, 1, 10, 0, tzinfo=UTC), dt.datetime(2026, 1, 1, 10, 5, tzinfo=UTC)
    run = flight.Run(con, start, end, end)
    for _ in range(2):
        run.replace_window("query_minutes", "minute")
        run.insert_select("query_minutes", "SELECT ? + INTERVAL 1 MINUTE, 7", [start])
    assert con.execute('SELECT count(*) FROM "memory"."main"."query_minutes"').fetchone() == (1,)


def test_window_end_tables_keep_the_previous_window(monkeypatch):
    # Rows stamped with window_end of run N sit at run N+1's start; run N+1 must not delete them,
    # and re-running a window must still replace its own rows.
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    con.execute('CREATE TABLE "memory"."main"."slow_queries" (window_end TIMESTAMPTZ, n BIGINT)')
    t0, t1, t2 = (dt.datetime(2026, 1, 1, 10, m, tzinfo=UTC) for m in (0, 5, 10))
    for start, end in ((t0, t1), (t1, t2), (t1, t2)):
        run = flight.Run(con, start, end, end)
        run.replace_window("slow_queries", "window_end")
        run.insert_select("slow_queries", "SELECT ?, 1", [end])
    assert con.execute('SELECT window_end, count(*) FROM "memory"."main"."slow_queries" GROUP BY 1 ORDER BY 1').fetchall() == [(t1, 1), (t2, 1)]


def test_validate_config_rejects_bad_identifiers(monkeypatch):
    monkeypatch.setattr(flight, "TARGET_DATABASE", "md-obs; drop")
    with pytest.raises(ValueError):
        flight.validate_config()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "md_observability")
    monkeypatch.setattr(flight, "FLIGHT_RUN_SCOPE", "everything")
    with pytest.raises(ValueError):
        flight.validate_config()


def test_usage_start_backfills_then_uses_lookback_and_fills_gaps(monkeypatch):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    monkeypatch.setattr(flight, "USAGE_LOOKBACK_HOURS", 6)
    monkeypatch.setattr(flight, "BACKFILL_HOURS", 48)
    con.execute(f'CREATE TABLE "memory"."main"."compute_hours" ({flight.TABLES["compute_hours"][1]})')
    now = dt.datetime(2026, 12, 3, 15, 47, tzinfo=UTC)
    # the query window is irrelevant: a month-old watermark must not widen the usage window
    run = flight.Run(con, dt.datetime(2026, 11, 6, 8, 42, tzinfo=UTC), dt.datetime(2026, 11, 7, 8, 42, tzinfo=UTC), now)
    # empty table: BACKFILL_HOURS back, floored to the hour
    assert flight.usage_start(run, "compute_hours") == dt.datetime(2026, 12, 1, 15, 0, tzinfo=UTC)
    # steady state: the lookback
    con.execute('INSERT INTO "memory"."main"."compute_hours" (hour) VALUES (?)', [dt.datetime(2026, 12, 3, 14, tzinfo=UTC)])
    assert flight.usage_start(run, "compute_hours") == dt.datetime(2026, 12, 3, 9, 0, tzinfo=UTC)
    # after a gap: from the last stored hour, so nothing is skipped
    con.execute('DELETE FROM "memory"."main"."compute_hours"')
    con.execute('INSERT INTO "memory"."main"."compute_hours" (hour) VALUES (?)', [dt.datetime(2026, 11, 30, 2, tzinfo=UTC)])
    assert flight.usage_start(run, "compute_hours") == dt.datetime(2026, 11, 30, 2, 0, tzinfo=UTC)


def test_validate_config_rejects_unknown_collectors(monkeypatch):
    monkeypatch.setattr(flight, "COLLECTORS", ["usage", "storage_history"])
    flight.validate_config()
    monkeypatch.setattr(flight, "COLLECTORS", ["usage", "billing"])
    with pytest.raises(ValueError):
        flight.validate_config()


def _fake_md_information_schema(con, queries):
    con.execute("CREATE SCHEMA md_information_schema")
    con.execute("""CREATE TABLE md_information_schema.query_history (
        query_text VARCHAR, end_time TIMESTAMPTZ, user_name VARCHAR, user_agent VARCHAR, error_type VARCHAR,
        query_type VARCHAR, query_id UUID, total_elapsed_time INTERVAL, bytes_spilled_to_disk UBIGINT)""")
    con.execute("CREATE TABLE md_information_schema.databases (name VARCHAR)")
    con.execute("CREATE TABLE md_information_schema.shared_with_me (name VARCHAR)")
    con.execute("CREATE TABLE md_information_schema.storage_info (database_name VARCHAR, deleted_ts TIMESTAMP)")
    con.execute("INSERT INTO md_information_schema.storage_info VALUES ('sales', NULL), ('mart', NULL)")
    for text, agent in queries:
        con.execute("INSERT INTO md_information_schema.query_history VALUES "
                    "(?, TIMESTAMPTZ '2026-12-03 10:01:00+00', 'svc', ?, NULL, 'QUERY', uuid(), INTERVAL 1 SECOND, 0)",
                    [text, agent])


def _lineage(monkeypatch, queries):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    monkeypatch.setattr(flight, "TARGET_SCHEMA", "main")
    _fake_md_information_schema(con, queries)
    for table in ("lineage_edges", "dive_resources", "query_shapes"):
        con.execute(f'CREATE TABLE "{table}" ({flight.TABLES[table][1]})')
    run = flight.Run(con, dt.datetime(2026, 12, 3, 10, tzinfo=UTC), dt.datetime(2026, 12, 3, 10, 5, tzinfo=UTC),
                     dt.datetime(2026, 12, 3, 10, 8, tzinfo=UTC))
    flight.collect_lineage(run)
    return con, {(r[0], r[1], r[2], r[3]) for r in con.execute(
        "SELECT object_type, access, ref, database_name FROM lineage_edges").fetchall()}


FLIGHT_UA = "duckdb/v1.5.6(linux_amd64) python/3.12 md-flights(0af57f60-5504-41ce-b4c3-fac8b07eebb3,run_id=01a1b008-0eb1-7640-873c-c03115002229)"
DIVE_UA = "duckdb/v1.5.6(linux_arm64) go pgendpoint md-dive-embed/v1(F9F6D131-809E-40E2-9D67-AF66F7BAE166)"


def test_lineage_reads_writes_ctes_and_files(monkeypatch):
    _con, edges = _lineage(monkeypatch, [
        ("""-- refresh the mart
            WITH recent AS (SELECT * FROM sales.main.orders WHERE note <> 'from x'),
                 totals(c) AS MATERIALIZED (SELECT count(*) FROM recent)
            INSERT INTO mart.daily SELECT * FROM recent JOIN "Sales".customers c USING (id)
            JOIN read_parquet('s3://bucket/raw/2026/x.parquet') p ON true
            WHERE extract(year FROM created_at) = 2026""", FLIGHT_UA),
        ("SELECT * FROM mart.main.daily, generate_series(1, 3)", DIVE_UA),
        ("CREATE TEMP TABLE scratch AS SELECT 1; INSERT INTO scratch SELECT * FROM scratch", "duckdb/v1.5.6 dbt/1.9"),
        ("INSERT INTO t VALUES (1) ON CONFLICT DO UPDATE SET x = 1", "duckdb/v1.5.6 dbt/1.9"),
    ])
    flight_id = "flight"
    assert (flight_id, "read", "sales.main.orders", "sales") in edges
    assert (flight_id, "read", "sales.customers", "sales") in edges  # two-part name starting with a known database
    assert (flight_id, "write", "mart.daily", "mart") in edges
    assert (flight_id, "read", "s3://bucket/raw", None) in edges
    assert ("dive", "read", "mart.main.daily", "mart") in edges
    refs = {e[2] for e in edges}
    assert not refs & {"recent", "totals", "created_at", "scratch", "set", "generate_series("}
    assert ("client", "write", "t", None) in edges


def test_lineage_ids_come_from_the_user_agent(monkeypatch):
    con, _edges = _lineage(monkeypatch, [("SELECT 1 FROM sales.main.orders", DIVE_UA),
                                         ("SELECT 1 FROM sales.main.orders", FLIGHT_UA),
                                         ("SELECT 1 FROM sales.main.orders", "duckdb/v1.5.6(linux_amd64) python/3.12 airflow")])
    ids = {r[0]: r[1] for r in con.execute("SELECT object_type, object_id FROM lineage_edges").fetchall()}
    assert ids == {"dive": "f9f6d131-809e-40e2-9d67-af66f7bae166", "flight": "0af57f60-5504-41ce-b4c3-fac8b07eebb3",
                   "client": "airflow · svc"}


def test_query_shapes_mask_literals(monkeypatch):
    con = duckdb.connect()
    monkeypatch.setattr(flight, "TARGET_DATABASE", "memory")
    monkeypatch.setattr(flight, "TARGET_SCHEMA", "main")
    _fake_md_information_schema(con, [("SELECT * FROM t WHERE id IN (1, 2, 3) AND name = 'alice'", "x"),
                                      ("select *  from t where id in (4,5) and name = 'bob' -- again", "x")])
    con.execute(f'CREATE TABLE query_shapes ({flight.TABLES["query_shapes"][1]})')
    run = flight.Run(con, dt.datetime(2026, 12, 3, 10, tzinfo=UTC), dt.datetime(2026, 12, 3, 10, 5, tzinfo=UTC),
                     dt.datetime(2026, 12, 3, 10, 8, tzinfo=UTC))
    flight.collect_query_shapes(run)
    rows = con.execute("SELECT shape_text, queries FROM query_shapes").fetchall()
    assert rows == [("select * from t where id in (?, ...) and name = ?", 2)]


def test_guide_database_from_reference_url():
    assert flight.guide_database("md:_share/mdw/8cdbf94d-7075-45a4-bf57-4fd19470e532") == "mdw"
    assert flight.guide_database("md:My_DB") == "my_db"
    assert flight.guide_database(None) is None
