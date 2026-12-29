import assert from "node:assert/strict";
import { test } from "vitest";
import { candidateIndex, candidatesFor, indexFixtureEnabled, temporaryWriteProbeSql, WRITE_PROBE_ROWS, FAMILY_TABLES, type IndexCandidateId } from "../scripts/lib/node8p-index-catalog.js";
import { assertTemporaryTables, withTemporaryIndex, type TrialQuery } from "../scripts/lib/node8p-index-trial.js";
import { summarizeIndexPlan } from "../scripts/lib/node8p-index-benchmark.js";

test("five fixed index recipes exclusively target temporary relations and leave job identity indexes alone", () => {
  const ids = [...candidatesFor("activity"), ...candidatesFor("measurement")];
  assert.equal(ids.length, 5);
  for (const id of ids) {
    const spec = candidateIndex(id);
    assert.ok(spec.ddl.startsWith("CREATE INDEX " + spec.name + " ON pg_temp." + spec.table));
    assert.ok(!spec.ddl.includes("CONCURRENTLY"));
    assert.ok(temporaryWriteProbeSql(id).startsWith("INSERT INTO pg_temp." + spec.table));
    assert.ok(temporaryWriteProbeSql(id).includes("LIMIT " + WRITE_PROBE_ROWS));
    assert.ok(!spec.table.includes("projection_jobs"));
  }
  assert.throws(() => candidateIndex("arbitrary" as IndexCandidateId));
});
test("index DDL experiment is disallowed in restored mode or without both explicit fixture flags", () => {
  assert.equal(indexFixtureEnabled("fixture", {}), false);
  assert.throws(() => indexFixtureEnabled("restored", { NODE8P_SQL_INDEX_FIXTURE_CONFIRMED: "true", NODE8P_SQL_FIXTURE_CONFIRMED: "true" }));
  assert.throws(() => indexFixtureEnabled("fixture", { NODE8P_SQL_INDEX_FIXTURE_CONFIRMED: "true" }));
  assert.equal(indexFixtureEnabled("fixture", { NODE8P_SQL_INDEX_FIXTURE_CONFIRMED: "true", NODE8P_SQL_FIXTURE_CONFIRMED: "true" }), true);
});
test("ordinary or another session's relation fails the temp namespace gate before DDL", async () => {
  let calls = 0;
  await assert.rejects(assertTemporaryTables(async (_sql, values) => {
    calls++;
    return [{ relname: values?.[0], relpersistence: "p", own_temp: false }];
  }, "activity"), /Required session temp relation missing/);
  assert.equal(calls, 1);
});
test("temporary trial verifies valid/ready index and always rolls back on callback failure", async () => {
  let exists = false;
  const calls: string[] = [];
  const query: TrialQuery = async (sql, values) => {
    calls.push(sql);
    if (sql.includes("AS own_temp")) return [{ relname: values?.[0], relpersistence: "t", own_temp: true }];
    if (sql.includes("AS absent")) return [{ absent: !exists }];
    if (sql.startsWith("CREATE INDEX")) { exists = true; return []; }
    if (sql.includes("indisvalid")) return [{ indisvalid: true, indisready: true, bytes: "8192" }];
    if (sql.startsWith("ROLLBACK TO SAVEPOINT")) exists = false;
    return [];
  };
  const good = await withTemporaryIndex(query, "activity_order", async () => 42);
  assert.equal(good.indexBytes, "8192");
  assert.equal(good.result, 42);
  assert.equal(exists, false);
  assert.ok(calls.filter((s) => s.includes("AS own_temp")).length >= FAMILY_TABLES.activity.length);
  await assert.rejects(withTemporaryIndex(query, "activity_order", async () => { throw new Error("test callback failure"); }), /test callback failure/);
  assert.equal(exists, false);
  assert.ok(calls.includes("RELEASE SAVEPOINT node8p_index_trial"));
});
test("plan reports only actually executed index nodes, not dormant fallback plans", () => {
  const plan = summarizeIndexPlan([{ "Execution Time": 3, Plan: {
    "Node Type": "Append", "Actual Rows": 2, "Local Hit Blocks": 7, "Local Read Blocks": 3,
    Plans: [
      { "Node Type": "Index Scan", "Index Name": "used", "Actual Loops": 1 },
      { "Node Type": "Index Scan", "Index Name": "dormant", "Actual Loops": 0 },
    ],
  } }]);
  assert.deepEqual(plan.executedIndexes, ["used"]);
  assert.equal(plan.localBlocks, 10);
  assert.equal(plan.actualRows, 2);
});
