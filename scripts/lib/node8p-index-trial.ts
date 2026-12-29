import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { candidateIndex, FAMILY_TABLES, type IndexCandidateId, type IndexFamily } from "./node8p-index-catalog.js";

export type TrialQuery = (sql: string, values?: unknown[]) => Promise<readonly Record<string, unknown>[]>;

export async function assertTemporaryTables(query: TrialQuery, family: IndexFamily) {
  for (const table of FAMILY_TABLES[family]) {
    const row = (await query(`SELECT rel.relname,rel.relpersistence,rel.relnamespace=pg_my_temp_schema() AS own_temp
      FROM pg_class rel WHERE rel.oid=to_regclass('pg_temp.'||$1)`, [table]))[0];
    assert.ok(row?.relname === table && row.relpersistence === "t" && row.own_temp === true, "Required session temp relation missing");
  }
}

async function assertAbsent(query: TrialQuery, name: string) {
  const row = (await query("SELECT to_regclass('pg_temp.'||$1) IS NULL AS absent", [name]))[0];
  assert.equal(row?.absent, true, "Index trial name must be absent");
}

export async function withTemporaryIndex<T>(query: TrialQuery, id: IndexCandidateId, trial: () => Promise<T>) {
  const spec = candidateIndex(id);
  await assertTemporaryTables(query, spec.family);
  await assertAbsent(query, spec.name);
  await query("SAVEPOINT node8p_index_trial");
  try {
    const started = performance.now();
    await query(spec.ddl);
    const buildMs = performance.now() - started;
    const meta = (await query(`SELECT pg_relation_size(i.indexrelid)::text AS bytes,i.indisvalid,i.indisready
      FROM pg_index i JOIN pg_class rel ON rel.oid=i.indrelid
      WHERE i.indexrelid=to_regclass('pg_temp.'||$1) AND i.indrelid=to_regclass('pg_temp.'||$2)
        AND rel.relpersistence='t' AND rel.relnamespace=pg_my_temp_schema()`, [spec.name, spec.table]))[0];
    assert.ok(meta?.indisvalid === true && meta.indisready === true && typeof meta.bytes === "string" && /^[0-9]+$/u.test(meta.bytes),
      "Index is not valid and ready on expected temp table");
    return { candidate: id, index: spec.name, table: spec.table, buildMs, indexBytes: meta.bytes, result: await trial() };
  } finally {
    await query("ROLLBACK TO SAVEPOINT node8p_index_trial");
    await query("RELEASE SAVEPOINT node8p_index_trial");
    await assertAbsent(query, spec.name);
  }
}
