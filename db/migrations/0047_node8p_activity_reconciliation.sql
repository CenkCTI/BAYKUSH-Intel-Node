-- Staged durable Activity reconciliation. Normal worker remains legacy.
CREATE TABLE public.entity_activity_reconciliation (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  policy_revision_id uuid NOT NULL REFERENCES public.node7_derivation_policy_revisions(id),
  capability_sha256 char(64) NOT NULL CHECK (capability_sha256 ~ '^[0-9a-f]{64}$'),
  cursor_revision_id uuid,
  complete boolean NOT NULL DEFAULT false,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.entity_activity_reconciliation FROM PUBLIC;
GRANT SELECT, INSERT (singleton,policy_revision_id,capability_sha256),
  UPDATE (policy_revision_id,capability_sha256,cursor_revision_id,complete,generation,updated_at)
  ON public.entity_activity_reconciliation TO baykush_projection;
