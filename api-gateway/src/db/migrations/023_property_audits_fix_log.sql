-- Audit auto-fix history (optional JSON array appended by admin autofix)
ALTER TABLE property_audits
    ADD COLUMN IF NOT EXISTS fix_log JSONB DEFAULT '[]'::jsonb;
