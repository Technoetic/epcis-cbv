'use strict';

// Documents that the EPCIS 2.0 standard and its JSON schema allow, and what
// this tool does with them: read, or refused with a reason that tells whose
// limit it is. scripts/verify-standards.py --examples repeats this with the
// example documents of GS1.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { history } = require('../kits/full/epcis/history.cjs');
const { foldState } = require('../kits/full/epcis/fold.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { eventHash } = require('../kits/full/epcis/hash.cjs');
const { compile, queryDocument } = require('../kits/full/epcis/query.cjs');
const { parseJSON, readJSON, capture } = require('../kits/full/epcis/input.cjs');
const { documentErrors, LIMITS } = require('../kits/full/epcis/validate.cjs');

const GS1 = 'https://ref.gs1.org/standards/epcis/';
const CONTEXT = GS1 + '2.0.0/epcis-context.jsonld';
const NS = 'https://example.com/vocab/';
const SERIAL = 'https://id.gs1.org/01/09520123456788/21/1001';
const LOT = 'https://id.gs1.org/01/09520123456788/10/R7';
const PLACE = 'https://id.gs1.org/414/9520123456788';
const uuid = n => 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab70' + String(n).padStart(4, '0');

const event = (more = {}) => ({ type: 'ObjectEvent', eventID: uuid(1), eventTime: '2026-12-16T13:00:00+09:00', eventTimeZoneOffset: '+09:00',
  action: 'ADD', bizStep: 'commissioning', epcList: [SERIAL], ...more });
const document = (eventList = [event()], context = [CONTEXT, { ext: NS }]) => ({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-16T17:30:00+09:00', epcisBody: { eventList } });
const reasons = list => list.map(x => x.reason);
const without = (e, ...keys) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k)));
function refusal(doc) {
  try { history([doc]); } catch (e) { return [e.code, e.message]; }
  return ['accepted', ''];
}
const refused = (doc, code, text) => {
  const [actual, message] = refusal(doc);
  assert.equal(actual, code, message);
  assert.match(message, text);
};

test('every address under which GS1 published the EPCIS 2.0 context is read, and nothing is fetched', () => {
  for (const url of [GS1 + 'epcis-context.jsonld', GS1 + '2.0.0/epcis-context.jsonld', GS1 + '2.0.1/epcis-context.jsonld',
    'http://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld', 'https://gs1.github.io/EPCIS/epcis-context.jsonld']) {
    for (const context of [url, [url], [url, { ext: NS }], [{ ext: NS }, url]]) {
      assert.deepEqual(reasons(history([document([event()], context)]).alerts), [], JSON.stringify(context));
    }
  }
  refused(document([event()], 'https://ref.gs1.org.example.com/standards/epcis/epcis-context.jsonld'), 'Unsupported', /reads EPCIS 2\.0/);
  refused(document([event()], GS1 + '1.2/epcis-context.jsonld'), 'Unsupported', /Use https:\/\/ref\.gs1\.org/);
  // Another address may define names, but only the ones in use matter.
  const remote = [CONTEXT, 'https://example.org/context.jsonld'];
  assert.deepEqual(reasons(history([document([event()], remote)]).alerts), ['CONTEXT_NOT_READ']);
  assert.deepEqual(reasons(history([document([event({ 'acme:colour': 'red' })], remote)]).alerts), ['CONTEXT_NOT_READ', 'UNDECLARED_PREFIX']);
});

test('a hash that depends on the draft of the context is not called agreed', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-context-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const DRAFT = 'https://gs1.github.io/EPCIS/epcis-context.jsonld';
  const measured = report => event({ sensorElementList: [{ sensorReport: [{ value: 4, uom: 'CEL', type: 'gs1:Temperature', ...report }] }] });
  const row = (one, context) => {
    const file = path.join(dir, 'events.json');
    fs.writeFileSync(file, JSON.stringify(document([one], context)));
    const r = spawnSync(process.execPath, [path.join(__dirname, '../kits/full/epcis/cli.cjs'), 'hash', '--file', file], { encoding: 'utf8' });
    return [r.status, [].concat(JSON.parse(r.stdout))[0]];
  };
  const short = measured({ type: 'Temperature' });
  for (const [one, field] of [[short, 'type'], [measured({ exception: 'ALARM_CONDITION' }), 'exception'],
    [{ ...short, eventID: 'ni:///sha-256;' + 'a'.repeat(64) + '?ver=CBV2.0' }, 'type']]) {
    const [status, said] = row(one, [DRAFT, { ext: NS }]);
    assert.deepEqual([status, said.status, said.path, said.eventID], [3, 'unsupported', 'sensorElementList[0].sensorReport[0].' + field, undefined]);
    assert.match(said.reason, /draft context.*Name https:\/\/ref\.gs1\.org/);
  }
  // Without such a name, and next to a published address, both compute the same.
  for (const [one, context] of [[short, CONTEXT], [short, [CONTEXT, { ext: NS }]], [measured(), DRAFT], [event(), DRAFT]]) {
    assert.deepEqual([row(one, context)[0], row(one, context)[1].status], [0, 'no-hash-id'], JSON.stringify(context));
  }
  // The ID of the published context is still recognized.
  assert.equal(row({ ...short, eventID: eventHash(short).eventID }, DRAFT)[1].status, 'match');
});

test('any declared prefix is read, and a name of the standard keeps its meaning', () => {
  const maps = [CONTEXT, { acme: 'http://ns.example.com/epcis/' }, { 'my-co.kr': 'https://example.com/k#', rail: 'urn:example:rail:' }];
  history([document([event({ 'acme:a': 1, 'my-co.kr:b': 'x', 'rail:c': true })], maps)]);
  refused(document([event({ 'acme:a': 1 })]), 'InvalidInput', /undeclared prefix of "acme:a"/);
  refused(document([event({ colour: 'red' })]), 'InvalidInput', /unknown field "colour".*needs a prefix/);
  for (const map of [{ gs1: NS }, { cbvmda: NS }, { epcis: NS }, { bizStep: NS + 'step' }, { '@vocab': NS }, { '@base': NS }]) {
    refused(document([event()], [CONTEXT, map]), 'Unsupported', /cannot get another|only prefixes/);
  }
  history([document([event()], [CONTEXT, { gs1: 'https://gs1.org/voc/' }, { cbvmda: 'urn:epcglobal:cbv:mda:' }])]);
  // Two documents may use one prefix for one address only.
  const other = document([event({ eventID: uuid(2), 'ext:a': 1 })], [CONTEXT, { ext: 'https://example.org/other/' }]);
  assert.throws(() => history([document(), other]), e => e.code === 'Conflict' && /rename it/.test(e.reason));
});

test('nested extensions are kept untouched in every place where the standard allows them', () => {
  const value = { 'ext:list': [1, 'two', false, null, { 'ext:deep': [[]] }], '@type': 'ext:Thing' };
  const own = { 'ext:own': value };
  const e = event({ ...own, readPoint: { id: PLACE, ...own }, bizLocation: { id: PLACE, ...own }, ilmd: own,
    sensorElementList: [{ ...own, sensorMetadata: { time: '2026-12-16T13:00:00+09:00', ...own }, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL', ...own }] }],
    errorDeclaration: { declarationTime: '2026-12-16T14:00:00+09:00', reason: 'incorrect_data', ...own } });
  const h = history([document([e])]);
  assert.deepEqual(h.raw[0], e);
  assert.deepEqual(h.alerts, []);
  assert.deepEqual(queryDocument(h.context, h.raw).epcisBody.queryResults.resultsBody.eventList, [e]);
  // The schema closes these two, so an extension there breaks the standard.
  refused(document([event({ quantityList: [{ epcClass: LOT, 'ext:x': 1 }] })]), 'InvalidInput', /Extensions are not allowed here/);
  refused(document([event({ bizTransactionList: [{ bizTransaction: 'urn:epcglobal:cbv:bt:9520123456788:1', 'ext:x': 1 }] })]), 'InvalidInput', /Extensions are not allowed here/);
  // JSON-LD readers drop a name without a prefix.
  assert.deepEqual(reasons(history([document([event({ 'ext:own': { inner: 1 } })])]).alerts), ['NAME_WITHOUT_PREFIX']);
});

test('a limit of this tool names the limit, the actual number and the way around it', () => {
  const nest = n => { let x = 1; for (let i = 0; i < n; i++) x = { 'ext:in': x }; return x; };
  history([document([event({ 'ext:deep': nest(LIMITS.depth) })])]);
  refused(document([event({ 'ext:deep': nest(LIMITS.depth + 1) })]), 'TooLarge', /more than 20 levels deep.*link to it/);
  refused(document([event({ 'ext:wide': Array(LIMITS.values + 1).fill(1) })]), 'TooLarge', /more than 20,000 values/);
  const many = Array.from({ length: LIMITS.events + 1 }, (_, i) => event({ eventID: uuid(i) }));
  refused(document(many), 'TooLarge', /1,001 events, this tool reads up to 1,000.*Split/);
});

test('master data attributes of the CBV need no declaration, and their dates are dates', () => {
  const ilmd = more => document([event({ ilmd: more })], CONTEXT);
  const good = { 'cbvmda:lotNumber': 'R7', 'cbvmda:itemExpirationDate': '2027-12-16', 'cbvmda:countryOfOrigin': 'KR' };
  assert.deepEqual(history([ilmd(good)]).raw[0].ilmd, good);
  for (const date of ['2028-02-29', '2027-12', '2027']) history([ilmd({ 'cbvmda:bestBeforeDate': date })]);
  for (const date of ['2027-02-29', '16.12.2027', '2027-13', '', 20271216, null]) {
    refused(ilmd({ 'cbvmda:bestBeforeDate': date }), 'InvalidInput', /"cbvmda:bestBeforeDate" needs a date/);
  }
});

test('an event without eventID is joined by its content and leaves as its author wrote it', () => {
  const e = without(event({ bizStep: 'shipping', action: 'OBSERVE' }), 'eventID');
  const h = history([document([e])]);
  const [{ eventID }] = h.raw;
  // The derived ID holds the CBV event hash and cannot be mistaken for one.
  assert.equal(eventID, 'urn:epcis-cbv:event-hash:sha-256:' + /;([0-9a-f]{64})/.exec(eventHash(e).eventID)[1]);
  assert.deepEqual([reasons(h.alerts), reasons(h.notices)], [[], ['DERIVED_EVENT_ID']]);
  const written = queryDocument(h.context, compile({ EQ_bizStep: ['shipping'] })(h.raw));
  assert.deepEqual(written.epcisBody.queryResults.resultsBody.eventList, [e]);
  assert.ok(!JSON.stringify(written).includes('urn:epcis-cbv:'));

  // Reported twice, also in another spelling: one event, and a notice.
  const again = { ...e, bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping', recordTime: '2026-12-16T15:00:00Z' };
  for (const read of [history, foldState]) {
    const twice = read([document([e, again])]);
    assert.deepEqual([twice.raw.length, twice.replayed, reasons(twice.notices)], [1, 1, ['DERIVED_EVENT_ID', 'DUPLICATE_EVENT']]);
    const named = read([document([e]), document([{ ...e, eventID: uuid(7) }])]);
    assert.deepEqual([named.raw.map(x => x.eventID), reasons(named.notices)], [[uuid(7)], ['EVENT_ID_FROM_SAME_CONTENT', 'DUPLICATE_EVENT']]);
  }
  // One second later is another event.
  assert.equal(history([document([e, { ...e, eventTime: '2026-12-16T13:00:01+09:00' }])]).raw.length, 2);
  assert.equal(trace(h, SERIAL).observed, true);
});

test('the database needs an ID and says that the standard does not', async () => {
  await assert.rejects(capture({}, document([without(event(), 'eventID')])),
    e => e.code === 'Unsupported' && /eventID is optional in EPCIS, but/.test(e.message));
});

test('the document head is checked like in the GS1 schema', () => {
  const head = more => ({ ...document(), ...more });
  const master = { epcisMasterData: { vocabularyList: [{ type: 'urn:epcglobal:epcis:vtype:Location',
    vocabularyElementList: [{ id: PLACE, attributes: [{ id: 'cbvmda:name', attribute: 'Dock 1' }] }] }] } };
  const h = history([head({ id: 'https://example.com/documents/1', sender: 'A', receiver: 'B', instanceIdentifier: '1', epcisHeader: master })]);
  assert.deepEqual([reasons(h.alerts), reasons(h.notices)], [[], ['MASTER_DATA_NOT_READ']]);
  for (const [more, text] of [[{ id: 'one' }, /^id — expected an absolute URI/], [{ sender: 5 }, /^sender — expected a string/],
    [{ comment: 'x' }, /unknown field "comment"/], [{ epcisHeader: 'x' }, /^epcisHeader/], [{ epcisHeader: { masterData: {} } }, /unknown field "masterData"/],
    [{ creationDate: '2026-12-16' }, /^creationDate/], [{ creationDate: undefined }, /^creationDate/], [{ schemaVersion: 2 }, /schemaVersion/], [{ type: 'EPCISThing' }, /expected EPCISDocument/]]) {
    refused(head(more), 'InvalidInput', text);
  }
  refused(head({ schemaVersion: '1.2' }), 'Unsupported', /reads schemaVersion 2\.0, not 1\.2\. Convert/);
  assert.deepEqual(reasons(history([head({ epcisBody: { eventList: [event()], note: 'x' } })]).alerts), ['UNREAD_FIELD']);
});

test('an XML file is named as not read here, not as a wrong file name', () => {
  assert.throws(() => readJSON('partner.XML'), e => e.code === 'Unsupported' && /reads EPCIS 2\.0 as JSON only.*convert/.test(e.reason));
  assert.throws(() => readJSON('partner.txt'), e => e.code === 'InvalidInput' && /\.json or \.jsonld/.test(e.reason));
});

test('two values under one key are refused, because JSON does not say which one counts', () => {
  const text = JSON.stringify(document()).replace('"action"', '"eventID":"' + uuid(2) + '","action"');
  assert.throws(() => parseJSON(Buffer.from(text)), e => e.code === 'Unsupported' && /duplicate key "eventID"/.test(e.reason));
});

test('validate lists the first problem of each event, up to 20, and says when nothing was checked', () => {
  const broken = Array.from({ length: 23 }, (_, i) => event({ eventID: uuid(i), action: i % 2 ? 'SHIP' : 'ADD', epcList: i % 2 ? [SERIAL] : ['1001'] }));
  assert.deepEqual(documentErrors(document(broken)).slice(0, 2).map(e => [e.path, e.code]),
    [['eventList[0].epcList[0]', 'InvalidInput'], ['eventList[1].action', 'InvalidInput']]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-standard-documents-'));
  try {
    const validate = (doc, ...command) => {
      const file = path.join(dir, 'document.json');
      fs.writeFileSync(file, JSON.stringify(doc));
      const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...command, 'validate', '--file', file], { encoding: 'utf8', windowsHide: true });
      return { status: r.status, out: JSON.parse(r.stdout), error: r.stderr };
    };
    const bad = validate(document(broken));
    assert.deepEqual([bad.status, bad.out.valid, bad.out.errors.length, bad.out.omittedErrors], [1, false, 20, 3]);
    assert.match(bad.error, /eventList\[0\]\.epcList\[0\] — .*\(and 22 more, see stdout\)/);
    const empty = validate(document([]));
    assert.deepEqual([empty.status, empty.out.reviewRequired, reasons(empty.out.alerts)], [3, true, ['NO_EVENTS']]);
    assert.match(empty.error, /review required .*NO_EVENTS/);
    const checked = validate(document([]), 'cbv');
    assert.deepEqual([checked.status, checked.out.findings.map(f => f.code)], [3, ['NoEvents']]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
