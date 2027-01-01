'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clockSkew, packingReview, evidence } = require('../kits/full/epcis/packing.cjs');
const { clockSensitivity } = require('../kits/full/epcis/unpacking.cjs');
const { handoverOf } = require('../kits/full/epcis/handover.cjs');
const { keyOf } = require('../kits/full/epcis/identity.cjs');

const parentID = 'https://example.org/pallet';
const epcClass = 'https://example.org/lot';

test('the CLI requires an exact offset bound and a review records the distinct origins', () => {
  for (const value of ['-1', '0', '1.5', '100ms', '1e3', '0005', ' 1', '123456789']) {
    assert.throws(() => clockSkew(value), /clock-skew-ms/);
  }
  assert.equal(clockSkew(undefined), undefined);
  assert.equal(clockSkew('86400000'), 86400000);
  assert.throws(() => packingReview({ clockSkewMs: clockSkew('86400001') }), /clockSkewMs/);
  const ids = ['f', 'e', 'a', 'b', 'c', 'a', 'd'];
  assert.deepEqual(evidence(ids), { count: 6, shownCount: 5, omittedCount: 1, eventIDs: ['a', 'b', 'c', 'd', 'e'] });
  const pack = { ev: { parentID, eventID: 'p' }, item: { key: epcClass, quantity: 0.3 },
    loads: [0.1, 0.2].map(quantity => ({ quantity, eventIDs: ids })) };
  const row = packingReview({ packingAmount: 'total', disclosure: true }).decide(pack);
  assert.deepEqual([row.inside, row.loose, row.reason, row.contents], [0.3, 0, null, evidence(ids, true)]);
  assert.equal(packingReview({}).decide(pack).reason, 'LOT_MAY_BE_COUNTED_TWICE');
});

test('interchanging a removal and scan only changes the named pallet in the tolerance window', () => {
  const ev = { type: 'AggregationEvent', action: 'DELETE', parentID, eventID: 'remove' };
  const parent = keyOf(parentID);
  const item = { container: parent, from: 1n, to: 4000n, removedBy: ev.eventID, amounts: [] };
  const view = quantity => ({ lots: [{ epcClass, quantity }], nested: [], loadOf: new Map() });
  const scan = { ev: { type: 'ObjectEvent', action: 'OBSERVE' }, eventID: 'ship', leaving: true, time: 3000n,
    items: [parent], amounts: [], voidedBy: [], view: view(4) };
  const look = (items, amounts, time, { sample }) => {
    assert.equal(sample({ ...item, container: 'other' }), time);
    assert.equal(sample({ ...item, removedBy: 'other' }), time);
    return view(sample(item) < item.to ? 4 : 0);
  };
  const alerts = [];
  const result = clockSensitivity([{ ev, time: item.to }], new Map([[parent, [{ ...scan, time: 2999n }, scan]]]),
    look, { inside: new Map([[parent, [item]]]) }, alerts, { clockSkewMs: 1 });
  assert.equal(result.count, 1);
  assert.deepEqual([result.examples[0].departureFirst, result.examples[0].unpackingFirst], [4, 0]);
  assert.deepEqual(alerts, [{ id: epcClass, reason: 'UNPACKING_ORDER_CHANGES_QUANTITY' }]);
});

test('transaction evidence distinguishes equality, partial receipt, excess and equal timestamps', () => {
  const line = (leaving, time, quantity) => ({
    quantity, uom: 'KGM', scan: { leaving, time, eventID: leaving ? 's' : 'r', kind: leaving ? 'shipping' : 'receiving',
      ev: { type: 'ObjectEvent', action: 'OBSERVE', bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.org/po/1' }] },
      view: { lots: [], twice: [] }, voidedBy: [] },
  });
  for (const [time, weight, reason, confirmed, unconfirmed] of [
    [2n, 2.1, null, 2.1, 0], [2n, 2, 'PARTIAL_RECEIPT', 2, 0.1],
    [2n, 2.2, 'RECEIPT_EXCEEDS_DEPARTURE', null, null], [1n, 2.1, 'ORDER_UNCLEAR', null, null],
  ]) {
    const alerts = [];
    const [result] = handoverOf(new Map([[epcClass, [line(true, 1n, 2.1), line(false, time, weight)]]]), alerts);
    assert.deepEqual([result.reason, result.confirmed, result.unconfirmed], [reason, confirmed, unconfirmed]);
    assert.equal(alerts.length, reason ? 1 : 0);
  }
});
