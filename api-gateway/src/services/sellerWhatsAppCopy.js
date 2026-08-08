/**
 * Short Nigerian-clear WhatsApp copy for seller-led verification.
 * Keep messages short — WhatsApp + trust-first tone.
 */

function buildCaptureRequestMessage({ listingTitle, location, captureUrl }) {
    const where = listingTitle || location || 'your property';
    return [
        'Propabridge — verify your listing',
        '',
        `Please complete live photos for ${where} so we can verify it.`,
        '',
        'Open this link on your phone *at the property*, allow location, and take each shot:',
        captureUrl,
        '',
        'Takes a few minutes. No agent visit needed.',
        '— Propabridge Ops (notification only; not Propa AI)',
    ].join('\n');
}

function buildMissingInfoMessage({ listingTitle, location, missingLines, captureUrl, agencyEditUrl }) {
    const where = listingTitle || location || 'your listing';
    const lines = Array.isArray(missingLines) ? missingLines.filter(Boolean) : [];
    const body = [
        'Propabridge — we need a few details',
        '',
        `For ${where}, please send / complete:`,
        ...(lines.length ? lines.map((l) => `• ${l}`) : ['• Clearer location / more photos / title file no.']),
        '',
    ];
    if (agencyEditUrl) {
        body.push('Edit in your agency dashboard:', agencyEditUrl, '');
    }
    if (captureUrl) {
        body.push(
            'For verified live photos (GPS + checklist — required for verification), open:',
            captureUrl,
            '',
            'WhatsApp gallery photos alone are not enough for verification.',
            '',
        );
    }
    body.push('Reply on WhatsApp if you need help.', '— Propabridge Ops (notification only; not Propa AI)');
    return body.join('\n');
}

function buildCaptureReminderMessage({ listingTitle, location, captureUrl }) {
    const where = listingTitle || location || 'your property';
    return [
        'Propabridge — gentle reminder',
        '',
        `We still need live photos for ${where} before we can verify.`,
        '',
        'Finish the checklist here (at the property):',
        captureUrl,
        '',
        'One reminder only — thank you.',
        '— Propabridge Ops (notification only; not Propa AI)',
    ].join('\n');
}

function buildAgencyInviteMessage({ agencyName, listingCount, inviteUrl }) {
    const name = agencyName || 'your agency';
    const countBit =
        listingCount != null && Number(listingCount) >= 3
            ? `You have ${listingCount} listings with us — `
            : '';
    return [
        'Propabridge — agency dashboard',
        '',
        `${countBit}manage them in one place.`,
        '',
        `Set your password for ${name}:`,
        inviteUrl,
        '',
        'Upload photos, fix details, track verification — faster than WhatsApp one-by-one.',
        '— Propabridge Ops (notification only; not Propa AI)',
    ].join('\n');
}

/**
 * Non-accusatory Propabridge Price Opinion for sellers.
 * Admin-triggered only — never auto-spam.
 * Includes band + plain-English reason (comps), never claims Red Book status.
 */
function buildPriceSuggestionMessage({
    listingTitle,
    location,
    askingLabel,
    suggestedRangeLabel,
    sampleSize,
    periodHint,
    reasonLine,
    gapPct,
    direction,
    confidence,
}) {
    const where = listingTitle || location || 'your listing';
    const ask = askingLabel || 'your current ask';
    const range = suggestedRangeLabel || 'a tighter band for that area';
    const sampleBit =
        sampleSize != null && Number(sampleSize) > 0
            ? ` (${sampleSize} similar listing${Number(sampleSize) === 1 ? '' : 's'} on Propabridge)`
            : '';
    const period = periodHint ? ` ${periodHint}` : '';
    const confBit =
        confidence && confidence !== 'unmeasured'
            ? ` Our confidence in this read is ${confidence}.`
            : '';
    const gapBit =
        gapPct != null && direction === 'above'
            ? ` That puts the ask about ${Math.abs(gapPct)}% above our mid comps.`
            : gapPct != null && direction === 'below'
              ? ` That puts the ask about ${Math.abs(gapPct)}% below our mid comps.`
              : '';
    const reason =
        reasonLine ||
        `Similar homes in this area typically ask around ${range}${period}${sampleBit}.`;

    return [
        'Propabridge — price opinion',
        '',
        `For ${where}:`,
        reason,
        '',
        `Our read: ${range}${period}.${confBit}${gapBit}`,
        '',
        `Your current ask is ${ask}. If you can move closer to that band, listings tend to get more serious enquiries.`,
        '',
        'This is a Propabridge Price Opinion (comparable-based), not a formal surveyor valuation. Reply with a new ask if you want us to update it, or tell us if the price is firm (unit rate, short-let, or special terms).',
        '',
        '— Propabridge Ops (notification only; not Propa AI)',
    ].join('\n');
}

module.exports = {
    buildCaptureRequestMessage,
    buildMissingInfoMessage,
    buildCaptureReminderMessage,
    buildAgencyInviteMessage,
    buildPriceSuggestionMessage,
};
