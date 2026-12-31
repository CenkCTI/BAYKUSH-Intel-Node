# NODE-8P.5F — Discovery Policy Reconciliation Acceptance

5F centralizes bounded policy activation for novelty, composition and geography. One transaction reads each active policy head and advances the subtype cursors together; each reconciliation still preserves its own capability/provider gate and generation. Policy or capability/provider signature changes reset the affected cursor to the beginning, while completed unchanged generations are no-ops.

The legacy paths and all incremental flags remain disabled by default. This phase adds no production activation, migration application, deployment, merge or data deletion.
