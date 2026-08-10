-- Migration 030: Add video_url column to properties
ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS video_url TEXT;
