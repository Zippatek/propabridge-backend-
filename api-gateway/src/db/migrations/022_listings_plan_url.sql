-- Floor plan / property plan (single asset per listing). Idempotent.

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS plan_url       VARCHAR,
    ADD COLUMN IF NOT EXISTS plan_file_name VARCHAR;
