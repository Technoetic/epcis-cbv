'use strict';

// What contracts expectedEventCoverage counts when documents and manifest spell
// one thing in different ways, leave out eventID, or hold something that this
// tool cannot read. An event that is there must not be reported as missing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { expectedEventCoverage } = require('../kits/full/epcis/coverage.cjs');
const { PINNED } = require('../kits/full/epcis/profile.cjs');

const T = '2026-12-26T10:00:00Z', NOON = '2026-12-26T12:00:00Z';
const ITEM = 'https://id.gs1.org/01/09521321321014', LOT = ITEM + '/10/L1', URN = 'urn:epc:class:lgtin:9521321.032101.L1';
const SHOP = 'https://shop.example.com/01/', OWN = SHOP + '09521321321014/batch/';
const UNREAD = 'https://example.com/other-context.jsonld';
const UUID = 'urn:uuid:aaaaaaaa-0000-4000-8000-000000000001';

const ext = path => ({ ext: 'https://example.com/' + path });
const goods = epcClass => ({ quantityList: [{ epcClass, quantity: 5 }] }), CERT = n => ({ certificationInfo: 'https://example.com/certificate/' + n });
// An event of the lot that was shipped at ten. null instead of a number leaves out eventID.
const event = (n, more = {}) => JSON.parse(JSON.stringify({ type: 'ObjectEvent', eventID: n === null ? undefined : 'https://example.com/e/' + n, action: 'OBSERVE',
  bizStep: 'shipping', eventTime: T, eventTimeZoneOffset: '+00:00', ...goods(LOT), ...more }));
const doc = (context, ...eventList) => ({ '@context': [PINNED, ...context], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: NOON, epcisBody: { eventList } });
const plain = (...events) => doc([], ...events);
const scope = more => ({ id: 's', plant: 'p', lot: LOT, eventType: 'ObjectEvent', bizStep: 'shipping',
  window: { ge: '2026-12-26T09:00:00Z', lt: '2026-12-26T11:00:00Z' }, expectedCount: 1, ...more });

function audit(documents, more, manifest = {}) {
  return expectedEventCoverage({ schema: 'epcis-coverage-manifest/v1', expected: [scope(more)],
    sources: documents.map((_, i) => ({ id: 'f' + i, plant: 'p', documentIndex: i })), ...manifest }, documents);
}
// verdict, events counted, and why the scope is not settled
function answer(documents, more, manifest) {
  const { verdict, scopes: [s] } = audit(documents, more, manifest);
  return [verdict, s.observed, ...s.incompleteReasons].join(' ');
}
function table(rows) {
  const wrong = rows.map(([name, want, ...input]) => [name, want, answer(...input)]).filter(([, want, got]) => got !== want);
  assert.deepEqual(wrong, []);
}

test('a lot, a step and an ID count in every spelling', () => table([
  ['lot as an EPC URN in the document', 'pass 1', [plain(event(1, goods(URN)))]],
  ['lot as an EPC URN in the manifest', 'pass 1', [plain(event(1))], { lot: URN }],
  ['lot on the domain of the company', 'pass 1', [plain(event(1, goods('https://shop.example.com/01/09521321321014/10/L1?17=271231')))]],
  ['lot with a prefix of the document', 'pass 1', [doc([ext('lot/')], event(1, goods('ext:7')))], { lot: 'https://example.com/lot/7' }],
  ['lot with a prefix of the document in the manifest', 'pass 1', [doc([ext('lot/')], event(1, goods('https://example.com/lot/7')))], { lot: 'ext:7' }],
  ['lot in a list of units', 'pass 1', [plain(event(1, { quantityList: undefined, epcList: [LOT] }))]],
  ['another lot', 'fail 0', [plain(event(1, goods(ITEM + '/10/L2')))]],
  ['a unit of the lot is not the lot', 'fail 0', [plain(event(1, { quantityList: undefined, epcList: [LOT + '/21/S1'] }))]],
  ['step with the prefix of GS1', 'pass 1', [plain(event(1, { bizStep: 'cbv:BizStep-shipping' }))]],
  ['step as an address', 'pass 1', [plain(event(1, { bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping' }))]],
  ['step of the company', 'pass 1', [doc([ext('voc/')], event(1, { bizStep: 'ext:weigh' }))], { bizStep: 'https://example.com/voc/weigh' }],
  ['step of the company with its prefix in the manifest', 'pass 1', [doc([ext('voc/')], event(1, { bizStep: 'ext:weigh' }))], { bizStep: 'ext:weigh' }],
  ['one UUID in capitals and in small letters', 'pass 1', [plain(event(1, { eventID: UUID.toUpperCase().replace('URN:UUID', 'urn:uuid') })), plain(event(1, { eventID: UUID }))]],
  ['one ID in two spellings of the content', 'pass 1', [plain(event(1)), plain(event(1, { bizStep: 'cbv:BizStep-shipping', ...goods(URN) }))]],
  ['record time and cutoff in one microsecond', 'pass 1', [plain(event(1, { recordTime: '2026-12-26T10:00:01.1234567Z' }))], {}, { asOfRecordTime: '2026-12-26T10:00:01.123456Z' }],
]));

test('events without eventID are counted by their content', () => {
  table([
    ['one event', 'pass 1', [plain(event(null))]],
    ['two different events', 'pass 2', [plain(event(null), event(null, { eventTime: '2026-12-26T10:10:00Z' }))], { expectedCount: 2 }],
    ['the same event in two files', 'pass 1', [plain(event(null)), plain(event(null))]],
    ['with an ID in one file and without in the other', 'pass 1', [plain(event(1)), plain(event(null))]],
    ['two equal events in one file', 'incomplete 1 equal_events_without_id', [plain(event(null), event(null))], { expectedCount: 2 }],
    // At least one of them happened.
    ['two equal events where none is expected', 'fail 1 equal_events_without_id', [plain(event(null), event(null))], { expectedCount: 0 }],
    // It may repeat one of the two, so nobody can say that it is too much.
    ['the same as two events with an ID', 'incomplete 3 equal_events_without_id', [plain(event(1), event(2)), plain(event(null))], { expectedCount: 2 }],
    ['the second copy came after the cutoff', 'pass 1', [plain(event(null, { recordTime: T }), event(null, { recordTime: NOON }))], {}, { asOfRecordTime: '2026-12-26T11:00:00Z' }],
    // Two real events may differ only in something that the hash does not tell apart.
    ['another certificate in another file', 'incomplete 1 equal_events_without_id', [plain(event(null, CERT(1))), plain(event(null, CERT(2)))], { expectedCount: 2 }],
    ['another certificate, and an ID in one of the files', 'incomplete 1 equal_events_without_id', [plain(event(1, CERT(1))), plain(event(null, CERT(2)))]],
    ['pallet 01 and pallet 1 in two files', 'incomplete 1 equal_events_without_id', [doc([ext('voc/')], event(null, { 'ext:pallet': '01' })), doc([ext('voc/')], event(null, { 'ext:pallet': '1' }))], { expectedCount: 2 }],
    ['the certificate got lost in the other file', 'pass 1', [plain(event(null, CERT(1))), plain(event(null))]],
    ['another certificate for one unit, which does one thing at a time', 'pass 1', [1, 2].map(n => plain(event(null, { ...CERT(n), quantityList: undefined, epcList: [ITEM + '/21/S1'] }))), { lot: ITEM + '/21/S1' }],
    ['another certificate that came after the cutoff', 'pass 1', [plain(event(null, { ...CERT(1), recordTime: T })), plain(event(null, { ...CERT(2), recordTime: NOON }))], {}, { asOfRecordTime: '2026-12-26T11:00:00Z' }],
  ]);
  const { scopes: [s] } = audit([plain(event(1)), plain(event(null))]);
  assert.deepEqual([s.replayed, s.observedSources], [1, ['f0', 'f1']]);
});

test('copies that say two things are not counted as one', () => {
  const other = [{ id: 'a', plant: 'p', documentIndex: 0 }, { id: 'b', plant: 'q', documentIndex: 1 }];
  const mixed = 'fail 0 ambiguous_event_identity_or_origin';
  table([
    ['two amounts', mixed, [plain(event(1)), plain(event(1, { quantityList: [{ epcClass: LOT, quantity: 6 }] }))]],
    // The Event Hash reads both as lot 1.
    ['lot 01 and lot 1', mixed, [plain(event(1, goods(ITEM + '/10/01'))), plain(event(1, goods(ITEM + '/10/1')))], { lot: ITEM + '/10/01' }],
    ['two plants', mixed, [plain(event(1)), plain(event(1))], {}, { sources: other }],
    ['one text with a prefix that has two addresses', mixed, [doc([ext('a/')], event(1, { 'ext:n': 1 })), doc([ext('b/')], event(1, { 'ext:n': 1 }))]],
  ]);
  // Such a prefix is no reason to refuse the documents.
  assert.equal(answer([doc([ext('a/')], event(1, { 'ext:n': 1 })), doc([ext('b/')], event(2, { 'ext:n': 1 }))], { expectedCount: 2 }), 'pass 2');
});

test('what could not be read is not reported as missing', () => {
  const unread = 'identifier_not_read';
  table([
    ['prefix from a context that is not read', 'incomplete 0 ' + unread, [doc([UNREAD], event(1, goods('foo:7')))]],
    ['wrong check digit', 'incomplete 0 ' + unread, [plain(event(1, goods(SHOP + '09521321321013/10/L1')))]],
    ['such an event beside the lot', 'incomplete 1 ' + unread, [doc([UNREAD], event(1), event(2, goods('foo:7')))]],
    ['the lot and something unread in one event', 'pass 1', [doc([UNREAD], event(1, { epcList: ['foo:7'] }))]],
    ['in another hour', 'pass 1', [doc([UNREAD], event(1), event(2, { eventTime: NOON, ...goods('foo:7') }))]],
    ['at another step', 'pass 1', [doc([UNREAD], event(1), event(2, { bizStep: 'receiving', ...goods('foo:7') }))]],
    ['somewhere else in the event', 'fail 0', [doc([UNREAD], event(1, { readPoint: { id: 'foo:7' }, ...goods(ITEM + '/10/L2') }))]],
    ['after the cutoff', 'pass 1', [doc([UNREAD], event(1, { recordTime: T }), event(2, { recordTime: NOON, ...goods('foo:7') }))], {}, { asOfRecordTime: '2026-12-26T11:00:00Z' }],
    ['in a declaration without its original', 'incomplete 0 ' + unread, [doc([UNREAD], event(1, { errorDeclaration: { declarationTime: NOON }, ...goods('foo:7') }))]],
    ['a prefix that only the other file declares', 'incomplete 2 ' + unread, [doc([ext('lot/')], event(1, goods('ext:7'))), plain(event(2, goods('ext:7')))],
      { lot: 'https://example.com/lot/7', expectedCount: 2 }],
    // One of the two is a guess, so nobody can say that it is too much.
    ['the same with one expected', 'incomplete 2 ' + unread, [doc([ext('lot/')], event(1, goods('ext:7'))), plain(event(2, goods('ext:7')))],
      { lot: 'https://example.com/lot/7' }],
    ['a field beside eventList', 'incomplete 1 field_not_read', [{ ...doc([ext('voc/')]), epcisBody: { eventList: [event(1)], 'ext:more': 1 } }]],
  ]);
  const { sources, scopes: [s] } = audit([doc([UNREAD], event(1, goods('foo:7')))]);
  assert.deepEqual([s.status, s.missing, s.coverage, s.identifiersNotRead], ['not_known', null, null, 1]);
  assert.deepEqual([sources[0].records, sources[0].unreadFields], [1, 0]);
});

test('names of the company behind a GS1 key are compared as text', () => table([
  ['the same name', 'pass 1', [plain(event(1, goods(OWN + 'A')))], { lot: OWN + 'A' }],
  ['another name of the company', 'pass 1', [plain(event(1, goods(OWN + 'A')), event(2, goods(OWN + 'B')))], { lot: OWN + 'A' }],
  ['a GS1 lot is asked for', 'incomplete 0 identifier_not_read', [plain(event(1, goods(OWN + 'A')))]],
  ['an address without any GS1 number', 'fail 0', [plain(event(1, goods('https://shop.example.com/tea/7')))]],
  ['the lot of the manifest has a wrong check digit', 'incomplete 0 lot_of_scope_not_read', [plain(event(1))], { lot: SHOP + '09521321321013/10/L1' }],
]));

test('a step with a prefix that nobody explains', () => {
  const weigh = { bizStep: 'https://example.com/voc/weigh' }, step = 'unknown_business_step';
  table([
    ['a step of the company is asked for', 'incomplete 0 ' + step, [doc([UNREAD], event(1, { bizStep: 'foo:weigh' }))], weigh],
    // An own prefix cannot stand for the terms of CBV, so this is another step.
    ['a step of CBV is asked for', 'pass 1', [doc([UNREAD], event(1), event(2, { bizStep: 'foo:shipping' }))]],
    ['no other context, so it is an address as it is', 'fail 0', [plain(event(1, { bizStep: 'foo:weigh' }))], weigh],
    ['only the other file declares it', 'incomplete 2 ' + step, [doc([ext('voc/')], event(1, { bizStep: 'ext:weigh' })), plain(event(2, { bizStep: 'ext:weigh' }))], weigh],
  ]);
});

test('a document that was refused says where and why', () => {
  const { sources, verdict } = audit([plain(event(1, { action: 'LOOK' }))]);
  assert.equal(verdict, 'incomplete');
  assert.deepEqual([sources[0].reason, sources[0].code, sources[0].path], ['document_not_valid_in_local_profile', 'InvalidInput', 'eventList[0].action']);
});

test('one lot in two spellings is one criterion', () => {
  const both = [scope(), scope({ id: 't', lot: URN })];
  assert.throws(() => audit([plain(event(1))], {}, { expected: both }), /overlapping scopes of the same criterion/);
});

test('256 scopes over 50,000 events are counted within seconds', () => {
  const at = n => new Date(Date.parse(T) + n * 1000).toISOString(), lot = n => ITEM + '/10/L' + n % 256;
  const documents = Array.from({ length: 5 }, (_, d) => ({ '@context': [PINNED], type: 'EPCISQueryDocument', schemaVersion: '2.0', creationDate: NOON,
    epcisBody: { queryResults: { queryName: 'all', resultsBody: { eventList: Array.from({ length: 10000 }, (__, i) => event(d * 10000 + i, { eventTime: at(i % 3000), ...goods(lot(i)) })) } } } }));
  const expected = Array.from({ length: 256 }, (_, n) => scope({ id: 's' + n, lot: lot(n), expectedCount: 5 * Math.ceil((10000 - n) / 256) }));
  const started = performance.now();
  const report = audit(documents, {}, { expected });
  assert.equal(report.verdict, 'pass');
  assert.equal(report.records, 50000);
  assert.ok(performance.now() - started < 30000);
});
