// Shared by the real reconciliation consumer and isolated keyset-plan acceptance.
export const NOVELTY_RECONCILIATION_HEADS_SQL = `
    SELECT h.entity_type,h.entity_key
    FROM entity_history_heads h JOIN source_definitions s ON s.id=h.first_source_definition_id
    WHERE ($1::text IS NULL OR (h.entity_type,h.entity_key)>($1::text,$2::text))
      AND (($4='ioc.threatfox.first_seen_indicators' AND s.source_key='THREATFOX' AND h.entity_type IN ('IP','DOMAIN','URL','HASH'))
      OR ($4='malware.malwarebazaar.first_seen_hashes' AND s.source_key='MALWAREBAZAAR' AND h.entity_type='HASH' AND h.entity_key LIKE 'sha256:%'))
    ORDER BY h.entity_type,h.entity_key LIMIT $3 FOR UPDATE OF h`;
