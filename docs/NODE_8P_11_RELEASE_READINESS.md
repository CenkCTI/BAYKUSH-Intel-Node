# NODE-8P.11 — Release Readiness Preflight

Added `node8p:release-preflight`, a non-deploying gate that checks:

- `BAYKUSH_NODE_IMAGE` is digest-pinned;
- production Compose and deploy scripts exist;
- preflight, encrypted-backup, smoke and migration gate files are present;
- the report explicitly records that no production action or merge was performed.

The command requires `NODE8P_RELEASE_PREFLIGHT_CONFIRMED=true`. It never invokes Docker, migrations, backup, smoke tests or deployment. Actual release remains blocked until explicit operator authorization.
