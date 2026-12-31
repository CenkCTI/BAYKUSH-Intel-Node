// Fixed query catalog. The exact legacy statements remain the runtime default
// until parity and representative restored-data performance evidence are accepted.
export const LEGACY_COMPOSITION_CANDIDATES_SQL = `SELECT revision.id AS activity_revision_id,revision.entity_type,revision.entity_key,
            revision.resolution,revision.bucket_start,revision.bucket_end,
            policy.current_revision_id AS policy_revision_id
     FROM entity_activity_bucket_heads head
     JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
     JOIN node7_entity_capabilities capability
       ON capability.entity_type=revision.entity_type AND capability.composition_enabled=true
     JOIN node7_derivation_policy_heads policy ON policy.policy_key='DISCOVERY'
     WHERE NOT EXISTS (
       SELECT 1 FROM discovery_activity_projection_receipts receipt
       WHERE receipt.activity_bucket_revision_id=revision.id
         AND receipt.policy_revision_id=policy.current_revision_id
     )
     ORDER BY revision.calculated_at,revision.id LIMIT $1`;
export const LEGACY_CONVERGENCE_CANDIDATES_SQL = `SELECT revision.id AS activity_revision_id,revision.entity_type,revision.entity_key,
            revision.resolution,revision.bucket_start,revision.bucket_end,
            policy.current_revision_id AS policy_revision_id
     FROM entity_activity_bucket_heads head
     JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
     JOIN node7_derivation_policy_heads policy ON policy.policy_key='CONVERGENCE'
     WHERE NOT EXISTS (
       SELECT 1 FROM convergence_projection_receipts receipt
       WHERE receipt.activity_bucket_revision_id=revision.id
         AND receipt.policy_revision_id=policy.current_revision_id
     )
     ORDER BY revision.calculated_at,revision.id
     LIMIT $1`;

export const ACTIVITY_CANDIDATE_PROBE_CAP = 4096;
export type ActivityCandidateKind = "composition" | "convergence";
export type ActivityCandidateVariant = "legacy" | "bounded-receipts";
const catalog = {
  composition: { policy: "DISCOVERY", receiptTable: "discovery_activity_projection_receipts", requireComposition: true, legacy: LEGACY_COMPOSITION_CANDIDATES_SQL },
  convergence: { policy: "CONVERGENCE", receiptTable: "convergence_projection_receipts", requireComposition: false, legacy: LEGACY_CONVERGENCE_CANDIDATES_SQL },
} as const;

// Below the probe cap we can prove that the entire unreceipted head population
// was examined; only those head IDs need revision lookup, capability filtering,
// and ordering. The cap+1 overflow branch runs the exact unbounded legacy
// eligibility test in the SAME statement snapshot. It never limits before sort.
// An ineligible head may force fallback earlier; it cannot change the results.
function boundedQuery(kind: ActivityCandidateKind): string {
  const { policy, receiptTable, requireComposition } = catalog[kind];
  const capability = requireComposition
    ? "JOIN node7_entity_capabilities capability ON capability.entity_type=revision.entity_type AND capability.composition_enabled=true"
    : "";
  // Identifiers and policy literals come solely from this static catalog.
  return `WITH unreceipted AS MATERIALIZED (
    SELECT head.current_revision_id AS revision_id, policy.current_revision_id AS policy_revision_id
    FROM entity_activity_bucket_heads head
    JOIN node7_derivation_policy_heads policy ON policy.policy_key='${policy}'
    WHERE NOT EXISTS (
      SELECT 1 FROM ${receiptTable} receipt
      WHERE receipt.activity_bucket_revision_id=head.current_revision_id
        AND receipt.policy_revision_id=policy.current_revision_id
    )
    LIMIT ${ACTIVITY_CANDIDATE_PROBE_CAP + 1}
  ), probe AS MATERIALIZED (
    SELECT count(*) > ${ACTIVITY_CANDIDATE_PROBE_CAP} AS overflow FROM unreceipted
  ), candidates AS (
    SELECT revision.id AS activity_revision_id,revision.entity_type,revision.entity_key,
      revision.resolution,revision.bucket_start,revision.bucket_end,
      pending.policy_revision_id,revision.calculated_at
    FROM unreceipted pending
    JOIN entity_activity_bucket_revisions revision ON revision.id=pending.revision_id
    ${capability}
    WHERE NOT (SELECT overflow FROM probe)
    UNION ALL
    SELECT revision.id AS activity_revision_id,revision.entity_type,revision.entity_key,
      revision.resolution,revision.bucket_start,revision.bucket_end,
      policy.current_revision_id AS policy_revision_id,revision.calculated_at
    FROM entity_activity_bucket_heads head
    JOIN entity_activity_bucket_revisions revision ON revision.id=head.current_revision_id
    ${capability}
    JOIN node7_derivation_policy_heads policy ON policy.policy_key='${policy}'
    WHERE (SELECT overflow FROM probe)
      AND NOT EXISTS (
        SELECT 1 FROM ${receiptTable} receipt
        WHERE receipt.activity_bucket_revision_id=revision.id
          AND receipt.policy_revision_id=policy.current_revision_id
      )
  )
  SELECT activity_revision_id,entity_type,entity_key,resolution,bucket_start,bucket_end,policy_revision_id
  FROM candidates ORDER BY calculated_at,activity_revision_id LIMIT $1`;
}

export function activityCandidateSql(kind: ActivityCandidateKind, variant: ActivityCandidateVariant = "legacy"): string {
  if (kind !== "composition" && kind !== "convergence") throw new Error("Unregistered activity candidate query");
  if (variant === "legacy") return catalog[kind].legacy;
  if (variant === "bounded-receipts") return boundedQuery(kind);
  throw new Error("Unregistered activity candidate query variant");
}
