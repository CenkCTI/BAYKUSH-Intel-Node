import assert from "node:assert/strict";
import { test } from "vitest";
import { ACTIVITY_CANDIDATE_PROBE_CAP, activityCandidateSql, LEGACY_COMPOSITION_CANDIDATES_SQL, LEGACY_CONVERGENCE_CANDIDATES_SQL, type ActivityCandidateKind, type ActivityCandidateVariant } from "../src/discovery/activity-candidate-sql.js";

test("worker default remains its exact legacy SELECT", () => {
  assert.equal(activityCandidateSql("composition"), LEGACY_COMPOSITION_CANDIDATES_SQL);
  assert.equal(activityCandidateSql("convergence"), LEGACY_CONVERGENCE_CANDIDATES_SQL);
  assert.ok(LEGACY_COMPOSITION_CANDIDATES_SQL.includes("capability.composition_enabled=true"));
  assert.ok(!LEGACY_CONVERGENCE_CANDIDATES_SQL.includes("composition_enabled"));
});
test("bounded probe uses receipt identity and fallback in one statement, with final legacy order", () => {
  for (const kind of ["composition", "convergence"] as const) {
    const query = activityCandidateSql(kind, "bounded-receipts");
    assert.ok(query.includes("WITH unreceipted AS MATERIALIZED"));
    assert.ok(query.includes("receipt.activity_bucket_revision_id=head.current_revision_id"));
    assert.ok(query.includes("LIMIT " + (ACTIVITY_CANDIDATE_PROBE_CAP + 1)));
    assert.ok(query.includes("count(*) > " + ACTIVITY_CANDIDATE_PROBE_CAP));
    assert.ok(query.includes("WHERE NOT (SELECT overflow FROM probe)"));
    assert.ok(query.includes("WHERE (SELECT overflow FROM probe)"));
    assert.ok(query.includes("receipt.activity_bucket_revision_id=revision.id"));
    assert.match(query, /ORDER BY calculated_at,activity_revision_id LIMIT \$1$/u);
    assert.ok(!/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/u.test(query));
  }
});
test("fixed catalog rejects arbitrary identifiers and variants without constructing SQL", () => {
  assert.throws(() => activityCandidateSql("not-a-query" as ActivityCandidateKind));
  assert.throws(() => activityCandidateSql("composition", "not-a-variant" as ActivityCandidateVariant));
});
