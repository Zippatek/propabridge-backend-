'use strict';

const assert = require('assert');
const {
    normalizeConstructionStatus,
    normalizeIntent,
    normalizeTitleType,
    normalizeSellingEntityType,
    normalizeSupply,
    sanitizeVerificationPatch,
    checkConstraintClientError,
} = require('../src/utils/normalizeVerificationEnums');

function test(name, fn) {
    try {
        fn();
        console.log('ok ', name);
    } catch (e) {
        console.error('FAIL', name, e.message);
        process.exitCode = 1;
    }
}

test('construction UI → physical', () => {
    assert.strictEqual(normalizeConstructionStatus('finished'), 'completed');
    assert.strictEqual(normalizeConstructionStatus('semi-finished'), 'finishing');
    assert.strictEqual(normalizeConstructionStatus('semi_finished'), 'finishing');
    assert.strictEqual(normalizeConstructionStatus('under_construction'), 'walling');
    assert.strictEqual(normalizeConstructionStatus('off_plan'), 'bare_land');
    assert.strictEqual(normalizeConstructionStatus('plots'), 'bare_land');
    assert.strictEqual(normalizeConstructionStatus('Fully Finished'), 'completed');
    assert.strictEqual(normalizeConstructionStatus('completed'), 'completed');
    assert.strictEqual(normalizeConstructionStatus('garbage'), undefined);
});

test('intent aliases', () => {
    assert.strictEqual(normalizeIntent('rent'), 'for_rent');
    assert.strictEqual(normalizeIntent('sell'), 'for_sale');
    assert.strictEqual(normalizeIntent('for_sale'), 'for_sale');
});

test('title + seller aliases', () => {
    assert.strictEqual(normalizeTitleType('C of O'), 'c_of_o');
    assert.strictEqual(normalizeTitleType('certificate of occupancy'), 'c_of_o');
    assert.strictEqual(normalizeSellingEntityType('individual'), 'owner_direct');
    assert.strictEqual(normalizeSellingEntityType('company'), 'developer');
});

test('utility aliases', () => {
    assert.strictEqual(normalizeSupply('power_supply', 'generator'), 'generator_only');
    assert.strictEqual(normalizeSupply('power_supply', 'inverter'), 'grid_inverter');
    assert.strictEqual(normalizeSupply('water_supply', 'borehole'), 'borehole');
    assert.strictEqual(normalizeSupply('road_access', 'paved'), 'tarred');
    assert.strictEqual(normalizeSupply('power_supply', 'grid / solar…'), undefined);
});

test('sanitizeVerificationPatch maps construction', () => {
    const { fields, dropped } = sanitizeVerificationPatch({
        construction_status: 'finished',
        selling_entity_type: 'individual / company',
        power_supply: 'solar',
    });
    assert.strictEqual(fields.construction_status, 'completed');
    assert.strictEqual(fields.power_supply, 'solar');
    assert.ok(dropped.some((d) => d.field === 'selling_entity_type'));
    assert.strictEqual(fields.selling_entity_type, undefined);
});

test('checkConstraintClientError → 400', () => {
    const err = checkConstraintClientError({
        code: '23514',
        constraint: 'listing_verifications_construction_status_check',
    });
    assert.ok(err);
    assert.strictEqual(err.status, 400);
    assert.strictEqual(err.field, 'construction_status');
    assert.match(err.message, /finished/);
});

if (!process.exitCode) console.log('\nAll normalizeVerificationEnums tests passed.');
