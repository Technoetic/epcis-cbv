'use strict';

// Two sides of EPCIS documents: contracts partnerReconcile and snapshotRevisit,
// and what --format prov-json says about them and about receipts and judgments.
// The commands run in this process, so the file starts no other one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { partnerReconcile, snapshotRevisit } = require('../kits/full/epcis/reconcile.cjs');
const { toProvJson } = require('../kits/full/epcis/prov.cjs');
const { digestOf, validationReceipt } = require('../kits/full/epcis/assurance.cjs');
const { createEd25519KeyPair } = require('../kits/full/epcis/signing.cjs');
const { runExtra } = require('../kits/full/epcis/extras.cjs');
const { ProfileError } = require('../kits/full/epcis/profile.cjs');

const example = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'kits/full/examples/epcis', name), 'utf8'));
const R7 = example('r7.json'), CORRECTION = example('r7-correction.json'), COLD = example('cold-chain.json');
const clone = value => JSON.parse(JSON.stringify(value));
const events = doc => doc.epcisBody.eventList;
const changed = (doc, change) => { const copy = clone(doc); change(events(copy), copy); return copy; };
const doc = (...list) => ({ ...clone(R7), epcisBody: { eventList: clone(list) } });
const EMPTY = doc();
const reasons = report => report.alerts.map(x => x.reason);
const sorted = list => [...list].sort();

const event = (n, more) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  eventTime: '2026-03-01T10:00:00Z', eventTimeZoneOffset: '+09:00', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit',
  epcList: ['https://id.gs1.org/01/09520123456788/21/1001'], readPoint: { id: 'https://id.gs1.org/414/9520123456788' }, ...more });
const quantity = (n, amount, uom, more = {}) => event(n, { epcList: undefined, quantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: amount, ...(uom ? { uom } : {}) }], ...more });
const LANE = 'https://ns.example.com/epcis/';

// What every report has to be, whatever it found.
function consistent(report, sides) {
  const { counts, alerts, checked, matched, withdrawnOnBoth, appeared, vanished, explainedDifferences, unexplainedConflicts, catalogRelationship } = report;
  const of = Object.fromEntries(checked.map(x => [x.check, x.status])), found = reasons(report);
  assert.equal(counts.matched, matched.length);
  assert.equal(counts.withdrawnOnBoth, withdrawnOnBoth.length);
  assert.equal(counts.appeared, appeared.length);
  assert.equal(counts.vanished, vanished.length);
  assert.equal(counts.explainedDifferences, explainedDifferences.length);
  assert.equal(counts.nUnexplained, unexplainedConflicts.length);
  assert.equal(report.needsConfirmation, alerts.length > 0);
  assert.equal(report.reviewRequired, alerts.length > 0);
  assert.equal(found.includes('UNEXPLAINED_CONFLICTS'), counts.nUnexplained > 0);
  if (counts.nUnexplained) assert.notEqual(catalogRelationship, 'equal');
  if (catalogRelationship === 'equal') assert.deepEqual([appeared, vanished, unexplainedConflicts], [[], [], []]);
  if (Object.values(of).includes('conflict') || of.input_reading === 'incomplete') assert.ok(alerts.length, 'a check failed without an alert');
  if (counts.nUnexplained) assert.ok(Object.values(of).includes('conflict'), 'a conflict without a check');
  for (const x of unexplainedConflicts) assert.ok(x.eventID && x.code && x.detail, JSON.stringify(x));
  for (const x of explainedDifferences) assert.ok(x.reasons.length, JSON.stringify(x));
  for (const x of alerts) assert.ok(x.reason && x.detail, JSON.stringify(x));
  for (const x of matched) assert.equal(x.status === 'explained', explainedDifferences.some(y => y.eventID === x.eventID));
  if (sides.some(docs => !docs.some(d => events(d).length))) {
    assert.equal(catalogRelationship, null);
    assert.ok(found.includes('NO_EVENTS'));
    assert.equal(checked.some(x => x.status === 'passed' && x.check !== 'input_reading'), false, 'nothing was compared, so nothing passed');
  }
  return report;
}
const partner = (left, right, options) => consistent(partnerReconcile([left].flat(), [right].flat(), options), [[left].flat(), [right].flat()]);
const revisit = (before, after, options) => consistent(snapshotRevisit([before].flat(), [after].flat(), options), [[before].flat(), [after].flat()]);

async function run(...args) {
  const kept = [console.log, console.error, process.exitCode], out = [], err = [];
  console.log = x => out.push(x); console.error = x => err.push(x);
  process.exitCode = undefined;
  try {
    await runExtra(args[0], args.slice(1));
    return { code: process.exitCode ?? 0, out: out.join('\n'), err: err.join('\n') };
  } finally { [console.log, console.error, process.exitCode] = kept; }
}
function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, JSON.stringify(value)); return file; };
}

test('a side without events was not compared: NO_EVENTS with the side, no relation, exit 3', async t => {
  for (const [left, right, sides] of [[EMPTY, EMPTY, ['left', 'right']], [EMPTY, R7, ['left']], [R7, EMPTY, ['right']]]) {
    const report = partner(left, right);
    assert.deepEqual(report.alerts.filter(x => x.reason === 'NO_EVENTS').map(x => x.side), sides);
  }
  assert.deepEqual(revisit(EMPTY, EMPTY).alerts.map(x => [x.reason, x.side]), [['NO_EVENTS', 'before'], ['NO_EVENTS', 'after']]);
  assert.equal(revisit(R7, EMPTY).counts.vanished, 8);

  const file = folder(t), full = file('full.json', R7), empty = file('empty.json', EMPTY);
  for (const [name, one, other] of [['partnerReconcile', '--left', '--right'], ['snapshotRevisit', '--before', '--after']]) {
    for (const [a, b] of [[empty, empty], [empty, full], [full, empty]]) {
      for (const more of [[], ['--fail-on-review'], ['--format', 'prov-json']]) {
        const { code, err } = await run('contracts', name, one, a, other, b, ...more);
        assert.equal(code, 3, name + ' ' + more);
        assert.match(err, /NO_EVENTS/);
      }
    }
    const { code, out, err } = await run('contracts', name, one, full, other, full);
    assert.deepEqual([code, err, /NO_EVENTS/.test(out)], [0, '', false], name);
    // An empty export beside a full one is named, and the answer is about the full one.
    const beside = await run('contracts', name, one, full, one, empty, other, full);
    assert.deepEqual([beside.code, beside.err], [0, 'epcis: review required — 1 reason(s): NO_EVENTS (' + empty + ')'], name);
  }
});

test('what the reader found on one side is passed on with that side', () => {
  const report = partner(doc(events(CORRECTION)[0]), R7);
  assert.deepEqual(report.alerts.filter(x => x.side === 'left').map(x => x.reason), ['NO_EVENT_IN_USE', 'MISSING_ORIGINALS', 'UNRESOLVED_CORRECTIONS']);
  assert.equal(report.catalogRelationship, null);
  assert.equal(report.checked.find(x => x.check === 'input_reading').status, 'incomplete');

  // Equal on both sides or not: nobody can tell which of the two times counts.
  const unclear = doc(event(1, { sensorElementList: [{ sensorMetadata: { time: '2026-03-01T09:00:00Z' }, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL', time: '2026-03-01T09:05:00Z' }] }] }));
  assert.deepEqual(partner(unclear, unclear).alerts.map(x => [x.reason, x.side]), [['SENSOR_FIELD_CONFLICT', 'left'], ['SENSOR_FIELD_CONFLICT', 'right']]);
  const lone = partner(CORRECTION, CORRECTION);
  assert.deepEqual(lone.alerts.map(x => [x.reason, x.side]), [['MISSING_ORIGINALS', 'left'], ['MISSING_ORIGINALS', 'right']]);
  assert.equal(lone.catalogRelationship, 'equal');
  assert.equal(lone.counts.nUnexplained, 0);
});

test('complete, equal documents raise nothing', () => {
  for (const name of ['r7.json', 'cold-chain.json', 'transformation.json', 'links.json', 'cold-chain-series.json']) {
    const one = example(name);
    for (const report of [partner(one, one), revisit(one, one)]) {
      assert.deepEqual([report.alerts, report.explainedDifferences, report.catalogRelationship], [[], [], 'equal'], name);
      assert.equal(report.matched.every(x => x.status === 'exact'), true, name);
      assert.equal(report.checked.some(x => ['conflict', 'explained', 'incomplete'].includes(x.status)), false, name);
    }
  }
  const both = partner([R7, CORRECTION], [CORRECTION, R7]);
  assert.deepEqual([both.alerts, both.catalogRelationship, both.withdrawnOnBoth.length], [[], 'equal', 1]);

  // An address in @context that no name of the document needs. Every report has to say it, but nothing is missing.
  const linked = { ...clone(R7), '@context': [...R7['@context'], 'https://example.org/context.jsonld'] };
  const report = partner(linked, linked);
  assert.deepEqual([report.alerts, report.notices.map(x => [x.reason, x.side])], [[], [['CONTEXT_NOT_READ', 'left'], ['CONTEXT_NOT_READ', 'right']]]);
  linked['@context'][2] = { lane: 'https://ns.example.com/lane/' };
  events(linked)[0]['lane:no'] = 'A1';
  assert.deepEqual(partner(linked, linked).alerts, []);
  linked['@context'].pop();
  assert.deepEqual(partner(linked, linked).alerts.map(x => [x.reason, x.side]), [['UNDECLARED_PREFIX', 'left'], ['UNDECLARED_PREFIX', 'right']]);
});

test('the relation says which side holds the events of the other', () => {
  const [a, b, c] = [1, 2, 3].map(n => event(n)), other = { ...b, disposition: 'damaged' };
  const relation = (left, right) => partner(doc(...left), doc(...right)).catalogRelationship;
  for (const [left, right, expected] of [[[a, b], [b, a], 'equal'], [[a], [a, b], 'subset'], [[a, b], [a], 'superset'], [[a], [b], 'disjoint'], [[a, b], [b, c], 'overlapping'],
    // An event that says two things is no common ground, whichever side has more.
    [[a, b], [a, other], 'overlapping'], [[b], [a, other], 'overlapping'], [[a, b], [other], 'overlapping']]) assert.equal(relation(left, right), expected);
  assert.deepEqual(revisit(doc(a, b, c), doc(a, other)).alerts.map(x => [x.reason, x.count, x.examples]),
    [['UNEXPLAINED_CONFLICTS', 2, [b.eventID, c.eventID]], ['UNEXPLAINED_VANISHED', 1, [c.eventID]]]);
});

test('a withdrawal is compared like everything else', () => {
  const declared = change => changed(CORRECTION, list => change(list[0]));
  const both = partner([R7, CORRECTION], [R7, CORRECTION]);
  assert.deepEqual(both.withdrawnOnBoth.map(x => [x.eventID, x.status]), [[events(CORRECTION)[0].eventID, 'exact']]);
  for (const [change, field] of [
    [x => { x.errorDeclaration.reason = 'did_not_occur'; }, 'errorDeclaration.reason'],
    [x => { x.errorDeclaration.declarationTime = '2026-12-31T00:00:00Z'; }, 'errorDeclaration.declarationTime'],
    [x => { x.errorDeclaration.correctiveEventIDs = ['urn:uuid:00000000-0000-4000-8000-000000000099']; }, 'errorDeclaration.correctiveEventIDs'],
    [x => { delete x.errorDeclaration.correctiveEventIDs; }, 'errorDeclaration.correctiveEventIDs'],
  ]) {
    const report = partner([R7, CORRECTION], [R7, declared(change)]);
    assert.deepEqual(report.unexplainedConflicts.map(x => [x.code, x.differences[0].field]), [['DECLARATION_CONFLICT', field]]);
    assert.equal(report.checked.find(x => x.check === 'error_declaration_lineage').status, 'conflict');
  }

  // Only one side withdrew it. The other one still counts with it, or never had it.
  const gone = events(CORRECTION)[0].eventID, oneSided = report => report.alerts.filter(x => x.reason === 'WITHDRAWN_ON_ONE_SIDE').map(x => [x.count, x.examples]);
  assert.deepEqual(partner(R7, [R7, CORRECTION]).explainedDifferences.map(x => x.reasons), [['RETRACTED_BY_ERROR_DECLARATION']]);
  assert.deepEqual(partner([R7, CORRECTION], R7).explainedDifferences.map(x => x.reasons), [['RETRACTED_ON_LEFT_BY_ERROR_DECLARATION']]);
  // Without a replacement nothing else tells the partner that still has the event.
  const only = doc({ ...events(CORRECTION)[0], errorDeclaration: { ...events(CORRECTION)[0].errorDeclaration, correctiveEventIDs: undefined } });
  for (const report of [partner(R7, [R7, only]), partner([R7, only], R7)]) {
    assert.deepEqual([reasons(report), oneSided(report)], [['WITHDRAWN_ON_ONE_SIDE'], [[1, [gone]]]]);
    assert.equal(report.counts.nUnexplained, 0);
  }
  // An event that a later snapshot withdraws is ordinary, and so is one that both sides withdrew.
  assert.deepEqual(revisit(R7, [R7, only]).alerts, []);
  assert.deepEqual(partner([R7, only], [only, R7]).alerts, []);
  const without = changed(R7, list => list.splice(list.findIndex(x => x.eventID === events(CORRECTION)[0].eventID), 1));
  events(without).push(events(CORRECTION)[1]);
  assert.deepEqual(partner([R7, CORRECTION], without).explainedDifferences.map(x => x.reasons), [['RETRACTED_ON_LEFT_UNKNOWN_ON_RIGHT']]);
  assert.deepEqual(partner([R7, CORRECTION], without).alerts, []); // neither side counts with it
  assert.deepEqual(partner(without, [R7, CORRECTION]).explainedDifferences.map(x => x.reasons), [['RETRACTED_ON_RIGHT_UNKNOWN_ON_LEFT']]);
  assert.deepEqual(revisit(without, [R7, CORRECTION]).explainedDifferences.map(x => x.reasons), [['APPEARED_ALREADY_RETRACTED']]);

  // A repository keeps what was withdrawn.
  assert.deepEqual(revisit([R7, CORRECTION], without).unexplainedConflicts.map(x => x.code), ['UNEXPLAINED_VANISHED']);
  assert.deepEqual(revisit([R7, CORRECTION], [R7, doc(events(CORRECTION)[1])]).unexplainedConflicts.map(x => x.code), ['UNEXPLAINED_RESURRECTION']);

  // Two sides that withdrew two different things did not withdraw the same event.
  const other = changed(R7, list => { list.find(x => x.eventID === events(CORRECTION)[0].eventID).disposition = 'damaged'; });
  const declaration = declared(x => { x.disposition = 'damaged'; });
  assert.deepEqual(partner([R7, CORRECTION], [other, declaration]).unexplainedConflicts.map(x => [x.differences[0].field, x.withdrawnOn]), [['disposition', 'both']]);
  // The conflict does not hide that one side withdrew the event.
  const half = partner(R7, [other, declaration]);
  assert.deepEqual(half.unexplainedConflicts.map(x => [x.differences[0].field, x.withdrawnOn]), [['disposition', 'right']]);
  assert.deepEqual(oneSided(half), [[1, [gone]]]);
  assert.match(half.checked.find(x => x.check === 'error_declaration_lineage').detail, /1 withdrawn on one side only/);
});

// Everything that an event of the standard can hold, and fields that this tool has no rule for.
const FULL = { ...clone(COLD), epcisBody: { eventList: [
  { type: 'TransformationEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-00000000000a', eventTime: '2026-03-01T10:00:00Z', eventTimeZoneOffset: '+09:00',
    inputEPCList: ['https://id.gs1.org/01/09520123456788/21/1001', 'https://id.gs1.org/01/09520123456788/21/1002'],
    inputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/IN1', quantity: 5, uom: 'KGM' }, { epcClass: 'https://id.gs1.org/01/09520123456788/10/IN2', quantity: 7 }],
    outputEPCList: ['https://id.gs1.org/01/09520123456795/21/2001'], outputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/OUT', quantity: 12, uom: 'KGM' }],
    transformationID: 'https://id.gs1.org/253/9520123456788T1', bizStep: 'commissioning', disposition: 'active',
    persistentDisposition: { set: ['completeness_verified'], unset: ['completeness_inferred'] },
    readPoint: { id: 'https://id.gs1.org/414/9520123456788' }, bizLocation: { id: 'https://id.gs1.org/414/9520123456788' },
    bizTransactionList: [{ type: 'po', bizTransaction: 'urn:epcglobal:cbv:bt:9520123456788:PO1' }, { type: 'inv', bizTransaction: 'urn:epcglobal:cbv:bt:9520123456788:INV1' }],
    sourceList: [{ type: 'owning_party', source: 'https://id.gs1.org/417/9520123456788' }], destinationList: [{ type: 'owning_party', destination: 'https://id.gs1.org/417/9520123456795' }],
    certificationInfo: 'https://certificates.example.org/1',
    ilmd: { 'ext:harvest': { 'ext:field': 'North', 'ext:rows': [1, 2] }, 'cbvmda:lotNumber': 'OUT' }, 'ext:lane': 'A1' },
  { type: 'AssociationEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-00000000000b', eventTime: '2026-03-01T11:00:00Z', eventTimeZoneOffset: '+09:00', action: 'ADD',
    parentID: 'https://id.gs1.org/00/095201234567891235', childEPCs: ['https://id.gs1.org/01/09520123456795/21/2001'],
    childQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/OUT', quantity: 12, uom: 'KGM' }], bizStep: 'assembling', disposition: 'in_progress',
    readPoint: { id: 'https://id.gs1.org/414/9520123456788' } },
  { type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-00000000000c', eventTime: '2026-03-01T12:00:00Z', eventTimeZoneOffset: '+09:00', action: 'OBSERVE',
    epcList: ['https://id.gs1.org/01/09520123456795/21/2001'], bizStep: 'sensor_reporting', readPoint: { id: 'https://id.gs1.org/414/9520123456788' },
    sensorElementList: [
      { sensorMetadata: { time: '2026-03-01T11:30:00Z', startTime: '2026-03-01T11:00:00Z', endTime: '2026-03-01T12:00:00Z', deviceID: 'https://id.gs1.org/8004/9520123456788D1',
        deviceMetadata: 'https://id.gs1.org/8004/9520123456788D1', rawData: 'https://data.example.org/1', dataProcessingMethod: 'https://data.example.org/m', bizRules: 'https://data.example.org/r' },
      sensorReport: [
        { type: 'Temperature', value: 4.5, minValue: 3, maxValue: 6, meanValue: 4.2, sDev: 0.4, uom: 'CEL', component: 'x', 'ext:probe': 'P1' },
        { type: 'Temperature', percRank: 50, percValue: 4.4, uom: 'CEL' }] },
      { sensorReport: [
        { type: 'Temperature', value: 5, uom: 'CEL', time: '2026-03-01T11:31:00Z', deviceID: 'https://id.gs1.org/8004/9520123456788D2' },
        { type: 'https://example.org/Alarm', exception: 'ALARM_CONDITION', booleanValue: true, stringValue: 'door', hexBinaryValue: 'F0', uriValue: 'https://id.gs1.org/8004/9520123456788D3',
          coordinateReferenceSystem: 'https://example.org/crs' }] }] },
] } };

// Every leaf and every member of an event, as [path, an event without it or with another value].
function* singleChanges(value, at, put) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* singleChanges(value[i], at + '[' + i + ']', x => put(value.map((y, k) => (k === i ? x : y))));
    if (value.length > 1) yield [at + ' without its last member', put(value.slice(0, -1))];
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const k of Object.keys(value)) yield* singleChanges(value[k], at + '.' + k, x => put({ ...value, [k]: x }));
    return;
  }
  yield [at, put(another(value))];
}
const OTHER = new Map(Object.entries({
  ADD: 'DELETE', OBSERVE: 'ADD', commissioning: 'creating_class_instance', active: 'in_progress', assembling: 'installing', in_progress: 'active', sensor_reporting: 'inspecting',
  completeness_verified: 'damaged', completeness_inferred: 'expired', po: 'desadv', inv: 'desadv', owning_party: 'possessing_party',
  Temperature: 'AbsoluteHumidity', ALARM_CONDITION: 'ERROR_CONDITION', x: 'y', KGM: 'GRM', CEL: 'KEL', F0: 'F1',
}));
function another(value) {
  if (typeof value === 'boolean') return !value;
  if (typeof value === 'number') return value + 1;
  if (OTHER.has(value)) return OTHER.get(value);
  // Two minutes later, so that an interval keeps its order.
  if (/^\d{4}-\d\d-\d\dT/.test(value)) return value.replace(/(T\d\d:\d)(\d)/, (all, before, minute) => before + (+minute + 2));
  // Another serial, lot, place or address of the same length and a valid check digit.
  if (/^https:\/\/id\.gs1\.org\/41[47]\//.test(value)) return value.replace(/\d{13}$/, x => (x === '9520123456788' ? '9520123456795' : '9520123456788'));
  if (/^https:\/\/id\.gs1\.org\/00\//.test(value)) return value.replace(/\d{18}$/, '095201234567891242');
  return value.slice(0, -1) + (value.endsWith('9') ? '8' : '9');
}

test('every single change of an event is a conflict that names its field', () => {
  assert.deepEqual(partner(FULL, FULL).alerts, []);
  let seen = 0;
  const missed = [], refused = [];
  events(FULL).forEach((ev, n) => {
    const fixed = ['type', 'eventID', 'eventTimeZoneOffset'];
    const leaves = Object.keys(ev).filter(k => !fixed.includes(k)).flatMap(k => [...singleChanges(ev[k], k, x => ({ ...ev, [k]: x })), [k + ' missing', { ...ev, [k]: undefined }]]);
    for (const [at, other] of leaves) {
      const right = changed(FULL, list => { list[n] = JSON.parse(JSON.stringify(other)); });
      for (const [one, two] of [[FULL, right], [right, FULL]]) {
        let report;
        try { report = partner(one, two); } catch (e) {
          if (!(e instanceof ProfileError)) throw e;
          refused.push(at + ': ' + e.message);
          continue;
        }
        seen++;
        const field = /^[A-Za-z]+(?::[A-Za-z]+)?/.exec(at)[0];
        const [found] = report.unexplainedConflicts;
        if (report.counts.nUnexplained !== 1 || found.eventID !== ev.eventID || !found.differences.some(x => x.field.startsWith(field)) || !found.detail.includes(field)) {
          missed.push(at + ' ' + JSON.stringify([report.unexplainedConflicts, report.explainedDifferences]).slice(0, 300));
        }
      }
    }
  });
  assert.deepEqual(missed, []);
  // The reader refuses only what the standard does not allow: an event that lacks what it needs.
  assert.deepEqual(refused.filter(x => !/^(?:eventTime|action|parentID) missing: /.test(x)), []);
  assert.ok(seen > 200, 'only ' + seen + ' changes were compared');
});

test('the same content in other words is explained, and nothing is left over', () => {
  const equal = (one, other, reason, count = 1) => {
    for (const report of [partner(one, other), partner(other, one), revisit(one, other)]) {
      assert.deepEqual([report.counts.nUnexplained, report.counts.appeared, report.counts.vanished, report.alerts], [0, 0, 0, []], reason + ' ' + JSON.stringify(report.unexplainedConflicts));
      assert.equal(report.catalogRelationship, 'equal', reason);
      assert.deepEqual([...new Set(report.explainedDifferences.flatMap(x => x.reasons))], [reason].flat());
      assert.equal(report.explainedDifferences.length, count, reason);
    }
  };
  const first = changes => changed(R7, list => changes(list[0]));
  equal(R7, first(x => { x.eventID = x.eventID.toUpperCase().replace('URN:UUID', 'urn:uuid'); }), 'IDENTIFIER_FORMAT_EQUIVALENT');
  equal(R7, first(x => { delete x.eventID; }), 'EVENT_ID_ON_ONE_SIDE_ONLY');
  equal(R7, first(x => { x.bizStep = 'https://ref.gs1.org/cbv/BizStep-' + x.bizStep; }), 'VOCABULARY_FORMAT_EQUIVALENT');
  equal(R7, first(x => { x.bizStep = 'cbv:BizStep-' + x.bizStep; }), 'VOCABULARY_FORMAT_EQUIVALENT');
  equal(R7, first(x => { x.eventTimeZoneOffset = '-05:00'; }), 'TIMEZONE_OFFSET_REPRESENTATION');
  equal(FULL, changed(FULL, list => { list[0].eventTime = '2026-03-01T19:00:00.000+09:00'; }), 'TIME_FORMAT_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[0].eventTime = '2026-03-01T10:00:20Z'; list[0].eventTimeZoneOffset = '+00:00'; }), ['CLOCK_SKEW_WITHIN_TOLERANCE', 'TIMEZONE_OFFSET_REPRESENTATION']);
  for (const key of ['inputEPCList', 'inputQuantityList', 'bizTransactionList']) equal(FULL, changed(FULL, list => { list[0][key].reverse(); }), 'LIST_ORDER_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[2].sensorElementList[0].sensorReport.reverse(); }), 'LIST_ORDER_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[2].sensorElementList.reverse(); }), 'LIST_ORDER_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[2].sensorElementList[1].sensorReport[0].time = '2026-03-01T20:31:00+09:00'; }), 'TIME_FORMAT_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[0].inputEPCList[0] = 'urn:epc:id:sgtin:9520123.045678.1001'; }), 'IDENTIFIER_FORMAT_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[0].certificationInfo = [list[0].certificationInfo]; }), 'LIST_OF_ONE_EQUIVALENT');
  equal(FULL, changed(FULL, list => { list[1].bizTransactionList = []; }), 'EMPTY_FIELD_EQUIVALENT');

  // Another name for the same prefix, in names of fields and in the context.
  const renamed = JSON.parse(JSON.stringify(FULL).replaceAll('"ext"', '"mine"').replaceAll('"ext:', '"mine:'));
  equal(FULL, renamed, 'PREFIX_NAME_EQUIVALENT', 2);

  // The same units of temperature in another scale. A spread has no zero point.
  equal(FULL, changed(FULL, list => {
    const [r] = list[2].sensorElementList[0].sensorReport;
    for (const k of ['value', 'minValue', 'maxValue', 'meanValue']) r[k] = r[k] * 1.8 + 32;
    Object.assign(r, { sDev: r.sDev * 1.8, uom: 'FAH' });
  }), 'UNIT_CONVERSION_EQUIVALENT');
});

test('one prefix with two addresses is not one field', () => {
  const moved = JSON.parse(JSON.stringify(COLD).replaceAll(LANE, 'https://other.example.com/'));
  assert.notEqual(JSON.stringify(moved), JSON.stringify(COLD));
  const report = partner(COLD, moved);
  assert.equal(report.counts.nUnexplained, 1);
  assert.match(report.unexplainedConflicts[0].detail, /https:\/\/ns\.example\.com\/epcis\/\w+.*https:\/\/other\.example\.com\/\w+/);
});

test('what a web address says beside its key is compared too', () => {
  const at = id => doc(event(1, { epcList: ['https://id.gs1.org/01/09520123456788' + id] }));
  // The lot, the variant and the expiry date beside one serial number.
  for (const [one, other] of [['/10/LOTA/21/1', '/10/LOTB/21/1'], ['/22/V1/21/1', '/22/V2/21/1'], ['/21/1?17=261231', '/21/1?17=271231'], ['/10/LOTA/21/1?17=261231', '/10/LOTB/21/1']]) {
    assert.deepEqual(partner(at(one), at(other)).unexplainedConflicts.map(x => [x.code, x.differences[0].field]), [['EVENT_PAYLOAD_CONFLICT', 'epcList']], one);
  }
  // An EPC URN has no place for them, so this is no contradiction. It has a name of its own.
  const urn = doc(event(1, { epcList: ['urn:epc:id:sgtin:9520123.045678.1'] }));
  for (const more of ['/10/LOTA/21/1', '/21/1?17=261231']) {
    for (const report of [partner(at(more), urn), partner(at('/21/1'), at(more))]) {
      assert.deepEqual([report.counts.nUnexplained, report.explainedDifferences.map(x => [x.reasons, x.fields])], [0, [[['IDENTIFIER_DETAIL_ON_ONE_SIDE_ONLY'], ['epcList']]]], more);
    }
  }
  assert.deepEqual(partner(at('/21/1'), urn).explainedDifferences.map(x => x.reasons), [['IDENTIFIER_FORMAT_EQUIVALENT']]);
});

test('the event hash does not hide another lot in an own field', () => {
  const own = more => ({ ...clone(COLD), epcisBody: { eventList: [clone(event(1, more))] } }), unit = 'https://id.gs1.org/01/09520123456788';
  const element = (metadata, more) => ({ sensorElementList: [{ sensorMetadata: { time: '2026-03-01T09:00:00Z', ...metadata }, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL', ...more }] }] });
  for (const [field, put] of Object.entries({
    'ext:unit': v => ({ 'ext:unit': v }),
    'readPoint.ext:unit': v => ({ readPoint: { id: 'https://id.gs1.org/414/9520123456788', 'ext:unit': v } }),
    'ilmd.ext:rows': v => ({ action: 'ADD', ilmd: { 'ext:rows': [{ 'ext:unit': v }] } }),
    'sensorElementList[0].sensorMetadata.ext:unit': v => element({ 'ext:unit': v }),
    'sensorElementList[0].sensorReport[0].ext:unit': v => element({}, { 'ext:unit': v }),
  })) {
    const at = v => own(put(v)), why = (one, other) => { const x = partner(at(one), at(other)); return [x.counts.nUnexplained, x.explainedDifferences.flatMap(y => y.reasons)]; };
    for (const [one, other] of [['/10/LOTA/21/1', '/10/LOTB/21/1'], ['/21/1?17=261231', '/21/1?17=271231']]) {
      assert.deepEqual(partner(at(unit + one), at(unit + other)).unexplainedConflicts.map(x => x.differences.map(y => y.field)), [[field]], one);
    }
    assert.deepEqual(why(unit + '/10/LOTA/21/1', 'urn:epc:id:sgtin:9520123.045678.1'), [0, ['EQUAL_BY_EVENT_HASH', 'IDENTIFIER_DETAIL_ON_ONE_SIDE_ONLY']], field);
    // What the hash reads alike stays explained, also in a sensor report.
    for (const [one, other] of [[5, '5'], [['a', 'b'], ['b', 'a']], [unit + '/21/1', 'urn:epc:id:sgtin:9520123.045678.1']]) assert.deepEqual(why(one, other), [0, ['EQUAL_BY_EVENT_HASH']], field);
  }
  assert.deepEqual(partner(own(element()), own(element({}, { 'rdfs:comment': 'checked' }))).alerts, []);
});

test('the unit tolerance is a share of the amount, and counts are equal or not', () => {
  const verdict = (a, b, options) => {
    const report = partner(doc(quantity(1, ...a)), doc(quantity(1, ...b)), options);
    return report.counts.nUnexplained ? report.unexplainedConflicts[0].code : report.explainedDifferences.flatMap(x => x.reasons).join('+') || 'exact';
  };
  const DIFFERENT = 'QUANTITY_OR_SENSOR_DISAGREEMENT', NEAR = 'MEASUREMENT_WITHIN_TOLERANCE', CONVERTED = 'UNIT_CONVERSION_EQUIVALENT';
  assert.equal(verdict([0.0005, 'KGM'], [0.0009, 'KGM']), DIFFERENT);
  assert.equal(verdict([0.5, 'GRM'], [0.0009, 'KGM']), DIFFERENT);
  assert.equal(verdict([0.0005, 'KGM'], [0.5, 'GRM']), CONVERTED);
  assert.equal(verdict([2, 'KGM'], [2.0005, 'KGM']), NEAR);
  assert.equal(verdict([2, 'KGM'], [2000.5, 'GRM']), CONVERTED + '+' + NEAR);
  assert.equal(verdict([2, 'KGM'], [2.003, 'KGM']), DIFFERENT);
  assert.equal(verdict([2, 'KGM'], [2.003, 'KGM'], { unitTolerance: 0.01 }), NEAR);
  assert.equal(verdict([2, 'KGM'], [2.0005, 'KGM'], { unitTolerance: 0 }), DIFFERENT);
  assert.equal(verdict([2, 'KGM'], [2000, 'GRM'], { unitTolerance: 0 }), CONVERTED);
  assert.equal(verdict([1000], [1001]), DIFFERENT);
  assert.equal(verdict([1000, 'C62'], [1001, 'C62']), DIFFERENT);
  assert.equal(verdict([1000], [1000, 'C62']), CONVERTED);
  assert.equal(verdict([1000], [1001, 'C62']), DIFFERENT);
  assert.equal(verdict([1000, 'XBX'], [1001, 'XBX']), DIFFERENT, 'boxes');
  assert.equal(verdict([2, 'KGM'], [2, 'LTR']), DIFFERENT);
  assert.equal(verdict([2, 'KGM'], [2]), DIFFERENT);

  // 0.0004 of a degree at 0 degrees is not a difference of 100 percent.
  const degrees = (value, uom = 'CEL') => doc(event(1, { sensorElementList: [{ sensorReport: [{ type: 'Temperature', value, uom }] }] }));
  assert.equal(partner(degrees(0), degrees(0.0004)).counts.nUnexplained, 0);
  assert.equal(partner(degrees(0), degrees(0.5)).counts.nUnexplained, 1);
  assert.equal(partner(degrees(0), degrees(32, 'FAH')).counts.nUnexplained, 0);
  assert.equal(partner(degrees(4), degrees(277.15, 'KEL')).counts.nUnexplained, 0);
  // In kelvin a tenth of a percent would be 0.27 degrees.
  assert.equal(partner(degrees(277.15, 'KEL'), degrees(277.35, 'KEL')).counts.nUnexplained, 1);
});

test('the clock tolerance hides neither the order of events nor a wrong date', () => {
  const box = 'https://id.gs1.org/00/095201234567891235', item = 'https://id.gs1.org/01/09520123456788/21/7';
  const packing = (n, action, eventTime) => ({ ...event(n, { type: 'AggregationEvent', action, eventTime, parentID: box, childEPCs: [item],
    bizStep: action === 'ADD' ? 'packing' : 'unpacking', disposition: 'in_progress' }), epcList: undefined });
  const one = doc(packing(1, 'ADD', '2026-03-01T10:00:00Z'), packing(2, 'DELETE', '2026-03-01T10:00:20Z'));
  const turned = doc(packing(1, 'ADD', '2026-03-01T10:00:40Z'), packing(2, 'DELETE', '2026-03-01T10:00:20Z'));
  for (const [a, b] of [[one, turned], [turned, one]]) {
    const report = partner(a, b);
    assert.deepEqual(report.unexplainedConflicts.map(x => [x.code, x.eventID]), [['EVENT_ORDER_EXCHANGED', events(one)[0].eventID]]);
    assert.equal(report.checked.find(x => x.check === 'event_order').status, 'conflict');
  }
  // Both clocks differ in the same way, or the two have nothing in common.
  const later = doc(packing(1, 'ADD', '2026-03-01T10:00:40Z'), packing(2, 'DELETE', '2026-03-01T10:01:00Z'));
  assert.deepEqual(partner(one, later).alerts, []);
  const apart = clone(turned); Object.assign(events(apart)[1], { parentID: 'https://id.gs1.org/00/095201234567891242', childEPCs: ['https://id.gs1.org/01/09520123456788/21/8'] });
  const apartOne = clone(one); Object.assign(events(apartOne)[1], { parentID: 'https://id.gs1.org/00/095201234567891242', childEPCs: ['https://id.gs1.org/01/09520123456788/21/8'] });
  assert.deepEqual(partner(apartOne, apart).alerts, []);
  // The unit and its lot, which only one side writes beside the serial number.
  const lot = 'https://id.gs1.org/01/09520123456788/10/LOTA', sent = event(4, { eventTime: '2026-03-01T10:00:20Z', epcList: undefined, quantityList: [{ epcClass: lot, quantity: 5 }] });
  const made = (id, eventTime) => doc(event(3, { action: 'ADD', bizStep: 'commissioning', disposition: 'active', eventTime, epcList: [id] }), sent);
  const [link, urn] = [made(lot + '/21/7', '2026-03-01T10:00:00Z'), made('urn:epc:id:sgtin:9520123.045678.7', '2026-03-01T10:00:40Z')];
  for (const sides of [[link, urn], [urn, link]]) assert.deepEqual(partner(...sides).unexplainedConflicts.map(z => z.code), ['EVENT_ORDER_EXCHANGED']);
  // Two readings of a cold room name no goods. Two devices have two clocks.
  const room = (first, second, ...devices) => doc(...[[first, 4], [second, 9]].map(([time, value], i) => event(5 + i, { epcList: undefined, eventTime: `2026-03-01T10:00:${time}Z`, bizStep: 'sensor_reporting',
    disposition: undefined, sensorElementList: [{ ...(devices[i] ? { sensorMetadata: { deviceID: 'https://id.gs1.org/8004/9520123456788' + devices[i] } } : {}), sensorReport: [{ type: 'Temperature', value, uom: 'CEL' }] }] })));
  for (const devices of [[], ['D1', 'D1']]) {
    assert.deepEqual(partner(room('00', '30', ...devices), room('30', '00', ...devices)).unexplainedConflicts.map(z => z.code), ['EVENT_ORDER_EXCHANGED', 'EVENT_ORDER_EXCHANGED']);
    assert.deepEqual(partner(room('00', '30', ...devices), room('20', '50', ...devices)).alerts, []);
  }
  assert.deepEqual(partner(room('00', '30', 'D1', 'D2'), room('30', '00', 'D1', 'D2')).alerts, []);

  const [x, y] = [doc(event(1)), doc(event(1, { eventTime: '2026-03-02T10:00:00Z' }))];
  assert.deepEqual(partner(x, y).unexplainedConflicts.map(z => z.code), ['CLOCK_SKEW_EXCEEDED']);
  assert.equal(partner(x, y, { clockSkewSec: 86400 }).explainedDifferences[0].clockSkewSeconds, 86400);
  const sensor = time => doc(event(1, { sensorElementList: [{ sensorMetadata: { time }, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }] }));
  assert.equal(partner(sensor('2026-03-01T10:00:00Z'), sensor('2026-03-01T10:00:30Z')).counts.nUnexplained, 0);
  assert.equal(partner(sensor('2026-03-01T10:00:00Z'), sensor('2026-03-01T10:30:00Z')).counts.nUnexplained, 1);
});

test('readings that changed places are found, although the order of the list says nothing', () => {
  const series = values => doc(event(1, { sensorElementList: values.map(([minute, value]) => ({ sensorMetadata: { time: `2026-03-01T10:${minute}:00Z` },
    sensorReport: [{ type: 'Temperature', value, uom: 'CEL' }] })) }));
  const one = series([['00', 4], ['10', 9], ['20', 5]]);
  assert.equal(partner(one, series([['20', 5], ['00', 4], ['10', 9]])).counts.nUnexplained, 0);
  assert.equal(partner(one, series([['00', 9], ['10', 4], ['20', 5]])).counts.nUnexplained, 1);
  assert.equal(partner(one, series([['00', 4], ['10', 9]])).counts.nUnexplained, 1);

  // Within the tolerance, and told apart by a state instead of a number.
  const states = (...list) => doc(event(1, { sensorElementList: list.map(([second, more, device]) => ({
    sensorMetadata: { time: `2026-03-01T09:00:${second}Z`, ...(device ? { deviceID: 'https://id.gs1.org/8004/9520123456788' + device } : {}) }, sensorReport: [{ type: 'Temperature', ...more }] })) }));
  for (const [first, last] of [[{ stringValue: 'open' }, { stringValue: 'closed' }], [{ booleanValue: true }, { booleanValue: false }],
    [{ value: 4, uom: 'CEL' }, { value: 9, uom: 'CEL', exception: 'ALARM_CONDITION' }]]) {
    const before = states(['00', first], ['30', last]);
    for (const [left, right] of [[before, states(['00', last], ['30', first])], [states(['10', last], ['40', first]), before]]) {
      const [found, ...more] = partner(left, right).unexplainedConflicts;
      assert.deepEqual([found.code, more], ['QUANTITY_OR_SENSOR_DISAGREEMENT', []]);
      assert.match(found.detail, /is after sensorElementList\[\d\].* on the left and before it on the right/);
    }
    // The clock was off, or two devices have two clocks.
    assert.deepEqual(partner(before, states(['50', last], ['20', first])).alerts, []);
    assert.deepEqual(partner(states(['00', first, 'D1'], ['30', last, 'D2']), states(['40', first, 'D1'], ['30', last, 'D2'])).alerts, []);
  }
});

test('a conflict says which value is on which side', () => {
  const sensor = report => event(1, { sensorElementList: [{ sensorReport: [{ type: 'Temperature', uom: 'CEL', ...report }] }] });
  const [one, two] = [1001, 1002].map(n => 'https://id.gs1.org/01/09520123456788/21/' + n), report = 'sensorElementList[0].sensorReport[0].';
  const cases = [
    [event(1), event(1, { bizStep: 'receiving' }), 'bizStep', 'is "shipping" on the left and "receiving" on the right'],
    [event(1), event(1, { disposition: undefined }), 'disposition', 'is "in_transit" on the left and missing on the right'],
    [event(1), event(1, { epcList: [one, two] }), 'epcList', `has nothing only on the left and "${two}" only on the right`],
    [quantity(1, 5, 'KGM'), quantity(1, 4, 'KGM'), 'quantityList[0]', 'is 5 KGM on the left and 4 KGM on the right'],
    [sensor({ value: 4 }), sensor({ value: 4, maxValue: 8 }), report + 'maxValue', 'is missing on the left and 8 CEL on the right'],
  ];
  for (const [left, right, field, says] of cases) {
    const [found] = partner(doc(left), doc(right)).unexplainedConflicts;
    assert.deepEqual(found.differences.map(x => [x.field, x.detail]), [[field, field + ' ' + says]]);
  }
  // Amounts alone are something to compare, and so are readings.
  for (const [ev, ...expected] of [[quantity(1, 5, 'KGM'), 'passed', 1], [sensor({ value: 4 }), 'passed', 1], [event(1), 'skipped', 0]]) {
    const { status, count } = partner(doc(ev), doc(ev)).checked.find(x => x.check === 'unit_conversion_equivalence');
    assert.deepEqual([status, count], expected);
  }
});

test('all differences of one event are named, and the worst one gives the code', () => {
  const other = event(1, { eventTime: '2026-03-01T12:00:00Z', disposition: 'damaged' });
  const [found] = partner(doc(event(1)), doc(other)).unexplainedConflicts;
  assert.equal(found.code, 'CLOCK_SKEW_EXCEEDED');
  assert.deepEqual(sorted(found.differences.map(x => x.field)), ['disposition', 'eventTime']);
  assert.match(found.detail, /eventTime.*disposition|disposition.*eventTime/);
});

test('a tolerance has to be a number that can be one', () => {
  for (const clockSkewSec of [-1, NaN, Infinity, null, '', '60', true, []]) assert.throws(() => partnerReconcile([R7], [R7], { clockSkewSec }), ProfileError, String(clockSkewSec));
  for (const unitTolerance of [-1, 1, 2, NaN, Infinity, null, '', '0.1', true, []]) assert.throws(() => partnerReconcile([R7], [R7], { unitTolerance }), ProfileError, String(unitTolerance));
  for (const sides of [[[], [R7]], [[R7], []], [undefined, [R7]]]) assert.throws(() => partnerReconcile(...sides), ProfileError);
  assert.equal(partner(R7, R7, { clockSkewSec: 0, unitTolerance: 0 }).catalogRelationship, 'equal');
  // The name of the side is in the refusal of a document that cannot be read.
  const broken = changed(R7, list => { list[0].eventTime = 'yesterday'; });
  assert.throws(() => partnerReconcile([R7], [broken]), e => e instanceof ProfileError && e.path.startsWith('right: '));
});

// The parts of PROV-JSON that this export uses, and what each relation points at.
// The schema of https://www.w3.org/submissions/prov-json/ allows no other key at
// the top, and readers stop at one. A relation without a name of its own has a
// blank node identifier.
const RELATIONS = { wasGeneratedBy: { entity: 'entity', activity: 'activity' }, used: { activity: 'activity', entity: 'entity' },
  wasDerivedFrom: { generatedEntity: 'entity', usedEntity: 'entity', activity: 'activity' }, wasAssociatedWith: { activity: 'activity', agent: 'agent' } };
function wellFormed(prov) {
  const qualified = name => { const [, prefix] = /^([A-Za-z][\w-]*):[\w.-]+$/.exec(name) || []; assert.ok(prefix && Object.hasOwn(prov.prefix, prefix), 'not a declared name: ' + name); };
  assert.deepEqual(sorted(Object.keys(prov)), sorted(['prefix', 'entity', 'activity', 'agent', ...Object.keys(RELATIONS)]));
  for (const kind of ['entity', 'activity', 'agent', ...Object.keys(RELATIONS)]) {
    for (const [id, attributes] of Object.entries(prov[kind])) {
      if (RELATIONS[kind]) assert.match(id, /^_:[A-Za-z]\w*$/); else qualified(id);
      for (const [name, values] of Object.entries(attributes)) {
        qualified(name);
        for (const value of [].concat(values)) {
          if (value !== null && typeof value === 'object') {
            assert.deepEqual(sorted(Object.keys(value)), ['$', 'type']);
            qualified(value.type); qualified(value.$);
          } else {
            assert.ok(['string', 'number', 'boolean'].includes(typeof value), id + ' ' + name);
            if (name === 'prov:type') assert.doesNotMatch(value, /^(?:prov|epcis|tool):/, 'a name that is written as a text');
          }
        }
      }
      for (const [name, target] of Object.entries(RELATIONS[kind] || {})) assert.ok(Object.hasOwn(prov[target], attributes['prov:' + name]), kind + ' points at nothing');
    }
  }
  return Object.entries(prov.entity).find(([id]) => id.startsWith('tool:artifact_'))[1];
}

test('prov-json keeps the verdict, the counts and the alerts, and changes neither exit code nor stderr', async t => {
  const file = folder(t), full = file('full.json', R7), empty = file('empty.json', EMPTY), correction = file('correction.json', CORRECTION);
  const bad = file('bad.json', changed(R7, list => { list[0].bizStep = 'https://ref.gs1.org/cbv/BizStep-nonsense'; }));
  const root = ['--root', 'https://id.gs1.org/01/09520123456795/10/R7'], receipt = ['contracts', 'validationReceipt', '--file'];
  const both = async (...args) => {
    const plain = await run(...args), prov = await run(...args, '--format', 'prov-json');
    assert.deepEqual([prov.code, prov.err], [plain.code, plain.err], args.join(' '));
    const record = JSON.parse(prov.out), said = wellFormed(record), result = JSON.parse(plain.out);
    // Nothing of the plain answer is lost.
    assert.deepEqual(JSON.parse(said['prov:value']), result);
    assert.equal(said['tool:digest'], digestOf(result));
    return { ...prov, said };
  };
  const good = await both(...receipt, full);
  assert.deepEqual([good.code, good.said['tool:valid'], good.said['tool:events'], good.said['tool:errors'], good.said['tool:alerts']], [0, true, 8, 0, undefined]);
  const invalid = await both(...receipt, bad);
  assert.deepEqual([invalid.code, invalid.said['tool:valid'], invalid.said['tool:errors']], [2, false, 1]);
  const none = await both(...receipt, empty);
  assert.deepEqual([none.code, none.said['tool:events'], none.said['tool:reviewRequired'], none.said['tool:alerts']], [3, 0, true, ['NO_EVENTS']]);
  const masked = await both(...receipt, full, '--mask', '--allow-guessable');
  assert.deepEqual(masked.said['tool:alerts'], ['GUESSABLE_HASHES']);

  const judged = await both('contracts', 'judgmentProfile', '--file', full, ...root);
  assert.deepEqual([judged.said['tool:valid'], judged.said['tool:reviewRequired'], judged.said['tool:alerts']], [true, false, undefined]);
  const cut = await both('contracts', 'judgmentProfile', '--file', full, ...root, '--budget', '1', '--fail-on-review');
  assert.deepEqual([cut.code, cut.said['tool:reviewRequired'], cut.said['tool:alerts']], [2, true, ['TRUNCATED']]);

  const lost = await both('contracts', 'snapshotRevisit', '--before', full, '--before', correction, '--after', full);
  assert.deepEqual([lost.said['tool:nUnexplained'], lost.said['tool:vanished'], lost.said['tool:reviewRequired']], [2, 1, true]);
  assert.deepEqual(lost.said['tool:alerts'], ['UNEXPLAINED_CONFLICTS', 'UNEXPLAINED_VANISHED', 'UNEXPLAINED_RESURRECTION']);
  const nothing = await both('contracts', 'partnerReconcile', '--left', empty, '--right', empty);
  assert.deepEqual([nothing.code, nothing.said['tool:catalogRelationship'], nothing.said['tool:alerts']], [3, undefined, ['NO_EVENTS']]);

  // Nobody knows a count that the artifact does not have.
  assert.equal('tool:nUnexplained' in wellFormed(toProvJson({ schema: 'epcis/partner-reconcile/1.0', mode: 'partner' })), false);
  assert.throws(() => toProvJson(partnerReconcile([R7], [R7]), { generatedAt: 'yesterday' }), ProfileError);
});

// A store of such records joins what has one name.
test('prov-json gives one name to what is the same in two records, and to nothing else', () => {
  const generatedAt = '2026-12-28T00:00:00Z', other = changed(R7, list => { list.pop(); });
  const record = (artifact, more) => { const prov = toProvJson(artifact, { generatedAt, ...more }); wellFormed(prov); return prov; };
  const compare = (left, right, more) => record(partnerReconcile(left, right), { documents: { left, right }, ...more });
  const documents = prov => Object.keys(prov.entity).filter(x => x.startsWith('tool:document_'));
  const used = prov => Object.values(prov.used).map(x => [x['prov:role'], x['tool:index'], prov.entity[x['prov:entity']]['tool:digest']]);
  const D = [R7, other, CORRECTION].map(digestOf);

  // Which document was on which side, in the order of the call.
  const compared = compare([R7], [other, CORRECTION]);
  assert.deepEqual(used(compared), [['left', 0, D[0]], ['right', 0, D[1]], ['right', 1, D[2]]]);
  assert.equal(Object.keys(compared.wasDerivedFrom).length, 3);
  // One document on both sides is one thing that was used twice.
  const same = compare([R7], [R7]);
  assert.deepEqual([documents(same).length, used(same)], [1, [['left', 0, D[0]], ['right', 0, D[0]]]]);

  // A receipt about the same document names it in the same way.
  const receipt = record(validationReceipt([R7]));
  assert.deepEqual(documents(receipt), documents(same));
  assert.deepEqual(used(receipt), [[undefined, 0, D[0]]]);
  // Another document, another result and another run have other names.
  const names = prov => ['entity', 'activity'].flatMap(x => Object.keys(prov[x]));
  const apart = (a, b) => assert.deepEqual(names(a).filter(x => names(b).includes(x)), []);
  apart(receipt, record(validationReceipt([other])));
  const later = compare([R7], [R7], { generatedAt: '2026-12-28T00:00:01Z' });
  assert.deepEqual(names(later).filter(x => names(same).includes(x)), documents(same));
  assert.equal(wellFormed(later)['tool:digest'], wellFormed(same)['tool:digest']);

  // Two keys of one long name are two signers.
  const { privateKey } = createEd25519KeyPair(), long = 'https://issuer.example.org/' + 'keys/'.repeat(20);
  const signed = [long + 'a', long + 'b'].map(verificationMethod => record(validationReceipt([R7], 'compliant', { signKey: privateKey, verificationMethod })));
  const signers = signed.map(prov => prov.wasAssociatedWith['_:signed']['prov:agent']);
  assert.notEqual(...signers);
  assert.deepEqual(signed.map((prov, i) => prov.agent[signers[i]]['tool:verificationMethod']), [long + 'a', long + 'b']);
  assert.ok(signed.every(prov => prov.wasAssociatedWith['_:signed']['prov:role'] === 'signer'));

  // The digest of a document would undo the masking of a receipt.
  const masked = record(validationReceipt([R7], 'compliant', { mask: true, maskOptions: { secret: randomBytes(32) } }));
  assert.equal(documents(masked).length, 1);
  assert.equal(JSON.stringify(masked).includes(D[0].slice(7, 23)), false);
  assert.throws(() => record({ schema: 'epcis/judgment/2.0', inputs: [{}] }), ProfileError);
});

test('the largest documents take seconds', () => {
  const start = process.cpuUsage();
  let n = 0;
  const files = Array.from({ length: 4 }, () => doc(...Array.from({ length: 1000 }, () => {
    n++;
    return event(n, { eventTime: new Date(Date.UTC(2026, 2, 1) + n * 1000).toISOString(), epcList: ['https://id.gs1.org/01/09520123456788/21/' + n % 50] });
  })));
  const later = clone(files);
  for (const x of later) for (const ev of events(x)) ev.eventTime = new Date(Date.parse(ev.eventTime) + 1000).toISOString();
  const report = partner(files, later);
  assert.deepEqual([report.counts.matched, report.counts.explainedDifferences, report.counts.nUnexplained], [4000, 4000, 0]);

  // Comparing each line with every other one took minutes for a file of 3 MB.
  const lines = Array.from({ length: 10000 }, (_, i) => ({ epcClass: 'https://id.gs1.org/01/09520123456788/10/L' + i % 7, quantity: (i + 1) / 8, uom: i % 2 ? 'KGM' : 'GRM' }));
  const long = list => doc(event(1, { epcList: undefined, quantityList: list }));
  assert.deepEqual(partner(long(lines), long([...lines].reverse())).explainedDifferences.map(x => x.reasons), [['LIST_ORDER_EQUIVALENT']]);
  const { user, system } = process.cpuUsage(start);
  assert.ok((user + system) / 1e6 < 20, 'took ' + (user + system) / 1e6 + ' s of processor time');
});
