/**
 * NIPOST Address Verification System — integration stub.
 *
 * READ THIS BEFORE TOUCHING ANYTHING HERE.
 *
 * NIPOST operates an Address Verification System and a digital addressing
 * programme, and a verified NIPOST address would be the single strongest
 * non-Google signal available to us in Nigeria. But:
 *
 *   • We do NOT have a partner agreement or credentials today.
 *   • There is no documented public REST API we are entitled to call.
 *   • Onboarding is a commercial/partner process, not a signup form.
 *
 * So this module deliberately DOES NOT CALL ANYTHING. It returns
 * `not_configured` and the report says nothing. That is the honest state.
 *
 * What it does provide is the seam: when a partner agreement lands, set
 * NIPOST_AVS_ENABLED=true plus the base URL and key, implement `lookup()`
 * against the real contract, and the pipeline picks it up without any other
 * file changing.
 *
 * Partner / onboarding entry points (not API endpoints — do not call them as
 * though they were):
 *   https://verify.nipost.gov.ng
 *   https://avs.nipost.gov.ng
 *
 * ABSOLUTE RULE: nothing from this module appears in buyer-facing copy until
 * it returns real data from a real agreement. `customerFacingNote()` returns
 * null in every unconfigured state, and the report must treat null as "print
 * nothing" rather than "print an empty section". Claiming a government
 * address verification we do not have would be exactly the kind of false
 * authority this product exists to argue against — and it is adjacent to the
 * AGIS claim we never make.
 */

'use strict';

const PARTNER_URLS = {
    verify: 'https://verify.nipost.gov.ng',
    avs: 'https://avs.nipost.gov.ng',
};

const STATUS = {
    DISABLED: 'not_configured',
    MISSING_CREDENTIALS: 'enabled_but_missing_credentials',
    READY: 'ready',
};

function flagEnabled() {
    return /^(1|true|yes|on)$/i.test(String(process.env.NIPOST_AVS_ENABLED || '').trim());
}

function baseUrl() {
    return String(process.env.NIPOST_AVS_BASE_URL || '').trim();
}

function apiKey() {
    return String(process.env.NIPOST_AVS_API_KEY || process.env.NIPOST_API_KEY || '').trim();
}

/**
 * What state is the integration in? Ops reads this; buyers never do.
 */
function integrationState() {
    if (!flagEnabled()) {
        return {
            status: STATUS.DISABLED,
            usable: false,
            ops_note:
                'NIPOST AVS is switched off. There is no partner agreement and no credentials, so we make no address-verification claim. Set NIPOST_AVS_ENABLED once an agreement is in place.',
            partner_urls: PARTNER_URLS,
        };
    }
    if (!baseUrl() || !apiKey()) {
        return {
            status: STATUS.MISSING_CREDENTIALS,
            usable: false,
            ops_note:
                'NIPOST_AVS_ENABLED is set but NIPOST_AVS_BASE_URL / NIPOST_AVS_API_KEY are not. Nothing will be called and no claim will be made.',
            partner_urls: PARTNER_URLS,
        };
    }
    return {
        status: STATUS.READY,
        usable: true,
        ops_note: 'NIPOST AVS credentials present.',
        partner_urls: PARTNER_URLS,
    };
}

/**
 * Address lookup.
 *
 * Intentionally unimplemented against a live contract. When the agreement
 * exists, replace the body below with the real request and keep the return
 * shape: { status, verified, address, coordinates, raw }.
 *
 * Until then this always resolves to a non-answer, and never throws, so a
 * caller can await it unconditionally.
 */
async function lookup(/* { address, state, lga, district } */) {
    const state = integrationState();
    if (!state.usable) {
        return {
            status: state.status,
            verified: null,
            address: null,
            coordinates: null,
            note: state.ops_note,
        };
    }

    // ── Implement the partner contract here. ────────────────────────────────
    // Deliberately not guessed at: inventing a request shape against an API we
    // have never seen would produce confident nonsense on the first real call.
    return {
        status: 'not_implemented',
        verified: null,
        address: null,
        coordinates: null,
        note:
            'NIPOST AVS credentials are present but the request contract has not been implemented. No claim is made.',
    };
}

/**
 * Buyer-facing text. NULL until the integration genuinely returns data.
 *
 * Do not "helpfully" return a placeholder sentence here. A sentence mentioning
 * NIPOST at all implies we checked something, and we have not.
 */
function customerFacingNote(result) {
    if (!result || result.verified !== true || !result.address) return null;
    return `This address matches a NIPOST-registered address. That confirms the address exists as registered; it says nothing about who owns the land.`;
}

/** Whether this order should even attempt a lookup. */
function shouldAttempt() {
    return integrationState().usable;
}

module.exports = {
    PARTNER_URLS,
    STATUS,
    flagEnabled,
    integrationState,
    lookup,
    customerFacingNote,
    shouldAttempt,
};
