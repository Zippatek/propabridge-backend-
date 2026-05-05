-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 003 — Seed demo agency for development/testing
-- ─────────────────────────────────────────────────────────────────────────────
-- Creates a demo agency if none exists. Password hash is bcrypt($12) of
-- 'demo123456'. Idempotent — skips if the email already exists.
-- ─────────────────────────────────────────────────────────────────────────────

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM agencies WHERE LOWER(email) = 'demo@propabridge.com') THEN
        INSERT INTO agencies (name, email, password_hash, commission_rate, phone, address, onboarded_by, status)
        VALUES (
            'Demo Realty Agency',
            'demo@propabridge.com',
            '$2b$12$r9N3bOARx.FL3VJJ/kBPkuoVaiQaHrL/CjmilgMpuapXZ.PgeCe3m',
            0.05,
            '+2348000000001',
            '123 Demo Street, Wuse 2, Abuja',
            'seed_migration',
            'active'
        );
    END IF;
END $$;
