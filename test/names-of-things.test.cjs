'use strict';

// What one name stands for: many cases without a serial number, one pallet in a
// list of amounts, two spellings of one address, a short form that nobody
// declared, and a copy of an event that is not quite equal. Each slip has the
// healthy record beside it, which has to stay without a word.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const kit = name => require(path.join(__dirname, '..', 'kits', 'full', 'epcis', name));
const { history } = kit('history.cjs'), { foldState } = kit('fold.cjs'), { trace, lineageLeadTime } = kit('trace.cjs'), { statusBasis } = kit('basis.cjs');
const { blastRadius } = kit('blast.cjs'), { weightedBlastRadius, judge } = kit('lineage.cjs'), { keyOf } = kit('identity.cjs'), { eventHash } = kit('hash.cjs');
const { lotCooccurrence } = kit('contracts.cjs'), { expectedEventCoverage } = kit('coverage.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', UNREAD = 'https://partner.example.com/context.jsonld';
const GTIN = 'https://id.gs1.org/01/', RAW = GTIN + '09521000000001/10/L1', ITEM = GTIN + '09521234543213', LOT = ITEM + '/10/F1', CASE = GTIN + '19521234543210', K1 = CASE + '/10/K1', K2 = CASE + '/10/K2';
const PALLET = 'https://id.gs1.org/00/095201234567891235', SECOND = 'https://id.gs1.org/00/095212345678901235', CRATE = 'https://id.gs1.org/8003/09520123456788', PRODUCT = GTIN + '09521000000025/21/M';
const [A, B] = ['A', 'B'].map(x => ITEM + '/21/' + x);
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const doc = (eventList, ...maps) => ({ '@context': [CONTEXT, ...maps], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z', epcisBody: { eventList } });
// Events in the order in which they are written, a minute apart.
let n = 0;
const event = (type, more) => ({ type, eventID: id(++n), eventTime: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(), eventTimeZoneOffset: '+00:00', ...more });
const some = (epcClass, quantity) => ({ epcClass, ...(quantity && { quantity }) });
const lists = (list, one, many) => (typeof list[0] === 'object' ? { [many]: list } : { [one]: list });
const make = (input, output) => event('TransformationEvent', { bizStep: 'commissioning', ...lists(input, 'inputEPCList', 'inputQuantityList'), ...lists(output, 'outputEPCList', 'outputQuantityList') });
const pack = (parentID, children, more) => event('AggregationEvent', { action: 'ADD', bizStep: 'packing', parentID, ...lists(children, 'childEPCs', 'childQuantityList'), ...more });
const scan = (bizStep, things, more) => event('ObjectEvent', { action: 'OBSERVE', bizStep, ...lists(things, 'epcList', 'quantityList'), ...more });
const without = ({ eventID, ...rest }) => rest;

const reasons = list => [...new Set((list || []).map(x => x.reason))].sort();
const amounts = r => r.lots.filter(x => x.shipped.length).map(x => [x.id, ...x.shipped.map(q => q.quantity)]);
// What left, and why somebody has to look.
const left = (documents, root = RAW) => { const r = trace(history(documents), root); return [r.shipped, amounts(r), reasons(r.alerts)]; };
const REPORTS = { trace: (d, root) => trace(history(d), root), fold: (d, root) => trace(foldState(d), root), leadTime: lineageLeadTime, basis: (d, root) => statusBasis(d, { root }),
  blast: (d, root) => blastRadius(d, { root }), weighted: (d, root) => weightedBlastRadius(d, { root }), judgment: (d, root) => judge(d, { root }) };
const said = (reason, documents, root = RAW) => Object.fromEntries(Object.entries(REPORTS).map(([name, f]) => {
  const r = f(documents, root);
  assert.equal(r.reviewRequired, r.alerts.length > 0, name);
  return [name, ['alerts', 'notices'].find(list => reasons(r[list]).includes(reason)) ?? null];
}));
const everywhere = (value, unlessAdded = value) => ({ trace: value, fold: value, leadTime: unlessAdded, basis: value, blast: unlessAdded, weighted: value, judgment: value });
const made = () => make([some(RAW, 24)], [some(LOT, 24)]);

const UNSURE = 'CONTAINER_WITHOUT_SERIAL';
test('what was packed into cases without a serial number leaves with them, and the amount is a question', () => {
  const all = [LOT, 24];
  for (const [what, ...events] of [
    ['as an amount', made(), pack(K1, [some(LOT, 24)]), scan('shipping', [some(K1, 2)])],
    ['as a single unit', made(), pack(K1, [some(LOT, 24)]), scan('shipping', [K1])],
    ['as the parent', made(), pack(K1, [some(LOT, 24)]), pack(K1, [some(LOT, 24)], { action: 'OBSERVE', bizStep: 'shipping' })],
    ['on a pallet', made(), pack(K1, [some(LOT, 24)]), pack(PALLET, [some(K1, 2)]), scan('shipping', [PALLET])],
    ['cases in cases', made(), pack(K1, [some(LOT, 24)]), pack(K2, [some(K1, 2)]), scan('shipping', [some(K2, 1)])],
    ['a kind of crate', made(), pack(CRATE, [some(LOT, 24)]), scan('shipping', [some(CRATE, 1)])],
  ]) {
    const [things, lots, alerts] = left([doc(events)]);
    assert.deepEqual([things, lots, alerts.includes(UNSURE)], [[], [all], true], what);
  }
  const units = [make([some(RAW, 2)], [A, B]), pack(CASE, [A, B]), scan('shipping', [some(CASE, 1)])];
  assert.deepEqual(left([doc(units)]), [[A, B], [], [UNSURE]]);
  // A number of its own is no question.
  for (const own of [CASE + '/21/C1', PALLET, 'https://example.com/crate/7', CRATE + 'A1']) {
    assert.deepEqual(left([doc([made(), pack(own, [some(LOT, 24)]), scan('shipping', [own])])]), [[], [all], []], own);
  }
});

test('goods in cases without a serial number are in what was made of the cases', () => {
  const way = rest => [doc([made(), pack(K1, [some(LOT, 24)]), ...rest()])];
  for (const documents of [way(() => [make([some(K1, 2)], [PRODUCT]), scan('shipping', [PRODUCT])]),
    way(() => [pack(PALLET, [some(K1, 2)]), make([PALLET], [PRODUCT]), scan('shipping', [PRODUCT])])]) {
    assert.deepEqual(left(documents), [[PRODUCT], [], [UNSURE]]);
    const [blast, weighted] = [REPORTS.blast(documents, RAW), REPORTS.weighted(documents, RAW)].map(r => r.affected.find(x => x.id === PRODUCT));
    assert.deepEqual([blast.relation, weighted.fraction], ['material', 1]);
  }
  // One of them was used, and the others are as full as before.
  const M2 = PRODUCT + '2';
  assert.deepEqual(left(way(() => [make([some(K1, 1)], [PRODUCT]), make([some(K1, 1)], [M2]), scan('shipping', [PRODUCT, M2])]))[0], [PRODUCT, M2]);
  // Two kinds of cases that are on record inside each other come to an end.
  const round = way(() => [pack(K1, [some(K2, 1)]), pack(K2, [some(K1, 1)]), make([some(K1, 2)], [PRODUCT]), scan('shipping', [some(K2, 1)])]);
  assert.deepEqual(said(UNSURE, round), everywhere('alerts'));
});

test('every report asks about cases without a serial number, when they are about these goods', () => {
  const plant = [made(), pack(K1, [some(LOT, 24)]), scan('shipping', [some(K1, 2)])];
  assert.deepEqual(said(UNSURE, [doc(plant)]), everywhere('alerts'));
  const others = [make([some(GTIN + '09521000000001/10/X', 5)], [some(ITEM + '/10/X', 5)]), pack(K2, [some(ITEM + '/10/X', 5)])];
  assert.deepEqual(said(UNSURE, [doc([made(), scan('shipping', [some(LOT, 24)]), ...others])]), everywhere(null));
});

const AMONG = 'UNIT_IN_LIST_OF_AMOUNTS';
test('a pallet or a serial number in a list of amounts is that one thing', () => {
  const units = make([some(RAW, 2)], [A, B]), packed = pack(PALLET, [A, B]);
  assert.deepEqual(left([doc([units, packed, scan('shipping', [some(PALLET, 1)])])]), [[A, B], [], []]);
  assert.deepEqual(left([doc([units, packed, scan('shipping', [some(PALLET)])])]), [[A, B], [], []]);
  assert.deepEqual(left([doc([units, packed, scan('shipping', [some(PALLET, 3)])])]), [[A, B], [], [AMONG]]);
  assert.deepEqual(left([doc([units, pack(PALLET, [some(A, 1), some(B, 1)]), scan('shipping', [PALLET])])]), [[A, B], [], []]);
  assert.deepEqual(left([doc([units, packed, make([some(PALLET, 1)], [PRODUCT]), scan('shipping', [PRODUCT])])]), [[PRODUCT], [], []]);
  // In both lists of one event it is still one.
  const both = { ...scan('shipping', [A]), quantityList: [some(A, 1)] };
  assert.deepEqual(left([doc([units, both])])[0], [A]);
  assert.deepEqual(said(AMONG, [doc([units, packed, scan('shipping', [some(PALLET, 1)])])]), { ...everywhere('notices'), leadTime: null });
});

test('five empty crates of a kind are an amount, and one in a list of units is asked about', () => {
  const units = make([some(RAW, 1)], [A]);
  assert.deepEqual(left([doc([units, scan('shipping', [A]), scan('shipping', [some(CRATE, 5)])])]), [[A], [], []]);
  assert.ok(left([doc([units, scan('shipping', [CRATE])])])[2].includes('NO_KNOWN_CONTENTS'));
  const { alerts } = trace(history([doc([units, make([CRATE], [PRODUCT])])]), RAW);
  assert.ok(reasons(alerts).includes('UNKNOWN_INPUT_CONTENTS'));
});

const PART = 'https://example.com/part/', MACHINE = 'https://example.com/machine/M1';
const two = (a, b) => [doc([make([some(RAW, 1)], [a])]), doc([make([b], [MACHINE]), scan('shipping', [MACHINE])])];
test('two spellings of one address are one thing in every report', () => {
  for (const [what, a, b, plain] of [
    ['letters outside ASCII', PART + '\uBD80\uD488', PART + '%EB%B6%80%ED%92%88', PART + '\uBD80\uD488'],
    ['half of them encoded', PART + '\uBD80%ed%92%88', PART + '%EB%B6%80\uD488', PART + '\uBD80\uD488'],
    ['a sign of four bytes', PART + '\u{1F527}', PART + '%F0%9F%94%A7', PART + '\u{1F527}'],
    ['hex digits', PART + 'A%2f1', PART + 'A%2F1', PART + 'A%2F1'],
    ['letters that need no encoding', PART + '%41%2D%31%5F%2E%7E', PART + 'A-1_.~', PART + 'A-1_.~'],
    ['signs that RFC 3986 does not know', PART + 'a|b', PART + 'a%7Cb', PART + 'a|b'],
    ['scheme and host', 'HTTPS://Example.COM/part/1', PART + '1', PART + '1'],
    ['a UUID', 'urn:uuid:4F1C0000-0000-4000-8000-00000000000A', 'URN:UUID:4f1c0000-0000-4000-8000-00000000000a', 'urn:uuid:4f1c0000-0000-4000-8000-00000000000a'],
    ['the name space of a URN', 'URN:Example:Part:1', 'urn:example:Part:1', 'urn:example:Part:1'],
    ['a sign that nobody sees', PART + 'a\u200Bb', PART + 'a%e2%80%8bb', PART + 'a%E2%80%8Bb'],
  ]) {
    assert.deepEqual([keyOf(a), keyOf(b)], [plain, plain], what);
    for (const documents of [two(a, b), two(b, a)]) {
      assert.deepEqual(left(documents), [[MACHINE], [], []], what);
      assert.deepEqual(blastRadius(documents, { root: RAW }).affected.map(x => x.id), [plain, MACHINE], what);
      assert.deepEqual([blastRadius(documents, { root: a }), blastRadius(documents, { root: b })].map(r => r.affected.map(x => x.id)), [[MACHINE], [MACHINE]], what);
    }
  }
  // An exclusion may be written in either way as well.
  assert.deepEqual([PART + '%EB%B6%80', PART + '\uBD80'].map(x => blastRadius(two(PART + '\uBD80\uD488', PART + '\uBD80\uD488'), { root: RAW, exclude: [x] }).affected.length), [0, 0]);
});

test('what is another address stays another thing', () => {
  for (const [a, b] of [['A%2F1', 'A/1'], ['A%3F1', 'A?1'], ['a%231', 'a#1'], ['%2541', 'A'], ['%2541', '%41'], ['a', 'A'], ['%EB%B6', '\uBD80'], ['%EB%B6', '%EB%B7'], ['%C1%81', 'A'], ['%C0%AF', '/'], ['%ED%A0%80', '%ED%A0%81'], ['a%20b', 'ab']]) {
    assert.notEqual(keyOf(PART + a), keyOf(PART + b), a + ' ' + b);
    assert.deepEqual(left(two(PART + a, PART + b))[0], [], a + ' ' + b);
  }
  // Nor does a broken encoding, a user name or a port get another text.
  // A full stop alone would lead to another folder.
  for (const same of ['%EB%B6', '%80', '%C1%81', '%ED%A0%80', '%2541', '%2F', '%20', 'a+b', '%2E', '%2E%2E/x', '.%2E?y', 'a/%2E/b']) assert.equal(keyOf(PART + same), PART + same);
  assert.equal(keyOf('https://User@Example.COM:8443/A?B=C#D'), 'https://User@example.com:8443/A?B=C#D');
  assert.equal(keyOf('acme:Drum:7'), 'acme:Drum:7');
  assert.equal(keyOf('urn:epc:id:gid:95100.12.7'), 'urn:epc:id:gid:95100.12.7');
});

test('an event keeps the text of its author, and its hash is made from that text', () => {
  const [plain, encoded] = ['\uBD80\uD488', '%EB%B6%80%ED%92%88'].map(x => scan('storing', [PART + x], { eventTime: '2026-12-01T00:00:00Z' }));
  assert.notEqual(eventHash(without(plain), {}).eventID, eventHash(without(encoded), {}).eventID);
  assert.deepEqual(history([doc([encoded])]).raw[0].epcList, [PART + '%EB%B6%80%ED%92%88']);
  // One eventID, or none, with the two spellings in two files: one event.
  for (const f of [x => x, without]) {
    const h = history([doc([f(plain)]), doc([f({ ...encoded, eventID: plain.eventID })])]);
    assert.deepEqual([h.effective.length, h.alerts], [1, []]);
  }
});

const SHORT = 'IDENTIFIER_PREFIX_NOT_READ', GUESS = 'IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT';
test('a short form that nobody declared is asked about when the input has an address with the same ending', () => {
  const PUMP = 'https://example.com/id/pump1', plant = [make([some(RAW, 1)], [PUMP]), make(['ext:pump1'], [MACHINE]), scan('shipping', [MACHINE])], [first, ...rest] = plant;
  for (const documents of [[doc(plant)], [doc([first]), doc(rest)], [doc(rest), doc([first])]]) assert.deepEqual(said(SHORT, documents), everywhere('alerts'));
  const { alerts: [{ examples, count }] } = history([doc([first]), doc(rest)]);
  assert.deepEqual([count, examples], [1, [{ document: 1, path: 'eventList[0].inputEPCList[0]', other: PUMP, eventID: rest[0].eventID }]]);
  // Another address for the prefix, from a file that has nothing to do with it.
  const partner = doc([scan('storing', [GTIN + '09521000000025/21/Q'])], { ext: 'https://other.example.com/' });
  assert.deepEqual(said(GUESS, [doc([first]), doc(rest), partner]), everywhere('alerts'));
  // Every way in which an address can go on, and a number that is written as a URN or as a Digital Link.
  const asks = (full, short) => reasons(history([doc([make([some(RAW, 1)], [full]), make([short], [MACHINE])])]).alerts);
  for (const [full, short] of [['https://example.com/a#p1', 'x:p1'], ['urn:example:p1', 'x:p1'], ['https://example.com/a?id=p1', 'x:p1'], ['https://example.com/a/b/p1', 'x:b/p1'], ['https://example.com/a/%EB%B6%80', 'x:\uBD80'],
    ['urn:epc:id:sgtin:9521234.054321.A', 'sgtin:9521234.054321.A'], ['urn:epc:id:sgtin:9521234.054321.A', 'gs:01/09521234543213/21/A'], ['https://example.com/id/01/09521234543213/21/A', 'x:id/01/09521234543213/21/A'],
    ['https://example.com/id/01/09521234543213/21/A', 'x:01/09521234543213/21/A']]) assert.deepEqual(asks(full, short), [SHORT], full + ' ' + short);
  for (const [full, short] of [['https://example.com/a/xp1', 'x:p1'], ['https://example.com/a/p1/b', 'x:p1'], ['https://example.com/a/P1', 'x:p1'], ['https://example.com/a/p1', 'x://p1'], ['https://example.com/a/p1', 'tag:p1'], ['y:p1', 'x:p1']]) {
    assert.deepEqual(asks(full, short), [], full + ' ' + short);
  }
});

test('names of a scheme of one\'s own are no question', () => {
  const own = [make([some(RAW, 1)], ['acme:drum:7']), make(['acme:drum:7'], [MACHINE]), scan('shipping', [MACHINE])];
  assert.deepEqual(left([doc(own)]), [[MACHINE], [], []]);
  assert.deepEqual([history([doc(own)]).alerts, history([doc(own)]).notices], [[], []]);
  // A company counts its totes, and a serial number or a lot of a GS1 number is the same digit.
  for (const unit of [ITEM + '/21/7', ITEM + '/10/L/21/7', 'https://example.com/01/09521234543213/21/7', 'urn:epc:id:sgtin:9521234.054321.7', 'urn:epc:id:sgtin:9521234.054321.a:7', 'urn:epc:id:sgtin:9521234.054321.a=7']) {
    assert.deepEqual(left([doc([make([some(RAW, 1)], [unit]), pack('tote:7', [unit]), scan('shipping', ['tote:7'])])]), [[keyOf(unit)], [], []], unit);
  }
  // An order, a place and an event are not other names of a serial number.
  const beside = scan('shipping', [ITEM + '/21/4711'], { bizTransactionList: [{ type: 'po', bizTransaction: 'po:4711' }], readPoint: { id: 'dock:4711' }, eventID: 'evt:4711' });
  assert.deepEqual(history([doc([beside])]).alerts, []);
  const order = bizTransaction => scan('shipping', [A], { bizTransactionList: [{ type: 'po', bizTransaction }] });
  assert.deepEqual(reasons(history([doc([order('po:4711'), order('https://example.com/orders/4711')])]).alerts), [SHORT]);
});

test('an order number or a customer is no question about goods', () => {
  const lines = { bizTransactionList: [{ type: 'po', bizTransaction: 'po:4711' }], sourceList: [{ type: 'owning_party', source: 'cust:1' }], destinationList: [{ type: 'owning_party', destination: 'cust:77' }] };
  const sold = event('TransactionEvent', { action: 'ADD', epcList: [A], bizTransactionList: lines.bizTransactionList });
  const plant = (more, ...events) => [doc([make([some(RAW, 1)], [A]), scan('shipping', [A], more), ...events], UNREAD)];
  assert.deepEqual(said(SHORT, plant(lines)), everywhere(null));
  assert.deepEqual(reasons(history(plant(lines)).alerts), ['CONTEXT_NOT_READ', SHORT]);
  // Unless the event is about the order, or the name is one of a thing or a place.
  assert.deepEqual(said(SHORT, plant({}, sold)), everywhere('alerts'));
  assert.deepEqual(said(SHORT, plant({ readPoint: { id: 'site:1' } })), everywhere('alerts'));
  assert.deepEqual(said(SHORT, plant({}, scan('storing', ['x:9']))), everywhere('alerts'));
  // The same for a prefix that another document explains.
  const told = (more, ...events) => [doc([make([some(RAW, 1)], [A]), scan('shipping', [A], more), ...events]), doc([scan('storing', [PRODUCT])], { po: 'https://example.com/po/', cust: 'https://example.com/customer/' })];
  assert.deepEqual([said(GUESS, told(lines)), said(GUESS, told({}, sold))], [everywhere(null), everywhere('alerts')]);
  // One report counts who sent the goods.
  for (const documents of [plant(lines), told(lines)]) assert.ok(lotCooccurrence(documents, {}).disclosure.warnings.some(x => [SHORT, GUESS].includes(x.code)));
});

const COPY = 'POSSIBLE_COPY_OF_EVENT';
const nine = more => { const events = [make([some(RAW, 9)], [some(LOT, 9)]), scan('shipping', [some(LOT, 4)])]; return [doc(events), doc([{ ...without(events[1]), ...more }])]; };
test('an amount in two events that are nearly equal is counted twice, and somebody is asked', () => {
  const DOCK = { readPoint: { id: 'https://example.com/dock/1' } };
  for (const [field, more] of Object.entries({ eventTimeZoneOffset: { eventTimeZoneOffset: '+09:00' }, readPoint: DOCK, disposition: { disposition: 'in_transit' }, 'ext:note': { 'ext:note': 'x' } })) {
    const documents = nine(more);
    documents[1]['@context'].push({ ext: 'https://example.com/vocab/' });
    assert.deepEqual(left(documents), [[], [[LOT, 8]], [COPY]], field);
    const { alerts: [{ examples: [example], count }] } = history(documents);
    assert.deepEqual([count, example.document, example.path, example.otherEventID, example.field], [1, 1, 'eventList[0]', documents[0].epcisBody.eventList[1].eventID, field]);
    assert.match(example.eventID, /^urn:epcis-cbv:event-hash:/);
  }
  // Without any eventID one of the two is named, and with three each further one.
  const same = without(scan('shipping', [some(LOT, 2)])), offset = { eventTimeZoneOffset: '+09:00' }, start = make([some(RAW, 9)], [some(LOT, 9)]);
  const counts = (...events) => history([doc([start, ...events])]).alerts.map(x => [x.reason, x.count]);
  assert.deepEqual([counts(same, { ...same, ...offset }), counts(same, { ...same, ...offset }, { ...same, ...DOCK })], [[[COPY, 1]], [[COPY, 2]]]);
  assert.deepEqual([said(COPY, nine(offset)), said(COPY, nine(offset), ITEM + '/10/OTHER')].map(x => x.trace), ['alerts', null]);
  const run = make([some(RAW, 9)], [some(LOT, 9)]);
  assert.deepEqual(said(COPY, [doc([run]), doc([{ ...without(run), ...offset }])]), everywhere('alerts', 'notices'));
});

test('two events that say that they are two are no question', () => {
  const quiet = (documents, amount) => { const [, lots, alerts] = left(documents); assert.deepEqual([lots, alerts], [[[LOT, amount]], []]); };
  quiet(nine({}), 4);
  quiet(nine({ quantityList: [some(LOT, 5)] }), 9);
  quiet(nine({ eventTime: '2026-12-01T20:00:00Z' }), 8);
  quiet(nine({ eventID: id(900), eventTimeZoneOffset: '+09:00' }), 8);
  // Two steps of one way out have an alert of their own.
  assert.deepEqual(left(nine({ bizStep: 'departing' })), [[], [[LOT, 8]], ['LOT_MAY_BE_COUNTED_TWICE']]);
  // One unit does one thing at a time, so nothing is counted twice.
  const birth = make([some(RAW, 9)], [A]), unit = scan('shipping', [A]);
  assert.deepEqual(left([doc([birth, unit]), doc([{ ...without(unit), eventTimeZoneOffset: '+09:00' }])]), [[A], [], []]);
  // Two pallets, two processes and two orders at one moment.
  const moment = { eventTime: '2026-12-02T00:00:00Z' }, half = [some(LOT, 4)];
  const alerts = (...events) => history([doc([make([some(RAW, 9)], [some(LOT, 9)]), ...events.map(e => ({ ...without(e), ...moment }))])]).alerts.map(x => x.reason);
  assert.deepEqual(alerts(pack(PALLET, half), pack(SECOND, half)), []);
  assert.deepEqual(alerts(...[1, 2].map(x => ({ ...make([some(RAW, 1)], half), transformationID: id(800 + x) }))), []);
  const order = x => event('TransactionEvent', { action: 'ADD', quantityList: half, bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.com/po/' + x }] });
  assert.deepEqual([alerts(order(1), order(2)), alerts(order(1), { ...order(1), disposition: 'in_transit' })], [[], [COPY]]);
  // The first one was declared wrong and written again without an ID.
  const start = make([some(RAW, 9)], [some(LOT, 9)]), base = scan('shipping', half), gone = { ...base, errorDeclaration: { declarationTime: '2026-12-03T00:00:00Z', reason: 'incorrect_data' } };
  const again = [doc([start, base, gone]), doc([{ ...without(base), eventTimeZoneOffset: '+09:00' }])];
  quiet(again, 4);
  // Before that was known, both counted.
  const recorded = again.map(d => ({ ...d, epcisBody: { eventList: d.epcisBody.eventList.map(e => ({ ...e, recordTime: e.errorDeclaration ? '2026-12-03T00:00:00Z' : e.eventTime })) } }));
  const asOf = recordTime => reasons(foldState(recorded, { recordTime }).alerts);
  assert.deepEqual([asOf('2026-12-02T12:00:00Z'), asOf('2026-12-04T00:00:00Z')], [[COPY], []]);
});

test('the time of events without an ID is compared to the millisecond, and the text says so', () => {
  const base = without(scan('shipping', [some(LOT, 4)])), close = ['1001', '1004'].map(x => ({ ...base, eventTime: '2026-12-01T09:00:00.' + x + 'Z' }));
  const one = history([doc(close)]), copies = history(close.map(e => doc([e])));
  assert.deepEqual([one.effective.length, copies.effective.length], [1, 1]);
  assert.match(one.alerts[0].detail, /compared to the millisecond/);
  assert.match(copies.notices.find(x => x.reason === 'DUPLICATE_EVENT').detail, /to the millisecond/);
  // With an ID the finer time stays.
  assert.equal(history([doc(close.map((e, i) => ({ ...e, eventID: id(700 + i) })))]).effective.length, 2);
});

test('the coverage command does not count a copy as one more event', () => {
  const base = scan('shipping', [some(LOT, 4)]), copy = { ...without(base), eventTimeZoneOffset: '+09:00' };
  const cover = (events, expectedCount, more = {}) => {
    const sources = events.map((_, i) => ({ id: 's' + i, plant: 'P' + (more.plants ? i : 1), documentIndex: i }));
    const { verdict, scopes: [{ observed, incompleteReasons }] } = expectedEventCoverage({ schema: 'epcis-coverage-manifest/v1', sources, ...more.manifest,
      expected: [{ id: 'one', plant: sources[0].plant, lot: more.lot || LOT, eventType: 'ObjectEvent', bizStep: 'shipping', window: { ge: '2026-12-01T00:00:00Z', lt: '2026-12-02T00:00:00Z' }, expectedCount }] }, events.map(list => doc(list)));
    return [verdict, observed, incompleteReasons];
  };
  assert.deepEqual(cover([[base], [copy]], 2), ['incomplete', 2, ['equal_events_without_id']]);
  assert.deepEqual(cover([[base], [copy]], 1), ['incomplete', 2, ['equal_events_without_id']]);
  assert.deepEqual(cover([[base], [copy]], 1, { plants: true }), ['pass', 1, []]);
  assert.deepEqual(cover([[base], [{ ...copy, eventID: id(901) }]], 2), ['pass', 2, []]);
  // Events are counted here, so a copy matters for single units as well.
  const unit = scan('shipping', [A]);
  assert.deepEqual(cover([[unit], [{ ...without(unit), eventTimeZoneOffset: '+09:00' }]], 2, { lot: A }), ['incomplete', 2, ['equal_events_without_id']]);
  // What was recorded later is not known yet.
  const at = (e, recordTime) => ({ ...e, recordTime }), manifest = { asOfRecordTime: '2026-12-02T00:00:00Z' };
  assert.deepEqual(cover([[at(copy, '2026-12-01T12:00:00Z')], [at(base, '2026-12-05T00:00:00Z')]], 1, { manifest }), ['pass', 1, []]);
  // A name that nobody can read for sure leaves the count open.
  const short = scan('shipping', [some('gs:01/09521234543213/10/F1', 4)]);
  assert.deepEqual(cover([[base], [short]], 2), ['incomplete', 1, ['identifier_not_read']]);
});
