'use strict';

// How much of a lot is still here? The table holds the ways that goods take in
// a recall: sent back, destroyed at the plant or at the customer, sold on. Then
// random histories, in which every piece is followed by itself: the right answer
// does not come from adding up amounts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const digit = text => text + (10 - [...text].reverse().reduce((sum, d, i) => sum + d * (i % 2 ? 1 : 3), 0) % 10) % 10;
const gln = text => 'https://id.gs1.org/414/' + digit(text), pallet = n => 'https://id.gs1.org/00/' + digit('0952123400000' + String(n).padStart(4, '0'));
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1', LOT = 'https://id.gs1.org/01/09521234543213/10/L1';
// Three sites of the company, two customers and a shop.
const HOME = gln('952123400001'), SECOND = gln('952123400002'), DOCK = gln('952123400003'), A = gln('952999900001'), B = gln('952888800001'), SHOP = gln('952777700001'), P = pallet(1);

let count = 0;
const ev = (type, hour, place, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: new Date(Date.UTC(2026, 11, 1) + hour * 3600000).toISOString().replace('.000Z', 'Z'), eventTimeZoneOffset: '+00:00',
  ...(place ? { readPoint: { id: place }, bizLocation: { id: place } } : {}), ...more });
const said = what => (typeof what === 'number' ? { quantityList: [{ epcClass: LOT, quantity: what }] } : { epcList: [what] });
const made = (quantity, place = HOME, hour = 1) => ev('TransformationEvent', hour, place, { bizStep: 'commissioning', inputQuantityList: [{ epcClass: RAW, quantity: 5, uom: 'KGM' }], outputQuantityList: [{ epcClass: LOT, quantity }] });
const scan = (hour, bizStep, what, place, action = 'OBSERVE') => ev('ObjectEvent', hour, place, { action, bizStep, ...said(what) });
const ship = (hour, what, place = HOME) => scan(hour, 'shipping', what, place), get = (hour, what, place = HOME) => scan(hour, 'receiving', what, place), sell = (hour, what, place) => scan(hour, 'retail_selling', what, place);
const end = (hour, what, place = HOME, step = 'destroying') => scan(hour, step, what, place, 'DELETE'), off = (hour, what, place) => end(hour, what, place, 'decommissioning');
const pack = (hour, parentID, quantity, place = HOME, action = 'ADD') => ev('AggregationEvent', hour, place, { action, bizStep: action === 'ADD' ? 'packing' : 'unpacking', parentID, childQuantityList: [{ epcClass: LOT, quantity }] });
const unpack = (hour, parentID, quantity, place) => pack(hour, parentID, quantity, place, 'DELETE');
const use = (hour, quantity, place = HOME) => ev('TransformationEvent', hour, place, { bizStep: 'creating_class_instance', inputQuantityList: [{ epcClass: LOT, quantity }], outputEPCList: ['https://id.gs1.org/01/09521234543220/21/' + ++count] });
function run(events) {
  const out = trace(history([{ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2027-02-01T00:00:00Z', epcisBody: { eventList: events } }]), RAW);
  const rest = out.lots.find(x => x.id === LOT).notLeft;
  return { out, left: rest === null ? null : rest.reduce((sum, x) => sum + x.quantity, 0), asks: out.alerts.map(x => x.reason), notes: out.notices.map(x => x.reason) };
}
const table = rows => { for (const [name, left, events, asks = []] of rows) { const got = run(events); assert.deepEqual([got.left, got.asks], [left, asks], name); } };

test('goods of a lot that end, are sold or go on at another company are goods that were sent there', () => {
  table([
    ['4 sent, destroyed there', 6, [made(10), ship(2, 4), end(5, 4, A)]],
    ['the same with the arrival', 6, [made(10), ship(2, 4), get(3, 4, A), end(5, 4, A)]],
    ['4 sent, taken off their number and destroyed there', 6, [made(10), ship(2, 4), off(5, 4, A), end(6, 4, A)]],
    ['5 and 5 sent, each destroys its own', 3, [made(13), ship(2, 5), ship(3, 5), end(5, 5, A), end(6, 5, B)]],
    ['4 sent to a shop, 2 sold', 6, [made(10), ship(2, 4), sell(5, 2, SHOP)]],
    ['4 sent, 2 of them shipped on', 6, [made(10), ship(2, 4), ship(5, 2, A)]],
    ['4 sent, 3 destroyed at home', 3, [made(10), ship(2, 4), end(5, 3)]],
    ['4 sent, 3 sold at home', 3, [made(10), ship(2, 4), sell(5, 3, HOME)]],
    ['taken off their number at home, destroyed by a scrap dealer', 6, [made(10), off(4, 4), end(8, 4, B)]],
  ]);
  assert.ok(run([made(10), ship(2, 4), ship(5, 2, A)]).notes.includes('LOT_COUNTED_AT_EACH_SCAN')); // shipped says 6, and 6 are left
});

test('a load that arrived, came back and was destroyed is not taken from the rest', () => {
  const there = [made(10), pack(2, P, 4), ship(3, P)], back = [ship(20, P, A), get(26, P)];
  table([
    ['all on record', 6, [...there, get(8, P, A), ...back, unpack(27, P, 4), end(28, 4)]],
    ['nobody recorded the unpacking', 6, [...there, get(8, P, A), ...back, end(28, 4)]],
    ['the customer recorded nothing', 6, [...there, get(26, P), end(28, 4)]],
    ['and the other 6 leave', 0, [...there, get(8, P, A), ...back, unpack(27, P, 4), end(28, 4), ship(30, 6)]],
    ['and it goes out again', 6, [...there, get(8, P, A), ...back, ship(30, P)]],
    ['scanned twice at the dock, and by two customers', 6, [...there, scan(4, 'departing', P, HOME), get(8, P, A), get(9, P, B), end(28, 4, B)]],
    ['one piece is destroyed, the pallet leaves again', 0, [made(5), pack(2, P, 4), ship(3, P), ship(20, P, A), get(26, P), end(28, 1), ship(30, P)]],
  ]);
});

test('goods come back although the other place did not record that they left', () => {
  const out = [made(10), ship(2, 4), get(3, 4, A)], packed = [made(10), pack(2, P, 4), ship(3, P), get(8, P, A)];
  table([
    ['on their pallet', 6, [...packed, get(26, P), ship(30, P)]],
    ['on their pallet, which is destroyed', 6, [...packed, get(26, P), unpack(27, P, 4), end(28, 4)]],
    ['on a pallet that the customer packed', 6, [...out, pack(4, P, 2, A), get(6, P), ship(8, P)]],
    ['on a pallet that the second plant packed', 6, [made(10), ship(2, 4), get(3, 4, SECOND), pack(4, P, 2, SECOND), get(6, P), ship(8, P)]],
    // By amount: from A, or out of production.
    ['4 by amount, nothing is taken', 6, [...out, get(6, 4)]],
    ['4 by amount, and they go out again', null, [...out, get(6, 4), ship(8, 4)]],
  ]);
});

test('what the warehouse receives from production has not come back', () => {
  const twice = (hour, what) => [scan(hour, 'arriving', what, HOME), get(hour + 1, what)];
  // 4 are on their way when the second production comes into the warehouse.
  const flow = (hall, store) => [made(10, hall), get(2, 10, store), ship(3, 4, store), made(10, hall, 4), get(5, 10, store)];
  table([
    ['by amount', 10, [...flow(HOME, HOME), get(6, 4, A), ship(7, 6)]],
    ['the customer recorded nothing', 10, [...flow(HOME, HOME), ship(7, 6)]],
    ['a hall and a store of one number', 10, [...flow(HOME + '/254/HALL', HOME + '/254/STORE'), ship(7, 6, HOME + '/254/STORE')]],
    ['a store with a number of its own', 10, [...flow(HOME, DOCK), get(6, 4, A), ship(7, 6, DOCK)]],
    ['destroyed at home', 14, [...flow(HOME, HOME), get(6, 4, A), end(7, 2)]],
    ['at two steps', 10, [made(10), ...twice(2, 10), ship(4, 4), made(10, HOME, 5), ...twice(6, 10), get(8, 4, A), ship(9, 6)]],
    ['in two parts', 10, [made(10), get(2, 6), get(3, 4), ship(4, 4), made(10, HOME, 5), get(6, 5), get(7, 5), get(8, 4, A), ship(9, 6)]],
    ['4 come back later, 10 leave', 10, [...flow(HOME, HOME), get(6, 4, A), ship(7, 4, A), get(8, 4), ship(9, 10)]],
    ['10 had left: the next 10 come from production, or back', null, [made(10), get(2, 10), ship(3, 10), made(10, HOME, 4), get(5, 10), ship(7, 10)]],
    ['those 10 arrive at A: it was the production', 0, [made(10), get(2, 10), ship(3, 10), made(10, HOME, 4), get(5, 10), get(6, 10, A), ship(7, 10)]],
    ['a pallet while 8 others are on their way', 0, [made(14), ship(2, 8), pack(3, P, 6), get(4, P), ship(5, P)]],
    ['received at the store with a number of its own', 0, [made(14), ship(2, 8), pack(3, P, 6), get(4, P, DOCK), ship(5, P, DOCK)]],
    ['received and unpacked', 0, [made(14), ship(2, 8), pack(3, P, 6), get(4, P), unpack(5, P, 6), ship(6, 6)]],
    ['sent by amount, back with its number, and out again', null, [made(14), pack(3, P, 6), ship(4, 6), get(8, P), ship(9, P)]],
  ]);
});

test('one arrival written down at two steps is one arrival', () => {
  const twice = (hour, what, place = HOME) => [scan(hour, 'arriving', what, place), scan(hour + 1, 'receiving', what, place)];
  // 5 came back from A while 5 others were on their way to B. Then 10 are destroyed at home.
  const back = [made(20), ship(2, 5), ...twice(3, 5, A), ship(5, 5, A), ship(6, 5), ...twice(7, 5), end(9, 10)];
  table([
    ['at the customer and at home', 6, [made(10), ship(2, 4), ...twice(3, 4, A), ship(5, 4, A), ...twice(6, 4), ship(8, 4)]],
    ['two amounts reach two places', 8, [made(15), ship(2, 2), ...twice(3, 2, SECOND), ship(5, 5), ...twice(6, 5, B), end(8, 2, SECOND)]],
    ['the others arrive at B later', 5, [...back, get(12, 5, B)]],
    ['B recorded nothing: they may have come back as well', null, back],
    ['at three steps', 6, [made(10), ship(2, 4), get(3, 4, A), ship(5, 4, A), ...twice(6, 4), scan(8, 'accepting', 4, HOME), ship(9, 4)]],
    ['3 arrive twice at the same step: two arrivals', 4, [made(10), ship(2, 3), ship(3, 3), get(4, 3), get(5, 3), end(6, 6)]],
  ]);
});

test('an amount that is seen after a part had ended is compared with what was left at that time', () => {
  const asks = (...events) => run([made(10), ...events]).asks.filter(x => x !== 'LOT_MAY_BE_COUNTED_TWICE'), late = ['GONE_BEFORE_SCAN'], step = (hour, quantity) => pack(hour, pallet(90 + hour), quantity);
  assert.deepEqual(asks(end(5, 3), step(7, 7), end(9, 4)), []);
  assert.deepEqual(asks(end(5, 3), step(7, 8), end(9, 4)), late);
  assert.deepEqual(asks(end(5, 3), end(9, 4), step(11, 3)), []);
  assert.deepEqual(asks(end(5, 3), end(9, 4), step(11, 4)), late);
  assert.deepEqual(asks(end(5, 3), step(5, 8)), []); // at one instant nobody knows what came first
  assert.deepEqual(asks(off(5, 3), end(6, 3), step(8, 8)), late); // taken off its number, then destroyed: 3 have ended, not 6
  const events = [made(10), end(5, 3), end(9, 4), step(11, 4)];
  assert.equal(run(events).out.alerts[0].ended, events[2].eventID);
});

test('a dock with a number of its own is a part of the plant, a second plant may be sent goods', () => {
  table([
    ['two loads leave from the dock', 3, [made(10), ship(3, 4, DOCK), ship(5, 3, DOCK)]],
    ['back at the dock, destroyed in the hall', 6, [made(10), ship(3, 4, DOCK), get(20, 4, DOCK), end(25, 4)]],
    ['the second plant recorded what came', 6, [made(10), ship(3, 4), get(4, 4, SECOND), ship(6, 4, SECOND)]],
    ['it did not: 4 of the rest, or those 4', null, [made(10), ship(3, 4), ship(6, 4, SECOND)]],
    ['destroyed at the second plant', null, [made(10), ship(3, 4), end(6, 4, SECOND)]],
    ['nothing had been sent before', 8, [made(10), end(4, 2, SECOND)]],
  ]);
});

test('records that need more goods than were made are asked about', () => {
  const more = ['LOT_LEFT_MORE_THAN_MADE'];
  table([
    ['6 destroyed, 3 and 3 leave', null, [made(10), end(2, 6), ship(3, 3), ship(4, 3)], more],
    ['3 and 3 leave, 6 destroyed at home', null, [made(10), ship(2, 3), ship(3, 3), end(5, 6)], more],
    ['3 and 3 leave, 6 used at home', null, [made(10), ship(2, 3), ship(3, 3), use(5, 6)], more],
    ['6 destroyed, 2 and 2 leave', 0, [made(10), end(2, 6), ship(3, 2), ship(4, 2)]],
    ['3 leave and come back, 6 destroyed, 4 leave', 0, [made(10), ship(2, 3), get(3, 3), end(4, 6), ship(5, 4)]],
    ['10 sold at the till, 4 of them delivered', 0, [made(10), sell(3, 10, HOME), ship(5, 4)]],
  ]);
  const events = [made(10), ship(2, 3), get(3, 3), ship(4, 5), end(5, 6)], [found] = run(events).out.alerts;
  assert.deepEqual(found, { id: LOT, reason: 'LOT_LEFT_MORE_THAN_MADE', eventID: events[4].eventID, made: 10, used: 0, shipped: 8, ended: 6, returned: 3 });
});

test('a record without a place happened where the goods were made, and the result says so', () => {
  const note = events => { const { left, asks, out } = run(events), x = out.notices.find(y => y.reason === 'LOT_PLACE_NOT_STATED'); return [left, asks, x ? [x.id, x.counted, x.upTo] : null]; };
  assert.deepEqual(note([made(10, null), ship(2, 4, null), end(5, 3, null)]), [3, [], [LOT, 3, 6]]);
  assert.deepEqual(note([made(10), ship(2, 4), use(5, 3, null)]), [3, [], [LOT, 3, 6]]);
  assert.deepEqual(note([made(10, null), end(2, 1, null), ship(3, 4, null), ship(4, 5, null)]), [0, [], null]); // it ended before any left
  assert.deepEqual(note([made(10, null), ship(2, 8, null), end(5, 4, null)]), [null, [], null]); // some of the 4 had been sent
  assert.deepEqual(note([made(10, null), ship(2, 6, null), get(3, 6, null), end(5, 6, null)]), [null, [], null]); // came back, or arrived
  assert.deepEqual(note([made(10, null), ship(2, 10, null), get(3, 4, null), end(5, 4, null)]), [0, [], null]);
});

// Random histories. A piece knows where it is and whether it had left home. Of
// what is taken at home, those that had come back go first, as in docs/epcis.md.
//   dock      what leaves or reaches the plant is scanned at a dock with a number of its own
//   missing   some arrivals are not on record, only the departures
//   silent    of what leaves another place, often only the arrival is on record
//   twoSteps  many places write an arrival down twice, arriving and then receiving
//   store     the plant also writes down what its warehouse receives from production, by amount or on pallets
function build(seed, { dock = false, missing = false, places = true, silent = false, twoSteps = false, store = false }) {
  let s = (seed * 2654435761) >>> 0 || 1, hour = 1, pallets = 1, complete = true;
  const rnd = k => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % k; }, chance = p => rnd(1000) < p * 1000, pick = list => list[rnd(list.length)];
  const events = [], pieces = [], moving = [], all = [HOME, SECOND, A, B, SHOP], where = (place, moves) => (!places ? null : dock && moves && place === HOME ? DOCK : place);
  const onPallets = store && chance(0.5), waiting = [], ready = p => !store || p.place !== HOME || p.stored || (onPallets && !p.pallet);
  const loose = place => pieces.filter(p => p.place === place && !p.pallet && !p.gone && ready(p)).sort((a, b) => b.left - a.left);
  const taken = (place, goods) => {
    if (place !== HOME) return;
    const others = pieces.filter(p => p.place === HOME && !p.gone && p.left && !goods.includes(p));
    for (const p of goods.filter(x => !x.left).slice(0, others.length)) { others.pop().left = 0; p.left = 1; }
  };
  // Half of the histories have goods on their way while others leave and arrive.
  const overlap = chance(0.5), habits = new Map(all.map(x => [x, chance(twoSteps ? 0.6 : 0.2) ? ['arriving', 'receiving'] : [pick(['receiving', 'arriving'])]]));
  const arrive = ({ goods, to, what, told }) => {
    for (const p of goods) Object.assign(p, { place: to, stored: true });
    if (told) for (const step of habits.get(to)) events.push(scan(hour++, step, what, where(to, true))); else complete = false;
  };
  // Into the warehouse, at once or later: what is still there of it.
  const stock = ({ goods, what }) => {
    const here = goods.filter(p => p.place === HOME && !p.gone);
    if (here.length) for (const step of habits.get(HOME)) events.push(scan(hour++, step, what || here.length, where(HOME, true)));
    for (const p of here) p.stored = true;
  };
  const wait = lot => (chance(0.7) ? stock(lot) : waiting.push(lot));
  const produce = q => {
    events.push(made(q, where(HOME), hour++));
    const goods = Array.from({ length: q }, () => ({ place: HOME, pallet: null, gone: false, left: 0 })), cut = chance(0.3) ? 1 + rnd(q) : q;
    pieces.push(...goods);
    if (store && !onPallets) for (const part of [goods.slice(0, cut), goods.slice(cut)]) if (part.length) wait({ goods: part });
  };
  produce(6 + rnd(30));
  for (let i = 3 + rnd(8); i > 0; i--) {
    while (moving.length && chance(0.6)) arrive(moving.splice(rnd(moving.length), 1)[0]);
    while (waiting.length && chance(0.6)) stock(waiting.splice(rnd(waiting.length), 1)[0]);
    if (store && chance(0.2)) produce(3 + rnd(10));
    const from = pick(chance(0.45) ? [HOME] : all), here = loose(from), stacked = [...new Set(pieces.filter(p => p.place === from && p.pallet && !p.gone && ready(p)).map(p => p.pallet))], what = rnd(100), some = () => here.slice(0, 1 + rnd(here.length));
    const finish = (goods, event) => { taken(from, goods); for (const p of goods) p.gone = true; events.push(event); };
    if (what < 14 && here.length) {
      const id = pallet(++pallets), goods = some();
      for (const p of goods) p.pallet = id;
      events.push(pack(hour++, id, goods.length, where(from)));
      if (onPallets && from === HOME && goods.some(p => !p.stored)) wait({ goods, what: id });
    } else if (what < 55 && (places || from === HOME) && here.length + stacked.length) {
      const to = pick(all.filter(x => x !== from)), id = stacked.length && (!here.length || chance(0.6)) ? pick(stacked) : null, goods = id ? pieces.filter(p => p.pallet === id && !p.gone) : some();
      const what = id || goods.length, untold = silent && from !== HOME && chance(0.5);
      taken(from, goods);
      if (untold) complete = false; else events.push(scan(hour++, pick(['shipping', 'shipping', 'departing']), what, where(from, true)));
      for (const p of goods) Object.assign(p, { place: null, left: 1 });
      moving.push({ goods, to, what, told: untold || to === HOME || !missing || chance(0.4) });
      if (!overlap) arrive(moving.pop());
    } else if (what < 63 && stacked.length) {
      const id = pick(stacked), goods = pieces.filter(p => p.pallet === id && !p.gone);
      for (const p of goods) p.pallet = null;
      events.push(unpack(hour++, id, goods.length, where(from)));
    } else if (what < 85 && here.length) {
      const goods = some();
      if (chance(0.2)) events.push(off(hour++, goods.length, where(from)));
      finish(goods, end(hour++, goods.length, where(from)));
    } else if (here.length) {
      const goods = some();
      finish(goods, from === SHOP ? sell(hour++, goods.length, where(from)) : use(hour++, goods.length, where(from)));
    }
  }
  return { events, right: pieces.filter(p => p.place === HOME && !p.gone && !p.left).length, complete };
}

test('random histories: the rest is right, or the result says that it does not know', () => {
  const seen = { right: 0, unknown: 0, asked: 0, noted: 0 };
  const kinds = [{}, { twoSteps: true }, { missing: true }, { silent: true }, { silent: true, missing: true }, { dock: true }, { dock: true, missing: true }, { store: true }, { store: true, missing: true }, { places: false, missing: true }];
  for (const [i, how] of kinds.entries()) {
    for (let seed = 1 + i * 1000; seed <= 400 + i * 1000; seed++) {
      const { events, right, complete } = build(seed, how), { left, asks, out } = run(events), told = out.notices.find(x => x.reason === 'LOT_PLACE_NOT_STATED');
      // Only the same amount at two steps is asked about when nothing is missing.
      if (complete && how.places !== false) assert.deepEqual([...new Set(asks)].filter(x => x !== 'LOT_MAY_BE_COUNTED_TWICE'), [], 'asked, seed ' + seed);
      if (asks.length) seen.asked++;
      else if (left === null) { seen.unknown++; assert.ok(!complete || how.store || how.places === false, 'unknown, seed ' + seed); }
      else if (told && right > left && right <= told.upTo) seen.noted++;
      else { assert.equal(left, right, 'seed ' + seed); seen.right++; }
    }
  }
  assert.ok(seen.right > 3300 && seen.noted > 0 && seen.unknown > 0 && seen.asked > 0, JSON.stringify(seen)); // it does answer
});
