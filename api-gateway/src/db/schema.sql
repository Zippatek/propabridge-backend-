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
    images JSONB,
    amenities JSONB,
    owner_id UUID REFERENCES users(id) ON DELETE CASCADE,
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
