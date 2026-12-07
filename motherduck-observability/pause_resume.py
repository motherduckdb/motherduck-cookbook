#!/usr/bin/env python3
"""Pause or resume the collector and alerts Flights without deleting anything.

Pausing clears each Flight's schedule (MotherDuck sets schedule_status to
DISABLED); code, config, secrets, versions and collected data stay. Resuming
sets the schedules back, collector first, and runs the collector once before
the alert rules come back so `collector_not_reporting` does not fire.

Usage:
    export MOTHERDUCK_TOKEN=<service account token>   # or: set -a; source .env; set +a
    uv run --with-requirements requirements.txt pause_resume.py status
    uv run --with-requirements requirements.txt pause_resume.py pause
    uv run --with-requirements requirements.txt pause_resume.py resume --from gap
    uv run --with-requirements requirements.txt pause_resume.py resume --from now

resume --from:
    gap   (default) the collector picks up where it stopped and fills the paused
          period from query_history, MAX_CATCHUP_HOURS (24 h) per run, so a gap
          of N days takes N runs (one now, the rest every 5 minutes).
    now   the watermark moves to "now minus the query_history delay", so nothing
          from the paused period is ingested; per-minute query charts show a gap.

Add --dry-run to print what would happen without changing anything.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import sys

import duckdb

from deploy_flight import run_and_wait

COLLECTOR = "md-observability-collector"
ALERTS = "md-observability-alerts"
SCHEDULES = {COLLECTOR: "*/5 * * * *", ALERTS: "2-59/5 * * * *"}
# Must match flight.py (TARGET_DATABASE / TARGET_SCHEMA / EXPORTER / DELAY_SECONDS).
TARGET_DATABASE = os.environ.get("TARGET_DATABASE", "md_observability")
TARGET_SCHEMA = os.environ.get("TARGET_SCHEMA", "main")
EXPORTER = "md_observability"
DELAY_SECONDS = int(os.environ.get("DELAY_SECONDS", "180"))
MAX_CATCHUP_HOURS = int(os.environ.get("MAX_CATCHUP_HOURS", "24"))
STATE = f'"{TARGET_DATABASE}"."{TARGET_SCHEMA}"."state"'


def flights(con: duckdb.DuckDBPyConnection) -> dict[str, dict]:
    con.execute(
        "SELECT flight_name, flight_id, schedule_cron, schedule_status FROM MD_LIST_FLIGHTS(owner_only := true) "
        "WHERE flight_name IN (?, ?)", [COLLECTOR, ALERTS])
    found = {r[0]: {"id": str(r[1]), "cron": r[2], "status": r[3]} for r in con.fetchall()}
    missing = [n for n in SCHEDULES if n not in found]
    if missing:
        raise SystemExit(f"not found for this token's identity: {', '.join(missing)} "
                         "(run with the service account token that owns the Flights)")
    return found


def watermark(con: duckdb.DuckDBPyConnection) -> dt.datetime | None:
    row = con.execute(f"SELECT last_window_end FROM {STATE} WHERE exporter = ?", [EXPORTER]).fetchone()
    return row[0].astimezone(dt.timezone.utc) if row and row[0] else None


def set_schedule(con, name: str, flight_id: str, cron: str, dry_run: bool) -> None:
    print(f"{name}: schedule -> {cron or '(cleared)'}")
    if not dry_run:
        con.execute("FROM MD_UPDATE_FLIGHT(flight_id := ?::UUID, schedule_cron := ?)", [flight_id, cron]).fetchall()


def status(con) -> None:
    for name, f in flights(con).items():
        print(f"{name}: schedule_status={f['status']} cron={f['cron']!r}")
    mark = watermark(con)
    if mark is None:
        print("watermark: none (the next collector run backfills BACKFILL_HOURS)")
    else:
        lag = dt.datetime.now(dt.timezone.utc) - mark
        print(f"watermark: {mark:%Y-%m-%d %H:%M} UTC ({lag.total_seconds() / 3600:.1f} h behind now)")


def pause(con, dry_run: bool) -> None:
    found = flights(con)
    # Alerts first, so they never evaluate while the collector is already off.
    for name in (ALERTS, COLLECTOR):
        set_schedule(con, name, found[name]["id"], "", dry_run)


def resume(con, start_from: str, dry_run: bool) -> None:
    found = flights(con)
    now = dt.datetime.now(dt.timezone.utc)
    mark = watermark(con)
    if start_from == "now":
        new_mark = (now - dt.timedelta(seconds=DELAY_SECONDS)).replace(second=0, microsecond=0)
        print(f"watermark: {mark and f'{mark:%Y-%m-%d %H:%M}'} -> {new_mark:%Y-%m-%d %H:%M} UTC "
              "(paused period skipped)")
        if not dry_run:
            con.execute(f"INSERT OR REPLACE INTO {STATE} VALUES (?, ?, now())", [EXPORTER, new_mark])
    elif mark is not None:
        gap_hours = (now - mark).total_seconds() / 3600
        runs = max(1, -(-int(gap_hours) // MAX_CATCHUP_HOURS))
        print(f"watermark: {mark:%Y-%m-%d %H:%M} UTC; filling a {gap_hours:.1f} h gap in about {runs} run(s)")

    set_schedule(con, COLLECTOR, found[COLLECTOR]["id"], SCHEDULES[COLLECTOR], dry_run)
    print(f"{COLLECTOR}: running once now so the alert rules see a fresh run")
    if not dry_run:
        run_and_wait(con, found[COLLECTOR]["id"])
    set_schedule(con, ALERTS, found[ALERTS]["id"], SCHEDULES[ALERTS], dry_run)
    if not dry_run:
        status(con)


def main(argv: list[str]) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("status")
    sub.add_parser("pause").add_argument("--dry-run", action="store_true")
    p = sub.add_parser("resume")
    p.add_argument("--from", dest="start_from", choices=["gap", "now"], default="gap")
    p.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    con = duckdb.connect("md:")
    if args.command == "status":
        status(con)
    elif args.command == "pause":
        pause(con, args.dry_run)
    else:
        resume(con, args.start_from, args.dry_run)


if __name__ == "__main__":
    main(sys.argv[1:])
