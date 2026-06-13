-- Web analytics events table (replaces Mixpanel)
CREATE TABLE IF NOT EXISTS page_events (
    id          BIGSERIAL PRIMARY KEY,
    event       TEXT NOT NULL,
    session_id  TEXT,
    properties  JSONB,
    created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_page_events_event       ON page_events(event);
CREATE INDEX IF NOT EXISTS idx_page_events_created_at  ON page_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_page_events_properties  ON page_events USING GIN(properties);
CREATE INDEX IF NOT EXISTS idx_page_events_session     ON page_events(session_id);
