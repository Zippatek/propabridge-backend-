/**
 * Structured extraction from a pasted advert or a typed address.
 *
 * Turns "Durumi, Along American International School, Abuja — 4 bed terrace
 * duplex, 400sqm, ₦95m" into a field-by-field record the resolver can act on.
 *
 * Two hard rules:
 *
 *  1. ABSTAIN PER FIELD. A field we cannot read is null. It is never guessed
 *     and never back-filled from a different field. A wrong district is worse
 *     than a missing one, because a wrong district passes the boundary check.
 *
 *  2. THE DETERMINISTIC PASS IS THE FLOOR. Regex runs first and always. The
 *     model may only fill fields the regex left null, and may never overwrite
 *     a landmark relation word that was literally present in the text. If the
 *     model is unavailable the pipeline still works, just with fewer fields.
 *
 * `claimed_sqm` is captured with its `sqm_basis`: Nigerian adverts quote PLOT
 * area far more often than floor area, and a 400 SQM plot is not a 400 m²
 * footprint. Downstream scoring must not compare the two directly.
 */

'use strict';

const RELATION_WORDS = [
    'along',
    'opposite',
    'facing',
    'behind',
    'near',
    'by',
    'off',
];

/** Longest-first so "across from" wins over "across". */
const RELATION_PATTERN = [
    'directly opposite',
    'just behind',
    'right opposite',
    'across from',
    'at the back of',
    'close to',
    'opposite',
    'facing',
    'behind',
    'along',
    'near',
    'off',
    'by',
].join('|');

/** Words that are never a landmark on their own. */
const LANDMARK_STOP = new Set([
    'the', 'a', 'an', 'road', 'street', 'close', 'avenue', 'way', 'crescent',
    'estate', 'abuja', 'lagos', 'nigeria', 'fct', 'district', 'area', 'axis',
    'side', 'main', 'new', 'old', 'phase', 'zone', 'express', 'expressway',
    'cadastral',
]);

/** Named zones / quarters that are tighter than a district, even without "along". */
const KNOWN_NEIGHBOURHOODS = [
    'Diplomatic Zone',
    'Three Arms Zone',
    'Central Area',
    'Wuse Zone 1',
    'Wuse Zone 2',
    'Wuse Zone 3',
    'Wuse Zone 4',
    'Wuse Zone 5',
    'Wuse Zone 6',
    'Wuse Zone 7',
];

const NIGERIAN_STATES = [
    'Abia', 'Adamawa', 'Akwa Ibom', 'Anambra', 'Bauchi', 'Bayelsa', 'Benue',
    'Borno', 'Cross River', 'Delta', 'Ebonyi', 'Edo', 'Ekiti', 'Enugu',
    'Gombe', 'Imo', 'Jigawa', 'Kaduna', 'Kano', 'Katsina', 'Kebbi', 'Kogi',
    'Kwara', 'Lagos', 'Nasarawa', 'Niger', 'Ogun', 'Ondo', 'Osun', 'Oyo',
    'Plateau', 'Rivers', 'Sokoto', 'Taraba', 'Yobe', 'Zamfara',
];

/** FCT districts and the better-known Kaduna / Niger areas we start with. */
const KNOWN_DISTRICTS = [
    'Durumi', 'Gwarinpa', 'Maitama', 'Asokoro', 'Wuse', 'Wuse 2', 'Garki',
    'Jabi', 'Katampe', 'Lokogoma', 'Lugbe', 'Kubwa', 'Guzape', 'Mabushi',
    'Wuye', 'Jahi', 'Apo', 'Gudu', 'Utako', 'Dakwo', 'Galadimawa', 'Kaura',
    'Karmo', 'Life Camp', 'Gaduwa', 'Kado', 'Dawaki', 'Karsana', 'Idu',
    'Nyanya', 'Karu', 'Gwagwalada', 'Kuje', 'Bwari', 'Airport Road',
    'Barnawa', 'Malali', 'Ungwan Rimi', 'Kawo', 'Narayi', 'Sabon Tasha',
    'Millennium City', 'Tudun Wada', 'Chanchaga', 'Bosso', 'Tunga', 'Maikunkele',
];

const PROPERTY_TYPES = [
    { re: /\bterrace[d]?\s*(duplex|house)?\b/i, value: 'terrace' },
    { re: /\b(semi[-\s]?detached)\s*(duplex|house)?\b/i, value: 'semi_detached' },
    { re: /\b(fully\s+)?detached\s*(duplex|house)?\b/i, value: 'detached' },
    { re: /\bduplex\b/i, value: 'duplex' },
    { re: /\bbungalow\b/i, value: 'bungalow' },
    { re: /\bmaisonette\b/i, value: 'maisonette' },
    { re: /\bpenthouse\b/i, value: 'penthouse' },
    { re: /\b(block of flats|block of apartments)\b/i, value: 'block_of_flats' },
    { re: /\b(flat|apartment)\b/i, value: 'flat' },
    { re: /\b(plot|land|acre|hectare)\b/i, value: 'land' },
];

const TENURE_PATTERNS = [
    { re: /\bcertificate of occupancy\b|\bc\s*of\s*o\b|\bc\.?o\.?f\.?o\b/i, value: 'c_of_o' },
    { re: /\bright of occupancy\b|\br\s*of\s*o\b/i, value: 'r_of_o' },
    { re: /\bgovernor'?s? consent\b/i, value: 'governors_consent' },
    { re: /\bdeed of assignment\b/i, value: 'deed_of_assignment' },
    { re: /\bexcision\b/i, value: 'excision' },
    { re: /\bgazette\b/i, value: 'gazette' },
    { re: /\bcustomary\b/i, value: 'customary' },
];

const EMPTY = {
    state: null,
    lga: null,
    district: null,
    street: null,
    landmarks: [],
    estate_name: null,
    plot_ref: null,
    cadastral_zone: null,
    property_type: null,
    bedrooms: null,
    claimed_sqm: null,
    sqm_basis: null,
    price: null,
    tenure: null,
};

function clean(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
}

function titleish(s) {
    return clean(s).replace(/[,.;|]+$/, '').trim();
}

/** Strip a trailing relation clause so "AIS road behind the market" splits. */
function trimAtNextRelation(s) {
    const re = new RegExp(`\\b(?:${RELATION_PATTERN})\\b`, 'i');
    const m = re.exec(s);
    return m && m.index > 0 ? s.slice(0, m.index) : s;
}

function isUsableLandmarkName(name) {
    const n = clean(name);
    if (n.length < 4 || n.length > 80) return false;
    const words = n
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
    if (!words.length) return false;
    // Needs at least one word that is not pure scaffolding.
    return words.some((w) => w.length >= 3 && !LANDMARK_STOP.has(w));
}

/**
 * Pull every "<relation> <landmark>" pair out of the text, in order.
 * The relation word is kept verbatim so the geometry layer decides its meaning.
 */
function extractLandmarks(text) {
    const blob = clean(text);
    if (!blob) return [];
    const re = new RegExp(`\\b(${RELATION_PATTERN})\\b\\s+([^,.;|\\n]{3,90})`, 'gi');
    const out = [];
    const seen = new Set();
    let m;
    while ((m = re.exec(blob)) !== null) {
        const relation = m[1].toLowerCase();
        let name = titleish(trimAtNextRelation(m[2]));
        name = name
            .replace(/^(the|a|an)\s+/i, '')
            .replace(/\s+(for sale|for rent|to let)\b.*$/i, '')
            .trim();
        if (!isUsableLandmarkName(name)) continue;
        const key = `${relation}|${name.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name, relation, source: 'text' });
        if (out.length >= 4) break;
    }
    return out;
}

/**
 * Neighbourhood / zone names that sit inside a district (Diplomatic Zone
 * Asokoro) with no relation word. These must still go to Places Text Search
 * rather than being collapsed into a district geocode of Asokoro alone.
 */
function extractNeighbourhoodLandmarks(text, districtName) {
    const blob = clean(text);
    if (!blob) return [];
    const out = [];
    const seen = new Set();
    const push = (name) => {
        const n = titleish(name);
        if (!isUsableLandmarkName(n)) return;
        if (districtName && n.toLowerCase() === String(districtName).toLowerCase()) return;
        if (/^cadastral\b/i.test(n)) return;
        const key = n.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ name: n, relation: null, source: 'text', kind: 'neighbourhood' });
    };
    const sorted = [...KNOWN_NEIGHBOURHOODS].sort((a, b) => b.length - a.length);
    for (const n of sorted) {
        if (new RegExp(`\\b${n.replace(/\s+/g, '\\s+')}\\b`, 'i').test(blob)) push(n);
    }
    const zoneRe = /\b((?:[A-Z][A-Za-z]+(?:\s+|$)){1,3}Zone)\b/g;
    let m;
    while ((m = zoneRe.exec(blob)) !== null) {
        if (!/^cadastral\b/i.test(m[1])) push(m[1]);
    }
    return out.slice(0, 3);
}

function mergeLandmarkLists(primary, extra) {
    const out = [...(primary || [])];
    const seen = new Set(out.map((l) => String(l.name || '').toLowerCase()));
    for (const l of extra || []) {
        const key = String(l.name || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(l);
        if (out.length >= 4) break;
    }
    return out;
}

function extractState(text) {
    const blob = clean(text);
    if (/\b(fct|abuja|federal capital territory)\b/i.test(blob)) return 'FCT';
    for (const s of NIGERIAN_STATES) {
        if (new RegExp(`\\b${s.replace(/\s+/g, '\\s+')}\\b`, 'i').test(blob)) return s;
    }
    return null;
}

function extractDistrict(text) {
    const blob = clean(text);
    // Longest name first so "Wuse 2" beats "Wuse".
    const sorted = [...KNOWN_DISTRICTS].sort((a, b) => b.length - a.length);
    for (const d of sorted) {
        if (new RegExp(`\\b${d.replace(/\s+/g, '\\s+')}\\b`, 'i').test(blob)) return d;
    }
    const explicit = blob.match(/\b([A-Z][A-Za-z-]{2,25})\s+District\b/);
    return explicit ? explicit[1] : null;
}

function extractEstate(text) {
    const m = clean(text).match(/\b([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,3})\s+(?:Estate|Court|Gardens|Villas|Terraces)\b/);
    return m ? titleish(m[0]) : null;
}

function extractStreet(text) {
    const m = clean(text).match(
        /\b(\d+[A-Za-z]?,?\s+)?([A-Z][A-Za-z0-9'’-]*(?:\s+[A-Z][A-Za-z0-9'’-]*){0,3})\s+(Street|Road|Close|Crescent|Avenue|Drive|Way|Lane)\b/,
    );
    return m ? titleish(m[0]) : null;
}

function extractPlotRef(text) {
    const m = clean(text).match(/\bplot\s*(?:no\.?|number)?\s*([A-Z0-9][A-Z0-9/-]{0,14})\b/i);
    return m ? titleish(m[1]) : null;
}

function extractCadastralZone(text) {
    const m = clean(text).match(/\b(?:cadastral\s+zone|cad\.?\s*zone)\s*([A-Z]?\d{1,2}[A-Z]?(?:\s*\/\s*\d{1,2})?)\b/i);
    return m ? titleish(m[1]).toUpperCase() : null;
}

function extractPropertyType(text) {
    for (const t of PROPERTY_TYPES) {
        if (t.re.test(text || '')) return t.value;
    }
    return null;
}

function extractBedrooms(text) {
    const m = clean(text).match(/\b(\d{1,2})\s*(?:-|\s)?\s*(?:bed|bedroom|bedrooms|br|bdrm)s?\b/i);
    if (!m) return null;
    const n = Number(m[1]);
    return n >= 1 && n <= 20 ? n : null;
}

/**
 * Area, plus what the number is an area OF.
 *
 * "400sqm plot" and "400sqm of living space" are different claims and only the
 * second can be compared to a building footprint. When the advert does not say,
 * `sqm_basis` is 'unstated' and the scorer must treat it as unusable for a
 * footprint comparison rather than assuming either reading.
 */
function extractSqm(text) {
    const blob = clean(text);
    const m = blob.match(
        /(\d{2,6}(?:[.,]\d+)?)\s*(?:sq\.?\s?m|sqm|m2|m²|square\s+met(?:re|er)s?)\b/i,
    );
    if (!m) {
        const ha = blob.match(/(\d+(?:\.\d+)?)\s*hectares?\b/i);
        if (ha) {
            return { claimed_sqm: Math.round(Number(ha[1]) * 10000), sqm_basis: 'plot' };
        }
        return { claimed_sqm: null, sqm_basis: null };
    }
    const value = Number(String(m[1]).replace(/,/g, ''));
    if (!Number.isFinite(value) || value <= 0 || value > 2000000) {
        return { claimed_sqm: null, sqm_basis: null };
    }
    // Whichever qualifier sits CLOSEST to the number wins. "Plot 1234 ... 650
    // sqm of floor space" must read as floor area, not plot area, even though
    // the word "plot" appears earlier in the sentence.
    const start = Math.max(0, m.index - 40);
    const window = blob.slice(start, m.index + m[0].length + 40);
    const anchor = m.index - start;
    const nearest = (re) => {
        let best = null;
        const g = new RegExp(re.source, 'gi');
        let hit;
        while ((hit = g.exec(window)) !== null) {
            const d = Math.abs(hit.index - anchor);
            if (best == null || d < best) best = d;
        }
        return best;
    };
    const plotD = nearest(/\b(plot|land|parcel|compound|site)\b/);
    const floorD = nearest(/\b(floor|built[-\s]?up|living|internal|covered|building)\b/);
    let basis = 'unstated';
    if (plotD != null && (floorD == null || plotD <= floorD)) basis = 'plot';
    else if (floorD != null) basis = 'floor';
    return { claimed_sqm: value, sqm_basis: basis };
}

function extractPrice(text) {
    const blob = clean(text);
    const m = blob.match(
        /(?:₦|NGN|N)\s*([\d,]+(?:\.\d+)?)\s*(m|million|bn|b|billion|k)?\b/i,
    );
    if (!m) return null;
    let value = Number(String(m[1]).replace(/,/g, ''));
    if (!Number.isFinite(value) || value <= 0) return null;
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'm' || unit === 'million') value *= 1e6;
    else if (unit === 'b' || unit === 'bn' || unit === 'billion') value *= 1e9;
    else if (unit === 'k') value *= 1e3;
    // Below a lakh it is almost certainly a fragment, not a price.
    if (value < 10000) return null;
    return Math.round(value);
}

function extractTenure(text) {
    for (const t of TENURE_PATTERNS) {
        if (t.re.test(text || '')) return t.value;
    }
    return null;
}

/**
 * Deterministic pass. Always runs, never throws, abstains per field.
 *
 * @param {string} text advert body / typed address
 * @returns {object} the same shape as EMPTY
 */
function extractDeterministic(text) {
    const blob = clean(text);
    if (!blob) return { ...EMPTY, extraction_source: 'empty_input' };
    const sqm = extractSqm(blob);
    return {
        state: extractState(blob),
        lga: null, // LGA is almost never written in an advert; abstain rather than infer.
        district: extractDistrict(blob),
        street: extractStreet(blob),
        landmarks: (() => {
            const district = extractDistrict(blob);
            return mergeLandmarkLists(
                extractLandmarks(blob),
                extractNeighbourhoodLandmarks(blob, district),
            );
        })(),
        estate_name: extractEstate(blob),
        plot_ref: extractPlotRef(blob),
        cadastral_zone: extractCadastralZone(blob),
        property_type: extractPropertyType(blob),
        bedrooms: extractBedrooms(blob),
        claimed_sqm: sqm.claimed_sqm,
        sqm_basis: sqm.sqm_basis,
        price: extractPrice(blob),
        tenure: extractTenure(blob),
        extraction_source: 'rules',
    };
}

const SYSTEM_PROMPT = `You extract Nigerian property advert fields. You output JSON only.

Absolute rules:
- If a field is not stated in the text, output null. Never infer, never guess, never complete a partial name.
- Do not translate, normalise or "correct" a place name. Copy it as written.
- landmarks is a list of {"name": string, "relation": string}. relation must be exactly one of: along, opposite, facing, behind, near, by, off. If a landmark is named with no relation word, use null for relation.
- claimed_sqm is a number only. sqm_basis is "plot", "floor" or "unstated" - use "unstated" unless the text says which.
- price is a plain integer in Naira, no separators. If the price is in another currency, output null.
- bedrooms is an integer.
- Output nothing but the JSON object.`;

function jsonSkeleton() {
    return `{"state":null,"lga":null,"district":null,"street":null,"landmarks":[],"estate_name":null,"plot_ref":null,"cadastral_zone":null,"property_type":null,"bedrooms":null,"claimed_sqm":null,"sqm_basis":null,"price":null,"tenure":null}`;
}

const ALLOWED_RELATIONS = new Set([...RELATION_WORDS, 'across', 'close to', 'beside']);

/** Keep only values of the right shape; anything odd becomes null. */
function coerceModelOutput(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const str = (v) => {
        const s = clean(v);
        return s && s.toLowerCase() !== 'null' && s.length <= 120 ? s : null;
    };
    const int = (v, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : null;
    };
    const landmarks = Array.isArray(raw.landmarks)
        ? raw.landmarks
              .map((l) => {
                  if (!l) return null;
                  const name = str(typeof l === 'string' ? l : l.name);
                  if (!name || !isUsableLandmarkName(name)) return null;
                  const rel = clean(typeof l === 'string' ? '' : l.relation).toLowerCase();
                  return {
                      name,
                      relation: ALLOWED_RELATIONS.has(rel) ? rel : null,
                      source: 'model',
                  };
              })
              .filter(Boolean)
              .slice(0, 4)
        : [];
    const basis = clean(raw.sqm_basis).toLowerCase();
    return {
        state: str(raw.state),
        lga: str(raw.lga),
        district: str(raw.district),
        street: str(raw.street),
        landmarks,
        estate_name: str(raw.estate_name),
        plot_ref: str(raw.plot_ref),
        cadastral_zone: str(raw.cadastral_zone),
        property_type: str(raw.property_type),
        bedrooms: int(raw.bedrooms, 1, 20),
        claimed_sqm: int(raw.claimed_sqm, 1, 2000000),
        sqm_basis: ['plot', 'floor', 'unstated'].includes(basis) ? basis : null,
        price: int(raw.price, 10000, 1e13),
        tenure: str(raw.tenure),
    };
}

/**
 * Merge a model pass onto the rules pass.
 *
 * The rules result wins every field it filled. The model only ever fills gaps.
 * Landmarks found literally in the text are kept as-is; model landmarks are
 * appended only when they name something the rules did not already have.
 */
function mergeExtractions(rules, model) {
    if (!model) return rules;
    const out = { ...rules };
    for (const key of Object.keys(EMPTY)) {
        if (key === 'landmarks') continue;
        if (out[key] == null && model[key] != null) {
            out[key] = model[key];
            out[`${key}_source`] = 'model';
        }
    }
    // sqm_basis must travel with the number it describes.
    if (out.claimed_sqm != null && out.sqm_basis == null) out.sqm_basis = 'unstated';

    const have = new Set((out.landmarks || []).map((l) => l.name.toLowerCase()));
    for (const l of model.landmarks || []) {
        if (have.has(l.name.toLowerCase())) continue;
        have.add(l.name.toLowerCase());
        out.landmarks = [...(out.landmarks || []), l];
        if (out.landmarks.length >= 4) break;
    }
    out.extraction_source = 'rules+model';
    return out;
}

/**
 * Full extraction: rules first, then an optional model pass to fill gaps.
 *
 * Never throws. A model outage degrades the result, it does not fail the job.
 *
 * @param {string} text
 * @param {{useModel?: boolean, converseJson?: Function}} [opts]
 */
async function extractAdvert(text, opts = {}) {
    const rules = extractDeterministic(text);
    const blob = clean(text);
    if (opts.useModel === false || !blob) return rules;

    let converseJson = opts.converseJson;
    if (!converseJson) {
        try {
            const bedrock = require('../bedrock');
            if (!bedrock.bedrockConfigured()) return rules;
            converseJson = bedrock.converseJson;
        } catch {
            return rules;
        }
    }

    try {
        const parsed = await converseJson({
            system: SYSTEM_PROMPT,
            prompt:
                `Extract these fields from the advert text. Reply with exactly this JSON shape and nothing else:\n` +
                `${jsonSkeleton()}\n\nADVERT:\n"""${blob.slice(0, 4000)}"""`,
            maxTokens: 700,
            temperature: 0,
        });
        const coerced = coerceModelOutput(parsed);
        return mergeExtractions(rules, coerced);
    } catch (err) {
        // A model that will not answer is a missing field, not a wrong one.
        return { ...rules, model_error: err.message };
    }
}

module.exports = {
    EMPTY,
    RELATION_WORDS,
    KNOWN_DISTRICTS,
    KNOWN_NEIGHBOURHOODS,
    NIGERIAN_STATES,
    SYSTEM_PROMPT,
    clean,
    isUsableLandmarkName,
    extractLandmarks,
    extractNeighbourhoodLandmarks,
    extractState,
    extractDistrict,
    extractEstate,
    extractStreet,
    extractPlotRef,
    extractCadastralZone,
    extractPropertyType,
    extractBedrooms,
    extractSqm,
    extractPrice,
    extractTenure,
    extractDeterministic,
    coerceModelOutput,
    mergeExtractions,
    extractAdvert,
};
