'use strict';

// One term has several spellings. Every command has to read the same ones,
// and the sending check has to notice what is wrong with an identifier or an
// event ID, not only that something is there.
const test = require('node:test');
const assert = require('node:assert/strict');
const { entries, lookup } = require('../kits/full/epcis/cbv/catalog.cjs');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { normalize } = require('../kits/full/epcis/cbv/fields.cjs');
const { classify, term } = require('../kits/full/epcis/profile.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { eventHash } = require('../kits/full/epcis/hash.cjs');
const { compile } = require('../kits/full/epcis/query.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const SERIAL = 'https://id.gs1.org/01/09520123456788/21/1001';
const event = (more = {}) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab7000aa', eventTime: '2026-12-16T13:00:00+09:00',
  eventTimeZoneOffset: '+09:00', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit', epcList: [SERIAL], ...more });
const document = e => ({ '@context': [CONTEXT, { ext: 'https://example.com/vocab/' }], type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList: [JSON.parse(JSON.stringify(e))] } });
const codes = (e, mode) => review([document(e)], mode).findings.map(f => f.code);
const measured = (type, more = {}) => event({ sensorElementList: [{ sensorReport: [{ type, value: 4, uom: 'CEL', ...more }] }] });
const alerts = e => history([document(e)]).alerts.map(a => a.reason);

// CBV 2.0 section 7.7.1 writes a measurement type as gs1:X or as an address
// under gs1.org/voc. The context of EPCIS 2.0.1 expands it to ref.gs1.org/voc.
function spellings({ group, term: name, web }) {
  return ['MeasurementType', 'SensorAlertType'].includes(group)
    ? [name, 'gs1:' + name, web, 'https://gs1.org/voc/' + name]
    : [name, 'cbv:' + web.split('/').at(-1), web];
}

test('every spelling of all 180 terms is read as the same term', () => {
  for (const entry of entries) {
    for (const value of spellings(entry)) {
      assert.equal(classify(entry.group, value).entry, entry, value);
      assert.equal(term(entry.group, value), entry.term, value);
    }
    if (!entry.urn) continue;
    // The URN is known, but the JSON binding does not allow it.
    assert.equal(lookup(entry.urn).entry, entry);
    assert.throws(() => term(entry.group, entry.urn), /does not allow the URN spelling/);
  }
});

test('validate, the CBV check, the hash, the query and the trace agree about the spellings', () => {
  const shipping = spellings(lookup('shipping').entry), temperature = spellings(lookup('Temperature').entry);
  const hash = eventHash(event()).eventID;
  for (const bizStep of shipping) {
    const e = event({ bizStep });
    assert.deepEqual([alerts(e), codes(e), codes(e, 'compatible')], [[], [], []], bizStep);
    assert.equal(eventHash(e).eventID, hash, bizStep);
    for (const wanted of shipping) assert.equal(compile({ EQ_bizStep: [wanted] })(history([document(e)]).raw).length, 1, bizStep + ' ' + wanted);
    assert.deepEqual(trace(history([document(e)]), SERIAL).shipped, [SERIAL], bizStep);
    assert.equal(normalize(document(e), 'compact').epcisBody.eventList[0].bizStep, 'shipping');
  }
  const measure = eventHash(measured('Temperature')).eventID;
  for (const type of temperature) {
    const e = measured(type);
    assert.deepEqual([alerts(e), codes(e), codes(e, 'compatible')], [[], [], []], type);
    // The hash completes a short name and keeps an address as it is written.
    assert.equal(eventHash(e).eventID === measure, !type.startsWith('https://gs1.org/'), type);
    // Another spelling for the same event must not cost it its ID.
    for (const to of ['compact', 'web']) assert.equal(eventHash(normalize(document(e), to).epcisBody.eventList[0]).eventID, eventHash(e).eventID, type + ' ' + to);
    assert.deepEqual(codes(measured(type, { uom: 'KGM' })), ['UnitMismatch'], type);
  }
});

test('a sensor term that nobody defined is an alert in validate and an error in the CBV check', () => {
  for (const [report, code] of [[['gs1:Mood'], 'ReservedNamespace'], [['other:Mood'], 'UnboundPrefix'], [['urn:example:Mood'], 'MeasurementURI'],
    [['Temperature', { component: 'cbv:Comp-w' }], 'ReservedNamespace']]) {
    const e = measured(...report);
    assert.deepEqual(alerts(e), ['UNKNOWN_SENSOR_TERM'], JSON.stringify(report));
    for (const mode of ['compliant', 'compatible']) assert.ok(codes(e, mode).includes(code), JSON.stringify(report));
  }
  // The schema fixes the short names.
  for (const report of [['Mood'], ['temperature'], ['https://gs1.org/voc/Mood'], ['Temperature', { component: 'w' }], ['Temperature', { exception: 'ALARM' }]]) {
    assert.throws(() => alerts(measured(...report)), e => e.code === 'InvalidInput', JSON.stringify(report));
  }
  // A private term with an address is a normal fact.
  const own = history([document(measured('ext:Mood', { uom: undefined, value: undefined, stringValue: 'calm' }))].map(d => JSON.parse(JSON.stringify(d))));
  assert.deepEqual([own.alerts, own.notices.map(n => n.reason)], [[], ['OWN_SENSOR_TERM']]);
});

test('the sending and the receiving check see a wrong check digit in every GS1 key', () => {
  const HOME = 'https://id.gs1.org/';
  const transaction = bizTransaction => event({ bizTransactionList: [{ type: 'po', bizTransaction }] });
  const object = id => event({ epcList: [id] });
  const process = transformationID => ({ ...event(), type: 'TransformationEvent', action: undefined, epcList: undefined, transformationID, outputEPCList: [SERIAL] });
  for (const [name, make, right, wrong] of [
    ['GRAI', object, HOME + '8003/09520123456788A1', HOME + '8003/09520123456789A1'],
    ['ITIP', object, HOME + '8006/095201234567880102/21/A1', HOME + '8006/095201234567890102/21/A1'],
    ['GSRN', transaction, HOME + '8018/952012345678901233', HOME + '8018/952012345678901234'],
    ['GSRNP', transaction, HOME + '8017/952012345678901233', HOME + '8017/952012345678901234'],
    ['GDTI', transaction, HOME + '253/9520123456788A1', HOME + '253/9520123456789A1'],
    ['SGCN', transaction, HOME + '255/952012345678811', HOME + '255/952012345678911'],
    ['GSIN', transaction, HOME + '402/95201234567890122', HOME + '402/95201234567890120'],
    ['GLN of a transaction', transaction, 'urn:epcglobal:cbv:bt:9520123456788:PO-1', 'urn:epcglobal:cbv:bt:9520123456789:PO-1'],
    ['GLN of a transaction, length', transaction, 'urn:epcglobal:cbv:bt:9520123456788:PO-1', 'urn:epcglobal:cbv:bt:952012345678:PO-1'],
    ['GLN of a transformation', process, 'urn:epcglobal:cbv:xform:9520123456788:W-1', 'urn:epcglobal:cbv:xform:9520123456789:W-1'],
    ['a colon in the number of a transformation', process, 'urn:epcglobal:cbv:xform:9520123456788:W-1', 'urn:epcglobal:cbv:xform:9520123456788:W:1'],
    ['serial number', object, HOME + '01/09520123456788/21/' + 'A'.repeat(20), HOME + '01/09520123456788/21/' + 'A'.repeat(21)],
  ]) {
    for (const mode of ['compliant', 'compatible']) {
      assert.deepEqual(codes(make(right), mode), [], name + ' ' + mode);
      assert.deepEqual(codes(make(wrong), mode), ['IdentifierSyntax'], name + ' ' + mode);
    }
    // The plain check compares it as text and says so.
    assert.deepEqual([alerts(make(right)), alerts(make(wrong))], [[], ['UNREADABLE_IDENTIFIER']], name);
  }
});

test('an event hash with another registered digest is allowed and marked as not recomputed', () => {
  const id = (name, bits, version = 'CBV2.0') => 'ni:///' + name + ';' + '0123456789abcdef'.repeat(8).slice(0, bits / 4) + '?ver=' + version;
  // RFC 6920 section 9.4 and the IANA registry that CBV 2.0 rule 22 names.
  for (const eventID of [id('sha-256-128', 128), id('sha-384', 384), id('sha-512', 512), id('sha3-256', 256)]) {
    const report = review([document(event({ eventID }))]);
    assert.deepEqual([report.valid, report.findings.map(f => [f.severity, f.code])], [true, [['warning', 'EventHashNotRecomputed']]], eventID);
    assert.match(report.findings[0].message, /nobody has checked/);
  }
  for (const eventID of [id('sha-512', 256), id('md5', 128), 'ni:///sha3-256;xyz?ver=CBV2.0', 'https://example.com/events/1']) {
    assert.deepEqual(codes(event({ eventID })), ['EventIDShape'], eventID);
  }
});

test('a GS1 address under a prefix of the partner is not taken for a private term', () => {
  const doc = document(event({ bizStep: 'mine:BizStep-shipping' }));
  doc['@context'].push({ mine: 'https://ref.gs1.org/cbv/' });
  assert.throws(() => history([doc]), e => e.code === 'Unsupported' && /Write the short name/.test(e.reason));
});
