import assert from "node:assert/strict";
import { test } from "vitest";
import { enqueueCanonicalIdentities, INCREMENTAL_CANONICAL_INSERT, MAX_CANONICAL_ENQUEUE_IDS } from "../src/measurement/projection/incremental-canonical.js";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
test("canonical enqueue uses bounded parameterized identities and existing conflict semantics", async () => {
  const count = await enqueueCanonicalIdentities(async (sql, values) => {
    assert.equal(sql, INCREMENTAL_CANONICAL_INSERT);
    assert.deepEqual(values, [[id]]);
    assert.match(sql, /canonical.id=ANY\(\$1::uuid\[\]\)/);
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    assert.match(sql, /source.enabled=true/);
    assert.match(sql, /definition.record_kind_scope/);
    return { rowCount: 2 };
  }, [id, id.toUpperCase()]);
  assert.equal(count, 2);
});
test("empty, malformed and oversized batches never execute SQL", async () => {
  const query = async () => { throw new Error("unexpected query"); };
  assert.equal(await enqueueCanonicalIdentities(query, []), 0);
  await assert.rejects(enqueueCanonicalIdentities(query, ["invalid"]), /Invalid canonical identity/);
  await assert.rejects(enqueueCanonicalIdentities(query, Array(MAX_CANONICAL_ENQUEUE_IDS + 1).fill(id)), /exceeds bound/);
});
