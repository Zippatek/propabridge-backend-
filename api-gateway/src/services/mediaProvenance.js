/**
 * Durable media provenance: pixel dHash (via sharp), real EXIF GPS, content hash.
 * Replaces the byte-sampling "perceptual" hash and ephemeral JSON store.
 */

'use strict';

const crypto = require('crypto');
const sharp = require('sharp');

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Difference hash on decoded pixels (9×8 greyscale). Not file-byte sampling.
 */
async function perceptualHashFromImageBuffer(buffer) {
    const { data } = await sharp(buffer)
        .rotate()
        .greyscale()
        .resize(9, 8, { fit: 'fill' })
        .raw()
        .toBuffer({ resolveWithObject: true });

    let bits = BigInt(0);
    let bit = 0;
    for (let y = 0; y < 8; y += 1) {
        for (let x = 0; x < 8; x += 1) {
            const left = data[y * 9 + x];
            const right = data[y * 9 + x + 1];
            if (left < right) bits |= BigInt(1) << BigInt(bit);
            bit += 1;
        }
    }
    return bits.toString(16).padStart(16, '0');
}

function hammingDistanceHex(a, b) {
    if (!a || !b) return 64;
    try {
        let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
        let count = 0;
        while (x > 0n) {
            count += Number(x & 1n);
            x >>= 1n;
        }
        return count;
    } catch {
        return 64;
    }
}

function readU16(buf, offset, le) {
    return le ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
}

function readU32(buf, offset, le) {
    return le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
}

function readRational(buf, offset, le) {
    const num = readU32(buf, offset, le);
    const den = readU32(buf, offset + 4, le) || 1;
    return num / den;
}

/**
 * Parse JPEG EXIF GPS (IFD) without native deps. Returns nulls when absent.
 */
function extractExifGps(buffer) {
    const empty = {
        hasExif: false,
        make: null,
        model: null,
        software: null,
        gpsLatitude: null,
        gpsLongitude: null,
        gpsAltitude: null,
    };
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return empty;
    if (buffer[0] !== 0xff || buffer[1] !== 0xd8) return empty;

    let offset = 2;
    let exifBuf = null;
    while (offset + 4 < Math.min(buffer.length, 256_000)) {
        if (buffer[offset] !== 0xff) break;
        const marker = buffer[offset + 1];
        const size = buffer.readUInt16BE(offset + 2);
        if (marker === 0xe1) {
            const seg = buffer.slice(offset + 4, offset + 2 + size);
            if (seg.slice(0, 4).toString('ascii') === 'Exif') {
                exifBuf = seg.slice(6);
                break;
            }
        }
        if (marker === 0xda) break; // SOS
        offset += 2 + size;
    }
    if (!exifBuf || exifBuf.length < 8) {
        return { ...empty, hasExif: !!exifBuf };
    }

    const le = exifBuf.slice(0, 2).toString('ascii') === 'II';
    const ifd0 = readU32(exifBuf, 4, le);
    if (ifd0 + 2 > exifBuf.length) return { ...empty, hasExif: true };

    const readIfd = (ifdOffset) => {
        const entries = {};
        if (ifdOffset + 2 > exifBuf.length) return entries;
        const count = readU16(exifBuf, ifdOffset, le);
        for (let i = 0; i < count; i += 1) {
            const e = ifdOffset + 2 + i * 12;
            if (e + 12 > exifBuf.length) break;
            const tag = readU16(exifBuf, e, le);
            const type = readU16(exifBuf, e + 2, le);
            const countN = readU32(exifBuf, e + 4, le);
            const valOff = e + 8;
            let valuePtr = valOff;
            const unit = type === 3 ? 2 : type === 4 ? 4 : type === 5 ? 8 : type === 2 ? 1 : 1;
            if (countN * unit > 4) {
                valuePtr = readU32(exifBuf, valOff, le);
            }
            entries[tag] = { type, count: countN, valuePtr };
        }
        return entries;
    };

    const asciiAt = (ptr, len) => {
        if (ptr < 0 || ptr + len > exifBuf.length) return null;
        return exifBuf.slice(ptr, ptr + len).toString('ascii').replace(/\0+$/, '').trim() || null;
    };

    const ifd0Entries = readIfd(ifd0);
    const make = ifd0Entries[0x010f]
        ? asciiAt(ifd0Entries[0x010f].valuePtr, ifd0Entries[0x010f].count)
        : null;
    const model = ifd0Entries[0x0110]
        ? asciiAt(ifd0Entries[0x0110].valuePtr, ifd0Entries[0x0110].count)
        : null;
    const software = ifd0Entries[0x0131]
        ? asciiAt(ifd0Entries[0x0131].valuePtr, ifd0Entries[0x0131].count)
        : null;

    let gpsLat = null;
    let gpsLng = null;
    let gpsAlt = null;
    // GPS IFD pointer (tag 0x8825) is a LONG stored in the entry's 4-byte value area.
    let gpsIfdOffset = null;
    if (ifd0Entries[0x8825]) {
        const count = readU16(exifBuf, ifd0, le);
        for (let i = 0; i < count; i += 1) {
            const base = ifd0 + 2 + i * 12;
            if (readU16(exifBuf, base, le) === 0x8825) {
                gpsIfdOffset = readU32(exifBuf, base + 8, le);
                break;
            }
        }
    }

    if (gpsIfdOffset != null && gpsIfdOffset + 2 < exifBuf.length) {
        const gps = readIfd(gpsIfdOffset);
        const toDeg = (tag, refTag) => {
            const t = gps[tag];
            if (!t || t.type !== 5 || t.count < 3) return null;
            const d = readRational(exifBuf, t.valuePtr, le);
            const m = readRational(exifBuf, t.valuePtr + 8, le);
            const s = readRational(exifBuf, t.valuePtr + 16, le);
            let deg = d + m / 60 + s / 3600;
            const refE = gps[refTag];
            const ref = refE ? asciiAt(refE.valuePtr, Math.max(1, refE.count)) : null;
            if (ref === 'S' || ref === 'W') deg = -deg;
            return deg;
        };
        gpsLat = toDeg(0x0002, 0x0001);
        gpsLng = toDeg(0x0004, 0x0003);
        if (gps[0x0006] && gps[0x0006].type === 5) {
            gpsAlt = readRational(exifBuf, gps[0x0006].valuePtr, le);
            if (gps[0x0005] && readU16(exifBuf, gps[0x0005].valuePtr, le) === 1) {
                gpsAlt = -gpsAlt;
            }
        }
    }

    return {
        hasExif: true,
        make,
        model,
        software,
        gpsLatitude: Number.isFinite(gpsLat) ? gpsLat : null,
        gpsLongitude: Number.isFinite(gpsLng) ? gpsLng : null,
        gpsAltitude: Number.isFinite(gpsAlt) ? gpsAlt : null,
    };
}

async function analyzeImageBuffer(buffer) {
    const contentHash = sha256Hex(buffer);
    let perceptualHash = null;
    try {
        perceptualHash = await perceptualHashFromImageBuffer(buffer);
    } catch (e) {
        console.warn('[mediaProvenance] dHash failed:', e.message);
    }
    const exif = extractExifGps(buffer);
    return { contentHash, perceptualHash, exif };
}

async function upsertMediaHash(client, {
    contentHash,
    perceptualHash,
    listingId,
    url,
    captureId,
    shotKind,
    exif,
}) {
    if (!contentHash) return { inserted: false };
    await client.query(
        `INSERT INTO media_content_hashes
            (content_hash, perceptual_hash, listing_id, url, capture_id, shot_kind,
             exif_gps_lat, exif_gps_lng)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (content_hash) DO UPDATE SET
            perceptual_hash = COALESCE(EXCLUDED.perceptual_hash, media_content_hashes.perceptual_hash),
            url = COALESCE(EXCLUDED.url, media_content_hashes.url),
            listing_id = COALESCE(EXCLUDED.listing_id, media_content_hashes.listing_id)`,
        [
            contentHash,
            perceptualHash || null,
            listingId ? String(listingId) : null,
            url || null,
            captureId || null,
            shotKind || null,
            exif?.gpsLatitude ?? null,
            exif?.gpsLongitude ?? null,
        ],
    );
    return { inserted: true };
}

async function findDuplicateMedia(client, { contentHash, perceptualHash, listingId, maxHamming = 8 }) {
    const hits = [];
    if (contentHash) {
        const { rows } = await client.query(
            `SELECT content_hash, perceptual_hash, listing_id, url
               FROM media_content_hashes
              WHERE content_hash = $1
                AND ($2::text IS NULL OR listing_id IS DISTINCT FROM $2)
              LIMIT 5`,
            [contentHash, listingId ? String(listingId) : null],
        );
        for (const r of rows) {
            hits.push({ kind: 'exact', hamming: 0, ...r });
        }
    }
    if (perceptualHash && hits.length === 0) {
        const { rows } = await client.query(
            `SELECT content_hash, perceptual_hash, listing_id, url
               FROM media_content_hashes
              WHERE perceptual_hash IS NOT NULL
                AND ($1::text IS NULL OR listing_id IS DISTINCT FROM $1)
              ORDER BY created_at DESC
              LIMIT 200`,
            [listingId ? String(listingId) : null],
        );
        for (const r of rows) {
            const d = hammingDistanceHex(perceptualHash, r.perceptual_hash);
            if (d <= maxHamming) {
                hits.push({ kind: 'near', hamming: d, ...r });
                if (hits.length >= 5) break;
            }
        }
    }
    return hits;
}

module.exports = {
    sha256Hex,
    perceptualHashFromImageBuffer,
    hammingDistanceHex,
    extractExifGps,
    analyzeImageBuffer,
    upsertMediaHash,
    findDuplicateMedia,
};
