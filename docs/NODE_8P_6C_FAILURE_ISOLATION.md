# NODE-8P.6C — Failure Isolation and Graceful Shutdown

The Discovery worker now isolates Activity, Convergence, Discovery and Geography stage failures: a failed stage is recorded and the remaining stages continue in the same loop. SIGINT/SIGTERM requests a drain, prevents new loop iterations, waits up to 30 seconds for the current batch, closes the pool and exits.

No queue truth, receipt, retry budget, migration application, deployment or merge behavior is changed by shutdown handling.
