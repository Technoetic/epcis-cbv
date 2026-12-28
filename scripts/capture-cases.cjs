'use strict';

// Documents for the way into the database and out again. test/capture-cases.test.cjs
// checks what the command line sends for each of them, and verify-epcis.cjs that
// PostgreSQL stores it and gives the events back as their author wrote them.
// taken: { name: document }.
const GS1 = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const ITEM = 'https://id.gs1.org/01/09520123456788', LOT = ITEM + '/10/L1', LOT2 = ITEM + '/10/L2';
const PLACE = 'https://id.gs1.org/414/9520123456788', PARTY = 'https://id.gs1.org/417/9520123456788';
const BOX = 'https://id.gs1.org/00/095201234567891235', ORDER = 'urn:epcglobal:cbv:bt:9520123456788:PO1';
const unit = n => ITEM + '/21/' + n;
const uuid = n => 'urn:uuid:1324bc58-04d9-4a70-8e21-' + String(n).padStart(12, '0');
const AT = '2026-12-16T13:00:00+09:00', LATER = '2026-12-16T15:00:00+09:00', EARLIER = '2026-12-16T09:00:00+09:00';

let last = 0;
// An event with one serial. A field set to undefined is left out.
function event(more = {}) {
  const e = { type: 'ObjectEvent', eventID: uuid(++last), eventTime: AT, eventTimeZoneOffset: '+09:00', action: 'OBSERVE', epcList: [unit('A')], ...more };
  for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
  return e;
}
const doc = (events, context = [GS1], more = {}) => ({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList: [].concat(events) }, ...more });
const EXT = 'https://example.com/vocab/';
const ext = [GS1, { ext: EXT }];
const pack = more => event({ type: 'AggregationEvent', action: 'ADD', epcList: undefined, parentID: BOX, childEPCs: [unit('A')], ...more });
const sale = more => event({ type: 'TransactionEvent', action: 'ADD', bizTransactionList: [{ type: 'po', bizTransaction: ORDER }], ...more });
const make = more => event({ type: 'TransformationEvent', action: undefined, epcList: undefined,
  inputQuantityList: [{ epcClass: LOT, quantity: 2 }], outputEPCList: [unit('A'), unit('B')], ...more });
const sensor = (report, meta) => ({ sensorElementList: [{ ...(meta && { sensorMetadata: meta }), sensorReport: [].concat(report) }] });
const warm = { type: 'Temperature', value: 4.5, uom: 'CEL' };
// The wrong event, what replaces it, and the declaration that withdraws it.
function corrected(declaration = {}, wrong = event(), context) {
  const right = event();
  return doc([wrong, right, { ...wrong, errorDeclaration: { declarationTime: LATER, reason: 'incorrect_data', correctiveEventIDs: [right.eventID], ...declaration } }], context);
}

const context = {
  'one address as text': GS1,
  'the current address': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld'],
  'the address of 2.0.0': ['https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld'],
  'an http address': ['http://ref.gs1.org/standards/epcis/epcis-context.jsonld'],
  'the address of the GS1 working group': ['https://gs1.github.io/EPCIS/epcis-context.jsonld'],
  'two addresses of GS1': [GS1, 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld'],
};
const prefixes = {
  'two prefixes in one object': [GS1, { ext: 'https://example.com/a/', x_b: 'https://example.com/b#' }],
  'two prefixes in two objects': [GS1, { ext: 'https://example.com/a/' }, { x_b: 'https://example.com/b/' }],
  'the prefixes before the address': [{ ext: 'https://example.com/a/', x_b: 'https://example.com/b/' }, GS1],
  'http and urn addresses': [GS1, { ext: 'http://example.com/a/', x_b: 'urn:example:b:' }],
  'an address without an ending': [GS1, { ext: 'https://example.com/a', x_b: 'https://example.com/b?x=' }],
  'a prefix written as an object': [GS1, { '@version': 1.1, ext: { '@id': 'https://example.com/a/', '@prefix': true }, x_b: 'https://example.com/b/' }],
};

const taken = {
  plain: doc(event()),
  ...Object.fromEntries(Object.entries(context).map(([k, v]) => ['context: ' + k, doc(event(), v)])),
  ...Object.fromEntries(Object.entries(prefixes).map(([k, v]) => ['context: ' + k, doc(event({ 'ext:a': 1, 'x_b:c': 2 }), v)])),
  'context: other names for prefixes': doc(event({ 'example:a': 1, 'acme.co:b': 2, 'A-1:c': 3, 'x_partner:d': 4 }),
    [GS1, { example: 'https://example.com/a/', 'acme.co': 'https://example.org/', 'A-1': 'https://example.com/1/', x_partner: 'https://example.com/p/' }]),
  'context: the type of a field': doc(event({ 'ext:when': '2026-12-16' }), [GS1, { ext: EXT, 'ext:when': { '@type': 'xsd:date' } }]),
  'context: prefixes of GS1 with their own address': doc(event({ action: 'ADD', ilmd: { 'cbvmda:lotNumber': 'L1' } }),
    [GS1, { gs1: 'https://gs1.org/voc/', cbvmda: 'urn:epcglobal:cbv:mda' }]),
  'schemaVersion 2.0.0': doc(event(), [GS1], { schemaVersion: '2.0.0' }),
  'schemaVersion 2.0.1': doc(event(), [GS1], { schemaVersion: '2.0.1' }),
  'the head of a document': doc(event(), ext, { id: 'https://example.com/doc/1', sender: PARTY, receiver: PARTY, instanceIdentifier: 'm1', 'ext:a': 'x',
    epcisHeader: { epcisMasterData: { vocabularyList: [{ type: 'urn:epcglobal:epcis:vtype:Location', vocabularyElementList: [{ id: PLACE }] }] } } }),

  'own fields: number, text, boolean and null': doc(event({ 'ext:a': 0.5, 'ext:b': '값 1', 'ext:c': false, 'ext:d': null }), ext),
  'own fields: an object, a list and both': doc(event({ 'ext:a': { 'ext:b': 1 }, 'ext:c': [1, 'two', true, null], 'ext:d': [{ 'ext:e': [[1], { 'ext:f': {} }] }] }), ext),
  'own fields: names without a prefix and of JSON-LD': doc(event({ 'ext:a': { plain: 1, id: 'x', 'two words': 2, '@id': 'https://example.com/1', '@type': 'xsd:date', '@value': '2026' } }), ext),
  'own fields: full addresses as names': doc(event({ 'https://example.com/vocab/a': 1, 'urn:example:field': { 'https://example.com/vocab/b': 2 } })),
  'own fields: names with other characters': doc(event({ 'ext:로트': 'L1', 'ext:1a': 1, 'ext:a/b': 2, 'ext:a"b\\c': 3 }), ext),
  'own fields: prefixes of GS1': doc(event({ action: 'ADD', 'rdfs:comment': 'x', 'dcterms:title': 'y',
    ilmd: { 'cbvmda:lotNumber': 'L1', 'cbvmda:itemExpirationDate': '2027-12-16', 'gs1:hasBatchLotNumber': 'L1' } })),
  'own fields: in ilmd': doc(event({ action: 'ADD', ilmd: { 'ext:lot': 'L1', 'ext:maker': { 'ext:name': 'M', 'ext:lines': [1, 2] } } }), ext),
  'own fields: in places, sensors and the declaration': corrected({ 'ext:by': 'QA' }, event({ readPoint: { id: PLACE, 'ext:hall': '3' }, bizLocation: { id: PLACE, 'ext:zone': ['a'] },
    sensorElementList: [{ 'ext:x': 1, sensorMetadata: { time: AT, 'ext:y': {} }, sensorReport: [{ ...warm, 'ext:z': null }] }] }), ext),

  'an empty list beside a full one': doc(event({ epcList: [], quantityList: [{ epcClass: LOT, quantity: 5 }] })),
  'empty lists of transactions and parties': doc(event({ bizTransactionList: [], sourceList: [], destinationList: [] })),
  'empty lists of sensors, certificates and replacements': corrected({ correctiveEventIDs: [] }, event({ sensorElementList: [], certificationInfo: [] })),
  'all children taken out': doc(pack({ action: 'DELETE', childEPCs: [] })),
  'one serial twice in a container': doc(pack({ childEPCs: [unit('A'), unit('A')] })),
  'one serial twice in a transaction': doc(sale({ epcList: [unit('A'), unit('A')] })),
  'one lot on two lines': doc([event({ epcList: undefined, quantityList: [{ epcClass: LOT, quantity: 5 }, { epcClass: LOT, quantity: 7 }] }),
    make({ inputQuantityList: [{ epcClass: LOT, quantity: 2.5, uom: 'KGM' }, { epcClass: LOT, quantity: 3 }] }),
    pack({ childQuantityList: [{ epcClass: LOT, quantity: 1 }, { epcClass: LOT, quantity: 1 }] })]),
  'one replacement twice': (() => { const right = event(), wrong = event();
    return doc([right, wrong, { ...wrong, errorDeclaration: { declarationTime: LATER, correctiveEventIDs: [right.eventID, right.eventID] } }]); })(),
  'an amount that is not known': doc(event({ epcList: undefined, quantityList: [{ epcClass: LOT }, { epcClass: LOT2, quantity: 5.5, uom: 'KGM' }] })),
  'five types of events': doc([event(), pack(), sale(), make(), pack({ type: 'AssociationEvent' })]),
  'half a process': doc(make({ outputEPCList: undefined, transformationID: 'urn:example:job:1' })),
  'other identifiers': doc(event({ epcList: ['https://example.com/01/09520123456788/21/Q1', 'https://example.com/things/1', 'urn:epc:id:sgtin:9520123.045678.7', 'https://example.com/01/09520123456789/21/Q1'] })),
  'characters that a URI does not have': doc(event({ epcList: ['https://example.com/물건/1', 'urn:example:{a}|b^c`d'], readPoint: { id: 'https://example.com/창고' } })),
  'amounts with many digits': doc(event({ epcList: undefined, quantityList: [{ epcClass: LOT, quantity: 0.1234567890123, uom: 'KGM' }, { epcClass: LOT2, quantity: 1e-7, uom: 'KGM' },
    { epcClass: ITEM + '/10/L3', quantity: 9007199254740991 }] })),

  'a sensor time after the event': doc(event(sensor({ ...warm, time: LATER }, { time: LATER }))),
  'a sensor interval that ends after the event': doc(event(sensor(warm, { startTime: LATER, endTime: '2026-12-16T16:00:00+09:00' }))),
  'a sensor interval without an end': doc(event(sensor(warm, { startTime: AT }))),
  'sensors: every kind of value': doc(event(sensor([{ type: 'gs1:Temperature', value: 4, minValue: 3, maxValue: 5, meanValue: 4, sDev: 0.1, percRank: 50, percValue: 4, uom: 'CEL' },
    { type: 'https://example.com/Vibration', booleanValue: false, exception: 'ALARM_CONDITION' }, { type: 'Temperature', hexBinaryValue: 'f0f0', stringValue: 'x' },
    { type: 'Angle', component: 'latitude', value: 4, uom: 'DD', coordinateReferenceSystem: 'https://example.com/crs' }],
  { time: AT, deviceID: 'urn:epc:id:giai:9520123.1', deviceMetadata: 'https://example.com/d', rawData: 'https://example.com/r', bizRules: 'https://example.com/b' }))),
  'sensors without goods': doc(event({ epcList: undefined, readPoint: { id: PLACE }, ...sensor(warm) })),

  'terms with the prefix cbv:': corrected({ reason: 'cbv:ER-incorrect_data' }, event({ bizStep: 'cbv:BizStep-shipping', disposition: 'cbv:Disp-in_transit',
    persistentDisposition: { set: ['cbv:Disp-damaged'], unset: ['cbv:Disp-conformant'] }, bizTransactionList: [{ type: 'cbv:BTT-po', bizTransaction: ORDER }],
    sourceList: [{ type: 'cbv:SDT-owning_party', source: PARTY }], destinationList: [{ type: 'cbv:SDT-location', destination: PLACE }] })),
  'terms as web addresses': corrected({ reason: 'https://ref.gs1.org/cbv/ER-incorrect_data' }, event({ bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping',
    disposition: 'https://ref.gs1.org/cbv/Disp-in_transit', bizTransactionList: [{ type: 'https://ref.gs1.org/cbv/BTT-po', bizTransaction: ORDER }] })),
  'own terms': corrected({ reason: 'ext:typo' }, event({ bizStep: 'ext:own', disposition: 'https://example.com/step/own', persistentDisposition: { set: ['urn:example:state'] },
    bizTransactionList: [{ type: 'ext:slip', bizTransaction: ORDER }, { bizTransaction: ORDER }], sourceList: [{ type: 'ext:side', source: PARTY }] }), ext),
  'own terms with an underscore in the prefix': doc(event({ bizStep: 'x_b:own', disposition: 'x_b:state' }), [GS1, { x_b: 'https://example.com/b/' }]),
  'own terms with an undeclared prefix': doc(event({ bizStep: 'other:own' })),

  'the time of recording': doc(event({ recordTime: '2026-12-16T13:01:00+09:00' })),
  'the same event twice': (() => { const e = event(); return doc([e, { ...e, recordTime: LATER }]); })(),
  'times with seven digits': doc(event({ eventTime: '2026-12-16T13:00:00.1234567+09:00', recordTime: '2026-12-16T13:01:00.0000009+09:00' })),
  'a declaration that is older than the wrong time': corrected({ declarationTime: EARLIER }),
  'identifiers with a prefix of the document': corrected({}, event({ eventID: 'ext:e1', epcList: ['ext:1001'], readPoint: { id: 'ext:dock1' }, bizLocation: { id: 'ext:hall' },
    bizTransactionList: [{ type: 'po', bizTransaction: 'ext:po1' }], sourceList: [{ type: 'owning_party', source: 'ext:me' }],
    destinationList: [{ type: 'owning_party', destination: 'ext:you' }], ...sensor({ ...warm, deviceID: 'ext:d1' }) }), ext),
  'a container and a process with a prefix': doc([pack({ parentID: 'ext:box', childEPCs: ['ext:1'], childQuantityList: [{ epcClass: 'ext:lot', quantity: 1 }] }),
    make({ transformationID: 'ext:job', inputQuantityList: [{ epcClass: 'ext:lot', quantity: 2 }], outputEPCList: ['ext:2'] })], ext),
  'measurements above 2^53': doc(event(sensor({ ...warm, value: 1.5e20, minValue: -1e150, maxValue: 1e150, sDev: 5e-324 }))),
};

// What the database refuses although the reader takes it: [documents stored
// before, the document, SQLSTATE, the reason, the place in eventList].
const A = [GS1, { ext: 'https://example.com/a/' }], B = [GS1, { ext: 'https://example.com/b/' }];
const same = event(), wrong = event(), right = event(), declare = more => ({ ...wrong, errorDeclaration: { declarationTime: LATER, reason: 'incorrect_data', ...more } });
const refused = {
  'one prefix with two addresses': [[doc(event({ 'ext:a': 1 }), A)], doc(event({ 'ext:a': 1 }), B), '23505', /namespace collision/],
  'one field with two types': [[doc(event({ 'ext:when': 'x' }), [...A, { 'ext:when': { '@type': 'xsd:date' } }])],
    doc(event({ 'ext:when': 'x' }), [...A, { 'ext:when': { '@type': 'xsd:string' } }]), '23505', /namespace collision/],
  'other content under a stored eventID': [[doc(same)], doc([event(), { ...same, action: 'ADD' }]), '23505', /different body/, 1],
  'another declaration for one event': [[doc([wrong, declare()])], doc(declare({ reason: 'did_not_occur' })), '23505', /replace an error declaration/, 0],
  'a declaration without its original': [[], doc([event(), declare()]), '23503', /Capture original/, 1],
  'a declaration without its replacement': [[doc(wrong)], doc(declare({ correctiveEventIDs: [uuid(999999)] })), '23503', /Missing corrective/, 0],
  'corrections that go round': [[doc([wrong, right, declare({ correctiveEventIDs: [right.eventID] })])],
    doc({ ...right, errorDeclaration: { declarationTime: LATER, correctiveEventIDs: [wrong.eventID] } }), '22023', /Cyclic/, 0],
};
// The command line refuses this one before it sends anything, and so does the
// function for other callers.
const unread = doc(event(), [GS1, 'https://example.com/context.jsonld']);

module.exports = { taken, refused, unread };
