'use strict';

// One record can name a container and also the amount of the lot in it. That is
// one load, however it is written down: the crate, the amount, or both. Where the
// two amounts differ, the goods can have been in the crate or beside it, and then
// somebody has to be asked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const digit = text => text + (10 - [...text].reverse().reduce((sum, d, i) => sum + d * (i % 2 ? 1 : 3), 0) % 10) % 10;
const box = n => 'https://id.gs1.org/00/' + digit('0952123400000' + String(n).padStart(4, '0')), unit = n => 'https://id.gs1.org/01/09521234543220/21/U' + n;
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1', ITEM = 'https://id.gs1.org/01/09521234543213', LOT = ITEM + '/10/L1', OTHER = ITEM + '/10/L2';
const HOME = 'https://id.gs1.org/414/' + digit('952123400001'), CUSTOMER = 'https://id.gs1.org/414/' + digit('952999900001');
const [K, K2, PALLET, DRUM, CLOSED] = [1, 2, 3, 4, 9].map(box);

let count = 0;
const ev = (type, hour, more, place = HOME) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: new Date(Date.UTC(2026, 11, 1) + hour * 3600000).toISOString().replace('.000Z', 'Z'), eventTimeZoneOffset: '+00:00', readPoint: { id: place }, bizLocation: { id: place }, ...more });
const q = (quantity, epcClass = LOT, uom) => ({ epcClass, ...(quantity === null ? {} : { quantity }), ...(uom ? { uom } : {}) });
const list = (field, what) => { const [ids, amounts] = [what.filter(x => typeof x === 'string'), what.filter(x => typeof x !== 'string')]; return { ...(ids.length ? { [field + 'List']: ids } : {}), ...(amounts.length ? { [(field === 'epc' ? 'quantity' : field.replace(/EPC$/, 'Quantity')) + 'List']: amounts } : {}) }; };
const kids = what => { const [ids, amounts] = [what.filter(x => typeof x === 'string'), what.filter(x => typeof x !== 'string')]; return { ...(ids.length ? { childEPCs: ids } : {}), ...(amounts.length ? { childQuantityList: amounts } : {}) }; };
const make = (quantity, lot = LOT, uom) => ev('TransformationEvent', 1, { bizStep: 'commissioning', inputQuantityList: [q(5, RAW, 'KGM')], outputQuantityList: [q(quantity, lot, uom)] });
const pack = (hour, parentID, ...what) => ev('AggregationEvent', hour, { action: 'ADD', bizStep: 'packing', parentID, ...kids(what) });
const process = (hour, what, out = [unit(hour)], more = {}) => ev('TransformationEvent', hour, { bizStep: 'assembling', ...list('inputEPC', what), ...list('outputEPC', out), ...more });
const use = (hour, ...what) => process(hour, what);
const scan = (hour, bizStep, ...what) => ev('ObjectEvent', hour, { action: 'OBSERVE', bizStep, ...list('epc', what) });
const ship = (hour, ...what) => scan(hour, 'shipping', ...what);

function run(events, root = RAW) {
  const out = trace(history([{ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2027-02-01T00:00:00Z', epcisBody: { eventList: events } }]), root);
  const total = rows => (rows === null || rows === undefined ? null : Number(rows.reduce((sum, x) => sum + x.quantity, 0).toFixed(6)));
  const lot = id => out.lots.find(x => x.id === id);
  return { out, left: total(lot(LOT)?.notLeft), other: total(lot(OTHER)?.notLeft), shipped: total(lot(LOT)?.shipped), asks: out.alerts.map(x => x.reason), notes: out.notices.map(x => x.reason) };
}
const table = rows => { for (const [name, left, events, asks = []] of rows) { const got = run(events); assert.deepEqual([got.left, got.asks], [left, asks], name); } };
const start = [make(100), pack(2, K, q(40))], UNSURE = ['LOT_AMOUNT_UNCERTAIN'], TWICE = ['LOT_MAY_BE_COUNTED_TWICE'];

test('a process that names a crate and what was in it used that once', () => {
  const two = [make(100), pack(2, K, q(25)), pack(2.1, K2, q(15))], kg = n => q(n, LOT, 'KGM');
  table([
    ['the crate', 60, [...start, use(3, K)]],
    ['the amount', 60, [...start, use(3, q(40))]],
    ['both', 60, [...start, use(3, K, q(40))]],
    ['both, and nothing else was made', 0, [make(40), pack(2, K, q(40)), use(3, K, q(40))]],
    ['two crates and their sum', 60, [...two, use(3, K, K2, q(40))]],
    ['two crates and a line for each', 60, [...two, use(3, K, K2, q(25), q(15))]],
    ['a pallet with two crates and the sum', 60, [...two, pack(2.2, PALLET, K, K2), use(3, PALLET, q(40))]],
    ['the pallet, its crates and the sum', 60, [...two, pack(2.2, PALLET, K, K2), use(3, PALLET, K, K2, q(40))]],
    ['amounts that add up only as decimals', 9.7, [make(10, LOT, 'KGM'), pack(2, K, kg(0.1)), pack(2.1, K2, kg(0.2)), use(3, K, K2, kg(0.3))]],
    ['the crate comes out of the process', 60, [...start, process(3, [K, q(40)], [unit(3), K])]],
    ['the rest leaves', 0, [...start, use(3, K, q(40)), ship(4, q(60))]],
    ['the crate is filled again and leaves', 10, [...start, use(3, K, q(40)), pack(4, K, q(50)), ship(5, K)]],
    ['another crate of the lot leaves', 20, [...start, pack(2.1, K2, q(40)), use(3, K, q(40)), ship(4, K2)]],
    ['loose goods first, and the crate later', 20, [...start, use(3, q(40)), use(4, K)]],
    ['at the customer that it was sent to', 60, [...start, ship(3, K), ev('TransformationEvent', 4, { bizStep: 'assembling', inputEPCList: [K], inputQuantityList: [q(40)], outputEPCList: [unit(4)] }, CUSTOMER)]],
  ]);
  const both = run([...start, use(3, K, q(40))]);
  assert.deepEqual([both.notes.includes('LOT_NAMED_WITH_ITS_CONTAINER'), both.out.reviewRequired, both.out.notLeft.lots], [true, false, 1]);
  const mixed = [make(100), make(50, OTHER), pack(2, K, q(40), q(10, OTHER))];
  for (const what of [[K], [K, q(40)], [K, q(40), q(10, OTHER)]]) { const got = run([...mixed, use(3, ...what)]); assert.deepEqual([got.left, got.other, got.asks], [60, 40, []]); }
});

test('what several processes took from one drum is what they state', () => {
  const drum = [make(100), pack(2, DRUM, q(40))], out = n => [unit(n), DRUM];
  table([
    ['none states an amount', 60, [...drum, use(3, DRUM), use(4, DRUM), use(5, DRUM)]],
    ['each states its part', 60, [...drum, use(3, DRUM, q(10)), use(4, DRUM, q(10)), use(5, DRUM, q(20))]],
    ['the drum is half empty', 80, [...drum, use(3, DRUM, q(10)), use(4, DRUM, q(10))]],
    ['the last one takes the rest', 60, [...drum, use(3, DRUM, q(10)), use(4, DRUM)]],
    ['only the second one states its part', 60, [...drum, use(3, DRUM), use(4, DRUM, q(10)), use(5, DRUM)]],
    ['a crate is used up with a part of the drum', 40, [...drum, pack(2.1, K, q(40)), use(3, K, DRUM, q(50)), use(4, DRUM, q(10))]],
    ['less than was in that crate', null, [...drum, pack(2.1, K, q(40)), use(3, K, DRUM, q(30)), use(4, DRUM, q(10))], UNSURE],
    ['more than was in the drum', null, [...drum, use(3, DRUM), use(4, DRUM, q(50))], UNSURE],
    ['it comes out each time, all is stated', 60, [...drum, process(3, [DRUM, q(10)], out(3)), process(4, [DRUM, q(10)], out(4)), process(5, [DRUM, q(20)], out(5))]],
    ['it comes out each time, nothing is stated', 60, [...drum, process(3, [DRUM], out(3)), process(4, [DRUM], out(4))]],
    ['used up, filled again and used up', 30, [...drum, use(3, DRUM, q(40)), pack(4, DRUM, q(30)), use(5, DRUM, q(30))]],
  ]);
});

test('another amount than the one in the crate can be in it or beside it', () => {
  table([
    ['less', null, [...start, use(3, K, q(30))], UNSURE],
    ['more', null, [...start, use(3, K, q(60))], UNSURE],
    ['two crates and the amount of one', null, [...start, pack(2.1, K2, q(15)), use(3, K, K2, q(40))], UNSURE],
    // There was not enough for both, so the amount tells what was used.
    ['less, and no more was made', 10, [make(40), pack(2, K, q(40)), use(3, K, q(30))]],
    ['more, and no more was made', 10, [make(70), pack(2, K, q(40)), use(3, K, q(60))]],
    ['one crate and its amount in two records of one process', null, [...start, process(3, [K, q(40)], [unit(3)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa' }), process(4, [K, q(40)], [unit(4)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa' })], UNSURE],
    ['the crate in one record of a process, its amount in the next', null, [...start, process(3, [K], [unit(3)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ab' }), process(4, [q(40)], [unit(4)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ab' })], UNSURE],
    ['shipped with less', null, [...start, ship(3, K, q(30))], UNSURE],
    ['sold with less', null, [...start, scan(3, 'retail_selling', K, q(30))], UNSURE],
    ['sold with what is in it', 60, [...start, scan(3, 'retail_selling', K, q(40))]],
  ]);
  // It is not known how much is left, but some of it is.
  for (const events of [[use(3, K, q(30)), ship(4, q(10))], [ship(3, K, q(30))]]) assert.equal(run([...start, ...events]).out.notLeft.lots, 1);
  // An amount that nobody knows stays unknown.
  for (const events of [[make(100), pack(2, K, q(null)), use(3, K, q(40))], [...start, use(3, K, q(null))]]) assert.equal(run(events).left, null);
});

test('a box only holds goods, and a product can have as many parts in it as were used beside them', () => {
  const crate = 'https://id.gs1.org/8003/0' + digit('952123440001') + 'C1', closedCase = 'https://id.gs1.org/01/' + digit('1952123454322') + '/21/C1', pump = 'https://id.gs1.org/01/' + digit('0952123454333') + '/21/P1';
  const own = 'https://erp.example.com/things/17', machine = 'https://id.gs1.org/8004/9521234M1', both = id => [make(100), pack(2, id, q(40)), use(3, id, q(40))];
  const fit = (hour, parentID, ...what) => ev('AssociationEvent', hour, { action: 'ADD', bizStep: 'assembling', parentID, ...kids(what) }), born = id => ev('TransformationEvent', 1.5, { bizStep: 'commissioning', inputQuantityList: [q(1, OTHER)], ...list('outputEPC', [id]) });
  table([
    ['a crate with a number of its own', 60, both(crate)],
    ['a case of a trade item', 60, both(closedCase)],
    ['a case that a process made', 60, [born(closedCase), ...both(closedCase)]],
    ['a name of the company', 60, both(own)],
    ['a load that was attached to a crate', 60, [make(100), fit(2, crate, q(40)), use(3, crate, q(40))]],
    ['a pallet with a case in it', 60, [make(100), pack(2, closedCase, q(40)), pack(2.1, PALLET, closedCase), use(3, PALLET, q(40))]],
    // These can have parts of the lot in them.
    ['a trade item', null, both(pump), UNSURE],
    ['a trade item on a pallet', null, [make(100), pack(2, pump, q(40)), pack(2.1, PALLET, pump), use(3, PALLET, q(40))], UNSURE],
    ['a name of the company that a process made', null, [born(own), ...both(own)], UNSURE],
    ['a machine with the parts attached to it', null, [make(100), fit(2, machine, q(40)), use(3, machine, q(40))], UNSURE],
    ['a trade item and more parts than are in it', 88, [make(100), fit(2, pump, q(4)), use(3, pump, q(8))]],
    ['a crate and a trade item with parts', 56, [make(100), fit(2, pump, q(4)), pack(2.1, K, q(40)), use(3, K, pump, q(40))]],
  ]);
});

test('goods that are still here are not hidden by a use that was counted twice', () => {
  // 40 are left. A crate of which nobody recorded the contents can hold some of them.
  for (const what of [[K], [q(40)], [K, q(40)]]) {
    const events = [...start, use(3, ...what), ship(4, q(20))];
    assert.deepEqual([run([...events, ship(5, CLOSED)]).asks, run([...events, ship(5, q(30, ITEM))]).asks], [['NO_KNOWN_CONTENTS'], ['CLASS_SHIPMENT_WITHOUT_LOT']]);
  }
  // Half of the material was used, and something with a name that nobody can read left.
  const got = ev('ObjectEvent', 1, { action: 'OBSERVE', bizStep: 'receiving', quantityList: [q(100, RAW, 'KGM')] }), kg = q(50, RAW, 'KGM'), broken = 'urn:epc:id:sscc:9521234.bad';
  for (const what of [[K], [kg], [K, kg]]) {
    const asks = run([got, pack(2, K, kg), use(3, ...what), ship(4, broken)]).asks;
    assert.ok(asks.includes('UNRESOLVED_EPC_SCHEME'), JSON.stringify(asks));
  }
});

test('rework of what is in a crate changes the amount only by what was lost', () => {
  const repair = (what, back) => process(3, what, [q(back)], { bizStep: 'repairing' });
  table([
    ['the crate, 5 lost', 95, [...start, repair([K], 35)]],
    ['both, 5 lost', 95, [...start, repair([K, q(40)], 35)]],
    ['both, nothing lost', 100, [...start, repair([K, q(40)], 40)]],
    ['all there is, and it leaves', 0, [make(40), pack(2, K, q(40)), repair([K, q(40)], 40), ship(4, q(40))]],
    ['with another amount', null, [...start, repair([K, q(30)], 30)], UNSURE],
  ]);
});

test('a pallet with a crate and just as much of the lot can hold it once or twice', () => {
  table([
    ['it leaves', null, [...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET)], TWICE],
    ['two crates and their sum', null, [make(100), pack(2, K, q(25)), pack(2.1, K2, q(15)), pack(2.5, PALLET, K, K2, q(40)), ship(3, PALLET)], TWICE],
    ['a process uses it', null, [...start, pack(2.5, PALLET, K, q(40)), use(3, PALLET)], TWICE],
    ['more of the lot joins what was there', null, [...start, pack(2.4, PALLET, q(5)), pack(2.5, PALLET, K, q(40)), ship(3, PALLET)], TWICE],
    ['another amount lies beside the crate', 30, [...start, pack(2.5, PALLET, K, q(30)), ship(3, PALLET)]],
    ['only the crate', 60, [...start, pack(2.5, PALLET, K), ship(3, PALLET)]],
    ['it is still here', 100, [...start, pack(2.5, PALLET, K, q(40))]],
  ]);
  assert.equal(run([...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET)]).out.notLeft.lots, 1);
});

test('three ways to write down one history give one answer', () => {
  let seed = 7;
  const random = n => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let round = 0; round < 250; round++) {
    // Crates are filled, put on pallets and used; now and then an empty one is filled again.
    const steps = [], size = new Map();
    let hour = 2, left = 500;
    for (let i = 0; i < 12; i++) {
      const id = box(1 + random(5)), full = [...size.keys()];
      hour += 0.1;
      const at = hour;
      if (!size.has(id) && left > 0) {
        const n = Math.min(left, 1 + random(40));
        left -= n;
        size.set(id, n);
        steps.push(() => pack(at, id, q(n)));
        continue;
      }
      if (!full.length) continue;
      const some = full.filter(() => random(2)), taken = some.length ? some : [full[0]], sum = taken.reduce((n, x) => n + size.get(x), 0);
      for (const x of taken) size.delete(x);
      steps.push(way => use(at, ...(way === 'amount' ? [] : taken), ...(way === 'crate' ? [] : [q(sum)])));
    }
    const answers = ['crate', 'amount', 'both'].map(way => { const got = run([make(500), ...steps.map(f => f(way))]); return [got.left, got.asks]; });
    assert.deepEqual([answers[1], answers[2]], [answers[0], answers[0]], 'round ' + round);
    assert.notEqual(answers[0][0], null);
  }
});
