# NODE-8P.1 — API connectivity and failure diagnosis

Status: static diagnosis complete; live acceptance blocked. Node base fd440c6611c7104f31eaa45f8f3f25d868f331d0; CIP #111 head 3e280236b8b141468df3e3a80069e305ce65ef0e. PR #54 remains draft. Prior CI was in progress at inspection.

## Verified source findings

- Node src/api/server.ts: GET /v1/health returns a constant success envelope without a database query or authentication. It is liveness, not database readiness. Protected routes enforce credentials, scopes and rate limiting; uncaught handler errors return generic 500.
- src/api/auth.ts: sources:read for /v1/sources and subpaths, techint:read for /v1/techint/*; legacy credentials grant both, not ops:read. Do not change credentials.
- CIP src/lib/baykush-node/config.ts: production requires HTTPS non-localhost origin, explicit BAYKUSH_NODE_TIMEOUT_MS (1000–30000), token length 32–4096. The 9000 ms fallback is NOT the verified production timeout. Invalid config maps to NOT_CONFIGURED.
- client.ts: two attempts for transport exceptions and 502/503/504; each attempt has its own abort timer. HTTP 401/403/429/400/404 have distinct error classes; other non-2xx map to REMOTE_ERROR; successful malformed response maps to INVALID_RESPONSE. Transport exceptions after retries map to UNAVAILABLE. Body parsing errors are swallowed and can instead yield INVALID_RESPONSE. SQL timeout alone is not proof of UNAVAILABLE: Node may return HTTP 500 first. No blanket timeout increase.
- queries.ts: sources cached 3600s, source status 20s, measurement batches of eight with Promise.all, comparisons fan out via Promise.allSettled. One failed measurement batch can reject the set. Cached success is not a fresh connectivity test.
- deploy/production/scripts/smoke-test.sh checks external HTTPS health and authenticated sources, not status windows or CIP schema. Existing smoke credential may differ from CIP credential.

## Live test matrix (not executed)

Use the existing authorized operator context. Confirm actual local API origin and external HTTPS origin without exposing them in public artifacts. Run sequential GETs, no load test. Anchor one UTC end timestamp and derive identical 24h/7d/30d from values. For each origin test /v1/health without auth, /v1/sources without auth (expected 401), /v1/sources with existing authorized read credential, /v1/sources/status?from=...&to=... for each window with same credential. Record HTTP status, DNS/connect/TLS/TTFB/total timing, curl exit code and safe schema pass/fail only. Use existing credential via stdin header (as in smoke-test.sh), never shell tracing, verbose curl, command-line token, full headers or response payload in reports. Keep any temporary response files private and remove after validation. Use CIP schemas at pinned SHA for actual schema validation in authorized environment; do not treat JSON parsing as schema acceptance. Repeat from actual CIP preview and production server contexts using existing environment configuration, reporting only presence/validity and effective timeout, not values of credentials or origins. Do not change environment variables or deploy diagnostics without approval.

Interpretation: local success/external failure suggests transport/TLS/Funnel path; 401 credential mismatch; 403 scope; 429 rate limiting; local and external slow protected reads suggest backend contention (correlate with DB waits); 2xx invalid schema indicates contract mismatch; external success but CIP failure requires environment/network/cache/client diagnosis. These are hypotheses until measured.

## Gate

GitHub connector cannot execute on the production host or the existing CIP server context. No live endpoint results, effective timeout, schema pass, or root cause are asserted. Operator must provide sanitized matrix or authorized read-only execution context. No runtime, workflow, migration, deployment, credential or CIP changes. Existing PR CI is the only automated validation triggered by this documentation commit. Do not advance to 8P.2 until live evidence is reviewed or operator explicitly accepts deferral.
