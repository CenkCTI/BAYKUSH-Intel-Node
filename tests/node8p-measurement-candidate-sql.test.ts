import assert from "node:assert/strict";
import { test } from "vitest";
import { enqueueProjectionCandidates, LEGACY_CANONICAL_SELECT, LEGACY_RAW_SELECT, projectionCandidateSql, projectionInsertSql, PROJECTION_SCOPE_CAP, RAW_MEASUREMENT_KEYS, type ProjectionVariant } from "../src/measurement/projection/candidate-sql.js";

test("exact legacy default and parameter contract for canonical/raw", () => {
  assert.equal(projectionCandidateSql("canonical"), LEGACY_CANONICAL_SELECT);
  assert.equal(projectionCandidateSql("raw"), LEGACY_RAW_SELECT);
  assert.ok(projectionInsertSql("raw").includes(LEGACY_RAW_SELECT));
  assert.ok(projectionInsertSql("canonical").includes(LEGACY_CANONICAL_SELECT));
  assert.match(LEGACY_RAW_SELECT, /measurement_key=ANY\(\$1::text\[\]\)/u);
  assert.match(LEGACY_RAW_SELECT, /LIMIT \$2$/u);
  assert.match(LEGACY_CANONICAL_SELECT, /LIMIT \$1$/u);
});
test("scoped top-K checks source, kind, current calculation and all-state existing job identity", () => {
  const canon = projectionCandidateSql("canonical", "scoped-topk");
  const raw = projectionCandidateSql("raw", "scoped-topk");
  for (const [q, target, param] of [[canon, "canonical_record_id", "$1"], [raw, "raw_record_id", "$2"]] as const) {
    assert.ok(q.includes("source.enabled = true"));
    assert.ok(q.includes("definition.source_scope ? source.source_key"));
    assert.ok(q.includes("heads.active_calculation_id"));
    assert.ok(q.includes("existing." + target + "=input.id"));
    assert.ok(q.includes("LIMIT " + (PROJECTION_SCOPE_CAP + 1)));
    assert.ok(q.includes("LIMIT (" + param + "::integer + 1)"));
    assert.ok(q.includes("GROUP BY created_at,measurement_key HAVING count(*) > 1"));
    assert.ok(q.includes("WHERE (SELECT fallback FROM guard)"));
    assert.ok(q.endsWith("ORDER BY created_at,measurement_key LIMIT " + param));
    assert.ok(!q.includes("existing.state"));
    assert.ok(!/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/u.test(q));
  }
  assert.ok(canon.includes("scoped.record_kind_scope ? input.record_kind"));
  assert.ok(raw.includes("definition.measurement_key=ANY($1::text[])"));
  assert.ok(!raw.includes("record_kind_scope ? input.record_kind"));
});
test("canonical first and remaining capacity use actual inserted rows including conflicts", async () => {
  for (const variant of ["legacy", "scoped-topk"] as const) {
    const calls: { sql: string; args: unknown[] }[] = [];
    const result = await enqueueProjectionCandidates(async (sql, args) => {
      calls.push({ sql, args });
      return { rowCount: calls.length === 1 ? 2 : 3 };
    }, 5, variant);
    assert.equal(result, 5);
    assert.deepEqual(calls.map((call) => call.args), [[5], [[...RAW_MEASUREMENT_KEYS], 3]]);
    assert.ok(calls.every((call) => call.sql.endsWith("ON CONFLICT DO NOTHING")));
    assert.ok(calls[0]?.sql.includes("canonical_record_id"));
    assert.ok(calls[1]?.sql.includes("raw_record_id"));
  }
});
test("raw is skipped when canonical fills the budget, invalid selector rejected before SQL", async () => {
  let calls = 0;
  assert.equal(await enqueueProjectionCandidates(async () => { calls++; return { rowCount: 2 }; }, 2), 2);
  assert.equal(calls, 1);
  await assert.rejects(enqueueProjectionCandidates(async () => { throw new Error("unexpected query"); }, 0));
  await assert.rejects(enqueueProjectionCandidates(async () => { throw new Error("unexpected query"); }, 1, "invalid" as ProjectionVariant), /Unregistered projection variant/);
});
