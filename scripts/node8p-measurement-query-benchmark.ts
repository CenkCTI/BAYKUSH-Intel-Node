import assert from "node:assert/strict";
import { testMeasurementBacklogMatrix } from "./node8p-backlog-matrix.js";
import { Client } from "pg";
import { indexFixtureEnabled } from "./lib/node8p-index-catalog.js";
import { benchmarkIndexScenario, benchmarkIndexWrites } from "./lib/node8p-index-benchmark.js";
import { enqueueProjectionCandidates, projectionCandidateSql, projectionInsertSql, PROJECTION_SCOPE_CAP, RAW_MEASUREMENT_KEYS, type ProjectionTarget, type ProjectionVariant } from "../src/measurement/projection/candidate-sql.js";

const mode = process.argv[2];
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl || (mode !== "fixture" && mode !== "restored") || process.argv.length !== 3) throw new Error("Usage: fixture or restored against an isolated database");
if (mode === "fixture" && process.env.NODE8P_SQL_FIXTURE_CONFIRMED !== "true") throw new Error("Explicit isolated fixture confirmation required");
if (mode === "restored" && process.env.NODE8P_SQL_RESTORED_CONFIRMED !== "true") throw new Error("Explicit restored database confirmation required");
const runIndexTrials = indexFixtureEnabled(mode);
const url = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Database must be accessible via local loopback");
const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2500 });
client.on("error", () => {});
const targets = ["canonical", "raw"] as const;
const variants = ["legacy", "scoped-topk"] as const;
const N = 12000;
const tables = ["source_definitions", "raw_source_records", "canonical_evidence_records", "measurement_definitions",
  "measurement_calculation_versions", "measurement_definition_heads", "measurement_projection_jobs"] as const;
const args = (target: ProjectionTarget, limit: number): unknown[] => target === "canonical" ? [limit] : [[...RAW_MEASUREMENT_KEYS], limit];
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const numeric = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const median = (a: number[]): number | null => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? null;
let phase = "connect";

async function rows(target: ProjectionTarget, variant: ProjectionVariant, limit: number, connection = client): Promise<unknown[][]> {
  const result = await connection.query<unknown[]>({ text: projectionCandidateSql(target, variant), values: args(target, limit), rowMode: "array" });
  return result.rows;
}
async function exactParity(target: ProjectionTarget, limit: number, connection = client) {
  const old = await rows(target, "legacy", limit, connection);
  const candidate = await rows(target, "scoped-topk", limit, connection);
  if (JSON.stringify(old) !== JSON.stringify(candidate)) throw new Error("Ordered candidate mismatch: " + target);
  assert.ok(old.length <= limit);
  return { limit, count: old.length, exactIdOrder: true };
}
// The legacy query has no ID tie-breaker. For the intentionally tied fixture
// only, verify identical priority prefix, candidate membership/multiplicity,
// length and state instead of claiming arbitrary tied IDs always match.
async function tiedParity(target: ProjectionTarget, limit: number) {
  const table = target === "canonical" ? "canonical_evidence_records" : "raw_source_records";
  const inputs = await client.query<{ id: string; created_at: Date }>("SELECT id,created_at FROM " + table);
  const definitions = await client.query<{ id: string; measurement_key: string }>(
    "SELECT h.active_calculation_id AS id,d.measurement_key FROM measurement_definition_heads h JOIN measurement_definitions d ON d.id=h.active_definition_id");
  const times = new Map(inputs.rows.map((r) => [r.id, r.created_at.toISOString()]));
  const keys = new Map(definitions.rows.map((r) => [r.id, r.measurement_key]));
  const priority = (row: unknown[]) => {
    const time = times.get(String(row[2])), key = keys.get(String(row[0]));
    assert.ok(time && key);
    return [time, key];
  };
  const full = await rows(target, "legacy", N * 10);
  assert.ok(full.length < N * 10, "Tie membership oracle must cover full fixture");
  const available = new Map<string, number>();
  for (const row of full) {
    const key = JSON.stringify(row);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  const old = await rows(target, "legacy", limit);
  const candidate = await rows(target, "scoped-topk", limit);
  assert.equal(candidate.length, old.length);
  assert.equal(JSON.stringify(candidate.map(priority)), JSON.stringify(old.map(priority)), "Legacy priority mismatch");
  for (const row of candidate) {
    const key = JSON.stringify(row), count = available.get(key) ?? 0;
    assert.ok(count > 0, "Candidate missing from eligible multiset");
    available.set(key, count - 1);
  }
  return { limit, count: candidate.length, exactIdOrder: JSON.stringify(old) === JSON.stringify(candidate), priorityParity: true };
}
async function benchmark(target: ProjectionTarget, expectedRows: number) {
  const runs: Record<ProjectionVariant, { executionMs: number; actualRows: number | null; localBlocks: number | null; sharedBlocks: number | null; tempWrittenBlocks: number | null }[]> = { legacy: [], "scoped-topk": [] };
  for (let round = 0; round < 3; round++) for (const variant of round % 2 === 0 ? variants : [...variants].reverse()) {
    const result = await client.query<{ "QUERY PLAN": unknown }>(
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) " + projectionCandidateSql(target, variant), args(target, 500));
    const value = result.rows[0]?.["QUERY PLAN"];
    const envelope = object(Array.isArray(value) ? value[0] : null), plan = object(envelope.Plan);
    const executionMs = numeric(envelope["Execution Time"]), actualRows = numeric(plan["Actual Rows"]);
    assert.ok(executionMs !== null);
    assert.equal(actualRows, expectedRows);
    const blocks = (prefix: string) => {
      const hit = numeric(plan[prefix + " Hit Blocks"]), read = numeric(plan[prefix + " Read Blocks"]);
      return hit === null || read === null ? null : hit + read;
    };
    runs[variant].push({ executionMs, actualRows, localBlocks: blocks("Local"), sharedBlocks: blocks("Shared"), tempWrittenBlocks: numeric(plan["Temp Written Blocks"]) });
  }
  return Object.fromEntries(variants.map((variant) => [variant, {
    medianExecutionMs: median(runs[variant].map((r) => r.executionMs)), runs: runs[variant],
  }]));
}
async function scenario(label: string, measure: boolean, tie = false) {
  phase = label;
  const results = [];
  for (const target of targets) {
    const parity = [];
    for (const limit of [1, 500, 5000]) parity.push(tie ? await tiedParity(target, limit) : await exactParity(target, limit));
    const count = parity.find((r) => r.limit === 500)?.count ?? 0;
    results.push({ target, parity, benchmark: measure ? await benchmark(target, count) : null });
  }
  console.log("NODE8P_MEASUREMENT_SUMMARY " + JSON.stringify({ scenario: label, queries: results.map((r) => ({
    target: r.target, parity: r.parity, legacyMs: r.benchmark?.legacy?.medianExecutionMs ?? null,
    candidateMs: r.benchmark?.["scoped-topk"]?.medianExecutionMs ?? null,
  })) }));
  return { label, results };
}

async function preflight() {
  const roleUrl = new URL(databaseUrl);
  roleUrl.username = "baykush_projection_acceptance";
  roleUrl.password = "node8c-acceptance-login-password";
  const connection = new Client({ connectionString: roleUrl.toString(), connectionTimeoutMillis: 2500 });
  connection.on("error", () => {});
  try {
    await connection.connect();
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await connection.query("SET LOCAL statement_timeout = '5s'");
    assert.equal((await connection.query<{ current_user: string }>("SELECT current_user")).rows[0]?.current_user, "baykush_projection_acceptance");
    for (const target of targets) {
      const left = await rows(target, "legacy", 10, connection), right = await rows(target, "scoped-topk", 10, connection);
      assert.equal(left.length, right.length);
      assert.ok([...left, ...right].every((row) => row.length === 6));
    }
    await connection.query("ROLLBACK");
  } finally { await connection.end(); }
}
async function createFixture() {
  for (const table of tables) await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
  // Many otherwise unused sources are available for the later scope-cap test.
  await client.query(`INSERT INTO source_definitions(id,source_key,display_name,provider_name,upstream_origin_key,source_class,observation_basis,
    authority_type,collection_mode,recovery_strategy,adapter_version,semantic_contract_version,license_class,commercial_use_status,redistribution_status,
    represents,does_not_represent,enabled)
    SELECT md5('source-'||g)::uuid,'fixture-'||g,'fixture','fixture','fixture','UNKNOWN','UNKNOWN','fixture','POLL','LIVE_ONLY',
      'fixture','fixture','fixture','NOT_APPLICABLE','NOT_APPLICABLE','fixture','fixture',g<>4 FROM generate_series(1,70) g`);
  await client.query(`INSERT INTO measurement_definitions(
    id,measurement_key,contract_version,domain,display_label,description,unit,value_kind,primary_time_axis,time_precision,
    source_scope,record_kind_scope,supported_granularities,supported_dimensions,coverage_policy,zero_policy,acquisition_policy,
    comparison_policy,change_feed_policy,visibility,represents,does_not_represent,contract_sha256)
    SELECT md5(k)::uuid,k,'v1','fixture','fixture','fixture','count','COUNT','NODE_RECEIVED_TIME','INSTANT',
      CASE WHEN k='fixture.disabled' THEN '["fixture-4"]'::jsonb WHEN k='fixture.canonical-only' THEN '["fixture-2","fixture-3"]'::jsonb
      ELSE '["fixture-1","fixture-2"]'::jsonb END,
      CASE WHEN k='fixture.ineligible' THEN '["IOC_REPORT"]'::jsonb ELSE '["VULNERABILITY_RECORD","KNOWN_EXPLOITED_VULNERABILITY"]'::jsonb END,
      '[]','[]','fixture','fixture','fixture','{}','NONE','INTERNAL','fixture','fixture',repeat('a',64)
    FROM unnest($1::text[]) k`, [[...RAW_MEASUREMENT_KEYS, "fixture.canonical-only", "fixture.disabled", "fixture.ineligible"]]);
  await client.query(`INSERT INTO measurement_calculation_versions(id,measurement_definition_id,calculation_version,projector_key,aggregation_kind,calculation_sha256)
    SELECT md5(d.measurement_key||':'||v)::uuid,d.id,'v'||v,'fixture','COUNT_EVENTS',repeat('b',64)
    FROM measurement_definitions d CROSS JOIN generate_series(1,2) v`);
  await client.query(`INSERT INTO measurement_definition_heads(measurement_key,active_definition_id,active_calculation_id)
    SELECT d.measurement_key,d.id,c.id FROM measurement_definitions d JOIN measurement_calculation_versions c ON c.measurement_definition_id=d.id WHERE c.calculation_version='v1'`);
  await client.query(`INSERT INTO raw_source_records(id,source_definition_id,collection_run_id,collection_work_unit_id,source_record_id,
    payload_sha256,payload,received_at,adapter_version,created_at)
    SELECT md5('raw-'||g)::uuid,md5('source-'||(1+g%4))::uuid,md5('run')::uuid,md5('work')::uuid,g::text,repeat('c',64),
      jsonb_build_object('fixture',g,'pad',repeat('x',96)),timestamp '2026-01-01','fixture',timestamp '2026-01-01'+g*interval '1 millisecond'
    FROM generate_series(1,$1::integer) g ORDER BY g DESC`, [N]);
  await client.query(`INSERT INTO canonical_evidence_records(id,raw_record_id,source_definition_id,source_record_id,upstream_origin_key,
    canonical_key,record_kind,received_at,semantic_boundary,adapter_version,normalization_version,semantic_contract_version,normalized_sha256,created_at)
    SELECT md5('canonical-'||raw.source_record_id)::uuid,raw.id,raw.source_definition_id,raw.source_record_id,'fixture',
      'fixture-'||raw.source_record_id,CASE WHEN raw.source_record_id::int%3=0 THEN 'UNKNOWN' ELSE 'VULNERABILITY_RECORD' END,
      raw.received_at,'{}','fixture','fixture','fixture',repeat('d',64),raw.created_at FROM raw_source_records raw`);
  await fillJobs();
  // Every existing state excludes rediscovery, not just SUCCEEDED.
  await client.query(`UPDATE measurement_projection_jobs SET state=(ARRAY['QUEUED','RUNNING','SUCCEEDED','FAILED','CANCELLED'])[1+get_byte(uuid_send(id),0)%5]`);
  for (const table of tables) await client.query("ANALYZE " + table);
}
async function fillJobs() {
  for (const target of targets) await client.query(projectionInsertSql(target), args(target, N * 10));
}
async function leavePending(canonicalCount: number, rawCount: number) {
  await fillJobs();
  await client.query(`DELETE FROM measurement_projection_jobs job USING canonical_evidence_records input
      WHERE job.canonical_record_id=input.id AND input.source_record_id::int <= $1`, [canonicalCount]);
  await client.query(`DELETE FROM measurement_projection_jobs job USING raw_source_records input
      WHERE job.raw_record_id=input.id AND input.source_record_id::int <= $1`, [rawCount]);
  await client.query("ANALYZE measurement_projection_jobs");
}
async function insertionParity() {
  await client.query("CREATE TEMP TABLE node8p_existing_measurement_job_ids ON COMMIT DROP AS SELECT id FROM measurement_projection_jobs");
  await client.query("CREATE UNIQUE INDEX ON node8p_existing_measurement_job_ids(id)");
  async function run(variant: ProjectionVariant) {
    await client.query("SAVEPOINT enqueue_test");
    try {
      const count = await enqueueProjectionCandidates((sql, values) => client.query(sql, values), 31, variant);
      const inserted = await client.query(`SELECT measurement_calculation_id,target_kind,raw_record_id,canonical_record_id,source_definition_id,projector_key,state
        FROM measurement_projection_jobs job WHERE NOT EXISTS (SELECT 1 FROM node8p_existing_measurement_job_ids old WHERE old.id=job.id)
        ORDER BY measurement_calculation_id,target_kind,raw_record_id,canonical_record_id`);
      assert.equal(count, inserted.rows.length);
      assert.equal(count, 31);
      assert.ok(inserted.rows.some((r) => r.target_kind === "RAW_RECORD") && inserted.rows.some((r) => r.target_kind === "CANONICAL_RECORD"),
        "Shared budget must exercise both targets");
      assert.ok(inserted.rows.every((r) => r.state === "QUEUED"));
      return inserted.rows;
    } finally { await client.query("ROLLBACK TO SAVEPOINT enqueue_test"); await client.query("RELEASE SAVEPOINT enqueue_test"); }
  }
  const legacy = await run("legacy"), candidate = await run("scoped-topk");
  assert.equal(JSON.stringify(legacy), JSON.stringify(candidate), "Inserted job identity mismatch");
  await client.query("DROP TABLE node8p_existing_measurement_job_ids");
  return { count: legacy.length, canonical: legacy.filter((r) => r.target_kind === "CANONICAL_RECORD").length,
    raw: legacy.filter((r) => r.target_kind === "RAW_RECORD").length, exactIdentity: true };
}
async function datasetContext() {
  const settings = (await client.query("SELECT name,setting,unit FROM pg_settings WHERE name=ANY($1::text[]) ORDER BY name",
    [["work_mem", "shared_buffers", "effective_cache_size", "max_parallel_workers_per_gather"]])).rows;
  const relations = (await client.query(`SELECT rel.relname AS relation,rel.reltuples::double precision AS estimated_rows,
    pg_relation_size(rel.oid)::text AS heap_bytes,pg_indexes_size(rel.oid)::text AS index_bytes,
    (SELECT array_agg(ix.relname ORDER BY ix.relname) FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid WHERE i.indrelid=rel.oid) AS index_names
    FROM pg_class rel WHERE rel.oid IN (SELECT to_regclass(t) FROM unnest($1::text[]) t) ORDER BY rel.relname`, [[...tables]])).rows;
  return { settings, relations, warmState: "warm alternating after parity", concurrency: "single benchmark session" };
}

try {
  await client.connect();
  const version = (await client.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version;
  if (mode === "fixture") {
    phase = "effective-projection-role";
    await preflight();
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '20s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    phase = "fixture-setup";
    await createFixture();
    phase = "backlog-matrix";
    await testMeasurementBacklogMatrix(client,N);
    const results = [await scenario("all-jobs-present", true)];
    if (runIndexTrials) await benchmarkIndexScenario(client, "measurement", "all-jobs-present");
    for (const r of results[0]?.results ?? []) assert.ok(r.parity.every((p) => p.count === 0));
    await leavePending(3, 60);
    results.push(await scenario("near-drained-mixed-targets", true));
    if (runIndexTrials) await benchmarkIndexScenario(client, "measurement", "near-drained-mixed-targets");
    phase = "insertion-parity";
    const insert = await insertionParity();
    await leavePending(6000, 6000);
    results.push(await scenario("large-backlog", true));
    if (runIndexTrials) await benchmarkIndexScenario(client, "measurement", "large-backlog");
    // Activation changes job identity: old-version rows are retained; new head
    // calculation becomes eligible even for previously processed inputs.
    await client.query(`UPDATE measurement_definition_heads h SET active_calculation_id=c.id
      FROM measurement_calculation_versions c WHERE c.measurement_definition_id=h.active_definition_id AND c.calculation_version='v2'`);
    results.push(await scenario("new-calculation-version", true));
    if (runIndexTrials) await benchmarkIndexScenario(client, "measurement", "new-calculation-version");
    // Deliberately create legacy-priority ties at the start; same eligible
    // quality/order, but exact IDs selected within a tied prefix are unspecified.
    for (const table of ["raw_source_records", "canonical_evidence_records"]) await client.query(
      `UPDATE ${table} SET created_at=timestamp '2025-12-31' WHERE source_record_id::int<=40`);
    results.push(await scenario("legacy-tie-guard", false, true));
    for (const table of ["raw_source_records", "canonical_evidence_records"]) await client.query(
      `UPDATE ${table} SET created_at=timestamp '2026-01-01'+source_record_id::int*interval '1 millisecond'`);
    // Temp-only contract mutation forces >64 eligible source/head pairs without
    // adding production records. Both branches must use full eligibility.
    await client.query(`UPDATE measurement_definitions SET source_scope=(SELECT jsonb_agg(source_key) FROM source_definitions WHERE enabled)
      WHERE measurement_key=$1`, [RAW_MEASUREMENT_KEYS[0]]);
    await client.query("ANALYZE measurement_definitions");
    results.push(await scenario("scope-probe-overflow", false));
    if (runIndexTrials) await benchmarkIndexWrites(client, "measurement");
    const context = await datasetContext();
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ schemaVersion: "NODE8P_MEASUREMENT_QUERY_BENCHMARK_V1", mode, postgresVersion: version,
      rawRows: N, canonicalRows: N, scopeProbeCap: PROJECTION_SCOPE_CAP, context, effectiveProjectionRole: true, insert, results,
      semantics: "Temporary synthetic fixture: proves selected rows, priority tie legality and actual INSERT identity, not production throughput." }));
  } else {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const context = await datasetContext();
    const results = await scenario("restored-dataset-strict-ordered-parity", true);
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ schemaVersion: "NODE8P_MEASUREMENT_QUERY_BENCHMARK_V1", mode, postgresVersion: version,
      context, results, semantics: "Authorized isolated restored data, warm alternating reads; no writes or raw result rows." }));
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(error.code) ? error.code : "ACCEPTANCE_FAILED";
  console.error("NODE8P_MEASUREMENT_QUERY_BENCHMARK_FAILED " + phase + " " + code);
  process.exitCode = 1;
} finally { await client.end(); }
