'use strict';

/**
 * Map agency / WhatsApp / admin UI values onto listing_verifications CHECK enums.
 *
 * Two taxonomies exist for construction:
 *   UI (properties / forms): finished | semi_finished | under_construction | off_plan | plots
 *   DB (listing_verifications): bare_land | excavation | foundation | walling | roofing | finishing | completed
 *
 * Prefer mapping UI → physical-stage DB values. Unknown / free-text junk is dropped
 * (null) so inserts do not 500 on CHECK violations.
 */

const { normalizePropertyType: canonicalPropertyType } = require('./normalizePropertyType');
const { normalizeListingType } = require('./normalizeListingType');

const PHYSICAL_CONSTRUCTION = [
    'bare_land', 'excavation', 'foundation', 'walling', 'roofing', 'finishing', 'completed',
];
const UI_CONSTRUCTION = [
    'finished', 'semi_finished', 'under_construction', 'off_plan', 'plots',
];

/** UI / aliases → physical stage stored on listing_verifications.construction_status */
const CONSTRUCTION_TO_PHYSICAL = {
    finished: 'completed',
    fully_finished: 'completed',
    complete: 'completed',
    completed: 'completed',
    ready: 'completed',
    move_in: 'completed',
    move_in_ready: 'completed',
    semi_finished: 'finishing',
    semifinished: 'finishing',
    finishing: 'finishing',
    under_construction: 'walling',
    underconstruction: 'walling',
    construction: 'walling',
    building: 'walling',
    walling: 'walling',
    roofing: 'roofing',
    foundation: 'foundation',
    excavation: 'excavation',
    off_plan: 'bare_land',
    offplan: 'bare_land',
    plots: 'bare_land',
    plot: 'bare_land',
    vacant: 'bare_land',
    vacant_land: 'bare_land',
    bare_land: 'bare_land',
    land: 'bare_land',
};

const TITLE_TYPE_ALIASES = {
    c_of_o: 'c_of_o',
    cofo: 'c_of_o',
    c_of_o_: 'c_of_o',
    certificate_of_occupancy: 'c_of_o',
    certificate_of_occupacy: 'c_of_o',
    r_of_o: 'r_of_o',
    rofo: 'r_of_o',
    right_of_occupancy: 'r_of_o',
    governors_consent: 'governors_consent',
    governor_s_consent: 'governors_consent',
    governor_consent: 'governors_consent',
    deed_of_assignment: 'deed_of_assignment',
    deed: 'deed_of_assignment',
    customary: 'customary',
    allocation_letter: 'allocation_letter',
    allocation: 'allocation_letter',
};

const SELLING_ENTITY_ALIASES = {
    developer: 'developer',
    agent: 'agent',
    agency: 'agent',
    broker: 'agent',
    owner_direct: 'owner_direct',
    owner: 'owner_direct',
    individual: 'owner_direct',
    private: 'owner_direct',
    person: 'owner_direct',
    company: 'developer',
    corporate: 'developer',
    cooperative: 'cooperative',
    co_operative: 'cooperative',
    subsidiary: 'subsidiary',
};

const POWER_ALIASES = {
    grid: 'grid',
    phcn: 'grid',
    aedc: 'grid',
    nepa: 'grid',
    public: 'grid',
    grid_inverter: 'grid_inverter',
    inverter: 'grid_inverter',
    hybrid: 'grid_inverter',
    solar: 'solar',
    generator_only: 'generator_only',
    generator: 'generator_only',
    gen: 'generator_only',
    none: 'none',
    no_power: 'none',
};

const WATER_ALIASES = {
    mains: 'mains',
    public: 'mains',
    borehole: 'borehole',
    well: 'borehole',
    none: 'none',
};

const SEWAGE_ALIASES = {
    mains: 'mains',
    septic: 'septic',
    soakaway: 'soakaway',
    soak_away: 'soakaway',
};

const ROAD_ALIASES = {
    tarred: 'tarred',
    paved: 'tarred',
    asphalt: 'tarred',
    graded: 'graded',
    untarred: 'untarred',
    dirt: 'untarred',
    seasonal: 'seasonal',
};

const CONDITION_ALLOWED = new Set(['new', 'renovated', 'existing']);
const PAYMENT_PLAN_ALLOWED = new Set(['outright', 'installment', 'mortgage', 'off_plan_milestones']);
const INTENT_ALLOWED = new Set(['for_sale', 'for_rent', 'off_plan']);
const SUBMISSION_CHANNEL_ALLOWED = new Set(['portal', 'whatsapp', 'email', 'manual_entry']);
const CURRENCY_ALLOWED = new Set(['NGN', 'USD']);

const VERIFICATION_ENUM_FIELDS = [
    'intent',
    'submission_channel',
    'property_type',
    'construction_status',
    'condition',
    'title_type',
    'payment_plan',
    'currency',
    'selling_entity_type',
    'power_supply',
    'water_supply',
    'sewage',
    'road_access',
];

function slugify(raw) {
    if (raw === undefined || raw === null) return '';
    return String(raw)
        .trim()
        .toLowerCase()
        .replace(/[\u2013\u2014\u2212]/g, '-')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
}

function mapAlias(raw, aliasMap, allowedSet) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const k = slugify(raw);
    if (!k) return undefined;
    if (aliasMap[k]) return aliasMap[k];
    if (allowedSet && allowedSet.has(k)) return k;
    return undefined;
}

function normalizeConstructionStatus(cs) {
    if (cs === undefined || cs === null || cs === '') return undefined;
    const k = slugify(cs);
    if (!k) return undefined;
    if (CONSTRUCTION_TO_PHYSICAL[k]) return CONSTRUCTION_TO_PHYSICAL[k];
    if (PHYSICAL_CONSTRUCTION.includes(k)) return k;
    return undefined;
}

function normalizeIntent(intent) {
    if (!intent) return 'for_sale';
    const k = slugify(intent);
    if (INTENT_ALLOWED.has(k)) return k;
    if (k === 'sale' || k === 'sell' || k === 'selling' || k === 'buy') return 'for_sale';
    if (k === 'rent' || k === 'rent_out' || k === 'rental' || k === 'lease' || k === 'letting') {
        return 'for_rent';
    }
    if (k === 'offplan') return 'off_plan';
    return 'for_sale';
}

function normalizeTitleType(tt) {
    return mapAlias(tt, TITLE_TYPE_ALIASES, new Set(Object.values(TITLE_TYPE_ALIASES)));
}

function normalizeCondition(c) {
    return mapAlias(c, {}, CONDITION_ALLOWED);
}

function normalizePaymentPlan(pp) {
    const k = slugify(pp);
    if (!k) return undefined;
    if (PAYMENT_PLAN_ALLOWED.has(k)) return k;
    if (k === 'cash' || k === 'full' || k === 'full_payment') return 'outright';
    if (k === 'instalment' || k === 'installments' || k === 'payment_plan') return 'installment';
    if (k === 'off_plan' || k === 'milestones' || k === 'milestone') return 'off_plan_milestones';
    return undefined;
}

function normalizeCurrency(cur) {
    if (!cur || typeof cur !== 'string') return 'NGN';
    const k = cur.trim().toUpperCase();
    return CURRENCY_ALLOWED.has(k) ? k : 'NGN';
}

function normalizeSellingEntityType(t) {
    return mapAlias(t, SELLING_ENTITY_ALIASES, new Set(Object.values(SELLING_ENTITY_ALIASES)));
}

function normalizeSupply(field, val) {
    if (field === 'power_supply') return mapAlias(val, POWER_ALIASES, new Set(Object.values(POWER_ALIASES)));
    if (field === 'water_supply') return mapAlias(val, WATER_ALIASES, new Set(Object.values(WATER_ALIASES)));
    if (field === 'sewage') return mapAlias(val, SEWAGE_ALIASES, new Set(Object.values(SEWAGE_ALIASES)));
    if (field === 'road_access') return mapAlias(val, ROAD_ALIASES, new Set(Object.values(ROAD_ALIASES)));
    return undefined;
}

function normalizeSubmissionChannel(ch) {
    return mapAlias(ch, {}, SUBMISSION_CHANNEL_ALLOWED) || 'portal';
}

function verificationPropertyType(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    return canonicalPropertyType(raw);
}

function setNormalizedField(fields, key, value) {
    if (value === undefined || value === null || value === '') {
        delete fields[key];
    } else {
        fields[key] = value;
    }
}

/**
 * Normalize a partial verification update body (agency PATCH).
 * Returns only keys that were present on the input and successfully mapped.
 * Empty/null clears the column. Unmappable free-text is omitted (dropped).
 */
function sanitizeVerificationPatch(body) {
    const src = body || {};
    const out = {};
    const dropped = [];

    for (const key of VERIFICATION_ENUM_FIELDS) {
        if (src[key] === undefined) continue;
        const raw = src[key];
        if (raw === null || raw === '') {
            out[key] = null;
            continue;
        }
        let next;
        switch (key) {
            case 'intent':
                next = normalizeIntent(raw);
                break;
            case 'submission_channel':
                next = normalizeSubmissionChannel(raw);
                break;
            case 'property_type':
                next = verificationPropertyType(raw);
                break;
            case 'construction_status':
                next = normalizeConstructionStatus(raw);
                break;
            case 'condition':
                next = normalizeCondition(raw);
                break;
            case 'title_type':
                next = normalizeTitleType(raw);
                break;
            case 'payment_plan':
                next = normalizePaymentPlan(raw);
                break;
            case 'currency':
                next = normalizeCurrency(raw);
                break;
            case 'selling_entity_type':
                next = normalizeSellingEntityType(raw);
                break;
            case 'power_supply':
            case 'water_supply':
            case 'sewage':
            case 'road_access':
                next = normalizeSupply(key, raw);
                break;
            default:
                next = undefined;
        }
        if (next === undefined || next === null || next === '') {
            dropped.push({ field: key, value: raw });
            continue;
        }
        out[key] = next;
    }

    return { fields: out, dropped };
}

/**
 * Friendly error when a Postgres CHECK still fires (should be rare after sanitize).
 */
function checkConstraintClientError(err) {
    if (!err || err.code !== '23514') return null;
    const name = String(err.constraint || '');
    const field = name
        .replace(/^listing_verifications_/, '')
        .replace(/_check$/, '')
        .replace(/_check$/, '');
    const hints = {
        construction_status:
            'Use finished, semi_finished, under_construction, off_plan, or plots.',
        condition: 'Use new, renovated, or existing.',
        property_type:
            'Use apartment, house, duplex, bungalow, land, commercial, villa, or penthouse.',
        title_type:
            'Use c_of_o, r_of_o, governors_consent, deed_of_assignment, customary, or allocation_letter.',
        payment_plan: 'Use outright, installment, mortgage, or off_plan_milestones.',
        selling_entity_type:
            'Use developer, agent, owner_direct, cooperative, or subsidiary.',
        intent: 'Use for_sale, for_rent, or off_plan.',
        power_supply: 'Use grid, grid_inverter, solar, generator_only, or none.',
        water_supply: 'Use mains, borehole, or none.',
        sewage: 'Use mains, septic, or soakaway.',
        road_access: 'Use tarred, graded, untarred, or seasonal.',
    };
    const hint = hints[field] || 'One or more fields have invalid enum values.';
    const error = new Error(`Invalid ${field || 'field'}: ${hint}`);
    error.status = 400;
    error.code = 'INVALID_ENUM';
    error.field = field || undefined;
    error.constraint = name || undefined;
    return error;
}

module.exports = {
    PHYSICAL_CONSTRUCTION,
    UI_CONSTRUCTION,
    CONSTRUCTION_TO_PHYSICAL,
    VERIFICATION_ENUM_FIELDS,
    slugify,
    normalizeConstructionStatus,
    normalizeIntent,
    normalizeTitleType,
    normalizeCondition,
    normalizePaymentPlan,
    normalizeCurrency,
    normalizeSellingEntityType,
    normalizeSupply,
    normalizeSubmissionChannel,
    verificationPropertyType,
    setNormalizedField,
    sanitizeVerificationPatch,
    checkConstraintClientError,
    normalizeListingType,
};
