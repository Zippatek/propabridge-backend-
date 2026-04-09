-- Users Table
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    firebase_uid VARCHAR UNIQUE NOT NULL,
    email VARCHAR NOT NULL,
    phone VARCHAR,
    role VARCHAR NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'landlord', 'agent', 'admin')),
    first_name VARCHAR,
    last_name VARCHAR,
    profile_picture VARCHAR,
    bio TEXT,
    location VARCHAR,
    kyc_status VARCHAR CHECK (kyc_status IN ('pending', 'verified', 'rejected')),
    kyc_document JSONB,
    preferences JSONB,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Listings Table
CREATE TABLE IF NOT EXISTS listings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR NOT NULL,
    description TEXT NOT NULL,
    price NUMERIC NOT NULL,
    currency VARCHAR NOT NULL DEFAULT 'NGN' CHECK (currency IN ('NGN', 'USD')),
    price_per_unit VARCHAR DEFAULT 'year' CHECK (price_per_unit IN ('year', 'month', 'day')),
    property_type VARCHAR NOT NULL CHECK (property_type IN ('residential', 'apartment', 'commercial', 'land', 'office', 'warehouse')),
    bedrooms INTEGER NOT NULL,
    bathrooms INTEGER NOT NULL,
    area NUMERIC,
    location JSONB NOT NULL,
    images JSONB,
    amenities JSONB,
    owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_name VARCHAR,
    owner_phone VARCHAR,
    documents JSONB,
    status VARCHAR NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_review', 'approved', 'rejected', 'archived')),
    fraud_score NUMERIC,
    fraud_flags JSONB,
    views INTEGER DEFAULT 0,
    favorites INTEGER DEFAULT 0,
    match_score NUMERIC,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP
);

-- Leads Table
CREATE TABLE IF NOT EXISTS leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_name VARCHAR,
    user_email VARCHAR,
    user_phone VARCHAR,
    listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
    listing_title VARCHAR,
    listing_price NUMERIC,
    source VARCHAR CHECK (source IN ('search','chatbot','direct','recommendation')),
    intent VARCHAR CHECK (intent IN ('buy','rent','inquire')),
    qualification_score NUMERIC,
    status VARCHAR NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','qualified','viewed','negotiating','closed','cold')),
    assigned_agent_id UUID,
    assigned_agent_name VARCHAR,
    notes TEXT,
    interactions JSONB,
    follow_up_scheduled TIMESTAMP,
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
    listing_id UUID REFERENCES listings(id) ON DELETE CASCADE,
    listing_title VARCHAR,
    fraud_score NUMERIC,
    flags JSONB,
    status VARCHAR DEFAULT 'pending_review' CHECK (status IN ('pending_review','resolved','false_positive')),
    assigned_to VARCHAR,
    notes TEXT,
    detected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP
);
