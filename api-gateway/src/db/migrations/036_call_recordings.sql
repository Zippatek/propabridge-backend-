CREATE TABLE IF NOT EXISTS call_recordings (
    id              BIGSERIAL PRIMARY KEY,
    call_sid        TEXT UNIQUE NOT NULL,
    recording_url   TEXT,
    duration_seconds INT DEFAULT 0,
    transcript      TEXT,
    ai_summary      TEXT,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_call_recordings_created ON call_recordings(created_at DESC);
