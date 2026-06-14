-- ── 037. Add index on properties.slug ──────────────────────────────────────────
-- Used to accelerate /listings/:id queries where slug matches.
CREATE INDEX IF NOT EXISTS idx_properties_slug ON properties (slug);
