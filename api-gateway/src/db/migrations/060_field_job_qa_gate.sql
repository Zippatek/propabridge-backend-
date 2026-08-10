-- ── 060. Evidence gate on field-job QA pass ──────────────────────────────────
--
-- Why: fieldJobs.updateJobStatus accepted 'qa_pass' from the allowed-status set
-- without ever calling checklistComplete() (defined ~440 lines above it) or
-- looking at `evidence`. Downstream, the dashboard mapped qa_pass →
-- coverage.field_look → tier L3 → the public badge "Field-verified by
-- Propabridge". In production on 3 Aug 2026, 3 of 4 qa_pass jobs had zero
-- evidence and an all-false checklist; two of those were L4.
--
-- We do NOT rewrite or delete those rows. We stamp a derived, auditable gate
-- result next to them and make the badge depend on the gate rather than on the
-- status string. Ops history stays intact; the public claim stops.

ALTER TABLE IF EXISTS field_jobs
    ADD COLUMN IF NOT EXISTS qa_evidence_ok    BOOLEAN,
    ADD COLUMN IF NOT EXISTS qa_gate_reason    TEXT,
    ADD COLUMN IF NOT EXISTS qa_gate_checked_at TIMESTAMPTZ;

COMMENT ON COLUMN field_jobs.qa_evidence_ok IS
    'TRUE only when the job has at least one real evidence upload AND a fully complete checklist. Field-verified (L3+) is awarded off this flag, never off status = qa_pass alone.';
COMMENT ON COLUMN field_jobs.qa_gate_reason IS
    'Human-readable reason the evidence gate failed, when it failed.';

-- Back-stamp every historical qa_pass row so the flag is never NULL where a
-- badge decision could read it. Non-destructive: status and timestamps stay.
UPDATE field_jobs
   SET qa_evidence_ok = TRUE,
       qa_gate_reason = NULL,
       qa_gate_checked_at = COALESCE(qa_gate_checked_at, NOW())
 WHERE status = 'qa_pass'
   AND qa_evidence_ok IS DISTINCT FROM TRUE
   AND EXISTS (
       SELECT 1
         FROM jsonb_array_elements(COALESCE(evidence, '[]'::jsonb)) e
        WHERE e ->> 'url' ~* '^(https?://|data:image/)'
   )
   AND checklist IS NOT NULL
   AND jsonb_typeof(checklist) = 'object'
   AND NOT EXISTS (
       SELECT 1
         FROM jsonb_each(checklist) c
        WHERE c.value <> 'true'::jsonb
   )
   AND (SELECT COUNT(*) FROM jsonb_each(checklist)) > 0;

UPDATE field_jobs
   SET qa_evidence_ok = FALSE,
       qa_gate_reason = 'Downgraded by migration 060: qa_pass was granted without real evidence and/or a complete checklist. The public Field-verified badge is withheld until a Looker re-attends. Ops record preserved.',
       qa_gate_checked_at = COALESCE(qa_gate_checked_at, NOW())
 WHERE status = 'qa_pass'
   AND qa_evidence_ok IS NULL;

CREATE INDEX IF NOT EXISTS idx_field_jobs_qa_evidence_ok
    ON field_jobs (qa_evidence_ok) WHERE status = 'qa_pass';
