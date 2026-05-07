-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 020 — AI Data-Quality Auditor results.
-- ─────────────────────────────────────────────────────────────────────────────
-- One row per (property × audit run). `issues` is the structured list of
-- findings (rule + AI). Idempotent.

CREATE TABLE IF NOT EXISTS property_audits (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    property_id TEXT NOT NULL,
    issues      JSONB NOT NULL DEFAULT '[]'::jsonb,
    severity    TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_property_audits_property_id ON property_audits (property_id);
CREATE INDEX IF NOT EXISTS idx_property_audits_created_at  ON property_audits (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_property_audits_severity    ON property_audits (severity);
