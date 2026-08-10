-- ─────────────────────────────────────────────────────────────────────────────
-- Migration 007 — Extend `neighborhoods` and seed core Abuja neighborhoods
-- ─────────────────────────────────────────────────────────────────────────────
-- Adds slug, cover_image, description, timestamps. Seeds the neighborhoods the
-- consumer site renders on /neighborhood and /neighborhood/[slug].
-- Cover images live in the shared GCS bucket: propabridge-listings-us/neighborhoods/
-- ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE IF EXISTS neighborhoods
    ADD COLUMN IF NOT EXISTS slug         VARCHAR,
    ADD COLUMN IF NOT EXISTS cover_image  VARCHAR,
    ADD COLUMN IF NOT EXISTS description  TEXT,
    ADD COLUMN IF NOT EXISTS created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN IF NOT EXISTS updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX IF NOT EXISTS idx_neighborhoods_slug ON neighborhoods (slug);
CREATE INDEX IF NOT EXISTS idx_neighborhoods_city ON neighborhoods (city);

-- Backfill slug for any existing rows with a name but no slug
UPDATE neighborhoods
SET slug = LOWER(REGEXP_REPLACE(name, '[^a-zA-Z0-9]+', '-', 'g'))
WHERE slug IS NULL AND name IS NOT NULL;

-- Seed Abuja neighborhoods (idempotent on slug)
INSERT INTO neighborhoods (slug, name, city, center, safety_score, amenities, average_price, listing_count, population, demographics, cover_image, description)
VALUES
  ('gwarinpa-abuja',  'Gwarinpa',  'Abuja',
    '{"lat":9.1043,"lng":7.4198}'::jsonb, 78,
    '{"schools":["Lead British","Whiteplains","Premiere"],"hospitals":["Garki Hospital Annex","Nizamiye"],"markets":["Gwarinpa Market"],"transit":["BRT Stop 1st Ave","Taxi parks"]}'::jsonb,
    65000000, 0, 250000,
    '{"medianIncome":"middle-class","family":"family-heavy"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/gwarinpa-abuja.jpg',
    'Gwarinpa is Abuja''s largest residential estate — established, family-oriented, and one of the best-value addresses in the city. Known for its dense school concentration, functional markets, and quieter streets in the newer extensions.'),

  ('maitama-abuja',   'Maitama',   'Abuja',
    '{"lat":9.0833,"lng":7.4880}'::jsonb, 92,
    '{"schools":["Regent","Capital Science"],"hospitals":["Cedarcrest","State House Clinic"],"markets":["Wuse Market"],"transit":["Easy CBD access"]}'::jsonb,
    320000000, 0, 60000,
    '{"medianIncome":"high-net-worth","family":"diplomatic"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/maitama-abuja.jpg',
    'Abuja''s most prestigious address. Embassies, government residences, and quiet tree-lined streets. Premium pricing reflects exceptional infrastructure, security, and proximity to power.'),

  ('asokoro-abuja',   'Asokoro',   'Abuja',
    '{"lat":9.0398,"lng":7.5160}'::jsonb, 90,
    '{"schools":["British International","Loyola Jesuit feeder"],"hospitals":["Asokoro District Hospital"],"markets":["Area 1 Shopping Plaza"],"transit":["CBD-adjacent"]}'::jsonb,
    280000000, 0, 70000,
    '{"medianIncome":"high-net-worth","family":"executive"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/asokoro-abuja.jpg',
    'Asokoro is the seat of executive power — home to the Presidential Villa, ministerial quarters, and senior diplomats. Exclusive, secure, and walking distance to government.'),

  ('wuse-2-abuja',    'Wuse 2',    'Abuja',
    '{"lat":9.0820,"lng":7.4690}'::jsonb, 82,
    '{"schools":["Premiere Academy"],"hospitals":["Garki General"],"markets":["Wuse Market"],"transit":["Major bus routes"]}'::jsonb,
    180000000, 0, 130000,
    '{"medianIncome":"upper-middle","family":"professional"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/wuse-2-abuja.jpg',
    'Wuse 2 is Abuja''s commercial heart — restaurants, hotels, banking HQs, and high-end retail. Mixed-use density with strong rental demand from professionals.'),

  ('jabi-abuja',      'Jabi',      'Abuja',
    '{"lat":9.0738,"lng":7.4346}'::jsonb, 80,
    '{"schools":["Regent","Whiteplains"],"hospitals":["Jabi Specialist"],"markets":["Jabi Lake Mall"],"transit":["Jabi Motor Park"]}'::jsonb,
    140000000, 0, 90000,
    '{"medianIncome":"upper-middle","family":"young-professional"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/jabi-abuja.jpg',
    'Jabi has emerged as the lifestyle hub of Abuja — Jabi Lake Mall, waterfront restaurants, and modern apartments make it the favourite for young professionals and small families.'),

  ('lokogoma-abuja',  'Lokogoma',  'Abuja',
    '{"lat":8.9821,"lng":7.4395}'::jsonb, 70,
    '{"schools":["GSS Lokogoma","Lokogoma Model"],"hospitals":["Lokogoma General Hospital"],"markets":["Lokogoma Market"],"transit":["Direct CBD link"]}'::jsonb,
    45000000, 0, 180000,
    '{"medianIncome":"middle","family":"family-heavy"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/lokogoma-abuja.jpg',
    'Lokogoma is Abuja''s fast-growing residential frontier — affordable, family-friendly, and increasingly well-connected as new road infrastructure matures.'),

  ('katampe-abuja',   'Katampe Extension', 'Abuja',
    '{"lat":9.0936,"lng":7.4569}'::jsonb, 75,
    '{"schools":["Lead British"],"hospitals":["Cedarcrest"],"markets":["Utako Market"],"transit":["CBD-near"]}'::jsonb,
    220000000, 0, 50000,
    '{"medianIncome":"upper-middle","family":"professional"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/katampe-abuja.jpg',
    'Katampe Extension is the modern, well-planned alternative to Maitama — newer builds, clean roads, and rising values. The choice for buyers who want Maitama-quality at a slightly lower entry point.'),

  ('apo-abuja',       'Apo',       'Abuja',
    '{"lat":8.9700,"lng":7.4900}'::jsonb, 72,
    '{"schools":["Apo Model"],"hospitals":["Apo Resettlement Hospital"],"markets":["Apo Mechanic Village","Apo Market"],"transit":["Apo Bridge"]}'::jsonb,
    55000000, 0, 110000,
    '{"medianIncome":"middle","family":"mixed"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/apo-abuja.jpg',
    'Apo offers Abuja-adjacent affordability with rapid infrastructure improvements. Strong choice for first-time buyers and renters wanting central access without central pricing.'),

  ('kubwa-abuja',     'Kubwa',     'Abuja',
    '{"lat":9.1556,"lng":7.3225}'::jsonb, 70,
    '{"schools":["Kubwa Capital","Glisten International"],"hospitals":["Kubwa General"],"markets":["Kubwa Village Market"],"transit":["Kubwa Train Station"]}'::jsonb,
    35000000, 0, 350000,
    '{"medianIncome":"working-middle","family":"family-heavy"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/kubwa-abuja.jpg',
    'Kubwa is one of Abuja''s largest residential communities — affordable, well-served by the train line, and increasingly popular with commuters who work in the city centre.'),

  ('guzape-abuja',    'Guzape',    'Abuja',
    '{"lat":9.0570,"lng":7.5040}'::jsonb, 88,
    '{"schools":["Lead British"],"hospitals":["Cedarcrest"],"markets":["Wuse Market"],"transit":["CBD link"]}'::jsonb,
    260000000, 0, 30000,
    '{"medianIncome":"high-net-worth","family":"executive"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/guzape-abuja.jpg',
    'Guzape is the new luxury frontier of Abuja — hilltop estates, modern architecture, and panoramic views. Premium pricing for buyers chasing exclusivity and modern builds.'),

  ('kasuwan-bacci-kaduna', 'Kasuwan Bacci', 'Kaduna',
    '{"lat":10.5260,"lng":7.4400}'::jsonb, 68,
    '{"schools":["Kaduna Capital"],"hospitals":["44 Reference Hospital"],"markets":["Kasuwan Bacci Market"],"transit":["Kaduna Central"]}'::jsonb,
    25000000, 0, 90000,
    '{"medianIncome":"middle","family":"family-heavy"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/kasuwan-bacci-kaduna.jpg',
    'Kasuwan Bacci is a central Kaduna neighbourhood with strong commercial activity and affordable residential stock. Honest pricing for honest infrastructure.'),

  ('garki-abuja',     'Garki',     'Abuja',
    '{"lat":9.0290,"lng":7.4880}'::jsonb, 78,
    '{"schools":["Garki Model","Capital Science"],"hospitals":["Garki Hospital"],"markets":["Garki Modern Market"],"transit":["Area 11"]}'::jsonb,
    95000000, 0, 200000,
    '{"medianIncome":"middle","family":"mixed"}'::jsonb,
    'https://storage.googleapis.com/propabridge-listings-us/neighborhoods/garki-abuja.jpg',
    'Garki is the original Abuja — Area 1, Area 2, Area 11. Government quarters, established commerce, and dependable infrastructure at honest prices.')
ON CONFLICT (slug) DO NOTHING;
