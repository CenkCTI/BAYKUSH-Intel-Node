// The original selectors and insert statements remain the runtime default.
export const RAW_MEASUREMENT_KEYS = [
  "vulnerability.cisa_kev.membership_removals_observed",
  "vulnerability.cisa_kev.catalog_size",
  "exploitation.epss.scored_records",
] as const;
export const LEGACY_CANONICAL_SELECT = `SELECT heads.active_calculation_id,'CANONICAL_RECORD',canonical.id,
              canonical.source_definition_id,calculation.projector_key,'QUEUED'
       FROM canonical_evidence_records canonical
       JOIN source_definitions source ON source.id=canonical.source_definition_id
       CROSS JOIN measurement_definition_heads heads
       JOIN measurement_definitions definition ON definition.id=heads.active_definition_id
       JOIN measurement_calculation_versions calculation ON calculation.id=heads.active_calculation_id
       WHERE source.enabled = true
         AND definition.source_scope ? source.source_key
         AND definition.record_kind_scope ? canonical.record_kind
         AND NOT EXISTS (
           SELECT 1 FROM measurement_projection_jobs existing
           WHERE existing.measurement_calculation_id=heads.active_calculation_id
             AND existing.canonical_record_id=canonical.id
         )
       ORDER BY canonical.created_at,definition.measurement_key
       LIMIT $1`;
export const LEGACY_RAW_SELECT = `SELECT heads.active_calculation_id,'RAW_RECORD',raw.id,
              raw.source_definition_id,calculation.projector_key,'QUEUED'
       FROM raw_source_records raw
       JOIN source_definitions source ON source.id=raw.source_definition_id
       CROSS JOIN measurement_definition_heads heads
       JOIN measurement_definitions definition ON definition.id=heads.active_definition_id
       JOIN measurement_calculation_versions calculation ON calculation.id=heads.active_calculation_id
       WHERE source.enabled = true
         AND definition.source_scope ? source.source_key
         AND definition.measurement_key=ANY($1::text[])
         AND NOT EXISTS (
           SELECT 1 FROM measurement_projection_jobs existing
           WHERE existing.measurement_calculation_id=heads.active_calculation_id
             AND existing.raw_record_id=raw.id
         )
       ORDER BY raw.created_at,definition.measurement_key
       LIMIT $2`;
const LEGACY_CANONICAL_INSERT = `INSERT INTO measurement_projection_jobs(
         measurement_calculation_id,target_kind,canonical_record_id,
         source_definition_id,projector_key,state
       )
       ${LEGACY_CANONICAL_SELECT}
       ON CONFLICT DO NOTHING`;
const LEGACY_RAW_INSERT = `INSERT INTO measurement_projection_jobs(
         measurement_calculation_id,target_kind,raw_record_id,
         source_definition_id,projector_key,state
       )
       ${LEGACY_RAW_SELECT}
       ON CONFLICT DO NOTHING`;

export const PROJECTION_SCOPE_CAP = 64;
export type ProjectionTarget = "canonical" | "raw";
export type ProjectionVariant = "legacy" | "scoped-topk";

const targets = {
  canonical: { table: "canonical_evidence_records", column: "canonical_record_id", kind: "CANONICAL_RECORD", legacy: LEGACY_CANONICAL_SELECT, insert: LEGACY_CANONICAL_INSERT, limit: "$1", whitelist: "", recordScope: true },
  raw: { table: "raw_source_records", column: "raw_record_id", kind: "RAW_RECORD", legacy: LEGACY_RAW_SELECT, insert: LEGACY_RAW_INSERT, limit: "$2", whitelist: "AND definition.measurement_key=ANY($1::text[])", recordScope: false },
} as const;

function selectTarget(target: ProjectionTarget) {
  if (target !== "canonical" && target !== "raw") throw new Error("Unregistered projection target");
  return targets[target];
}

function scopedTopK(target: ProjectionTarget): string {
  const { table, column, kind, limit, whitelist, recordScope } = selectTarget(target);
  const scopeFilter = recordScope ? "AND scoped.record_kind_scope ? input.record_kind" : "";
  const legacyRecordFilter = recordScope ? "AND definition.record_kind_scope ? input.record_kind" : "";
  // A local top K+1 from each eligible source/head pair contains every possible
  // global top K+1 under the internal total order. Final priority remains the
  // legacy (created_at, measurement_key). If the legacy prefix contains a tie
  // or the scope probe overflows, fall back to the full legacy eligibility
  // selection in the SAME statement snapshot. Legacy ties have no specified
  // record-ID order; the candidate does NOT change that ordering contract.
  // The number of buffered finalists is bounded; scanning within a pair is not.
  return `WITH scopes AS MATERIALIZED (
    SELECT source.id AS source_id, heads.active_calculation_id AS calculation_id,
      calculation.projector_key, definition.measurement_key, definition.record_kind_scope,
      heads.measurement_key AS head_key
    FROM measurement_definition_heads heads
    JOIN measurement_definitions definition ON definition.id=heads.active_definition_id
    JOIN measurement_calculation_versions calculation ON calculation.id=heads.active_calculation_id
    JOIN source_definitions source ON source.enabled = true AND definition.source_scope ? source.source_key
    WHERE true ${whitelist}
    LIMIT ${PROJECTION_SCOPE_CAP + 1}
  ), scope_probe AS MATERIALIZED (
    SELECT count(*) > ${PROJECTION_SCOPE_CAP} AS overflow FROM scopes
  ), finalists AS MATERIALIZED (
    SELECT scoped.calculation_id, found.id AS input_id, scoped.source_id, scoped.projector_key,
      found.created_at, scoped.measurement_key, scoped.head_key
    FROM scopes scoped
    CROSS JOIN LATERAL (
      SELECT input.id,input.created_at
      FROM ${table} input
      WHERE input.source_definition_id=scoped.source_id ${scopeFilter}
        AND NOT EXISTS (
          SELECT 1 FROM measurement_projection_jobs existing
          WHERE existing.measurement_calculation_id=scoped.calculation_id AND existing.${column}=input.id
        )
      ORDER BY input.created_at,input.id LIMIT (${limit}::integer + 1)
    ) found
    WHERE NOT (SELECT overflow FROM scope_probe)
    ORDER BY found.created_at,scoped.measurement_key,found.id,scoped.head_key
    LIMIT (${limit}::integer + 1)
  ), guard AS MATERIALIZED (
    SELECT (SELECT overflow FROM scope_probe) OR EXISTS (
      SELECT 1 FROM finalists GROUP BY created_at,measurement_key HAVING count(*) > 1
    ) AS fallback
  ), eligible AS (
    SELECT calculation_id,input_id,source_id,projector_key,created_at,measurement_key
    FROM finalists WHERE NOT (SELECT fallback FROM guard)
    UNION ALL
    SELECT heads.active_calculation_id,input.id,input.source_definition_id,calculation.projector_key,
      input.created_at,definition.measurement_key
    FROM ${table} input
    JOIN source_definitions source ON source.id=input.source_definition_id
    CROSS JOIN measurement_definition_heads heads
    JOIN measurement_definitions definition ON definition.id=heads.active_definition_id
    JOIN measurement_calculation_versions calculation ON calculation.id=heads.active_calculation_id
    WHERE (SELECT fallback FROM guard) AND source.enabled = true
      AND definition.source_scope ? source.source_key
      ${legacyRecordFilter} ${whitelist}
      AND NOT EXISTS (
        SELECT 1 FROM measurement_projection_jobs existing
        WHERE existing.measurement_calculation_id=heads.active_calculation_id AND existing.${column}=input.id
      )
  )
  SELECT calculation_id,'${kind}',input_id,source_id,projector_key,'QUEUED'
  FROM eligible ORDER BY created_at,measurement_key LIMIT ${limit}`;
}

export function projectionCandidateSql(target: ProjectionTarget, variant: ProjectionVariant = "legacy"): string {
  const config = selectTarget(target);
  if (variant === "legacy") return config.legacy;
  if (variant === "scoped-topk") return scopedTopK(target);
  throw new Error("Unregistered projection variant");
}

export function projectionInsertSql(target: ProjectionTarget, variant: ProjectionVariant = "legacy"): string {
  const config = selectTarget(target);
  if (variant === "legacy") return config.insert;
  return `INSERT INTO measurement_projection_jobs(
    measurement_calculation_id,target_kind,${config.column},source_definition_id,projector_key,state
  ) ${projectionCandidateSql(target, variant)} ON CONFLICT DO NOTHING`;
}

export type ProjectionInsertExecutor = (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }>;
// Caller provides the existing transaction. Retain canonical-first shared
// budget using actual committed-at-transaction-end INSERT row counts (not
// candidate counts); conflict behavior, job identity and retry state unchanged.
export async function enqueueProjectionCandidates(query: ProjectionInsertExecutor, limit: number, variant: ProjectionVariant = "legacy"): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new Error("Invalid projection discovery limit");
  const canonicalSql = projectionInsertSql("canonical", variant);
  const rawSql = projectionInsertSql("raw", variant);
  const canonical = await query(canonicalSql, [limit]);
  const remaining = Math.max(0, limit - (canonical.rowCount ?? 0));
  if (remaining === 0) return canonical.rowCount ?? 0;
  const raw = await query(rawSql, [[...RAW_MEASUREMENT_KEYS], remaining]);
  return (canonical.rowCount ?? 0) + (raw.rowCount ?? 0);
}
