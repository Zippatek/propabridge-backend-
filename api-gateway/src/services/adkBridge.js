/**
 * Best-effort calls from API gateway → ADK (session transcript, etc.).
 */

'use strict';

const ADK_BASE = (
    process.env.PROPA_ADK_BASE ||
    process.env.ADK_BASE_URL ||
    'https://propabridge-adk-480235407496.us-central1.run.app'
).replace(/\/+$/, '');

const ADK_SECRET =
    process.env.ADK_INTERNAL_SECRET ||
    process.env.CRON_SECRET ||
    'propa_cron_secret_v1';

/**
 * Persist an ops WhatsApp message into the seller's Propa ADK session history
 * so the next agent turn can see capture/verify links and not invent buyer search.
 */
async function recordOpsOutboundInAdkSession({
    phone,
    message,
    kind = 'capture_request',
    captureUrl = null,
    captureToken = null,
    pendingListingId = null,
    listingId = null,
    metadata = null,
} = {}) {
    if (!phone || !message) {
        return { ok: false, skipped: true, reason: 'missing_phone_or_message' };
    }
    const url = `${ADK_BASE}/api/internal/ops-outbound`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-adk-secret': ADK_SECRET,
            },
            body: JSON.stringify({
                phone,
                message,
                kind,
                capture_url: captureUrl,
                capture_token: captureToken,
                pending_listing_id: pendingListingId,
                listing_id: listingId,
                metadata: metadata || undefined,
            }),
            signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            console.warn(
                '[adkBridge] ops-outbound failed',
                res.status,
                data?.error || data?.detail || '',
            );
            return { ok: false, status: res.status, error: data?.error || data?.detail || res.statusText };
        }
        return { ok: true, ...data };
    } catch (err) {
        console.warn('[adkBridge] ops-outbound error:', err.message || err);
        return { ok: false, error: err.message || 'ops-outbound failed' };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    ADK_BASE,
    recordOpsOutboundInAdkSession,
};
