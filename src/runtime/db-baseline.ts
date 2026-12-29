import type { QueryRows } from "./queue-telemetry.js";

const countFields = ["xact_commit", "xact_rollback", "blks_read", "blks_hit", "temp_files", "temp_bytes", "deadlocks"] as const;
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const count = (v: unknown): string | null => typeof v === "string" && /^\d{1,40}$/u.test(v) ? v : null;
const numeric = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
function date(v: unknown): string | null {
  if (typeof v !== "string" && !(v instanceof Date)) return null;
  const parsed = new Date(v);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
const states = ["active", "idle", "idle in transaction", "idle in transaction (aborted)", "fastpath function call", "disabled", "UNKNOWN"];
const waits = ["Activity", "BufferPin", "Client", "Extension", "IO", "IPC", "Lock", "LWLock", "Timeout", "NONE", "UNKNOWN"];
const databaseSql = `SELECT datid::text AS database_id, pg_postmaster_start_time() AS postmaster_started_at,
  stats_reset, statement_timestamp() AS observed_at, numbackends, current_setting('max_connections')::int AS max_connections,
  current_setting('track_io_timing') = 'on' AS track_io_timing,
  xact_commit::text, xact_rollback::text, blks_read::text, blks_hit::text, temp_files::text, temp_bytes::text, deadlocks::text,
  blk_read_time, blk_write_time FROM pg_stat_database WHERE datname=current_database()`;
const activitySql = `SELECT CASE WHEN state IN ('active','idle','idle in transaction','idle in transaction (aborted)','fastpath function call','disabled') THEN state ELSE 'UNKNOWN' END AS state,
  CASE WHEN state IS NULL THEN 'UNKNOWN' WHEN wait_event_type IS NULL THEN 'NONE'
    WHEN wait_event_type IN ('Activity','BufferPin','Client','Extension','IO','IPC','Lock','LWLock','Timeout') THEN wait_event_type ELSE 'UNKNOWN' END AS wait_type,
  count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()
  GROUP BY 1,2 ORDER BY 1,2`;
// The false argument does not request query text. Aggregate only this database.
// Deallocation invalidates comparisons because entries may have disappeared.
const statementsSql = `SELECT i.stats_reset, i.dealloc::text,
  count(s.queryid)::text AS entries, COALESCE(sum(s.calls),0)::text AS calls,
  COALESCE(sum(s.rows),0)::text AS rows, COALESCE(sum(s.total_exec_time),0)::double precision AS total_exec_ms
  FROM pg_stat_statements_info i LEFT JOIN pg_stat_statements(false) s ON s.dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
  GROUP BY i.stats_reset,i.dealloc`;

export async function collectDatabaseBaseline(query: QueryRows) {
  let database = null;
  try {
    const row = (await query(databaseSql, []))[0] ?? {};
    const databaseId = count(row.database_id);
    const startedAt = date(row.postmaster_started_at);
    const observedAt = date(row.observed_at);
    if (databaseId && startedAt && observedAt) database = {
      databaseId, startedAt, observedAt, resetAt: date(row.stats_reset),
      connections: numeric(row.numbackends), maxConnections: numeric(row.max_connections),
      trackIoTiming: row.track_io_timing === true,
      counts: Object.fromEntries(countFields.map((field) => [field, count(row[field])])),
      blockReadMs: row.track_io_timing === true ? numeric(row.blk_read_time) : null,
      blockWriteMs: row.track_io_timing === true ? numeric(row.blk_write_time) : null,
    };
  } catch { /* Missing or inaccessible statistics are unknown, not zero. */ }
  let activity: { state: string; waitType: string; count: number }[] | null = null;
  try {
    const rows = await query(activitySql, []);
    if (rows.length <= states.length * waits.length) {
      const parsed = rows.map((r) => ({ state: r.state, waitType: r.wait_type, count: numeric(r.count) }));
      if (parsed.every((r) => typeof r.state === "string" && states.includes(r.state) && typeof r.waitType === "string" && waits.includes(r.waitType) && r.count !== null && Number.isSafeInteger(r.count))) {
        activity = parsed as { state: string; waitType: string; count: number }[];
      }
    }
  } catch { /* Permission or query failure. */ }
  let statements = null;
  try {
    const row = (await query(statementsSql, []))[0] ?? {};
    const calls = count(row.calls), rows = count(row.rows), entries = count(row.entries), dealloc = count(row.dealloc);
    const resetAt = date(row.stats_reset), totalExecMs = numeric(row.total_exec_ms);
    if (calls && rows && entries && dealloc && resetAt && totalExecMs !== null) statements = { calls, rows, entries, dealloc, resetAt, totalExecMs };
  } catch { /* Optional extension: do not install or enable it. */ }
  return { schemaVersion: "NODE8P_DB_BASELINE_V1", database, activity, statements };
}
type Snapshot = Awaited<ReturnType<typeof collectDatabaseBaseline>>;
function difference(a: unknown, b: unknown): string | null {
  const current = count(a), previous = count(b);
  if (current === null || previous === null || BigInt(current) < BigInt(previous)) return null;
  return (BigInt(current) - BigInt(previous)).toString();
}
export function databaseBaselineDelta(current: Snapshot, previous: unknown) {
  const prior = object(previous);
  const old = object(prior.database);
  const db = current.database;
  const oldAt = date(old.observedAt);
  const seconds = db && oldAt ? (Date.parse(db.observedAt) - Date.parse(oldAt)) / 1000 : 0;
  if (!db || prior.schemaVersion !== current.schemaVersion || db.databaseId !== old.databaseId || db.startedAt !== date(old.startedAt)
    || db.resetAt === null || db.resetAt !== date(old.resetAt) || seconds <= 0) return null;
  const oldCounts = object(old.counts);
  const counts = Object.fromEntries(countFields.map((key) => [key, difference(db.counts[key], oldCounts[key])]));
  const rate = (key: string) => counts[key] === null || counts[key] === undefined ? null : Number(counts[key]) / seconds;
  const reads = counts.blks_read, hits = counts.blks_hit;
  const cacheHitRatio = reads !== null && reads !== undefined && hits !== null && hits !== undefined && BigInt(reads) + BigInt(hits) > 0n ? Number(hits) / (Number(hits) + Number(reads)) : null;
  const oldStatements = object(prior.statements);
  const s = current.statements;
  const calls = s && s.resetAt === date(oldStatements.resetAt) && s.dealloc === oldStatements.dealloc ? difference(s.calls, oldStatements.calls) : null;
  const oldExec = numeric(oldStatements.totalExecMs);
  const statementMeanExecMs = s && calls !== null && BigInt(calls) > 0n && oldExec !== null && s.totalExecMs >= oldExec && difference(s.rows, oldStatements.rows) !== null
    ? (s.totalExecMs - oldExec) / Number(calls) : null;
  return { intervalSeconds: seconds, counts, commitsPerSecond: rate("xact_commit"), rollbacksPerSecond: rate("xact_rollback"), tempBytesPerSecond: rate("temp_bytes"), cacheHitRatio, statementMeanExecMs };
}
