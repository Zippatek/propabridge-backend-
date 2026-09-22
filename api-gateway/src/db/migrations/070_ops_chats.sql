-- Ops Chats Table
-- Stores conversation history between the Propa Ops AI and team members
-- Allows the AI to have conversational memory when following up on daily checks

CREATE TABLE IF NOT EXISTS ops_chats (
    id SERIAL PRIMARY KEY,
    phone TEXT NOT NULL,
    role TEXT NOT NULL, -- 'user' or 'model'
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ops_chats_phone ON ops_chats(phone);
