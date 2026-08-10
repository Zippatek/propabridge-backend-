/**
 * Map ops/AI "Needs info" reasons → structured requested items.
 * Needs-info sessions collect ONLY these — never a full residential redo.
 */

'use strict';

const ALL_KNOWN_SHOTS = new Set([
    'exterior_front',
    'exterior_gate',
    'street_left',
    'street_right',
    'interior_living',
    'kitchen',
    'bedroom_1',
    'bedroom_2',
    'bathroom',
    'site_overview',
    'boundary_corner_1',
    'boundary_corner_2',
    'boundary_corner_3',
    'boundary_corner_4',
    'road_access',
    'site_marker',
    'street_context',
    'exterior_frontage',
    'entrance_signage',
    'interior_floor',
    'interior_depth',
    'rear_access',
    'title_document',
]);

const SHOT_HINTS = [
    [/exterior[_\s-]*front|front\s+of\s+(the\s+)?propert/i, 'exterior_front'],
    [/exterior[_\s-]*gate|\bgate\b|entrance(?!\s*\/?\s*signage)/i, 'exterior_gate'],
    [/street[_\s-]*left|street\s*\(left\)/i, 'street_left'],
    [/street[_\s-]*right|street\s*\(right\)/i, 'street_right'],
    [/street[_\s-]*context|\bstreet\b(?!\s*\()/i, 'street_context'],
    [/interior[_\s-]*living|\bliving\b/i, 'interior_living'],
    [/\bkitchen\b/i, 'kitchen'],
    [/\bbedroom\b/i, 'bedroom_1'],
    [/\bbathroom\b|\bbath\b/i, 'bathroom'],
    [/site[_\s-]*overview|\boverview\b/i, 'site_overview'],
    [/boundary[_\s-]*corner[_\s-]*1|corner\s*1/i, 'boundary_corner_1'],
    [/boundary[_\s-]*corner[_\s-]*2|corner\s*2/i, 'boundary_corner_2'],
    [/boundary[_\s-]*corner[_\s-]*3|corner\s*3/i, 'boundary_corner_3'],
    [/road[_\s-]*access/i, 'road_access'],
    [/site[_\s-]*marker|\bbeacon\b/i, 'site_marker'],
    [/exterior[_\s-]*frontage|\bfrontage\b/i, 'exterior_frontage'],
    [/entrance[_\s-]*signage|\bsignage\b/i, 'entrance_signage'],
    [/interior[_\s-]*floor/i, 'interior_floor'],
    [/interior[_\s-]*depth/i, 'interior_depth'],
    [/rear[_\s-]*access/i, 'rear_access'],
];

function uniq(arr) {
    return [...new Set(arr.filter(Boolean))];
}

function wantsTitleFileNumber(text) {
    return /title\s*file|file\s*number|missing_title_file|c\s*of\s*o|certificate of occupancy|\bAD\d{4,}/i.test(
        text || '',
    );
}

function wantsImageryProof(text) {
    return /imagery|satellite|property_type|type.?mismatch|does not match declared|declared type/i.test(
        text || '',
    );
}

function wantsPhotoRetake(text) {
    return /photo|picture|shot|selfie|screen|laptop|junk|retake|content.?qa|capture\.content|live\s*photo/i.test(
        text || '',
    );
}

function wantsLocation(text) {
    return /gps|geofenc|location|pin\b|map\b|area.?pin|city.?pin/i.test(text || '');
}

function extractNamedShots(text) {
    const found = [];
    for (const [re, kind] of SHOT_HINTS) {
        if (re.test(text || '')) found.push(kind);
    }
    // snake_case kinds pasted from ops findings
    const snake = String(text || '').match(
        /\b(?:exterior_front|exterior_gate|street_left|street_right|interior_living|kitchen|bedroom_1|bathroom|site_overview|title_document|exterior_frontage|entrance_signage|interior_floor)\b/g,
    );
    if (snake) found.push(...snake);
    return uniq(found).filter((k) => ALL_KNOWN_SHOTS.has(k));
}

/**
 * @param {string} reason
 * @param {{ junkShotKinds?: string[] }} [opts]
 * @returns {{
 *   purpose: 'needs_info',
 *   awardL2: false,
 *   fields: Array<{ key: string, label: string, placeholder?: string }>,
 *   requiredShots: string[],
 *   items: Array<{ kind: 'field'|'shot', key: string }>,
 *   atProperty: boolean,
 *   summary: string,
 * }}
 */
function parseNeedsInfoRequest(reason, { junkShotKinds = [] } = {}) {
    const text = String(reason || '').trim();
    const fields = [];
    let shots = [];

    if (wantsTitleFileNumber(text)) {
        fields.push({
            key: 'title_file_number',
            label: 'Title file number',
            placeholder: 'e.g. AD60027',
        });
        shots.push('title_document');
    }

    const named = extractNamedShots(text);
    if (named.length) shots.push(...named);

    const junk = (junkShotKinds || []).filter((k) => ALL_KNOWN_SHOTS.has(k) && k !== 'title_document');
    if (junk.length && (wantsPhotoRetake(text) || /reject|fail|bad|retake|junk/i.test(text))) {
        shots.push(...junk);
    }

    if (wantsImageryProof(text)) {
        shots.push('exterior_front', 'street_left', 'street_right');
    }

    // Vague photo ask with no named shots and no junk list → one exterior proof, not full redo
    if (
        wantsPhotoRetake(text) &&
        !named.length &&
        !junk.length &&
        !wantsImageryProof(text) &&
        !wantsTitleFileNumber(text)
    ) {
        shots.push('exterior_front');
    }

    if (wantsLocation(text) && !shots.length && !fields.length) {
        shots.push('exterior_front', 'street_context');
    }

    shots = uniq(shots);

    // Title-only: keep optional title_document; never pull kitchen/bedroom.
    if (fields.length && !wantsPhotoRetake(text) && !wantsImageryProof(text) && !named.length && !junk.length) {
        shots = shots.filter((k) => k === 'title_document');
    }

    const items = [
        ...fields.map((f) => ({ kind: 'field', key: f.key })),
        ...shots.map((k) => ({ kind: 'shot', key: k })),
    ];

    const atProperty = shots.some((k) => k !== 'title_document');
    const bits = [];
    if (fields.some((f) => f.key === 'title_file_number')) bits.push('title file #');
    if (shots.includes('title_document')) bits.push('title photo');
    const otherShots = shots.filter((k) => k !== 'title_document');
    if (otherShots.length) bits.push(`${otherShots.length} photo${otherShots.length === 1 ? '' : 's'}`);

    return {
        purpose: 'needs_info',
        awardL2: false,
        fields,
        requiredShots: shots,
        items,
        atProperty,
        summary: bits.length ? bits.join(' · ') : 'missing details',
        reason: text.slice(0, 500),
    };
}

function requestSuggestsWebForm(reason) {
    const parsed = parseNeedsInfoRequest(reason);
    return parsed.items.length > 0;
}

module.exports = {
    ALL_KNOWN_SHOTS,
    parseNeedsInfoRequest,
    requestSuggestsWebForm,
    wantsTitleFileNumber,
    extractNamedShots,
};
