-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 032 — Propabridge LandMap
-- ─────────────────────────────────────────────────────────────────────────────
-- Interactive plot-map land buying. Adds:
--
--   1. properties.is_land / has_site_plan flags.
--   2. plots               — subdivided parcels drawn on the admin Plot Studio.
--   3. plot_reservations   — a buyer's claim on a plot (deposit / installments).
--   4. payments            — Paystack transactions (webhook is source of truth).
--   5. payment_schedule    — installment due dates for a reservation.
--
-- PostGIS is already enabled by migration 030. All statements are additive and
-- idempotent — safe to re-run.
-- ─────────────────────────────────────────────────────────────────────────────

CREATE EXTENSION IF NOT EXISTS postgis;

-- ── 1. Land flags on properties ──────────────────────────────────────────────

ALTER TABLE IF EXISTS properties
    ADD COLUMN IF NOT EXISTS is_land       BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS has_site_plan BOOLEAN NOT NULL DEFAULT FALSE;

-- ── 2. plots ─────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS plots (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id      VARCHAR(255) NOT NULL,
    plot_number     VARCHAR(64)  NOT NULL,
    label           VARCHAR(255),
    -- WGS-84 parcel polygon drawn in the Plot Studio.
    geom            GEOGRAPHY(POLYGON, 4326),
    geojson         TEXT,
    centroid_lat    DOUBLE PRECISION,
    centroid_lng    DOUBLE PRECISION,
    area_sqm        NUMERIC,
    price           NUMERIC,
    dimensions_text VARCHAR(128),
    is_corner       BOOLEAN NOT NULL DEFAULT FALSE,
    premium         BOOLEAN NOT NULL DEFAULT FALSE,
    -- available → held (soft-lock) → reserved (deposit paid) → sold (paid in full)
    status          VARCHAR(16) NOT NULL DEFAULT 'available'
                      CHECK (status IN ('available','held','reserved','sold','inactive')),
    held_until      TIMESTAMPTZ,
    held_by         VARCHAR(255),
    reserved_by     VARCHAR(255),
    sold_to         VARCHAR(255),
    sort_order      INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plots_listing  ON plots (listing_id);
CREATE INDEX IF NOT EXISTS idx_plots_status   ON plots (status);
CREATE INDEX IF NOT EXISTS idx_plots_geom     ON plots USING GIST (geom);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plots_listing_number
    ON plots (listing_id, plot_number);

-- ── 3. plot_reservations ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS plot_reservations (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plot_id        UUID NOT NULL REFERENCES plots(id) ON DELETE CASCADE,
    listing_id     VARCHAR(255) NOT NULL,
    user_id        VARCHAR(255) NOT NULL,
    user_email     VARCHAR(255),
    user_name      VARCHAR(255),
    user_phone     VARCHAR(64),
    status         VARCHAR(16) NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','active','completed','cancelled','expired')),
    payment_plan   VARCHAR(16) NOT NULL DEFAULT 'full'
                     CHECK (payment_plan IN ('full','installments')),
    total_price    NUMERIC NOT NULL,
    deposit_amount NUMERIC NOT NULL DEFAULT 0,
    amount_paid    NUMERIC NOT NULL DEFAULT 0,
    balance        NUMERIC NOT NULL DEFAULT 0,
    installments   INTEGER NOT NULL DEFAULT 1,
    expires_at     TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_resv_plot    ON plot_reservations (plot_id);
CREATE INDEX IF NOT EXISTS idx_resv_user    ON plot_reservations (user_id);
CREATE INDEX IF NOT EXISTS idx_resv_status  ON plot_reservations (status);

-- ── 4. payments ──────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS payments (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id     UUID REFERENCES plot_reservations(id) ON DELETE SET NULL,
    plot_id            UUID,
    user_id            VARCHAR(255) NOT NULL,
    provider           VARCHAR(32) NOT NULL DEFAULT 'paystack',
    amount             NUMERIC NOT NULL,
    currency           VARCHAR(8) NOT NULL DEFAULT 'NGN',
    type               VARCHAR(16) NOT NULL
                         CHECK (type IN ('deposit','installment','balance','full')),
    paystack_reference VARCHAR(128) NOT NULL,
    status             VARCHAR(16) NOT NULL DEFAULT 'initialized'
                         CHECK (status IN ('initialized','success','failed','abandoned')),
    paid_at            TIMESTAMPTZ,
    raw_webhook        JSONB,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_reference ON payments (paystack_reference);
CREATE INDEX IF NOT EXISTS idx_pay_reservation ON payments (reservation_id);
CREATE INDEX IF NOT EXISTS idx_pay_user        ON payments (user_id);

-- ── 5. payment_schedule ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS payment_schedule (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id UUID NOT NULL REFERENCES plot_reservations(id) ON DELETE CASCADE,
    seq            INTEGER NOT NULL DEFAULT 1,
    due_date       DATE NOT NULL,
    amount         NUMERIC NOT NULL,
    status         VARCHAR(16) NOT NULL DEFAULT 'due'
                     CHECK (status IN ('due','paid','overdue','waived')),
    payment_id     UUID REFERENCES payments(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sched_reservation ON payment_schedule (reservation_id);
CREATE INDEX IF NOT EXISTS idx_sched_due ON payment_schedule (due_date);
