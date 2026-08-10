/**
 * Listing pin location intelligence — Places + Distance Matrix only.
 * Never invents drive times. Never mutates description / overview / payment_plan.
 */

const axios = require('axios');
const { stampPropertyPin } = require('./pinProvenance');

const FRESH_DAYS = 30;
const MIN_ANCHORS = 2;
const MAX_ANCHORS = 4;
const DEFAULT_MODE = 'driving';

/** Area-pack default anchors (names only — distances always measured at pin). */
const AREA_PACK_DEFAULTS = {
    gwarinpa: ['Gwarinpa Market', 'Nnamdi Azikiwe International Airport'],
    lokogoma: ['Promenade Mall', 'American International School Abuja'],
    wuye: ['Wuye Market', 'Jabi Lake Mall'],
    durumi: ['Durumi Market', 'Transcorp Hilton Abuja'],
    jabi: ['Jabi Lake Mall', 'Jabi Lake'],
    maitama: ['Transcorp Hilton Abuja', 'National Mosque Abuja'],
    asokoro: ['National Christian Centre', 'Aso Rock'],
    kubwa: ['Kubwa Market', 'Nnamdi Azikiwe International Airport'],
    'life-camp': ['Life Camp Junction', 'Jabi Lake Mall'],
    lugbe: ['Lugbe Market', 'Nnamdi Azikiwe International Airport'],
};

const AREA_SLUG_ALIASES = {
    gwarimpa: 'gwarinpa',
    'life camp': 'life-camp',
    lifecamp: 'life-camp',
};

function mapsApiKey() {
    return (
        process.env.GOOGLE_MAPS_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_CLOUD_API_KEY ||
        ''
    ).trim();
}

function maskKey(key) {
    if (!key || key.length < 8) return '[unset]';
    return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function normalizeAreaSlug(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return null;
    if (AREA_SLUG_ALIASES[cleaned]) return AREA_SLUG_ALIASES[cleaned];
    const dashed = cleaned.replace(/\s+/g, '-');
    if (AREA_PACK_DEFAULTS[dashed]) return dashed;
    for (const slug of Object.keys(AREA_PACK_DEFAULTS)) {
        if (cleaned.includes(slug.replace(/-/g, ' ')) || cleaned.includes(slug)) {
            return slug;
        }
    }
    return dashed.length >= 3 ? dashed : null;
}

function extractNamedAnchors(parts) {
    const blob = (parts || []).filter(Boolean).join(' | ');
    if (!blob.trim()) return [];
    const anchors = [];
    const patterns = [
        /\balong\s+([^,.|]+)/gi,
        /\bnear\s+([^,.|]+)/gi,
        /\bopposite\s+([^,.|]+)/gi,
        /\bby\s+([^,.|]+)/gi,
        /\b(?:american\s+int(?:ernationa)?l\.?\s+school(?:\s+road)?)/gi,
        /\b(?:nnamdi\s+azikiwe\s+intl\.?\s+airport|nnia)\b/gi,
        /\b(?:jabi\s+lake(?:\s+mall)?)\b/gi,
        /\b(?:promenade(?:\s+mall)?)\b/gi,
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(blob)) !== null) {
            const raw = (m[1] || m[0] || '').replace(/^(along|near|opposite|by)\s+/i, '').trim();
            const cleaned = raw.replace(/\s+/g, ' ').replace(/\broads?\b$/i, '').trim();
            if (cleaned.length >= 4 && cleaned.length <= 80) anchors.push(cleaned);
        }
    }
    const seen = new Set();
    const out = [];
    for (const a of anchors) {
        const key = a.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(a);
        if (out.length >= MAX_ANCHORS) break;
    }
    return out;
}

function haversineKm(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLon = ((lon2 - lon1) * Math.PI) / 180;
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((lat1 * Math.PI) / 180) *
            Math.cos((lat2 * Math.PI) / 180) *
            Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isFresh(locationIntel, now = Date.now()) {
    const updated = locationIntel?.updated_at;
    if (!updated) return false;
    const ts = Date.parse(updated);
    if (Number.isNaN(ts)) return false;
    return now - ts < FRESH_DAYS * 24 * 60 * 60 * 1000;
}

async function geocodeAddress(address, key) {
    const url =
        `https://maps.googleapis.com/maps/api/geocode/json` +
        `?address=${encodeURIComponent(address)}&key=${key}`;
    const { data } = await axios.get(url, { timeout: 15000 });
    if (data.status === 'OK' && data.results?.[0]?.geometry?.location) {
        return data.results[0].geometry.location;
    }
    if (data.status && data.status !== 'ZERO_RESULTS') {
        throw new Error(`Geocode ${data.status}${data.error_message ? `: ${data.error_message}` : ''}`);
    }
    return null;
}

async function findPlace(query, near, key) {
    const url =
        `https://maps.googleapis.com/maps/api/place/findplacefromtext/json` +
        `?input=${encodeURIComponent(query)}` +
        `&inputtype=textquery` +
        `&fields=geometry,name,place_id` +
        `&locationbias=circle:15000@${near.lat},${near.lng}` +
        `&key=${key}`;
    const { data } = await axios.get(url, { timeout: 15000 });
    const c = data?.candidates?.[0];
    if (c?.geometry?.location) {
        return {
            name: String(c.name || query),
            lat: c.geometry.location.lat,
            lng: c.geometry.location.lng,
            place_id: c.place_id || null,
        };
    }
    const geo = await geocodeAddress(`${query}, Abuja, Nigeria`, key);
    if (geo) return { name: query, lat: geo.lat, lng: geo.lng, place_id: null };
    return null;
}

async function nearbyByType(lat, lng, type, key) {
    const url =
        `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
        `?location=${lat},${lng}&radius=10000&type=${encodeURIComponent(type)}&key=${key}`;
    const { data } = await axios.get(url, { timeout: 15000 });
    if (data.status !== 'OK' || !Array.isArray(data.results)) {
        if (data.status && data.status !== 'ZERO_RESULTS') {
            console.warn(`[locationIntel] NearbySearch ${type}: ${data.status}`);
        }
        return [];
    }
    return data.results
        .filter((p) => p.geometry?.location)
        .map((p) => ({
            name: p.name,
            lat: p.geometry.location.lat,
            lng: p.geometry.location.lng,
            place_id: p.place_id || null,
            types: p.types || [type],
        }));
}

function straightLineAnchors(origin, landmarks) {
    // Measured haversine only — never invent drive minutes.
    return landmarks.map((l) => {
        const km = haversineKm(origin.lat, origin.lng, l.lat, l.lng);
        const distance_text =
            km < 1 ? `${Math.round(km * 1000)} m` : `${Math.round(km * 10) / 10} km`;
        return {
            name: l.name,
            place_id: l.place_id || null,
            distance_text,
            duration_text: null,
            mode: 'straight_line',
        };
    });
}

/**
 * Prefer Distance Matrix drive rows. If the key lacks Matrix (REQUEST_DENIED),
 * fall back to measured straight-line distance and omit duration_text.
 * Never invents minutes.
 */
async function distanceMatrixFill(origin, landmarks, key) {
    if (!landmarks.length) return { anchors: [], matrix_status: 'SKIPPED_EMPTY' };
    const destinations = landmarks.map((l) => `${l.lat},${l.lng}`).join('|');
    const url =
        `https://maps.googleapis.com/maps/api/distancematrix/json` +
        `?origins=${origin.lat},${origin.lng}` +
        `&destinations=${destinations}` +
        `&mode=driving&key=${key}`;
    try {
        const { data } = await axios.get(url, { timeout: 20000 });
        if (data.status && data.status !== 'OK') {
            console.warn(
                `[locationIntel] DistanceMatrix ${data.status}` +
                    `${data.error_message ? `: ${data.error_message}` : ''} — falling back to straight-line`,
            );
            return {
                anchors: straightLineAnchors(origin, landmarks),
                matrix_status: data.status,
            };
        }
        const elements = data?.rows?.[0]?.elements || [];
        const out = [];
        for (let i = 0; i < landmarks.length; i++) {
            const l = landmarks[i];
            const el = elements[i];
            if (!el || el.status !== 'OK') continue; // omit failed rows — never invent
            out.push({
                name: l.name,
                place_id: l.place_id || null,
                distance_text: el.distance?.text || null,
                duration_text: el.duration?.text || null,
                mode: DEFAULT_MODE,
            });
        }
        if (out.length === 0) {
            return {
                anchors: straightLineAnchors(origin, landmarks),
                matrix_status: 'ELEMENTS_EMPTY',
            };
        }
        return { anchors: out, matrix_status: 'OK' };
    } catch (err) {
        console.warn(`[locationIntel] DistanceMatrix request failed: ${err.message} — straight-line fallback`);
        return {
            anchors: straightLineAnchors(origin, landmarks),
            matrix_status: 'REQUEST_ERROR',
        };
    }
}

/**
 * Resolve 2–4 measured anchors for a listing pin.
 */
async function measureAnchors({ lat, lng, addressHints, areaSlug, key }) {
    const named = extractNamedAnchors(addressHints);
    const packDefaults = (areaSlug && AREA_PACK_DEFAULTS[areaSlug]) || [];
    const candidateQueries = [];
    const seenQ = new Set();
    for (const q of [...named, ...packDefaults]) {
        const k = q.toLowerCase();
        if (seenQ.has(k)) continue;
        seenQ.add(k);
        candidateQueries.push(q);
        if (candidateQueries.length >= MAX_ANCHORS) break;
    }

    const prioritized = [];
    for (const q of candidateQueries) {
        const hit = await findPlace(q, { lat, lng }, key);
        if (!hit) continue;
        prioritized.push({
            ...hit,
            straight_dist: haversineKm(lat, lng, hit.lat, hit.lng),
            priority: 2,
        });
        await sleep(80);
    }

    const types = ['school', 'hospital', 'shopping_mall', 'airport'];
    const nearbyBatches = await Promise.all(types.map((t) => nearbyByType(lat, lng, t, key)));
    const nearby = nearbyBatches.flat();

    const unique = [...prioritized];
    const seen = new Set(prioritized.map((l) => l.name.toLowerCase()));
    for (const l of nearby) {
        const k = l.name.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        unique.push({
            ...l,
            straight_dist: haversineKm(lat, lng, l.lat, l.lng),
            priority: 0,
        });
    }

    unique.sort((a, b) => {
        const pd = (b.priority || 0) - (a.priority || 0);
        if (pd !== 0) return pd;
        return (a.straight_dist || 0) - (b.straight_dist || 0);
    });

    const top = unique.slice(0, MAX_ANCHORS);
    if (top.length === 0) return { anchors: [], matrix_status: 'NO_CANDIDATES' };
    return distanceMatrixFill({ lat, lng }, top, key);
}

/**
 * Build location_intel object for a property row (does not write).
 */
async function buildLocationIntel(row, opts = {}) {
    const key = opts.key || mapsApiKey();
    if (!key) {
        const err = new Error('GOOGLE_MAPS_KEY / GOOGLE_MAPS_API_KEY not configured');
        err.code = 'NO_MAPS_KEY';
        throw err;
    }

    let lat = row.latitude != null ? Number(row.latitude) : NaN;
    let lng = row.longitude != null ? Number(row.longitude) : NaN;
    const addressHints = [
        row.address,
        row.location,
        row.neighborhood,
        row.neighbourhood,
        row.area,
        row.city,
        row.title,
    ];
    const areaSlug = normalizeAreaSlug(
        row.neighborhood || row.neighbourhood || row.area || row.location || '',
    );

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        const searchAddress = [row.address, row.neighborhood || row.neighbourhood, row.city || 'Abuja', 'Nigeria']
            .filter(Boolean)
            .join(', ');
        if (!searchAddress) {
            const err = new Error('No lat/lng and no geocodable address');
            err.code = 'NO_COORDS';
            throw err;
        }
        const coords = await geocodeAddress(searchAddress, key);
        if (!coords) {
            const err = new Error(`Geocode failed for: ${searchAddress.slice(0, 120)}`);
            err.code = 'GEOCODE_FAIL';
            throw err;
        }
        lat = coords.lat;
        lng = coords.lng;
    }

    const measured = await measureAnchors({
        lat,
        lng,
        addressHints,
        areaSlug,
        key,
    });
    const anchors = measured.anchors || [];

    return {
        anchors,
        area_slug: areaSlug,
        updated_at: new Date().toISOString(),
        source: 'maps',
        pin: { lat, lng },
        matrix_status: measured.matrix_status || null,
    };
}

/**
 * Persist location_intel AND the latitude/longitude columns the geospatial
 * pipeline actually reads — never touches description / overview / payment_plan.
 *
 * Writing only the JSONB was the single biggest coverage gap in the system:
 * runOpenBuildingsCheck and runSatelliteVisionCheck read p.latitude/p.longitude,
 * so a pin that lived only inside location_intel was invisible and every spatial
 * check silently skipped. The coordinate is stamped pin_source='geocode' so it
 * can never be weighted like an observed one, and stampPropertyPin refuses to
 * move a stronger pin (capture GPS, field GPS, an ops correction).
 */
async function persistLocationIntel(pool, propertyId, intel, opts = {}) {
    const { rows } = await pool.query(
        `UPDATE properties
         SET location_intel = $1::jsonb,
             updated_at = NOW()
         WHERE id::text = $2
           AND deleted_at IS NULL
         RETURNING id::text AS id,
                   property_id,
                   description IS NOT NULL AS had_description,
                   overview IS NOT NULL AS had_overview,
                   payment_plan IS NOT NULL AS had_payment_plan,
                   md5(COALESCE(description, '')) AS description_hash,
                   md5(COALESCE(overview, '')) AS overview_hash,
                   md5(COALESCE(payment_plan, '')) AS payment_plan_hash`,
        [JSON.stringify(intel), String(propertyId)],
    );
    const saved = rows[0] || null;
    if (!saved) return null;

    const pin = intel && intel.pin;
    if (pin) {
        try {
            const stamped = await stampPropertyPin(pool, propertyId, {
                lat: pin.lat,
                lng: pin.lng,
                source: opts.pinSource || 'geocode',
                accuracyM: opts.pinAccuracyM ?? null,
                observedAt: intel.updated_at || null,
            });
            saved.pin_written = stamped.written;
            saved.pin_source = stamped.source || null;
            saved.pin_skip_reason = stamped.written ? null : stamped.reason || null;
        } catch (err) {
            // A pin write must never lose the location_intel we just measured.
            console.warn(`[locationIntel] pin stamp skipped for ${propertyId}: ${err.message}`);
            saved.pin_written = false;
            saved.pin_skip_reason = err.message;
        }
    }
    return saved;
}

/**
 * Enrich a single property. Skips if fresh unless force=true.
 */
async function enrichProperty(pool, row, opts = {}) {
    const force = !!opts.force;
    if (!force && isFresh(row.location_intel)) {
        return { status: 'skipped_fresh', id: String(row.id), property_id: row.property_id };
    }
    const beforeDesc = typeof row.description === 'string' ? row.description : null;
    const beforeOverview = typeof row.overview === 'string' ? row.overview : null;
    const beforePlan = row.payment_plan != null ? String(row.payment_plan) : null;

    const intel = await buildLocationIntel(row, opts);
    if (!intel.anchors.length) {
        return {
            status: 'skipped_no_anchors',
            id: String(row.id),
            property_id: row.property_id,
            reason: 'Distance Matrix returned no OK elements',
        };
    }

    const saved = await persistLocationIntel(pool, row.id, intel, {
        pinSource: opts.pinSource || 'geocode',
    });
    if (!saved) {
        return { status: 'failed', id: String(row.id), error: 'UPDATE returned no row' };
    }

    // Post-write integrity check — descriptions must be untouched
    const { rows: check } = await pool.query(
        `SELECT description, overview, payment_plan FROM properties WHERE id::text = $1`,
        [String(row.id)],
    );
    const after = check[0] || {};
    const descUntouched =
        (beforeDesc || null) === (after.description || null) &&
        (beforeOverview || null) === (after.overview || null) &&
        (beforePlan || null) === (after.payment_plan != null ? String(after.payment_plan) : null);

    return {
        status: 'enriched',
        id: String(row.id),
        property_id: row.property_id || saved.property_id,
        anchors: intel.anchors.length,
        area_slug: intel.area_slug,
        descriptions_untouched: descUntouched,
        pin_written: saved.pin_written === true,
        pin_source: saved.pin_source || null,
        pin_skip_reason: saved.pin_skip_reason || null,
    };
}

/**
 * Batch enrich. Rate-limited. Never rewrites listing copy.
 *
 * @param {object} pool
 * @param {object} opts
 * @param {string} [opts.city]
 * @param {number} [opts.limit]
 * @param {boolean} [opts.force]
 * @param {number} [opts.delayMs] — pause between listings
 */
async function enrichBatch(pool, opts = {}) {
    const key = mapsApiKey();
    if (!key) {
        const err = new Error('GOOGLE_MAPS_KEY / GOOGLE_MAPS_API_KEY not configured');
        err.code = 'NO_MAPS_KEY';
        throw err;
    }
    console.info(`[locationIntel] using maps key ${maskKey(key)}`);

    const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 200, 1), 500);
    const delayMs = Math.max(parseInt(opts.delayMs, 10) || 400, 100);
    const force = !!opts.force;
    const city = opts.city ? String(opts.city).trim() : null;

    const conditions = [
        `deleted_at IS NULL`,
        `(
            (latitude IS NOT NULL AND longitude IS NOT NULL)
            OR COALESCE(NULLIF(TRIM(address), ''), NULLIF(TRIM(location), '')) IS NOT NULL
        )`,
    ];
    const values = [];
    let idx = 1;

    if (city) {
        conditions.push(`LOWER(COALESCE(city, '')) LIKE $${idx++}`);
        values.push(`%${city.toLowerCase()}%`);
    }
    if (!force) {
        // Prefer rows missing intel or stale (>30d).
        // Use safe timestamp parse — invalid updated_at must not abort the query.
        conditions.push(
            `(location_intel IS NULL
              OR COALESCE(location_intel->>'updated_at', '') = ''
              OR CASE
                   WHEN (location_intel->>'updated_at') ~ '^\\d{4}-'
                   THEN (location_intel->>'updated_at')::timestamptz
                        < NOW() - make_interval(days => ${FRESH_DAYS})
                   ELSE TRUE
                 END)`,
        );
    }

    values.push(limit);
    const sql = `
        SELECT id, property_id, title, address, location, neighborhood,
               city, latitude, longitude, location_intel,
               description, overview, payment_plan
        FROM properties
        WHERE ${conditions.join(' AND ')}
        ORDER BY
            CASE WHEN location_intel IS NULL THEN 0 ELSE 1 END,
            updated_at DESC NULLS LAST
        LIMIT $${idx}
    `;

    const { rows } = await pool.query(sql, values);
    const summary = {
        ok: true,
        maps_key: maskKey(key),
        scanned: rows.length,
        enriched: 0,
        skipped_fresh: 0,
        skipped_no_anchors: 0,
        failed: 0,
        pins_written: 0,
        descriptions_untouched: true,
        results: [],
        failures: [],
    };

    for (const row of rows) {
        try {
            const result = await enrichProperty(pool, row, { force, key });
            summary.results.push(result);
            if (result.status === 'enriched') {
                summary.enriched += 1;
                if (result.pin_written) summary.pins_written += 1;
                if (result.descriptions_untouched === false) {
                    summary.descriptions_untouched = false;
                    console.error(
                        `[locationIntel] DESCRIPTION MUTATION DETECTED for ${row.id} — investigate immediately`,
                    );
                }
            } else if (result.status === 'skipped_fresh') {
                summary.skipped_fresh += 1;
            } else if (result.status === 'skipped_no_anchors') {
                summary.skipped_no_anchors += 1;
            } else {
                summary.failed += 1;
                summary.failures.push(result);
            }
        } catch (err) {
            summary.failed += 1;
            const failure = {
                status: 'failed',
                id: String(row.id),
                property_id: row.property_id,
                error: err.message,
                code: err.code || null,
            };
            summary.failures.push(failure);
            console.error(`[locationIntel] fail ${row.id}:`, err.message);
        }
        await sleep(delayMs);
    }

    console.info(
        '[locationIntel] batch done',
        JSON.stringify({
            scanned: summary.scanned,
            enriched: summary.enriched,
            skipped_fresh: summary.skipped_fresh,
            skipped_no_anchors: summary.skipped_no_anchors,
            failed: summary.failed,
            pins_written: summary.pins_written,
            descriptions_untouched: summary.descriptions_untouched,
        }),
    );
    return summary;
}

module.exports = {
    FRESH_DAYS,
    mapsApiKey,
    maskKey,
    isFresh,
    normalizeAreaSlug,
    extractNamedAnchors,
    buildLocationIntel,
    persistLocationIntel,
    enrichProperty,
    enrichBatch,
    AREA_PACK_DEFAULTS,
};
