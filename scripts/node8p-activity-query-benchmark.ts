import assert from "node:assert/strict";
import { Client } from "pg";
import { indexFixtureEnabled } from "./lib/node8p-index-catalog.js";
import { benchmarkIndexScenario, benchmarkIndexWrites } from "./lib/node8p-index-benchmark.js";
import { ACTIVITY_CANDIDATE_PROBE_CAP, activityCandidateSql, type ActivityCandidateKind, type ActivityCandidateVariant } from "../src/discovery/activity-candidate-sql.js";

const mode = process.argv[2];
const databaseUrl = process.env.DATABASE_URL ?? "";
if (!databaseUrl || (mode !== "fixture" && mode !== "restored") || process.argv.length !== 3) throw new Error("Usage: fixture or restored against an isolated database");
if (mode === "fixture" && process.env.NODE8P_SQL_FIXTURE_CONFIRMED !== "true") throw new Error("Explicit isolated fixture confirmation required");
if (mode === "restored" && process.env.NODE8P_SQL_RESTORED_CONFIRMED !== "true") throw new Error("Explicit restored database confirmation required");
const runIndexTrials = indexFixtureEnabled(mode);
const url = new URL(databaseUrl);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Database must be accessible via local loopback");
const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2500 });
client.on("error", () => { /* Do not emit connection details. */ });
const kinds = ["composition", "convergence"] as const;
const variants = ["legacy", "bounded-receipts"] as const;

const asObject = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function nonnegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function median(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
}
function summarizePlan(value: unknown) {
  const envelope = asObject(Array.isArray(value) ? value[0] : null);
  const plan = asObject(envelope.Plan);
  const executionMs = nonnegative(envelope["Execution Time"]);
  assert.ok(executionMs !== null && typeof plan["Node Type"] === "string", "EXPLAIN did not return an executed JSON plan");
  const nodes: { type: string; actualRows: number | null; loops: number | null }[] = [];
  function visit(value: unknown, depth = 0) {
    if (depth > 32 || nodes.length >= 100) return;
    const node = asObject(value);
    if (typeof node["Node Type"] !== "string") return;
    nodes.push({ type: node["Node Type"], actualRows: nonnegative(node["Actual Rows"]), loops: nonnegative(node["Actual Loops"]) });
    if (Array.isArray(node.Plans)) for (const child of node.Plans) visit(child, depth + 1);
  }
  visit(plan);
  return {
    executionMs, planningMs: nonnegative(envelope["Planning Time"]), actualRows: nonnegative(plan["Actual Rows"]),
    sharedHitBlocks: nonnegative(plan["Shared Hit Blocks"]), sharedReadBlocks: nonnegative(plan["Shared Read Blocks"]),
    localHitBlocks: nonnegative(plan["Local Hit Blocks"]), localReadBlocks: nonnegative(plan["Local Read Blocks"]),
    tempReadBlocks: nonnegative(plan["Temp Read Blocks"]), tempWrittenBlocks: nonnegative(plan["Temp Written Blocks"]),
    nodes,
  };
}

async function compare(kind: ActivityCandidateKind, limit: number, connection = client) {
  const baseline = await connection.query(activityCandidateSql(kind, "legacy"), [limit]);
  const candidate = await connection.query(activityCandidateSql(kind, "bounded-receipts"), [limit]);
  // Full row equality including exact order, timestamps and current policy identity.
  // Never emit entity keys or IDs into evidence/logs on mismatch.
  const equal = JSON.stringify(baseline.rows) === JSON.stringify(candidate.rows);
  if (!equal) throw new Error("Candidate row or ordering mismatch: " + kind + " limit " + limit);
  assert.ok(baseline.rows.length <= limit);
  return baseline.rows.length;
}
async function benchmark(kind: ActivityCandidateKind, rows: number, limit = 500) {
  const samples: Record<ActivityCandidateVariant, ReturnType<typeof summarizePlan>[]> = { legacy: [], "bounded-receipts": [] };
  // The parity query pair above warms both forms. Alternate the plan execution order.
  for (let round = 0; round < 3; round++) {
    for (const variant of round % 2 === 0 ? variants : [...variants].reverse()) {
      const result = await client.query<{ "QUERY PLAN": unknown }>(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) " + activityCandidateSql(kind, variant), [limit]);
      const summary = summarizePlan(result.rows[0]?.["QUERY PLAN"]);
      assert.equal(summary.actualRows, rows);
      samples[variant].push(summary);
    }
  }
  return { kind, limit, rows, parity: true,
    variants: Object.fromEntries(variants.map((variant) => {
      const runs = samples[variant];
      return [variant, { medianExecutionMs: median(runs.map((r) => r.executionMs)), runs }];
    })),
  };
}

const N = 12000;
const oldPolicy = "11111111-1111-4111-8111-111111111111";
const newPolicy = "22222222-2222-4222-8222-222222222222";
const oldConvergence = "33333333-3333-4333-8333-333333333333";
const newConvergence = "44444444-4444-4444-8444-444444444444";
const tables = ["entity_activity_bucket_revisions", "entity_activity_bucket_heads", "node7_entity_capabilities",
  "node7_derivation_policy_heads", "discovery_activity_projection_receipts", "convergence_projection_receipts"] as const;

async function createFixture() {
  // LIKE INCLUDING ALL mirrors real column widths, defaults, checks, and indexes.
  // PostgreSQL LIKE does not copy foreign keys/triggers; fixture only, no claim of
  // production FK/trigger behavior. All writes are transaction-scoped temp data.
  for (const table of tables) await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
  await client.query(`INSERT INTO node7_entity_capabilities(entity_type,convergence_enabled,related_records_enabled,
    geography_enabled,routing_context_enabled,novelty_enabled,composition_enabled,supported_time_precision,
    canonicalization_policy_version,semantic_notes)
    VALUES ('CVE',true,true,false,false,true,true,'BOTH','fixture','fixture'),
    ('IP',true,true,true,false,true,false,'BOTH','fixture','fixture')`);
  await client.query("INSERT INTO node7_derivation_policy_heads(policy_key,current_revision_id) VALUES ('DISCOVERY',$1),('CONVERGENCE',$2)", [oldPolicy, oldConvergence]);
  // Two revisions per entity; timestamps have ties and rows are inserted in
  // an order different from calculated_at/id. Only the second revision is current.
  await client.query(`INSERT INTO entity_activity_bucket_revisions(
      id,entity_type,entity_key,resolution,bucket_start,bucket_end,state,observation_count,
      source_definition_count,upstream_origin_count,source_class_count,instant_observation_count,date_observation_count,
      policy_revision_id,input_fingerprint,revision_number,calculated_at)
    SELECT md5('r:'||g.seq||':'||r.rev)::uuid,
      CASE WHEN g.seq%7=0 THEN 'IP' ELSE 'CVE' END,
      'fixture-'||g.seq, CASE WHEN g.seq%2=0 THEN 'HOUR' ELSE 'DAY' END,
      timestamp '2026-01-01',timestamp '2026-01-02',
      CASE WHEN g.seq%11=0 THEN 'EMPTY' ELSE 'ACTIVE' END,
      CASE WHEN g.seq%11=0 THEN 0 ELSE 1 END,0,0,0,0,0,$2,
      repeat('a',64),r.rev,timestamp '2026-01-02'+((($1-g.seq)%200)::text||' seconds')::interval
    FROM generate_series(1,$1::integer) g(seq) CROSS JOIN generate_series(1,2) r(rev)
    ORDER BY g.seq DESC,r.rev DESC`, [N, oldConvergence]);
  await client.query(`INSERT INTO entity_activity_bucket_heads(entity_type,entity_key,resolution,bucket_start,bucket_end,state,current_revision_id)
    SELECT entity_type,entity_key,resolution,bucket_start,bucket_end,state,id FROM entity_activity_bucket_revisions WHERE revision_number=2`);
  // Deliberately disagree on a head's label: the legacy composition capability
  // is derived from the revision, not the denormalized head entity_type.
  await client.query("UPDATE entity_activity_bucket_heads SET entity_type='IP' WHERE entity_key='fixture-1'");
  for (const [table, policy] of [["discovery_activity_projection_receipts", oldPolicy], ["convergence_projection_receipts", oldConvergence]] as const) {
    await client.query(`INSERT INTO ${table}(activity_bucket_revision_id,policy_revision_id) SELECT id,$1 FROM entity_activity_bucket_revisions`, [policy]);
  }
  for (const table of tables) await client.query("ANALYZE " + table);
}
async function leaveUnreceipted(count: number) {
  // Set CURRENT policy receipts for exactly N-count current revisions; historical
  // receipts remain present. Receipt distribution is non-contiguous in UUID order.
  for (const [table, policy] of [["discovery_activity_projection_receipts", oldPolicy], ["convergence_projection_receipts", oldConvergence]] as const) {
    await client.query(`INSERT INTO ${table}(activity_bucket_revision_id,policy_revision_id)
      SELECT current_revision_id,$1 FROM entity_activity_bucket_heads ON CONFLICT DO NOTHING`, [policy]);
    await client.query(`DELETE FROM ${table} receipt USING entity_activity_bucket_heads head
      WHERE receipt.activity_bucket_revision_id=head.current_revision_id AND receipt.policy_revision_id=$1
      AND substring(head.entity_key from 9)::int <= $2`, [policy, count]);
    await client.query("ANALYZE " + table);
  }
}
async function scenario(label: string, pendingHeads: number | null, measure: boolean) {
  const results = [];
  for (const kind of kinds) {
    const parity = [];
    for (const limit of [1, 500, 5000]) {
      const count = await compare(kind, limit);
      if (mode === "fixture") {
        const eligible = pendingHeads === null ? 0 : kind === "composition" ? pendingHeads - Math.floor(pendingHeads / 7) : pendingHeads;
        assert.equal(count, Math.min(eligible, limit), "Fixture candidate cardinality");
      }
      parity.push({ limit, count });
    }
    const rows = parity.find((r) => r.limit === 500)?.count ?? 0;
    const perf = measure ? await benchmark(kind, rows) : null;
    results.push({ kind, parity, benchmark: perf });
  }
  return { label, pendingHeads, results };
}

async function datasetContext() {
  const settings = (await client.query<{ name: string; setting: string; unit: string | null }>(
    "SELECT name,setting,unit FROM pg_settings WHERE name=ANY($1::text[]) ORDER BY name",
    [["work_mem", "shared_buffers", "effective_cache_size", "max_parallel_workers_per_gather", "enable_nestloop", "enable_hashjoin", "enable_mergejoin"]],
  )).rows;
  const relations = (await client.query(
    `SELECT rel.relname AS relation, rel.reltuples::double precision AS estimated_rows,
       pg_relation_size(rel.oid)::text AS heap_bytes, pg_indexes_size(rel.oid)::text AS index_bytes,
       (SELECT array_agg(ix.relname ORDER BY ix.relname) FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid WHERE i.indrelid=rel.oid) AS index_names
     FROM pg_class rel WHERE rel.oid IN (SELECT to_regclass(t) FROM unnest($1::text[]) t) ORDER BY rel.relname`, [[...tables]],
  )).rows;
  return { settings, relations, warmState: "parity reads before benchmark, alternating order; not cold cache", concurrency: "single benchmark session; other sessions not controlled" };
}

async function projectionRolePreflight() {
  // This CI-only login is created by the existing NODE-8C acceptance.
  const roleUrl = new URL(databaseUrl);
  roleUrl.username = "baykush_projection_acceptance";
  roleUrl.password = "node8c-acceptance-login-password";
  const connection = new Client({ connectionString: roleUrl.toString(), connectionTimeoutMillis: 2500 });
  connection.on("error", () => {});
  try {
    await connection.connect();
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await connection.query("SET LOCAL statement_timeout = '5s'");
    const role = await connection.query<{ current_user: string }>("SELECT current_user");
    assert.equal(role.rows[0]?.current_user, "baykush_projection_acceptance");
    for (const kind of kinds) await compare(kind, 10, connection);
    await connection.query("ROLLBACK");
  } finally { await connection.end(); }
}

try {
  await client.connect();
  const version = (await client.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version;
  if (mode === "fixture") {
    await projectionRolePreflight();
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await createFixture();
    const results = [await scenario("all-receipted", 0, true)];
    if (runIndexTrials) await benchmarkIndexScenario(client, "activity", "all-receipted");
    for (const [label, count] of [["near-drained", 17], ["probe-exact-cap", ACTIVITY_CANDIDATE_PROBE_CAP], ["probe-overflow", ACTIVITY_CANDIDATE_PROBE_CAP + 1]] as const) {
      await leaveUnreceipted(count);
      results.push(await scenario(label, count, label !== "probe-exact-cap"));
      if (runIndexTrials && label === "near-drained") await benchmarkIndexScenario(client, "activity", label);
    }
    await client.query("UPDATE node7_derivation_policy_heads SET current_revision_id=$1 WHERE policy_key='DISCOVERY'", [newPolicy]);
    await client.query("UPDATE node7_derivation_policy_heads SET current_revision_id=$1 WHERE policy_key='CONVERGENCE'", [newConvergence]);
    results.push(await scenario("new-policy-large-backlog", N, true));
    if (runIndexTrials) await benchmarkIndexScenario(client, "activity", "new-policy-large-backlog");
    await client.query("DELETE FROM node7_derivation_policy_heads");
    results.push(await scenario("missing-current-policy", null, false));
    if (runIndexTrials) await benchmarkIndexWrites(client, "activity");
    const context = await datasetContext();
    await client.query("ROLLBACK");
    for (const result of results) {
      console.log("NODE8P_SQL_SUMMARY " + JSON.stringify({
        scenario: result.label, pendingHeads: result.pendingHeads,
        queries: result.results.map((query) => ({ kind: query.kind, parity: query.parity,
          legacyMs: query.benchmark?.variants.legacy?.medianExecutionMs ?? null,
          candidateMs: query.benchmark?.variants["bounded-receipts"]?.medianExecutionMs ?? null })),
      }));
    }
    console.log(JSON.stringify({ schemaVersion: "NODE8P_ACTIVITY_QUERY_BENCHMARK_V1", mode, postgresVersion: version,
      heads: N, revisions: N * 2, probeCap: ACTIVITY_CANDIDATE_PROBE_CAP, effectiveProjectionRole: true, context,
      semantics: "Temp-table synthetic fixture, warm alternating runs, no production or restored-data evidence; local buffers are not production shared buffers.",
      results }));
  } else {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    const context = await datasetContext();
    const results = await scenario("restored-dataset", null, true);
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ schemaVersion: "NODE8P_ACTIVITY_QUERY_BENCHMARK_V1", mode, postgresVersion: version,
      probeCap: ACTIVITY_CANDIDATE_PROBE_CAP, context, semantics: "Authorized isolated restored data, warm alternating reads; no writes, schema changes or raw result rows.",
      results }));
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  // Preserve a bounded, safe error classification, not query text, entity rows or URL.
  const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(error.code) ? error.code : "ACCEPTANCE_FAILED";
  console.error("NODE8P_ACTIVITY_QUERY_BENCHMARK_FAILED " + code);
  process.exitCode = 1;
} finally { await client.end(); }
