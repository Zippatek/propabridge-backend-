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
        '— Propabridge Ops',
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
        body.push('Or complete live photos here:', captureUrl, '');
    }
    body.push('Reply on WhatsApp if you need help.', '— Propabridge Ops');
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
        '— Propabridge Ops',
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
        '— Propabridge Ops',
    ].join('\n');
}

module.exports = {
    buildCaptureRequestMessage,
    buildMissingInfoMessage,
    buildCaptureReminderMessage,
    buildAgencyInviteMessage,
};
