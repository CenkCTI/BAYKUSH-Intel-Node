# NODE-8P.6D — Controlled Concurrency and Backpressure

Discovery now exposes `NODE8P_DISCOVERY_STAGE_CONCURRENCY`, bounded to 1–4 and defaulting to 1. Stages are scheduled in bounded groups; each stage remains independently isolated and each batch retains its existing queue/process limits. This provides explicit backpressure and a measurable contention knob without unbounded parallelism.

Production Compose keeps the default at 1. No queue size, lease duration, retry budget, migration application, deployment, merge or deletion is changed.
