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
function build(seed, { dock = false, missing = false, places = true }) {
  let s = (seed * 2654435761) >>> 0 || 1, hour = 1, pallets = 1;
  const rnd = k => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s % k; }, chance = p => rnd(1000) < p * 1000, pick = list => list[rnd(list.length)];
  const events = [], pieces = [], story = [], all = [HOME, SECOND, A, B, SHOP], where = (place, moves) => (!places ? null : dock && moves && place === HOME ? DOCK : place);
  const loose = place => pieces.filter(p => p.place === place && !p.pallet && !p.gone).sort((a, b) => b.left - a.left);
  const taken = (place, goods) => {
    if (place !== HOME) return;
    const others = pieces.filter(p => p.place === HOME && !p.gone && p.left && !goods.includes(p));
    for (const p of goods.filter(x => !x.left).slice(0, others.length)) { others.pop().left = 0; p.left = 1; }
  };
  const start = 6 + rnd(30);
  events.push(made(start, where(HOME), hour++));
  for (let i = 0; i < start; i++) pieces.push({ place: HOME, pallet: null, gone: false, left: 0 });
  for (let i = 3 + rnd(8); i > 0; i--) {
    const from = pick(chance(0.45) ? [HOME] : all), here = loose(from), stacked = [...new Set(pieces.filter(p => p.place === from && p.pallet && !p.gone).map(p => p.pallet))], what = rnd(100), some = () => here.slice(0, 1 + rnd(here.length));
    const finish = (goods, event) => { taken(from, goods); for (const p of goods) p.gone = true; events.push(event); };
    if (what < 14 && here.length) {
      const id = pallet(++pallets), goods = some();
      for (const p of goods) p.pallet = id;
      events.push(pack(hour++, id, goods.length, where(from)));
    } else if (what < 55 && (places || from === HOME) && here.length + stacked.length) {
      const to = pick(all.filter(x => x !== from)), id = stacked.length && (!here.length || chance(0.6)) ? pick(stacked) : null, goods = id ? pieces.filter(p => p.pallet === id && !p.gone) : some();
      taken(from, goods);
      events.push(scan(hour++, pick(['shipping', 'shipping', 'departing']), id || goods.length, where(from, true)));
      if (to === HOME || !missing || chance(0.4)) events.push(get(hour++, id || goods.length, where(to, true))); else story.push('an arrival is missing');
      for (const p of goods) Object.assign(p, { place: to, left: 1 });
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
  return { events, right: pieces.filter(p => p.place === HOME && !p.gone && !p.left).length, complete: !story.length };
}

test('random histories: the rest is right, or the result says that it does not know', () => {
  const seen = { right: 0, unknown: 0, asked: 0, noted: 0 };
  for (const [i, how] of [{}, { missing: true }, { dock: true }, { dock: true, missing: true }, { places: false, missing: true }].entries()) {
    for (let seed = 1 + i * 1000; seed <= 400 + i * 1000; seed++) {
      const { events, right, complete } = build(seed, how), { left, asks, out } = run(events), told = out.notices.find(x => x.reason === 'LOT_PLACE_NOT_STATED');
      // Only the same amount at two steps is asked about when nothing is missing.
      if (complete && how.places !== false) assert.deepEqual([...new Set(asks)].filter(x => x !== 'LOT_MAY_BE_COUNTED_TWICE'), [], 'asked, seed ' + seed);
      if (asks.length) seen.asked++;
      else if (left === null) { seen.unknown++; assert.ok(!complete || how.places === false, 'unknown, seed ' + seed); }
      else if (told && right > left && right <= told.upTo) seen.noted++;
      else { assert.equal(left, right, 'seed ' + seed); seen.right++; }
    }
  }
  assert.ok(seen.right > 1600 && seen.noted > 0 && seen.unknown > 0 && seen.asked > 0, JSON.stringify(seen)); // it does answer
});
