/**
 * Cooperative pin capture — the cheapest way out of district tier.
 *
 * When we cannot place a property from the advert text, the fix is not more
 * inference. It is to ask. A seller who sends a WhatsApp location from the
 * gate, or a photo of the gate with EXIF GPS intact, hands us in one message
 * what no amount of geocoding will produce.
 *
 * Two inputs, two different strengths, and the difference matters:
 *
 *   GATE PHOTO WITH EXIF GPS → `capture_gps`.
 *     The coordinate was written by the camera at the moment of capture. It is
 *     a device observation, it is rooftop-eligible, and it is hard to fake
 *     without deliberately editing the file.
 *
 *   WHATSAPP SHARED LOCATION → `shared_location`.
 *     Cooperative and much better than a geocode, so it lifts the tier. But
 *     WhatsApp lets you drag the marker anywhere before sending, and it does
 *     not tell us whether the sender was standing there. So it is explicitly
 *     NOT rooftop-eligible, however precise the number looks.
 *
 * Reuses the existing WhatsApp media path and pinProvenance. Nothing here
 * touches the verification-order attach flow; it reads what that flow already
 * delivers.
 *
 * A seller who does not cooperate is not penalised. A missing pin lowers what
 * we are willing to claim; it is never reported as a mark against them.
 */

'use strict';

const { stampPropertyPin, isUsableCoordinate, normalizePinSource } = require('./pinProvenance');

/** How stale an EXIF timestamp may be and still count as "taken at the gate". */
const MAX_PHOTO_AGE_DAYS = 120;

const ASK_TEXT =
    'Send a WhatsApp location from the gate, or a photo of the gate taken on your phone with location switched on, and we will place this property properly.';

/**
 * Read a Twilio inbound webhook body for a shared location.
 *
 * Twilio delivers WhatsApp location messages as Latitude / Longitude form
 * fields, with optional Address and Label.
 */
function parseWhatsAppLocation(body) {
    if (!body) return null;
    const lat = Number(body.Latitude ?? body.latitude);
    const lng = Number(body.Longitude ?? body.longitude);
    if (!isUsableCoordinate(lat, lng)) return null;
    return {
        lat,
        lng,
        label: body.Label || body.label || null,
        address: body.Address || body.address || null,
        source: 'shared_location',
        // WhatsApp does not report an accuracy radius, and inventing one would
        // be worse than admitting we do not know.
        accuracyM: null,
    };
}

/**
 * Pull GPS out of a gate photo's EXIF.
 *
 * Note on dating: our EXIF reader recovers GPS and camera make/model but not
 * DateTimeOriginal, so we cannot tell from the file when the shot was taken.
 * We therefore record the time the message reached us as the observation
 * time, and we do not claim the photo is recent. A screenshot or a re-saved
 * image usually loses EXIF entirely, which is why an absent reading here is
 * treated as "no information", never as evidence of anything.
 *
 * @param {Buffer} buffer the image bytes
 * @returns {{lat,lng,source,camera,accuracyM}|null}
 */
function parseGatePhotoGps(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 1024) return null;
    let exif = null;
    try {
        exif = require('./mediaProvenance').extractExifGps(buffer);
    } catch {
        return null;
    }
    if (!exif || !exif.hasExif) return null;
    const lat = Number(exif.gpsLatitude);
    const lng = Number(exif.gpsLongitude);
    if (!isUsableCoordinate(lat, lng)) return null;

    return {
        lat,
        lng,
        source: 'capture_gps',
        camera: [exif.make, exif.model].filter(Boolean).join(' ') || null,
        // Editing software in the EXIF means the file has been through an
        // editor, so the embedded coordinate is no longer a camera reading.
        edited: Boolean(exif.software),
        accuracyM: null,
    };
}

/**
 * Accept a cooperative pin and write it, provenance and all.
 *
 * Delegates the write to stampPropertyPin, so the usual rule holds: a weaker
 * source never overwrites a stronger one. A seller's shared location cannot
 * move a pin ops already corrected.
 *
 * @returns {Promise<{accepted:boolean, source?:string, reason?:string, tier_hint?:string}>}
 */
async function acceptCooperativePin(db, propertyId, pin, { observedAt = null } = {}) {
    if (!pin || !isUsableCoordinate(pin.lat, pin.lng)) {
        return { accepted: false, reason: 'coordinate_not_usable' };
    }
    let source = normalizePinSource(pin.source);
    if (source === 'capture_gps' && pin.edited) {
        // The file has been through an editor, so the coordinate inside it is
        // no longer a camera reading. Still useful, but not device evidence.
        source = 'shared_location';
    }

    const result = await stampPropertyPin(db, propertyId, {
        lat: pin.lat,
        lng: pin.lng,
        source,
        accuracyM: pin.accuracyM ?? null,
        tier: source === 'capture_gps' ? 'rooftop' : 'street',
        // We cannot date the photo from EXIF, so the time the message reached
        // us is the honest observation time.
        observedAt: observedAt || null,
    });

    return {
        accepted: Boolean(result.written),
        source: result.source || source,
        reason: result.written ? null : result.reason,
        // What this pin could raise the tier to, before footprint and street
        // imagery are taken into account.
        tier_hint: source === 'capture_gps' ? 'rooftop' : 'street',
    };
}

/**
 * Handle an inbound WhatsApp message that might carry a pin.
 *
 * Reads what the existing attach path already provides — a parsed Twilio body
 * and any downloaded media buffers — and returns what it found. It does not
 * fetch media itself, so it cannot interfere with the attach flow.
 *
 * @param {object} input
 * @param {object} [input.body]    Twilio webhook fields
 * @param {Buffer[]} [input.mediaBuffers] already-downloaded image bytes
 */
function extractPinFromInbound({ body, mediaBuffers = [] } = {}) {
    const shared = parseWhatsAppLocation(body);
    if (shared) return { ...shared, kind: 'whatsapp_shared_location' };

    for (const buf of mediaBuffers) {
        const exif = parseGatePhotoGps(buf);
        if (exif) return { ...exif, kind: 'gate_photo_exif' };
    }
    return null;
}

/**
 * Customer-facing confirmation. Honest about which kind of pin arrived, so a
 * dragged marker is never described as a GPS reading.
 */
function confirmationText(pin) {
    if (!pin) return null;
    if (pin.kind === 'gate_photo_exif') {
        return 'Thank you — your photo carried GPS from the phone that took it, so we have placed the property on the building itself.';
    }
    if (pin.kind === 'whatsapp_shared_location') {
        return 'Thank you — we have placed the property on the location you shared. A shared pin puts us on the right street; it does not tell us which unit, so we will not claim that.';
    }
    return null;
}

module.exports = {
    MAX_PHOTO_AGE_DAYS,
    ASK_TEXT,
    parseWhatsAppLocation,
    parseGatePhotoGps,
    acceptCooperativePin,
    extractPinFromInbound,
    confirmationText,
};
