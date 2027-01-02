'use strict';

// A document without an event follows the standard, and an export with a wrong
// filter looks exactly like it. No command may answer it with 0 and without a
// word, and none may speak about a document that is complete.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cli = require('../kits/full/epcis/cli.cjs');
const { commands, accepted } = require('../kits/full/epcis/options.cjs');
const { validationReceipt, verifyReceipt } = require('../kits/full/epcis/assurance.cjs');
const { wrapDte, maskEvents, verifyConnectivity } = require('../kits/full/epcis/dte.cjs');
const { auditDocumentUnits } = require('../kits/full/epcis/cbv/unit-convert.cjs');
const { createEd25519KeyPair } = require('../kits/full/epcis/signing.cjs');
const { sdSignDte } = require('../kits/full/epcis/sdjwt.cjs');

const full = JSON.parse(fs.readFileSync(path.join(__dirname, '../kits/full/examples/epcis/r7.json'), 'utf8'));
const empty = { ...full, epcisBody: { eventList: [] } };
// What a repository answers when no event matches.
const answer = { '@context': full['@context'], type: 'EPCISQueryDocument', schemaVersion: '2.0', creationDate: full.creationDate,
  epcisBody: { queryResults: { queryName: 'q', resultsBody: { eventList: [] } } } };
const LOT = 'https://id.gs1.org/01/09520123456795/10/R7', ISSUER = 'did:web:example.org';
const reasons = list => (list || []).map(x => x.reason);
const copy = value => JSON.parse(JSON.stringify(value));

// The command line in this process: starting node 60 times is slow.
async function run(t, args) {
  const out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {}), before = process.exitCode;
  process.exitCode = undefined;
  let code;
  try { await cli.run(args); code = process.exitCode ?? 0; } catch (e) { cli.report(e); code = 1; }
  const said = list => list.mock.calls.map(c => c.arguments.join(' ')).join('\n');
  const result = { code, out: said(out), err: said(err) };
  process.exitCode = before; out.mock.restore(); err.mock.restore();
  return result;
}

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const pair = createEd25519KeyPair();
  const issued = sdSignDte([full], { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Example Org', signKey: pair.privateKey, verificationMethod: ISSUER + '#key-1' });
  return { put, key: put('key.pem', pair.privateKeyPem), sdJwt: put('sd-jwt.json', issued) };
}

const WRAP = ['--id', 'https://example.org/dte/1', '--issuer', ISSUER, '--issuer-name', 'Example Org'];
// Every command that reads documents: its arguments, the exit code for one
// without events, and what stderr has to name.
function calls({ put, key, sdJwt }, doc) {
  const file = ['--file', put('document.json', doc)], root = ['--root', LOT], sign = ['--sign-key', key, '--verification-method', ISSUER + '#key-1'];
  const receipt = ['--receipt', put('receipt.json', validationReceipt([doc]).receipt)];
  const manifest = put('manifest.json', { schema: 'epcis-coverage-manifest/v1', sources: [{ id: 'line', plant: 'p', documentIndex: 0 }],
    expected: [{ id: 'e', plant: 'p', lot: LOT, eventType: 'ObjectEvent', bizStep: 'shipping', window: { ge: '2020-01-01T00:00:00Z', lt: '2020-01-02T00:00:00Z' }, expectedCount: 0 }] });
  const example = name => path.join(__dirname, '../kits/full/examples/cbv', name);
  return {
    validate: [['validate', ...file], 3, 'NO_EVENTS'], 'validate --cbv': [['validate', ...file, '--cbv', 'compliant'], 3, 'NO_EVENTS'],
    hash: [['hash', ...file], 3, 'NO_EVENTS ('], query: [['query', ...file], 0, 'NO_EVENTS'], fold: [['fold', ...file], 0, 'NO_EVENTS'],
    trace: [['trace', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    'cbv validate': [['cbv', 'validate', ...file], 3, 'NO_EVENTS'], 'cbv validate --receipt': [['cbv', 'validate', ...file, '--receipt'], 3, 'NO_EVENTS'],
    'cbv normalize': [['cbv', 'normalize', ...file, '--to', 'web'], 0, 'NO_EVENTS'],
    'cbv party': [['cbv', 'party', ...file, '--mapping', example('mapping.json'), '--entity', example('entity.jsonld')], doc === answer ? 1 : 2, ''],
    validationReceipt: [['contracts', 'validationReceipt', ...file], 3, 'NO_EVENTS'],
    'validationReceipt, signed and masked': [['contracts', 'validationReceipt', ...file, ...sign, '--mask', '--allow-guessable'], 3, 'NO_EVENTS, GUESSABLE_HASHES'],
    verifyReceipt: [['contracts', 'verifyReceipt', ...receipt, ...file], 0, 'RECORDED_VERDICT_EMPTY'],
    blastRadius: [['contracts', 'blastRadius', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    weightedBlastRadius: [['contracts', 'weightedBlastRadius', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    statusBasis: [['contracts', 'statusBasis', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    lineageLeadTime: [['contracts', 'lineageLeadTime', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    criticalPathLeadTime: [['contracts', 'criticalPathLeadTime', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    judgmentProfile: [['contracts', 'judgmentProfile', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    auditUnit: [['contracts', 'auditUnit', ...file], 3, 'NO_EVENTS'],
    'identifierRetirementChain, an event': [['contracts', 'identifierRetirementChain', '--event-id', 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700001', ...file], 0, 'NO_EVENTS'],
    identifierRetirementChain: [['contracts', 'identifierRetirementChain', '--term', 'commissioning', ...file], 0, 'NO_EVENTS'],
    queryWindowDisclosure: [['contracts', 'queryWindowDisclosure', ...file], 0, 'NO_EVENTS'], lotCooccurrence: [['contracts', 'lotCooccurrence', ...file], 0, 'NO_EVENTS'],
    sensorTraceAnomaly: [['contracts', 'sensorTraceAnomaly', ...file], 0, 'NO_READINGS'],
    'sensorTraceAnomaly --max': [['contracts', 'sensorTraceAnomaly', ...file, '--max', '8'], 3, 'NO_READINGS'],
    massBalanceAudit: [['contracts', 'massBalanceAudit', ...file], 0, 'NO_EVENTS'],
    expectedEventCoverage: [['contracts', 'expectedEventCoverage', '--manifest', manifest, ...file], 0, 'NO_EVENTS'],
    signArtifact: [['contracts', 'signArtifact', ...file, ...sign], 0, 'NO_EVENTS'], transparencyLog: [['contracts', 'transparencyLog', ...file], 0, 'NO_EVENTS'],
    'dte wrap': [['dte', 'wrap', ...file, ...WRAP], 1, 'there is no event in the input'],
    'dte mask': [['dte', 'mask', ...file, '--allow-guessable'], 0, 'NO_EVENTS, GUESSABLE_HASHES'],
    'dte verify --source': [['dte', 'verify', '--file', put('credential.json', wrapDte([full], { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Example Org' })), '--source', file[1]], 2, 'SOURCE_MISMATCH'],
    'dte prove --original': [['dte', 'prove', '--masked', put('masked.json', maskEvents([full], { allowGuessable: true })), '--original', file[1]], 3, 'NO_EVENTS'],
    'dte sd-sign': [['dte', 'sd-sign', ...file, ...WRAP, ...sign], 1, 'there is no event in the input'],
    'dte sd-verify --source': [['dte', 'sd-verify', '--file', sdJwt, '--source', file[1]], 2, 'EVENT_EXTRA'],
    // Nothing on a side is nothing to compare, and two exports with a wrong filter are not equal.
    partnerReconcile: [['contracts', 'partnerReconcile', '--left', file[1], '--right', file[1]], 3, 'NO_EVENTS'],
    snapshotRevisit: [['contracts', 'snapshotRevisit', '--before', file[1], '--after', file[1]], 3, 'NO_EVENTS'],
    judgmentStaleness: [['contracts', 'judgmentStaleness', '--judgment', put('judgment.json', require('../kits/full/epcis/lineage.cjs').judge([doc], { root: LOT })), ...file], 0, 'JUDGMENT_HAS_ALERTS'],
    verifyChallenge: [['contracts', 'verifyChallenge', '--challenge', put('challenge.json', require('../kits/full/epcis/challenge.cjs').createChallenge({ id: 'https://example.org/challenges/empty-test', profile: 'compatible' })), ...file], 2, 'NO_EVENTS'],
    resilienceAudit: [['contracts', 'resilienceAudit', ...file, ...root], 0, 'ROOT_NOT_OBSERVED'],
    exportOcel2: [['contracts', 'exportOcel2', ...file], 0, 'NO_EVENTS'],
  };
}

test('no command answers a document without an event with 0 and without a word', async t => {
  const dir = folder(t);
  for (const [name, doc] of Object.entries({ 'empty eventList': empty, 'query without a match': answer })) {
    const table = calls(dir, doc);
    for (const [call, [args, code, said]] of Object.entries(table)) {
      const r = await run(t, args);
      assert.deepEqual([r.code, said ? r.err.includes(said) : r.code !== 0], [code, true], `${name}, ${call}: ${r.code} ${r.err}`);
      if (code === 0 && r.err.includes('NO_EVENTS')) assert.match(r.err, /^epcis: review required — \d reason\(s\): NO_EVENTS/, call);
    }
    // A command that is added later needs a row here.
    const covered = Object.values(table).map(([args]) => args.slice(0, 2).join(' '));
    for (const group of ['contracts', 'dte']) {
      for (const command of Object.keys(commands[group])) {
        const { values } = accepted(group, command);
        // verifyArtifact, auditOcel2, verifyUntp and auditLinkset read non-EPCIS artifacts, and sd-disclose reads what sd-sign made.
        if (['file', 'original', 'left', 'before'].some(x => values.includes(x)) && !['verifyArtifact', 'sd-disclose', 'auditOcel2', 'verifyUntp', 'auditLinkset'].includes(command)) assert.ok(covered.includes(group + ' ' + command), command);
      }
    }
  }
});

test('the same commands say nothing about events on a complete document', async t => {
  for (const [call, [args]] of Object.entries(calls(folder(t), full))) {
    const r = await run(t, args);
    assert.doesNotMatch(r.err + r.out, /NO_EVENTS|RECORDED_VERDICT|there is no event/, call);
    if (['cbv validate', 'validationReceipt', 'verifyReceipt', 'dte wrap', 'auditUnit', 'signArtifact', 'transparencyLog', 'cbv normalize'].includes(call)) assert.deepEqual([r.code, r.err], [0, ''], call);
  }
});

test('contracts validationReceipt and cbv validate --receipt give one answer', async t => {
  const { put } = folder(t), invalid = copy(full);
  invalid.epcisBody.eventList[0].bizStep = 'https://example.org/vocab/teleporting';
  for (const [doc, code] of [[full, 0], [empty, 3], [answer, 3], [invalid, 2]]) {
    const file = put('document.json', doc);
    for (const more of [[], ['--mask', '--allow-guessable']]) {
      const a = await run(t, ['contracts', 'validationReceipt', '--file', file, ...more]), b = await run(t, ['cbv', 'validate', '--file', file, '--receipt', ...more]);
      assert.deepEqual(a, b);
      assert.equal(a.code, code);
    }
  }
});

test('a receipt says how many events its verdict is about, and none is an alert', () => {
  const ask = (doc, change = () => {}) => {
    const { receipt } = copy(validationReceipt([doc]));
    change(receipt);
    return verifyReceipt(receipt, {}, { documents: [doc] });
  };
  for (const doc of [empty, answer]) {
    const r = ask(doc);
    assert.deepEqual([r.valid, r.reviewRequired, reasons(r.alerts), r.verdict.events], [true, true, ['RECORDED_VERDICT_EMPTY'], 0]);
  }
  const good = ask(full);
  assert.deepEqual([good.valid, good.reviewRequired, good.alerts, good.verdict.events], [true, false, [], full.epcisBody.eventList.length]);
  // One that was written without the number says nothing about it.
  const silent = ask(full, receipt => { delete receipt.verdict.events; });
  assert.deepEqual([silent.verdict.events, reasons(silent.alerts).includes('RECORDED_VERDICT_EMPTY')], [null, false]);
});

test('an empty document beside others is named, and the answer is about the others', async t => {
  const { put } = folder(t), some = put('some.json', full), none = put('none.json', empty);
  const r = await run(t, ['dte', 'wrap', '--file', some, '--file', none, ...WRAP]);
  assert.deepEqual([r.code, r.err], [0, `epcis: review required — 1 reason(s): NO_EVENTS (${none})`]);
  assert.equal(JSON.parse(r.out).credentialSubject.length, full.epcisBody.eventList.length);
  const log = await run(t, ['contracts', 'transparencyLog', '--file', some, '--file', none]);
  assert.deepEqual([log.code, JSON.parse(log.out).alerts.map(x => [x.reason, x.count, x.examples])], [0, [['NO_EVENTS', 1, [{ index: 1 }]]]]);
  // The log is a log like any other, and the next one only speaks about what it adds.
  const next = await run(t, ['contracts', 'transparencyLog', '--existing-log', put('log.json', log.out), '--file', some]);
  assert.deepEqual([next.code, next.err, JSON.parse(next.out).treeSize], [0, '', 3]);
});

// Three lines send their exports and the third one is empty. The answer is about
// the other two, and nobody would ask about the third.
test('every command that reads several documents names the empty one, and no other', async t => {
  const dir = folder(t), none = dir.put('none.json', empty), more = dir.put('more.json', { ...full, epcisBody: { eventList: full.epcisBody.eventList.slice(0, 2) } });
  // The manifest of expectedEventCoverage says for each document who sent it.
  const one = ['hash', 'cbv normalize', 'cbv party', 'signArtifact', 'expectedEventCoverage'];
  // These say with the exit code that the documents are not the ones that they were made from.
  const bound = ['verifyReceipt', 'judgmentStaleness'];
  let compared = 0;
  for (const [call, [args]] of Object.entries(calls(dir, full))) {
    if (one.includes(call)) continue;
    const at = args.findIndex(x => x.endsWith('document.json')), beside = file => [...args.slice(0, at + 1), args[at - 1], file, ...args.slice(at + 1)];
    const alone = await run(t, args), both = await run(t, beside(none)), complete = await run(t, beside(more));
    assert.ok(both.err.split('\n').includes('epcis: review required — 1 reason(s): NO_EVENTS' + (call === 'transparencyLog' ? '' : ' (' + none + ')')), call + ': ' + both.err);
    if (!bound.includes(call)) assert.equal(both.code, alone.code, call);
    assert.doesNotMatch(complete.err + complete.out, /NO_EVENTS/, call);
    compared++;
  }
  assert.equal(compared, 37);
  const plan = { schema: 'epcis-coverage-manifest/v1', sources: [{ id: 'a', plant: 'p', documentIndex: 0 }, { id: 'b', plant: 'p', documentIndex: 1 }], expected: [] };
  const coverage = await run(t, ['contracts', 'expectedEventCoverage', '--manifest', dir.put('plan.json', plan), '--file', more, '--file', none]);
  assert.match(coverage.err, /NO_EVENTS \([^()]*none\.json\)$/);
  const two = await run(t, ['fold', '--file', none, '--file', dir.put('document.json', full), '--file', dir.put('other.json', answer)]);
  assert.match(two.err, /NO_EVENTS \(.*none\.json, .*other\.json\)$/);
});

test('a file that is signed or logged without a check counts as empty when it holds no event at all', async t => {
  const { put, key } = folder(t), sign = ['--sign-key', key, '--verification-method', ISSUER + '#key-1'];
  const envelope = wrapDte([full], { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Example Org' });
  const masked = (doc, options) => maskEvents([doc], { allowGuessable: true, ...options }), advisory = { envelope: 'source-advisory' };
  for (const [name, doc, none] of [
    ['no eventList', { ...full, epcisBody: {} }, true], ['null', { ...full, epcisBody: { eventList: null } }, true],
    ['an object', { ...full, epcisBody: { eventList: {} } }, true], ['no body', { ...full, epcisBody: undefined }, true], ['a list of types', { ...empty, type: ['EPCISDocument'] }, true],
    ['masked', masked(empty), true], ['masked, advisory', masked(empty, advisory), true], ['envelope', { ...envelope, credentialSubject: [] }, true],
    ['full', full, false], ['full, masked', masked(full), false], ['full, masked, advisory', masked(full, advisory), false], ['full, envelope', envelope, false],
    ['one subject', { ...envelope, credentialSubject: envelope.credentialSubject[0] }, false], ['something else', { note: 'no EPCIS' }, false],
  ]) {
    const file = put('artifact.json', doc);
    for (const args of [['signArtifact', '--file', file, ...sign], ['transparencyLog', '--file', file]]) {
      const r = await run(t, ['contracts', ...args]);
      assert.deepEqual([r.code, r.err.includes('NO_EVENTS')], [0, none], name + ', ' + args[0] + ': ' + r.err);
    }
  }
});

test('capture says that there was nothing to store', async t => {
  const file = require.resolve('../kits/full/epcis/postgres.cjs'), real = require(file), at = require.resolve('../kits/full/epcis/cli.cjs'), kept = require.cache[at];
  require.cache[file].exports = { ...real, database: () => ({ ready: async () => {}, capture: async () => ({ inserted: 0, replayed: 0, declared: 0, errors: [] }) }) };
  t.after(() => { require.cache[file].exports = real; require.cache[at] = kept; });
  delete require.cache[at];
  const fresh = require(at), { put } = folder(t), out = t.mock.method(console, 'log', () => {}), err = t.mock.method(console, 'error', () => {});
  for (const [name, doc] of [['none.json', empty], ['some.json', full]]) await fresh.run(['capture', '--file', put(name, doc), '--db', 'example', '--plant', '1']);
  assert.equal(out.mock.callCount(), 2);
  assert.deepEqual(err.mock.calls.map(c => c.arguments[0].replace(/\([^()]*[\\/]/, '(')), ['epcis: review required — 1 reason(s): NO_EVENTS (none.json)']);
});

test('what a program gets for a document without events', () => {
  assert.throws(() => wrapDte([empty], { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Example Org' }), e => e.code === 'InvalidInput' && e.path === 'eventList');
  const masked = maskEvents([empty], { allowGuessable: true });
  assert.deepEqual([masked.reviewRequired, reasons(masked.alerts), masked.summary.events], [true, ['NO_EVENTS', 'GUESSABLE_HASHES'], 0]);
  const audit = auditDocumentUnits([empty]);
  assert.deepEqual([audit.ok, audit.reviewRequired, reasons(audit.alerts), audit.total], [null, true, ['NO_EVENTS'], 0]);
  // Events that carry no unit are nothing unusual.
  const unitless = copy(full);
  unitless.epcisBody.eventList = [{ type: 'ObjectEvent', eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab700001', eventTime: '2026-12-16T13:00:00+09:00', eventTimeZoneOffset: '+09:00',
    action: 'OBSERVE', epcList: ['https://id.gs1.org/01/09520123456788/21/1001'] }];
  const none = auditDocumentUnits([unitless]);
  assert.deepEqual([none.ok, none.reviewRequired, none.alerts, none.total], [true, false, undefined, 0]);
  const compared = verifyConnectivity(maskEvents([full], { allowGuessable: true }), [empty]);
  assert.deepEqual([compared.linked, compared.candidates, reasons(compared.alerts)], [false, 0, ['NO_EVENTS']]);
});
