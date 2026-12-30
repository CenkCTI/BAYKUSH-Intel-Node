-- Schema only: activation and reconciliation worker follow separately.
CREATE TABLE public.novelty_calculation_reconciliation (
  measurement_calculation_id uuid PRIMARY KEY REFERENCES public.measurement_calculation_versions(id),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','RUNNING','COMPLETE')),
  cursor_entity_type text,
  cursor_entity_key text,
  activation_generation bigint NOT NULL DEFAULT 1 CHECK (activation_generation > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT novelty_cursor_pair CHECK ((cursor_entity_type IS NULL) = (cursor_entity_key IS NULL)),
  CONSTRAINT novelty_completion_state CHECK ((state = 'COMPLETE') = (completed_at IS NOT NULL))
);
CREATE INDEX novelty_reconciliation_pending_idx
  ON public.novelty_calculation_reconciliation(updated_at, measurement_calculation_id)
  WHERE state IN ('PENDING','RUNNING');
REVOKE ALL ON public.novelty_calculation_reconciliation FROM PUBLIC;
GRANT SELECT, INSERT (measurement_calculation_id), UPDATE (state, cursor_entity_type, cursor_entity_key, activation_generation, updated_at, completed_at)
  ON public.novelty_calculation_reconciliation TO baykush_projection;
-- No historical backfill, deletion, or runtime activation.
