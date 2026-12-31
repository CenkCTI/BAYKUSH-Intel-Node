# NODE-8P.7 — Storage Amplification Report

Added a guarded, read-only storage report that separates estimated rows, heap bytes, index bytes and other relation bytes for the main evidence/projection relations. It also reports duplicate input fingerprints as a no-op recomputation indicator without deleting or rewriting any row.

The command requires `NODE8P_STORAGE_REPORT_CONFIRMED=true` and an explicit `DATABASE_URL`, runs in a read-only transaction with a five-second statement timeout, and rolls back before closing. Retention, partitioning, archive and deletion remain unimplemented and require separate authorization.
