-- Migration 033: Add virtual_tour_url column to properties
ALTER TABLE properties
    ADD COLUMN IF NOT EXISTS virtual_tour_url TEXT;
