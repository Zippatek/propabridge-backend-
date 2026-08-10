/**
 * Simple in-process WhatsApp send throttle (bulk capture invites).
 * Default: 10 sends / 60s window — shared across callers in this process.
 */

const DEFAULT_MAX = Number(process.env.WA_BULK_MAX_PER_MIN || 10);
const WINDOW_MS = 60_000;

const timestamps = [];

function prune(now = Date.now()) {
    while (timestamps.length && now - timestamps[0] >= WINDOW_MS) {
        timestamps.shift();
    }
}

function slotsUsed() {
    prune();
    return timestamps.length;
}

function slotsRemaining(max = DEFAULT_MAX) {
    return Math.max(0, max - slotsUsed());
}

/**
 * Wait until a send slot is available, then reserve it.
 * @param {{ maxPerMin?: number }} [opts]
 */
async function acquireWhatsAppSlot(opts = {}) {
    const max = opts.maxPerMin != null ? Number(opts.maxPerMin) : DEFAULT_MAX;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        prune();
        if (timestamps.length < max) {
            timestamps.push(Date.now());
            return;
        }
        const waitMs = Math.max(200, WINDOW_MS - (Date.now() - timestamps[0]) + 50);
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 15_000)));
    }
}

module.exports = {
    DEFAULT_MAX,
    acquireWhatsAppSlot,
    slotsRemaining,
    slotsUsed,
};
