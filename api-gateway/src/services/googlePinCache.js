/**
 * Google-derived coordinate lifecycle.
 *
 * Google Maps Platform Service Specific Terms §6.3.1 permits caching Places
 * and Geocoding content for at most 30 consecutive calendar days. Holding a
 * geocoded lat/lng in `properties.latitude` / `longitude` indefinitely sits
 * outside that. `place_id` and `pano_id` are explicitly exempt and may be
 * stored permanently, which is what makes the fix cheap: keep the identifier
 * forever, treat the coordinate as perishable.
 *
 * The rules this module enforces:
 *
 *   OUR OWN PINS ARE OURS. capture_gps, field_gps, ops_verified and manual
 *   coordinates are our own observations. They never expire, are never
 *   refreshed from Google, and nothing here touches them.
 *
 *   ONLY EXPLICITLY GOOGLE-DERIVED PINS EXPIRE. A pin is expirable only when
 *   `pin_google_fetched_at` is set. Legacy rows with an unattributable origin
 *   are left alone rather than being guessed at and deleted, so no existing
 *   listing loses its pin to this change.
 *
 *   PREFER OPEN DATA. On expiry we first try to re-derive the coordinate from
 *   Overture / Open Buildings / OSM. An open-data pin is ours to keep and the
 *   clock stops. Only if that fails do we re-fetch from Google via the stored
 *   place_id, which both restores the coordinate and legitimately restarts
 *   the 30-day window.
 *
 *   EXPIRY IS NOT DELETION OF THE RECORD. If everything fails we clear the
 *   coordinate but keep place_id and pano_id, so the listing can be re-pinned
 *   later without another text search.
 */

'use strict';

const { normalizePinSource, isUsableCoordinate } = require('./pinProvenance');

/** §6.3.1: 30 consecutive calendar days. */
const MAX_CACHE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Sources that are our own observation and are outside this policy entirely. */
const OUR_OWN_SOURCES = ['capture_gps', 'field_gps', 'ops_verified', 'manual'];

/** Sources a Google coordinate can arrive under. */
const GOOGLE_SOURCES = ['geocode', 'google_places'];

const PLACE_ID_NOTE =
    'place_id and pano_id are stored permanently; they are exempt from the 30-day coordinate caching limit.';

function toDate(v) {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
}

function ageDays(fetchedAt, now = Date.now()) {
    const d = toDate(fetchedAt);
    if (!d) return null;
    return (now - d.getTime()) / DAY_MS;
}

/**
 * What kind of pin is this, and may we still use the coordinate?
 *
 * @param {object} row  needs pin_source, pin_google_fetched_at, latitude, longitude
 * @param {number} [now] epoch ms, injectable for tests
 */
function classifyPin(row, now = Date.now()) {
    const source = normalizePinSource(row && row.pin_source);
    const hasCoord = isUsableCoordinate(row && row.latitude, row && row.longitude);
    const fetchedAt = row && row.pin_google_fetched_at;

    if (OUR_OWN_SOURCES.includes(source)) {
        return {
            vendor: 'ours',
            source,
            expirable: false,
            expired: false,
            age_days: null,
            has_coordinate: hasCoord,
            reason: 'our own observation — outside the Google caching terms',
        };
    }

    if (!fetchedAt) {
        // Unattributable. We do not know it came from Google, so we do not
        // delete it — guessing here would break live listings for no gain.
        return {
            vendor: GOOGLE_SOURCES.includes(source) ? 'google_untimestamped' : 'unknown',
            source,
            expirable: false,
            expired: false,
            age_days: null,
            has_coordinate: hasCoord,
            needs_timestamp: GOOGLE_SOURCES.includes(source),
            reason: 'no fetch timestamp recorded',
        };
    }

    const age = ageDays(fetchedAt, now);
    return {
        vendor: 'google',
        source,
        expirable: true,
        expired: age != null && age >= MAX_CACHE_DAYS,
        age_days: age == null ? null : Math.round(age * 10) / 10,
        days_remaining: age == null ? null : Math.max(0, Math.round((MAX_CACHE_DAYS - age) * 10) / 10),
        has_coordinate: hasCoord,
        reason:
            age != null && age >= MAX_CACHE_DAYS
                ? `Google coordinate is ${Math.floor(age)} days old; the 30-day cache limit has passed`
                : 'within the 30-day window',
    };
}

/** May the report use this coordinate right now? */
function usablePin(row, now = Date.now()) {
    const c = classifyPin(row, now);
    if (!c.has_coordinate) return { ok: false, classification: c, reason: 'no_coordinate' };
    if (c.expired) return { ok: false, classification: c, reason: 'google_cache_expired' };
    return {
        ok: true,
        classification: c,
        lat: Number(row.latitude),
        lng: Number(row.longitude),
    };
}

/**
 * Re-derive a coordinate from open data so we stop depending on Google's.
 *
 * Looks for an Overture building containing, or nearest to, the last known
 * position. Overture is ODbL and the store is internal, so the resulting
 * coordinate is ours to keep indefinitely.
 *
 * Returns null when the building store is absent or nothing is close enough —
 * a missing footprint is never treated as a finding about the property.
 */
async function deriveFromOpenData(db, { lat, lng, withinM = 40 } = {}) {
    if (!db || typeof db.query !== 'function') return null;
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;
    try {
        const { rows } = await db.query(
            `SELECT gers_id,
                    ST_Y(ST_Centroid(geom::geometry)) AS lat,
                    ST_X(ST_Centroid(geom::geometry)) AS lng,
                    ST_Distance(geom::geography,
                                ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS distance_m
               FROM overture_buildings
              WHERE ST_DWithin(geom::geography,
                               ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography,
                               $3)
              ORDER BY distance_m ASC
              LIMIT 1`,
            [Number(lng), Number(lat), withinM],
        );
        const r = rows[0];
        if (!r) return null;
        return {
            lat: Number(r.lat),
            lng: Number(r.lng),
            source: 'overture_building_centroid',
            gers_id: r.gers_id || null,
            distance_from_google_m: Math.round(Number(r.distance_m) || 0),
            attribution: 'Building footprints © Overture Maps Foundation contributors, ODbL.',
        };
    } catch (err) {
        if (!/relation .* does not exist/i.test(err.message)) {
            console.warn('[googlePinCache] open-data derivation skipped:', err.message);
        }
        return null;
    }
}

/**
 * Re-fetch a coordinate from Google using the stored place_id.
 *
 * This is the legitimate way to hold a Google coordinate for longer than 30
 * days: keep the exempt identifier, and fetch the perishable part again when
 * you need it. One Place Details call, location field only.
 */
async function refreshFromPlaceId(placeId, opts = {}) {
    const id = String(placeId || '').trim();
    if (!id) return null;
    const key =
        opts.key ||
        (
            process.env.GOOGLE_MAPS_KEY ||
            process.env.GOOGLE_MAPS_API_KEY ||
            process.env.GOOGLE_CLOUD_API_KEY ||
            ''
        ).trim();
    if (!key) return null;
    try {
        const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`, {
            headers: {
                'X-Goog-Api-Key': key,
                'X-Goog-FieldMask': 'id,location',
            },
            signal: AbortSignal.timeout(opts.timeoutMs || 8000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        const lat = data && data.location && Number(data.location.latitude);
        const lng = data && data.location && Number(data.location.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        return { lat, lng, source: 'google_places', fetched_at: new Date().toISOString() };
    } catch {
        return null;
    }
}

/**
 * Bring one property back into compliance.
 *
 * open data → stored place_id → clear the coordinate. In that order, because
 * each step is preferable to the next.
 */
async function refreshProperty(db, row, opts = {}) {
    const now = opts.now || Date.now();
    const c = classifyPin(row, now);
    const id = String(row.id != null ? row.id : row.property_id);

    if (!c.expirable || !c.expired) {
        return { id, action: 'skipped', classification: c };
    }

    // 1. Open data — best outcome, the clock stops entirely.
    const open = await deriveFromOpenData(db, { lat: row.latitude, lng: row.longitude });
    if (open) {
        await db.query(
            `UPDATE properties
                SET latitude = $2,
                    longitude = $3,
                    pin_source = 'open_data',
                    pin_google_fetched_at = NULL,
                    pin_observed_at = NOW(),
                    updated_at = NOW()
              WHERE id::text = $1`,
            [id, open.lat, open.lng],
        );
        return { id, action: 'rederived_from_open_data', ...open, classification: c };
    }

    // 2. Re-fetch via the exempt identifier, restarting the window honestly.
    if (row.google_place_id && opts.allowGoogleRefresh !== false) {
        const fresh = await refreshFromPlaceId(row.google_place_id, opts);
        if (fresh) {
            await db.query(
                `UPDATE properties
                    SET latitude = $2,
                        longitude = $3,
                        pin_google_fetched_at = NOW(),
                        updated_at = NOW()
                  WHERE id::text = $1`,
                [id, fresh.lat, fresh.lng],
            );
            return { id, action: 'refetched_from_place_id', ...fresh, classification: c };
        }
    }

    // 3. Nothing worked. Drop the perishable part, keep the durable handles.
    await db.query(
        `UPDATE properties
            SET latitude = NULL,
                longitude = NULL,
                pin_google_fetched_at = NULL,
                updated_at = NOW()
          WHERE id::text = $1`,
        [id],
    );
    return { id, action: 'coordinate_expired_and_cleared', classification: c, note: PLACE_ID_NOTE };
}

/**
 * Sweep expired Google coordinates. Safe to run on a schedule.
 *
 * Only ever selects rows carrying a `pin_google_fetched_at` older than the
 * limit, so our own pins and unattributable legacy pins are never in scope.
 */
async function sweepExpiredGooglePins(db, opts = {}) {
    const limit = Math.min(Math.max(Number(opts.limit) || 200, 1), 2000);
    const summary = {
        scanned: 0,
        rederived_from_open_data: 0,
        refetched_from_place_id: 0,
        coordinate_expired_and_cleared: 0,
        skipped: 0,
        failed: 0,
        results: [],
    };

    let rows = [];
    try {
        const res = await db.query(
            `SELECT id, property_id, latitude, longitude, pin_source,
                    pin_google_fetched_at, google_place_id
               FROM properties
              WHERE deleted_at IS NULL
                AND pin_google_fetched_at IS NOT NULL
                AND pin_google_fetched_at < NOW() - make_interval(days => ${MAX_CACHE_DAYS})
              ORDER BY pin_google_fetched_at ASC
              LIMIT $1`,
            [limit],
        );
        rows = res.rows || [];
    } catch (err) {
        return { ...summary, error: err.message };
    }

    summary.scanned = rows.length;
    for (const row of rows) {
        try {
            const r = await refreshProperty(db, row, opts);
            summary.results.push(r);
            if (summary[r.action] != null) summary[r.action] += 1;
        } catch (err) {
            summary.failed += 1;
            summary.results.push({ id: String(row.id), action: 'failed', error: err.message });
        }
    }
    return summary;
}

/**
 * Record a Google coordinate the moment we take one, with its fetch time and
 * the durable identifiers. Without the timestamp the coordinate is
 * unattributable and the sweeper will correctly leave it alone forever, so
 * every Google write must come through here.
 */
async function stampGoogleDerivedPin(db, propertyId, { lat, lng, placeId, panoId, fetchedAt } = {}) {
    if (!isUsableCoordinate(lat, lng)) return { written: false, reason: 'coordinate_not_usable' };
    const { rows } = await db.query(
        `UPDATE properties
            SET latitude = $2,
                longitude = $3,
                pin_source = 'geocode',
                pin_google_fetched_at = $4,
                google_place_id = COALESCE($5, google_place_id),
                google_pano_id = COALESCE($6, google_pano_id),
                pin_observed_at = NOW(),
                updated_at = NOW()
          WHERE id::text = $1
            AND deleted_at IS NULL
            AND pin_source NOT IN ('capture_gps','field_gps','ops_verified','manual')
        RETURNING id`,
        [
            String(propertyId),
            Number(lat),
            Number(lng),
            toDate(fetchedAt) || new Date(),
            placeId || null,
            panoId || null,
        ],
    );
    return { written: rows.length > 0, note: PLACE_ID_NOTE };
}

/** Store the exempt identifiers without touching any coordinate. */
async function rememberDurableIds(db, propertyId, { placeId, panoId } = {}) {
    if (!placeId && !panoId) return { written: false };
    const { rows } = await db.query(
        `UPDATE properties
            SET google_place_id = COALESCE($2, google_place_id),
                google_pano_id  = COALESCE($3, google_pano_id),
                updated_at = NOW()
          WHERE id::text = $1 AND deleted_at IS NULL
        RETURNING id`,
        [String(propertyId), placeId || null, panoId || null],
    );
    return { written: rows.length > 0, note: PLACE_ID_NOTE };
}

module.exports = {
    MAX_CACHE_DAYS,
    DAY_MS,
    OUR_OWN_SOURCES,
    GOOGLE_SOURCES,
    PLACE_ID_NOTE,
    ageDays,
    classifyPin,
    usablePin,
    deriveFromOpenData,
    refreshFromPlaceId,
    refreshProperty,
    sweepExpiredGooglePins,
    stampGoogleDerivedPin,
    rememberDurableIds,
};
