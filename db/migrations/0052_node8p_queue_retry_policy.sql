-- NODE-8P.6B bounded retry policy for NODE-7 projection jobs.
ALTER TABLE public.node7_projection_jobs
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5
  CHECK (max_attempts BETWEEN 1 AND 20);
