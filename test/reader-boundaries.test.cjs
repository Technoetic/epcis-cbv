'use strict';

// Both sides of the conditions with which the reader takes or refuses names,
// dates, addresses, contexts and members. scripts/verify-planted.cjs showed
// that no other test was watching them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { validateEvent, validateDocument, documentErrors, LIMITS } = require('../kits/full/epcis/validate.cjs');
const { context } = require('../kits/full/epcis/profile.cjs');
const { enforce, review } = require('../kits/full/epcis/cbv/review.cjs');
const { normalize } = require('../kits/full/epcis/cbv/fields.cjs');
const { entries } = require('../kits/full/epcis/cbv/catalog.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld';
const NS = 'https://example.com/vocab/';
const SERIAL = 'https://id.gs1.org/01/09520123456788/21/1001';
const CHILD = 'https://id.gs1.org/01/09520123456788/21/1002';
const LOT = 'https://id.gs1.org/01/09520123456788/10/R7';
const SSCC = 'https://id.gs1.org/00/095201234567891235';
const PLACE = 'https://id.gs1.org/414/9520123456788';
const ORDER = 'urn:epcglobal:cbv:bt:9520123456788:PO-1';
const WHEN = '2026-12-16T13:00:00+09:00';

const clean = x => { for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k]; return x; };
const event = (more = {}) => clean({ type: 'ObjectEvent', eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700001', eventTime: WHEN,
  eventTimeZoneOffset: '+09:00', action: 'ADD', bizStep: 'commissioning', epcList: [SERIAL], ...more });
const document = (one, context = [CONTEXT, { ext: NS }], more = {}) => clean({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList: [one] }, ...more });
const own = (more, context) => document(event(more), context);
const having = more => document(event(), undefined, more);
const declared = (...maps) => document(event(), [CONTEXT, ...maps]);

// What the reader says: the reasons that it gives, or why it refuses.
function answer(doc) {
  try {
    const h = history([doc]);
    return [...h.alerts, ...h.notices].map(x => x.reason).join(' ') || 'quiet';
  } catch (e) {
    if (!e.code) throw e;
    return e.code + ': ' + e.message;
  }
}
function table(name, rows) {
  test(name, () => {
    for (const [what, expected, doc] of rows) {
      const said = answer(doc);
      if (expected instanceof RegExp) assert.match(said, expected, what);
      else assert.equal(said, expected, what);
    }
  });
}

table('a field of your own needs a prefix with an address, and says so where a reader would drop it', [
  ['one letter is a prefix', 'quiet', own({ 'e:x': 1 }, [CONTEXT, { e: NS }])],
  ['nothing before the colon', /^InvalidInput: .*unknown field a field/, own({ ':x': 1 })],
  ['nothing behind it', /^InvalidInput: .*unknown field a field/, own({ 'ext:': 1 })],
  ['a space', /^InvalidInput: .*unknown field a field/, own({ 'ext:own name': 1 })],
  ['the full address', 'quiet', own({ [NS + 'colour']: 1 })],
  ['a URN', 'quiet', own({ 'urn:example:colour': 1 })],
  ['a prefix that nobody declares', /^InvalidInput: .*undeclared prefix of "acme:colour"/, own({ 'acme:colour': 1 })],
  ['one that another address may declare', /^Unsupported: .*undeclared prefix of "acme:colour".*fetches none/, own({ 'acme:colour': 1 }, [CONTEXT, 'https://example.org/context.jsonld'])],
  ['a field of the standard in its long form', /^Unsupported: .*its long form/, own({ 'epcis:action': 'ADD' })],
  ['the same, written out', /^Unsupported: .*its long form/, own({ 'https://ref.gs1.org/epcis/action': 'ADD' })],
  ['a prefix like a URI scheme', 'quiet', own({ 'my-co.kr:x': 1 }, [CONTEXT, { 'my-co.kr': NS }])],
  ['a prefix with an underscore', 'PREFIX_NOT_A_SCHEME_NAME', own({ 'my_co:x': 1 }, [CONTEXT, { my_co: NS }])],
  ['a context inside an event', /^Unsupported: .*a context of its own/, own({ '@context': NS })],
  ['another keyword there', /^InvalidInput: .*unknown field "@graph"/, own({ '@graph': [] })],
  ['the keywords of a value', 'quiet', own({ 'ext:own': { '@id': NS + 'a', '@type': 'ext:Thing', 'ext:in': { '@value': 'a', '@language': 'ko', '@direction': 'ltr' } } })],
  ['a context inside a value', /^Unsupported: .*"@context" inside an extension/, own({ 'ext:own': { '@context': NS } })],
  ['id and type inside a value', 'quiet', own({ 'ext:own': { id: NS + 'a', type: 'ext:Thing' } })],
  ['a bare name inside a value', 'NAME_WITHOUT_PREFIX', own({ 'ext:own': { inner: 1 } })],
]);

const best = value => own({ ilmd: { 'cbvmda:bestBeforeDate': value } });
table('a date may stand in a list or in a typed value, and every one of them has to be a date', [
  ['a list', 'quiet', best(['2027-12-16', '2027-12'])],
  ['a typed value', 'quiet', best({ '@type': 'xsd:date', '@value': '2027-12-16' })],
  ['with an offset', 'quiet', best('2027-12-16+09:00')],
  ['an empty list', /^InvalidInput: .*needs a date/, best([])],
  ['one of two is no date', /^InvalidInput: .*needs a date/, best(['2027-12-16', 'soon'])],
  ['a typed value that is no date', /^InvalidInput: .*needs a date/, best({ '@type': 'xsd:date', '@value': 'soon' })],
  ['a typed value without one', /^InvalidInput: .*needs a date/, best({ '@type': 'xsd:date' })],
  ['30 February', /^InvalidInput: .*needs a date/, best('2027-02-30')],
  ['another field may say soon', 'quiet', own({ ilmd: { 'cbvmda:lotNumber': 'soon' } })],
]);

const wide = n => own({ 'ext:wide': Array(n).fill(1) });
const deep = n => { let x = 1; for (let i = 0; i < n; i++) x = { 'ext:in': x }; return own({ 'ext:deep': x }); };
table('as many values and levels as the limit says are read, and not one more', [
  ['as many levels', 'quiet', deep(LIMITS.depth)],
  ['one level more', /^TooLarge: .*more than 20 levels deep/, deep(LIMITS.depth + 1)],
  ['the list and its members', 'quiet', wide(LIMITS.values - 1)],
  ['one more', /^TooLarge: .*more than 20,000 values/, wide(LIMITS.values)],
]);

const packed = (childEPCs, more) => own({ type: 'AggregationEvent', epcList: undefined, parentID: SSCC, childEPCs, bizStep: 'packing', ...more });
const lots = (...quantityList) => own({ epcList: undefined, quantityList });
const some = (quantity, uom) => lots(clean({ epcClass: LOT, quantity, uom }));
table('identifiers are full addresses, and one that is written twice is mentioned', [
  ['with a prefix of the document', 'IDENTIFIER_PREFIX_EXPANDED', own({ epcList: ['ext:1001'] })],
  ['the same address in full', 'quiet', own({ epcList: [NS + '1001'] })],
  ['a scheme with the name of a prefix', 'quiet', own({ epcList: ['ext://1001'] })],
  ['beside a context that nobody read', 'CONTEXT_NOT_READ IDENTIFIER_PREFIX_EXPANDED', own({ epcList: ['ext:1001'] }, [CONTEXT, 'https://example.org/context.jsonld', { ext: NS }])],
  ['a prefix that only this context may have', 'CONTEXT_NOT_READ IDENTIFIER_PREFIX_NOT_READ', own({ epcList: ['acme:1001'] }, [CONTEXT, 'https://example.org/context.jsonld', { ext: NS }])],
  ['with a prefix of the GS1 context', /^Unsupported: .*written with a prefix of the context/, own({ epcList: ['gs1:1001'] })],
  ['a lot with a prefix among single units', 'LOT_IN_LIST_OF_UNITS IDENTIFIER_PREFIX_EXPANDED', own({ epcList: ['gs:01/09520123456788/10/R7'] }, [CONTEXT, { gs: 'https://id.gs1.org/' }])],
  ['a wrong check digit behind a prefix', /^InvalidInput: .*AI 01 length or check digit/, own({ epcList: ['gs:01/09520123456789/21/1'] }, [CONTEXT, { gs: 'https://id.gs1.org/' }])],
  ['one that a prefix makes too long', /^TooLarge: .*an absolute URI of 1021 bytes/, own({ epcList: ['ext:' + 'a'.repeat(1021 - NS.length)] })],
  ['a number that cannot be read behind a prefix', 'UNREADABLE_IDENTIFIER IDENTIFIER_PREFIX_EXPANDED', own({ epcList: ['epc:sgtin:9520123.45.1'] }, [CONTEXT, { epc: 'urn:epc:id:' }])],
  ['two children', 'quiet', packed([SERIAL, CHILD])],
  ['one child twice', 'REPEATED_MEMBER', packed([SERIAL, SERIAL])],
  ['one object twice', /^InvalidInput: .*duplicate list member/, own({ epcList: [SERIAL, SERIAL] })],
  ['two lots', 'quiet', lots({ epcClass: LOT, quantity: 1 }, { epcClass: LOT + 'B', quantity: 1 })],
  ['a product with an amount', 'quiet', lots({ epcClass: 'https://id.gs1.org/01/09520123456788', quantity: 1 })],
  ['one lot in two amounts', 'REPEATED_MEMBER', lots({ epcClass: LOT, quantity: 1 }, { epcClass: LOT, quantity: 2 })],
  ['no list', /^InvalidInput: .*expected an array/, own({ epcList: SERIAL })],
]);

const home = path => own({ epcList: ['https://id.gs1.org/' + path] });
table('a GS1 Digital Link has one spelling, pairs of key and value, and a right check digit', [
  ['a product where single units are listed', 'LOT_IN_LIST_OF_UNITS', home('01/09520123456788')],
  ['a lot there', 'LOT_IN_LIST_OF_UNITS', home('01/09520123456788/10/R7')],
  ['a serial number of a lot', 'quiet', home('01/09520123456788/10/R7/21/1001')],
  ['the same text as lot and serial number', 'quiet', home('01/09520123456788/10/7/21/7')],
  ['with a query', 'quiet', home('01/09520123456788/21/1001?linkType=gs1:pip')],
  ['an asset', 'quiet', home('8004/9520123ABC')],
  ['steps in the path', /^InvalidInput: .*expected a canonical GS1 Digital Link/, home('01/./09520123456788')],
  ['an escaped key', /^InvalidInput: .*expected a canonical GS1 Digital Link/, home('%30%31/09520123456788')],
  ['a key without a value', /^InvalidInput: .*non-empty value in each pair/, home('01/09520123456788/21')],
  ['the same behind an asset', /^InvalidInput: .*non-empty value in each pair/, home('8004/9520123ABC/21')],
  ['an empty value', /^InvalidInput: .*non-empty value in each pair/, home('01/09520123456788/21/')],
  ['a name in place of a key', /^InvalidInput: .*non-empty value in each pair/, home('01/09520123456788/serial/1001')],
  ['one key twice', /^InvalidInput: .*duplicate GS1 Digital Link path AI/, home('01/09520123456788/21/1/21/2')],
  ['a wrong check digit', /^InvalidInput: .*AI 01 length or check digit/, home('01/09520123456789')],
  ['one digit less', /^InvalidInput: .*AI 01 length or check digit/, home('01/9520123456788')],
  ['a letter', /^InvalidInput: .*AI 01 length or check digit/, home('01/0952012345678A')],
  ['the site of a company', 'quiet', own({ epcList: ['https://example.com/items/1'] })],
]);

table('an amount is a count, or a positive number with a unit', [
  ['a count', 'quiet', some(1)],
  ['no amount', 'quiet', some()],
  ['a weight', 'quiet', some(1.5, 'KGM')],
  ['a unit alone', /^InvalidInput: .*a unit requires a quantity/, some(undefined, 'KGM')],
  ...[[0], [-1], [1.5], [2 ** 53], ['5'], [0, 'KGM'], [-1.5, 'KGM'], ['1.5', 'KGM'], [1, 'kg'], [1, 7], [1, '']]
    .map(([n, uom]) => [n + ' ' + uom, /^InvalidInput: .*expected a positive integer count/, some(n, uom)]),
]);

const only = 'ext:Own';
const sells = more => own({ type: 'TransactionEvent', bizTransactionList: [{ bizTransaction: ORDER }], ...more });
const makes = more => own({ type: 'TransformationEvent', action: undefined, epcList: undefined, outputEPCList: [SERIAL], ...more });
const senses = more => own({ action: 'OBSERVE', epcList: undefined, readPoint: { id: PLACE }, sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }], ...more });
table('every type of event names what it is about', [
  ['a type of your own', /^Unsupported: .*an event type of its own/, own({ type: only })],
  ['a misspelled type', /^InvalidInput: .*one of the five/, own({ type: 'ObjectEvents' })],
  ['no text', /^InvalidInput: .*one of the five/, own({ type: 5 })],
  ['another action', /^InvalidInput: .*expected ADD, OBSERVE or DELETE/, own({ action: 'MOVE' })],
  ['no objects', /^InvalidInput: .*expected objects or a physical location/, own({ epcList: undefined })],
  ['a room with a sensor', 'quiet', senses()],
  ['a room without a place', /^InvalidInput: .*expected objects or a physical location/, senses({ readPoint: undefined })],
  ['a room without a sensor', /^InvalidInput: .*expected objects or a physical location/, senses({ sensorElementList: undefined })],
  ['an empty list of sensors', /^InvalidInput: .*expected objects or a physical location/, senses({ sensorElementList: [] })],
  ['a room that is added', /^InvalidInput: .*expected objects or a physical location/, senses({ action: 'ADD' })],
  ['an order', 'quiet', sells()],
  ['an order without a number', /^InvalidInput: .*requires business transactions/, sells({ bizTransactionList: [] })],
  ['an order for nothing', /^InvalidInput: .*requires business transactions/, sells({ epcList: undefined })],
  ['an order that ends for all of it', 'quiet', sells({ action: 'DELETE', epcList: undefined })],
  ['the same with a parent', /^InvalidInput: .*requires business transactions/, sells({ action: 'DELETE', epcList: undefined, parentID: SSCC })],
  ['input and output', 'quiet', makes({ inputEPCList: [CHILD] })],
  ['one side of a longer process', 'quiet', makes({ transformationID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700002' })],
  ['one side alone', /^InvalidInput: .*expected input and output/, makes()],
  ['a process without goods', /^InvalidInput: .*expected input and output/, makes({ outputEPCList: undefined, transformationID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700002' })],
  ['a pallet that is seen without its number', 'quiet', packed([SERIAL], { action: 'OBSERVE', parentID: undefined })],
  ['one that is packed without it', /^InvalidInput: .*missing parent/, packed([SERIAL], { parentID: undefined })],
  ['a part that is seen without its machine', /^InvalidInput: .*missing parent/, packed([SERIAL], { type: 'AssociationEvent', action: 'OBSERVE', parentID: undefined })],
  ['a pallet that is emptied', 'quiet', packed(undefined, { action: 'DELETE' })],
  ['a pallet that is packed with nothing', /^InvalidInput: .*expected children or DELETE all/, packed(undefined)],
  ['a pallet in itself', /^InvalidInput: .*parent cannot contain itself/, packed([SERIAL, SSCC])],
]);

const said = { declarationTime: '2026-12-16T14:00:00+09:00', reason: 'incorrect_data' };
const shares = more => own({ sourceList: [clean({ type: 'owning_party', source: PLACE.replace('414', '417'), ...more })] });
table('the other fields of an event are checked where they are given', [
  ['no number', 'DERIVED_EVENT_ID', own({ eventID: undefined })],
  ['a number that is no address', /^InvalidInput: .*eventID — expected an absolute URI/, own({ eventID: '1001' })],
  ['a time to the microsecond', 'quiet', own({ eventTime: '2026-12-16T13:00:00.123456+09:00' })],
  ['a time that is finer', /^Unsupported: .*reads up to 6/, own({ eventTime: '2026-12-16T13:00:00.1234567+09:00' })],
  ['an offset as a number', /^InvalidInput: .*expected an offset/, own({ eventTimeZoneOffset: 9 })],
  ['an offset out of range', /^InvalidInput: .*expected an offset/, own({ eventTimeZoneOffset: '+14:01' })],
  ['a record time', 'quiet', own({ recordTime: '2026-12-16T14:00:00Z' })],
  ['a record time that is a day', /^InvalidInput: .*recordTime — expected a real date and time/, own({ recordTime: '2026-12-16' })],
  ['a parent that is no address', /^InvalidInput: .*parentID — expected an absolute URI/, packed([SERIAL], { parentID: '1' })],
  ['a place without a number', /^InvalidInput: .*readPoint.id — expected an absolute URI/, own({ readPoint: {} })],
  ['a hall without one', /^InvalidInput: .*bizLocation.id — expected an absolute URI/, own({ bizLocation: {} })],
  ['a certificate', 'quiet', own({ certificationInfo: 'https://example.com/certificates/1' })],
  ['two certificates', 'quiet', own({ certificationInfo: ['https://example.com/certificates/1', 'https://example.com/certificates/2'] })],
  ['a certificate that is no address', /^InvalidInput: .*certificationInfo\[0\] — expected an absolute URI/, own({ certificationInfo: 'A1' })],
  ['a lasting state', 'quiet', own({ persistentDisposition: { set: ['damaged'], unset: ['completeness_inferred'] } })],
  ['none', /^InvalidInput: .*expected a non-empty array/, own({ persistentDisposition: { set: [] } })],
  ['set and unset at once', /^InvalidInput: .*duplicate list member/, own({ persistentDisposition: { set: ['damaged'], unset: ['damaged'] } })],
  ['an order without a type', 'quiet', own({ bizTransactionList: [{ bizTransaction: ORDER }] })],
  ['an order with a wrong one', /^InvalidInput: .*unknown or unsupported CBV term/, own({ bizTransactionList: [{ type: 'order', bizTransaction: ORDER }] })],
  ['an owner', 'quiet', shares()],
  ['a source without a type', /^InvalidInput: .*expected a non-empty string/, shares({ type: undefined })],
  ['a source that nobody names', /^InvalidInput: .*source — expected an absolute URI/, shares({ source: undefined })],
  ['a declaration', 'quiet', own({ errorDeclaration: said })],
  ['one without a reason', 'quiet', own({ errorDeclaration: { ...said, reason: undefined } })],
  ['one with a wrong reason', /^InvalidInput: .*unknown or unsupported CBV term/, own({ errorDeclaration: { ...said, reason: 'typo' } })],
  ['one that names a text', /^InvalidInput: .*correctiveEventIDs\[0\] — expected an absolute URI/, own({ errorDeclaration: { ...said, correctiveEventIDs: ['1'] } })],
].map(([what, expected, doc]) => { const e = doc.epcisBody.eventList[0]; if (e.errorDeclaration) clean(e.errorDeclaration); return [what, expected, doc]; }));

test('a declaration without an event number may name any other event', () => {
  const e = event({ errorDeclaration: { ...said, correctiveEventIDs: ['urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700002'] } });
  assert.equal(validateEvent(e), e);
  assert.equal(validateEvent(clean({ ...e, eventID: undefined })).eventID, undefined);
  assert.throws(() => validateEvent({ ...e, eventID: e.errorDeclaration.correctiveEventIDs[0] }), /self correction/);
});

const metered = (sensorMetadata, report) => own({ sensorElementList: [clean({ sensorMetadata, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL', ...report }] })] });
const at = minute => '2026-12-16T12:' + String(minute).padStart(2, '0') + ':00+09:00';
table('a measurement lies before its event, in an interval that is not empty', [
  ['at the event', 'quiet', metered({ time: WHEN })],
  ['later', 'SENSOR_TIME_AFTER_EVENT', metered({ time: '2026-12-16T13:00:01+09:00' })],
  ['until the event', 'quiet', metered({ startTime: at(1), endTime: WHEN })],
  ['from the event on', 'SENSOR_TIME_AFTER_EVENT', metered({ startTime: WHEN })],
  ['a start alone', 'quiet', metered({ startTime: at(1) })],
  ['an interval', 'quiet', metered({ startTime: at(1), endTime: at(2) })],
  ['an empty one', /^InvalidInput: .*empty or inverted/, metered({ startTime: at(1), endTime: at(1) })],
  ['the end first', /^InvalidInput: .*empty or inverted/, metered({ startTime: at(2), endTime: at(1) })],
  ['a device', 'quiet', metered({ deviceID: 'https://id.gs1.org/8004/9520123ABC' }, { deviceID: 'https://id.gs1.org/8004/9520123ABC' })],
  ['a device without an address', /^InvalidInput: .*deviceID — expected an absolute URI/, metered({ deviceID: 'A1' })],
  ['the same in the report', /^InvalidInput: .*deviceID — expected an absolute URI/, metered(undefined, { deviceID: 'A1' })],
  ['an unknown field', /^InvalidInput: .*unknown field "unit"/, metered(undefined, { unit: 'CEL' })],
  ['no report', /^InvalidInput: .*expected a non-empty array/, own({ sensorElementList: [{ sensorReport: [] }] })],
  ...['', 7, null].map(type => ['the type ' + JSON.stringify(type), /^InvalidInput: .*sensor type required/, metered(undefined, { type })]),
  ['a component', 'quiet', metered(undefined, { type: 'Acceleration', uom: 'MSK', component: 'x' })],
  ['a component as a URN', /^InvalidInput: .*unknown term for a component/, metered(undefined, { component: 'urn:epcglobal:cbv:comp:x' })],
  ['a time that is a day', /^InvalidInput: .*expected a real date and time/, metered(undefined, { time: '2026-12-16' })],
]);

table('a context gives prefixes an address, and nothing else', [
  ['nothing', /^InvalidInput: .*@context — missing/, document(event(), [])],
  ['a number', /^InvalidInput: .*@context\[1\] — expected an object/, declared(5)],
  ['only prefixes', /^Unsupported: .*no GS1 EPCIS 2\.0 context/, document(event(), [{ ext: NS }])],
  ['only another address', /^Unsupported: .*no GS1 EPCIS 2\.0 context/, document(event(), 'https://example.com/context.jsonld')],
  ['another address first', 'CONTEXT_NOT_READ', document(event(), ['https://example.com/context.jsonld', CONTEXT])],
  ['the version of JSON-LD', 'quiet', declared({ '@version': 1.1 })],
  ['an older one', /^Unsupported: .*not @version/, declared({ '@version': 1 })],
  ['a prefix with a number', /^InvalidInput: .*a prefix needs an address/, declared({ ext: 5 })],
  ['a prefix with a list', /^InvalidInput: .*a prefix needs an address/, declared({ ext: [NS] })],
  ['a field with a number', /^InvalidInput: .*a prefix needs an address/, declared({ ext: NS, 'ext:day': 5 })],
  ['a prefix that is taken away', /^Unsupported: .*nested or cancelled/, declared({ ext: null })],
  ['the long form of a prefix', 'quiet', own({ 'ext:x': 1 }, [CONTEXT, { ext: { '@id': NS, '@prefix': true } }])],
  ['the long form without an address', /^InvalidInput: .*a prefix needs an address/, declared({ ext: { '@prefix': true } })],
  ['the long form of one name', /^InvalidInput: .*undeclared prefix/, own({ 'ext:x': 1 }, [CONTEXT, { ext: { '@id': NS } }])],
  ['a definition in a definition', /^Unsupported: .*nested or cancelled/, declared({ ext: { '@id': NS, '@prefix': true, '@context': {} } })],
  ['the type of a field', 'quiet', declared({ ext: NS, 'ext:day': { '@type': 'xsd:date' } })],
  ['the same with its own name', 'quiet', declared({ ext: NS, 'ext:day': { '@id': 'ext:day', '@type': 'xsd:date' } })],
  ['a field that gets another address', /^Unsupported: .*cannot get another address/, declared({ ext: NS, 'ext:day': { '@id': NS + 'other' } })],
  ['the same in the short form', /^Unsupported: .*cannot get another address/, declared({ ext: NS, 'ext:day': NS + 'day' })],
  ['a prefix of GS1 in both spellings', 'quiet', declared({ gs1: 'https://ref.gs1.org/voc/' }, { gs1: 'https://www.gs1.org/voc/' })],
  ['the name of a scheme', /^Unsupported: .*name of a URI scheme/, declared({ https: NS })],
  ['no name', /^InvalidInput: .*not a usable prefix name/, declared({ '': NS })],
  ['a name with a space', /^InvalidInput: .*not a usable prefix name/, declared({ 'my own': NS })],
  ['an address of another kind', /^Unsupported: .*only http, https and urn/, declared({ ext: 'ftp://example.com/' })],
  ['an address without a host', /^Unsupported: .*only http, https and urn/, declared({ ext: 'https:///vocab/' })],
  ['one address twice', 'quiet', declared({ ext: NS }, { ext: NS })],
  ['two addresses', /^Unsupported: .*has two addresses/, declared({ ext: NS }, { ext: NS + '2/' })],
  ...['/', '#', ':', '?', '='].map(end => ['an address that ends in ' + end, 'quiet', declared({ ext: (end === ':' ? 'urn:example:vocab' : 'https://example.com/vocab') + end })]),
  ['an address with an open end', 'NAMESPACE_WITHOUT_ENDING', declared({ ext: 'https://example.com/vocab' })],
]);

const step = bizStep => own({ bizStep });
table('a step is a term of the standard or an address of your own', [
  ['the short name', 'quiet', step('shipping')],
  ['your own prefix', 'quiet', step('ext:handover')],
  ['a prefix that nobody declares', 'UNDECLARED_PREFIX', step('acme:handover')],
  ['a web address', 'quiet', step('https://example.com/steps/handover')],
  ['a URN', 'quiet', step('urn:example:step:handover')],
  ['a word', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('handover')],
  ['a word that starts like a prefix', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('extx')],
  ['nothing', /^InvalidInput: .*expected a non-empty string/, step('')],
  ['a number', /^InvalidInput: .*expected a non-empty string/, step(5)],
  ['a term of another list', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('in_transit')],
  ['a term that was removed', /^InvalidInput: .*transforming is not a term of CBV 2\.0/, step('transforming')],
  ['the same as an address', /^InvalidInput: .*transforming is not a term of CBV 2\.0/, step('https://ref.gs1.org/cbv/BizStep-transforming')],
  ['an address of GS1 that is no term', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('https://ref.gs1.org/cbv/BizStep-handover')],
  ['one among the terms of GS1', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('https://www.gs1.org/voc/handover')],
  ['one among its standards', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('https://ref.gs1.org/handover')],
  ['one elsewhere at GS1', 'quiet', step('https://www.gs1.org/steps/handover')],
  ['another kind of address', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('ftp://example.com/handover')],
  ['an address with a broken escape', /^InvalidInput: .*unknown or unsupported CBV term for BizStep/, step('https://example.com/%zz')],
]);

const master = (...vocabularyList) => having({ epcisHeader: { epcisMasterData: { vocabularyList } } });
const element = more => master({ type: 'urn:epcglobal:epcis:vtype:Location', vocabularyElementList: [{ id: PLACE, ...more }] });
const attribute = value => element({ attributes: [clean({ id: 'cbvmda:name', attribute: value })] });
table('master data is checked and mentioned, and an empty head is not', [
  ['an empty head', 'quiet', having({ epcisHeader: {} })],
  ['an empty list', 'quiet', master()],
  ['a type alone', 'MASTER_DATA_NOT_READ', master({ type: 'urn:epcglobal:epcis:vtype:Location' })],
  ['a type that is no address', /^InvalidInput: .*type — expected an absolute URI/, master({ type: 'Location' })],
  ['a place', 'MASTER_DATA_NOT_READ', element()],
  ['a place without a number', /^InvalidInput: .*id — expected an absolute URI/, element({ id: 'Dock 1' })],
  ...['Dock 1', 5, { 'ext:name': 'Dock 1' }, undefined].map(value => ['an attribute ' + typeof value, 'MASTER_DATA_NOT_READ', attribute(value)]),
  ...[true, null, ['Dock 1']].map(value => ['an attribute ' + JSON.stringify(value), /^InvalidInput: .*expected an object/, attribute(value)]),
  ['an attribute without a name', /^InvalidInput: .*id — expected an absolute URI/, element({ attributes: [{ attribute: 'Dock 1' }] })],
  ['children', 'MASTER_DATA_NOT_READ', element({ children: [PLACE] })],
  ['a child that is no address', /^InvalidInput: .*children\[0\] — expected an absolute URI/, element({ children: ['Dock 1'] })],
]);

const result = (more = {}, results = {}, body = {}) => clean({ '@context': [CONTEXT], type: 'EPCISQueryDocument', ...more,
  epcisBody: { queryResults: clean({ queryName: 'q', resultsBody: clean({ eventList: [event()], ...body }), ...results }) } });
table('the head says what the document is', [
  ['a sender', 'quiet', having({ sender: 'urn:example:company:1' })],
  ['a sender with a number', /^InvalidInput: .*sender — expected a string/, having({ sender: 5 })],
  ['a later edition of 2.0', 'quiet', having({ schemaVersion: '2.0.1' })],
  ['2', /^Unsupported: .*reads schemaVersion 2\.0, not 2\./, having({ schemaVersion: '2' })],
  ['no version', /^InvalidInput: .*expected schemaVersion 2\.0/, having({ schemaVersion: '2.0 beta' })],
  ['an event alone', /^Unsupported: .*a single event without a document/, event()],
  ['a list that is no list', /^InvalidInput: .*eventList — expected an array/, having({ epcisBody: { eventList: event() } })],
  ['an answer without version and date', 'quiet', result()],
  ['an answer with both', 'quiet', result({ schemaVersion: '2.0', creationDate: WHEN })],
  ['an answer of another version', /^Unsupported: .*reads schemaVersion 2\.0, not 1\.2/, result({ schemaVersion: '1.2' })],
  ['an answer with a wrong date', /^InvalidInput: .*creationDate — expected a real date and time/, result({ creationDate: '2026-12-16' })],
  ['an answer to nothing', /^InvalidInput: .*expected queryName/, result({}, { queryName: undefined })],
  ['an answer to a subscription', 'quiet', result({}, { subscriptionID: 'daily' })],
  ['a subscription with a number', /^InvalidInput: .*expected queryName, and subscriptionID as text/, result({}, { subscriptionID: 5 })],
  ['an answer with master data', 'MASTER_DATA_NOT_READ', result({}, {}, { vocabularyList: [{ type: 'urn:epcglobal:epcis:vtype:Location' }] })],
  ['an answer with a sender', /^InvalidInput: .*unknown field "sender"/, result({ sender: 'A' })],
  ['a document that hides something', /^InvalidInput: .*unknown field "disclosure"/, having({ disclosure: {} })],
]);

test('corrections may share an event, and may not lead back to themselves', () => {
  const id = n => 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab70010' + n;
  const corrected = (n, ...by) => event({ eventID: id(n), errorDeclaration: { ...said, correctiveEventIDs: by.map(id) } });
  const read = (...eventList) => history([having({ epcisBody: { eventList } })]);
  const [first, second, last] = [1, 2, 3].map(n => event({ eventID: id(n) }));
  const h = read(first, second, last, corrected(1, 2, 3), corrected(2, 3));
  assert.deepEqual([h.effective.map(e => e.eventID), h.unresolved], [[id(3)], []]);
  assert.deepEqual(read(first, corrected(1, 9)).unresolved, [id(9)]);
  assert.throws(() => read(first, second, corrected(1, 2), corrected(2, 1)), e => e.code === 'Conflict' && /cycle in corrections/.test(e.message));
});

test('every event gives its first problem, and an error of this program is not one of them', () => {
  const doc = having({ epcisBody: { eventList: [event(), event({ action: 'MOVE' })] } });
  assert.deepEqual(documentErrors(doc).map(e => [e.path, e.code]), [['eventList[1].action', 'InvalidInput']]);
  assert.deepEqual(documentErrors(having({ schemaVersion: '1.2' })).map(e => e.code), ['Unsupported']);
  assert.throws(() => documentErrors({ get type() { throw new RangeError('own'); } }), RangeError);
});

test('the CBV check counts every finding and every term, and shows the first 200 findings', () => {
  const many = Array.from({ length: 201 }, (_, i) => event({ eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7' + String(i).padStart(5, '0'), bizStep: i ? undefined : 'shipping' }));
  const r = review([having({ epcisBody: { eventList: [...many, event({ bizStep: 'shipping' })] } })]);
  assert.deepEqual([r.errors, r.findings.length, r.omittedFindings], [200, 200, 0]);
  assert.deepEqual(r.usage.map(u => [u.term, u.compact, u.web]), [['shipping', 2, 0]]);
  const more = review([having({ epcisBody: { eventList: [...many.slice(1), { ...many[1], eventID: event().eventID }] } })]);
  assert.deepEqual([more.errors, more.findings.length, more.omittedFindings], [201, 200, 1]);
});

test('a private term has to be settled before it is sent, and is a warning when it was received or measured', () => {
  const found = (more, mode) => review([own(more)], mode).findings.map(f => f.code + ' ' + f.severity);
  const step = { bizStep: 'https://example.com/steps/handover' }, mood = { sensorElementList: [{ sensorReport: [{ type: NS + 'Mood', stringValue: 'calm' }] }] };
  assert.deepEqual([found(step, 'compliant'), found(step, 'compatible')], [['PrivateTerm error'], ['PrivateTerm warning']]);
  assert.deepEqual([found(mood, 'compliant'), found(mood, 'compatible')], [['PrivateTerm warning'], ['PrivateTerm warning']]);
  // The database takes what a partner sent and refuses the same from the own plant.
  const one = event(step), ext = context([CONTEXT]);
  enforce(one, ext, 'event', 'compatible');
  assert.throws(() => enforce(one, ext, 'event', 'compliant'), e => e.code === 'PrivateTerm');
  for (const call of [() => review([own()], 'strict'), () => enforce(one, ext, 'event', 'strict')]) assert.throws(call, /expected compliant or compatible/);
  assert.throws(() => normalize(own(), 'urn'), /expected compact or web/);
});

test('a term says whether version 1.2.2 of the standard had it', () => {
  const added = name => entries.find(e => e.term === name).addedSince122;
  assert.deepEqual(['shipping', 'in_transit', 'po'].map(added), [false, false, false]);
  assert.deepEqual(['sampling', 'x', 'Temperature', 'ALARM_CONDITION'].map(added), [true, true, true, true]);
});

test('a finding names its event, or only the place when it is about the document', () => {
  const one = doc => { const h = history([doc]); return [...h.alerts, ...h.notices][0].examples; };
  assert.deepEqual(one(own({ 'ext:own': { inner: 1 } })), [{ eventID: event().eventID, path: 'eventList[0]' }]);
  assert.deepEqual(one(declared({ ext: 'https://example.com/vocab' })), [{ path: '@context' }]);
});

test('the address of the master data names is kept as it is written, because an event hash contains it', () => {
  const at = map => ({ ...context([CONTEXT, map]) });
  assert.deepEqual(at({ cbvmda: 'urn:epcglobal:cbv:mda' }), { cbvmda: 'urn:epcglobal:cbv:mda' });
  assert.deepEqual(at({ gs1: 'https://gs1.org/voc/' }), {});
  assert.deepEqual(at({ ext: NS }), { ext: NS });
});

test('a document that is captured is no answer to a query, and a field beside the events is named', () => {
  assert.throws(() => validateDocument(result()), /expected EPCISDocument with schemaVersion/);
  assert.equal(validateDocument(result(), true).length, 1);
  const beside = name => history([having({ epcisBody: { eventList: [event()], [name]: 1 } })]).alerts.map(a => [a.reason, a.examples[0].path]);
  assert.deepEqual(beside('note'), [['UNREAD_FIELD', 'epcisBody.note']]);
  assert.deepEqual(beside('a note'), [['UNREAD_FIELD', 'epcisBody']]);
});
