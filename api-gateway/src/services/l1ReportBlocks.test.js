/**
 * Run: node api-gateway/src/services/l1ReportBlocks.test.js
 */
'use strict';

const assert = require('assert');
const {
    parseSurveyCoordinates,
    haversineMeters,
    extractPaymentSignals,
    tidyAdvertArea,
    buildDocumentTable,
    buildSurveyVsPin,
    buildPaymentHygiene,
    buildCompetingClaim,
    buildLawyerPack,
    DOUBLE_SALE_LIMIT,
    NO_DOCS_ASK,
    LAWYER_SEARCHES,
} = require('./l1ReportBlocks');

{
    const c = parseSurveyCoordinates('9.0765, 7.3986');
    assert.ok(c);
    assert.ok(Math.abs(c.lat - 9.0765) < 0.0001);
}

{
    const c = parseSurveyCoordinates(`9°04'35.4"N 7°23'55.0"E`);
    assert.ok(c);
    assert.ok(c.lat > 9 && c.lat < 10);
    assert.ok(c.lng > 7 && c.lng < 8);
}

{
    const d = haversineMeters(9.076, 7.399, 9.08, 7.4);
    assert.ok(d > 0 && d < 2000);
}

{
    const s = extractPaymentSignals('Pay into my personal account today. Another buyer is ready. WhatsApp only.');
    assert.strictEqual(s.personal_account, true);
    assert.strictEqual(s.whatsapp_only, true);
    assert.strictEqual(s.urgency_48h, true);
}

{
    const area = tidyAdvertArea('Houses Block of Flats Abuja Katampe District Main 3461777');
    assert.ok(/katampe/i.test(area));
    assert.ok(!/3461777/.test(area));
    assert.ok(!/Houses Block of Flats/i.test(area));
}

{
    const area = tidyAdvertArea('Block of Flats Abuja Katampe District Exquisite With Open Plan Kitchen');
    assert.ok(/katampe/i.test(area));
    assert.ok(!/exquisite/i.test(area));
    assert.ok(!/open plan/i.test(area));
}

{
    const table = buildDocumentTable({
        documents: { status: 'no_documents' },
        row: { seller_name: 'Ada' },
        listing: { area: 'Katampe' },
    });
    assert.strictEqual(table.status, 'Requires legal/title confirmation');
    assert.strictEqual(table.ask, NO_DOCS_ASK);
    assert.ok(!/AGIS|telephone/i.test(NO_DOCS_ASK));
}

{
    const table = buildDocumentTable({
        documents: {
            status: 'complete',
            documents: [
                {
                    status: 'complete',
                    title_holder_name: 'Chinedu Okeke',
                    title_file_no: null,
                    plot_number: 'Plot 12',
                },
            ],
            missing_file_number: true,
        },
        row: { seller_name: 'Ada Musa' },
        listing: { area: 'Katampe' },
    });
    assert.strictEqual(table.status, 'Requires legal/title confirmation');
    assert.strictEqual(table.holder_mismatch, true);
    assert.strictEqual(table.missing_file_number, true);
    assert.ok(/string compare/i.test(table.text));
}

{
    const pin = buildSurveyVsPin({
        documents: {
            documents: [{ document_kind: 'survey_plan', coordinates: { lat: 9.2, lng: 7.5 } }],
        },
        lat: 9.076,
        lng: 7.399,
    });
    assert.strictEqual(pin.status, 'Evidence found');
    assert.ok(/does not sit on the pin/i.test(pin.text));
}

{
    const none = buildSurveyVsPin({ documents: { status: 'no_documents', documents: [] }, lat: 9, lng: 7 });
    assert.strictEqual(none.checklist_state, 'not_run');
}

{
    const hy = buildPaymentHygiene({
        row: {
            seller_details: 'Pay into my personal account. 48 hours only. WhatsApp only.',
            seller_name: 'Agent Tunde',
            seller_phone: '+2348011111111',
        },
        listing: { description: '' },
    });
    assert.strictEqual(hy.status, 'Evidence found');
    assert.ok(/personal account/i.test(hy.text));
}

{
    const claim = buildCompetingClaim({
        dupListing: { status: 'complete', count: 2, listings: [] },
        dupPins: { status: 'complete', count: 1 },
        samePhotos: { status: 'complete', count: 1, matches: [{ agency_name: 'Other Ltd', price: '80m' }] },
        sellerRisk: { seller: { sources: [] }, estate: { sources: [] } },
    });
    assert.strictEqual(claim.status, 'Evidence found');
    assert.ok(claim.text.includes(DOUBLE_SALE_LIMIT));
    assert.ok(/not evidence of a double sale/i.test(claim.text));
    assert.ok(/similar properties/i.test(claim.text));
    assert.ok(!/the same property appears to be advertised/i.test(claim.text));
}

{
    const own = buildCompetingClaim({
        dupListing: { status: 'complete', count: 6, listings: [] },
        dupPins: { status: 'complete', count: 2 },
        samePhotos: { status: 'complete', count: 0, matches: [] },
        sellerRisk: { seller: { sources: [] }, estate: { sources: [] } },
        ownCatalogue: true,
    });
    assert.notStrictEqual(own.status, 'Evidence found');
    assert.ok(/market context/i.test(own.text));
    assert.ok(/not a competing claim/i.test(own.text));
}

// Own stock is not a blanket amnesty: our photos running under someone else's
// name or price is still a competing-advert signal.
{
    const ownWithStolenPhotos = buildCompetingClaim({
        dupListing: { status: 'complete', count: 6, listings: [] },
        dupPins: { status: 'complete', count: 2 },
        samePhotos: {
            status: 'complete',
            count: 1,
            matches: [{ agency_name: 'Sunrise Homes', price: '₦22,000,000' }],
        },
        sellerRisk: { seller: { sources: [] }, estate: { sources: [] } },
        ownCatalogue: true,
    });
    assert.strictEqual(ownWithStolenPhotos.status, 'Evidence found');
    assert.ok(/under another agent or price/i.test(ownWithStolenPhotos.text));
    assert.ok(/Sunrise Homes/.test(ownWithStolenPhotos.text));
}

// Our own duplicate record carries no other agent or price — a note, not a finding.
{
    const ownDuplicateRecord = buildCompetingClaim({
        dupListing: { status: 'complete', count: 6, listings: [] },
        dupPins: { status: 'complete', count: 2 },
        samePhotos: { status: 'complete', count: 1, matches: [{}] },
        sellerRisk: { seller: { sources: [] }, estate: { sources: [] } },
        ownCatalogue: true,
    });
    assert.notStrictEqual(ownDuplicateRecord.status, 'Evidence found');
    assert.ok(/duplicate-listing note/i.test(ownDuplicateRecord.text));
}

{
    const claim = buildCompetingClaim({
        dupListing: { status: 'error' },
        dupPins: { status: 'complete', count: 0 },
        samePhotos: { status: 'not_run' },
        sellerRisk: { seller: { sources: [] }, estate: { sources: [] } },
    });
    assert.ok(/duplicate-advert search did not complete/i.test(claim.text));
    assert.notStrictEqual(claim.status, 'Verified');
    assert.strictEqual(claim.status, 'Could not verify');
}

{
    const pack = buildLawyerPack({ recommendL2: true });
    assert.strictEqual(pack.searches.length, 4);
    assert.strictEqual(pack.searches.join('\n'), LAWYER_SEARCHES.join('\n'));
    assert.ok(/independent Nigerian property lawyer/i.test(pack.intro));
    assert.ok(/not Propabridge/i.test(pack.intro));
    assert.ok(!/AGIS|telephone/i.test(pack.intro));
    assert.ok(!/AGIS|telephone/i.test(pack.what_we_did_not || ''));
    assert.ok(/lawyer/i.test(pack.what_we_did_not));
    assert.ok(pack.l2_note);
}

{
    const failed = buildDocumentTable({
        documents: { status: 'failed', fail_reason: 'Bedrock 400: PDF as image', documents: [] },
        row: { seller_details: 'Buyer Name', contact_name: 'Buyer Name' },
        listing: { area: 'Katampe' },
        sellerName: null,
    });
    assert.strictEqual(failed.status, 'Could not verify');
    assert.ok(!/Bedrock 400/i.test(failed.text));
    assert.ok(/could not be read/i.test(failed.text));
    assert.ok(!/Buyer Name/.test(JSON.stringify(failed.rows)));
}

console.log('l1ReportBlocks.test.js ok');
