import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { useDiveState, useSQLQuery } from "@motherduck/react-sql-query";
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Legend, Line, LineChart,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

// The deploy script replaces the placeholder with the URL of the share it
// creates for the metrics database, so every member of the organization can
// open the Dive. Keep the alias: every query below is qualified with it.
export const REQUIRED_DATABASES = [
  { type: "share", path: "__MD_OBSERVABILITY_SHARE_URL__", alias: "md_observability" },
];

const T = '"md_observability"."main"';
// The Query log tab reads MotherDuck's live query history with the same
// filters, for exact percentiles and error messages. It runs as the viewer,
// who needs the "view query history" permission (Admin and Builder preset
// roles); Explorers get a note instead of a failed query.
const QH = "md_information_schema.query_history";

// ---- Time scope: a preset range or a custom UTC window ---------------------------

type RangeKey = "1h" | "6h" | "24h" | "7d" | "30d";
const PRESETS: Record<RangeKey, { span: string; hours: number }> = {
  "1h": { span: "1 hour", hours: 1 },
  "6h": { span: "6 hours", hours: 6 },
  "24h": { span: "24 hours", hours: 24 },
  "7d": { span: "7 days", hours: 168 },
  "30d": { span: "30 days", hours: 720 },
};
type Scope = { label: string; from: string; to: string; bucket: string; fmt: string; custom: boolean };
type Custom = { from: string; to: string };
// datetime-local values; validated before they are interpolated into SQL.
const DT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function bucketFor(hours: number): { bucket: string; fmt: string } {
  if (hours <= 2) return { bucket: "1 minute", fmt: "%H:%M" };
  if (hours <= 12) return { bucket: "5 minutes", fmt: "%H:%M" };
  if (hours <= 48) return { bucket: "15 minutes", fmt: "%H:%M" };
  if (hours <= 24 * 14) return { bucket: "1 hour", fmt: "%m-%d %H:%M" };
  return { bucket: "6 hours", fmt: "%m-%d" };
}

function makeScope(range: RangeKey, custom: Custom): Scope {
  if (DT_RE.test(custom.from) && DT_RE.test(custom.to) && custom.from < custom.to) {
    const hours = (Date.parse(`${custom.to}:00Z`) - Date.parse(`${custom.from}:00Z`)) / 3.6e6;
    return {
      label: `${custom.from.replace("T", " ")} to ${custom.to.replace("T", " ")} UTC`,
      from: `TIMESTAMPTZ '${custom.from}:00+00'`, to: `TIMESTAMPTZ '${custom.to}:00+00'`,
      ...bucketFor(hours), custom: true,
    };
  }
  const p = PRESETS[range] ?? PRESETS["6h"];
  return { label: `last ${range}`, from: `now() - INTERVAL '${p.span}'`, to: "now()", ...bucketFor(p.hours), custom: false };
}
const within = (s: Scope, col: string) => `${col} >= ${s.from} AND ${col} < ${s.to}`;
// The usage tables are hourly; finer buckets would leave most of them empty.
// The start is floored to the hour so the first hourly row is not cut off.
const hourly = (s: Scope): Scope => ({
  ...s, from: `date_trunc('hour', ${s.from})`,
  ...(s.bucket.includes("minute") ? { bucket: "1 hour", fmt: "%m-%d %H:%M" } : {}),
});
// End a late-arriving hourly table's charts at its last landed hour, so the hours still to come do not draw as zero.
const landed = (s: Scope, table: string): Scope =>
  ({ ...s, to: `least(${s.to}, (SELECT max(hour) + INTERVAL 1 MINUTE FROM ${T}."${table}"))` });

// ---- Filters -------------------------------------------------------------------------

type Filters = { user: string; client: string; instance: string; qtype: string; status: string; error: string; version: string; search: string; query: string };
const NO_FILTERS: Filters = { user: "", client: "", instance: "", qtype: "", status: "", error: "", version: "", search: "", query: "" };
const esc = (v: string) => v.replace(/'/g, "''");
const like = (v: string) => `'%${esc(v).replace(/%/g, "\\%").replace(/_/g, "\\_")}%' ESCAPE '\\'`;

// Conditions on the columns of query_detail_minutes (and slow_queries).
function detailWhere(f: Filters): string {
  const c: string[] = [];
  if (f.user) c.push(`user_name = '${esc(f.user)}'`);
  if (f.client) c.push(`client = '${esc(f.client)}'`);
  if (f.instance) c.push(`instance_type = '${esc(f.instance)}'`);
  if (f.qtype) c.push(`query_type = '${esc(f.qtype)}'`);
  if (f.status) c.push(`status = '${esc(f.status)}'`);
  if (f.error) c.push(`error_type = '${esc(f.error)}'`);
  if (f.version) c.push(`duckdb_version = '${esc(f.version)}'`);
  return c.join(" AND ");
}
const queryFiltered = (f: Filters) => !!(f.user || f.client || f.instance || f.qtype || f.status || f.error || f.version || f.query);
// The query id filter (set by the links in Slack alerts) only applies where rows carry a query id.
const queryIdWhere = (f: Filters) => (f.query ? `query_id::VARCHAR = '${esc(f.query)}'` : "");
const andWhere = (...parts: string[]) => parts.filter(Boolean).join(" AND ");

// The same client classification the collector applies to user_agent, for the live query log.
const CLIENT_SQL = `CASE
  WHEN user_agent LIKE '%md-flights(%' THEN 'flight' WHEN user_agent LIKE '%md-dive%' THEN 'dive'
  WHEN user_agent LIKE '%mcp-server-motherduck%' THEN 'mcp' WHEN user_agent LIKE '%motherduck-wasm%' THEN 'ui'
  WHEN user_agent LIKE '% dbt/%' OR user_agent LIKE '%dbt-duckdb%' THEN 'dbt' WHEN user_agent LIKE '%dlt/%' THEN 'dlt'
  WHEN user_agent LIKE '%airflow%' THEN 'airflow' WHEN user_agent LIKE '%pgendpoint%' THEN 'pg_endpoint'
  WHEN user_agent LIKE '%node-neo-api%' OR user_agent LIKE '%nodejs%' THEN 'node' WHEN user_agent LIKE '%jdbc%' THEN 'jdbc'
  WHEN user_agent LIKE '% python/%' THEN 'python' WHEN user_agent LIKE '% go%' THEN 'go' ELSE 'other' END`;

// Conditions on the live query_history columns.
function liveWhere(f: Filters): string {
  const c: string[] = [];
  if (f.user) c.push(`user_name = '${esc(f.user)}'`);
  if (f.client) c.push(`(${CLIENT_SQL}) = '${esc(f.client)}'`);
  if (f.instance) c.push(`coalesce(instance_type, 'unknown') = '${esc(f.instance)}'`);
  if (f.qtype) c.push(`coalesce(query_type, 'UNKNOWN') = '${esc(f.qtype)}'`);
  if (f.status === "ok") c.push("error_type IS NULL");
  if (f.status === "error") c.push("error_type IS NOT NULL");
  if (f.error) c.push(`error_type = '${esc(f.error)}'`);
  if (f.version) c.push(`coalesce(duckdb_version, 'unknown') = '${esc(f.version)}'`);
  if (f.search) c.push(`query_text ILIKE ${like(f.search)}`);
  if (f.query) c.push(queryIdWhere(f));
  return c.join(" AND ");
}

// ---- SQL generators -------------------------------------------------------------------

const spine = (s: Scope) =>
  `SELECT time_bucket(INTERVAL '${s.bucket}', ts) AS b
   FROM generate_series(time_bucket(INTERVAL '${s.bucket}', ${s.from}), ${s.to}, INTERVAL '${s.bucket}') AS g(ts)`;

// One row per bucket with the aggregate columns in `cols`; gaps are kept as NULL.
const seriesSql = (s: Scope, table: string, time: string, cols: string, where = "") =>
  `WITH spine AS (${spine(s)}),
   d AS (SELECT time_bucket(INTERVAL '${s.bucket}', ${time}) AS b, ${cols}
         FROM ${T}."${table}" WHERE ${andWhere(within(s, time), where)} GROUP BY 1)
   SELECT strftime(spine.b, '${s.fmt}') AS t, d.* EXCLUDE (b) FROM spine LEFT JOIN d USING (b) ORDER BY spine.b`;

// One row per (bucket, key) for the `top` keys by total; missing cells are 0.
const keyedSql = (s: Scope, table: string, time: string, key: string, value: string, where = "", top = 8) =>
  keyedFromSql(s, `${T}."${table}"`, time, key, value, where, top);
// The same over any FROM source (a subquery that joins prices, for example).
const keyedFromSql = (s: Scope, source: string, time: string, key: string, value: string, where = "", top = 8) =>
  `WITH spine AS (${spine(s)}),
   d AS (SELECT time_bucket(INTERVAL '${s.bucket}', ${time}) AS b, coalesce(${key}, 'unknown') AS k, ${value} AS v
         FROM ${source} WHERE ${andWhere(within(s, time), where)} GROUP BY 1, 2),
   keys AS (SELECT k FROM d GROUP BY 1 ORDER BY sum(v) DESC LIMIT ${top})
   SELECT strftime(spine.b, '${s.fmt}') AS t, keys.k AS k, coalesce(d.v, 0) AS v
   FROM spine CROSS JOIN keys LEFT JOIN d ON d.b = spine.b AND d.k = keys.k ORDER BY spine.b, keys.k`;

// ---- Formatting --------------------------------------------------------------------------

const N = (v: unknown): number => (v == null ? 0 : Number(v));
const NN = (v: unknown): number | null => (v == null ? null : Number(v));
const fmtNum = (v: number | null): string => {
  if (v == null || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(0)}K`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};
const fmtBytes = (v: number | null): string => {
  if (v == null || !isFinite(v)) return "–";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0; let x = v;
  while (Math.abs(x) >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(i >= 3 ? 2 : 0)} ${units[i]}`;
};
const fmtMs = (v: number | null): string => {
  if (v == null || !isFinite(v)) return "–";
  if (v < 1000) return `${v.toFixed(0)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)} s`;
  return `${(v / 60_000).toFixed(1)} min`;
};
const fmtPct = (v: number | null): string => (v == null || !isFinite(v) ? "–" : `${v.toFixed(2)}%`);
const fmtSec = (v: number | null): string => (v == null ? "–" : fmtMs(v * 1000));

// ---- Theme: light, dark, or auto (follows the operating system) -------------------------------
// Page elements read CSS variables set on the root element; charts (SVG attributes) get concrete
// colors from ChartTheme, because var() is not reliable in SVG presentation attributes.
type ThemeMode = "light" | "auto" | "dark";
type ChartTheme = { grid: string; axis: string; tick: string; tooltipBg: string; tooltipBorder: string; text: string; palette: string[] };
// Colors follow the MotherDuck web app's own theme tokens: "sand" (light: stone grays on white,
// warm sidebar tone for panels) and "dark sand" (warm near-black surfaces), with the app's indigo
// accent and its feedback colors. Fonts are the app's Inter and JetBrains Mono, with system fallbacks.
const APP_FONT = '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const THEMES: Record<"light" | "dark", { vars: Record<string, string>; chart: ChartTheme }> = {
  light: {
    vars: {
      "--md-bg": "#ffffff", "--md-panel": "#f9f6f3", "--md-raised": "#ffffff", "--md-ink": "#1c1917", "--md-muted": "#78716c",
      "--md-secondary": "#57534e", "--md-on-ink": "#ffffff", "--md-selected": "#f0eae5", "--md-hover": "#f5f5f4",
      "--md-border": "rgba(0, 0, 0, 0.15)", "--md-line": "#e7e5e4", "--md-skeleton": "#f5f5f4", "--md-accent": "#494ab9",
      "--md-accent-bg": "#f0f4fd", "--md-accent-border": "#cdd9f8",
      "--md-ok": "#05635a", "--md-warn": "#92400e", "--md-error": "#ba201a", "--md-code-bg": "#f5f5f4",
    },
    chart: { grid: "#e7e5e4", axis: "#d6d3d1", tick: "#78716c", tooltipBg: "#ffffff", tooltipBorder: "#e7e5e4", text: "#1c1917",
      palette: ["#595cd2", "#1e8adb", "#16aa98", "#d97706", "#d9352c", "#8f9eea", "#6fc2ff", "#a8a29e"] },
  },
  dark: {
    vars: {
      "--md-bg": "#1e1c1a", "--md-panel": "#191817", "--md-raised": "#292624", "--md-ink": "#f3eee9", "--md-muted": "#ab9f91",
      "--md-secondary": "#cfc5bc", "--md-on-ink": "#1e1c1a", "--md-selected": "#34302e", "--md-hover": "#292624",
      "--md-border": "rgba(243, 238, 233, 0.18)", "--md-line": "rgba(243, 238, 233, 0.12)", "--md-skeleton": "#292624", "--md-accent": "#afc0f2",
      "--md-accent-bg": "#35365c", "--md-accent-border": "#8f9eea",
      "--md-ok": "#53dbc9", "--md-warn": "#fcd34d", "--md-error": "#ffa2a2", "--md-code-bg": "#141312",
    },
    chart: { grid: "#34302e", axis: "#484441", tick: "#ab9f91", tooltipBg: "#292624", tooltipBorder: "#484441", text: "#f3eee9",
      palette: ["#8f9eea", "#6fc2ff", "#53dbc9", "#fcd34d", "#ff6467", "#afc0f2", "#9bf4e2", "#a8a29e"] },
  },
};
const ChartThemeCtx = createContext<ChartTheme>(THEMES.light.chart);
const useChartTheme = () => useContext(ChartThemeCtx);
const THEME_KEY = "md-observability-theme";

const INK = "var(--md-ink)";
const MUTED = "var(--md-muted)";
const PANEL = "var(--md-panel)";
const BORDER = "1px solid var(--md-border)";
const SKELETON = "var(--md-skeleton)";
const ACCENT = "var(--md-accent)";
// Selected buttons, segments and presets use the app's sidebar selection: a warm fill, ink text.
const SELECTED = "var(--md-selected)";
const toggleStyle = (on: boolean): CSSProperties => ({
  background: on ? SELECTED : "var(--md-raised)", color: on ? INK : "var(--md-secondary)", border: BORDER, fontWeight: on ? 600 : 400,
});
// Status pills keep saturated fills (white text on them reads in both themes); status text uses the themed variants.
const STATUS_COLOR: Record<string, string> = { ok: "#068475", warning: "#d97706", critical: "#d9352c", error: "#d9352c" };
const STATUS_TEXT: Record<string, string> = { ok: "var(--md-ok)", warning: "var(--md-warn)", critical: "var(--md-error)", error: "var(--md-error)" };

// ---- Building blocks ---------------------------------------------------------------------

type Row = Record<string, unknown>;
const rowsOf = (q: { data?: unknown }): Row[] => (Array.isArray(q.data) ? (q.data as Row[]) : []);

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="text-sm font-semibold" style={{ color: INK, letterSpacing: "-0.005em" }}>{title}</h2>
      {note && <p className="text-xs mb-1" style={{ color: MUTED }}>{note}</p>}
      <div className="mt-1">{children}</div>
    </section>
  );
}

function Status({ q, height, children }: { q: { isLoading: boolean; isError: boolean; error: unknown }; height: number; children: ReactNode }) {
  if (q.isLoading) return <div className="animate-pulse rounded" style={{ height, background: SKELETON }} />;
  if (q.isError) return <p className="text-xs" role="alert" style={{ color: STATUS_TEXT.error }}>{String(q.error)}</p>;
  return <>{children}</>;
}

// Drill-down: a KPI can open another tab (by default the Query log) with extra filters or a sort,
// keeping the time scope and the filters already set.
type LogSort = "newest" | "slowest" | "spilled" | "waited";
// `replaceFilters` drops the filters already set (a query id must not be hidden by them); `window` sets a UTC window.
type Drill = { tab?: TabKey; filters?: Partial<Filters>; replaceFilters?: boolean; window?: Custom; sort?: LogSort; hint?: string };
type Nav = { go: (d: Drill) => void; logSort: LogSort; setLogSort: (s: LogSort) => void };
const NavCtx = createContext<Nav>({ go: () => undefined, logSort: "newest", setLogSort: () => undefined });
const useNav = () => useContext(NavCtx);
const drillHint = (d: Drill): string => d.hint ?? `Open the ${d.tab && d.tab !== "log" ? "tab" : "Query log"}${
  d.filters?.status === "error" ? " with errors only" : ""}${d.filters?.client ? ` for ${d.filters.client} queries` : ""}${
  d.filters?.instance ? ` on ${d.filters.instance} Ducklings` : ""}${
  d.sort && d.sort !== "newest" ? `, ${d.sort} first` : ""} for this time scope`;

// Where each alert rule leads: the same views as the "dive" entries of CHECKS in alerts.py, which its
// Slack messages link to. `group` is the alert's group key (e.g. the instance type that spills).
function alertDrill(check: string, group: string): Drill {
  const g = group && group !== "all" ? group : "";
  switch (check) {
    case "query_error_rate": return { filters: { status: "error" } };
    case "p95_latency": return { sort: "slowest" };
    case "spill_to_disk": return { sort: "spilled", filters: g ? { instance: g } : undefined };
    case "long_running_query": return { tab: "users", hint: "Open the Users tab (the query shows in the Query log once it finishes)" };
    case "flight_run_failed": return { tab: "flights", hint: "Open the Flights tab" };
    case "token_expiring": return { tab: "inventory", hint: "Open the Inventory tab" };
    case "storage_growth": return { tab: "storage", hint: "Open the Storage tab" };
    case "collector_not_reporting": case "collector_failing": return { tab: "health", hint: "Open the Collector health tab" };
    default: return { tab: "alerts", hint: "Open the Alerts tab" };
  }
}

type KpiItem = { key: string; label: string; fmt: (v: number | null) => string; to?: Drill };

function Kpis({ sql, items }: { sql: string; items: KpiItem[] }) {
  const q = useSQLQuery(sql);
  const nav = useNav();
  const row = rowsOf(q)[0] ?? {};
  const cols = Math.min(items.length, 7);
  return (
    <div className={`grid gap-3 mb-6 ${cols >= 7 ? "grid-cols-7" : cols === 6 ? "grid-cols-6" : cols === 5 ? "grid-cols-5" : cols === 4 ? "grid-cols-4" : "grid-cols-3"}`}>
      {items.map((it) => {
        const body = (
          <>
            {q.isLoading ? (
              <div className="h-8 w-20 animate-pulse rounded" style={{ background: SKELETON }} />
            ) : (
              <p className="text-2xl font-semibold" style={{ color: INK, letterSpacing: "-0.01em" }}>{q.isError ? "!" : it.fmt(NN(row[it.key]))}</p>
            )}
            <p className="text-xs mt-1" style={{ color: it.to ? ACCENT : MUTED }}>{it.label}{it.to && <span aria-hidden> →</span>}</p>
          </>
        );
        return it.to ? (
          <button key={it.key} type="button" title={drillHint(it.to)} onClick={() => nav.go(it.to!)}
            className="md-kpi md-kpi-link text-left rounded-md px-3 py-2">{body}</button>
        ) : (
          <div key={it.key} className="md-kpi rounded-md px-3 py-2">{body}</div>
        );
      })}
    </div>
  );
}

// Axis, tick and tooltip colors for the active theme (recharts defaults assume a white page).
const axisProps = (c: ChartTheme) => ({ stroke: c.axis, tick: { fill: c.tick } });
const tooltipProps = (c: ChartTheme) => ({
  contentStyle: { background: c.tooltipBg, border: `1px solid ${c.tooltipBorder}`, color: c.text, fontSize: 12 },
  labelStyle: { color: c.text },
  cursor: { fill: c.grid, stroke: c.axis },
});

type LineSpec = { key: string; label: string; fmt?: (v: number | null) => string; axis?: "left" | "right" };

// Multi-column time series (one row per bucket) as lines, or stacked areas.
function Lines({ sql, lines, stacked = false, height = 220 }: { sql: string; lines: LineSpec[]; stacked?: boolean; height?: number }) {
  const q = useSQLQuery(sql);
  const c = useChartTheme();
  const PALETTE = c.palette;
  const data = rowsOf(q).map((r) => {
    const o: Record<string, unknown> = { t: String(r.t) };
    for (const l of lines) o[l.key] = stacked ? N(r[l.key]) : NN(r[l.key]);
    return o;
  });
  // A series with only a few snapshots (a fresh deployment) has no line segments to draw; show its points.
  const sparse = data.filter((o) => lines.some((l) => o[l.key] != null)).length <= 3;
  const fmt = lines[0]?.fmt ?? fmtNum;
  const rightFmt = lines.find((l) => l.axis === "right")?.fmt ?? fmtNum;
  const hasRight = lines.some((l) => l.axis === "right");
  const axes = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke={c.grid} />
      <XAxis dataKey="t" fontSize={10} minTickGap={24} {...axisProps(c)} />
      <YAxis yAxisId="left" fontSize={10} width={52} tickFormatter={(v) => fmt(Number(v))} {...axisProps(c)} />
      {hasRight && <YAxis yAxisId="right" orientation="right" fontSize={10} width={52} tickFormatter={(v) => rightFmt(Number(v))} {...axisProps(c)} />}
      <Tooltip {...tooltipProps(c)} formatter={(v: unknown, name: unknown) => {
        const l = lines.find((x) => x.label === name);
        return [(l?.fmt ?? fmt)(NN(v)), String(name)];
      }} />
      {lines.length > 1 && <Legend wrapperStyle={{ fontSize: 11 }} />}
    </>
  );
  return (
    <Status q={q} height={height}>
      <ResponsiveContainer width="100%" height={height}>
        {stacked ? (
          <AreaChart data={data}>
            {axes}
            {lines.map((l, i) => (
              <Area key={l.key} yAxisId="left" type="linear" dataKey={l.key} name={l.label} stackId="s"
                stroke={PALETTE[i % PALETTE.length]} fill={PALETTE[i % PALETTE.length]} fillOpacity={0.6} />
            ))}
          </AreaChart>
        ) : (
          <LineChart data={data}>
            {axes}
            {lines.map((l, i) => (
              <Line key={l.key} yAxisId={l.axis ?? "left"} type="linear" dataKey={l.key} name={l.label}
                stroke={PALETTE[i % PALETTE.length]} strokeWidth={2} dot={sparse} connectNulls={false} />
            ))}
          </LineChart>
        )}
      </ResponsiveContainer>
    </Status>
  );
}

// Long (t, k, v) rows pivoted into one stacked bar (or area) per key.
function Stacked({ sql, fmt = fmtNum, area = false, height = 220 }: { sql: string; fmt?: (v: number | null) => string; area?: boolean; height?: number }) {
  const q = useSQLQuery(sql);
  const c = useChartTheme();
  const PALETTE = c.palette;
  const rows = rowsOf(q);
  const keys: string[] = [];
  const byT = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const t = String(r.t); const k = String(r.k);
    if (!keys.includes(k)) keys.push(k);
    if (!byT.has(t)) byT.set(t, { t });
    byT.get(t)![k] = N(r.v);
  }
  const data = Array.from(byT.values());
  const axes = (
    <>
      <CartesianGrid strokeDasharray="3 3" stroke={c.grid} />
      <XAxis dataKey="t" fontSize={10} minTickGap={24} {...axisProps(c)} />
      <YAxis fontSize={10} width={52} tickFormatter={(v) => fmt(Number(v))} {...axisProps(c)} />
      <Tooltip {...tooltipProps(c)} formatter={(v: unknown) => fmt(NN(v))} />
      <Legend wrapperStyle={{ fontSize: 11 }} />
    </>
  );
  return (
    <Status q={q} height={height}>
      {data.length === 0 ? (
        <p className="text-xs" style={{ color: MUTED }}>No data for this scope.</p>
      ) : (
        <ResponsiveContainer width="100%" height={height}>
          {area ? (
            <AreaChart data={data}>
              {axes}
              {keys.map((k, i) => (
                <Area key={k} type="linear" dataKey={k} stackId="s" stroke={PALETTE[i % PALETTE.length]}
                  fill={PALETTE[i % PALETTE.length]} fillOpacity={0.6} />
              ))}
            </AreaChart>
          ) : (
            <BarChart data={data}>
              {axes}
              {keys.map((k, i) => (
                <Bar key={k} dataKey={k} stackId="s" fill={PALETTE[i % PALETTE.length]} />
              ))}
            </BarChart>
          )}
        </ResponsiveContainer>
      )}
    </Status>
  );
}

// code: a framed, scrollable block with its line breaks kept and a copy button (query text).
// copy: a copy button next to the value (query ids). A `<key>_len` column, when present, is the
// untruncated length, so a cut-off text says so instead of copying silently short.
// link: a URL built from the row, opened in a new tab (Dives, whose app URL is known).
type Col = { key: string; label: string; fmt?: (v: unknown) => string; align?: "left" | "right"; mono?: boolean; wide?: boolean; code?: boolean; copy?: boolean;
  link?: (r: Row) => string | null };
const num = (f: (v: number | null) => string) => (v: unknown) => f(NN(v));
const text = (v: unknown) => (v == null ? "–" : String(v));
const CODE_FONT = '"JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace';

// The Dive runs in a sandboxed iframe where the async clipboard API may be blocked; fall back to execCommand.
async function copyText(value: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(value); return true; } catch { /* try the fallback */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = value; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

function CopyButton({ value, label = "copy" }: { value: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button type="button" title="Copy to clipboard" onClick={async (e) => { e.stopPropagation(); setState((await copyText(value)) ? "copied" : "failed"); }}
      className="rounded px-1.5 py-0.5 text-xs" style={{ border: BORDER, background: "var(--md-raised)", lineHeight: 1.2, fontFamily: APP_FONT,
        color: state === "copied" ? STATUS_TEXT.ok : state === "failed" ? STATUS_TEXT.error : MUTED }}>
      {state === "copied" ? "copied" : state === "failed" ? "failed" : label}
    </button>
  );
}

// Display only: drop the indentation the lines after the first share (SQL embedded in code is often
// indented to its host language), so the text starts at the frame's left edge.
function dedent(value: string): string {
  const lines = value.replace(/\t/g, "    ").split("\n");
  const rest = lines.slice(1).filter((l) => l.trim() !== "");
  const indent = rest.length ? Math.min(...rest.map((l) => l.length - l.trimStart().length)) : 0;
  return [lines[0], ...lines.slice(1).map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length)))].join("\n");
}

function CodeCell({ value: raw, total }: { value: string; total: number | null }) {
  // DuckDB's trim() strips spaces only; drop leading/trailing newlines and tabs too, for display and copy.
  const cut = total != null && total > raw.length;
  const value = raw.trim();
  return (
    <div style={{ position: "relative", minWidth: 420, maxWidth: 720 }}>
      <pre style={{ margin: 0, padding: "6px 56px 6px 8px", background: "var(--md-code-bg)", border: "1px solid var(--md-line)", borderRadius: 6,
        fontFamily: CODE_FONT, fontSize: 11, lineHeight: 1.45, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 140, overflow: "auto", color: INK }}>
        {dedent(value)}
      </pre>
      <div style={{ position: "absolute", top: 4, right: 4 }}><CopyButton value={value} /></div>
      {cut && <p className="text-xs mt-0.5" style={{ color: MUTED }}>first {fmtNum(raw.length)} of {fmtNum(total)} characters; copy takes the shown part</p>}
    </div>
  );
}

function Table({ sql, columns, empty = "Nothing in this scope." }: { sql: string; columns: Col[]; empty?: string }) {
  const q = useSQLQuery(sql);
  const rows = rowsOf(q);
  return (
    <Status q={q} height={120}>
      {rows.length === 0 ? (
        <p className="text-xs" style={{ color: MUTED }}>{empty}</p>
      ) : (
        <table className="w-full text-xs" style={{ color: INK }}>
          <thead>
            <tr style={{ color: MUTED }}>
              {columns.map((c) => (
                <th key={c.key} className={`py-1 pr-3 font-medium ${c.align === "right" ? "text-right" : "text-left"}`}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} style={{ borderTop: "1px solid var(--md-line)" }}>
                {columns.map((c) => {
                  const v = r[c.key];
                  if (c.code) {
                    return (
                      <td key={c.key} className="py-1.5 pr-3 align-top">
                        {v == null ? "–" : <CodeCell value={String(v)} total={NN(r[`${c.key}_len`])} />}
                      </td>
                    );
                  }
                  return (
                    <td key={c.key} className={`py-1 pr-3 align-top ${c.align === "right" ? "text-right" : "text-left"}`}
                      style={{ ...(c.wide ? { maxWidth: 520, whiteSpace: "pre-wrap", wordBreak: "break-word" }
                        : { maxWidth: 360, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
                        ...(c.mono || c.copy ? { fontFamily: CODE_FONT, fontSize: 11 } : {}) }}
                      title={text(v)}>
                      {c.copy && v != null
                        ? <span className="inline-flex items-center gap-1.5">{(c.fmt ?? text)(v)}<CopyButton value={String(v)} /></span>
                        : c.link && c.link(r)
                          ? <a href={c.link(r)!} target="_blank" rel="noopener noreferrer" style={{ color: ACCENT }}>{(c.fmt ?? text)(v)} ↗</a>
                          : (c.fmt ?? text)(v)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Status>
  );
}

function StatusPill({ status }: { status: string }) {
  return (
    <span className="inline-block rounded px-2 py-0.5 text-xs font-semibold text-white"
      style={{ background: STATUS_COLOR[status] ?? MUTED }}>{status}</span>
  );
}

const Two = ({ children }: { children: ReactNode }) => <div className="grid grid-cols-2 gap-6">{children}</div>;
const orgWide = (f: Filters, what: string) => (queryFiltered(f) ? `${what} are org-wide: the stored percentiles cannot be filtered. See the Query log tab for exact filtered percentiles.` : undefined);

type P = { s: Scope; f: Filters };

// ---- Tabs ----------------------------------------------------------------------------------

function Overview({ s, f }: P) {
  const nav = useNav();
  const dw = detailWhere(f);
  const alerts = useSQLQuery(`SELECT check_name, group_key, status, value, strftime(since, '%m-%d %H:%M') AS since
                               FROM ${T}."alert_state" WHERE status <> 'ok' ORDER BY status, check_name`);
  const firing = rowsOf(alerts);
  return (
    <>
      <Kpis
        sql={`WITH q AS (SELECT sum(queries) AS queries,
                                100.0 * sum(queries) FILTER (WHERE status = 'error') / nullif(sum(queries), 0) AS error_rate,
                                max(max_ms) AS max_ms, count(DISTINCT user_name) AS users
                         FROM ${T}."query_detail_minutes" WHERE ${andWhere(within(s, "minute"), dw)}),
                   l AS (SELECT avg(p95_ms) AS p95 FROM ${T}."query_latency_minutes" WHERE ${within(s, "minute")}),
                   rq AS (SELECT running FROM ${T}."running_queries" ORDER BY captured_at DESC LIMIT 1),
                   st AS (SELECT active_bytes FROM ${T}."storage_totals" ORDER BY captured_at DESC LIMIT 1)
              SELECT q.queries, q.error_rate, q.max_ms, q.users, l.p95, rq.running, st.active_bytes
              FROM q LEFT JOIN l ON true LEFT JOIN rq ON true LEFT JOIN st ON true`}
        items={[
          { key: "queries", label: "Queries", fmt: fmtNum, to: {} },
          { key: "error_rate", label: "Error rate", fmt: fmtPct, to: { filters: { status: "error" } } },
          { key: "max_ms", label: "Slowest query", fmt: fmtMs, to: { sort: "slowest" } },
          { key: "users", label: "Distinct users", fmt: fmtNum, to: { tab: "users", hint: "Open the Users tab for this time scope" } },
          { key: "p95", label: "p95 latency (org-wide avg)", fmt: fmtMs },
          { key: "running", label: "Running now (org-wide)", fmt: fmtNum },
        ]}
      />
      <Section title="Alerts firing now" note="From the alert rules Flight; see the Alerts tab for history.">
        <Status q={alerts} height={24}>
          {firing.length === 0 ? (
            <p className="text-xs" style={{ color: STATUS_TEXT.ok }}>All rules are ok.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {firing.map((a, i) => {
                const d = alertDrill(String(a.check_name), String(a.group_key));
                return (
                  <button key={i} type="button" onClick={() => nav.go(d)} title={drillHint(d)}
                    className="md-kpi-link text-xs rounded-md px-2 py-1 text-left" style={{ background: PANEL, border: BORDER, color: INK }}>
                    <StatusPill status={String(a.status)} /> {String(a.check_name)}
                    {String(a.group_key) !== "all" && <span style={{ color: MUTED }}> [{String(a.group_key)}]</span>}
                    <span style={{ color: MUTED }}> since {String(a.since)}</span>
                    <span style={{ color: ACCENT }}> details →</span>
                  </button>
                );
              })}
            </div>
          )}
        </Status>
      </Section>
      <Two>
        <Section title="Queries per bucket by status">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "status", "sum(queries)", dw)} />
        </Section>
        <Section title="Latency percentiles" note={orgWide(f, "Percentiles") ?? "Per-minute percentiles averaged per bucket."}>
          <Lines sql={seriesSql(s, "query_latency_minutes", "minute", "avg(p50_ms) AS p50, avg(p95_ms) AS p95, avg(p99_ms) AS p99")}
            lines={[{ key: "p50", label: "p50", fmt: fmtMs }, { key: "p95", label: "p95", fmt: fmtMs }, { key: "p99", label: "p99", fmt: fmtMs }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Queries per bucket by client">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "client", "sum(queries)", dw)} />
        </Section>
        <Section title="Running queries and age of the oldest" note="Org-wide snapshots.">
          <Lines sql={seriesSql(s, "running_queries", "captured_at", "max(running) AS running, max(oldest_age_sec) / 60 AS oldest_min")}
            lines={[{ key: "running", label: "running" }, { key: "oldest_min", label: "oldest (min)", axis: "right", fmt: (v) => (v == null ? "–" : `${v.toFixed(0)} min`) }]} />
        </Section>
      </Two>
    </>
  );
}

function Queries({ s, f }: P) {
  const dw = detailWhere(f);
  const slowWhere = andWhere(within(s, "window_end"), dw, f.search ? `query_text ILIKE ${like(f.search)}` : "", queryIdWhere(f));
  return (
    <>
      <Two>
        <Section title="Queries per bucket by type">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "query_type", "sum(queries)", dw)} />
        </Section>
        <Section title="Queries per bucket by instance type">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "instance_type", "sum(queries)", dw)} />
        </Section>
      </Two>
      <Two>
        <Section title="Latency percentiles" note={orgWide(f, "Percentiles")}>
          <Lines sql={seriesSql(s, "query_latency_minutes", "minute", "avg(p50_ms) AS p50, avg(p95_ms) AS p95, avg(p99_ms) AS p99")}
            lines={[{ key: "p50", label: "p50", fmt: fmtMs }, { key: "p95", label: "p95", fmt: fmtMs }, { key: "p99", label: "p99", fmt: fmtMs }]} />
        </Section>
        <Section title="Slowest and average successful query per bucket" note="Filtered. Average is weighted by queries.">
          <Lines sql={seriesSql(s, "query_detail_minutes", "minute",
            "max(max_ms) AS slowest, sum(avg_ms * queries) / nullif(sum(queries), 0) AS average", andWhere("status = 'ok'", dw))}
            lines={[{ key: "slowest", label: "slowest", fmt: fmtMs }, { key: "average", label: "average", fmt: fmtMs }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Slowest successful query per bucket by instance type">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "instance_type", "max(max_ms)", andWhere("status = 'ok'", dw))} fmt={fmtMs} area />
        </Section>
        <Section title="Queue wait: longest per bucket" note="Filtered maximum of the time a query spent queued before execution.">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "instance_type", "max(max_wait_ms)", dw)} fmt={fmtMs} area />
        </Section>
      </Two>
      <Two>
        <Section title="Top clients" note="Derived from user_agent.">
          <Table sql={`SELECT client, sum(queries) AS queries, sum(queries) FILTER (WHERE status = 'error') AS errors, max(max_ms) AS slowest
                       FROM ${T}."query_detail_minutes" WHERE ${andWhere(within(s, "minute"), dw)} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "client", label: "Client" }, { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
              { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" }, { key: "slowest", label: "Slowest", fmt: num(fmtMs), align: "right" }]} />
        </Section>
        <Section title="Top DuckDB client versions">
          <Table sql={`SELECT duckdb_version, sum(queries) AS queries, count(DISTINCT user_name) AS users, sum(queries) FILTER (WHERE status = 'error') AS errors
                       FROM ${T}."query_detail_minutes" WHERE ${andWhere(within(s, "minute"), dw)} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "duckdb_version", label: "Version" }, { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
              { key: "users", label: "Users", fmt: num(fmtNum), align: "right" }, { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" }]} />
        </Section>
      </Two>
      <Section title="Costliest repeated queries" note="Queries grouped by shape (literals and numbers masked as ?), ranked by total elapsed time; the collector keeps the 25 costliest shapes of each window, so totals for rarer shapes are lower bounds. The search box filters the text; copy the sample query id into the Query log filter to see one run.">
        <Table sql={`SELECT shape_id, any_value(shape_text) AS shape_text, mode(client) AS client, mode(top_user) AS top_user, max(users) AS users,
                            sum(queries) AS queries, sum(errors) AS errors, sum(total_sec) AS total_sec,
                            sum(total_sec) * 1000 / nullif(sum(queries), 0) AS avg_ms, max(max_ms) AS max_ms, sum(spilled_bytes) AS spilled,
                            arg_max(sample_query_id, max_ms) AS sample_query_id
                     FROM ${T}."query_shapes"
                     WHERE ${andWhere(within(s, "window_end"), f.search ? `shape_text ILIKE ${like(f.search)}` : "", f.user ? `top_user = '${esc(f.user)}'` : "",
                       f.client ? `client = '${esc(f.client)}'` : "")}
                     GROUP BY shape_id ORDER BY total_sec DESC LIMIT 12`}
          empty="No repeated queries collected in this scope yet."
          columns={[{ key: "shape_text", label: "Query shape", code: true }, { key: "client", label: "Client" }, { key: "top_user", label: "Main user" },
            { key: "queries", label: "Runs", fmt: num(fmtNum), align: "right" },
            { key: "total_sec", label: "Total time", fmt: num(fmtSec), align: "right" },
            { key: "avg_ms", label: "Average", fmt: num(fmtMs), align: "right" }, { key: "max_ms", label: "Slowest", fmt: num(fmtMs), align: "right" },
            { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" }, { key: "spilled", label: "Spilled", fmt: num(fmtBytes), align: "right" },
            { key: "sample_query_id", label: "Sample query id", copy: true }]} />
      </Section>
      <Section title="Slowest queries" note="The slowest queries of each collection window; the collector keeps the first 300 characters of the text. The search box filters the text.">
        <Table sql={`SELECT strftime(end_time, '%m-%d %H:%M') AS at, user_name, client, instance_type, query_type, total_ms, wait_ms, spilled_bytes, error_type, query_text, query_id
                     FROM ${T}."slow_queries" WHERE ${slowWhere} ORDER BY total_ms DESC LIMIT 10`}
          columns={[{ key: "at", label: "Finished" }, { key: "user_name", label: "User" }, { key: "client", label: "Client" },
            { key: "instance_type", label: "Instance" }, { key: "query_type", label: "Type" },
            { key: "total_ms", label: "Elapsed", fmt: num(fmtMs), align: "right" }, { key: "wait_ms", label: "Wait", fmt: num(fmtMs), align: "right" },
            { key: "spilled_bytes", label: "Spilled", fmt: num(fmtBytes), align: "right" }, { key: "error_type", label: "Error" },
            { key: "query_text", label: "Query", code: true }, { key: "query_id", label: "Query id", copy: true }]} />
      </Section>
    </>
  );
}

function Errors({ s, f }: P) {
  const dw = detailWhere(f);
  const w = andWhere(within(s, "minute"), dw);
  return (
    <>
      <Two>
        <Section title="Errors per bucket by error type">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "error_type", "sum(queries)", andWhere("status = 'error'", dw))} />
        </Section>
        <Section title="Error rate">
          <Lines sql={seriesSql(s, "query_detail_minutes", "minute", "100.0 * sum(queries) FILTER (WHERE status = 'error') / nullif(sum(queries), 0) AS rate", dw)}
            lines={[{ key: "rate", label: "error rate", fmt: fmtPct }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Top error types">
          <Table sql={`SELECT error_type, sum(queries) AS errors, count(DISTINCT user_name) AS users FROM ${T}."query_detail_minutes"
                       WHERE ${andWhere(w, "status = 'error'")} GROUP BY 1 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "error_type", label: "Error type" }, { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" },
              { key: "users", label: "Users", fmt: num(fmtNum), align: "right" }]} />
        </Section>
        <Section title="Users with most errors">
          <Table sql={`SELECT user_name, sum(queries) FILTER (WHERE status = 'error') AS errors, sum(queries) AS queries,
                              100.0 * sum(queries) FILTER (WHERE status = 'error') / sum(queries) AS rate
                       FROM ${T}."query_detail_minutes" WHERE ${w} GROUP BY 1 HAVING errors > 0 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "user_name", label: "User" }, { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" },
              { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" }, { key: "rate", label: "Rate", fmt: num(fmtPct), align: "right" }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Errors by client">
          <Table sql={`SELECT client, sum(queries) FILTER (WHERE status = 'error') AS errors, sum(queries) AS queries
                       FROM ${T}."query_detail_minutes" WHERE ${w} GROUP BY 1 HAVING errors > 0 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "client", label: "Client" }, { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" },
              { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" }]} />
        </Section>
        <Section title="Errors by DuckDB version">
          <Table sql={`SELECT duckdb_version, sum(queries) FILTER (WHERE status = 'error') AS errors, sum(queries) AS queries
                       FROM ${T}."query_detail_minutes" WHERE ${w} GROUP BY 1 HAVING errors > 0 ORDER BY 2 DESC LIMIT 8`}
            columns={[{ key: "duckdb_version", label: "Version" }, { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" },
              { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" }]} />
        </Section>
      </Two>
    </>
  );
}

function Users({ s, f }: P) {
  const dw = detailWhere(f);
  const w = andWhere(within(s, "minute"), dw);
  const userTable = (metric: string, label: string, fmt: (v: number | null) => string, having = "") =>
    <Table sql={`SELECT user_name, ${metric} AS v FROM ${T}."query_detail_minutes" WHERE ${w} GROUP BY 1 ${having} ORDER BY 2 DESC LIMIT 8`}
      columns={[{ key: "user_name", label: "User" }, { key: "v", label, fmt: num(fmt), align: "right" }]} />;
  // The previous period of the same length, for "went quiet".
  const prev = `minute >= (${s.from}) - ((${s.to}) - (${s.from})) AND minute < (${s.from})`;
  const active = `(SELECT DISTINCT user_name FROM ${T}."query_detail_minutes" WHERE ${within(s, "minute")})`;
  return (
    <>
      <Kpis
        sql={`SELECT count(*) AS members, count(*) FILTER (WHERE NOT is_service_account) AS humans,
                     count(*) FILTER (WHERE is_service_account) AS services,
                     count(*) FILTER (WHERE member_name IN ${active}) AS active_members,
                     count(*) FILTER (WHERE NOT is_service_account AND member_name NOT IN ${active}) AS idle_humans,
                     (SELECT count(*) FROM ${active}) AS active_users
              FROM ${T}."org_members"`}
        items={[
          { key: "members", label: "Members (hold a role)", fmt: fmtNum },
          { key: "humans", label: "People", fmt: fmtNum },
          { key: "services", label: "Service accounts", fmt: fmtNum },
          { key: "active_users", label: "Users who ran a query", fmt: fmtNum },
          { key: "active_members", label: "Members who ran a query", fmt: fmtNum },
          { key: "idle_humans", label: "People with no query", fmt: fmtNum },
        ]}
      />
      <Two>
        <Section title="Members with no query in this scope" note="People and service accounts who hold a role but ran nothing in the scope (Dive viewers count: their Dive queries run as them). The user filter does not apply.">
          <Table sql={`SELECT member_name, CASE WHEN is_service_account THEN 'service account' ELSE 'person' END AS kind, preset_role, roles,
                              strftime(granted_at, '%Y-%m-%d') AS member_since
                       FROM ${T}."org_members" WHERE member_name NOT IN ${active}
                       ORDER BY is_service_account, granted_at DESC NULLS LAST LIMIT 15`}
            empty="Every member ran a query in this scope."
            columns={[{ key: "member_name", label: "Member" }, { key: "kind", label: "Kind" }, { key: "preset_role", label: "Preset role" },
              { key: "roles", label: "Roles" }, { key: "member_since", label: "Role granted" }]} />
        </Section>
        <Section title="Users who went quiet" note="Ran queries in the previous period of the same length, none in this one.">
          <Table sql={`SELECT user_name, sum(queries) AS queries_before, strftime(max(minute), '%m-%d %H:%M') AS last_seen,
                              string_agg(DISTINCT client, ', ') AS clients
                       FROM ${T}."query_detail_minutes"
                       WHERE ${prev} AND user_name NOT IN ${active}
                       GROUP BY 1 ORDER BY 2 DESC LIMIT 15`}
            empty="Nobody went quiet (or the previous period is not collected)."
            columns={[{ key: "user_name", label: "User" }, { key: "queries_before", label: "Queries before", fmt: num(fmtNum), align: "right" },
              { key: "last_seen", label: "Last seen" }, { key: "clients", label: "Clients" }]} />
        </Section>
      </Two>
      <div className="grid grid-cols-3 gap-6">
        <Section title="Top users by queries">{userTable("sum(queries)", "Queries", fmtNum)}</Section>
        <Section title="Top users by slowest query">{userTable("max(max_ms)", "Slowest", fmtMs)}</Section>
        <Section title="Top users by bytes spilled">{userTable("sum(spilled_bytes)", "Spilled", fmtBytes, "HAVING sum(spilled_bytes) > 0")}</Section>
      </div>
      <Two>
        <Section title="Queries per bucket by user (busiest)">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "user_name", "sum(queries)", dw)} />
        </Section>
        <Section title="Queries per bucket by DuckDB version">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "duckdb_version", "sum(queries)", dw)} area />
        </Section>
      </Two>
      <Two>
        <Section title="Bytes spilled to disk per bucket by instance type">
          <Stacked sql={keyedSql(s, "query_detail_minutes", "minute", "instance_type", "sum(spilled_bytes)", dw)} fmt={fmtBytes} />
        </Section>
        <Section title="Bytes uploaded and downloaded per bucket">
          <Lines sql={seriesSql(s, "query_detail_minutes", "minute", "sum(bytes_uploaded) AS up, sum(bytes_downloaded) AS down", dw)}
            lines={[{ key: "up", label: "uploaded", fmt: fmtBytes }, { key: "down", label: "downloaded", fmt: fmtBytes }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Active users and ducklings per window" note="Org-wide snapshots.">
          <Lines sql={seriesSql(s, "activity_snapshots", "captured_at", "max(active_users) AS users, max(active_ducklings) AS ducklings")}
            lines={[{ key: "users", label: "users" }, { key: "ducklings", label: "ducklings" }]} />
        </Section>
        <Section title="Active ducklings by instance type" note="Org-wide snapshots.">
          <Stacked sql={keyedSql(s, "duckling_snapshots", "captured_at", "instance_type", "max(ducklings)")} area />
        </Section>
      </Two>
    </>
  );
}

// Standard and larger: uptime x size multiplier approximates billed Duckling hours. Pulse is billed per query.
const NOT_PULSE = "duckling_size <> 'Pulse'";
const fmtHours = (v: number | null): string => (v == null || !isFinite(v) ? "–" : v >= 100 ? `${v.toFixed(0)} h` : `${v.toFixed(1)} h`);
const fmtUnits = (v: number | null): string => (v == null || !isFinite(v) ? "–" : v >= 100 ? v.toFixed(0) : v.toFixed(2));
const fmtUsd = (v: number | null): string => {
  if (v == null || !isFinite(v)) return "–";
  if (Math.abs(v) >= 1e4) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const SIZES = ["Pulse", "Standard", "Jumbo", "Mega", "Giga"];

// compute_hours with an estimated cost column: uptime hours x the list price of the size in the organization's
// region (detected by the collector from md_user_info()). Pulse is billed per query, so its cost stays NULL
// rather than being guessed from uptime.
const COSTED = `(SELECT c.*, CASE WHEN p.billed_per_uptime THEN c.uptime_sec / 3600 * p.usd END AS cost
    FROM ${T}."compute_hours" c LEFT JOIN ${T}."pricing" p ON p.is_org_region AND p.item = c.duckling_size)`;
const AI_PRICE = `(SELECT max(usd) FROM ${T}."pricing" WHERE is_org_region AND item = 'AI unit')`;

// Per-bucket cost plus its running total over the scope, from any source with `hour` and `cost`.
const costOverTimeSql = (s: Scope, source: string, cost: string, where = "") =>
  `WITH spine AS (${spine(s)}),
   d AS (SELECT time_bucket(INTERVAL '${s.bucket}', hour) AS b, ${cost} AS v FROM ${source} WHERE ${andWhere(within(s, "hour"), where)} GROUP BY 1)
   SELECT strftime(spine.b, '${s.fmt}') AS t, d.v AS cost, sum(coalesce(d.v, 0)) OVER (ORDER BY spine.b) AS cumulative
   FROM spine LEFT JOIN d USING (b) ORDER BY spine.b`;

// Where the prices come from: the organization's region, as the collector detected it.
function PricedAt({ what }: { what: string }) {
  const q = useSQLQuery(`SELECT cloud, region, tier_label, any_value(as_of)::VARCHAR AS as_of FROM ${T}."pricing"
                         WHERE is_org_region GROUP BY ALL LIMIT 1`);
  const r = rowsOf(q)[0];
  return (
    <p className="text-xs mb-4" style={{ color: MUTED }}>
      <span className="font-semibold" style={{ color: INK }}>Priced at {r ? `${String(r.region)} (${String(r.cloud).toUpperCase()}, ${String(r.tier_label)} list prices)` : "–"}</span>
      {" "}— the organization&apos;s region, read by the collector from <code>md_user_info()</code>. {what}
      {r?.as_of ? ` Prices as of ${String(r.as_of)}.` : ""}
    </p>
  );
}

function UsageNote({ table, children }: { table: string; children: ReactNode }) {
  const through = useSQLQuery(`SELECT strftime(max(hour) + INTERVAL 1 HOUR, '%m-%d %H:%M') AS t FROM ${T}."${table}"`);
  const t = rowsOf(through)[0]?.t;
  return (
    <p className="text-xs mb-3" style={{ color: MUTED }}>
      Hourly, from <code>md_information_schema.{table === "compute_hours" ? "compute_usage" : "agent_usage"}</code>, which arrives about two
      hours late; the newest hours fill in over the following runs. Data through {t ? String(t) : "–"} UTC. {children}
    </p>
  );
}

function ComputeUsage({ s, f }: P) {
  const h = hourly(s);
  const hc = landed(h, "compute_hours");
  const uw = f.user ? `user_name = '${esc(f.user)}'` : "";
  const cw = andWhere(within(h, "hour"), uw);
  const src = COSTED;
  const others = queryFiltered({ ...f, user: "" });
  return (
    <>
      <UsageNote table="compute_hours">
        Duckling hours are uptime × size multiplier for Standard and larger. Estimated cost is uptime × the list price per hour of the
        size; it leaves out Pulse (billed per query), the platform fee and storage, so the invoice is authoritative.
        {others && <span style={{ color: STATUS_TEXT.warning }}> Only the user filter applies on this tab.</span>}
      </UsageNote>
      <PricedAt what="Business plan list prices; discounts and Capacity commitments are not applied." />
      <Kpis
        sql={`SELECT sum(cost) AS cost,
                     sum(duckling_hours) FILTER (WHERE ${NOT_PULSE}) AS dh,
                     sum(uptime_sec) FILTER (WHERE duckling_size = 'Pulse') / 3600 AS pulse_h,
                     sum(cost) FILTER (WHERE is_read_scaling) AS rs_cost,
                     count(DISTINCT user_name) AS compute_users,
                     sum(queries) AS queries
              FROM ${src} x WHERE ${cw}`}
        items={[
          { key: "cost", label: "Estimated compute cost", fmt: fmtUsd },
          { key: "dh", label: "Duckling hours (Standard and larger)", fmt: fmtHours },
          { key: "pulse_h", label: "Pulse uptime (not priced)", fmt: fmtHours },
          { key: "rs_cost", label: "of which read scaling", fmt: fmtUsd },
          { key: "compute_users", label: "Users with a running Duckling", fmt: fmtNum },
          { key: "queries", label: "Queries on those Ducklings", fmt: fmtNum },
        ]}
      />
      <Section title="Estimated Duckling cost over time" note="Per bucket (left axis) and running total over the scope (right axis). Standard and larger.">
        <Lines height={240} sql={costOverTimeSql(hc, `${src} x`, "sum(cost)", uw)}
          lines={[{ key: "cost", label: "per bucket", fmt: fmtUsd }, { key: "cumulative", label: "running total", fmt: fmtUsd, axis: "right" }]} />
      </Section>
      <Two>
        <Section title="Estimated cost per bucket by size" note="Standard and larger.">
          <Stacked sql={keyedFromSql(hc, `${src} x`, "hour", "duckling_size", "sum(cost)", andWhere(NOT_PULSE, uw))} fmt={fmtUsd} />
        </Section>
        <Section title="Estimated cost per bucket by user (busiest)">
          <Stacked sql={keyedFromSql(hc, `${src} x`, "hour", "user_name", "sum(cost)", andWhere(NOT_PULSE, uw))} fmt={fmtUsd} />
        </Section>
      </Two>
      <Two>
        <Section title="Uptime per bucket by size" note="Every size, Pulse included, unweighted.">
          <Stacked sql={keyedSql(hc, "compute_hours", "hour", "duckling_size", "sum(uptime_sec) / 3600", uw)} fmt={fmtHours} area />
        </Section>
        <Section title="Read-scaling uptime per bucket by size" note="Read-scaling replicas only.">
          <Stacked sql={keyedSql(hc, "compute_hours", "hour", "duckling_size", "sum(uptime_sec) / 3600", andWhere("is_read_scaling", uw))} fmt={fmtHours} area />
        </Section>
      </Two>
      <Section title="Top users by estimated cost" note="Ducklings is the most distinct Ducklings the user had in one hour (read-scaling replicas count separately).">
        <Table sql={`SELECT user_name, string_agg(DISTINCT duckling_size, ', ' ORDER BY duckling_size) AS sizes,
                            sum(duckling_hours) FILTER (WHERE ${NOT_PULSE}) AS dh,
                            sum(uptime_sec) FILTER (WHERE duckling_size = 'Pulse') / 3600 AS pulse_h,
                            sum(uptime_sec) FILTER (WHERE is_read_scaling) / 3600 AS rs_h,
                            max(ducklings) AS ducklings, sum(queries) AS queries, sum(cost) AS cost,
                            100.0 * sum(cost) / nullif(sum(sum(cost)) OVER (), 0) AS share
                     FROM ${src} x WHERE ${cw} GROUP BY 1 ORDER BY cost DESC NULLS LAST, pulse_h DESC LIMIT 15`}
          columns={[{ key: "user_name", label: "User" }, { key: "sizes", label: "Sizes" },
            { key: "dh", label: "Duckling hours", fmt: num(fmtHours), align: "right" },
            { key: "pulse_h", label: "Pulse uptime", fmt: num(fmtHours), align: "right" },
            { key: "rs_h", label: "Read-scaling uptime", fmt: num(fmtHours), align: "right" },
            { key: "ducklings", label: "Ducklings", fmt: num(fmtNum), align: "right" },
            { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
            { key: "cost", label: "Estimated cost", fmt: num(fmtUsd), align: "right" },
            { key: "share", label: "Share", fmt: num((v) => (v == null ? "–" : `${v.toFixed(1)}%`)), align: "right" }]} />
      </Section>
      <Section title="Pricing" note="List prices, USD, Business plan: per hour of Duckling uptime by size, and per AI unit. Written by the collector from PRICING_TIERS and AI_UNIT_USD in flight.py. Pulse is billed per query, not per uptime hour.">
        <Table sql={`SELECT cloud, region, tier, tier_label, ${[...SIZES, "AI unit"].map((z) => `max(usd) FILTER (WHERE item = '${z}') AS "${z}"`).join(", ")},
                            CASE WHEN bool_or(is_org_region) THEN '◀ your region' ELSE '' END AS applied
                     FROM ${T}."pricing" GROUP BY cloud, region, tier, tier_label ORDER BY tier, region`}
          empty="No pricing rows yet. The collector writes them on its next run."
          columns={[{ key: "cloud", label: "Cloud" }, { key: "region", label: "Region" }, { key: "tier_label", label: "Tier" },
            ...[...SIZES, "AI unit"].map((z) => ({ key: z, label: z, fmt: num(fmtUsd), align: "right" as const })),
            { key: "applied", label: "" }]} />
      </Section>
    </>
  );
}

function AgentUsage({ s, f }: P) {
  const h = hourly(s);
  const ha = landed(h, "agent_hours");
  const uw = f.user ? `user_name = '${esc(f.user)}'` : "";
  const aw = andWhere(within(h, "hour"), uw);
  const others = queryFiltered({ ...f, user: "" });
  return (
    <>
      <UsageNote table="agent_hours">
        One row per agent run (for chat, one turn); AI units are the run&apos;s model usage, billed per AI unit.
        {others && <span style={{ color: STATUS_TEXT.warning }}> Only the user filter applies on this tab.</span>}
      </UsageNote>
      <PricedAt what="Estimated cost is AI units × the list price per AI unit." />
      <Kpis
        sql={`SELECT sum(ai_units) * ${AI_PRICE} AS cost, sum(ai_units) AS ai_units, sum(runs) AS runs, count(DISTINCT user_name) AS users,
                     sum(ai_units) / nullif(sum(runs), 0) AS per_run, sum(run_sec) / nullif(sum(runs), 0) AS avg_sec, max(max_run_sec) AS max_sec
              FROM ${T}."agent_hours" WHERE ${aw}`}
        items={[
          { key: "cost", label: "Estimated agent cost", fmt: fmtUsd },
          { key: "ai_units", label: "AI units", fmt: fmtUnits },
          { key: "runs", label: "Agent runs", fmt: fmtNum },
          { key: "users", label: "Agent users", fmt: fmtNum },
          { key: "per_run", label: "AI units per run", fmt: fmtUnits },
          { key: "avg_sec", label: "Average run", fmt: fmtSec },
        ]}
      />
      <Section title="Estimated agent cost over time" note="Per bucket (left axis) and running total over the scope (right axis).">
        <Lines height={220} sql={costOverTimeSql(ha, `${T}."agent_hours"`, `sum(ai_units) * ${AI_PRICE}`, uw)}
          lines={[{ key: "cost", label: "per bucket", fmt: fmtUsd }, { key: "cumulative", label: "running total", fmt: fmtUsd, axis: "right" }]} />
      </Section>
      <Two>
        <Section title="AI units per bucket by user">
          <Stacked sql={keyedSql(ha, "agent_hours", "hour", "user_name", "sum(ai_units)", uw)} fmt={fmtUnits} />
        </Section>
        <Section title="Agent runs per bucket by surface">
          <Stacked sql={keyedSql(ha, "agent_hours", "hour", "surface", "sum(runs)", uw)} />
        </Section>
      </Two>
      <Section title="Top agent users">
        <Table sql={`SELECT user_name, string_agg(DISTINCT surface, ', ') AS surfaces, sum(runs) AS runs, sum(ai_units) AS ai_units,
                            sum(ai_units) * ${AI_PRICE} AS cost,
                            sum(ai_units) / nullif(sum(runs), 0) AS units_per_run,
                            sum(run_sec) / nullif(sum(runs), 0) AS avg_sec, max(max_run_sec) AS max_sec,
                            strftime(max(hour), '%m-%d %H:00') AS last_hour
                     FROM ${T}."agent_hours" WHERE ${aw} GROUP BY 1 ORDER BY ai_units DESC LIMIT 20`}
          empty="No agent runs in this scope."
          columns={[{ key: "user_name", label: "User" }, { key: "surfaces", label: "Surfaces" },
            { key: "runs", label: "Runs", fmt: num(fmtNum), align: "right" },
            { key: "ai_units", label: "AI units", fmt: num(fmtUnits), align: "right" },
            { key: "cost", label: "Estimated cost", fmt: num(fmtUsd), align: "right" },
            { key: "units_per_run", label: "Units per run", fmt: num(fmtUnits), align: "right" },
            { key: "avg_sec", label: "Avg run", fmt: num(fmtSec), align: "right" },
            { key: "max_sec", label: "Longest run", fmt: num(fmtSec), align: "right" },
            { key: "last_hour", label: "Last active" }]} />
      </Section>
      <Section title="Agent sessions" note="One row per session (a chat conversation) that started in the scope, costliest first. MotherDuck does not tag the queries an agent runs with its session, so sessions cannot be joined to the query log.">
        <Table sql={`SELECT strftime(first_start, '%m-%d %H:%M') AS started, user_name, surface, runs, ai_units, ai_units * ${AI_PRICE} AS cost,
                            epoch(last_end - first_start) AS span_sec, run_sec, max_run_sec, session_id
                     FROM ${T}."agent_sessions" WHERE ${andWhere(within(h, "first_start"), uw)} ORDER BY ai_units DESC LIMIT 15`}
          empty="No agent sessions started in this scope."
          columns={[{ key: "started", label: "Started" }, { key: "user_name", label: "User" }, { key: "surface", label: "Surface" },
            { key: "runs", label: "Runs", fmt: num(fmtNum), align: "right" },
            { key: "ai_units", label: "AI units", fmt: num(fmtUnits), align: "right" },
            { key: "cost", label: "Estimated cost", fmt: num(fmtUsd), align: "right" },
            { key: "span_sec", label: "First to last run", fmt: num(fmtSec), align: "right" },
            { key: "run_sec", label: "Time in runs", fmt: num(fmtSec), align: "right" },
            { key: "max_run_sec", label: "Longest run", fmt: num(fmtSec), align: "right" },
            { key: "session_id", label: "Session id", copy: true }]} />
      </Section>
    </>
  );
}

function QueryLog({ s, f }: P) {
  const { logSort: sort, setLogSort: setSort } = useNav();
  const access = useSQLQuery(`SELECT 1 FROM ${QH} LIMIT 1`);
  const w = andWhere(within(s, "end_time"), liveWhere(f));
  const order = { newest: "end_time DESC", slowest: "total_elapsed_time DESC", spilled: "bytes_spilled_to_disk DESC NULLS LAST", waited: "wait_time DESC" }[sort];
  if (access.isLoading) return <div className="animate-pulse rounded" style={{ height: 120, background: SKELETON }} />;
  if (access.isError) {
    return (
      <p className="text-xs" role="alert" style={{ color: MUTED }}>
        The Query log reads <code>md_information_schema.query_history</code> live as you, which needs the &quot;view query history&quot;
        permission (the Admin and Builder preset roles). Every other tab reads the collected tables through the share.
        <br />
        <span style={{ color: STATUS_TEXT.error }}>{String(access.error)}</span>
      </p>
    );
  }
  return (
    <>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        Live from <code>md_information_schema.query_history</code> with the filters above, not from the collected tables.
        Exact percentiles for the filtered set, error messages, and the most recent queries. Long windows on a busy org take a few seconds.
      </p>
      <Kpis
        sql={`SELECT count(*) AS queries, count(*) FILTER (WHERE error_type IS NOT NULL) AS errors,
                     quantile_cont(epoch_ms(total_elapsed_time), 0.5) AS p50, quantile_cont(epoch_ms(total_elapsed_time), 0.95) AS p95,
                     quantile_cont(epoch_ms(total_elapsed_time), 0.99) AS p99, sum(bytes_spilled_to_disk) AS spilled,
                     quantile_cont(epoch_ms(wait_time), 0.95) AS wait_p95
              FROM ${QH} WHERE ${w}`}
        items={[
          { key: "queries", label: "Queries", fmt: fmtNum }, { key: "errors", label: "Errors", fmt: fmtNum, to: { filters: { status: "error" } } },
          { key: "p50", label: "p50", fmt: fmtMs }, { key: "p95", label: "p95", fmt: fmtMs }, { key: "p99", label: "p99", fmt: fmtMs, to: { sort: "slowest", hint: "Sort the queries below slowest first" } },
          { key: "wait_p95", label: "p95 wait time", fmt: fmtMs, to: { sort: "waited", hint: "Sort the queries below by wait time, longest first" } },
          { key: "spilled", label: "Spilled to disk", fmt: fmtBytes, to: { sort: "spilled", hint: "Sort the queries below by bytes spilled" } },
        ]}
      />
      <Section title="Error messages" note="Grouped by error type and the first 120 characters of the message.">
        <Table sql={`SELECT error_type, left(regexp_replace(error_message, '\\s+', ' ', 'g'), 120) AS message, count(*) AS n,
                            count(DISTINCT user_name) AS users, strftime(max(end_time), '%m-%d %H:%M') AS last_seen
                     FROM ${QH} WHERE ${andWhere(w, "error_type IS NOT NULL")} GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 10`}
          empty="No errors in this scope."
          columns={[{ key: "error_type", label: "Type" }, { key: "message", label: "Message", mono: true, wide: true },
            { key: "n", label: "Count", fmt: num(fmtNum), align: "right" }, { key: "users", label: "Users", fmt: num(fmtNum), align: "right" },
            { key: "last_seen", label: "Last seen" }]} />
      </Section>
      <Section title="Queries">
        <div className="flex gap-1 mb-2">
          {(["newest", "slowest", "spilled", "waited"] as const).map((k) => (
            <button key={k} onClick={() => setSort(k)} className="text-xs rounded px-2 py-1"
              style={toggleStyle(k === sort)}>{k}</button>
          ))}
        </div>
        <Table sql={`SELECT strftime(end_time, '%m-%d %H:%M:%S') AS at, user_name, duckling_id, ${CLIENT_SQL} AS client, duckdb_version, instance_type, query_type,
                            epoch_ms(total_elapsed_time) AS total_ms, epoch_ms(wait_time) AS wait_ms, bytes_spilled_to_disk AS spilled,
                            error_type, trim(left(query_text, 20000)) AS query_text, length(trim(query_text)) AS query_text_len, query_id::VARCHAR AS query_id
                     FROM ${QH} WHERE ${w} ORDER BY ${order} LIMIT 50`}
          columns={[{ key: "at", label: "Finished" }, { key: "user_name", label: "User" }, { key: "duckling_id", label: "Duckling" },
            { key: "client", label: "Client" },
            { key: "duckdb_version", label: "Version" }, { key: "instance_type", label: "Instance" }, { key: "query_type", label: "Type" },
            { key: "total_ms", label: "Elapsed", fmt: num(fmtMs), align: "right" }, { key: "wait_ms", label: "Wait", fmt: num(fmtMs), align: "right" },
            { key: "spilled", label: "Spilled", fmt: num(fmtBytes), align: "right" }, { key: "error_type", label: "Error" },
            { key: "query_text", label: "Query", code: true }, { key: "query_id", label: "Query id", copy: true }]} />
      </Section>
    </>
  );
}

function Dives({ s, f }: P) {
  const nameWhere = f.search ? `dive_title ILIKE ${like(f.search)}` : "";
  const w = andWhere(within(s, "minute"), nameWhere);
  return (
    <>
      <Kpis
        sql={`WITH a AS (SELECT dives_active, dive_viewers FROM ${T}."activity_snapshots" ORDER BY captured_at DESC LIMIT 1),
                   d AS (SELECT total, created_7d FROM ${T}."catalog_snapshots" WHERE entity = 'dive' ORDER BY captured_at DESC LIMIT 1),
                   g AS (SELECT total, updated_7d FROM ${T}."catalog_snapshots" WHERE entity = 'guide' ORDER BY captured_at DESC LIMIT 1)
              SELECT d.total AS dives, a.dives_active, a.dive_viewers, d.created_7d, g.total AS guides, g.updated_7d
              FROM (SELECT 1) x LEFT JOIN a ON true LEFT JOIN d ON true LEFT JOIN g ON true`}
        items={[
          { key: "dives", label: "Dives", fmt: fmtNum },
          { key: "dives_active", label: "Dives queried (last window)", fmt: fmtNum },
          { key: "dive_viewers", label: "Dive viewers (last window)", fmt: fmtNum },
          { key: "created_7d", label: "Dives created, 7d", fmt: fmtNum },
          { key: "guides", label: "Guides", fmt: fmtNum },
          { key: "updated_7d", label: "Guides updated, 7d", fmt: fmtNum },
        ]}
      />
      <Two>
        <Section title="Dive queries per bucket (busiest Dives)" note="The search box filters Dive titles.">
          <Stacked sql={keyedSql(s, "dive_minutes", "minute", "dive_title", "sum(queries)", nameWhere, 6)} />
        </Section>
        <Section title="Top Dives by queries">
          <Table sql={`SELECT dive_id, any_value(dive_title) AS dive_title, sum(queries) AS queries, max(viewers) AS peak_viewers, sum(errors) AS errors, max(max_ms) AS slowest
                       FROM ${T}."dive_minutes" WHERE ${w} GROUP BY 1 ORDER BY 3 DESC LIMIT 8`}
            columns={[{ key: "dive_title", label: "Dive", link: (r) => (r.dive_id ? DIVE_URL(String(r.dive_id)) : null) }, { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
              { key: "peak_viewers", label: "Peak viewers/min", fmt: num(fmtNum), align: "right" },
              { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" }, { key: "slowest", label: "Slowest", fmt: num(fmtMs), align: "right" }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Dives by status" note="Org-wide snapshots.">
          <Stacked sql={keyedSql(s, "inventory_counts", "captured_at", "label", "max(count)", "entity = 'dive' AND dimension = 'status'")} area />
        </Section>
        <Section title="Active users: 24h / 7d / 30d" note="Org-wide snapshots.">
          <Lines sql={seriesSql(s, "activity_snapshots", "captured_at", "max(users_24h) AS d1, max(users_7d) AS d7, max(users_30d) AS d30")}
            lines={[{ key: "d1", label: "24h" }, { key: "d7", label: "7d" }, { key: "d30", label: "30d" }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Guides by topic" note="Latest snapshot.">
          <Table sql={`SELECT label AS topic, count FROM ${T}."inventory_counts"
                       WHERE entity = 'guide' AND dimension = 'topic' AND captured_at = (SELECT max(captured_at) FROM ${T}."inventory_counts")
                       ORDER BY count DESC LIMIT 8`}
            columns={[{ key: "topic", label: "Topic" }, { key: "count", label: "Guides", fmt: num(fmtNum), align: "right" }]} />
        </Section>
        <Section title="Guides by access" note="Latest snapshot.">
          <Table sql={`SELECT label AS access, count FROM ${T}."inventory_counts"
                       WHERE entity = 'guide' AND dimension = 'access' AND captured_at = (SELECT max(captured_at) FROM ${T}."inventory_counts")
                       ORDER BY count DESC`}
            columns={[{ key: "access", label: "Access" }, { key: "count", label: "Guides", fmt: num(fmtNum), align: "right" }]} />
        </Section>
      </Two>
    </>
  );
}

function Storage({ s, f }: P) {
  const nameWhere = f.search ? `(database_name ILIKE ${like(f.search)} OR owner ILIKE ${like(f.search)})` : "";
  const writerWhere = f.search ? `(database_name ILIKE ${like(f.search)} OR user_name ILIKE ${like(f.search)})` : "";
  const h = hourly(s);
  const sw = andWhere(within(h, "hour"), writerWhere);
  // Daily history is short (storage_info_history keeps about 30 days), so it ignores the time scope.
  const daily = `computed_at >= now() - INTERVAL 31 DAY`;
  const latest = `captured_at = (SELECT max(captured_at) FROM ${T}."storage_snapshots")`;
  return (
    <>
      <Kpis
        sql={`SELECT databases, owners, active_bytes, total_bytes FROM ${T}."storage_totals" ORDER BY captured_at DESC LIMIT 1`}
        items={[
          { key: "databases", label: "Databases with storage", fmt: fmtNum },
          { key: "owners", label: "Database owners", fmt: fmtNum },
          { key: "active_bytes", label: "Active bytes", fmt: fmtBytes },
          { key: "total_bytes", label: "All bytes (incl. history, clones, failsafe)", fmt: fmtBytes },
        ]}
      />
      <Two>
        <Section title="Total storage by kind" note="Org-wide.">
          <Lines stacked sql={seriesSql(s, "storage_totals", "captured_at",
            "max(active_bytes) AS active, max(historical_bytes) AS historical, max(retained_for_clone_bytes) AS clone, max(failsafe_bytes) AS failsafe")}
            lines={[{ key: "active", label: "active", fmt: fmtBytes }, { key: "historical", label: "historical", fmt: fmtBytes },
              { key: "clone", label: "retained for clone", fmt: fmtBytes }, { key: "failsafe", label: "failsafe", fmt: fmtBytes }]} />
        </Section>
        <Section title="Active bytes per database (largest)" note="The search box filters database and owner names.">
          <Stacked sql={keyedSql(s, "storage_snapshots", "captured_at", "database_name", "max(active_bytes)", nameWhere, 8)} fmt={fmtBytes} area />
        </Section>
      </Two>
      <Section title="Largest databases" note="Latest snapshot; needs the Admin role on the collector's token. The search box filters database and owner names.">
        <Table sql={`SELECT database_name, owner, transient, active_bytes, historical_bytes,
                            active_bytes + historical_bytes + retained_for_clone_bytes + failsafe_bytes AS total_bytes
                     FROM ${T}."storage_snapshots" WHERE ${andWhere(latest, nameWhere)} ORDER BY active_bytes DESC LIMIT 15`}
          empty="No storage snapshot for this filter. storage_info requires an organization admin token."
          columns={[{ key: "database_name", label: "Database" }, { key: "owner", label: "Owner" },
            { key: "transient", label: "Transient", fmt: (v) => (v ? "yes" : "no") },
            { key: "active_bytes", label: "Active", fmt: num(fmtBytes), align: "right" },
            { key: "historical_bytes", label: "Historical", fmt: num(fmtBytes), align: "right" },
            { key: "total_bytes", label: "Total", fmt: num(fmtBytes), align: "right" }]} />
      </Section>
      <Two>
        <Section title="Daily storage by kind, last 30 days" note="From storage_info_history, one computation a day; ignores the time scope.">
          <Lines stacked sql={`SELECT strftime(computed_at, '%m-%d') AS t, active_bytes AS active, historical_bytes AS historical,
                                      retained_for_clone_bytes AS clone, failsafe_bytes AS failsafe
                               FROM ${T}."storage_daily" WHERE ${daily} ORDER BY computed_at`}
            lines={[{ key: "active", label: "active", fmt: fmtBytes }, { key: "historical", label: "historical", fmt: fmtBytes },
              { key: "clone", label: "retained for clone", fmt: fmtBytes }, { key: "failsafe", label: "failsafe", fmt: fmtBytes }]} />
        </Section>
        <Section title="Daily active bytes of the largest databases, last 30 days" note="The search box filters database and owner names.">
          <Stacked area fmt={fmtBytes} sql={`WITH d AS (SELECT computed_at, database_name AS k, active_bytes AS v FROM ${T}."storage_daily_databases"
                                                    WHERE ${andWhere(daily, nameWhere)}),
                                         keys AS (SELECT k FROM d WHERE computed_at = (SELECT max(computed_at) FROM d) ORDER BY v DESC LIMIT 8)
                                    SELECT strftime(computed_at, '%m-%d') AS t, k, v FROM d WHERE k IN (SELECT k FROM keys) ORDER BY computed_at, k`} />
        </Section>
      </Two>
      <Two>
        <Section title="Bytes written and deleted per bucket" note="Hourly, from database_snapshots (every commit is a snapshot), refreshed once an hour. The search box filters database and writer names.">
          <Lines sql={seriesSql(h, "snapshot_hours", "hour", "sum(bytes_written) AS written, sum(bytes_deleted) AS deleted", writerWhere)}
            lines={[{ key: "written", label: "written", fmt: fmtBytes }, { key: "deleted", label: "deleted", fmt: fmtBytes }]} />
        </Section>
        <Section title="Snapshots per bucket by database (busiest)">
          <Stacked sql={keyedSql(h, "snapshot_hours", "hour", "database_name", "sum(snapshots)", writerWhere)} />
        </Section>
      </Two>
      <Two>
        <Section title="Fastest-growing databases, last 7 days" note="Active bytes at the newest daily computation against the last one at least 7 days older (a newer database grew from zero), and against the oldest kept (about 30 days). Refreshed hourly; ignores the time scope. The search box filters database and owner names.">
          <Table sql={`SELECT database_name, owner, active_bytes, growth_7d, growth_oldest, strftime(oldest_at, '%m-%d') AS since
                       FROM ${T}."storage_growth" ${nameWhere ? `WHERE ${nameWhere}` : ""} ORDER BY growth_7d DESC LIMIT 12`}
            empty="No growth data yet. It needs an Admin service account (storage_info_history)."
            columns={[{ key: "database_name", label: "Database" }, { key: "owner", label: "Owner" },
              { key: "active_bytes", label: "Active", fmt: num(fmtBytes), align: "right" },
              { key: "growth_7d", label: "Growth, 7 days", fmt: num(fmtBytes), align: "right" },
              { key: "growth_oldest", label: "Growth since", fmt: num(fmtBytes), align: "right" }, { key: "since", label: "Since" }]} />
        </Section>
        <Section title="Large databases with no activity in this scope" note="Among the largest databases: no query named the database (lineage) and nobody wrote to it (snapshots). A query that reads it without naming it (its connection's default database) is not seen, so treat these as candidates to check, not as unused.">
          <Table sql={`SELECT database_name, owner, active_bytes,
                              active_bytes + historical_bytes + retained_for_clone_bytes + failsafe_bytes AS total_bytes
                       FROM ${T}."storage_snapshots"
                       WHERE ${andWhere(latest, nameWhere)}
                         AND lower(database_name) NOT IN (SELECT DISTINCT database_name FROM ${T}."lineage_edges"
                                                          WHERE ${within(s, "window_end")} AND database_name IS NOT NULL)
                         AND database_name NOT IN (SELECT DISTINCT database_name FROM ${T}."snapshot_hours" WHERE ${within(h, "hour")})
                       ORDER BY active_bytes DESC LIMIT 12`}
            empty="Every large database was read or written in this scope."
            columns={[{ key: "database_name", label: "Database" }, { key: "owner", label: "Owner" },
              { key: "active_bytes", label: "Active", fmt: num(fmtBytes), align: "right" },
              { key: "total_bytes", label: "Total", fmt: num(fmtBytes), align: "right" }]} />
        </Section>
      </Two>
      <Section title="Databases by bytes written" note="Writers are the users and service accounts whose commits created the snapshots.">
        <Table sql={`SELECT database_name, string_agg(DISTINCT user_name, ', ') AS writers, sum(snapshots) AS snapshots,
                            sum(named_snapshots) AS named, sum(bytes_written) AS written, sum(bytes_deleted) AS deleted,
                            arg_max(active_bytes, hour) AS active
                     FROM ${T}."snapshot_hours" WHERE ${sw} GROUP BY 1 ORDER BY written DESC LIMIT 15`}
          empty="No snapshots in this scope."
          columns={[{ key: "database_name", label: "Database" }, { key: "writers", label: "Writers" },
            { key: "snapshots", label: "Snapshots", fmt: num(fmtNum), align: "right" },
            { key: "named", label: "Named", fmt: num(fmtNum), align: "right" },
            { key: "written", label: "Written", fmt: num(fmtBytes), align: "right" },
            { key: "deleted", label: "Deleted", fmt: num(fmtBytes), align: "right" },
            { key: "active", label: "Active (latest)", fmt: num(fmtBytes), align: "right" }]} />
      </Section>
    </>
  );
}

// One row per run (a run split across collection windows is merged by run_id), with its estimated runtime cost:
// the run's duration from the runs API when the collector tracked it, else its query span (a lower bound), times
// the list price per hour of the Flight's instance type (F4 when not yet known).
const flightRunsSql = (where: string) =>
  `WITH r AS (
     SELECT flight_id, any_value(flight_name) AS flight_name, any_value(owner_name) AS owner_name, run_id,
            min(first_start) AS started, max(last_end) AS ended, epoch(max(last_end) - min(first_start)) AS span_sec,
            sum(queries) AS queries, sum(errors) AS errors, sum(query_sec) AS query_sec, max(max_ms) AS max_ms,
            sum(spilled_bytes) AS spilled, mode(error_type) AS error_type
     FROM ${T}."flight_query_runs" WHERE ${where} GROUP BY flight_id, run_id)
   SELECT r.*, fr.status AS run_status, coalesce(fr.duration_sec, r.span_sec) AS runtime_sec, coalesce(d.instance_type, 'F4') AS instance_type,
          coalesce(fr.duration_sec, r.span_sec) / 3600 * p.usd AS runtime_cost
   FROM r
   LEFT JOIN (SELECT run_id, any_value(status) AS status, max(duration_sec) AS duration_sec FROM ${T}."flight_runs" GROUP BY run_id) fr USING (run_id)
   LEFT JOIN ${T}."flight_details" d USING (flight_id)
   LEFT JOIN ${T}."pricing" p ON p.is_org_region AND p.item = coalesce(d.instance_type, 'F4')`;

function Flights({ s, f }: P) {
  const nameWhere = f.search ? `(flight_name ILIKE ${like(f.search)} OR owner_name ILIKE ${like(f.search)})` : "";
  const userWhere = f.user ? `(owner_name = '${esc(f.user)}' OR user_name = '${esc(f.user)}')` : "";
  const w = andWhere(within(s, "last_end"), nameWhere, userWhere);
  const runs = flightRunsSql(w);
  const tracked = andWhere(within(s, "ended_at"), f.search ? `flight_name ILIKE ${like(f.search)}` : "");
  return (
    <>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        Every query a Flight sends carries its Flight and run id, so runs, queries, errors and query time below cover every Flight in the
        organization (the 50 busiest per collection window), read from <code>query_history</code>. A run&apos;s span is its first query
        start to its last query end, a lower bound on its runtime. A run with query errors may still have succeeded; run status comes from the
        runs API: the collector tracks its own Flights plus the 10 Flights with the most runs with query errors over the last day (bottom of the
        tab). Estimated runtime cost is the run&apos;s duration (runs API) or query span × the list price of the Flight&apos;s instance type; the
        SQL a Flight sends runs on a Duckling and is in Compute usage. The search box filters Flight and owner names; the user filter
        matches the owner or the querying user.
      </p>
      <Kpis
        sql={`WITH c AS (SELECT count(*) AS flights, count(*) FILTER (WHERE schedule_status = 'ACTIVE') AS scheduled,
                                count(DISTINCT owner_name) AS owners
                         FROM ${T}."flight_catalog" ${nameWhere ? `WHERE ${nameWhere}` : ""}),
                   r AS (SELECT count(DISTINCT flight_id) AS ran, count(*) AS runs, sum(queries) AS queries,
                                count(*) FILTER (WHERE errors > 0) AS err_runs, sum(runtime_cost) AS runtime_cost
                         FROM (${runs}))
              SELECT * FROM c, r`}
        items={[
          { key: "flights", label: "Flights in the organization", fmt: fmtNum },
          { key: "runtime_cost", label: "Estimated runtime cost", fmt: fmtUsd },
          { key: "ran", label: "Flights that ran", fmt: fmtNum },
          { key: "runs", label: "Runs", fmt: fmtNum },
          { key: "queries", label: "Queries from Flights", fmt: fmtNum, to: { filters: { client: "flight" } } },
          { key: "err_runs", label: "Runs with query errors", fmt: fmtNum, to: { filters: { client: "flight", status: "error" } } },
        ]}
      />
      <Two>
        <Section title="Runs per bucket by Flight (busiest)">
          <Stacked sql={keyedFromSql(s, `(${runs}) r`, "ended", "flight_name", "count(*)")} />
        </Section>
        <Section title="Query time per bucket by Flight" note="Sum of the elapsed time of the Flights' queries.">
          <Stacked sql={keyedFromSql(s, `(${runs}) r`, "ended", "flight_name", "sum(query_sec)")} fmt={fmtSec} area />
        </Section>
      </Two>
      <Section title="Busiest Flights">
        <Table sql={`SELECT r.flight_name, r.owner_name, c.schedule_cron, c.schedule_status, any_value(r.instance_type) AS instance_type, count(*) AS runs,
                            count(*) FILTER (WHERE r.errors > 0) AS err_runs, sum(r.queries) AS queries,
                            median(r.span_sec) AS median_span, max(r.span_sec) AS max_span, sum(r.query_sec) AS query_sec,
                            sum(r.runtime_cost) AS runtime_cost,
                            strftime(max(r.ended), '%m-%d %H:%M') AS last_run, r.flight_id
                     FROM (${runs}) r LEFT JOIN ${T}."flight_catalog" c USING (flight_id)
                     GROUP BY r.flight_id, r.flight_name, r.owner_name, c.schedule_cron, c.schedule_status
                     ORDER BY runs DESC LIMIT 15`}
          columns={[{ key: "flight_name", label: "Flight" }, { key: "owner_name", label: "Owner" },
            { key: "schedule_cron", label: "Schedule", mono: true }, { key: "schedule_status", label: "Schedule status" },
            { key: "instance_type", label: "Size" }, { key: "runtime_cost", label: "Est. runtime cost", fmt: num(fmtUsd), align: "right" },
            { key: "runs", label: "Runs", fmt: num(fmtNum), align: "right" },
            { key: "err_runs", label: "With errors", fmt: num(fmtNum), align: "right" },
            { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
            { key: "median_span", label: "Median span", fmt: num(fmtSec), align: "right" },
            { key: "max_span", label: "Longest span", fmt: num(fmtSec), align: "right" },
            { key: "query_sec", label: "Query time", fmt: num(fmtSec), align: "right" },
            { key: "last_run", label: "Last run" }, { key: "flight_id", label: "Flight id", copy: true }]} />
      </Section>
      <Two>
        <Section title="Runs with query errors" note="Most recent first.">
          <Table sql={`SELECT strftime(ended, '%m-%d %H:%M') AS at, flight_name, coalesce(lower(run_status), 'not tracked') AS run_status,
                              errors, queries, error_type, run_id
                       FROM (${runs}) WHERE errors > 0 ORDER BY ended DESC LIMIT 10`}
            empty="No Flight run had a query error in this scope."
            columns={[{ key: "at", label: "Ended" }, { key: "flight_name", label: "Flight" },
              { key: "run_status", label: "Run status" },
              { key: "errors", label: "Errors", fmt: num(fmtNum), align: "right" }, { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
              { key: "error_type", label: "Error type" }, { key: "run_id", label: "Run id", copy: true }]} />
        </Section>
        <Section title="Longest runs" note="By span from first query to last query end.">
          <Table sql={`SELECT strftime(started, '%m-%d %H:%M') AS at, flight_name, owner_name, span_sec, queries, query_sec, spilled
                       FROM (${runs}) ORDER BY span_sec DESC LIMIT 10`}
            columns={[{ key: "at", label: "Started" }, { key: "flight_name", label: "Flight" }, { key: "owner_name", label: "Owner" },
              { key: "span_sec", label: "Span", fmt: num(fmtSec), align: "right" }, { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
              { key: "query_sec", label: "Query time", fmt: num(fmtSec), align: "right" }, { key: "spilled", label: "Spilled", fmt: num(fmtBytes), align: "right" }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Flights by owner" note="Current catalog.">
          <Table sql={`SELECT owner_name, count(*) AS flights, count(*) FILTER (WHERE schedule_status = 'ACTIVE') AS scheduled,
                              strftime(max(updated_at), '%Y-%m-%d') AS last_updated
                       FROM ${T}."flight_catalog" ${nameWhere ? `WHERE ${nameWhere}` : ""} GROUP BY 1 ORDER BY 2 DESC LIMIT 10`}
            columns={[{ key: "owner_name", label: "Owner" }, { key: "flights", label: "Flights", fmt: num(fmtNum), align: "right" },
              { key: "scheduled", label: "Scheduled", fmt: num(fmtNum), align: "right" }, { key: "last_updated", label: "Last updated" }]} />
        </Section>
        <Section title="Scheduled Flights that did not run" note="Active schedule, no query from the Flight in this scope (a Flight that runs no SQL also lands here).">
          <Table sql={`SELECT flight_name, owner_name, schedule_cron, strftime(updated_at, '%Y-%m-%d') AS updated, flight_id
                       FROM ${T}."flight_catalog" c
                       WHERE schedule_status = 'ACTIVE' ${nameWhere ? `AND ${nameWhere}` : ""}
                         AND flight_id NOT IN (SELECT DISTINCT flight_id FROM ${T}."flight_query_runs" WHERE ${within(s, "last_end")})
                       ORDER BY updated_at DESC LIMIT 10`}
            empty="Every scheduled Flight ran in this scope."
            columns={[{ key: "flight_name", label: "Flight" }, { key: "owner_name", label: "Owner" },
              { key: "schedule_cron", label: "Schedule", mono: true }, { key: "updated", label: "Updated" },
              { key: "flight_id", label: "Flight id", copy: true }]} />
        </Section>
      </Two>
      <Two>
        <Section title="Run status from the runs API" note="The collector's own Flights plus the Flights with the most runs with query errors over the last day, so it includes failed and pending runs.">
          <Stacked sql={keyedSql(s, "flight_runs", "ended_at", "status", "count(*)", f.search ? `flight_name ILIKE ${like(f.search)}` : "")} height={180} />
        </Section>
        <Section title="Tracked Flights: did the runs succeed?" note="Per Flight, from the runs API. A Flight with query errors but only succeeded runs handles its errors.">
          <Table sql={`SELECT flight_name, count(*) AS runs, count(*) FILTER (WHERE status = 'succeeded') AS succeeded,
                              count(*) FILTER (WHERE status = 'failed') AS failed, count(*) FILTER (WHERE status NOT IN ('succeeded', 'failed')) AS other,
                              median(duration_sec) AS median_sec, arg_max(status, ended_at) AS last_status,
                              strftime(max(ended_at) FILTER (WHERE status = 'failed'), '%m-%d %H:%M') AS last_failed, flight_id
                       FROM ${T}."flight_runs" WHERE ${tracked} GROUP BY flight_id, flight_name ORDER BY failed DESC, runs DESC LIMIT 12`}
            empty="No tracked runs ended in this scope."
            columns={[{ key: "flight_name", label: "Flight" }, { key: "runs", label: "Runs", fmt: num(fmtNum), align: "right" },
              { key: "succeeded", label: "Succeeded", fmt: num(fmtNum), align: "right" }, { key: "failed", label: "Failed", fmt: num(fmtNum), align: "right" },
              { key: "other", label: "Other", fmt: num(fmtNum), align: "right" }, { key: "median_sec", label: "Median run", fmt: num(fmtSec), align: "right" },
              { key: "last_status", label: "Last status" }, { key: "last_failed", label: "Last failure" }, { key: "flight_id", label: "Flight id", copy: true }]} />
        </Section>
      </Two>
    </>
  );
}

// ---- Lineage ---------------------------------------------------------------------------------
// Nodes are keyed '<type>:<id>': flight:<id>, dive:<id>, guide:<id>, client:<client · user>,
// table:<db.schema.table or the name as written>, database:<name>, file:<scheme://bucket/prefix>.
// Edges point the way data flows: a writer → the table it writes → a reader. Guides point from what
// they document to the Guide; a Dive's attached databases point to the Dive.

type Gran = "table" | "database";
const NODE_TYPES = ["flight", "dive", "guide", "client", "table", "database", "file"] as const;
type NodeType = (typeof NODE_TYPES)[number];
const NODE_COLOR: Record<NodeType, string> = {
  flight: "#1e8adb", dive: "#d9352c", guide: "#16aa98", client: "#6470dd", table: "#d97706", database: "#b45309", file: "#78716c",
};
const NODE_LABEL: Record<NodeType, string> = {
  flight: "Flight", dive: "Dive", guide: "Guide", client: "Other client", table: "Table", database: "Database", file: "File",
};
const nodeType = (k: string): NodeType => (k.split(":")[0] as NodeType);

// A table's canonical name: three parts when the database is known (db.table means db.main.table).
const TABLE_KEY = `CASE WHEN ref_kind = 'file' THEN 'file:' || ref
  WHEN database_name IS NOT NULL AND len(string_split(ref, '.')) = 2 THEN 'table:' || database_name || '.main.' || split_part(ref, '.', 2)
  ELSE 'table:' || ref END`;

function edgesSql(s: Scope, gran: Gran, clients: boolean): string {
  const target = gran === "database"
    ? `CASE WHEN ref_kind = 'file' THEN 'file:' || ref WHEN database_name IS NOT NULL THEN 'database:' || database_name END`
    : TABLE_KEY;
  const guideTarget = gran === "database"
    ? `'database:' || database_name`
    : `CASE WHEN object_name IS NULL THEN 'database:' || database_name
            ELSE 'table:' || lower(database_name || '.' || coalesce(schema_name, 'main') || '.' || object_name) END`;
  return `
    le AS (SELECT object_type || ':' || object_id AS obj, ${target} AS tgt, access, queries, errors, last_seen, database_name
           FROM ${T}."lineage_edges" WHERE ${andWhere(within(s, "window_end"), clients ? "" : "object_type <> 'client'")}),
    E AS (
      SELECT obj AS src, tgt AS dst, 'write' AS kind, sum(queries) AS queries, sum(errors) AS errors, max(last_seen) AS last_seen
      FROM le WHERE access = 'write' AND tgt IS NOT NULL GROUP BY 1, 2
      UNION ALL
      SELECT tgt, obj, 'read', sum(queries), sum(errors), max(last_seen) FROM le WHERE access = 'read' AND tgt IS NOT NULL GROUP BY 1, 2
      UNION ALL${gran === "table" ? `
      -- A database a Dive attaches is a node of its own; link the objects that write into it, so
      -- writer -> database -> Dive is two hops (the tables in between would make it three).
      SELECT obj, 'database:' || database_name, 'write', sum(queries), sum(errors), max(last_seen) FROM le
      WHERE access = 'write' AND database_name IN (SELECT lower(alias) FROM ${T}."dive_resources" WHERE alias IS NOT NULL) GROUP BY 1, 2
      UNION ALL` : ""}
      SELECT DISTINCT 'database:' || lower(alias), 'dive:' || dive_id, 'attaches', NULL, NULL, NULL::TIMESTAMPTZ
      FROM ${T}."dive_resources" WHERE alias IS NOT NULL
      UNION ALL
      SELECT DISTINCT CASE ref_type WHEN 'flight' THEN 'flight:' || ref_flight_id WHEN 'dive' THEN 'dive:' || ref_dive_id
                                    WHEN 'guide' THEN 'guide:' || ref_guide_id ELSE ${guideTarget} END,
             'guide:' || guide_id, 'documents', NULL, NULL, NULL::TIMESTAMPTZ
      FROM ${T}."guide_references" WHERE ref_type <> 'none'
        AND (ref_type IN ('flight', 'dive', 'guide') OR database_name IS NOT NULL)
    ),
    L AS (
      SELECT 'flight:' || flight_id AS k, flight_name AS label, owner_name AS owner,
             coalesce('schedule ' || schedule_cron || ' (' || lower(schedule_status) || ')', 'no schedule') AS detail FROM ${T}."flight_catalog"
      UNION ALL SELECT 'dive:' || dive_id, title, owner_name, status FROM ${T}."dive_catalog"
      UNION ALL SELECT 'guide:' || guide_id, title, owner_name, coalesce(topic, '') || ' · ' || access FROM ${T}."guide_catalog"
    )`;
}

const labelOf = (k: string, label: unknown): string => {
  if (label != null && String(label) !== "") return String(label);
  const id = k.slice(k.indexOf(":") + 1);
  const t = nodeType(k);
  return t === "flight" || t === "dive" || t === "guide" ? `${NODE_LABEL[t]} ${id.slice(0, 8)}…` : id;
};
const DIVE_URL = (id: string) => `https://app.motherduck.com/dives/${id}`;

type GNode = { k: string; label: string; col: number; queries: number };
type GEdge = { src: string; dst: string; kind: string; queries: number | null; errors: number | null };

type View = { k: number; x: number; y: number };
const ZOOM_MIN = 0.3, ZOOM_MAX = 2.5;

// Pan and zoom: the graph is drawn in its own coordinates and shown through a translate+scale
// transform. Default view: natural size (1 unit = 1 px), shrunk to fit the frame when wider or taller.
// Drag the background (or a node) to move, pinch or ctrl/cmd + scroll to zoom, buttons for zoom and fit.
function LineageGraph({ nodes, edges, focus, onPick }: { nodes: GNode[]; edges: GEdge[]; focus: string; onPick: (k: string) => void }) {
  const c = useChartTheme();
  const W = 1180, NW = 196, NH = 26, GAP = 8, TOP = 26;
  const xs = [8, 250, 492, 734, 976];
  const byCol = [0, 1, 2, 3, 4].map((col) => nodes.filter((n) => n.col === col));
  const rows = Math.max(1, ...byCol.map((l) => l.length));
  const H = TOP + rows * (NH + GAP) + 8;
  const pos = new Map<string, { x: number; y: number }>();
  byCol.forEach((list, col) => {
    const offset = TOP + ((rows - list.length) * (NH + GAP)) / 2;
    list.forEach((n, i) => pos.set(n.k, { x: xs[col], y: offset + i * (NH + GAP) }));
  });
  const maxQ = Math.max(1, ...edges.map((e) => e.queries ?? 0));
  const headers = ["upstream, 2 hops", "upstream", "selected", "downstream", "downstream, 2 hops"];

  const frame = useRef<HTMLDivElement>(null);
  const [fw, setFw] = useState(900);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => setFw(Math.max(320, entries[0].contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const FH = Math.round(Math.min(560, Math.max(220, H * Math.min(1, fw / W)) + 8));
  const fit = (): View => {
    const k = Math.min(1, (fw - 16) / W, (FH - 16) / H);
    return { k, x: (fw - W * k) / 2, y: Math.max(8, (FH - H * k) / 2) };
  };
  const [view, setView] = useState<View | null>(null);
  const v = view ?? fit();
  // A new focus or frame size starts from the fitted view again.
  useEffect(() => { setView(null); }, [focus, nodes.length, fw]);

  const zoomAt = (factor: number, cx = fw / 2, cy = FH / 2) => {
    const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, v.k * factor));
    const r = k / v.k;
    setView({ k, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r });
  };
  // Wheel zoom needs a non-passive listener to stop the page scrolling; plain scrolling still scrolls the page.
  const viewRef = useRef(v);
  viewRef.current = v;
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cur = viewRef.current;
      const k = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, cur.k * Math.exp(-e.deltaY * 0.01)));
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top, r = k / cur.k;
      setView({ k, x: cx - (cx - cur.x) * r, y: cy - (cy - cur.y) * r });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const moved = useRef(false);
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false };
    moved.current = false;
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) { d.moved = true; moved.current = true; setDragging(true); (e.currentTarget as Element).setPointerCapture(e.pointerId); }
    setView({ k: v.k, x: d.vx + dx, y: d.vy + dy });
  };
  const onPointerUp = () => { drag.current = null; setDragging(false); };

  const btn = "md-graph-btn rounded-md text-xs";
  return (
    <div ref={frame} style={{ position: "relative", height: FH, overflow: "hidden", borderRadius: 8, border: "1px solid var(--md-line)", background: "var(--md-panel)",
      touchAction: "none", cursor: dragging ? "grabbing" : "grab" }}>
      <svg width={fw} height={FH} style={{ display: "block", fontFamily: "inherit", userSelect: "none" }} role="img" aria-label="Lineage graph"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={onPointerUp}>
        <g transform={`translate(${v.x},${v.y}) scale(${v.k})`}>
          {headers.map((h, i) => (
            <text key={h} x={xs[i] + NW / 2} y={14} textAnchor="middle" fontSize={10} fill={c.tick}>{byCol[i].length ? h : ""}</text>
          ))}
          {edges.map((e, i) => {
            const a = pos.get(e.src); const b = pos.get(e.dst);
            if (!a || !b) return null;
            // An edge pointing left (an object that reads and writes the same table) runs between the facing sides.
            const back = b.x < a.x;
            const x1 = back ? a.x : a.x + NW, y1 = a.y + NH / 2, x2 = back ? b.x + NW : b.x, y2 = b.y + NH / 2;
            const dx = Math.max(40, Math.abs(x2 - x1) / 2);
            const w = e.queries == null ? 1 : 1 + 3 * Math.log10(1 + (9 * (e.queries ?? 0)) / maxQ);
            const color = e.kind === "write" ? NODE_COLOR.dive : e.kind === "read" ? c.axis : NODE_COLOR.guide;
            return (
              <path key={i} d={back ? `M${x1},${y1} C${x1 - dx},${y1} ${x2 + dx},${y2} ${x2},${y2}` : `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`} fill="none" stroke={color}
                strokeWidth={w} strokeOpacity={0.7} strokeDasharray={e.kind === "documents" ? "4 3" : e.kind === "attaches" ? "1 3" : undefined}>
                <title>{`${e.kind}${e.queries != null ? ` · ${fmtNum(e.queries)} queries` : ""}${e.errors ? ` · ${fmtNum(e.errors)} with errors` : ""}`}</title>
              </path>
            );
          })}
          {nodes.map((n) => {
            const p = pos.get(n.k)!;
            const t = nodeType(n.k);
            const selected = n.k === focus;
            const label = n.label.length > 30 ? `${n.label.slice(0, 29)}…` : n.label;
            return (
              <g key={n.k} transform={`translate(${p.x},${p.y})`} style={{ cursor: "pointer" }}
                onClick={() => { if (!moved.current) onPick(n.k); }}>
                <title>{`${NODE_LABEL[t]}: ${n.label}`}</title>
                <rect width={NW} height={NH} rx={6} fill={c.tooltipBg} stroke={NODE_COLOR[t]} strokeWidth={selected ? 2.5 : 1.2} />
                <rect width={5} height={NH} rx={2} fill={NODE_COLOR[t]} />
                <text x={11} y={NH / 2 + 4} fontSize={11} fill={c.text} fontWeight={selected ? 600 : 400}>{label}</text>
              </g>
            );
          })}
        </g>
      </svg>
      <div className="flex items-center gap-1 rounded-md px-1 py-1" style={{ position: "absolute", bottom: 6, right: 8, background: "var(--md-panel)" }}
        onPointerDown={(e) => e.stopPropagation()}>
        <button type="button" className={btn} title="Zoom out" aria-label="Zoom out" onClick={() => zoomAt(1 / 1.25)} style={{ width: 26, height: 26 }}>−</button>
        <span className="text-xs" style={{ color: MUTED, minWidth: 38, textAlign: "center" }}>{Math.round(v.k * 100)}%</span>
        <button type="button" className={btn} title="Zoom in" aria-label="Zoom in" onClick={() => zoomAt(1.25)} style={{ width: 26, height: 26 }}>+</button>
        <button type="button" className={btn} title="Fit the graph in the frame" onClick={() => setView(null)} style={{ height: 26, padding: "0 8px" }}>fit</button>
        <button type="button" className={btn} title="Natural size (100%)" onClick={() => setView({ k: 1, x: 8, y: 8 })} style={{ height: 26, padding: "0 8px" }}>1:1</button>
      </div>
      <p className="text-xs" style={{ position: "absolute", left: 10, bottom: 6, color: MUTED, pointerEvents: "none" }}>
        drag to move · pinch or ⌘/ctrl + scroll to zoom · click a box to center on it
      </p>
    </div>
  );
}

function Lineage({ s, f }: P) {
  const [focus, setFocus] = useDiveState<string>("lineage_focus", "");
  const [gran, setGran] = useDiveState<Gran>("lineage_gran", "table");
  const [kind, setKind] = useDiveState<string>("lineage_kind", "");
  const [clients, setClients] = useDiveState<boolean>("lineage_clients", true);
  const [find, setFind] = useState("");
  const E = edgesSql(s, gran, clients);
  const search = find.trim();
  const list = useSQLQuery(`WITH ${E},
      deg AS (SELECT k, sum(queries) AS queries, count(DISTINCT other) AS links, sum(errors) AS errors FROM (
                SELECT src AS k, dst AS other, queries, errors FROM E UNION ALL SELECT dst, src, queries, errors FROM E) GROUP BY k)
    SELECT deg.k, L.label, L.owner, deg.queries, deg.links, deg.errors FROM deg LEFT JOIN L USING (k)
    WHERE ${andWhere("true", kind ? `deg.k LIKE '${esc(kind)}:%'` : "",
      search ? `(deg.k ILIKE ${like(search)} OR L.label ILIKE ${like(search)} OR L.owner ILIKE ${like(search)})` : "")}
    ORDER BY deg.queries DESC NULLS LAST, deg.links DESC LIMIT 60`);
  const listRows = rowsOf(list);
  // Until a node is picked, center on the busiest Flight in the list (else the busiest node).
  const firstFlight = listRows.find((r) => String(r.k).startsWith("flight:")) ?? listRows[0];
  const current = focus || (firstFlight ? String(firstFlight.k) : "");
  const fk = esc(current);
  const hood = useSQLQuery(current ? `WITH ${E},
      u1 AS (SELECT * FROM E WHERE dst = '${fk}' ORDER BY queries DESC NULLS LAST LIMIT 14),
      d1 AS (SELECT * FROM E WHERE src = '${fk}' ORDER BY queries DESC NULLS LAST LIMIT 14),
      u2 AS (SELECT * FROM E WHERE dst IN (SELECT src FROM u1) AND src <> '${fk}' ORDER BY queries DESC NULLS LAST LIMIT 18),
      d2 AS (SELECT * FROM E WHERE src IN (SELECT dst FROM d1) AND dst <> '${fk}' ORDER BY queries DESC NULLS LAST LIMIT 18),
      hops AS (SELECT 'u1' AS hop, * FROM u1 UNION ALL SELECT 'd1', * FROM d1 UNION ALL SELECT 'u2', * FROM u2 UNION ALL SELECT 'd2', * FROM d2),
      ks AS (SELECT DISTINCT unnest([src, dst]) AS k FROM hops UNION SELECT '${fk}')
    SELECT h.hop, h.src, h.dst, h.kind, h.queries, h.errors, NULL AS k, NULL AS label FROM hops h
    UNION ALL SELECT 'label', NULL, NULL, NULL, NULL, NULL, ks.k, L.label FROM ks LEFT JOIN L USING (k)` : "SELECT 1 WHERE false");
  const hrows = rowsOf(hood);
  const labels = new Map<string, string>();
  for (const r of hrows) if (r.hop === "label") labels.set(String(r.k), labelOf(String(r.k), r.label));
  const edges: GEdge[] = hrows.filter((r) => r.hop !== "label").map((r) => ({
    src: String(r.src), dst: String(r.dst), kind: String(r.kind), queries: NN(r.queries), errors: NN(r.errors) }));
  const cols = new Map<string, number>([[current, 2]]);
  const place = (k: string, col: number) => { if (!cols.has(k)) cols.set(k, col); };
  for (const r of hrows) {
    if (r.hop === "u1") place(String(r.src), 1);
    if (r.hop === "d1") place(String(r.dst), 3);
  }
  for (const r of hrows) {
    if (r.hop === "u2") place(String(r.src), 0);
    if (r.hop === "d2") place(String(r.dst), 4);
  }
  const weight = new Map<string, number>();
  for (const e of edges) for (const k of [e.src, e.dst]) weight.set(k, (weight.get(k) ?? 0) + (e.queries ?? 0));
  const nodes: GNode[] = Array.from(cols.entries()).map(([k, col]) => ({ k, col, label: labels.get(k) ?? labelOf(k, null), queries: weight.get(k) ?? 0 }))
    .sort((a, b) => b.queries - a.queries || a.label.localeCompare(b.label));
  const ft = current ? nodeType(current) : "table";
  const fid = current.slice(current.indexOf(":") + 1);

  return (
    <>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        Which tables and files each Flight, Dive and other client (dbt, Airflow, scripts, the UI) reads and writes in the time scope, parsed by
        the collector from the text of every query, plus what Guides declare they document and which databases Dives attach. Click any node
        to center the graph on it. The parsing is a heuristic: a table reached through a view or macro is not seen, and a name written without
        a database cannot be placed in one (query history does not record the connection&apos;s current database), so it stays a separate node.
      </p>
      <div className="flex flex-wrap items-center gap-2 mb-3 text-xs">
        <div className="flex rounded overflow-hidden" style={{ border: BORDER }}>
          {(["table", "database"] as const).map((g) => (
            <button key={g} onClick={() => { setGran(g); setFocus(""); }} className="px-2 py-1"
              style={{ ...toggleStyle(g === gran), border: "none" }}>by {g}</button>
          ))}
        </div>
        <label className="flex items-center gap-1" style={{ color: MUTED }}>
          <input type="checkbox" checked={clients} onChange={(e) => setClients(e.target.checked)} /> include other clients
        </label>
        <span className="ml-2 flex flex-wrap gap-3">
          {NODE_TYPES.map((t) => (
            <span key={t} className="inline-flex items-center gap-1" style={{ color: MUTED }}>
              <span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 2, background: NODE_COLOR[t] }} />{NODE_LABEL[t]}
            </span>
          ))}
          <span style={{ color: MUTED }}>edges: solid red = writes, gray = reads, dashed green = documents, dotted = attaches</span>
        </span>
      </div>
      <div className="grid gap-4" style={{ gridTemplateColumns: "260px 1fr" }}>
        <div>
          <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find a Flight, Dive, Guide, table…"
            className="w-full rounded px-2 py-1 text-xs mb-2" style={{ border: BORDER, background: "var(--md-raised)", color: INK }} />
          <select value={kind} onChange={(e) => setKind(e.target.value)} className="w-full rounded px-2 py-1 text-xs mb-2"
            style={{ border: BORDER, background: "var(--md-raised)", color: INK }}>
            <option value="">All kinds</option>
            {NODE_TYPES.map((t) => <option key={t} value={t}>{NODE_LABEL[t]}s</option>)}
          </select>
          <Status q={list} height={300}>
            <div style={{ maxHeight: 560, overflowY: "auto" }}>
              {listRows.length === 0 && <p className="text-xs" style={{ color: MUTED }}>Nothing in this scope.</p>}
              {listRows.map((r) => {
                const k = String(r.k); const t = nodeType(k);
                return (
                  <button key={k} onClick={() => setFocus(k)} className="w-full text-left text-xs px-2 py-1 rounded flex items-center gap-2"
                    style={{ background: k === current ? SELECTED : "transparent", color: INK, fontWeight: k === current ? 600 : 400 }}>
                    <span style={{ flex: "0 0 8px", height: 8, borderRadius: 2, background: NODE_COLOR[t] }} />
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={labelOf(k, r.label)}>{labelOf(k, r.label)}</span>
                    <span style={{ color: MUTED }}>{r.queries == null ? `${fmtNum(NN(r.links))} links` : fmtNum(NN(r.queries))}</span>
                  </button>
                );
              })}
            </div>
          </Status>
        </div>
        <div style={{ minWidth: 0 }}>
          {current ? (
            <>
              <div className="flex flex-wrap items-baseline gap-2 mb-1">
                <span className="text-xs font-semibold rounded px-1.5 py-0.5 text-white" style={{ background: NODE_COLOR[ft] }}>{NODE_LABEL[ft]}</span>
                <span className="text-base font-semibold">{labels.get(current) ?? labelOf(current, null)}</span>
                {(ft === "flight" || ft === "dive" || ft === "guide") && <CopyButton value={fid} label="copy id" />}
                {ft === "dive" && <a href={DIVE_URL(fid)} target="_blank" rel="noopener noreferrer" className="text-xs" style={{ color: ACCENT }}>open Dive ↗</a>}
              </div>
              <Status q={hood} height={260}>
                {edges.length === 0
                  ? <p className="text-xs" style={{ color: MUTED }}>No lineage for this node in the scope.</p>
                  : <LineageGraph nodes={nodes} edges={edges} focus={current} onPick={setFocus} />}
              </Status>
              <LineageDetails s={s} E={E} focus={current} />
            </>
          ) : <p className="text-xs" style={{ color: MUTED }}>No lineage in this scope yet: the collector writes it from the next run on.</p>}
        </div>
      </div>
      {f.search && <p className="text-xs mt-2" style={{ color: MUTED }}>The search box at the top does not apply here; use the finder on the left.</p>}
    </>
  );
}

function LineageDetails({ s, E, focus }: { s: Scope; E: string; focus: string }) {
  const fk = esc(focus);
  const t = nodeType(focus);
  const id = esc(focus.slice(focus.indexOf(":") + 1));
  const meta: Record<string, string> = {
    flight: `SELECT flight_name AS name, owner_name AS owner, coalesce(schedule_cron, 'none') AS schedule, schedule_status, status,
                    current_version AS version, strftime(updated_at, '%Y-%m-%d') AS updated,
                    (SELECT instance_type FROM ${T}."flight_details" d WHERE d.flight_id = c.flight_id) AS instance_type
             FROM ${T}."flight_catalog" c WHERE flight_id = '${id}'`,
    dive: `SELECT title AS name, owner_name AS owner, status, current_version AS version, strftime(updated_at, '%Y-%m-%d') AS updated,
                  (SELECT string_agg(alias || ' (' || resource_type || ')', ', ') FROM ${T}."dive_resources" r WHERE r.dive_id = c.dive_id) AS attaches
           FROM ${T}."dive_catalog" c WHERE dive_id = '${id}'`,
    guide: `SELECT title AS name, owner_name AS owner, topic, access, current_version AS version, strftime(updated_at, '%Y-%m-%d') AS updated
            FROM ${T}."guide_catalog" WHERE guide_id = '${id}'`,
  };
  const neighbors = `WITH ${E}
    SELECT CASE WHEN src = '${fk}' THEN CASE kind WHEN 'write' THEN 'writes' WHEN 'read' THEN 'read by' WHEN 'documents' THEN 'documented by' ELSE 'attached by' END
                ELSE CASE kind WHEN 'write' THEN 'written by' WHEN 'read' THEN 'reads' WHEN 'documents' THEN 'documents' ELSE 'attaches' END END AS relation,
           CASE WHEN src = '${fk}' THEN dst ELSE src END AS k, L.label, L.owner, queries, errors, strftime(last_seen, '%m-%d %H:%M') AS last_seen
    FROM E LEFT JOIN L ON L.k = CASE WHEN src = '${fk}' THEN dst ELSE src END
    WHERE src = '${fk}' OR dst = '${fk}'
    ORDER BY relation, queries DESC NULLS LAST LIMIT 80`;
  const metaQ = useSQLQuery(meta[t] ?? "SELECT 1 WHERE false");
  const m = rowsOf(metaQ)[0];
  return (
    <div className="mt-4">
      {m && (
        <p className="text-xs mb-3" style={{ color: MUTED }}>
          {Object.entries(m).filter(([k, v]) => k !== "name" && v != null && v !== "").map(([k, v]) => (
            <span key={k} className="mr-4"><span>{k.replace("_", " ")}:</span> <span style={{ color: INK }}>{String(v)}</span></span>
          ))}
        </p>
      )}
      {t === "table" && <p className="text-xs mb-3" style={{ color: MUTED }}>Seen in queries in {s.label}.</p>}
      <Section title="Connections" note="Every edge of the selected node in the scope, up to 80 (the graph shows the busiest).">
        <div style={{ maxHeight: 420, overflowY: "auto" }}>
        <Table sql={neighbors} empty="No connections."
          columns={[{ key: "relation", label: "Relation" }, { key: "k", label: "Node", fmt: (v) => String(v).replace(":", " · ") },
            { key: "label", label: "Name" }, { key: "owner", label: "Owner" },
            { key: "queries", label: "Queries", fmt: num(fmtNum), align: "right" },
            { key: "errors", label: "With errors", fmt: num(fmtNum), align: "right" }, { key: "last_seen", label: "Last seen" }]} />
        </div>
      </Section>
    </div>
  );
}

// What each inventory count covers: the collector reads with its own token, so some views only show its own objects.
const INVENTORY_SCOPE = `CASE
  WHEN entity = 'database' AND dimension = 'org' THEN 'organization (storage_info, admin)'
  WHEN entity = 'database' THEN 'collector''s own databases'
  WHEN entity = 'access_token' THEN 'collector''s own tokens'
  WHEN entity = 'flight' THEN 'organization (admin), else own'
  WHEN entity = 'dive' THEN 'own + shared with the organization'
  WHEN entity = 'guide' THEN 'visible to the collector'
  WHEN entity = 'role' THEN 'organization'
  WHEN entity = 'share' AND dimension = 'owned_access' THEN 'collector''s own shares'
  WHEN entity = 'share' THEN 'visible to the collector (discoverable + granted)'
  ELSE '' END`;

function Inventory({ s }: P) {
  const latest = `captured_at = (SELECT max(captured_at) FROM ${T}."inventory_counts")`;
  const inv = (entity: string, dimension: string) => `entity = '${entity}' AND dimension = '${dimension}'`;
  return (
    <>
      <p className="text-xs mb-3" style={{ color: MUTED }}>
        Counts of what the organization has accumulated, snapshotted every run. The collector reads them with its own token, so each
        count has a scope (last column of the table): databases and Flights are organization-wide for an Admin service account, Dives
        cover the collector&apos;s own plus those shared with the organization, shares are those it can see, and access tokens are only its
        own (MotherDuck exposes no organization-wide token list).
      </p>
      <Kpis
        sql={`SELECT sum(count) FILTER (WHERE ${inv("database", "org")} AND label = 'total') AS databases,
                     sum(count) FILTER (WHERE ${inv("flight", "status")}) AS flights,
                     sum(count) FILTER (WHERE ${inv("dive", "status")}) AS dives,
                     sum(count) FILTER (WHERE ${inv("guide", "access")}) AS guides,
                     sum(count) FILTER (WHERE ${inv("share", "access")}) AS shares,
                     sum(count) FILTER (WHERE ${inv("role", "role_type")}) AS roles
              FROM ${T}."inventory_counts" WHERE ${latest}`}
        items={[
          { key: "databases", label: "Databases (organization)", fmt: fmtNum },
          { key: "flights", label: "Flights", fmt: fmtNum },
          { key: "dives", label: "Dives", fmt: fmtNum },
          { key: "guides", label: "Guides", fmt: fmtNum },
          { key: "shares", label: "Shares visible", fmt: fmtNum },
          { key: "roles", label: "Roles", fmt: fmtNum },
        ]}
      />
      <div className="grid grid-cols-3 gap-6">
        <Section title="Databases in the organization" note="From storage_info; needs an Admin service account.">
          <Stacked sql={keyedSql(s, "inventory_counts", "captured_at", "label", "max(count)", `${inv("database", "org")} AND label <> 'owners'`)} area height={180} />
        </Section>
        <Section title="Shares by access">
          <Stacked sql={keyedSql(s, "inventory_counts", "captured_at", "label", "max(count)", inv("share", "access"))} area height={180} />
        </Section>
        <Section title="Flights by schedule status">
          <Stacked sql={keyedSql(s, "inventory_counts", "captured_at", "label", "max(count)", inv("flight", "schedule_status"))} area height={180} />
        </Section>
      </div>
      <Section title="Created per day, last 30 days" note="From the creation dates in the catalogs (databases: storage_info, org-wide for an Admin; shares: those visible to the collector). Ignores the time scope.">
        <Stacked sql={`SELECT strftime(day, '%m-%d') AS t, kind AS k, created AS v FROM ${T}."objects_created_daily"
                       WHERE day >= current_date - 30 AND created > 0 ORDER BY day, kind`} height={200} />
      </Section>
      <Two>
        <Section title="Dives with no recorded views in this scope" note="Ready or endorsed Dives (own + shared with the organization) whose queries the collector did not see in the scope; most recently updated first.">
          <Table sql={`SELECT title, owner_name, status, strftime(updated_at, '%Y-%m-%d') AS updated, dive_id
                       FROM ${T}."dive_catalog" WHERE status IN ('ready', 'endorsed')
                         AND dive_id NOT IN (SELECT dive_id FROM ${T}."dive_minutes" WHERE ${within(s, "minute")})
                         AND dive_id NOT IN (SELECT object_id FROM ${T}."lineage_edges" WHERE object_type = 'dive' AND ${within(s, "window_end")})
                       ORDER BY updated_at DESC LIMIT 12`}
            empty="Every ready Dive was viewed in this scope."
            columns={[{ key: "title", label: "Dive", link: (r) => DIVE_URL(String(r.dive_id)) }, { key: "owner_name", label: "Owner" },
              { key: "status", label: "Status" }, { key: "updated", label: "Updated" }]} />
        </Section>
        <Section title="Guides not updated in 90 days" note="Oldest first; a Guide that documents tables drifts as they change.">
          <Table sql={`SELECT g.title, g.topic, g.owner_name, g.access, strftime(g.updated_at, '%Y-%m-%d') AS updated,
                              (SELECT count(*) FROM ${T}."guide_references" r WHERE r.guide_id = g.guide_id AND r.ref_type <> 'none') AS refs
                       FROM ${T}."guide_catalog" g WHERE g.updated_at < now() - INTERVAL 90 DAY ORDER BY g.updated_at LIMIT 12`}
            empty="Every Guide was updated in the last 90 days."
            columns={[{ key: "title", label: "Guide" }, { key: "topic", label: "Topic" }, { key: "owner_name", label: "Owner" },
              { key: "access", label: "Access" }, { key: "updated", label: "Updated" }, { key: "refs", label: "References", fmt: num(fmtNum), align: "right" }]} />
        </Section>
      </Two>
      <Section title="Latest inventory counts">
        <Table sql={`SELECT entity, dimension, label, count, ${INVENTORY_SCOPE} AS scope FROM ${T}."inventory_counts" WHERE ${latest}
                     ORDER BY entity, dimension, count DESC`}
          columns={[{ key: "entity", label: "Entity" }, { key: "dimension", label: "Dimension" }, { key: "label", label: "Value" },
            { key: "count", label: "Count", fmt: num(fmtNum), align: "right" }, { key: "scope", label: "Scope" }]} />
      </Section>
    </>
  );
}

// ---- Alerts ---------------------------------------------------------------------------------

type AlertExample = { query_id: string; duckling_id: string; user_name: string; detail: string; query_text: string };
const parseExamples = (v: unknown): AlertExample[] => {
  if (v == null) return [];
  try { const x = JSON.parse(String(v)); return Array.isArray(x) ? (x as AlertExample[]) : []; } catch { return []; }
};
const fmtAlertValue = (v: unknown, unit: unknown): string => {
  const n = NN(v);
  if (n == null || !isFinite(n)) return "–";
  const t = Math.abs(n) >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(1).replace(/\.0$/, "");
  return `${t} ${unit ?? ""}`.trim();
};
const fmtDuration = (minutes: number | null): string => {
  if (minutes == null || !isFinite(minutes)) return "–";
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
  return `${Math.floor(m / 1440)} d ${Math.floor((m % 1440) / 60)} h`;
};
const thresholdText = (r: Row): string => {
  const op = String(r.op ?? ">");
  const parts: string[] = [];
  if (r.warning != null) parts.push(`warning ${op} ${fmtAlertValue(r.warning, r.unit)}`);
  if (r.critical != null) parts.push(`critical ${op} ${fmtAlertValue(r.critical, r.unit)}`);
  return parts.join(" · ") || "–";
};
// The Dive view a rule links to, from alert_rules.dive (the same bag its Slack message uses), else the built-in map.
function ruleDrill(check: string, group: string, dive: unknown): Drill {
  if (dive == null) return alertDrill(check, group);
  try {
    const bag = JSON.parse(String(dive)) as { tab?: TabKey; filters?: Record<string, string>; logsort?: LogSort };
    const g = group && group !== "all" ? group : "";
    const filters = bag.filters ? Object.fromEntries(Object.entries(bag.filters)
      .map(([k, v]) => [k, String(v).replace("{group}", g)]).filter(([, v]) => v !== "")) as Partial<Filters> : undefined;
    const tab = bag.tab ?? "log";
    return { tab, filters, sort: bag.logsort, hint: tab === "log" ? undefined : `Open the ${TABS.find((t) => t[0] === tab)?.[1] ?? tab} tab` };
  } catch { return alertDrill(check, group); }
}
// Runbooks mark SQL with backticks; show those parts as code.
function Runbook({ text: t }: { text: string }) {
  return (
    <>
      {t.split("`").map((part, i) => (i % 2 === 1
        ? <code key={i} style={{ fontFamily: CODE_FONT, fontSize: 11, background: "var(--md-code-bg)", padding: "1px 4px", borderRadius: 4 }}>{part}</code>
        : <span key={i}>{part}</span>))}
    </>
  );
}

function Examples({ rows, at }: { rows: AlertExample[]; at?: string }) {
  const nav = useNav();
  if (rows.length === 0) return null;
  // A window around the evaluation, so the Query log finds the query even when it is outside the current scope.
  const win = (() => {
    if (!at || !DT_RE.test(at)) return undefined;
    const t = Date.parse(`${at}:00Z`);
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);
    return { from: iso(t - 2 * 3.6e6), to: iso(t + 3.6e6) };
  })();
  return (
    <table className="w-full text-xs mt-2" style={{ color: INK }}>
      <thead><tr style={{ color: MUTED }}>
        <th className="text-left py-1 pr-3">Example query</th><th className="text-left py-1 pr-3">User</th>
        <th className="text-left py-1 pr-3">Duckling</th><th className="text-left py-1 pr-3">Why it counts</th><th className="text-left py-1">Query</th>
      </tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} style={{ borderTop: "1px solid var(--md-line)" }}>
            <td className="py-1.5 pr-3 align-top" style={{ whiteSpace: "nowrap" }}>
              {r.query_id ? (
                <button type="button" className="md-link" style={{ color: ACCENT, fontFamily: CODE_FONT, fontSize: 11 }}
                  title="Open this query in the Query log" onClick={() => nav.go({ filters: { query: r.query_id }, replaceFilters: true, window: win })}>
                  {r.query_id.slice(0, 8)} →
                </button>
              ) : "–"}
            </td>
            <td className="py-1.5 pr-3 align-top">{r.user_name}</td>
            <td className="py-1.5 pr-3 align-top" style={{ fontFamily: CODE_FONT, fontSize: 11 }}>{r.duckling_id}</td>
            <td className="py-1.5 pr-3 align-top">{r.detail}</td>
            <td className="py-1.5 align-top"><CodeCell value={r.query_text} total={null} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type Sel = { check: string; group: string } | null;

function FiringNow({ setSel }: { setSel: (v: Sel) => void }) {
  const nav = useNav();
  const q = useSQLQuery(`
    SELECT s.check_name, s.group_key, s.status, s.value, strftime(s.since, '%m-%d %H:%M') AS since,
           date_diff('minute', s.since, now()) AS minutes, strftime(s.last_notified_at, '%m-%d %H:%M') AS notified,
           strftime(s.updated_at, '%m-%d %H:%M') AS evaluated,
           coalesce(r.title, s.check_name) AS title, r.measures, r.op, r.warning, r.critical, r.unit, r.runbook, r.dive,
           (SELECT e.details FROM ${T}."alert_events" e WHERE e.check_name = s.check_name AND e.group_key = s.group_key
              AND e.details IS NOT NULL ORDER BY e.evaluated_at DESC LIMIT 1) AS details,
           (SELECT strftime(max(e.evaluated_at), '%Y-%m-%dT%H:%M') FROM ${T}."alert_events" e WHERE e.check_name = s.check_name
              AND e.group_key = s.group_key AND e.details IS NOT NULL) AS details_at,
           (SELECT e.message FROM ${T}."alert_events" e WHERE e.check_name = s.check_name AND e.group_key = s.group_key
              AND e.new_status <> 'ok' AND e.message LIKE '%' || chr(10) || '- %' ORDER BY e.evaluated_at DESC LIMIT 1) AS message
    FROM ${T}."alert_state" s LEFT JOIN ${T}."alert_rules" r USING (check_name)
    WHERE s.status <> 'ok' ORDER BY CASE s.status WHEN 'critical' THEN 0 ELSE 1 END, s.since`);
  const rows = rowsOf(q);
  return (
    <Section title="Firing now" note="Each alert with its value against the thresholds, since when it fires, what the rule measures, what to do, and the example queries from its last notification.">
      <Status q={q} height={80}>
        {rows.length === 0 ? <p className="text-xs" style={{ color: STATUS_TEXT.ok }}>Nothing is firing. All rules are ok.</p> : (
          <div className="flex flex-col gap-3">
            {rows.map((r, i) => {
              const status = String(r.status);
              const g = String(r.group_key);
              const threshold = status === "critical" ? r.critical : r.warning;
              const d = ruleDrill(String(r.check_name), g, r.dive);
              return (
                <div key={i} className="rounded-lg p-3" style={{ border: BORDER, borderLeft: `4px solid ${STATUS_COLOR[status] ?? MUTED}`, background: "var(--md-raised)" }}>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill status={status} />
                    <span className="text-sm font-semibold">{String(r.title)}</span>
                    {g !== "all" && <span className="text-xs rounded px-1.5 py-0.5" style={{ background: SELECTED }}>{g}</span>}
                    <span className="text-xs" style={{ color: MUTED, fontFamily: CODE_FONT }}>{String(r.check_name)}</span>
                    <span className="ml-auto flex gap-2">
                      <button type="button" className="md-graph-btn rounded-md text-xs px-2 py-1" onClick={() => setSel({ check: String(r.check_name), group: g })}
                        title="Show this alert's history below">history</button>
                      <button type="button" className="md-graph-btn rounded-md text-xs px-2 py-1" onClick={() => nav.go(d)} title={drillHint(d)}
                        style={{ color: ACCENT }}>open view →</button>
                    </span>
                  </div>
                  <p className="text-sm mt-2">
                    <span className="font-semibold">{fmtAlertValue(r.value, r.unit)}</span>
                    <span style={{ color: MUTED }}> against a {status} threshold of {fmtAlertValue(threshold, r.unit)} ({thresholdText(r)})</span>
                  </p>
                  <p className="text-xs mt-1" style={{ color: "var(--md-secondary)" }}>
                    Firing since {String(r.since)} UTC, for {fmtDuration(NN(r.minutes))}
                    {r.notified ? ` · last Slack message ${String(r.notified)}` : " · not posted to Slack"} · evaluated {String(r.evaluated)}
                  </p>
                  {r.measures != null && r.measures !== "" && (
                    <p className="text-xs mt-2"><span style={{ color: MUTED }}>What it measures: </span>{String(r.measures)}</p>
                  )}
                  {r.runbook != null && r.runbook !== "" && (
                    <p className="text-xs mt-1"><span style={{ color: MUTED }}>What to do: </span><Runbook text={String(r.runbook)} /></p>
                  )}
                  {parseExamples(r.details).length > 0
                    ? <Examples rows={parseExamples(r.details)} at={r.details_at == null ? undefined : String(r.details_at)} />
                    : r.message != null && (
                      // Events logged before example queries were stored as data: the lines of the logged message.
                      <pre className="mt-2" style={{ margin: 0, padding: 8, background: "var(--md-code-bg)", borderRadius: 6, fontFamily: CODE_FONT,
                        fontSize: 11, whiteSpace: "pre-wrap", color: INK }}>{String(r.message).split("\n").slice(1).join("\n")}</pre>
                    )}
                </div>
              );
            })}
          </div>
        )}
      </Status>
    </Section>
  );
}

// One bar per episode: from the event that set a non-ok status to the next event of the same rule and group.
function AlertTimeline({ s, sel, setSel }: { s: Scope; sel: Sel; setSel: (v: Sel) => void }) {
  const c = useChartTheme();
  const q = useSQLQuery(`
    WITH ev AS (
      SELECT check_name, group_key, evaluated_at AS t0, new_status, value, unit,
             lead(evaluated_at) OVER (PARTITION BY check_name, group_key ORDER BY evaluated_at) AS t1
      FROM ${T}."alert_events" WHERE kind <> 'renotify'
    )
    SELECT check_name, group_key, new_status, value, unit,
           epoch_ms(greatest(t0, ${s.from})) AS a, epoch_ms(least(coalesce(t1, now()), ${s.to})) AS b,
           strftime(t0, '%m-%d %H:%M') AS start_s, strftime(t1, '%m-%d %H:%M') AS end_s,
           date_diff('minute', t0, coalesce(t1, now())) AS minutes,
           epoch_ms(${s.from}) AS lo, epoch_ms(${s.to}) AS hi
    FROM ev WHERE new_status <> 'ok' AND coalesce(t1, now()) > ${s.from} AND t0 < ${s.to}
    ORDER BY check_name, group_key, t0`);
  const rows = rowsOf(q);
  const keys = [...new Set(rows.map((r) => `${r.check_name}|${r.group_key}`))];
  const lo = rows.length ? N(rows[0].lo) : 0, hi = rows.length ? N(rows[0].hi) : 1;
  const W = 1180, LW = 230, RH = 22, TOP = 20;
  const H = TOP + keys.length * RH + 6;
  const x = (ms: number) => LW + ((ms - lo) / Math.max(1, hi - lo)) * (W - LW - 10);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => lo + t * (hi - lo));
  const fmtTick = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace("T", " ");
  return (
    <Section title="When alerts fired" note="Every episode in the time scope, one row per rule and group: amber is warning, red is critical. Click a row to filter the events below.">
      <Status q={q} height={80}>
        {rows.length === 0 ? <p className="text-xs" style={{ color: MUTED }}>No alert fired in this scope.</p> : (
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: "block", fontFamily: "inherit" }} role="img" aria-label="Alert timeline">
            {ticks.map((t, i) => (
              <g key={i}>
                <line x1={x(t)} x2={x(t)} y1={TOP - 4} y2={H} stroke={c.grid} />
                <text x={x(t)} y={11} fontSize={10} fill={c.tick} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"}>{fmtTick(t)}</text>
              </g>
            ))}
            {keys.map((k, i) => {
              const [check, group] = k.split("|");
              const active = sel != null && sel.check === check && sel.group === group;
              return (
                <g key={k} style={{ cursor: "pointer" }} onClick={() => setSel(active ? null : { check, group })}>
                  <rect x={0} y={TOP + i * RH} width={W} height={RH} fill={active ? c.grid : "transparent"} />
                  <text x={4} y={TOP + i * RH + 15} fontSize={11} fill={c.text} fontWeight={active ? 600 : 400}>
                    {check}{group !== "all" ? ` [${group}]` : ""}
                  </text>
                  {rows.filter((r) => `${r.check_name}|${r.group_key}` === k).map((r, j) => (
                    <rect key={j} x={x(N(r.a))} y={TOP + i * RH + 4} width={Math.max(3, x(N(r.b)) - x(N(r.a)))} height={RH - 8} rx={3}
                      fill={STATUS_COLOR[String(r.new_status)] ?? c.axis} fillOpacity={0.85}>
                      <title>{`${String(r.new_status)} from ${String(r.start_s)} to ${r.end_s == null ? "now (still firing)" : String(r.end_s)} · ${fmtDuration(NN(r.minutes))} · ${fmtAlertValue(r.value, r.unit)} when it started`}</title>
                    </rect>
                  ))}
                </g>
              );
            })}
          </svg>
        )}
      </Status>
    </Section>
  );
}

function AlertRules({ s }: { s: Scope }) {
  const q = useSQLQuery(`
    SELECT r.position, r.check_name, r.title, r.measures, r.op, r.warning, r.critical, r.unit, r.renotify_minutes, r.runbook,
           st.worst, st.firing_groups, st.groups, st.now_value, st.now_group,
           ev.fired, ev.last_fired
    FROM ${T}."alert_rules" r
    LEFT JOIN (SELECT check_name, max(CASE status WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END) AS worst,
                      string_agg(group_key, ', ' ORDER BY group_key) FILTER (WHERE status <> 'ok') AS firing_groups,
                      count(*) AS groups, max(value) AS now_value, arg_max(group_key, value) AS now_group
               FROM ${T}."alert_state" GROUP BY 1) st USING (check_name)
    LEFT JOIN (SELECT check_name, count(*) FILTER (WHERE old_status = 'ok' AND new_status <> 'ok' AND ${within(s, "evaluated_at")}) AS fired,
                      strftime(max(evaluated_at) FILTER (WHERE old_status = 'ok' AND new_status <> 'ok'), '%m-%d %H:%M') AS last_fired
               FROM ${T}."alert_events" GROUP BY 1) ev USING (check_name)
    ORDER BY r.position`);
  const rows = rowsOf(q);
  const th = "text-left py-1 pr-3 font-medium";
  return (
    <Section title="Rules" note="Every rule the alerts Flight evaluates every 5 minutes (defined in CHECKS in alerts.py): what it measures, when it fires, and how often it fired.">
      <Status q={q} height={120}>
        {rows.length === 0 ? (
          <p className="text-xs" style={{ color: MUTED }}>No rule definitions yet: the alerts Flight writes them to alert_rules on its next run (version with alert_rules).</p>
        ) : (
          <table className="w-full text-xs" style={{ color: INK }}>
            <thead><tr style={{ color: MUTED }}>
              <th className={th}>Rule</th><th className={th}>Now</th><th className={th}>What it measures</th>
              <th className={th}>Fires when</th><th className={th}>Slack</th><th className={`${th} text-right`}>Fired in scope</th><th className={th}>Last fired</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => {
                const worst = NN(r.worst);
                const status = worst === 2 ? "critical" : worst === 1 ? "warning" : "ok";
                const renotify = N(r.renotify_minutes);
                return (
                  <tr key={String(r.check_name)} style={{ borderTop: "1px solid var(--md-line)" }}>
                    <td className="py-1.5 pr-3 align-top" style={{ maxWidth: 260 }}>
                      <div className="font-semibold">{String(r.title)}</div>
                      <div style={{ color: MUTED, fontFamily: CODE_FONT, fontSize: 11 }}>{String(r.check_name)}</div>
                    </td>
                    <td className="py-1.5 pr-3 align-top" style={{ whiteSpace: "nowrap" }}>
                      {worst == null ? <span style={{ color: MUTED }}>not evaluated</span> : <StatusPill status={status} />}
                      {r.firing_groups != null && <div style={{ color: MUTED }}>{String(r.firing_groups)}</div>}
                      {r.now_value != null && (
                        <div style={{ color: MUTED }}>{fmtAlertValue(r.now_value, r.unit)}{N(r.groups) > 1 ? ` (max, ${String(r.now_group)})` : ""}</div>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 align-top" style={{ maxWidth: 360 }}>
                      {String(r.measures ?? "")}
                      {r.runbook != null && r.runbook !== "" && <div className="mt-1" style={{ color: MUTED }}>What to do: <Runbook text={String(r.runbook)} /></div>}
                    </td>
                    <td className="py-1.5 pr-3 align-top" style={{ whiteSpace: "nowrap" }}>{thresholdText(r)}</td>
                    <td className="py-1.5 pr-3 align-top" style={{ whiteSpace: "nowrap", color: MUTED }}>
                      {renotify > 0 ? `again every ${fmtDuration(renotify)}` : "once per episode"}
                    </td>
                    <td className="py-1.5 pr-3 align-top text-right">{fmtNum(NN(r.fired))}</td>
                    <td className="py-1.5 pr-3 align-top" style={{ whiteSpace: "nowrap" }}>{r.last_fired == null ? "never" : String(r.last_fired)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Status>
    </Section>
  );
}

const EVENT_TEXT: Record<string, string> = { escalated: "escalated", downgraded: "downgraded", renotify: "still firing, re-posted", resolved: "resolved" };

function AlertEvents({ s, sel, setSel }: { s: Scope; sel: Sel; setSel: (v: Sel) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { setOpen(null); }, [sel?.check, sel?.group]);
  const selWhere = sel ? `e.check_name = '${esc(sel.check)}' AND e.group_key = '${esc(sel.group)}'` : "";
  const q = useSQLQuery(`
    SELECT strftime(e.evaluated_at, '%m-%d %H:%M') AS at, strftime(e.evaluated_at, '%Y-%m-%dT%H:%M') AS at_iso,
           e.check_name, coalesce(r.title, e.title) AS title, e.group_key, e.old_status, e.new_status, e.kind,
           e.value, e.unit, e.warning, e.critical, r.op, e.notified, e.message, e.details, e.episode_minutes
    FROM ${T}."alert_events" e LEFT JOIN ${T}."alert_rules" r USING (check_name)
    WHERE ${andWhere(within(s, "e.evaluated_at"), selWhere)} ORDER BY e.evaluated_at DESC LIMIT 100`);
  const rows = rowsOf(q);
  const th = "text-left py-1 pr-3 font-medium";
  return (
    <Section title="Alert events" note="Every change of status and every re-posted alert in the time scope, newest first. Click a row for the example queries and the message the Flight logged.">
      {sel && (
        <p className="text-xs mb-2">
          Showing <span className="font-semibold">{sel.check}{sel.group !== "all" ? ` [${sel.group}]` : ""}</span> only ·{" "}
          <button type="button" className="md-link" style={{ color: ACCENT }} onClick={() => setSel(null)}>show all</button>
        </p>
      )}
      <Status q={q} height={120}>
        {rows.length === 0 ? <p className="text-xs" style={{ color: MUTED }}>No alert events in this scope.</p> : (
          <table className="w-full text-xs" style={{ color: INK }}>
            <thead><tr style={{ color: MUTED }}>
              <th className={th}>At (UTC)</th><th className={th}>Rule</th><th className={th}>Group</th><th className={th}>Change</th>
              <th className={th}>What happened</th><th className={`${th} text-right`}>Value</th><th className={th}>Threshold</th><th className={th}>Slack</th>
            </tr></thead>
            <tbody>
              {rows.flatMap((r, i) => {
                const kind = String(r.kind);
                const started = kind === "escalated" && r.old_status === "ok";
                const what = started ? "started firing" : kind === "resolved" && r.episode_minutes != null
                  ? `resolved after ${fmtDuration(NN(r.episode_minutes))}` : (EVENT_TEXT[kind] ?? kind);
                const th2 = r.new_status === "critical" ? r.critical : r.new_status === "warning" ? r.warning : null;
                const examples = parseExamples(r.details);
                const lines = String(r.message ?? "").split("\n").slice(1).filter(Boolean);
                const expandable = examples.length > 0 || lines.length > 0;
                const out = [
                  <tr key={i} onClick={() => expandable && setOpen(open === i ? null : i)}
                    className={expandable ? "md-row-link" : undefined}
                    style={{ borderTop: "1px solid var(--md-line)", cursor: expandable ? "pointer" : "default" }}>
                    <td className="py-1.5 pr-3" style={{ whiteSpace: "nowrap" }}>{expandable ? (open === i ? "▾ " : "▸ ") : "  "}{String(r.at)}</td>
                    <td className="py-1.5 pr-3">{String(r.title)}<span style={{ color: MUTED, fontFamily: CODE_FONT, fontSize: 11 }}> {String(r.check_name)}</span></td>
                    <td className="py-1.5 pr-3">{String(r.group_key) === "all" ? <span style={{ color: MUTED }}>all</span> : String(r.group_key)}</td>
                    <td className="py-1.5 pr-3" style={{ whiteSpace: "nowrap" }}>
                      <StatusPill status={String(r.old_status)} /> <span style={{ color: MUTED }}>→</span> <StatusPill status={String(r.new_status)} />
                    </td>
                    <td className="py-1.5 pr-3">{what}</td>
                    <td className="py-1.5 pr-3 text-right" style={{ whiteSpace: "nowrap" }}>{r.value == null ? <span style={{ color: MUTED }}>no data</span> : fmtAlertValue(r.value, r.unit)}</td>
                    <td className="py-1.5 pr-3" style={{ whiteSpace: "nowrap", color: MUTED }}>
                      {th2 != null ? `${String(r.op ?? ">")} ${fmtAlertValue(th2, r.unit)}` : r.new_status === "ok" ? "back under" : "–"}
                    </td>
                    <td className="py-1.5 pr-3" style={{ color: r.notified ? INK : MUTED }}>{r.notified ? "posted" : "not posted"}</td>
                  </tr>,
                ];
                if (open === i) {
                  out.push(
                    <tr key={`${i}-x`}><td colSpan={8} className="pb-3 pl-4">
                      {examples.length > 0 ? <Examples rows={examples} at={String(r.at_iso)} /> : (
                        <pre style={{ margin: "4px 0 0", padding: 8, background: "var(--md-code-bg)", borderRadius: 6, fontFamily: CODE_FONT, fontSize: 11,
                          whiteSpace: "pre-wrap", color: INK }}>{lines.join("\n")}</pre>
                      )}
                    </td></tr>,
                  );
                }
                return out;
              })}
            </tbody>
          </table>
        )}
      </Status>
    </Section>
  );
}

function Alerts({ s }: P) {
  const [sel, setSel] = useState<Sel>(null);
  return (
    <>
      <Kpis
        sql={`WITH st AS (SELECT count(*) FILTER (WHERE status <> 'ok') AS firing, count(*) FILTER (WHERE status = 'critical') AS critical
                          FROM ${T}."alert_state"),
                   ev AS (SELECT count(*) FILTER (WHERE old_status = 'ok' AND new_status <> 'ok') AS started,
                                 count(*) FILTER (WHERE kind = 'resolved') AS resolved, count(*) FILTER (WHERE notified) AS posted
                          FROM ${T}."alert_events" WHERE ${within(s, "evaluated_at")}),
                   r AS (SELECT count(*) AS rules FROM ${T}."alert_rules")
              SELECT * FROM st, ev, r`}
        items={[
          { key: "firing", label: "Firing now", fmt: fmtNum }, { key: "critical", label: "Critical now", fmt: fmtNum },
          { key: "started", label: "Alerts started in scope", fmt: fmtNum }, { key: "resolved", label: "Resolved in scope", fmt: fmtNum },
          { key: "posted", label: "Slack messages in scope", fmt: fmtNum }, { key: "rules", label: "Rules", fmt: fmtNum },
        ]}
      />
      <FiringNow setSel={setSel} />
      <AlertTimeline s={s} sel={sel} setSel={setSel} />
      <AlertEvents s={s} sel={sel} setSel={setSel} />
      <AlertRules s={s} />
    </>
  );
}

function Health({ s }: P) {
  return (
    <>
      <Kpis
        sql={`SELECT date_diff('minute', run_at, now()) AS age_min, duration_sec, rows_written, collectors_failed
              FROM ${T}."exporter_runs" ORDER BY run_at DESC LIMIT 1`}
        items={[
          { key: "age_min", label: "Minutes since last collection", fmt: (v) => (v == null ? "–" : `${v.toFixed(0)}`) },
          { key: "duration_sec", label: "Last run duration", fmt: fmtSec },
          { key: "rows_written", label: "Rows written last run", fmt: fmtNum },
          { key: "collectors_failed", label: "Collectors failed last run", fmt: fmtNum },
        ]}
      />
      <Two>
        <Section title="Collector run duration and rows written">
          <Lines sql={seriesSql(s, "exporter_runs", "run_at", "max(duration_sec) AS duration, sum(rows_written) AS rows")}
            lines={[{ key: "duration", label: "duration", fmt: fmtSec }, { key: "rows", label: "rows written", axis: "right" }]} />
        </Section>
        <Section title="Collector status">
          <Table sql={`SELECT collector, count(*) AS runs, count(*) FILTER (WHERE ok) AS ok_runs, avg(duration_sec) AS avg_sec,
                              strftime(max(run_at), '%m-%d %H:%M') AS last_run, max(error) FILTER (WHERE NOT ok) AS last_error
                       FROM ${T}."collector_runs" WHERE ${within(s, "run_at")} GROUP BY 1 ORDER BY 1`}
            columns={[{ key: "collector", label: "Collector" }, { key: "runs", label: "Runs", fmt: num(fmtNum), align: "right" },
              { key: "ok_runs", label: "OK", fmt: num(fmtNum), align: "right" }, { key: "avg_sec", label: "Avg", fmt: num(fmtSec), align: "right" },
              { key: "last_run", label: "Last run" }, { key: "last_error", label: "Last error", mono: true }]} />
        </Section>
      </Two>
      <Section title="Failed collector runs">
        <Table sql={`SELECT strftime(run_at, '%m-%d %H:%M') AS at, collector, duration_sec, error FROM ${T}."collector_runs"
                     WHERE NOT ok AND ${within(s, "run_at")} ORDER BY run_at DESC LIMIT 10`}
          empty="No collector failures in this scope."
          columns={[{ key: "at", label: "At" }, { key: "collector", label: "Collector" },
            { key: "duration_sec", label: "Duration", fmt: num(fmtSec), align: "right" }, { key: "error", label: "Error", mono: true, wide: true }]} />
      </Section>
    </>
  );
}

// ---- Filter bar --------------------------------------------------------------------------------

// A text input that commits on Enter or blur, so typing does not fire a query per keystroke.
function TextFilter({ value, onCommit, placeholder, list, width = 170 }: { value: string; onCommit: (v: string) => void; placeholder: string; list?: string; width?: number }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <input value={draft} list={list} placeholder={placeholder} className="text-xs rounded px-2 py-1"
      style={{ border: BORDER, background: "var(--md-raised)", color: INK, width }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onCommit(draft.trim())}
      onKeyDown={(e) => { if (e.key === "Enter") onCommit(draft.trim()); }} />
  );
}

function Select({ value, onChange, options, placeholder, width = 130 }: { value: string; onChange: (v: string) => void; options: string[]; placeholder: string; width?: number }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} className="text-xs rounded px-2 py-1"
      style={{ border: BORDER, background: "var(--md-raised)", width, color: value ? INK : MUTED }}>
      <option value="">{placeholder}</option>
      {!options.includes(value) && value && <option value={value}>{value}</option>}
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

function FilterBar({ s, f, setF, custom, setCustom, range, setRange }: {
  s: Scope; f: Filters; setF: (f: Filters) => void; custom: Custom; setCustom: (c: Custom) => void; range: RangeKey; setRange: (r: RangeKey) => void;
}) {
  // One query fills every dropdown with the values seen in the current scope.
  const opts = useSQLQuery(`
    WITH d AS (SELECT user_name, client, instance_type, query_type, error_type, duckdb_version, queries
               FROM ${T}."query_detail_minutes" WHERE ${within(s, "minute")})
    SELECT 'user' AS dim, user_name AS v, sum(queries) AS n FROM d GROUP BY 2
    UNION ALL SELECT 'client', client, sum(queries) FROM d GROUP BY 2
    UNION ALL SELECT 'instance', instance_type, sum(queries) FROM d GROUP BY 2
    UNION ALL SELECT 'qtype', query_type, sum(queries) FROM d GROUP BY 2
    UNION ALL SELECT 'error', error_type, sum(queries) FROM d WHERE error_type IS NOT NULL GROUP BY 2
    UNION ALL SELECT 'version', duckdb_version, sum(queries) FROM d GROUP BY 2
    ORDER BY 1, 3 DESC`);
  const by = (dim: string) => rowsOf(opts).filter((r) => r.dim === dim).map((r) => String(r.v));
  const set = (k: keyof Filters) => (v: string) => setF({ ...f, [k]: v });
  const active = Object.entries(f).filter(([, v]) => v);
  const [draft, setDraft] = useState<Custom>(custom);
  useEffect(() => { setDraft(custom); }, [custom]);
  const applyCustom = () => setCustom({ from: draft.from, to: draft.to });

  return (
    <div className="mb-4 rounded-lg p-3" style={{ background: PANEL, border: "1px solid var(--md-line)" }}>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <span className="text-xs font-semibold" style={{ color: MUTED }}>Time</span>
        {(Object.keys(PRESETS) as RangeKey[]).map((k) => (
          <button key={k} onClick={() => { setRange(k); setCustom({ from: "", to: "" }); }} className="text-xs rounded px-2 py-1"
            style={toggleStyle(!s.custom && k === range)}>
            {k}
          </button>
        ))}
        <span className="text-xs" style={{ color: MUTED }}>or UTC window</span>
        <input type="datetime-local" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })}
          className="text-xs rounded px-2 py-1" style={{ border: BORDER, background: "var(--md-raised)", color: INK }} />
        <span className="text-xs" style={{ color: MUTED }}>to</span>
        <input type="datetime-local" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })}
          className="text-xs rounded px-2 py-1" style={{ border: BORDER, background: "var(--md-raised)", color: INK }} />
        <button onClick={applyCustom} className="text-xs rounded px-2 py-1"
          style={toggleStyle(s.custom)}>apply</button>
        {custom.from && custom.to && !s.custom && <span className="text-xs" style={{ color: STATUS_TEXT.critical }}>invalid window (needs from &lt; to)</span>}
        <span className="text-xs ml-auto" style={{ color: MUTED }}>scope: {s.label}, {s.bucket} buckets</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold" style={{ color: MUTED }}>Filters</span>
        <TextFilter value={f.user} onCommit={set("user")} placeholder="user or service account" list="md-obs-users" />
        <datalist id="md-obs-users">{by("user").map((u) => <option key={u} value={u} />)}</datalist>
        <Select value={f.client} onChange={set("client")} options={by("client")} placeholder="client" width={110} />
        <Select value={f.instance} onChange={set("instance")} options={by("instance")} placeholder="instance type" />
        <Select value={f.qtype} onChange={set("qtype")} options={by("qtype")} placeholder="query type" width={110} />
        <Select value={f.status} onChange={set("status")} options={["ok", "error"]} placeholder="status" width={90} />
        <Select value={f.error} onChange={set("error")} options={by("error")} placeholder="error type" />
        <Select value={f.version} onChange={set("version")} options={by("version")} placeholder="DuckDB version" width={140} />
        <TextFilter value={f.search} onCommit={set("search")} placeholder="search: query text, database, Dive, Flight" width={240} />
        <TextFilter value={f.query} onCommit={set("query")} placeholder="query id (Query log, Slowest queries)" width={230} />
        {active.length > 0 && (
          <button onClick={() => setF(NO_FILTERS)} className="text-xs rounded px-2 py-1" style={{ border: BORDER, background: "var(--md-raised)", color: INK }}>
            clear {active.length}
          </button>
        )}
      </div>
    </div>
  );
}

// ---- Page ------------------------------------------------------------------------------------------

// Hover and focus states (inline styles cannot express them), in the app's manner: a warm hover fill, an accent focus ring.
const PAGE_CSS = `
.md-obs button { transition: background-color 120ms, border-color 120ms, color 120ms; }
.md-obs button:focus-visible, .md-obs input:focus-visible, .md-obs select:focus-visible { outline: 2px solid var(--md-accent-border); outline-offset: 1px; }
.md-obs .md-tab:hover { color: var(--md-ink) !important; }
.md-obs .md-kpi { border: 1px solid transparent; }
.md-obs .md-kpi-link { cursor: pointer; }
.md-obs .md-kpi-link:hover { background: var(--md-hover); border-color: var(--md-line); }
.md-obs .md-graph-btn { background: var(--md-raised); border: 1px solid var(--md-border); color: var(--md-ink); }
.md-obs .md-graph-btn:hover { background: var(--md-hover); }
.md-obs table thead th { font-weight: 500; }
.md-obs a:hover { text-decoration: underline; }
.md-obs .md-link:hover { text-decoration: underline; }
.md-obs .md-row-link:hover { background: var(--md-hover); }
`;

const TABS = [
  ["overview", "Overview", Overview],
  ["queries", "Queries", Queries],
  ["errors", "Errors", Errors],
  ["users", "Users", Users],
  ["compute", "Compute usage", ComputeUsage],
  ["agents", "Agent usage", AgentUsage],
  ["log", "Query log", QueryLog],
  ["dives", "Dives & Guides", Dives],
  ["storage", "Storage", Storage],
  ["flights", "Flights", Flights],
  ["lineage", "Lineage", Lineage],
  ["inventory", "Inventory", Inventory],
  ["alerts", "Alerts", Alerts],
  ["health", "Collector health", Health],
] as const;
type TabKey = (typeof TABS)[number][0];

// The viewer's theme choice is a personal preference, so it lives in localStorage (when the
// sandbox allows it) rather than in the Dive state, which travels with shared links.
function readThemeMode(): ThemeMode {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "auto") return v;
  } catch { /* storage unavailable in this sandbox */ }
  return "auto";
}

function useTheme(): [ThemeMode, (m: ThemeMode) => void, "light" | "dark"] {
  const [mode, setModeState] = useState<ThemeMode>(readThemeMode);
  const query = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const [systemDark, setSystemDark] = useState<boolean>(() => !!query?.matches);
  useEffect(() => {
    if (!query) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  const setMode = (m: ThemeMode) => {
    setModeState(m);
    try { window.localStorage.setItem(THEME_KEY, m); } catch { /* not persisted */ }
  };
  return [mode, setMode, mode === "auto" ? (systemDark ? "dark" : "light") : mode];
}

function ThemeToggle({ mode, setMode }: { mode: ThemeMode; setMode: (m: ThemeMode) => void }) {
  return (
    <div className="flex rounded overflow-hidden text-xs" role="group" aria-label="Color theme" style={{ border: BORDER }}>
      {(["light", "auto", "dark"] as const).map((m) => (
        <button key={m} onClick={() => setMode(m)} aria-pressed={m === mode} className="px-2 py-1"
          title={m === "auto" ? "Follow the system setting" : `${m[0].toUpperCase()}${m.slice(1)} theme`}
          style={{ ...toggleStyle(m === mode), border: "none" }}>
          {m === "light" ? "☀ light" : m === "dark" ? "☾ dark" : "auto"}
        </button>
      ))}
    </div>
  );
}

export default function MotherDuckObservability() {
  const [mode, setMode, resolved] = useTheme();
  const theme = THEMES[resolved];
  // Paint the frame behind the Dive too, so short tabs do not show a white band in dark mode.
  useEffect(() => {
    try { document.documentElement.style.background = theme.vars["--md-bg"]; document.body.style.background = theme.vars["--md-bg"]; } catch { /* no DOM access */ }
  }, [resolved]);
  const [tab, setTab] = useDiveState<TabKey>("tab", "overview");
  const [range, setRange] = useDiveState<RangeKey>("range", "6h");
  const [custom, setCustom] = useDiveState<Custom>("window", { from: "", to: "" });
  const [filters, setFilters] = useDiveState<Filters>("filters", NO_FILTERS);
  const [logSort, setLogSort] = useDiveState<LogSort>("logsort", "newest");
  const f: Filters = { ...NO_FILTERS, ...(filters ?? {}) };
  const nav: Nav = {
    logSort: logSort ?? "newest", setLogSort,
    go: (d) => {
      const target = d.tab ?? "log";
      if (d.filters) setFilters(d.replaceFilters ? { ...NO_FILTERS, ...d.filters } : { ...f, ...d.filters });
      if (d.window) setCustom(d.window);
      if (target === "log") setLogSort(d.sort ?? "newest");
      if (target !== tab) { setTab(target); try { window.scrollTo({ top: 0 }); } catch { /* no scrolling in this frame */ } }
    },
  };
  const s = makeScope(range, custom ?? { from: "", to: "" });
  const fresh = useSQLQuery(`SELECT strftime(max(run_at), '%Y-%m-%d %H:%M') AS last_run, date_diff('minute', max(run_at), now()) AS age
                             FROM ${T}."exporter_runs"`);
  const freshRow = rowsOf(fresh)[0];
  const age = NN(freshRow?.age);
  const Active = (TABS.find((t) => t[0] === tab) ?? TABS[0])[2];

  return (
    <ChartThemeCtx.Provider value={theme.chart}>
    <NavCtx.Provider value={nav}>
    <div className="md-obs p-6" style={{ ...theme.vars, background: "var(--md-bg)", color: INK, minHeight: "100%", colorScheme: resolved,
      fontFamily: APP_FONT, fontFeatureSettings: '"cv11", "ss01"', WebkitFontSmoothing: "antialiased" } as CSSProperties}>
      <style>{PAGE_CSS}</style>
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h1 className="text-xl font-semibold" style={{ letterSpacing: "-0.01em" }}>MotherDuck Observability</h1>
          <p className="text-sm" style={{ color: MUTED }}>
            Times in UTC.{" "}
            {freshRow?.last_run
              ? <>Last collection {String(freshRow.last_run)} ({age == null ? "" : `${age.toFixed(0)} min ago`})</>
              : "No collector run recorded yet."}
            {age != null && age > 15 && <span style={{ color: STATUS_TEXT.critical }}> · collector may be stale</span>}
          </p>
        </div>
        <ThemeToggle mode={mode} setMode={setMode} />
      </div>
      <FilterBar s={s} f={f} setF={setFilters} custom={custom ?? { from: "", to: "" }} setCustom={setCustom} range={range} setRange={setRange} />
      <div className="flex flex-wrap gap-1 mb-5" style={{ borderBottom: "1px solid var(--md-line)" }}>
        {TABS.map(([key, label]) => (
          <button key={key} onClick={() => setTab(key)} className="md-tab text-sm px-3 py-2" aria-current={key === tab ? "page" : undefined}
            style={{ color: key === tab ? INK : MUTED, borderBottom: key === tab ? `2px solid ${INK}` : "2px solid transparent", marginBottom: -1, fontWeight: key === tab ? 600 : 500 }}>
            {label}
          </button>
        ))}
      </div>
      <Active s={s} f={f} />
    </div>
    </NavCtx.Provider>
    </ChartThemeCtx.Provider>
  );
}
