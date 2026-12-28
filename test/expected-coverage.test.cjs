'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { expectedEventCoverage: audit } = require('../kits/full/epcis/coverage.cjs');
const { PINNED } = require('../kits/full/epcis/profile.cjs');
const LOT = 'https://example.org/lot/one';
const T0 = '2026-12-26T10:00:00Z', T1 = '2026-12-26T11:00:00Z';
const RID = '2026-12-26T11:03:00Z';
const event = (n, changes = {}) => ({
  type: 'ObjectEvent', eventID: 'https://example.org/event/' + n, action: 'OBSERVE',
  quantityList: [{ epcClass: LOT, quantity: 1 }], bizStep: 'shipping',
  eventTime: T0, eventTimeZoneOffset: '+00:00', recordTime: RID, ...changes,
});
const doc = (...events) => ({ '@context': [PINNED], type: events.length ? 'EPCISDocument' : 'EPCISQueryDocument', schemaVersion: '2.0',
  creationDate: T1, epcisBody: events.length ? { eventList: events } : { queryResults: { queryName: 'q', resultsBody: { eventList: [] } } } });
const scope = (changes = {}) => ({ id: 'expected-1', plant: 'plant-1', lot: LOT, eventType: 'ObjectEvent',
  bizStep: 'shipping', window: { ge: T0, lt: T1 }, expectedCount: 1, ...changes });
const source = (index, changes = {}) => ({ id: 'file-' + index, plant: 'plant-1', documentIndex: index, ...changes });
const manifest = (changes = {}) => ({ schema: 'epcis-coverage-manifest/v1',
  sources: [source(0)], expected: [scope()], ...changes });
test('event count, direct lot and half-open window; no inferred plant', () => {
  const report = audit(manifest(), [doc(event(1), event(2, { eventTime: T1, recordTime: RID }))]);
  assert.equal(report.verdict, 'pass');
  assert.equal(report.scopes[0].observed, 1);
  assert.equal(report.scopes[0].coverage, 1);
  const wrong = audit(manifest({ sources: [source(0, { plant: 'plant-2' })] }), [doc(event(1))]);
  assert.equal(wrong.scopes[0].status, 'not_known');
  assert.equal(wrong.scopes[0].coverage, null);
});
test('missing is only asserted within a complete declared local scope', () => {
  const report = audit(manifest({ expected: [scope({ expectedCount: 2 })] }), [doc(event(1))]);
  assert.equal(report.verdict, 'fail');
  assert.equal(report.scopes[0].missing, 1);
  const incomplete = audit(manifest({ sources: [source(0), source(null)] , expected: [scope({ expectedCount: 2 })] }), [doc(event(1))]);
  assert.equal(incomplete.verdict, 'incomplete');
  assert.equal(incomplete.scopes[0].status, 'unread');
  assert.equal(incomplete.scopes[0].missing, null);
});
test('denominator unknown and explicitly expecting zero are not 100 percent', () => {
  for (const count of [null, 0]) {
    const report = audit(manifest({ expected: [scope({ expectedCount: count })] }), [doc()]);
    assert.equal(report.scopes[0].coverage, null);
    assert.equal(report.scopes[0].status, count === null ? 'not_known' : 'not_expected');
  }
  const report = audit(manifest({ expected: [scope({ expectedCount: 0 })] }), [doc(event(1))]);
  assert.equal(report.findings[0].code, 'unexpected_events');
});
test('same original event replay does not inflate count across files', () => {
  const report = audit(manifest({ sources: [source(0), source(1)] }), [doc(event(1)), doc(event(1))]);
  assert.equal(report.scopes[0].observed, 1);
  assert.equal(report.scopes[0].replayed, 1);
  assert.deepEqual(report.scopes[0].observedSources, ['file-0','file-1']);
});
test('ambiguous plant attribution or event content produces finding plus incomplete', () => {
  for (const [secondSource, changes] of [
    [source(1, { plant: 'plant-2' }), {}],
    [source(1), { action: 'ADD' }],
  ]) {
    const report = audit(manifest({ sources: [source(0), secondSource] }), [doc(event(1)), doc(event(1, changes))]);
    assert.equal(report.scopes[0].ambiguous, 1);
    assert.equal(report.scopes[0].observed, 0);
    assert.equal(report.verdict, 'fail');
    assert.ok(report.incompleteReasons.length);
  }
});
test('record cutoff, known-late and unknown arrival are distinct; no hidden event ref', () => {
  const late = audit(manifest({ asOfRecordTime: T1 }), [doc(event(1))]);
  assert.equal(late.scopes[0].late, 1);
  assert.equal(late.scopes[0].missing, 1);
  const unknown = audit(manifest({ asOfRecordTime: T1 }), [doc(JSON.parse(JSON.stringify(event(1, { recordTime: undefined }))))]);
  assert.equal(unknown.scopes[0].unknownRecordTime, 1);
  assert.equal(unknown.scopes[0].missing, null);
  assert.equal(JSON.stringify(unknown).includes('https://example.org/event/1'), false);
  const replay = audit(manifest({ asOfRecordTime: RID, sources: [source(0), source(1)] }),
    [doc(event(1)), doc(event(1, { recordTime: '2026-12-26T11:04:00Z' }))]);
  assert.equal(replay.scopes[0].observed, 1);
});
test('invalid input documents are unread rather than silently discarded', () => {
  const report = audit(manifest({ sources: [source(0), source(1)] }), [doc(event(1)), {}]);
  assert.equal(report.sources[1].status, 'unread');
  assert.equal(report.scopes[0].observed, 1);
  assert.equal(report.verdict, 'incomplete');
});
test('strict manifest scope and slot validation', () => {
  for (const m of [
    manifest({ expected: [scope({ extra: true })] }),
    manifest({ sources: [] }),
    manifest({ sources: [source(0), source(0, { id: 'repeated' })] }),
    manifest({ expected: [scope(), scope({id: 'x'})] }),
    manifest({ expected: [scope({ window: { ge: T1, lt: T0 } })] }),
  ]) assert.throws(() => audit(m, [doc()]));
});
test('known excess and unread source retain finding and incomplete independently', () => {
  const report = audit(manifest({ sources: [source(0), source(null)] }), [doc(event(1), event(2))]);
  assert.equal(report.verdict, 'fail');
  assert.equal(report.scopes[0].extra, 1);
  assert.equal(report.scopes[0].coverage, null);
  assert.ok(report.findings.some(x => x.code === 'unexpected_events'));
  assert.ok(report.incompleteReasons.some(x => x.code === 'unread_source'));
});
test('unprovided business step cannot count as present or prove absence', () => {
  const unlabelled = event(1); delete unlabelled.bizStep;
  const report = audit(manifest(), [doc(unlabelled)]);
  assert.equal(report.scopes[0].unknownStep, 1);
  assert.equal(report.scopes[0].status, 'not_known');
  assert.equal(report.scopes[0].missing, null);
});


test('a visible declaration with only a later original is not evidence of a known original', () => {
  const original = event(1, { recordTime: '2026-12-26T12:00:00Z' });
  const declaration = { ...original, recordTime: '2026-12-26T11:05:00Z',
    errorDeclaration: { declarationTime: '2026-12-26T11:05:00Z' } };
  const result = audit(manifest({ asOfRecordTime: '2026-12-26T11:10:00Z' }), [doc(original, declaration)]);
  assert.equal(result.scopes[0].observed, 0);
  assert.equal(result.scopes[0].declarationOnly, 1);
  assert.equal(result.scopes[0].late, 1);
  assert.equal(result.scopes[0].missing, null);
  assert.equal(result.verdict, 'incomplete');
});

test('CLI retains source slots and JSON on pass, finding, incomplete and mixed results', t => {
  const fs = require('node:fs'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'epcis-coverage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const m = path.join(dir, 'manifest.json'), f = path.join(dir, 'capture.json'), absent = path.join(dir, 'absent.json');
  fs.writeFileSync(f, JSON.stringify(doc(event(1))));
  const run = (spec, files) => {
    fs.writeFileSync(m, JSON.stringify(spec));
    const proc = spawnSync(process.execPath, ['scripts/epcis.cjs', 'contracts', 'expectedEventCoverage',
      '--manifest', m, ...files.flatMap(file => ['--file', file])], { encoding: 'utf8' });
    return { status: proc.status, result: JSON.parse(proc.stdout) };
  };
  assert.equal(run(manifest(), [f]).status, 0);
  const finding = run(manifest({ expected: [scope({ expectedCount: 2 })] }), [f]);
  assert.equal(finding.status, 2);
  assert.equal(finding.result.scopes[0].missing, 1);
  const unread = run(manifest({ sources: [source(0), source(1)], expected: [scope({ expectedCount: 2 })] }), [absent, f]);
  assert.equal(unread.status, 3);
  assert.equal(unread.result.scopes[0].observed, 1);
  assert.deepEqual(unread.result.scopes[0].observedSources, ['file-1']);
  assert.equal(unread.result.scopes[0].missing, null);
  const mixed = run(manifest({ sources: [source(0), source(1)], expected: [scope({ expectedCount: 0 })] }), [f, absent]);
  assert.equal(mixed.status, 2);
  assert.equal(mixed.result.findings[0].code, 'unexpected_events');
  assert.ok(mixed.result.incompleteReasons.length);
  const noFile = run(manifest({ sources: [source(null)] }), []);
  assert.equal(noFile.status, 3);
  assert.equal(noFile.result.scopes[0].observed, 0);
});
