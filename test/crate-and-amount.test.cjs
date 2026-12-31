'use strict';

// One record can name a container and also the amount of the lot in it. That is
// one load, however it is written down: the crate, the amount, or both. Where the
// two amounts differ, the goods can have been in the crate or beside it, and then
// somebody has to be asked.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { addUp } = require('../kits/full/epcis/joins.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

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
const unpack = (hour, parentID, ...what) => ev('AggregationEvent', hour, { action: 'DELETE', bizStep: 'unpacking', parentID, ...kids(what) });
const pack = (hour, parentID, ...what) => ev('AggregationEvent', hour, { action: 'ADD', bizStep: 'packing', parentID, ...kids(what) });
const process = (hour, what, out = [unit(hour)], more = {}) => ev('TransformationEvent', hour, { bizStep: 'assembling', ...list('inputEPC', what), ...list('outputEPC', out), ...more });
const use = (hour, ...what) => process(hour, what);
const scan = (hour, bizStep, ...what) => ev('ObjectEvent', hour, { action: 'OBSERVE', bizStep, ...list('epc', what) });
const ship = (hour, ...what) => scan(hour, 'shipping', ...what), at = id => ({ readPoint: { id }, bizLocation: { id } });

function run(events, root = RAW, options = {}) {
  const out = trace(history([{ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2027-02-01T00:00:00Z', epcisBody: { eventList: events } }]), root, undefined, options);
  const total = rows => (rows === null || rows === undefined ? null : Number(rows.reduce((sum, x) => sum + x.quantity, 0).toFixed(6)));
  const lot = id => out.lots.find(x => x.id === id);
  return { out, left: total(lot(LOT)?.notLeft), other: total(lot(OTHER)?.notLeft), shipped: total(lot(LOT)?.shipped), asks: out.alerts.map(x => x.reason), notes: out.notices.map(x => x.reason) };
}
const table = (rows, options) => { for (const [name, left, events, asks = [], other] of rows) { const got = run(events, RAW, options); assert.deepEqual([got.left, got.asks, other === undefined ? undefined : got.other], [left, asks, other], name); } };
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
});

test('a record that states one of the lots in a crate can mean that it left the other one in there', () => {
  const made = [make(100), make(50, OTHER)], mixed = [...made, pack(2, K, q(40), q(10, OTHER))], two = [...made, pack(2, K, q(40)), pack(2.1, K2, q(10, OTHER))], pallet = [...two, pack(2.2, PALLET, K, K2)];
  for (const [name, left, other, events, asks = []] of [
    ['the crate', 60, 40, [...mixed, use(3, K)]],
    ['both lots', 60, 40, [...mixed, use(3, K, q(40), q(10, OTHER))]],
    ['one of them', 60, null, [...mixed, use(3, K, q(40))], UNSURE],
    ['a part of one of them', null, null, [...mixed, use(3, K, q(15))], UNSURE],
    ['more of one than was in there, so there were others beside the crate', null, 40, [...mixed, use(3, K, q(90))], UNSURE],
    ['the crate again, now without an amount', 60, 40, [...mixed, use(3, K, q(40)), use(4, K)]],
    ['the crate first without an amount, and it comes out', null, 40, [...mixed, process(3, [K], [unit(3), K]), use(4, K, q(40))], UNSURE],
    ['the crate again, and the other lot', 60, null, [...mixed, process(3, [K, q(40)], [unit(3), K]), use(4, K, q(10, OTHER))], UNSURE],
    ['two crates with one lot each', 60, 40, [...two, use(3, K, K2, q(40))]],
    ['a pallet with these crates', 60, null, [...pallet, use(3, PALLET, q(40))], UNSURE],
    ['the pallet and its crates', 60, 40, [...pallet, use(3, PALLET, K, K2, q(40))]],
    ['a crate with one lot, and another lot that is not in it', 60, 45, [...made, pack(2, K, q(40)), use(3, K, q(5, OTHER))]],
  ]) { const got = run(events); assert.deepEqual([got.left, got.other, got.asks], [left, other, asks], name); }
});

test('a drum that feeds several processes is counted once, and its parts are asked about', () => {
  const drum = [make(100), pack(2, DRUM, q(40))], out = n => [unit(n), DRUM];
  table([
    ['none states an amount', 60, [...drum, use(3, DRUM), use(4, DRUM), use(5, DRUM)]],
    ['it comes out each time, nothing is stated', 60, [...drum, process(3, [DRUM], out(3)), process(4, [DRUM], out(4))]],
    // The rest that a process says nothing about can still be in there, or it was used too.
    ['each states its part', null, [...drum, use(3, DRUM, q(10)), use(4, DRUM, q(10)), use(5, DRUM, q(20))], UNSURE],
    ['it comes out each time, all is stated', null, [...drum, process(3, [DRUM, q(10)], out(3)), process(4, [DRUM, q(10)], out(4)), process(5, [DRUM, q(20)], out(5))], UNSURE],
    ['the last one takes the rest', null, [...drum, use(3, DRUM, q(10)), use(4, DRUM)], UNSURE],
    ['only the second one states its part', null, [...drum, use(3, DRUM), use(4, DRUM, q(10)), use(5, DRUM)], UNSURE],
    ['together with a crate', null, [...drum, pack(2.1, K, q(40)), use(3, K, DRUM, q(50))], UNSURE],
    // These say it: the part is taken out first, or only the amount is named.
    ['each part is taken out first', 70, [...drum, unpack(3, DRUM, q(10)), use(3.1, q(10)), unpack(4, DRUM, q(20)), use(4.1, q(20))]],
    ['and the last one empties the drum', 60, [...drum, unpack(3, DRUM, q(10)), use(3.1, q(10)), use(4, DRUM)]],
    ['only amounts', 80, [...drum, use(3, q(10)), use(4, q(10))]],
    // What counts is how much was in it when it was used last.
    ['used up, filled again and used up', 30, [...drum, use(3, DRUM, q(40)), pack(4, DRUM, q(30)), use(5, DRUM, q(30))]],
    ['it comes out, and some is taken out on record', 70, [...drum, process(3, [DRUM], out(3)), unpack(4, DRUM, q(10)), use(5, DRUM)]],
    ['it comes out, and more is put in', 40, [...drum, process(3, [DRUM], out(3)), pack(4, DRUM, q(20)), use(5, DRUM)]],
    ['it comes out, and nobody knows how much was taken out', null, [...drum, process(3, [DRUM], out(3)), unpack(4, DRUM, q(null)), use(5, DRUM)]],
    ['some was taken out on record, and the amount is the old one', null, [...drum, process(3, [DRUM], out(3)), unpack(4, DRUM, q(10)), use(5, DRUM, q(40))], UNSURE],
  ]);
});

test('another amount than the one in the crate can be in it or beside it', () => {
  table([
    ['less', null, [...start, use(3, K, q(30))], UNSURE],
    ['more', null, [...start, use(3, K, q(60))], UNSURE],
    ['two crates and the amount of one', null, [...start, pack(2.1, K2, q(15)), use(3, K, K2, q(40))], UNSURE],
    // Also when there was not enough for both: then something else can be missing in the records.
    ['less, and no more was made', null, [make(40), pack(2, K, q(40)), use(3, K, q(30))], UNSURE],
    ['more, and no more was made', null, [make(70), pack(2, K, q(40)), use(3, K, q(60))], UNSURE],
    ['the crate and its amount, and in the next record of the process some more', 45, [...start, ...[[K, q(40)], [q(15)]].map((what, i) => process(3 + i, what, [unit(3 + i)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ac' }))]],
    ['two crates in two records of one process, and the last one has the sum', 45, [...start, pack(2.1, K2, q(15)), ...[[K], [K2, q(55)]].map((what, i) => process(3 + i, what, [unit(3 + i)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ad' }))]],
    ['one crate and its amount in two records of one process', null, [...start, process(3, [K, q(40)], [unit(3)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa' }), process(4, [K, q(40)], [unit(4)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa' })], UNSURE],
    ['the crate in one record of a process, its amount in the next', null, [...start, process(3, [K], [unit(3)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ab' }), process(4, [q(40)], [unit(4)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ab' })], UNSURE],
    // What leaves is added up, as before, and somebody is asked.
    ['shipped with less', 30, [...start, ship(3, K, q(30))], UNSURE],
    ['sold with less', 30, [...start, scan(3, 'retail_selling', K, q(30))], UNSURE],
    ['sold with what is in it', 60, [...start, scan(3, 'retail_selling', K, q(40))]],
    ['sold by the customer that it was sent to', 60, [...start, ship(3, K), ev('ObjectEvent', 4, { action: 'OBSERVE', bizStep: 'retail_selling', epcList: [K], quantityList: [q(30)] }, CUSTOMER)]],
  ]);
  // It is not known how much is left, but some of it is.
  for (const events of [[use(3, K, q(30)), ship(4, q(10))], [ship(3, K, q(30))]]) assert.equal(run([...start, ...events]).out.notLeft.lots, 1);
  // Two units of one lot are two amounts.
  const both = [ev('TransformationEvent', 1, { bizStep: 'commissioning', inputQuantityList: [q(5, RAW, 'KGM')], outputQuantityList: [q(100), q(20, LOT, 'KGM')] }), pack(2, K, q(40))];
  for (const [what, rest] of [[[K, q(40)], '100 '], [[K, q(5, LOT, 'KGM')], ''], [[K, q(40), q(5, LOT, 'KGM')], '']]) {
    const got = run([...both, use(3, ...what)]), left = got.out.lots.find(x => x.id === LOT).notLeft;
    assert.deepEqual([left.map(x => x.quantity + (x.uom ?? '')).sort(), got.asks], [rest ? ['20KGM', '60'] : ['15KGM', '60'], []], JSON.stringify(what));
  }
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
    // A record that says how much was on the pallet settles it, for the other records as well.
    ['it leaves with 80', 20, [...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET, q(80))]],
    ['a process uses 80 from it', 20, [...start, pack(2.5, PALLET, K, q(40)), use(3, PALLET, q(80))]],
    ['it leaves, and 80 arrive', 20, [...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET), ev('ObjectEvent', 4, { action: 'OBSERVE', bizStep: 'receiving', epcList: [PALLET], quantityList: [q(80)] }, CUSTOMER)]],
    ['it leaves with 40', null, [...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET, q(40))], [...UNSURE, ...TWICE]],
    ['a process uses 40 from it', null, [...start, pack(2.5, PALLET, K, q(40)), use(3, PALLET, q(40))], [...TWICE, ...UNSURE]],
    ['another amount lies beside the crate', 30, [...start, pack(2.5, PALLET, K, q(30)), ship(3, PALLET)]],
    ['only the crate', 60, [...start, pack(2.5, PALLET, K), ship(3, PALLET)]],
    ['it is still here', 100, [...start, pack(2.5, PALLET, K, q(40))]],
  ]);
  assert.equal(run([...start, pack(2.5, PALLET, K, q(40)), ship(3, PALLET)]).out.notLeft.lots, 1);
});

// The crate comes out of the process again, and a repair gives its goods back.
const back = (hour, ...what) => process(hour, what, [unit(hour), what[0]]);
const repair = (hour, what, out) => process(hour, what, out, { bizStep: 'repairing' });
const sell = (hour, ...what) => scan(hour, 'retail_selling', ...what);

test('a crate that was used counts with what came into it after that', () => {
  table([
    ['filled again and used', 30, [...start, back(3, K), pack(4, K, q(30)), use(5, K)]],
    ['with the amounts', 30, [...start, back(3, K, q(40)), pack(4, K, q(30)), use(5, K, q(30))]],
    ['used again and nothing filled in', 60, [...start, back(3, K), use(5, K)]],
    ['some of the new goods come out', 40, [...start, back(3, K), pack(4, K, q(30)), unpack(4.5, K, q(10)), use(5, K)]],
    ['a drum of which 10 come out between two uses', 70, [...start, back(3, K), unpack(4, K, q(10)), use(5, K)]],
    ['the same after it had been filled again', 40, [...start, back(3, K), pack(4, K, q(30)), back(5, K), unpack(5.5, K, q(10)), use(6, K)]],
    // More comes out than went in: it had not been empty, or the record takes the used ones off the books.
    ['30 in and 40 out', null, [...start, back(3, K), pack(4, K, q(30)), unpack(4.5, K, q(40)), use(5, K)], UNSURE],
    ['30 in and 40 out, in the middle of three uses', null, [make(200), pack(2, K, q(40)), back(3, K), pack(4, K, q(30)), unpack(4.5, K, q(40)), back(5, K), use(6, K)], UNSURE],
    ['10 out of a crate of which all was stated', null, [...start, back(3, K, q(40)), unpack(4, K, q(10)), use(5, K)], UNSURE],
    // Sold after a use, when nobody can say whether it was full.
    ['filled again and sold', null, [...start, back(3, K, q(40)), pack(4, K, q(30)), sell(5, K)], UNSURE],
    ['sold and never used', 60, [...start, sell(5, K)]],
  ]);
  const lots = [make(100), make(50, OTHER), pack(2, K, q(40), q(10, OTHER))], both = events => { const got = run(events); return [got.left, got.other, got.asks]; };
  assert.deepEqual(both([...lots, back(3, K), pack(4, K, q(30), q(5, OTHER)), back(5, K, q(30))]), [30, null, UNSURE], 'the 5 of the other lot can be in there still');
  assert.deepEqual(both([...lots, back(3, K), pack(4, K, q(30)), back(5, K, q(30))]), [30, 40, []], 'nothing of the other lot came in');
  assert.deepEqual(both([...lots, back(3, K), pack(4, K, q(30), q(5, OTHER)), back(5, K, q(30)), use(6, K)]), [30, 35, []], 'a later process uses the rest');
});

test('a repair or an inspection takes nothing of what it gives back', () => {
  const made = make(200), full = pack(2, K, q(40)), checked = repair(3, [K, q(40)], [K, q(40)]), one = { bizStep: 'repairing', transformationID: 'urn:uuid:00000000-0000-4000-9000-000000000001' };
  table([
    ['inspected', 100, [...start, checked]],
    ['inspected, then used', 60, [...start, checked, use(4, K)]],
    ['inspected, then used with the amount', 60, [...start, checked, use(4, K, q(40))]],
    ['inspected twice, with 30 more in between', 100, [...start, checked, pack(4, K, q(30)), repair(5, [K], [K, q(70)])]],
    ['inspected, 30 more, all used', 30, [...start, checked, pack(4, K, q(30)), use(5, K, q(70))]],
    ['used, filled again, 2 lost in a repair', 58, [...start, back(3, K, q(40)), pack(4, K, q(30)), repair(5, [K, q(30)], [K, q(28)])]],
    ['used, filled again, repaired out of the crate', 60, [...start, back(3, K, q(40)), pack(4, K, q(30)), repair(5, [K, q(30)], [q(30)])]],
    // The 40 that were used before are taken off once, however many repairs follow.
    ...[[], [q(30)]].flatMap(said => [
      ['used, filled again, repaired twice', 60, [...start, back(3, K, ...said.map(() => q(40))), pack(4, K, q(30)), repair(5, [K, ...said], [K, q(30)]), repair(6, [K, ...said], [K, q(30)])]],
      ['the same, and then used', 30, [...start, back(3, K, ...said.map(() => q(40))), pack(4, K, q(30)), repair(5, [K, ...said], [K, q(30)]), repair(6, [K, ...said], [K, q(30)]), use(7, K, ...said)]],
      ['repaired between two uses', 30, [...start, back(3, K, ...said.map(() => q(40))), pack(4, K, q(30)), repair(5, [K, ...said], [K, q(30)]), use(6, K, ...said)]],
      ['2 lost in the second repair', 58, [...start, back(3, K, ...said.map(() => q(40))), pack(4, K, q(30)), repair(5, [K, ...said], [K, q(30)]), repair(6, [K, ...said], [q(28)])]],
    ]),
    // More than can have been in there after the use.
    ['used, and then all 40 inspected in it', null, [...start, back(3, K), repair(4, [K], [K, q(40)])], UNSURE],
    ['used, 30 filled in, 70 come back', null, [...start, back(3, K), pack(4, K, q(30)), repair(5, [K], [K, q(70)])], UNSURE],
    // Just as much is packed in the same crate: the same pieces, or more of them.
    ['packed again on record, then used', null, [made, full, checked, pack(4, K, q(40)), use(5, K)], UNSURE],
    ['packed again in two steps', null, [made, full, checked, pack(4, K, q(25)), pack(4.5, K, q(15)), use(5, K)], UNSURE],
    ['packed again, and it stays', 200, [made, full, checked, pack(4, K, q(40))]],
    ['used in between', 120, [made, full, checked, back(4, K), pack(4.5, K, q(40)), use(5, K)]],
    // So does any other amount: the 40 can have come out in the crate or beside it.
    ['inspected, 30 more, the crate is used', null, [...start, checked, pack(4, K, q(30)), use(5, K)], UNSURE],
    ['inspected, 30 more, the crate is sold', null, [...start, checked, pack(4, K, q(30)), sell(5, K)], UNSURE],
    ['inspected, 30 more, and it stays', 100, [...start, checked, pack(4, K, q(30))]],
    ['inspected, the other lot filled in', null, [...start, make(50, OTHER), checked, pack(4, K, q(10, OTHER)), use(5, K)], UNSURE],
    ['inspected, 10 out, so they are in there', 40, [...start, checked, unpack(3.5, K, q(10)), pack(4, K, q(30)), use(5, K)]],
    ['inspected, 30 more, all 70 inspected', 30, [...start, checked, pack(4, K, q(30)), repair(5, [K], [K, q(70)]), use(6, K)]],
    ['the same, and 50 had gone in beside the crate', null, [made, full, checked, pack(4, K, q(30)), process(5, [K], [K], one), process(5.5, [q(50)], [q(70)], one), use(6, K)], UNSURE],
    // Less came back than the crate holds on paper.
    ['5 lost, and the crate is sold', null, [...start, repair(3, [K], [K, q(35)]), sell(4, K)], UNSURE],
    ['5 lost, and it stays', 95, [...start, repair(3, [K], [K, q(35)])]],
    ['5 lost, and the next use states what was filled in later', null, [...start, repair(3, [K, q(40)], [K, q(35)]), back(4, K), pack(5, K, q(8)), use(6, K, q(8))], UNSURE],
    ['filled again after a repair, used, and only then stated', null, [...start, checked, pack(4, K, q(30)), back(5, K), pack(6, K, q(8)), use(7, K, q(8))], UNSURE],
    // The goods come out beside another crate, and no record packs them in it.
    ['another crate is used', null, [...start, repair(3, [K, q(40)], [K2, q(40)]), use(4, K2)], UNSURE],
    ['another crate leaves', null, [...start, repair(3, [K, q(40)], [K2, q(40)]), ship(4, K2)], UNSURE],
    ['another crate is used with its amount', 60, [...start, repair(3, [K, q(40)], [K2, q(40)]), use(4, K2, q(40))]],
    ['another crate leaves with its amount', 60, [...start, repair(3, [K, q(40)], [K2, q(40)]), ship(4, K2, q(40))]],
    ['another crate, packed on record', 60, [...start, repair(3, [K, q(40)], [K2, q(40)]), pack(3.5, K2, q(40)), use(4, K2)]],
  ]);
});

// What a company means by an amount beside a container is not in its records. It can say so.
const two = [make(100), pack(2, K, q(25)), pack(2.1, K2, q(15))], stacked = [...two, pack(2.2, PALLET, K, K2)], drum = [make(100), pack(2, DRUM, q(40))];
const mixed = [make(100), make(50, OTHER), pack(2, K, q(40), q(10, OTHER))], pump = 'https://id.gs1.org/01/' + digit('0952123454333') + '/21/P1', fitted = [make(100), pack(2, pump, q(40))];
const halves = (first, second) => [first, second].map((what, i) => process(3 + i, what, [unit(3 + i)], { transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000ae' }));

// Made in a container, or beside it: the record names both and says no more.
const bornIn = (quantity, id, hour = 1) => ev('TransformationEvent', hour, { bizStep: 'commissioning', inputQuantityList: [q(5, RAW, 'KGM')], outputEPCList: [id].flat(), outputQuantityList: [q(quantity)] });

test('with --input-amount extra an amount beside a container was used beside what is in it', () => {
  table([
    ['less than is in there', 45, [...start, use(3, K, q(15))]],
    ['as much', 20, [...start, use(3, K, q(40))]],
    ['more', 0, [...start, use(3, K, q(60))]],
    ['only the crate', 60, [...start, use(3, K)]],
    ['only the amount', 60, [...start, use(3, q(40))]],
    ['two crates', 20, [...two, use(3, K, K2, q(40))]],
    ['a pallet', 50, [...stacked, use(3, PALLET, q(10))]],
    ['a pallet and its crates', 50, [...stacked, use(3, PALLET, K, K2, q(10))]],
    ['a crate with another lot in it too', 20, [...mixed, use(3, K, q(40))], [], 40],
    ['two records of one process', 20, [...start, ...halves([K], [q(40)])]],
    ['a drum that is used twice', 50, [...drum, use(3, DRUM), use(4, DRUM, q(10))]],
    ['a drum, and loose ones each time', 45, [...drum, back(3, DRUM, q(5)), back(4, DRUM, q(10))]],
    ['a product with parts of the lot in it', 20, [...fitted, use(3, pump, q(40))]],
    ['a repair that loses 5', 95, [...start, repair(3, [K, q(15)], [q(50)])]],
    ['a repair out of which all come back', 100, [...start, repair(3, [K, q(15)], [K, q(55)])]],
    ['a repair, and then nobody knows whether the 15 are in the crate', null, [...start, repair(3, [K, q(15)], [K, q(55)]), use(4, K)], UNSURE],
    ['an amount that nobody knows', null, [...start, use(3, K, q(null))]],
    ['a crate that had left, and 15 beside it', 45, [...start, ship(2.5, K), use(3, K, q(15))]],
    // One loose piece says nothing about what a process had put into the crate.
    ['a crate that a process filled, and one piece beside it', null, [make(10), bornIn(20, K), use(3, K, q(1))], UNSURE],
    // These 20 lay beside it as well, so they do not say what was in it.
    ['a crate that a process filled, and as many beside it', null, [make(30), bornIn(20, K), use(3, K, q(20))], UNSURE],
    // Only for the records of a process. What leaves is read as before.
    ['it leaves with less', 30, [...start, ship(3, K, q(30))], UNSURE],
    ['it leaves with as much', 60, [...start, ship(3, K, q(40))]],
  ], { inputAmount: 'extra' });
});

test('with --input-amount total an amount beside a container is all that was used, and the rest is still in there', () => {
  table([
    ['less than is in there', 85, [...start, use(3, K, q(15))]],
    ['less, and later the crate', 60, [...start, use(3, K, q(15)), use(4, K)]],
    ['less, and later the crate leaves', 60, [...start, use(3, K, q(15)), ship(4, K)]],
    ['less, and later the rest is stated', 60, [...start, use(3, K, q(15)), use(4, K, q(25))]],
    ['less, and later more than the rest', 45, [...start, use(3, K, q(15)), use(4, K, q(40))]],
    ['as much', 60, [...start, use(3, K, q(40))]],
    ['more', 40, [...start, use(3, K, q(60))]],
    ['two crates and their sum', 60, [...two, use(3, K, K2, q(40))]],
    ['two crates and a line for each', 60, [...two, use(3, K, K2, q(25), q(15))]],
    ['two crates and more', 50, [...two, use(3, K, K2, q(50))]],
    // Less than was in both: nobody knows which one is empty now, and that matters when one of them moves.
    ['two crates and less', 70, [...two, use(3, K, K2, q(30))]],
    ['two crates and less, and later one of them', null, [...two, use(3, K, K2, q(30)), use(4, K)], UNSURE],
    ['a pallet and all of it', 60, [...stacked, use(3, PALLET, q(40))]],
    ['a pallet and less', 90, [...stacked, use(3, PALLET, q(10))]],
    ['a pallet and less, and later a crate of it', null, [...stacked, use(3, PALLET, q(10)), use(4, K)], UNSURE],
    // A lot in there without an amount was not used.
    ['one of two lots', 60, [...mixed, use(3, K, q(40))], [], 50],
    ['one of two lots, and later the crate', 60, [...mixed, use(3, K, q(40)), use(4, K)], [], 40],
    ['a drum in parts', 60, [...drum, use(3, DRUM, q(10)), use(4, DRUM, q(10)), use(5, DRUM, q(20))]],
    ['a drum that comes out each time', 60, [...drum, back(3, DRUM, q(10)), back(4, DRUM, q(10)), back(5, DRUM, q(20))]],
    ['a drum in parts, and the last one takes the rest', 60, [...drum, use(3, DRUM, q(10)), use(4, DRUM)]],
    ['a drum in parts, and filled up in between', 50, [...drum, use(3, DRUM, q(10)), pack(4, DRUM, q(10)), use(5, DRUM)]],
    ['a repair of some of them', 100, [...start, repair(3, [K, q(30)], [q(30)])]],
    ['a repair of some of them that loses 2', 98, [...start, repair(3, [K, q(30)], [q(28)])]],
    ['a repair that gives all back in the crate, and later the crate', 60, [...start, repair(3, [K, q(40)], [K, q(40)]), use(4, K)]],
    // The other 20 stayed in the crate. Did the 20 that came out go back into it?
    ['a repair of a half that comes out with the crate, and later the crate', null, [...start, repair(3, [K, q(20)], [K, q(20)]), use(4, K)], UNSURE],
    ['less, and the crate is sold', 60, [...start, use(3, K, q(15)), scan(4, 'retail_selling', K)]],
    // What had left in the crate is not used here a second time.
    ['a crate that had left, with its amount', 60, [...start, ship(2.5, K), use(3, K, q(40))]],
    ['a crate that had left, with less', 60, [...start, ship(2.5, K), use(3, K, q(15))]],
    ['a crate that had left, with more', 40, [...start, ship(2.5, K), use(3, K, q(60))]],
    // Copied from the record of the pallet, or 25 others went in too.
    ['a pallet of which one crate had left, with the amount of both', null, [...stacked, ship(2.5, K), use(3, PALLET, q(40))], UNSURE],
    ['the same, and a record says that the crate was taken off', 35, [...stacked, unpack(2.4, PALLET, K), ship(2.5, K), use(3, PALLET, q(40))]],
    ['the same, with more than was still on it', 55, [...stacked, ship(2.5, K), use(3, PALLET, q(20))]],
    ['the same, with a part of that', 65, [...stacked, ship(2.5, K), use(3, PALLET, q(10))]],
    ['the crate left on the pallet, which was used where it left', 60, [...stacked, ship(2.5, PALLET), use(3, PALLET, q(20))]],
    ['a crate that had left and was filled again', 30, [...start, ship(2.5, K), pack(2.7, K, q(30)), use(3, K, q(30))]],
    ['the same, filled once more and used up', 890, [make(1000), pack(2, K, q(40)), ship(2.5, K), pack(2.7, K, q(30)), use(3, K, q(30)), pack(4, K, q(40)), use(5, K)]],
    ['the same, filled once more and sent', 890, [make(1000), pack(2, K, q(40)), ship(2.5, K), pack(2.7, K, q(30)), use(3, K, q(30)), pack(4, K, q(40)), ship(5, K)]],
    // A pallet of which a part was used stays, and so does the empty crate on it.
    ['a crate that a process emptied on its pallet and that was filled there again', 55, [make(100), make(50, OTHER), pack(2, K, q(20)), pack(2.1, K2, q(30, OTHER)), pack(2.2, PALLET, K, K2), use(3, PALLET, q(20)), pack(4, K, q(25)), ship(5, PALLET)], [], 20],
    ['an empty crate that was filled on its pallet later', 70, [make(100), pack(2, K, q(20)), pack(2.2, PALLET, K, K2), use(3, PALLET, q(5)), pack(4, K2, q(10)), ship(5, PALLET)]],
    // The amount can stand for this record or for the whole process.
    ['two records of one process', null, [...start, ...halves([K], [q(40)])], UNSURE],
    ['two records of one process, and the last one has the sum', null, [...two, ...halves([K], [K2, q(40)])], UNSURE],
    // A product is no container: the parts in it are not what was used beside it.
    ['a product with as many parts of the lot in it', null, [...fitted, use(3, pump, q(40))], UNSURE],
    ['a product with other parts of the lot in it', 30, [...fitted, use(3, pump, q(30))]],
    ['an amount that nobody knows', null, [...start, use(3, K, q(null))]],
    ['it leaves with less', 30, [...start, ship(3, K, q(30))], UNSURE],
  ], { inputAmount: 'total' });
});

test('a result says which meaning of the amounts it was read with', () => {
  const same = [...start, use(3, K, q(40))], less = [...start, use(3, K, q(15))];
  // Told what the amount means, there is nothing to mention about it.
  assert.deepEqual([{}, { inputAmount: 'total' }, { inputAmount: 'extra' }].map(options => { const { out, notes } = run(same, RAW, options); return [out.inputAmount, notes.includes('LOT_NAMED_WITH_ITS_CONTAINER')]; }), [[undefined, true], ['total', false], ['extra', false]]);
  assert.equal('inputAmount' in run(same).out, false);
  for (const inputAmount of ['more', '', null, true]) assert.throws(() => run(same, RAW, { inputAmount }), /inputAmount.*extra or total/);
  const doc = { '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2027-02-01T00:00:00Z', epcisBody: { eventList: less } };
  assert.deepEqual([{}, { inputAmount: 'total' }, { inputAmount: 'extra' }].map(options => { const r = statusBasis([doc], { root: RAW, ...options }); return [r.inputAmount, r.reviewRequired]; }), [[undefined, true], ['total', false], ['extra', false]]);
  // The commands pass it on, and refuse another word.
  const dir = mkdtempSync(path.join(tmpdir(), 'epcis-amount-')), file = path.join(dir, 'crate.json');
  const call = (command, amount) => { const r = spawnSync(globalThis.process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...command, '--input-amount', amount, '--file', file, '--root', RAW, '--fail-on-review'], { encoding: 'utf8' }); return [r.status, r.stdout && JSON.parse(r.stdout), r.stderr]; };
  try {
    writeFileSync(file, JSON.stringify(doc));
    const [status, out] = call(['trace'], 'total'), [ended, basis] = call(['contracts', 'statusBasis'], 'extra'), [refused, nothing, why] = call(['trace'], 'all');
    assert.deepEqual([status, out.inputAmount, out.lots.find(x => x.id === LOT).notLeft], [0, 'total', [{ quantity: 85, uom: null }]]);
    assert.deepEqual([ended, basis.inputAmount, refused, nothing], [0, 'extra', 1, '']);
    assert.match(why, /input-amount.*extra or total/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Ended with a DELETE, by its number.
const end = (hour, bizStep, ...what) => ev('ObjectEvent', hour, { action: 'DELETE', bizStep, ...list('epc', what) });

test('a crate that was destroyed with goods in it on paper is a question', () => {
  table([
    ['destroyed', null, [...start, end(3, 'destroying', K)], UNSURE],
    ['destroyed, with the amount', 60, [...start, end(3, 'destroying', K, q(40))]],
    ['its pallet', null, [...stacked, end(3, 'destroying', PALLET)], UNSURE],
    ['after a process used it', 60, [...start, use(2.5, K), end(3, 'destroying', K)]],
    ['after it had left', 60, [...start, ship(2.5, K), end(3, 'destroying', K)]],
    ['after the customer got it', 60, [...start, ship(2.5, K), { ...scan(2.7, 'receiving', K), ...at(CUSTOMER) }, { ...end(3, 'destroying', K), ...at(CUSTOMER) }]],
    ['after it came back', 60, [...start, ship(2.5, K), scan(2.7, 'receiving', K), end(3, 'destroying', K)]],
    ['after it was sold', 60, [...start, scan(2.5, 'retail_selling', K), end(3, 'destroying', K)]],
    ['filled again after it had left', null, [...start, ship(2.5, K), pack(2.7, K, q(20)), end(3, 'destroying', K)], UNSURE],
    ['filled again after a process used it', null, [...start, process(2.5, [K], [unit(3), K]), pack(2.7, K, q(20)), end(3, 'destroying', K)], UNSURE],
    ['after an inspection that gave the goods back', null, [...start, repair(2.5, [K], [K, q(40)]), end(3, 'destroying', K)], UNSURE],
    // What came back is used first, so the loose 15 were some of it, or not if they are all destroyed.
    ['after it came back, and other goods are used', null, [...start, ship(2.5, K), scan(2.7, 'receiving', K), end(3, 'destroying', K), use(4, q(15))], UNSURE],
    // Gone with their crate or not, they were not more than what had come back.
    ['another crate, after goods came back', 60, [...start, ship(2.5, K), scan(2.7, 'receiving', K), pack(2.8, K2, q(40)), end(3, 'destroying', K2)]],
    ['after it was unpacked', 100, [...start, unpack(2.5, K), end(3, 'destroying', K)]],
    ['nothing of the lot is left', 0, [make(40), pack(2, K, q(40)), use(2.5, q(40)), end(3, 'destroying', K)]],
    // That ends the number, and nobody can tell what became of the goods.
    ['its number was ended', 100, [...start, end(3, 'decommissioning', K)]],
  ]);
});

test('a crate that comes out of a process beside a lot can hold it, and a packing record says so', () => {
  table([
    ['it leaves', null, [bornIn(40, K), ship(3, K)], UNSURE],
    ['a process uses it', null, [bornIn(40, K), use(3, K)], UNSURE],
    ['it leaves with the amount', 0, [bornIn(40, K), ship(3, K, q(40))]],
    ['a record packs all of it', 0, [bornIn(40, K), pack(2, K, q(40)), ship(3, K)]],
    ['a record packs 40 of 100', 60, [bornIn(100, K), pack(2, K, q(40)), ship(3, K)]],
    ['it stays', 40, [bornIn(40, K)]],
    ['it is destroyed', null, [bornIn(40, K), end(3, 'destroying', K)], UNSURE],
    ['a process uses the pallet under it', null, [bornIn(40, K), pack(2, PALLET, K), use(3, PALLET)], UNSURE],
    ['a drum that had been used before', null, [make(20), pack(2, DRUM, q(10)), use(3, DRUM), bornIn(40, DRUM, 4), use(5, DRUM)], UNSURE],
    // Emptied on record, or used with all of the amount: then it goes away empty.
    ['everything is unpacked, and it leaves', 40, [bornIn(40, K), unpack(2, K), ship(3, K)]],
    ['the 40 are unpacked, and it leaves', 40, [bornIn(40, K), unpack(2, K, q(40)), ship(3, K)], ['UNMATCHED_DELETE']],
    ['30 are unpacked, and it leaves', null, [bornIn(40, K), unpack(2, K, q(30)), ship(3, K)], ['UNMATCHED_DELETE', ...UNSURE]],
    ['a process uses it with the 40, and it leaves', 0, [bornIn(40, K), use(2, K, q(40)), ship(3, K)]],
    ['a process uses it with 30, and it leaves', null, [bornIn(40, K), use(2, K, q(30)), ship(3, K)], UNSURE],
  ]);
});

test('a container that came out beside a lot is no question when other records say where the lot went', () => {
  const sixty = [bornIn(40, K), make(60)], sold = (hour, ...what) => scan(hour, 'retail_selling', ...what);
  table([
    ['used by its amount', 0, [bornIn(40, K), use(2, q(40)), ship(3, K)]],
    ['shipped by its amount', 0, [bornIn(40, K), ship(2, q(40)), ship(3, K)]],
    ['packed in another crate', 40, [bornIn(40, K), pack(2, K2, q(40)), ship(3, K)]],
    ['on a pallet, with the amount', 0, [bornIn(40, K), pack(2, PALLET, K, q(40)), ship(3, PALLET)]],
    ['one of two crates was filled on record', 0, [bornIn(40, [K, K2]), pack(2, K, q(40)), ship(3, K), ship(3.5, K2)]],
    ['sold with the amount', 60, [...sixty, sold(2, K, q(40))]],
    ['shipped with the amount, and back empty', 60, [...sixty, ship(2, K, q(40)), scan(3, 'receiving', K), ship(4, K)]],
    ['destroyed with the amount, and its number later', 60, [...sixty, end(2, 'destroying', K, q(40)), end(3, 'destroying', K)]],
    ['two crates, used with 20 each', 60, [bornIn(40, [K, K2]), make(60), use(2, K, q(20)), use(3, K2, q(20)), ship(4, K, K2)]],
    // Then the 40 were still here when it left.
    ['all of it is used later', 0, [...sixty, ship(2, K), use(3, q(100))]],
    ['everything is in another crate later', 100, [...sixty, ship(2, K), pack(3, K2, q(100))]],
    ['everything went into another crate at the time of the process', 40, [bornIn(40, K), pack(1, K2, q(40)), ship(2, K)]],
    // Here it can have taken some of the lot along.
    ['sold', null, [...sixty, sold(2, K)], UNSURE],
    ['its pallet is destroyed', null, [...sixty, pack(2, PALLET, K), end(3, 'destroying', PALLET)], UNSURE],
    ['some was used by its amount', null, [bornIn(40, K), use(2, q(30)), ship(3, K)], UNSURE],
    ['some was packed in another crate', null, [bornIn(40, K), pack(2, K2, q(30)), ship(3, K)], UNSURE],
    // Five of the 40 can have been in it.
    ['more is used later than there was without the 40', null, [...sixty, ship(2, K), use(3, q(95))], UNSURE],
    ['the rest is packed after it left', null, [bornIn(40, K), ship(2, K), pack(3, K2, q(10))], UNSURE],
    ['some was used by its amount, and more later', null, [...sixty, use(2, q(10)), ship(3, K), use(4, q(60))], UNSURE],
    ['more was made afterwards', null, [bornIn(40, K), use(2, q(40)), bornIn(30, K2, 2.5), ship(3, K2)], UNSURE],
    // The 40 that came out of the crate K2 can have been in there or beside it.
    ['what was used by its amount can have been in the other crate', null, [...sixty, pack(2, K2, q(50)), use(3, q(50)), ship(4, K)], UNSURE],
    ['the amount on a pallet can count what is in its crate', null, [...sixty, pack(2, K2, q(50)), pack(2.5, PALLET, K2, q(70)), ship(4, K)], UNSURE],
    // On the pallet beside the very amount that it came out with, that is what is in the crate, as in the record of a process.
    ['on a pallet with the amount, of which there is more', 60, [...sixty, pack(2, PALLET, K, q(40)), ship(3, PALLET)]],
    ['a process uses that pallet', 60, [...sixty, pack(2, PALLET, K, q(40)), use(3, PALLET)]],
    ['that pallet is sold', 60, [...sixty, pack(2, PALLET, K, q(40)), sold(3, PALLET)]],
    ['two crates and the amount of both', 60, [...sixty, bornIn(20, K2, 1.5), pack(2, PALLET, K, K2, q(60)), ship(3, PALLET)]],
    ['a process used 15 out of it before', 60, [...sixty, use(1.5, K, q(15)), pack(2, PALLET, K, q(25)), ship(3, PALLET)], ['GONE_BEFORE_SCAN']],
    ['two crates and the amount of one', null, [...sixty, bornIn(20, K2, 1.5), pack(2, PALLET, K, K2, q(40)), ship(3, PALLET)], UNSURE],
    ['another amount on the pallet', null, [...sixty, pack(2, PALLET, K, q(30)), ship(3, PALLET)], UNSURE],
    ['more than the amount on the pallet', null, [...sixty, pack(2, PALLET, K, q(55)), ship(3, PALLET)], UNSURE],
    ['the pallet got the amount before the crate', null, [...sixty, pack(2, PALLET, q(40)), pack(2.5, PALLET, K), ship(3, PALLET)], UNSURE],
    ['the crate leaves alone, and is not taken off on record', null, [...sixty, pack(2, PALLET, K, q(40)), ship(3, K)], UNSURE],
    ['the amount is that of another crate on the pallet', null, [...sixty, pack(1.5, K2, q(40)), pack(2, PALLET, K, K2, q(40)), ship(3, PALLET)], ['LOT_MAY_BE_COUNTED_TWICE', ...UNSURE]],
    ['on a pallet with the amount, and off it again', null, [bornIn(40, K), pack(2, PALLET, K, q(40)), unpack(3, PALLET), ship(4, K)], UNSURE],
    ['only the crate was taken off the pallet', null, [bornIn(40, K), pack(2, PALLET, K, q(40)), unpack(3, PALLET, K), ship(4, K)], UNSURE],
    ['its pallet stood on another one with the amount', null, [bornIn(40, K), pack(2, PALLET, K), pack(2.1, DRUM, PALLET, q(40)), unpack(2.5, PALLET, K), ship(4, K)], UNSURE],
    // It came back with them, and they were packed from it.
    ['everything is in another crate after it came back', null, [bornIn(40, K), ship(2, K), scan(3, 'receiving', K), pack(4, K2, q(40))], UNSURE],
    // No amount: what is not known is no reason to take the crate for empty.
    ['a shipment by amount was called off', null, [...sixty, ship(2, q(10)), scan(3, 'void_shipping', q(10)), ship(4, K)], UNSURE],
    ['some came back without an amount', null, [...sixty, ship(2, q(10)), scan(3, 'receiving', q(null)), ship(4, K)], UNSURE],
  ]);
  // The same answer for who asks about the lot itself.
  for (const events of [[bornIn(40, K), use(2, q(40)), ship(3, K)], [...sixty, sold(2, K)], [...sixty, ship(2, K), use(3, q(100))]]) assert.equal(run(events, LOT).left, run(events).left);
});

// Many systems write down the time to the minute, so the records of one instant have no order.
test('what was made and packed at one instant does not say that another container was empty', () => {
  const born = (hour, quantity) => ({ ...make(quantity), eventTime: scan(hour).eventTime }), gone = [make(40), pack(2, K, q(40)), end(3, 'destroying', K)];
  const repair = (hour, quantity, ...out) => ev('TransformationEvent', hour, { bizStep: 'repairing', inputQuantityList: [q(quantity)], ...list('outputEPC', [...out, q(quantity)]) });
  table([
    ['more is made and packed at one instant', null, [bornIn(40, K), born(3, 40), pack(3, K2, q(40)), ship(4, K)], UNSURE],
    ['the others are put into another crate at one instant', null, [bornIn(40, K), make(60), pack(2, K2, q(60)), unpack(3, K2, q(60)), pack(3, CLOSED, q(60)), ship(4, K)], UNSURE],
    ['a crate was destroyed, and more is made and packed at one instant', null, [...gone, born(4, 10), pack(4, K2, q(10))], UNSURE],
    ['emptied when a repair filled it again', null, [make(40), unpack(3, K), repair(3, 10, K), ship(4, K)], UNSURE],
    ['emptied when it left', null, [bornIn(40, K), ship(3, K), unpack(3, K)], ['UNMATCHED_DELETE_ALL', ...UNSURE]],
    ['emptied before that', 40, [bornIn(40, K), unpack(2.9, K), ship(3, K)]],
    // A repair gives back what had been there: 40 were still here when the crate had left.
    ['all of it is repaired later', 40, [bornIn(40, K), ship(2, K), repair(3, 40)]],
  ]);
});

// Between two halls of a company goods go without a record.
test('a lot that was made at two places can be in a crate although as much was packed since', () => {
  const other = { ...make(60), ...at('https://id.gs1.org/414/' + digit('952123400002')) }, { readPoint, bizLocation, ...nowhere } = make(60);
  table([
    ['made in two halls', null, [bornIn(40, K), other, pack(2, K2, q(40)), ship(3, K)], UNSURE],
    ['made at a place that nobody wrote down', null, [bornIn(40, K), nowhere, pack(2, K2, q(40)), ship(3, K)], UNSURE],
    ['a crate that was destroyed', null, [make(40), other, pack(2, K, q(40)), pack(2.5, K2, q(40)), end(3, 'destroying', K)], UNSURE],
  ]);
});

test('a crate that was destroyed is no question when other records say that it was empty', () => {
  const kg = n => q(n, LOT, 'KGM'), gone = hour => end(hour, 'destroying', K);
  table([
    ['more is used later than there was without its goods', 5, [...start, gone(3), use(4, q(95))]],
    ['everything is in another crate later', 100, [...start, gone(3), pack(4, K2, q(100))]],
    ['everything was in another crate before', 100, [...start, pack(2.5, K2, q(100)), gone(3)]],
    ['as much is used as there was without its goods', null, [...start, gone(3), use(4, q(60))], UNSURE],
    // One of the two crates had been emptied without a record, and nobody knows which one.
    ['the goods of one of two crates are in a third', null, [make(80), pack(2, K, q(40)), pack(2.1, K2, q(40)), pack(2.5, CLOSED, q(40)), gone(3)], UNSURE],
    ['some had been used out of it by its amount', null, [...start, use(2.5, q(30)), gone(3), use(4, q(50))], UNSURE],
    ['it was filled up, and there was less in all before that', null, [make(100), pack(2, K, q(10)), pack(2.2, K2, q(80)), unpack(2.4, K2), pack(2.6, K, q(30)), gone(3)], UNSURE],
    ['its first goods were used by their amount, and it was filled again', null, [make(100), pack(2, K, q(20)), use(2.2, q(20)), pack(2.4, K, q(30)), pack(2.6, K2, q(50)), gone(3)], UNSURE],
    ['the goods in one record and the crate in another', null, [...start, end(3, 'destroying', q(40)), gone(3.1)], UNSURE],
    ['amounts that add up only as decimals', null, [make(0.3, LOT, 'KGM'), pack(2, K2, kg(0.1)), pack(2.1, K, kg(0.2)), gone(3), use(4, kg(0.1))], UNSURE],
  ]);
});

test('a crate that left before its pallet left once', () => {
  table([
    ['the pallet leaves later', 60, [...stacked, ship(3, K), ship(4, PALLET)]],
    ['a process uses the pallet later', 60, [...stacked, ship(3, K), use(4, PALLET)]],
    ['the customer got the crate, and a process uses the pallet', 60, [...stacked, ship(3, K), { ...scan(3.5, 'receiving', K), ...at(CUSTOMER) }, use(4, PALLET)]],
    // 25 of these 40 had left. Was the amount copied from the record of the pallet, or were 25 others used?
    ['a process uses the pallet and states the amount of both', null, [...stacked, ship(3, K), use(4, PALLET, q(40))], UNSURE],
    ['the same, and the crate was back on it', 60, [...stacked, ship(3, PALLET), use(4, PALLET, q(40))]],
    ['a record says that the crate was taken off', 60, [...stacked, unpack(2.5, PALLET, K), ship(3, K), use(4, PALLET, q(15))]],
  ]);
  // The crate comes back without a record. What is put in then has not left yet.
  table([
    ['a process uses the crate', 60, [...start, ship(3, K), use(4, K)]],
    ['a process uses the crate with its amount', 60, [...start, ship(3, K), use(4, K, q(40))]],
    ['a process uses the crate with another amount', null, [...start, ship(3, K), use(4, K, q(15))], UNSURE],
    ['filled again and used', 30, [...start, ship(3, K), pack(4, K, q(30)), use(5, K)], ['OLD_LOAD_MAY_REMAIN']],
    ['filled again and sent', 30, [...start, ship(3, K), pack(4, K, q(30)), ship(5, K)], ['OLD_LOAD_MAY_REMAIN']],
    ['filled, used, filled and sent', 880, [make(1000), pack(2, K, q(40)), ship(3, K), pack(4, K, q(40)), use(5, K), pack(6, K, q(40)), ship(7, K)], ['OLD_LOAD_MAY_REMAIN']],
    ['30 are taken out, 20 put in, and it is used', 40, [...start, ship(3, K), unpack(4, K, q(30)), pack(5, K, q(20)), use(6, K)]],
  ]);
  // It comes back, and the record gives only the amount.
  const back = (hour, n) => scan(hour, 'receiving', q(n));
  table([
    ['all of it, and the crate is used', 60, [...start, ship(3, K), back(4, 40), use(5, K)]],
    ['all of it, and the crate is used with another one', 45, [...start, pack(2.1, K2, q(15)), ship(3, K), back(4, 40), use(5, K, K2)]],
    ['all of it, other goods are used, and then the crate', 45, [...start, ship(3, K), back(4, 40), use(5, q(15)), use(6, K)]],
    ['15 of the 40, and the crate is used', 60, [...start, ship(3, K), back(4, 15), use(5, K)]],
  ]);
});

test('a crate that was destroyed with its goods does not go on with its pallet', () => {
  const on = [...start, pack(2.5, PALLET, K, q(3))], two = [...start, pack(2.2, K2, q(20)), pack(2.5, PALLET, K, K2, q(3))];
  const gone = (...what) => end(3, 'destroying', K, ...what), kg = n => q(n, LOT, 'KGM');
  table([
    ['the pallet is shipped', 57, [...on, gone(q(40)), ship(4, PALLET)]],
    ['it is used', 57, [...on, gone(q(40)), use(4, PALLET)]],
    ['it is sold', 57, [...on, gone(q(40)), scan(4, 'retail_selling', PALLET)]],
    ['it is shipped, and its record says how much was on it', 57, [...on, gone(q(40)), ship(4, PALLET, q(3))]],
    ['the pallet stands on another one', 57, [...on, pack(2.7, CLOSED, PALLET), gone(q(40)), ship(4, CLOSED)]],
    ['the crate lost its number, with the amount', 57, [...on, end(3, 'decommissioning', K, q(40)), ship(4, PALLET)]],
    ['ten loose ones were destroyed too', 47, [...on, gone(q(50)), ship(4, PALLET)]],
    ['another crate stays on the pallet', 37, [...two, gone(q(40)), ship(4, PALLET)]],
    ['both crates and their sum', 37, [...two, end(3, 'destroying', K, K2, q(60)), ship(4, PALLET)]],
    ['the pallet had left and come back before', 57, [...on, ship(2.6, PALLET), scan(2.7, 'receiving', PALLET), gone(q(40)), ship(4, PALLET)]],
    ['two lots in the crate', 57, [make(100), make(50, OTHER), pack(2, K, q(40), q(10, OTHER)), pack(2.5, PALLET, K, q(3)), gone(q(40), q(10, OTHER)), ship(4, PALLET)], [], 40],
    ['amounts that add up only as decimals', 9.6, [make(10, LOT, 'KGM'), pack(2, K, kg(0.1)), pack(2.1, K2, kg(0.2)), pack(2.5, PALLET, K, K2, kg(0.1)), end(3, 'destroying', K, K2, kg(0.3)), ship(4, PALLET)]],
    // A record that it came off the pallet says the same.
    ['it came off before', 57, [...on, unpack(2.8, PALLET, K), gone(q(40)), ship(4, PALLET)]],
    ['it came off after', 57, [...on, gone(q(40)), unpack(3.5, PALLET, K), ship(4, PALLET)]],
    // Other goods took its place, and they leave.
    ['as many loose ones were put on the pallet', 17, [...on, gone(q(40)), pack(3.5, PALLET, q(40)), ship(4, PALLET)]],
    // The customer destroyed what had been sent.
    ['the pallet had been sent before', 57, [...on, ship(2.7, PALLET), { ...gone(q(40)), ...at(CUSTOMER) }]],
    // Nobody knows where the other 25 are, or whether the goods went with their crate.
    ['less than there was in the crate', null, [...on, gone(q(15)), ship(4, PALLET)], UNSURE],
    ['only the number of the crate', null, [...on, gone(), ship(4, PALLET)], UNSURE],
    // Without the number of the crate these are 40 of the loose ones.
    ['only the amount', 17, [...on, end(3, 'destroying', q(40)), ship(4, PALLET)]],
    ['nothing else was on the pallet', 60, [...start, pack(2.5, PALLET, K), gone(q(40)), ship(4, PALLET)]],
  ]);
  table([['with --input-amount extra', 54, [...on, gone(q(40)), use(4, PALLET, q(3))]]], { inputAmount: 'extra' });
  table([['with --input-amount total', 57, [...on, gone(q(40)), use(4, PALLET, q(3))]]], { inputAmount: 'total' });
  // A second lot in a mixed crate was not named at its ending. Do not lose the
  // question about what was left when the pallet moves on.
  const mixed = run([make(100), make(50, OTHER), pack(2, K, q(30), q(2, OTHER)),
    pack(2.2, K2, q(14)), pack(2.5, PALLET, K, K2, q(4)), end(3, 'decommissioning', K, q(30)), ship(4, PALLET, q(18))]);
  assert.ok(mixed.out.alerts.some(x => x.reason === 'LOT_AMOUNT_UNCERTAIN' && x.id === OTHER));
  // The inner crate and its outer crate are named with separate amounts whose
  // sum exceeds the contents. Do not silently accept a repeated amount as loose goods.
  const repeated = run([make(200), pack(2, K, q(13)), pack(2.2, K2, K, q(20)),
    pack(2.5, PALLET, K2, q(1)), end(3, 'destroying', K, K2, q(13), q(33)), ship(4, PALLET, q(1))]);
  assert.ok(repeated.asks.includes('LOT_AMOUNT_UNCERTAIN') || repeated.asks.includes('LOT_MAY_BE_COUNTED_TWICE'));
});

test('a destroyed crate stays on its pallet, and what is put into it later goes on with it', () => {
  const on = [...start, pack(2.5, PALLET, K, q(3))], gone = end(3, 'destroying', K, q(40)), P1 = unit(1);
  table([
    // To empty it on paper as well says nothing new.
    ['the crate is emptied on record too', 60, [...start, gone, unpack(3.2, K, q(40))]],
    ['and it comes off the pallet', 57, [...on, gone, unpack(3.2, K, q(40)), unpack(3.3, PALLET, K), ship(4, PALLET)]],
    ['the crate is filled again', 127, [make(200), pack(2, K, q(40)), pack(2.5, PALLET, K, q(3)), gone, pack(3.5, K, q(30)), ship(4, PALLET)]],
  ]);
  const leaves = events => { const { out, left, asks } = run(events); return [left, asks, out.shipments.map(x => x.affected)]; };
  assert.deepEqual(leaves([...on, process(1.5, [q(10)], [P1]), gone, pack(3.5, K, P1), ship(4, PALLET)]), [47, [], [[P1]]], 'a product is put into the crate');
  // A product that lost its number can still stand there: only its number is gone.
  assert.deepEqual(leaves([make(100), process(1.5, [q(10)], [P1]), pack(2, P1, q(4)), pack(2.5, PALLET, P1, q(3)), end(3, 'decommissioning', P1, q(4)), ship(4, PALLET)]), [83, ['GONE_BEFORE_SCAN'], [[P1]]], 'a product with goods in it');
});

test('a loading record or a stock count can say how much is on a pallet', () => {
  for (const step of ['loading', 'cycle_counting']) table([
    [step + ' of all', 20, [...start, pack(2.5, PALLET, K, q(40)), scan(3, step, PALLET, q(80)), ship(4, PALLET)]],
    [step + ' of as much as is in the crate', null, [...start, pack(2.5, PALLET, K, q(40)), scan(3, step, PALLET, q(40)), ship(4, PALLET)], TWICE],
  ]);
});

test('records that used to stop the program have an answer', () => {
  const kg = n => q(n, LOT, 'KGM'), OVER = ['LOT_LEFT_MORE_THAN_MADE'];
  table([
    ['10.02 kg used of 10', null, [make(10, LOT, 'KGM'), use(2, kg(10.02))], OVER],
    ['the same, and 1 kg leaves', null, [make(10, LOT, 'KGM'), use(2, kg(10.02)), ship(3, kg(1))], OVER],
    ['0.05 kg used before 10 were made', 9.95, [use(0.5, kg(0.05)), make(10, LOT, 'KGM')]],
  ]);
  // The crate comes out of a process, and that record names no place.
  const { readPoint, bizLocation, ...nowhere } = process(5, [K], [K], { bizStep: 'inspecting' });
  assert.deepEqual(run([pack(2, K, q(20)), process(3, [K], [q(10, OTHER)]), ship(4, q(10, OTHER)), nowhere], K).asks, run([pack(2, K, q(20)), process(3, [K], [q(10, OTHER)]), ship(4, q(10, OTHER)), process(5, [K], [K], { bizStep: 'inspecting' })], K).asks);
  for (const [parts, sum] of [[[10, -10.02], '-0.02'], [[-0.16], '-0.16'], [['1e-7', '-3e-7'], '-0.0000002'], [[0.1, 0.2], '0.3'], [[5, '-5.00'], '0']]) assert.equal(addUp(parts), sum);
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
