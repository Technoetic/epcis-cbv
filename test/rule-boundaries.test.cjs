'use strict';

// Both sides of the conditions that scripts/verify-planted.cjs showed no
// other test was watching. Each valid row differs from an invalid one in the
// single property under test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { normalize } = require('../kits/full/epcis/cbv/fields.cjs');
const { byTime, sameContent, uri } = require('../kits/full/epcis/profile.cjs');
const { validateDocument, validateEvent, envelope } = require('../kits/full/epcis/validate.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { auditUnitCode } = require('../kits/full/epcis/cbv/unit-convert.cjs');
const conversions = require('../kits/full/epcis/cbv/unit-conversions.json');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const SERIAL = 'https://id.gs1.org/01/09520123456795/21/1001';
const CHILD = 'https://id.gs1.org/01/09520123456795/21/1002';
const LOT = 'https://id.gs1.org/01/09520123456795/10/R7';
const SSCC = 'https://id.gs1.org/00/095201234567891235';
const ASSET = 'https://id.gs1.org/8004/9520123ASSET1';
const PLACE = 'https://id.gs1.org/414/1234567890128';
const PARTY = 'https://id.gs1.org/417/0614141000012';
const RELATION = 'https://id.gs1.org/8018/952012300000000015';
const ID = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000aa';
const OTHER = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000bb';
const WHEN = '2026-12-16T13:00:00+09:00';

const event = (changes = {}) => {
  const e = { type: 'ObjectEvent', eventID: ID, eventTime: WHEN, eventTimeZoneOffset: '+09:00', action: 'OBSERVE',
    bizStep: 'shipping', disposition: 'in_transit', epcList: [SERIAL], ...changes };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  return e;
};
const packed = (type, changes) => event({ type, epcList: undefined, parentID: SSCC, childEPCs: [CHILD], ...changes });
const transformed = changes => event({ type: 'TransformationEvent', action: undefined, epcList: undefined,
  inputQuantityList: [{ epcClass: LOT, quantity: 1 }], outputEPCList: [SERIAL], ...changes });
const measured = report => event({ sensorElementList: [{ sensorReport: [report] }] });
const document = (...eventList) => ({ '@context': [CONTEXT], type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList } });
const answer = (...eventList) => ({ ...document(), type: 'EPCISQueryDocument',
  epcisBody: { queryResults: { queryName: 'q', resultsBody: { eventList } } } });
const found = (doc, mode) => review([doc], mode).findings.map(f => f.code);
const codes = (e, mode) => found(document(e), mode);

test('an identifier outside its field role is named by the role it does have', () => {
  for (const [changes, expected] of [
    [{ epcList: [SSCC] }, []], [{ epcList: [ASSET] }, []],
    [{ readPoint: { id: PLACE } }, []],
    [{ readPoint: { id: SSCC } }, ['IdentifierRole']], [{ readPoint: { id: ASSET } }, ['IdentifierRole']],
    // Every GS1 key is read the same in both spellings, with its check digit.
    [{ readPoint: { id: 'https://id.gs1.org/253/9520123000011DOC' } }, ['IdentifierRole']],
    // An EPC URI of another scheme is only advised against (CBV 2.0 section
    // 8.4.1). Lots, patterns and tags are no EPC URI of a thing.
    [{ readPoint: { id: 'urn:epc:id:gdti:9520123.00001.DOC' } }, ['PlaceInOtherScheme']],
    [{ bizLocation: { id: 'urn:epc:id:giai:9520123.ASSET1' } }, ['PlaceInOtherScheme']],
    [{ bizLocation: { id: 'urn:epc:id:pgln:9520123.00001' } }, ['PlaceInOtherScheme']],
    [{ bizLocation: { id: ASSET } }, ['IdentifierRole']],
    [{ readPoint: { id: 'urn:epc:class:lgtin:9520123.012345.L1' } }, ['IdentifierRole']],
    [{ readPoint: { id: 'urn:epc:tag:sgtin-96:3.9520123.012345.7' } }, ['IdentifierRole']],
    [{ readPoint: { id: 'https://id.gs1.org/253/9520123000019DOC' } }, ['IdentifierSyntax']],
    // Section 8.7.1 says the same of a source and a destination, and section
    // 8.7.2 leaves only 414 and 417 for a GS1 Digital Link there.
    ...['source', 'destination'].flatMap(k => [['location', 'PlaceInOtherScheme'], ['owning_party', 'PartyInOtherScheme'], ['possessing_party', 'PartyInOtherScheme']].flatMap(([type, code]) => [
      [{ [k + 'List']: [{ type, [k]: 'urn:epc:id:giai:9520123.ASSET1' }] }, [code]],
      [{ [k + 'List']: [{ type, [k]: 'urn:epc:id:gsrn:9520123.0000000001' }] }, [code]],
      [{ [k + 'List']: [{ type, [k]: ASSET }] }, ['IdentifierRole']], [{ [k + 'List']: [{ type, [k]: RELATION }] }, ['IdentifierRole']],
      [{ [k + 'List']: [{ type, [k]: 'https://example.com/sites/7' }] }, []]])),
    [{ destinationList: [{ type: 'location', destination: 'urn:epc:id:pgln:0614141.00001' }] }, ['PlaceInOtherScheme']],
    [{ destinationList: [{ type: 'location', destination: PARTY }] }, ['IdentifierRole']],
    // A service relation number names an object, but no place (section 8.4.2).
    [{ epcList: [RELATION] }, []], [{ epcList: ['urn:epc:id:gsrn:9520123.0000000001'] }, []],
    [{ readPoint: { id: RELATION } }, ['IdentifierRole']], [{ bizLocation: { id: RELATION.replace('8018', '8017') } }, ['IdentifierRole']],
    // What a tag holds is allowed only where no EPC can be read from it
    // (section 8.1.1), and sections 8.2.1 and 8.4.1 do not repeat that.
    ...[{ epcList: ['urn:epc:raw:96.x0123456789ABCDEF01234567'] }, { readPoint: { id: 'urn:epc:raw:96.x0123456789ABCDEF01234567' } }, { sourceList: [{ type: 'owning_party', source: 'urn:epc:raw:96.x0123456789ABCDEF01234567' }] },
      { bizTransactionList: [{ type: 'po', bizTransaction: 'urn:epc:raw:96.x0123456789ABCDEF01234567' }] }].map(x => [x, ['RawTag']]),
    // The names of the CBV for a transaction and a transformation stay there.
    ...['bt', 'xform'].map(kind => 'urn:epcglobal:cbv:' + kind + ':0614141000012:1').flatMap(id => [
      [{ readPoint: { id } }, ['IdentifierRole']], [{ epcList: [id] }, ['IdentifierRole']], [{ sourceList: [{ type: 'owning_party', source: id }] }, ['IdentifierRole']]]),
    [{ bizTransactionList: [{ type: 'po', bizTransaction: 'urn:epcglobal:cbv:bt:0614141000012:1' }] }, []],
    // A party with a location number is the legacy spelling, as an EPC URI and
    // as a web address on every domain. A place where an object belongs, or an
    // object or a coordinate where a party belongs, is an error.
    [{ epcList: ['urn:epc:id:sgln:0614141.00001.0'] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: SERIAL }] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: 'geo:37.5,127.0' }] }, ['IdentifierRole']],
    [{ destinationList: [{ type: 'owning_party', destination: PARTY }] }, []],
    ...[PLACE, PLACE + '/254/7', 'https://example.com/sites/414/1234567890128', 'urn:epc:id:sgln:0614141.00001.0'].flatMap(id => [
      [{ destinationList: [{ type: 'owning_party', destination: id }] }, ['LegacyPartySGLN']],
      [{ sourceList: [{ type: 'possessing_party', source: id }] }, ['LegacyPartySGLN']],
      [{ sourceList: [{ type: 'location', source: id }] }, []]]),
    // An empty reference is allowed for a location number only.
    [{ readPoint: { id: 'urn:epc:id:sgln:061414100001..0' } }, []],
    [{ epcList: ['urn:epc:id:sgtin:0614141012345..A'] }, ['IdentifierSyntax']],
  ]) assert.deepEqual(codes(event(changes)), expected, JSON.stringify(changes));
});

test('an order or a process has the number of a paper, and no other GS1 number as a web address', () => {
  const GDTI = 'https://id.gs1.org/253/9521321400016', order = bizTransaction => event({ bizTransactionList: [{ type: 'po', bizTransaction }] });
  // Section 8.5.1 advises against an EPC URI of another scheme. Section 8.5.2 leaves two numbers for a web address.
  for (const [id, expected] of [
    [GDTI, []], [GDTI + 'PO7', []], ['https://example.com/docs/253/9521321400016PO7', []], [RELATION, []], ['urn:epc:id:gdti:0614141.00001.PO7', []], ['urn:epc:id:gsrn:9520123.0000000001', []],
    ['https://example.com/orders/7', []], ['urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6', []],
    ...['sscc:9520123.0456789123', 'ginc:0614141.xyz47', 'gsrnp:9520123.0000000001', 'sgln:0614141.00001.0', 'pgln:0614141.00001'].map(x => ['urn:epc:id:' + x, ['TransactionInOtherScheme']]),
    ...[SSCC, SERIAL, LOT, ASSET, PLACE, PARTY, RELATION.replace('8018', '8017'), 'geo:37.5,127.0', 'urn:epcglobal:cbv:xform:0614141000012:1', 'urn:epc:tag:sgtin-96:3.9520123.012345.7',
      'urn:epc:idpat:gdti:0614141.00001.*'].map(x => [x, ['IdentifierRole']]),
  ]) assert.deepEqual(codes(order(id)), expected, id);
  // Section 8.8.1 advises against no EPC URI, and section 8.8.2 leaves one number.
  for (const [id, expected] of [
    [GDTI, []], ['urn:epc:id:gdti:0614141.00001.X7', []], ['urn:epc:id:giai:0614141.X7', []], ['urn:epcglobal:cbv:xform:0614141000012:1', []], ['https://example.com/process/7', []],
    ...[RELATION, SSCC, LOT, 'geo:37.5,127.0', 'urn:epcglobal:cbv:bt:0614141000012:1', 'urn:epc:idpat:gdti:0614141.00001.*'].map(x => [x, ['IdentifierRole']]), ['urn:epc:raw:96.x0123456789ABCDEF01234567', ['RawTag']],
  ]) assert.deepEqual(codes(transformed({ transformationID: id, bizStep: 'commissioning', disposition: 'active' })), expected, id);
  assert.deepEqual(review([document(order('urn:epc:id:sscc:9520123.0456789123'))]).valid, true);
});

test('only an association may have a location as its parent', () => {
  assert.deepEqual(codes(packed('AssociationEvent', { parentID: PLACE })), []);
  assert.deepEqual(codes(packed('AssociationEvent', { parentID: PARTY })), ['IdentifierRole']);
  assert.deepEqual(codes(packed('AggregationEvent', { parentID: PLACE })), ['IdentifierRole']);
  assert.deepEqual(codes(packed('AggregationEvent', {})), []);
});

test('completeness is verified on unpacking and inferred by observation', () => {
  const unpack = { action: 'DELETE', bizStep: 'unpacking', disposition: 'completeness_verified' };
  const inferred = { set: ['completeness_inferred'] };
  for (const [e, expected] of [
    [packed('AggregationEvent', unpack), []],
    [packed('AggregationEvent', { ...unpack, action: 'OBSERVE' }), ['CompletenessUse']],
    [packed('AggregationEvent', { ...unpack, bizStep: 'packing' }), ['CompletenessUse']],
    [event(unpack), ['CompletenessUse']],
    [packed('AggregationEvent', { ...unpack, disposition: 'completeness_inferred' }), ['CompletenessUse']],
    [event({ persistentDisposition: inferred }), []],
    [event({ action: 'ADD', persistentDisposition: inferred }), ['InferByObservation']],
    [transformed({ persistentDisposition: inferred }), ['InferByObservation']],
    [event({ bizStep: 'inspecting', persistentDisposition: { set: ['completeness_verified'] } }), []],
    [transformed({ bizStep: 'inspecting', persistentDisposition: { set: ['completeness_verified'] } }), ['VerifyByInspection']],
  ]) {
    assert.deepEqual(codes(e), expected);
    // A received message is reported for review, not refused.
    const received = review([document(e)], 'compatible');
    assert.deepEqual([received.valid, received.warnings], [true, expected.length]);
  }
});

test('received messages keep partner-specific sensor values as warnings', () => {
  for (const [report, code] of [
    [{ type: 'Temperature', value: 4, uom: 'CEL', chemicalSubstance: 'https://example.org/water' }, 'SubstanceIdentifier'],
    [{ type: 'Temperature', value: 4, uom: 'CEL', microorganism: 'https://example.org/mould' }, 'TaxonomyIdentifier'],
    [{ type: 'Temperature', exception: 'ALARM_CONDITION' }, 'AlertValue'],
    [{ type: 'Temperature', exception: 'ALARM_CONDITION', booleanValue: true, uriValue: 'https://example.org/a' }, 'AlertValue'],
  ]) {
    assert.equal(review([document(measured(report))]).valid, false, code);
    const received = review([document(measured(report))], 'compatible');
    assert.equal(received.valid, true, code);
    assert.deepEqual(received.findings.map(f => [f.code, f.severity]), [[code, 'warning']]);
  }
});

test('a unit that Recommendation 20 gave up is named, and one that the table does not know is only listed', () => {
  const amount = uom => ({ epcClass: LOT, quantity: 5, ...(uom && { uom }) });
  const say = (e, mode) => {
    const { valid, findings, unreviewedUnits } = review([document(e)], mode);
    return [valid, findings.map(f => f.severity + ' ' + f.code + ' ' + f.path.replace('documents[0].eventList[0].', '')), unreviewedUnits?.codes ?? null];
  };
  for (const mode of ['compliant', 'compatible']) {
    for (const uom of ['KGM', 'C62', undefined]) assert.deepEqual(say(event({ quantityList: [amount(uom)] }), mode), [true, [], null], uom);
    // Status X and status D of the snapshot of 2022-02-01.
    for (const uom of ['KG', 'OZ']) assert.deepEqual(say(event({ quantityList: [amount('KGM'), amount(uom)] }), mode), [true, ['warning DeprecatedUnit quantityList[1].uom'], null], uom);
    for (const uom of ['EA', 'XYZ']) assert.deepEqual(say(event({ quantityList: [amount(uom)] }), mode), [true, [], [{ code: uom, count: 1 }]], uom);
  }
  const { findings: [kilograms, ounces] } = review([document(event({ quantityList: [amount('KG'), amount('OZ')] }))]);
  assert.equal(kilograms.message, 'The unit code KG is marked for deletion in UN/CEFACT Rec 20 (status X). Write KGM.');
  assert.equal(ounces.message, 'The unit code OZ is deprecated in UN/CEFACT Rec 20 (status D). Look up the code that is meant.');
  assert.deepEqual(say(packed('AggregationEvent', { bizStep: 'packing', childQuantityList: [amount('KG'), amount('EA')] })).slice(1), [['warning DeprecatedUnit childQuantityList[0].uom'], [{ code: 'EA', count: 1 }]]);
  assert.deepEqual(say(transformed({ bizStep: 'commissioning', disposition: 'active', inputQuantityList: [amount('KG')], outputQuantityList: [amount('KG'), amount('EA')] })).slice(1),
    [['warning DeprecatedUnit inputQuantityList[0].uom', 'warning DeprecatedUnit outputQuantityList[0].uom'], [{ code: 'EA', count: 1 }]]);
  // The unit of a measurement has a check of its own.
  assert.deepEqual(say(measured({ type: 'Temperature', value: 4, uom: 'XYZ' })), [true, ['warning UnitNotChecked sensorElementList[0].sensorReport[0].uom'], null]);

  // The most frequent code first, equal ones by name, and exact counts beside a list of at most twenty.
  const list = codes => review([document(event({ quantityList: codes.map((uom, i) => ({ ...amount(uom), epcClass: LOT + i })) }))]).unreviewedUnits;
  assert.deepEqual((({ detail, ...x }) => x)(list(['XYZ', 'EA', 'PCS', 'EA', 'KGM'])), { amounts: 4, codes: [{ code: 'EA', count: 2 }, { code: 'PCS', count: 1 }, { code: 'XYZ', count: 1 }], omittedCodes: 0 });
  assert.match(list(['EA']).detail, /not among the 125 .*Recommendation 20\. contracts auditUnit/);
  const many = Array.from({ length: 23 }, (_, i) => 'Q' + String(i).padStart(2, '0'));
  assert.deepEqual((({ amounts, codes, omittedCodes }) => [amounts, codes.length, omittedCodes])(list(many)), [23, 20, 3]);

  // The review and the unit audit say the same about every code of the table.
  const known = [...Object.keys(conversions.units), ...conversions.deprecatedCodes.D, ...conversions.deprecatedCodes.X, 'EA', 'XYZ'];
  assert.equal(known.length, 125 + 71 + 309 + 2);
  for (const code of known) {
    const { status } = auditUnitCode(code), { warnings, unreviewedUnits } = review([document(event({ quantityList: [amount(code)] }))]);
    assert.deepEqual([warnings, unreviewedUnits?.amounts ?? 0], { 'active-reviewed': [0, 0], deprecated: [1, 0], 'marked-for-deletion': [1, 0], unreviewed: [0, 1] }[status], code);
  }
});

test('review needs at least one document and also reads query answers', () => {
  for (const bad of [[], undefined, 'x', { length: 1 }]) assert.throws(() => review(bad), /at least one document/);
  const doc = answer(event());
  assert.equal(review([doc]).valid, true);
  assert.equal(history([doc]).raw.length, 1);
  assert.equal(normalize(doc, 'web').epcisBody.queryResults.resultsBody.eventList[0].bizStep,
    'https://ref.gs1.org/cbv/BizStep-shipping');
  // Stored input is a plain document. An answer is not evidence of capture.
  assert.throws(() => validateDocument(doc), /expected EPCISDocument/);
});

test('normalization rewrites extension values only when a web form is requested', () => {
  const doc = document(event({ bizStep: 'ext:unloading', disposition: 'https://example.org/held' }));
  doc['@context'].push({ ext: 'https://example.org/work/' });
  const [compact, web] = ['compact', 'web'].map(to => normalize(doc, to).epcisBody.eventList[0]);
  assert.deepEqual([compact.bizStep, compact.disposition], ['ext:unloading', 'https://example.org/held']);
  assert.deepEqual([web.bizStep, web.disposition], ['https://example.org/work/unloading', 'https://example.org/held']);
  assert.throws(() => normalize(document(event({ bizStep: 'Shipping' })), 'web'),
    e => e.code === 'UnknownTerm' && e.reason === 'UnknownTerm');
});

test('the envelope requires its type, version and event limit', () => {
  const doc = document(event());
  assert.throws(() => envelope({ ...doc, type: 'Other' }), /expected EPCISDocument/);
  assert.throws(() => envelope({ ...doc, schemaVersion: '1.2' }), /schemaVersion 2.0/);
  assert.throws(() => envelope({ ...answer(event()), schemaVersion: '1.2' }, true), /schemaVersion 2.0/);
  const many = n => Array(n).fill(null);
  assert.equal(envelope(document(...many(1000))).events.length, 1000);
  assert.throws(() => envelope(document(...many(1001))), e => e.code === 'TooLarge');
  assert.equal(envelope(answer(...many(10000)), true).events.length, 10000);
  assert.throws(() => envelope(answer(...many(10001)), true), e => e.code === 'TooLarge');
  assert.equal(envelope(answer(), true).events.length, 0);
  // The schema allows an empty list. The commands say that nothing was checked.
  assert.equal(envelope(document()).events.length, 0);
  assert.deepEqual(found(document()), ['NoEvents']);
  assert.deepEqual(history([document()]).alerts.map(a => a.reason), ['NO_EVENTS']);
});

test('sensor values keep their JSON types and consistent statistics', () => {
  const ok = { type: 'Temperature', value: 4, uom: 'CEL' };
  for (const good of [ok, { ...ok, minValue: 4, maxValue: 4 }, { ...ok, minValue: 3, maxValue: 5 }, { ...ok, meanValue: 4, sDev: 0 },
    { ...ok, booleanValue: false }, { ...ok, stringValue: '' }, { ...ok, hexBinaryValue: '0aFF' },
    { ...ok, time: WHEN }]) validateEvent(measured(good));
  for (const bad of [{ type: '' }, { type: 7 }, { ...ok, uom: 'cel' }, { ...ok, uom: 7 }, { ...ok, value: '4' }, { ...ok, percRank: null },
    { ...ok, minValue: 5, maxValue: 4 }, { ...ok, meanValue: 4, sDev: -1 }, { ...ok, booleanValue: 'true' }, { ...ok, stringValue: 4 },
    { ...ok, hexBinaryValue: 10 }, { ...ok, hexBinaryValue: '0a1' }, { ...ok, hexBinaryValue: '' }]) {
    assert.throws(() => validateEvent(measured(bad)), e => e.code === 'InvalidInput', JSON.stringify(bad));
  }
  // Examples of GS1 have such times, so this is an alert and not a refusal.
  const alerts = time => history([document(measured({ ...ok, time }))]).alerts.map(a => a.reason);
  assert.deepEqual(alerts(WHEN), []);
  assert.deepEqual(alerts('2026-12-16T13:00:00.000001+09:00'), ['SENSOR_TIME_AFTER_EVENT']);
});

test('event fields that carry no usable assertion are refused', () => {
  const ext = { ext: 'https://example.org/' };
  validateEvent(event({ 'ext:note': 'x' }), ext);
  validateEvent(event({ 'ext:note': { 'ext:nested': [true, 1, null] } }), ext);
  assert.throws(() => validateEvent(event({ 'other:note': 'x' }), ext), /undeclared prefix/);
  assert.throws(() => validateEvent(event({ note: 'x' }), ext), /unknown field/);
  assert.throws(() => validateEvent(event({ persistentDisposition: {} })), /set or unset/);
  const ilmd = { 'ext:batch': 'B1' };
  validateEvent(event({ action: 'ADD', ilmd }), ext);
  validateEvent(transformed({ ilmd }), ext);
  assert.throws(() => validateEvent(event({ ilmd }), ext), /ILMD needs/);
  assert.throws(() => validateEvent(event({ action: 'DELETE', ilmd }), ext), /ILMD needs/);
});

test('a declaration older than the time of its event is mentioned, and none names that event as the replacement', () => {
  const declare = (declarationTime, ...correctiveEventIDs) => event({ errorDeclaration: { declarationTime, reason: 'incorrect_data',
    ...(correctiveEventIDs.length ? { correctiveEventIDs } : {}) } });
  // An event dated ten years ahead by mistake is declared wrong today.
  const said = time => { const h = history([document(event(), declare(time))]); return [h.effective.length, h.alerts, h.notices.map(x => x.reason)]; };
  assert.deepEqual(said('2026-12-16T12:59:59+09:00'), [0, [], ['DECLARATION_BEFORE_EVENT_TIME']]);
  for (const time of [WHEN, '2026-12-16T13:00:01+09:00']) assert.deepEqual(said(time), [0, [], []]);
  assert.throws(() => validateEvent(declare(WHEN, ID)), /self correction/);
  assert.throws(() => history([document(event(), declare(WHEN, OTHER)), document(declare(WHEN))]),
    e => e.code === 'Conflict' && /declaration/.test(e.reason));
});

test('a repeated event may write zero with or without a sign and nothing else may differ', () => {
  const at = value => document(measured({ type: 'Temperature', value, uom: 'CEL' }));
  assert.equal(history([at(-0), at(0)]).replayed, 1);
  assert.equal(history([at(4), at(4)]).replayed, 1);
  assert.equal(sameContent(at(-0), at(0)), true);
  for (const other of [4, '0', false]) {
    const changed = at(0);
    changed.epcisBody.eventList[0].sensorElementList[0].sensorReport[0].value = other;
    assert.equal(sameContent(at(-0), changed), false);
  }
  assert.throws(() => history([at(-0), at(4)]), e => e.code === 'Conflict');
});

test('events at one instant sort by ID with the original before its declaration', () => {
  const a = event(), b = event({ eventID: OTHER }), later = event({ eventTime: '2026-12-16T13:00:00.000001+09:00' });
  const declaration = { ...a, errorDeclaration: {} };
  assert.ok(byTime(a, later) < 0 && byTime(later, a) > 0);
  assert.ok(byTime(a, b) < 0 && byTime(b, a) > 0);
  assert.ok(byTime(a, declaration) < 0 && byTime(declaration, a) > 0);
  assert.equal(byTime(a, a), 0);
});

test('a GS1 field is read only where the standard allows more fields', () => {
  const problem = changes => { try { return void validateDocument(document(event(changes))); } catch (e) { return e.code; } };
  assert.equal(problem({}), undefined);
  for (const field of ['gs1:x', 'cbvmda:x']) assert.equal(problem({ [field]: 1 }), undefined, field);
  assert.equal(problem({ 'nope:x': 1 }), 'InvalidInput');
  assert.equal(problem({ quantityList: [{ epcClass: LOT, 'gs1:x': 1 }] }), 'InvalidInput');
});

test('a term in its URN spelling is refused with the word that JSON uses', () => {
  const step = bizStep => () => validateDocument(document(event({ bizStep })));
  step('shipping')();
  assert.throws(step('urn:epcglobal:cbv:bizstep:shipping'), /Write shipping,/);
  assert.throws(step('urn:epcglobal:cbv:disp:in_transit'), e => !/Write/.test(e.reason));
});

test('a URI is bounded, parseable and correctly escaped', () => {
  const sized = n => 'https://example.org/'.padEnd(n, 'a');
  assert.equal(uri(sized(1000)).length, 1000);
  for (const bad of [sized(1001), 'https://example.org/%zz', 'https://[bad', 'example', 7]) assert.throws(() => uri(bad), /absolute URI/);
});
