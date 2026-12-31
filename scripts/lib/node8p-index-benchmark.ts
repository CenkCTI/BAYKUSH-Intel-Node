import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Client } from "pg";
import { activityCandidateSql } from "../../src/discovery/activity-candidate-sql.js";
import { projectionCandidateSql, RAW_MEASUREMENT_KEYS } from "../../src/measurement/projection/candidate-sql.js";
import { candidateIndex, candidatesFor, temporaryWriteProbeSql, WRITE_PROBE_ROWS, type IndexCandidateId, type IndexFamily } from "./node8p-index-catalog.js";
import { assertTemporaryTables, withTemporaryIndex, type TrialQuery } from "./node8p-index-trial.js";

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const numeric = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const median = (a: number[]): number | null => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? null;

function trialQuery(client: Client): TrialQuery {
  return async (sql, values) => (await client.query<Record<string, unknown>>(sql, values ?? [])).rows;
}

export function summarizeIndexPlan(value: unknown) {
  const envelope = object(Array.isArray(value) ? value[0] : null), plan = object(envelope.Plan);
  const executionMs = numeric(envelope["Execution Time"]);
  assert.ok(executionMs !== null && typeof plan["Node Type"] === "string", "Executed plan required");
  const indexes = new Set<string>();
  function visit(raw: unknown, depth = 0) {
    if (depth > 32) return;
    const node = object(raw);
    if (typeof node["Index Name"] === "string" && (numeric(node["Actual Loops"]) ?? 0) > 0) indexes.add(node["Index Name"]);
    if (Array.isArray(node.Plans)) for (const child of node.Plans) visit(child, depth + 1);
  }
  visit(plan);
  const blocks = (prefix: string) => {
    const hit = numeric(plan[prefix + " Hit Blocks"]), read = numeric(plan[prefix + " Read Blocks"]);
    return hit === null || read === null ? null : hit + read;
  };
  return {
    executionMs, planningMs: numeric(envelope["Planning Time"]), actualRows: numeric(plan["Actual Rows"]),
    localBlocks: blocks("Local"), sharedBlocks: blocks("Shared"), localDirtiedBlocks: numeric(plan["Local Dirtied Blocks"]),
    localWrittenBlocks: numeric(plan["Local Written Blocks"]), tempWrittenBlocks: numeric(plan["Temp Written Blocks"]),
    executedIndexes: [...indexes].sort(),
  };
}

function workloads(id: IndexCandidateId) {
  const target = candidateIndex(id).target;
  if (target === "activity") {
    return (["composition", "convergence"] as const).flatMap((kind) =>
      (["legacy", "bounded-receipts"] as const).map((variant) => ({
        label: kind + "/" + variant, sql: activityCandidateSql(kind, variant), values: [500] as unknown[],
      })),
    );
  }
  return (["legacy", "scoped-topk"] as const).map((variant) => ({
    label: target + "/" + variant, sql: projectionCandidateSql(target, variant),
    values: target === "canonical" ? [500] : [[...RAW_MEASUREMENT_KEYS], 500] as unknown[],
  }));
}

async function collectQueryEvidence(client: Client, id: IndexCandidateId) {
  const queries = workloads(id);
  const result = [];
  for (const query of queries) {
    const rows = (await client.query<unknown[]>({ text: query.sql, values: query.values, rowMode: "array" })).rows;
    assert.ok(rows.length <= 500);
    const digest = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const runs = [];
    for (let round = 0; round < 3; round++) {
      const plan = await client.query<{ "QUERY PLAN": unknown }>(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON, SETTINGS) " + query.sql, query.values,
      );
      const summary = summarizeIndexPlan(plan.rows[0]?.["QUERY PLAN"]);
      assert.equal(summary.actualRows, rows.length);
      runs.push(summary);
    }
    result.push({ label: query.label, rows: rows.length, digest, medianExecutionMs: median(runs.map((r) => r.executionMs)),
      medianLocalBlocks: median(runs.flatMap((r) => r.localBlocks === null ? [] : [r.localBlocks])),
      executedIndexes: [...new Set(runs.flatMap((r) => r.executedIndexes))].sort(), runs });
  }
  // Existing unique-priority fixture must preserve query-family semantics as
  // well as cross-index parity. Never silently measure a different result.
  for (let i = 0; i < result.length; i += 2) {
    const a = result[i], b = result[i + 1];
    assert.ok(a && b && a.digest === b.digest, "SQL variant result mismatch");
  }
  return result;
}

const fingerprints = (result: Awaited<ReturnType<typeof collectQueryEvidence>>) =>
  result.map((r) => [r.label, r.rows, r.digest]);
const publicRead = (result: Awaited<ReturnType<typeof collectQueryEvidence>>) =>
  result.map((r) => ({ label: r.label, rows: r.rows, medianExecutionMs: r.medianExecutionMs, medianLocalBlocks: r.medianLocalBlocks, executedIndexes: r.executedIndexes, runs: r.runs }));

export async function benchmarkIndexScenario(client: Client, family: IndexFamily, scenario: string) {
  const query = trialQuery(client);
  await assertTemporaryTables(query, family);
  for (const id of candidatesFor(family)) {
    const spec = candidateIndex(id);
    const before = await collectQueryEvidence(client, id);
    const indexed = await withTemporaryIndex(query, id, () => collectQueryEvidence(client, id));
    const after = await collectQueryEvidence(client, id);
    assert.deepEqual(fingerprints(before), fingerprints(indexed.result), "Index changed ordered candidate identities");
    assert.deepEqual(fingerprints(before), fingerprints(after), "Control changed after index rollback");
    console.log("NODE8P_INDEX_SUMMARY " + JSON.stringify({
      family, scenario, candidate: id, index: spec.name, table: spec.table,
      buildMs: indexed.buildMs, indexBytes: indexed.indexBytes, orderedParity: true, rolledBack: true,
      queries: indexed.result.map((r, i) => ({
        label: r.label, rows: r.rows, beforeMs: before[i]?.medianExecutionMs, indexedMs: r.medianExecutionMs,
        afterMs: after[i]?.medianExecutionMs, beforeLocalBlocks: before[i]?.medianLocalBlocks,
        indexedLocalBlocks: r.medianLocalBlocks, afterLocalBlocks: after[i]?.medianLocalBlocks,
        trialIndexExecuted: r.executedIndexes.includes(spec.name),
      })),
    }));
    console.log("NODE8P_INDEX_PLAN_DETAILS " + JSON.stringify({ family, scenario, candidate: id,
      baselineBefore: publicRead(before), indexed: publicRead(indexed.result), baselineAfter: publicRead(after),
    }));
  }
}

async function writeProbe(client: Client, id: IndexCandidateId) {
  const spec = candidateIndex(id);
  const query = trialQuery(client);
  await assertTemporaryTables(query, spec.family);
  const countProbeRows = async () => {
    const row = (await query(`SELECT count(*)::int AS count FROM pg_temp.${spec.table} WHERE ${spec.probeKey} LIKE 'node8p-index-probe:%'`))[0];
    assert.equal(row?.count, 0, "Previous probe rows must be absent");
  };
  await countProbeRows();
  const runs = [];
  for (let i = 0; i < 3; i++) {
    await query("SAVEPOINT node8p_index_write_probe");
    try {
      const result = await client.query<{ "QUERY PLAN": unknown }>(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON, TIMING OFF, SUMMARY ON) " + temporaryWriteProbeSql(id),
      );
      const summary = summarizeIndexPlan(result.rows[0]?.["QUERY PLAN"]);
      assert.equal(summary.actualRows, WRITE_PROBE_ROWS, "Probe must insert the intended row count");
      runs.push(summary);
    } finally {
      await query("ROLLBACK TO SAVEPOINT node8p_index_write_probe");
      await query("RELEASE SAVEPOINT node8p_index_write_probe");
    }
    await countProbeRows();
  }
  return {
    rowsPerRun: WRITE_PROBE_ROWS, medianExecutionMs: median(runs.map((r) => r.executionMs)), runs,
  };
}

export async function benchmarkIndexWrites(client: Client, family: IndexFamily) {
  const query = trialQuery(client);
  await assertTemporaryTables(query, family);
  // Run after all read scenarios so rolled-back insertion probes cannot
  // contaminate the read comparisons with dead temp tuples.
  for (const id of candidatesFor(family)) {
    const spec = candidateIndex(id);
    const before = await writeProbe(client, id);
    const indexed = await withTemporaryIndex(query, id, () => writeProbe(client, id));
    const after = await writeProbe(client, id);
    console.log("NODE8P_INDEX_WRITE_SUMMARY " + JSON.stringify({
      family, candidate: id, table: spec.table, indexBytes: indexed.indexBytes, buildMs: indexed.buildMs,
      before, indexed: indexed.result, after, rolledBack: true,
      semantics: "Temp-table synthetic INSERT+RETURNING with JSON row conversion; no WAL or production write-amplification inference.",
    }));
  }
}
