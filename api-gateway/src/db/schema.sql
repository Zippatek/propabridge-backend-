-- Enable PostGIS for geospatial queries
CREATE EXTENSION IF NOT EXISTS postgis;

-- Users Table
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    firebase_uid VARCHAR UNIQUE NOT NULL,
    email VARCHAR UNIQUE NOT NULL,
    phone VARCHAR,
    role VARCHAR NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'landlord', 'agent', 'admin')),
    first_name VARCHAR,
    last_name VARCHAR,
    password_hash VARCHAR,
    profile_picture VARCHAR,
    bio TEXT,
    location VARCHAR,
    kyc_status VARCHAR CHECK (kyc_status IN ('pending', 'verified', 'rejected')),
    kyc_document JSONB,
    preferences JSONB,
    status VARCHAR DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed')),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Listings Table
DROP TABLE IF EXISTS listings CASCADE;
CREATE TABLE listings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR,
    slug VARCHAR,
    property_id VARCHAR UNIQUE,
    development VARCHAR,
    category VARCHAR,
    status VARCHAR,
    price VARCHAR,
    location VARCHAR,
    neighbourhood VARCHAR,
    city VARCHAR,
    bedrooms VARCHAR,
    bathrooms VARCHAR,
    size_sqm VARCHAR,
    plot_sqm VARCHAR,
    parking VARCHAR,
    floors VARCHAR,
    year_built VARCHAR,
    finishing VARCHAR,
    bq VARCHAR,
    balcony VARCHAR,
    gatehouse VARCHAR,
    layout VARCHAR,
    estate_type VARCHAR,
    estate_features VARCHAR,
    power VARCHAR,
    water VARCHAR,
    payment VARCHAR,
    zones VARCHAR,
    total_built VARCHAR,
    size_range VARCHAR,
    unit_position VARCHAR,
    transaction_type VARCHAR,
    property_type VARCHAR,
    agent VARCHAR,
    verified BOOLEAN DEFAULT false,
    featured BOOLEAN DEFAULT false,
    description TEXT,
    overview TEXT,
    images JSONB,
    amenities JSONB,
    owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
    agency_id UUID,
    listing_type VARCHAR,
    verification_status VARCHAR DEFAULT 'draft',
    details JSONB DEFAULT '{}'::jsonb,
    fraud_score NUMERIC,
    fraud_flags JSONB,
    views INTEGER DEFAULT 0,
    favorites INTEGER DEFAULT 0,
    match_score NUMERIC,
    sort_order INTEGER DEFAULT 0,
    deleted_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Properties Table
DROP TABLE IF EXISTS properties CASCADE;
CREATE TABLE properties (
    id SERIAL PRIMARY KEY,
    title VARCHAR,
    slug VARCHAR,
    property_id VARCHAR UNIQUE,
    status VARCHAR,
    price VARCHAR,
    location VARCHAR,
    neighbourhood VARCHAR,
    city VARCHAR,
    bedrooms VARCHAR,
    bathrooms VARCHAR,
    size_sqm VARCHAR,
    plot_sqm VARCHAR,
    parking VARCHAR,
    floors VARCHAR,
    year_built VARCHAR,
    finishing VARCHAR,
    transaction_type VARCHAR,
    property_type VARCHAR,
    listing_type VARCHAR,
    description TEXT,
    images JSONB,
    amenities JSONB,
    agency_id UUID,
    owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
    verified BOOLEAN DEFAULT false,
    featured BOOLEAN DEFAULT false,
    cover_image_url VARCHAR,
    previous_price NUMERIC,
    verification_status VARCHAR DEFAULT 'draft',
    address VARCHAR,
    neighborhood VARCHAR,
    intent VARCHAR,
    currency VARCHAR DEFAULT 'NGN',
    payment_plan VARCHAR,
    sort_order INTEGER DEFAULT 0,
    deleted_at TIMESTAMP,
    views INTEGER DEFAULT 0,
    favorites INTEGER DEFAULT 0,
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Chat Sessions Table (AI agent conversation sessions)
CREATE TABLE IF NOT EXISTS chat_sessions (
    session_id VARCHAR PRIMARY KEY,
    stage VARCHAR DEFAULT 'greeting',
    message_count INTEGER DEFAULT 0,
    lead_data JSONB,
    properties_shown JSONB DEFAULT '[]',
    appointment_id INTEGER,
    session_summary TEXT,                        -- Auto-generated Gemini summary (populated every N turns)
    expires_at TIMESTAMP,                        -- Optional hard expiry (future use)
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_active TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Migration: add columns if table already exists (idempotent)
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS session_summary TEXT;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;

-- Chat History Table (individual messages per session)
CREATE TABLE IF NOT EXISTS chat_history (
    id SERIAL PRIMARY KEY,
    session_id VARCHAR NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
    role VARCHAR NOT NULL CHECK (role IN ('user', 'model')),
    content TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Leads Table (AI chat + web form leads — standalone, no user FK required)
DROP TABLE IF EXISTS leads CASCADE;
CREATE TABLE leads (
    id VARCHAR PRIMARY KEY,
    session_id VARCHAR,
    name VARCHAR,
    phone VARCHAR,
    email VARCHAR,
    budget VARCHAR,
    intent VARCHAR DEFAULT 'unknown',
    location_preference VARCHAR,
    bedrooms VARCHAR,
    urgency VARCHAR DEFAULT 'warm',
    score INTEGER DEFAULT 0,
    status VARCHAR DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'viewing_scheduled', 'converted', 'dead')),
    source VARCHAR DEFAULT 'chat',
    property_interest JSONB DEFAULT '[]',
    whatsapp_sent BOOLEAN DEFAULT false,
    notes TEXT,
    last_whatsapp TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Appointments Table (property viewing bookings)
CREATE TABLE IF NOT EXISTS appointments (
    id SERIAL PRIMARY KEY,
    lead_id VARCHAR,
    lead_name VARCHAR NOT NULL,
    lead_phone VARCHAR NOT NULL,
    lead_email VARCHAR,
    property_id VARCHAR,
    property_title VARCHAR,
    property_address VARCHAR,
    date VARCHAR,
    time VARCHAR,
    agent_name VARCHAR,
    agent_phone VARCHAR,
    session_id VARCHAR,
    calendar_event_id VARCHAR,
    calendar_link VARCHAR,
    status VARCHAR DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled')),
    reminders_sent JSONB DEFAULT '{}',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Agents Table
CREATE TABLE IF NOT EXISTS agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR NOT NULL,
    email VARCHAR NOT NULL,
    phone VARCHAR NOT NULL,
    profile_picture VARCHAR,
    bio TEXT,
    license_number VARCHAR,
    license_expiry DATE,
    specializations JSONB,
    rating NUMERIC,
    review_count INTEGER,
    years_experience INTEGER,
    status VARCHAR NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','suspended')),
    availability JSONB,
    leads_assigned INTEGER,
    deals_completed INTEGER,
    total_sales_value NUMERIC,
    calendar_id VARCHAR,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Neighborhoods Table
CREATE TABLE IF NOT EXISTS neighborhoods (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR,
    city VARCHAR,
    center JSONB,
    safety_score NUMERIC,
    amenities JSONB,
    average_price NUMERIC,
    listing_count INTEGER,
    population INTEGER,
    demographics JSONB,
    reviews JSONB
);

-- Admin Fraud Alerts Table
CREATE TABLE IF NOT EXISTS admin_fraud_alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id INTEGER REFERENCES properties(id) ON DELETE CASCADE,
    listing_title VARCHAR,
    fraud_score NUMERIC,
    flags JSONB,
    status VARCHAR DEFAULT 'pending_review' CHECK (status IN ('pending_review','resolved','false_positive')),
    assigned_to VARCHAR,
    notes TEXT,
    detected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP
);

-- Email Subscriptions Table
CREATE TABLE IF NOT EXISTS subscriptions (
    id SERIAL PRIMARY KEY,
    email VARCHAR UNIQUE NOT NULL,
    status VARCHAR DEFAULT 'active' CHECK (status IN ('active', 'unsubscribed')),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);
