-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 019 — Property text metadata for AI rewrite + embedding-friendly
--                 search keywords and one-line summary.
-- ─────────────────────────────────────────────────────────────────────────────
-- Idempotent. Safe to re-run.

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS search_keywords TEXT[] DEFAULT '{}'::text[],
    ADD COLUMN IF NOT EXISTS summary         TEXT;

CREATE INDEX IF NOT EXISTS idx_properties_search_keywords
    ON properties USING GIN (search_keywords);
