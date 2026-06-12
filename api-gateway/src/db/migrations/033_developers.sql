-- Developers catalog for admin ops (which developer a listing belongs to).
CREATE TABLE IF NOT EXISTS developers (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name       VARCHAR(255) NOT NULL,
    slug       VARCHAR(255),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_developers_name_lower ON developers (LOWER(name));
CREATE UNIQUE INDEX IF NOT EXISTS idx_developers_slug ON developers (slug) WHERE slug IS NOT NULL;

ALTER TABLE properties
    ADD COLUMN IF NOT EXISTS developer_id UUID REFERENCES developers(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_properties_developer_id ON properties (developer_id);
