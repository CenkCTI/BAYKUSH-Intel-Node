// Shared by the real reconciliation consumer and isolated keyset-plan acceptance.
// A single entity type plus an explicit exclusive key bound enables a seek
// in the (entity_type, entity_key) primary key. Avoid broad IN/OR predicates.
const HEADS_PREFIX = `
  SELECT h.entity_type,h.entity_key
  FROM entity_history_heads h JOIN source_definitions s ON s.id=h.first_source_definition_id
  WHERE h.entity_type=$1 AND s.source_key=$2
    AND ($2<>'MALWAREBAZAAR' OR h.entity_key LIKE 'sha256:%')`;
const HEADS_SUFFIX = ` ORDER BY h.entity_key LIMIT $3 FOR UPDATE OF h`;
export const NOVELTY_RECONCILIATION_HEADS_FIRST_SQL = HEADS_PREFIX + HEADS_SUFFIX;
export const NOVELTY_RECONCILIATION_HEADS_AFTER_SQL = HEADS_PREFIX + " AND h.entity_key>$4" + HEADS_SUFFIX;
