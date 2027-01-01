'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const digit = text => text + (10 - [...text].reverse().reduce((sum, d, i) => sum + d * (i % 2 ? 1 : 3), 0) % 10) % 10;
const box = n => 'https://id.gs1.org/00/' + digit('0952123400000' + String(n).padStart(4, '0'));
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1', ITEM = 'https://id.gs1.org/01/09521234543213', LOT = ITEM + '/10/L1', OTHER = ITEM + '/10/L2';
const HOME = 'https://id.gs1.org/414/' + digit('952123400001'), CUSTOMER = 'https://id.gs1.org/414/' + digit('952999900001');
const [K, K2, PALLET, DRUM] = [1, 2, 3, 4].map(box);

let count = 0;
const ev = (type, hour, more, place = HOME) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: new Date(Date.UTC(2026, 11, 1) + hour * 3600000).toISOString().replace('.000Z', 'Z'), eventTimeZoneOffset: '+00:00', readPoint: { id: place }, bizLocation: { id: place }, ...more });
const q = (quantity, epcClass = LOT, uom) => ({ epcClass, ...(quantity === null ? {} : { quantity }), ...(uom ? { uom } : {}) });
const kids = what => { const [ids, amounts] = [what.filter(x => typeof x === 'string'), what.filter(x => typeof x !== 'string')]; return { ...(ids.length ? { childEPCs: ids } : {}), ...(amounts.length ? { childQuantityList: amounts } : {}) }; };
const make = (quantity, lot = LOT, uom) => ev('TransformationEvent', 1, { bizStep: 'commissioning', inputQuantityList: [q(5, RAW, 'KGM')], outputQuantityList: [q(quantity, lot, uom)] });
const unpack = (hour, parentID, ...what) => ev('AggregationEvent', hour, { action: 'DELETE', bizStep: 'unpacking', parentID, ...kids(what) });
const pack = (hour, parentID, ...what) => ev('AggregationEvent', hour, { action: 'ADD', bizStep: 'packing', parentID, ...kids(what) });
const scan = (hour, bizStep, epcList, fields = {}) => ev('ObjectEvent', hour, {
  action: 'OBSERVE', bizStep, epcList, ...fields,
}, bizStep === 'receiving' ? CUSTOMER : HOME);
const ship = (hour = 4, fields) => scan(hour, 'shipping', [PALLET], fields);
const doc = eventList => ({ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2027-02-01T00:00:00Z', epcisBody: { eventList } });
const mixed = (amount, inside = 40) => [make(100), pack(2, K, q(inside)), pack(3, PALLET, K, q(amount))];
const run = (list, options = {}, root = RAW, at) => trace(history([doc(list)]), root, at, options);
const tally = (out, id = LOT) => {
  const x = out.lots.find(l => l.id === id);
  return [x.shipped[0]?.quantity ?? 0, x.notLeft?.[0]?.quantity ?? null, out.reviewRequired];
};
const rule = (amount, ev, revision = 'v2') => ({ source: 'factory-a', revision, amount, eventIDs: [ev.eventID] });

test('each of 25 mixed packing histories admits two discrete readings, and never rewrites the document', () => {
  for (const n of [6, 12, 20, 30, 40]) for (let x = 1; x <= 5; x++) {
    const events = [...mixed(n + x, n), ship()], original = structuredClone(events);
    const review = run(events);
    assert.deepEqual(tally(review), [2 * n + x, null, true]);
    assert.deepEqual(review.alerts.map(a => a.reason), ['LOT_MAY_BE_COUNTED_TWICE']);
    const [choice] = review.packingAmounts;
    assert.deepEqual([choice.eventID, choice.inside, choice.stated, choice.extraTotal, choice.inclusiveTotal, choice.loose],
      [events[2].eventID, n, n + x, 2 * n + x, n + x, null]);
    assert.deepEqual(choice.contents.eventIDs, [events[1].eventID]);
    const all = run(events, { packingAmount: 'total' });
    assert.deepEqual(tally(all), [n + x, 100 - n - x, false]);
    assert.equal(all.packingAmounts[0].loose, x);
    assert.deepEqual(tally(run(events, { packingAmount: 'extra' })), [2 * n + x, 100 - 2 * n - x, false]);
    assert.deepEqual(events, original);
  }
});

test('only the direct balance belongs to the pallet after its crate leaves', () => {
  const opts = { packingAmount: 'total' };
  assert.deepEqual(tally(run([...mixed(43), unpack(3.5, PALLET, K), ship()], opts)), [3, 97, false]);
  assert.deepEqual(tally(run([...mixed(43), unpack(3.5, K, q(12)), ship()], opts)), [31, 69, false]);
  assert.deepEqual(tally(run([...mixed(40), ship()], opts)), [40, 60, false]);
  assert.deepEqual(tally(run([...mixed(40), ship()], { packingAmount: 'extra' })), [80, 20, false]);
  assert.deepEqual(tally(run([...mixed(3), ship()])), [43, 57, false]);
  const conflict = run([...mixed(3), ship()], opts);
  assert.equal(conflict.packingAmounts[0].loose, null);
  assert.ok(conflict.alerts.some(x => x.reason === 'PACKING_AMOUNT_CONFLICT'));
  assert.equal(tally(conflict)[1], null);
  const gone = ev('ObjectEvent', 3.5, { action: 'DELETE', bizStep: 'destroying', epcList: [K], quantityList: [q(40)] });
  assert.deepEqual(tally(run([...mixed(43), gone, ship()], opts)), [3, 57, false]);
});

test('event scope and the process input convention are independent', () => {
  const items = [...mixed(43), ship()];
  const rules = { rules: [rule('total', items[2])] };
  assert.equal(run(items, { inputAmount: 'total' }).reviewRequired, true);
  const out = run(items, { packingRules: rules });
  assert.deepEqual(tally(out), [43, 57, false]);
  assert.equal(out.packingAmounts[0].revision, 'v2');
  assert.equal(out.packingAmounts[0].source, 'factory-a');
  assert.equal(run([...mixed(43), ship()], { packingRules: rules }).reviewRequired, true);
  const basis = statusBasis([doc(items)], { root: RAW, packingRules: rules });
  assert.deepEqual(basis.packingAmounts, out.packingAmounts);
  assert.equal(run(items, { packingRules: rules }, RAW, items[1].eventTime).packingAmounts, undefined);
  assert.equal(run(items, { packingRules: rules }, OTHER).packingAmounts, undefined);
  for (const packingRules of [null, {}, { rules: [] }, { rules: [...rules.rules, ...rules.rules] },
    { rules: [rule('average', items[2])] }, { rules: [{ ...rules.rules[0], other: true }] }]) {
    assert.throws(() => run(items, { packingRules }), /packingRules/);
  }
  assert.throws(() => run(items, { packingAmount: 'extra', packingRules: rules }), /packingRules/);
  assert.throws(() => run(items, { packingAmount: 'auto' }), /packingAmount/);
});

test('only live nested contents of this lot and unit contribute once', () => {
  const options = { packingAmount: 'total' };
  const inner = [make(100), pack(2, K, q(25)), pack(2, K2, q(15)), pack(2.5, DRUM, K, K2)];
  assert.deepEqual(tally(run([...inner, pack(3, PALLET, DRUM, q(43)), ship()], options)), [43, 57, false]);
  assert.equal(run([...inner, pack(3, PALLET, DRUM, K, q(43)), ship()], options).packingAmounts[0].inside, 40);
  for (const other of [q(40, OTHER), q(40, LOT, 'KGM')]) {
    const out = run([make(100), pack(2, K, other), pack(3, PALLET, K, q(43)), ship()], options);
    assert.equal(out.packingAmounts, undefined);
  }
  assert.equal(run([make(100), pack(2, K, q(40)), pack(2.5, PALLET, K), pack(3, PALLET, q(43)), ship()], options).packingAmounts, undefined);
  const missing = run([...mixed(43, null), ship()], options);
  assert.equal(missing.packingAmounts[0].inside, null);
  assert.equal(missing.reviewRequired, true);
  const ties = run([make(100), pack(2, K, q(40)), pack(2, PALLET, K, q(43)), ship()], options);
  assert.equal(ties.packingAmounts[0].reason, 'PACKING_AMOUNT_UNKNOWN');
  assert.equal(ties.reviewRequired, true);
  const decimals = run([make(1, LOT, 'KGM'), pack(2, K, q(0.2, LOT, 'KGM')),
    pack(3, PALLET, K, q(0.3, LOT, 'KGM')), ship()], options);
  assert.equal(decimals.packingAmounts[0].loose, 0.1);
  assert.deepEqual(tally(decimals), [0.3, 0.7, false]);
});

const reference = (id = 'one', type = 'po') => ({ bizTransactionList: [{ type, bizTransaction: 'https://example.org/order/' + id }] });
const receipt = (number, fields = reference(), hour = 5) => ({
  ...ev('ObjectEvent', hour, { action: 'OBSERVE', bizStep: 'receiving', quantityList: [q(number)], ...fields }, CUSTOMER),
});
const review = { packingAmount: 'total', handover: true };

test('a handover needs a shared transaction plus a later receiving-side count, by lot and unit', () => {
  const events = [...mixed(43), ship(4, reference())];
  const summary = rows => run(rows, review).handover.map(x => [x.sent.quantity, x.received.quantity, x.confirmed, x.unconfirmed, x.reason]);
  assert.deepEqual(summary(events), [[43, null, null, 43, 'NO_RECEIPT']]);
  assert.deepEqual(summary([...events, receipt(43)]), [[43, 43, 43, 0, null]]);
  assert.deepEqual(summary([...events, receipt(30)]), [[43, 30, 30, 13, 'PARTIAL_RECEIPT']]);
  assert.deepEqual(summary([...events, scan(5, 'receiving', [PALLET], reference())]), [[43, 43, null, 43, 'CONTENTS_INFERRED']]);
  assert.deepEqual(summary([...events, { ...receipt(43), bizStep: 'arriving' }]), [[43, 43, null, 43, 'ARRIVAL_ONLY']]);
  assert.equal(run([...events, receipt(43)], review).handover[0].sent.basis, 'packing');
  assert.equal(run([...events, receipt(43)], review).handover[0].received.basis, 'direct');
  for (const fields of [reference('another'), reference('one', 'desadv'), { quantityList: [q(43, LOT, 'KGM')], ...reference() }]) {
    const rows = summary([...events, receipt(43, fields)]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(x => x[2] === null));
  }
  assert.equal(summary([...events, receipt(44)])[0][2], null);
  assert.equal(summary([...events, receipt(43, reference(), 3.5)])[0][2], null);
  assert.equal(summary([...events, receipt(null)])[0][2], null);
  assert.equal(run([...events, receipt(83)], { handover: true }).handover[0].confirmed, null);
  assert.equal(run(events).handover, undefined);
  const input = [...events, receipt(43)];
  assert.deepEqual(statusBasis([doc(input)], { root: RAW, ...review }).handover, run(input, review).handover);
});

test('missing transaction and repeated receipts never imply a second delivery', () => {
  const bare = run([...mixed(43), ship(), receipt(43, {})], review);
  assert.ok(bare.handover.every(x => x.reason === 'NO_SINGLE_TRANSACTION' && x.confirmed === null));
  const records = [...mixed(43), ship(4, reference()), ...Array.from({ length: 7 }, (_, i) => receipt(43, reference(), 5 + i))];
  const out = run(records, review), [x] = out.handover;
  assert.equal(out.reviewRequired, true);
  assert.equal(x.reason, 'MULTIPLE_SCANS');
  assert.equal(x.received.quantity, null);
  assert.equal(x.confirmed, null);
  assert.deepEqual([x.received.scans.count, x.received.scans.shownCount, x.received.scans.omittedCount], [7, 5, 2]);
  assert.equal(run(records, { ...review, disclosure: true }).handover[0].received.scans.omittedCount, 0);
});

test('a measured skew is opt-in and changes only the sensitivity report, on either side of the departure', () => {
  for (const delta of [-1, 0, 1]) {
    const removed = unpack(4 + delta / 60, PALLET, K), sent = ship();
    const events = [...mixed(3), removed, sent], plain = run(events);
    assert.equal(plain.clockSensitivity, undefined);
    const result = run(events, { clockSkewMs: 60000 });
    const report = result.clockSensitivity;
    assert.equal(report.count, 1);
    assert.deepEqual(report.examples[0], {
      departure: sent.eventID, unpacking: removed.eventID, parentID: PALLET, epcClass: LOT, uom: null,
      gapMicroseconds: 60000000 * Math.abs(delta), departureFirst: 43, unpackingFirst: 3,
    });
    assert.ok(result.alerts.some(x => x.reason === 'UNPACKING_ORDER_CHANGES_QUANTITY'));
    assert.deepEqual(result.lots, plain.lots);
    if (delta) assert.equal(run(events, { clockSkewMs: 59999 }).clockSensitivity.count, 0);
    if (delta > 0) assert.equal(run(events, { clockSkewMs: 60000 }, RAW, sent.eventTime).clockSensitivity.count, 0);
    assert.deepEqual(statusBasis([doc(events)], { root: RAW, clockSkewMs: 60000 }).clockSensitivity, report);
  }
  const options = { clockSkewMs: 60000 };
  const start = [make(100), pack(2, K, q(40)), pack(3, PALLET, K)];
  const full = run([...start, unpack(3.99, PALLET, K), ship()], options);
  assert.equal(full.clockSensitivity.examples[0].unpackingFirst, 0);
  const partial = run([...start, unpack(4.01, K, q(11)), ship()], options);
  assert.equal(partial.clockSensitivity.examples[0].unpackingFirst, 29);
  const other = run([...start, pack(2, K2, q(30)), unpack(4.01, K2), ship()], options);
  assert.equal(other.clockSensitivity.count, 0);
  const empty = run([...start, unpack(3.99, PALLET, K), scan(4, 'shipping', [K, PALLET])], options);
  assert.equal(empty.clockSensitivity.count, 0);
  const voided = run([...start, ship(), unpack(4.01, PALLET, K), scan(5, 'void_shipping', [PALLET])], options);
  assert.equal(voided.clockSensitivity.count, 0);
  for (const clockSkewMs of [0, -1, 1.5, 86400001, '60000']) assert.throws(() => run(start, { clockSkewMs }), /clockSkewMs/);
});

test('offline CLI uses the same rules and exit codes for trace and statusBasis', t => {
  const basedir = mkdtempSync(path.join(tmpdir(), 'epcis-packing-'));
  t.after(() => rmSync(basedir, { recursive: true, force: true }));
  const file = path.join(basedir, 'events.json'), rules = path.join(basedir, 'rules.json');
  const events = [...mixed(43), ship(4, reference()), receipt(43)];
  writeFileSync(file, JSON.stringify(doc(events)));
  writeFileSync(rules, JSON.stringify({ rules: [rule('total', events[2])] }));
  const cli = (args, expected) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...args,
      '--file', file, '--root', RAW, '--fail-on-review'], { encoding: 'utf8' });
    assert.equal(r.status, expected, r.stderr);
    return JSON.parse(r.stdout);
  };
  for (const command of [['trace'], ['contracts', 'statusBasis']]) {
    assert.equal(cli(command, 2).packingAmounts[0].reason, 'LOT_MAY_BE_COUNTED_TWICE');
    const result = cli([...command, '--packing-rules', rules, '--handover', '--clock-skew-ms', '3000'], 0);
    assert.equal(result.handover[0].confirmed, 43);
    assert.equal(result.clockSensitivity.count, 0);
    assert.equal(result.packingAmounts[0].source, 'factory-a');
  }
  assert.deepEqual(tally(cli(['trace', '--packing-amount', 'total'], 0)), [43, 57, false]);
});

test('a document without type or a transaction record does not certify a movement', () => {
  const missing = { bizTransactionList: [{ bizTransaction: 'https://example.org/order/one' }] };
  const bare = run([...mixed(43), ship(4, missing), receipt(43, missing)], review);
  assert.ok(bare.handover.every(x => x.reason === 'NO_SINGLE_TRANSACTION' && x.confirmed === null));
  for (const change of [{ action: 'DELETE' }, { type: 'TransactionEvent', action: 'ADD' }]) {
    for (const direction of [3, 4]) {
      const rows = [...mixed(43), ship(4, reference()), receipt(43)];
      Object.assign(rows[direction], change);
      const out = run(rows, review);
      assert.equal(out.handover[0].reason, 'NOT_A_SCAN');
      assert.equal(out.handover[0].confirmed, null);
      assert.equal(out.reviewRequired, true);
    }
  }
});

test('moving a case past a refill or a second unpack is not a two-event comparison', () => {
  const tolerance = { clockSkewMs: 60000, packingAmount: 'total' };
  const t1 = 4 - 50 / 3600, t2 = 4 - 40 / 3600;
  for (const change of [unpack(t2, K, q(10)), pack(t2, K, q(10))]) {
    const out = run([...mixed(43), unpack(t1, PALLET, K), change, ship()], tolerance);
    assert.deepEqual(out.clockSensitivity.examples, []);
  }
  const open = run([...mixed(43), unpack(t1, PALLET, K), ship()], { clockSkewMs: 60000 });
  assert.equal(open.clockSensitivity.count, 0);
  assert.ok(open.reviewRequired);
});

test('keeping event count fixed cannot substitute for evidence of what the box held', () => {
  const events = [...mixed(43), ship(4, reference()), receipt(43)];
  const withProof = run(events, review);
  for (const gap of [events.filter((_, i) => i !== 1), events.map((e, i) => i === 1 ? { ...e, parentID: K2 } : e)]) {
    const out = run(gap, review);
    assert.equal(out.reviewRequired, true);
    assert.equal(out.packingAmounts[0].inside, null);
    assert.equal(out.handover[0].confirmed, null);
    assert.equal(out.handover[0].sent.scans.count, withProof.handover[0].sent.scans.count);
  }
  const other = run(events, { packingAmount: 'extra', handover: true });
  assert.deepEqual([withProof.handover[0].unconfirmed, other.handover[0].unconfirmed], [0, 40]);
});

test('two agreements in one trace apply only to their named IDs, never by sender or prefix', () => {
  const a = pack(3, PALLET, K, q(43)), b = pack(3, DRUM, K2, q(15));
  const items = [make(100), pack(2, K, q(40)), pack(2, K2, q(10)), a, b, scan(4, 'shipping', [PALLET, DRUM])];
  const agreements = { rules: [rule('total', a), rule('extra', b, 'v1')] };
  const out = run(items, { packingRules: agreements });
  assert.deepEqual(tally(out), [68, 32, false]);
  assert.deepEqual(out.packingAmounts.map(x => [x.revision, x.loose]), [['v2', 3], ['v1', 15]]);
  const missing = run(items, { packingRules: { rules: [rule('total', a)] } });
  assert.equal(missing.reviewRequired, true);
  assert.equal(missing.packingAmounts[1].amount, 'unknown');
  assert.equal(missing.packingAmounts[1].source, undefined);
});
