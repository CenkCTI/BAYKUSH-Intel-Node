# NODE-8P.4C.4 — Novelty writer audit

Inspected src/measurement/entities/runtime.ts, entities/novelty.ts and measurement/registry.ts on the feature branch.

- History runtime selects latest immutable revision by entity identity/revision number. When observations disappear it retracts prior novelty fact and deletes the current history head; preserve this behavior. When first-source measurement mapping changes it retracts the previous novelty fact. New history revision and current-head upsert use the caller's transaction.
- Novelty selects current heads, joins immutable revision and first source, left joins active calculation heads, excludes receipts keyed by history revision and calculation. ThreatFox IP/DOMAIN/URL/HASH and MalwareBazaar sha256 HASH eligibility must remain exact. Missing calculation can occupy candidate slots. Fact input provenance and receipt writes must remain transactional.
- Registry validates immutable definition/calculation hashes and upserts active heads on every sync. A future activation event must distinguish actual active calculation changes from unchanged startup upserts. New calculation needs historical reconciliation even without new entity events.

Proposed next design: bounded revision event handoff and independent durable per-calculation reconciliation cursor. No historical deletion or receipt rewrite. Revalidate current history head and active calculation inside processing transaction; establish locking order with history writers and registry before implementation. Stale/retracted heads must not resurrect facts. Cursor must handle concurrent revision changes, activation replay, rollback, and older existing receipts; retain legacy reconciliation until parity and cutover acceptance. No implementation or migration in this audit.

Open: alternate writers and actual role grants not exhaustively verified; concurrency protocol, same-source reactivation, cursor ordering and benchmark remain pending. Coverage role/reopening acceptance remains open separately.
