-- Staged revision handoff only. Calculation cursor and producers follow separately.
CREATE TABLE public.entity_novelty_outbox (
  entity_history_revision_id uuid PRIMARY KEY REFERENCES public.entity_history_revisions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT novelty_outbox_processed_order CHECK (processed_at IS NULL OR processed_at >= created_at)
);
CREATE INDEX entity_novelty_outbox_pending_idx
  ON public.entity_novelty_outbox(created_at, entity_history_revision_id)
  WHERE processed_at IS NULL;
REVOKE ALL ON public.entity_novelty_outbox FROM PUBLIC;
GRANT SELECT, INSERT (entity_history_revision_id), UPDATE (processed_at)
  ON public.entity_novelty_outbox TO baykush_projection;
-- No DELETE, historical backfill, trigger, or runtime activation.
