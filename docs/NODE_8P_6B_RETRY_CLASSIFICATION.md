# NODE-8P.6B — Transaction Failure and Retry Classification

NODE-7 projection failures now classify transient database/provider failures separately from deterministic terminal failures. Retryable failures use bounded exponential backoff (5s to 300s); deterministic failures or exhausted attempts become CANCELLED with a terminal failure code. The projection transaction rolls back before the failure state is recorded, so no partial receipt/head truth survives a failed attempt.

The default maximum is five attempts and is bounded by the schema constraint. No deployment, production migration application, merge or data deletion is performed by this phase.
