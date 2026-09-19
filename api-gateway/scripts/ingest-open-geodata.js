#!/usr/bin/env node
/**
 * Load open geodata into PostGIS: Overture buildings, Overture divisions and
 * GRID3 Nigeria Settlement Extents v4.1.
 *
 * Targets FCT, Kaduna and Niger to start. Those three cover where L1 orders
 * actually land today; extending to another state is a bbox in STATE_BBOX.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * LICENSING — READ BEFORE PUBLISHING ANYTHING
 *
 *   Overture / Microsoft / OSM / GRID3 are ODbL. The PostGIS store this
 *   script populates is INTERNAL. Publishing a report that cites a footprint
 *   area is Produced Work and is fine. Republishing the conflated database,
 *   or shipping it to a customer, would trigger ODbL share-alike.
 *
 *   Google Open Buildings (reaching us through Overture's conflation) is
 *   CC BY 4.0 and requires attribution wherever the data is shown.
 *
 *   buildingCandidates.attributions() returns the lines to render.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * RUNNING IT
 *
 *   Overture is published as GeoParquet on S3/Azure and is many gigabytes for
 *   Nigeria. Do NOT try to stream that through Node. The supported path uses
 *   DuckDB to pull a bbox subset and write GeoJSONL, then this script loads
 *   the extract:
 *
 *     # 1. Extract a bbox subset with DuckDB (spatial + httpfs extensions)
 *     duckdb -c "
 *       INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs;
 *       COPY (
 *         SELECT id AS gers_id, names.primary AS name, class,
 *                num_floors, height, sources,
 *                ST_AsText(geometry) AS wkt
 *         FROM read_parquet('s3://overturemaps-us-west-2/release/2026-08-20.0/theme=buildings/type=building/*', hive_partitioning=1)
 *         WHERE bbox.xmin > 6.6 AND bbox.xmax < 7.6
 *           AND bbox.ymin > 8.4 AND bbox.ymax < 9.4
 *       ) TO 'fct-buildings.jsonl' (FORMAT JSON);
 *     "
 *
 *     # 2. Load it
 *     node api-gateway/scripts/ingest-open-geodata.js \
 *          --buildings fct-buildings.jsonl --release 2026-08-20.0
 *
 *   GRID3 Nigeria Settlement Extents v4.1 is a GeoPackage from grid3.org.
 *   Convert with ogr2ogr, then load:
 *
 *     ogr2ogr -f GeoJSONSeq grid3-fct.jsonl NGA_SettlementExtents_v4_1.gpkg \
 *             -where "state_name IN ('Federal Capital Territory','Kaduna','Niger')"
 *     node api-gateway/scripts/ingest-open-geodata.js --districts grid3-fct.jsonl \
 *          --district-source grid3_settlement_extents
 *
 *   Open Buildings per-S2-cell thresholds (a small CSV from Google):
 *     node api-gateway/scripts/ingest-open-geodata.js --thresholds thresholds.csv
 *
 * FIXTURES
 *
 *   --fixtures loads the tiny committed sample in data/geofixtures/. That is
 *   what makes candidate ranking unit-testable without a multi-gigabyte
 *   download. It is a handful of polygons, NOT production coverage, and the
 *   script says so loudly on completion.
 */

'use strict';

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const fs = require('fs');
const path = require('path');
const readline = require('readline');

/** Bounding boxes for the states we start with. */
const STATE_BBOX = {
    FCT: { minLng: 6.6, maxLng: 7.6, minLat: 8.4, maxLat: 9.4 },
    Kaduna: { minLng: 6.0, maxLng: 9.0, minLat: 9.0, maxLat: 11.5 },
    Niger: { minLng: 3.6, maxLng: 7.8, minLat: 8.4, maxLat: 11.4 },
};

const BATCH = 500;

function arg(name, fallback = null) {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return fallback;
    const next = process.argv[i + 1];
    return next && !next.startsWith('--') ? next : true;
}

function normalizeDistrictName(name) {
    return String(name || '')
        .toLowerCase()
        .replace(/\b(district|area council|lga|local government( area)?)\b/g, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

async function* readJsonl(file) {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
        const t = line.trim();
        if (!t) continue;
        try {
            yield JSON.parse(t);
        } catch {
            /* a malformed line is skipped, never guessed at */
        }
    }
}

/** Accept either WKT (DuckDB ST_AsText) or GeoJSON geometry. */
function geomSql(row, paramIndex) {
    if (row.wkt) return { sql: `ST_GeomFromText($${paramIndex}, 4326)`, value: row.wkt };
    const g = row.geometry || row.geom;
    if (g) return { sql: `ST_GeomFromGeoJSON($${paramIndex})`, value: JSON.stringify(g) };
    return null;
}

/** Overture's `sources` is an array of records; we want the dataset names. */
function normalizeSources(raw) {
    if (!raw) return ['overture'];
    const list = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for (const s of list) {
        const name = typeof s === 'string' ? s : s && (s.dataset || s.name);
        if (!name) continue;
        const n = String(name).toLowerCase();
        if (n.includes('openstreetmap') || n === 'osm') out.push('osm');
        else if (n.includes('microsoft')) out.push('microsoft');
        else if (n.includes('google') || n.includes('open buildings')) out.push('google_open_buildings');
        else if (n.includes('esri')) out.push('esri');
        else out.push(n.replace(/[^a-z0-9_]/g, '_').slice(0, 40));
    }
    return out.length ? [...new Set(out)] : ['overture'];
}

async function loadBuildings(db, file, release) {
    let n = 0;
    let skipped = 0;
    let batch = [];

    const flush = async () => {
        if (!batch.length) return;
        for (const row of batch) {
            const g = geomSql(row, 8);
            if (!g) {
                skipped++;
                continue;
            }
            try {
                await db.query(
                    `INSERT INTO overture_buildings
                        (gers_id, sources, confidence, name, class, num_floors, height_m, geom, release)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,${g.sql},$9)
                     ON CONFLICT (gers_id) WHERE gers_id IS NOT NULL DO UPDATE SET
                        sources = EXCLUDED.sources,
                        confidence = EXCLUDED.confidence,
                        name = EXCLUDED.name,
                        class = EXCLUDED.class,
                        num_floors = EXCLUDED.num_floors,
                        height_m = EXCLUDED.height_m,
                        geom = EXCLUDED.geom,
                        release = EXCLUDED.release,
                        loaded_at = NOW()`,
                    [
                        row.gers_id || row.id || null,
                        normalizeSources(row.sources),
                        row.confidence != null ? Number(row.confidence) : null,
                        row.name || (row.names && row.names.primary) || null,
                        row.class || null,
                        row.num_floors != null ? parseInt(row.num_floors, 10) : null,
                        row.height != null ? Number(row.height) : row.height_m != null ? Number(row.height_m) : null,
                        g.value,
                        release || null,
                    ],
                );
                n++;
            } catch (e) {
                skipped++;
                if (skipped <= 3) console.warn(`  skip: ${e.message}`);
            }
        }
        batch = [];
        process.stdout.write(`\r  buildings loaded: ${n}   skipped: ${skipped}`);
    };

    for await (const row of readJsonl(file)) {
        batch.push(row);
        if (batch.length >= BATCH) await flush();
    }
    await flush();
    process.stdout.write('\n');
    return { loaded: n, skipped };
}

async function loadDistricts(db, file, source) {
    let n = 0;
    let skipped = 0;
    for await (const row of readJsonl(file)) {
        const props = row.properties || row;
        const name =
            props.name || props.NAME || props.settlement_name || props.localadmin || props.district || null;
        if (!name) {
            skipped++;
            continue;
        }
        const g = geomSql(row, 7);
        if (!g) {
            skipped++;
            continue;
        }
        try {
                await db.query(
                    `INSERT INTO district_boundaries
                        (name, name_normalized, state, lga, source, source_id, geom)
                     VALUES ($1,$2,$3,$4,$5,$6, ST_Multi(${g.sql}))
                     ON CONFLICT (source, source_id) WHERE source_id IS NOT NULL DO UPDATE SET
                        name = EXCLUDED.name,
                        name_normalized = EXCLUDED.name_normalized,
                        state = EXCLUDED.state,
                        geom = EXCLUDED.geom,
                        loaded_at = NOW()`,
                [
                    String(name),
                    normalizeDistrictName(name),
                    props.state || props.state_name || props.STATE || null,
                    props.lga || props.lga_name || null,
                    source,
                    props.id || props.source_id || props.fid || null,
                    g.value,
                ],
            );
            n++;
        } catch (e) {
            skipped++;
            if (skipped <= 3) console.warn(`  skip: ${e.message}`);
        }
    }
    return { loaded: n, skipped };
}

/**
 * Google's per-S2-cell 90%-precision thresholds. Two columns: token, value.
 *
 * This is what makes the confidence filter mean anything — the per-building
 * score is an uncalibrated ranking, so a single global cutoff says different
 * things in different cells.
 */
async function loadThresholds(db, file, release) {
    const text = fs.readFileSync(file, 'utf8');
    let n = 0;
    for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || /^s2|^cell|^#/i.test(t)) continue;
        const [token, value] = t.split(/[,;\t]/).map((s) => s && s.trim());
        const threshold = Number(value);
        if (!token || !Number.isFinite(threshold)) continue;
        await db.query(
            `INSERT INTO open_buildings_s2_thresholds (s2_token, s2_level, threshold, release)
             VALUES ($1, 4, $2, $3)
             ON CONFLICT (s2_token) DO UPDATE SET
                threshold = EXCLUDED.threshold,
                release = EXCLUDED.release,
                loaded_at = NOW()`,
            [token, threshold, release || null],
        );
        n++;
    }
    return { loaded: n };
}

async function main() {
    const useFixtures = Boolean(arg('fixtures', false));
    const buildingsFile = useFixtures
        ? path.join(__dirname, '..', 'data', 'geofixtures', 'buildings.jsonl')
        : arg('buildings');
    const districtsFile = useFixtures
        ? path.join(__dirname, '..', 'data', 'geofixtures', 'districts.jsonl')
        : arg('districts');
    const thresholdsFile = useFixtures
        ? path.join(__dirname, '..', 'data', 'geofixtures', 's2-thresholds.csv')
        : arg('thresholds');
    const release = arg('release', useFixtures ? 'fixture' : null);
    const districtSource = arg('district-source', useFixtures ? 'grid3_settlement_extents' : 'overture_divisions');

    if (!buildingsFile && !districtsFile && !thresholdsFile) {
        console.error('Nothing to do. Pass --buildings / --districts / --thresholds, or --fixtures.');
        console.error('See the header of this file for the DuckDB and ogr2ogr extraction commands.');
        process.exit(1);
    }

    let db;
    try {
    const { Pool } = require('pg');
    const host = process.env.INGEST_DB_HOST || process.env.DB_HOST;
    const database = process.env.INGEST_DB_NAME || process.env.DB_NAME;
    const user = process.env.INGEST_DB_USER || process.env.DB_USER;
    const password = process.env.INGEST_DB_PASSWORD || process.env.DB_PASS || process.env.DB_PASSWORD;
    const port = Number(process.env.INGEST_DB_PORT || process.env.DB_PORT || 5432);
    if (!host || !database || !user) {
        throw new Error('DB_HOST / DB_NAME / DB_USER (or INGEST_DB_*) required — refusing pg-mem');
    }
    db = new Pool({
        host,
        port,
        database,
        user,
        password,
        connectionTimeoutMillis: 15000,
        ssl: String(process.env.DB_SSL || '').toLowerCase() === 'true' ? { rejectUnauthorized: false } : undefined,
    });
    await db.query('SELECT 1');
    const ext = await db.query("SELECT extname FROM pg_extension WHERE extname = 'postgis'");
    if (!ext.rows.length) {
        throw new Error('PostGIS is not installed on this database (CREATE EXTENSION postgis)');
    }
    console.log(`Connected to ${database} on ${host}:${port} (PostGIS ok)`);
    } catch (e) {
        console.error(`No database connection: ${e.message}`);
        console.error('Set DB_HOST / DB_NAME / DB_USER / DB_PASSWORD (or DATABASE_URL) and retry.');
        process.exit(1);
    }

    const summary = {};
    if (districtsFile) {
        console.log(`Loading districts from ${districtsFile} as ${districtSource}…`);
        summary.districts = await loadDistricts(db, districtsFile, districtSource);
        console.log(`  districts: ${JSON.stringify(summary.districts)}`);
    }
    if (buildingsFile) {
        console.log(`Loading buildings from ${buildingsFile}…`);
        summary.buildings = await loadBuildings(db, buildingsFile, release);
    }
    if (thresholdsFile) {
        console.log(`Loading Open Buildings S2 thresholds from ${thresholdsFile}…`);
        summary.thresholds = await loadThresholds(db, thresholdsFile, release);
        console.log(`  thresholds: ${JSON.stringify(summary.thresholds)}`);
    }

    try {
        const counts = await db.query(`
            SELECT
              (SELECT COUNT(*)::int FROM overture_buildings) AS overture_buildings,
              (SELECT COUNT(*)::int FROM district_boundaries WHERE source = 'grid3_settlement_extents') AS grid3_districts,
              (SELECT COUNT(*)::int FROM district_boundaries WHERE source = 'overture_divisions') AS overture_divisions,
              (SELECT COUNT(*)::int FROM district_boundaries) AS district_boundaries_total
        `);
        summary.table_counts = counts.rows[0];
        console.log('\nPostGIS row counts:', JSON.stringify(summary.table_counts));
    } catch (e) {
        console.warn('Could not read row counts (tables may not exist yet):', e.message);
    }

    console.log('\nDone.');
    console.log(JSON.stringify(summary, null, 2));

    if (useFixtures) {
        console.log(
            '\n*** FIXTURES ONLY ***\n' +
            'This loaded the small committed sample so candidate ranking can be exercised\n' +
            'end to end. It is NOT production coverage. Load FCT / Kaduna / Niger with:\n' +
            '  bash api-gateway/scripts/geo/ingest_fct_kaduna_niger.sh\n',
        );
    }
    console.log(
        'Attribution reminder: Overture / OSM / Microsoft / GRID3 are ODbL and this store is\n' +
        'internal. Google Open Buildings is CC BY 4.0. Render attributions wherever shown.',
    );
    try {
        if (db) await db.end();
    } catch { /* ignore */ }
    process.exit(0);
}

if (require.main === module) {
    main().catch((e) => {
        console.error('ingest failed:', e);
        process.exit(1);
    });
}

module.exports = { STATE_BBOX, normalizeDistrictName, normalizeSources, geomSql, readJsonl };
