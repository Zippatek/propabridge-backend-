-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 015 — Drop `listings_legacy_014` after reconciliation (014)
-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 014 renamed the legacy base table to `listings_legacy_014` and
-- recreated VIEW `listings` as `SELECT … FROM properties`. Nothing should
-- reference the legacy table; dropping it removes duplicate storage.
--
-- Idempotent: DROP TABLE IF EXISTS.
-- ─────────────────────────────────────────────────────────────────────────────

DROP TABLE IF EXISTS listings_legacy_014 CASCADE;
