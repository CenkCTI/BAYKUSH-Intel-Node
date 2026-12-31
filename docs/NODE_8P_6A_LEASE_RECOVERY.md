# NODE-8P.6A — Lease Recovery Acceptance

All NODE-7 claimers now accept QUEUED/FAILED jobs and RUNNING jobs whose lease has expired, under the same row-lock and SKIP LOCKED boundary. Measurement projection and coverage claimers already had equivalent expired-lease handling; this phase aligns Activity, Convergence, Discovery and Geography.

Acceptance marks representative Activity, Convergence and Discovery jobs as stale RUNNING leases and proves they are reclaimed once, with receipts preserved. The change does not alter lease duration, retry budget, backoff, merge, deployment or production migration state.
