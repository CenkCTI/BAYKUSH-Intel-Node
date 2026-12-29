// Experiment-only recipes. NOT migrations, not runtime indexes.
// pg_temp qualification makes permanent table creation impossible through this catalog.
export const INDEX_CANDIDATES = {
  activity_order: {
    family: "activity", target: "activity", table: "entity_activity_bucket_revisions", name: "node8p_trial_activity_order",
    ddl: "CREATE INDEX node8p_trial_activity_order ON pg_temp.entity_activity_bucket_revisions (calculated_at,id)",
    probeKey: "entity_key",
  },
  canonical_global: {
    family: "measurement", target: "canonical", table: "canonical_evidence_records", name: "node8p_trial_canonical_global",
    ddl: "CREATE INDEX node8p_trial_canonical_global ON pg_temp.canonical_evidence_records (created_at,id)",
    probeKey: "canonical_key",
  },
  raw_global: {
    family: "measurement", target: "raw", table: "raw_source_records", name: "node8p_trial_raw_global",
    ddl: "CREATE INDEX node8p_trial_raw_global ON pg_temp.raw_source_records (created_at,id)",
    probeKey: "source_record_id",
  },
  canonical_source_order: {
    family: "measurement", target: "canonical", table: "canonical_evidence_records", name: "node8p_trial_canonical_source_order",
    ddl: "CREATE INDEX node8p_trial_canonical_source_order ON pg_temp.canonical_evidence_records (source_definition_id,created_at,id) INCLUDE (record_kind)",
    probeKey: "canonical_key",
  },
  raw_source_order: {
    family: "measurement", target: "raw", table: "raw_source_records", name: "node8p_trial_raw_source_order",
    ddl: "CREATE INDEX node8p_trial_raw_source_order ON pg_temp.raw_source_records (source_definition_id,created_at,id)",
    probeKey: "source_record_id",
  },
} as const;

export type IndexCandidateId = keyof typeof INDEX_CANDIDATES;
export type IndexFamily = "activity" | "measurement";
export const FAMILY_TABLES = {
  activity: ["entity_activity_bucket_revisions", "entity_activity_bucket_heads", "node7_entity_capabilities",
    "node7_derivation_policy_heads", "discovery_activity_projection_receipts", "convergence_projection_receipts"],
  measurement: ["source_definitions", "raw_source_records", "canonical_evidence_records", "measurement_definitions",
    "measurement_calculation_versions", "measurement_definition_heads", "measurement_projection_jobs"],
} as const;

export function candidateIndex(id: IndexCandidateId) {
  if (!Object.hasOwn(INDEX_CANDIDATES, id)) throw new Error("Unregistered index candidate");
  return INDEX_CANDIDATES[id];
}

export function candidatesFor(family: IndexFamily): IndexCandidateId[] {
  return (Object.keys(INDEX_CANDIDATES) as IndexCandidateId[]).filter((id) => INDEX_CANDIDATES[id].family === family);
}
export function indexFixtureEnabled(mode: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const enabled = env.NODE8P_SQL_INDEX_FIXTURE_CONFIRMED === "true";
  if (enabled && (mode !== "fixture" || env.NODE8P_SQL_FIXTURE_CONFIRMED !== "true")) {
    throw new Error("Index experiments require explicit temporary fixture mode");
  }
  return enabled;
}

export const WRITE_PROBE_ROWS = 128;
// Copy synthetic rows and replace only identity columns, targeting pg_temp
// explicitly. Caller rolls back each probe. JSON conversion is common overhead
// in both arms, so this is not isolated index maintenance cost or a WAL test.
export function temporaryWriteProbeSql(id: IndexCandidateId): string {
  const { table, probeKey } = candidateIndex(id);
  return `INSERT INTO pg_temp.${table}
    SELECT (jsonb_populate_record(NULL::pg_temp.${table}, to_jsonb(seed) ||
      jsonb_build_object('id',md5('node8p-index-probe:'||seed.id::text)::uuid,
        '${probeKey}','node8p-index-probe:'||seed.id::text))).*
    FROM (SELECT * FROM pg_temp.${table} ORDER BY id LIMIT ${WRITE_PROBE_ROWS}) seed
    RETURNING id`;
}
