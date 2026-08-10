-- 028_add_source_to_audits.sql
ALTER TABLE property_audits ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'rule';
UPDATE property_audits SET source = 'ai' WHERE issue_type IN ('contradiction', 'suspicious_value', 'ai_anomaly');
