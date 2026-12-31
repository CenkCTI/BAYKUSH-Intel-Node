# NODE-8P.8 — Small-host Resource Budget Report

Added a guarded read-only resource report for effective PostgreSQL memory/parallel/connection settings, transaction/block/temp pressure counters and estimated rows for high-cost relations. Optional operator-provided host/PostgreSQL memory budgets are included only when explicitly supplied; the tool never infers or changes them.

The report runs in a read-only transaction with a five-second timeout. It does not tune PostgreSQL, alter container limits, run load, or apply production changes.
