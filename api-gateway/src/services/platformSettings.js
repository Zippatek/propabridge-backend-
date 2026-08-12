/**
 * Persistent platform settings (admin-togglable feature flags).
 *
 * DB row wins when present; otherwise env defaults apply.
 * Earth Engine default is ON (EARTH_ENGINE_ENABLED unset / true) so prod
 * behavior is unchanged until an admin flips the toggle.
 */

'use strict';

const { pool } = require('../config/database');

const KEY_EARTH_ENGINE = 'earth_engine_enabled';
const CACHE_TTL_MS = 5_000;

/** @type {{ value: boolean | null, at: number, source: string | null }} */
let _eeCache = { value: null, at: 0, source: null };

function envEarthEngineDefault() {
    const v = process.env.EARTH_ENGINE_ENABLED;
    if (v == null || String(v).trim() === '') return true;
    return !['0', 'false', 'off', 'no'].includes(String(v).trim().toLowerCase());
}

function parseEnabled(raw) {
    if (typeof raw === 'boolean') return raw;
    if (raw && typeof raw === 'object' && typeof raw.enabled === 'boolean') return raw.enabled;
    if (typeof raw === 'string') {
        return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
    }
    return true;
}

async function ensurePlatformSettingsTable() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS platform_settings (
                key TEXT PRIMARY KEY,
                value JSONB NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_by TEXT
            );
        `);
        return { ok: true };
    } catch (e) {
        console.error('[Startup] platform_settings table skipped (non-fatal):', e.message);
        return { ok: false, error: e.message };
    } finally {
        client.release();
    }
}

/**
 * @returns {Promise<{ enabled: boolean, source: 'db' | 'env_default', updated_at?: string | null, updated_by?: string | null }>}
 */
async function getEarthEngineSetting() {
    if (_eeCache.value != null && Date.now() - _eeCache.at < CACHE_TTL_MS) {
        return {
            enabled: _eeCache.value,
            source: /** @type {'db' | 'env_default'} */ (_eeCache.source || 'env_default'),
        };
    }

    try {
        const { rows } = await pool.query(
            `SELECT value, updated_at, updated_by FROM platform_settings WHERE key = $1`,
            [KEY_EARTH_ENGINE],
        );
        if (rows[0]) {
            const enabled = parseEnabled(rows[0].value);
            _eeCache = { value: enabled, at: Date.now(), source: 'db' };
            return {
                enabled,
                source: 'db',
                updated_at: rows[0].updated_at ? new Date(rows[0].updated_at).toISOString() : null,
                updated_by: rows[0].updated_by || null,
            };
        }
    } catch (e) {
        console.warn('[platformSettings] earth_engine read failed, using env default:', e.message);
    }

    const enabled = envEarthEngineDefault();
    _eeCache = { value: enabled, at: Date.now(), source: 'env_default' };
    return { enabled, source: 'env_default', updated_at: null, updated_by: null };
}

async function isEarthEngineEnabled() {
    const s = await getEarthEngineSetting();
    return s.enabled;
}

/**
 * @param {boolean} enabled
 * @param {string | null} [updatedBy]
 */
async function setEarthEngineEnabled(enabled, updatedBy = null) {
    const on = !!enabled;
    await pool.query(
        `INSERT INTO platform_settings (key, value, updated_at, updated_by)
         VALUES ($1, $2::jsonb, NOW(), $3)
         ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value,
               updated_at = NOW(),
               updated_by = EXCLUDED.updated_by`,
        [KEY_EARTH_ENGINE, JSON.stringify({ enabled: on }), updatedBy || null],
    );
    _eeCache = { value: on, at: Date.now(), source: 'db' };
    return getEarthEngineSetting();
}

function invalidateEarthEngineCache() {
    _eeCache = { value: null, at: 0, source: null };
}

const EE_COST_NOTE =
    'Off stops Earth Engine API/compute usage (Sentinel temporal). ' +
    'The Google Earth Engine Basic Subscription may still bill until cancelled in GCP Console.';

module.exports = {
    KEY_EARTH_ENGINE,
    EE_COST_NOTE,
    ensurePlatformSettingsTable,
    getEarthEngineSetting,
    isEarthEngineEnabled,
    setEarthEngineEnabled,
    invalidateEarthEngineCache,
    envEarthEngineDefault,
};
