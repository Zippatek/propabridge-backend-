-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 031 — Contact Messages (Feedback Inbox)
-- ─────────────────────────────────────────────────────────────────────────────
-- Creates the `contact_messages` table backing the consumer site Contact Form
-- and the /admin/feedback management screens in propabridge-dashboard.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contact_messages (
    id VARCHAR(255) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    phone VARCHAR(255),
    email VARCHAR(255) NOT NULL,
    message TEXT NOT NULL,
    status VARCHAR(50) NOT NULL DEFAULT 'unread',
    source VARCHAR(50) NOT NULL DEFAULT 'contact_form',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_contact_messages_status ON contact_messages (status);
CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at ON contact_messages (created_at DESC);
