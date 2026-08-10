-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 006 — Blogs
-- ─────────────────────────────────────────────────────────────────────────────
-- Creates the `blogs` table backing the consumer site Blog section and the
-- /admin/blogs management screens in propabridge-dashboard.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS blogs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug          VARCHAR UNIQUE NOT NULL,
    title         VARCHAR NOT NULL,
    category      VARCHAR DEFAULT 'GUIDE',
    excerpt       TEXT,
    content_html  TEXT,
    cover_image   VARCHAR,
    author_name   VARCHAR DEFAULT 'PROPABRIDGE TEAM',
    author_image  VARCHAR,
    published     BOOLEAN DEFAULT TRUE,
    published_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_blogs_slug         ON blogs (slug);
CREATE INDEX IF NOT EXISTS idx_blogs_published_at ON blogs (published_at DESC);
CREATE INDEX IF NOT EXISTS idx_blogs_category     ON blogs (category);
