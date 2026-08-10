-- users.status is in schema.sql (active | unsubscribed) but was never
-- migrated onto existing production DBs. GET /auth/profile SELECTs it and
-- 500s with: column "status" does not exist.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS status VARCHAR DEFAULT 'active';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_status_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_status_check
      CHECK (status IN ('active', 'unsubscribed'));
  END IF;
END $$;

UPDATE users SET status = 'active' WHERE status IS NULL;
