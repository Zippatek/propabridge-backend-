-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 021 — Retire compatibility VIEW `listings`
-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 014 created a read-only VIEW `listings` over `properties` so any
-- legacy caller still issuing `SELECT … FROM listings` would keep working.
-- All call sites (api-gateway, fraud-service, ADK, web, dashboard) now query
-- `properties` directly. Drop the view so future code is forced onto the
-- canonical table and we don't accumulate dual-name drift.
--
-- Idempotent (IF EXISTS). CASCADE handles any dependent views safely.
-- ─────────────────────────────────────────────────────────────────────────────

DROP VIEW IF EXISTS listings CASCADE;
