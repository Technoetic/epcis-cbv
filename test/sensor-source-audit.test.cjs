'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');

function events({ known = false, sameDevice = false, reportOverride = false, sameLocation = false, n = 16 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const site = i < n / 2 ? 'A' : 'B';
    const device = 'https://example.org/device/' + (sameDevice ? 'A' : site);
    return {
      type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
      eventTime: new Date(Date.UTC(2026, 11, 26, 10, i)).toISOString(),
      eventTimeZoneOffset: '+00:00', action: 'OBSERVE', bizStep: 'sensor_reporting',
      readPoint: { id: 'https://example.org/location/' + (sameLocation ? 'A' : site) },
      sensorElementList: [{
        sensorMetadata: known ? { deviceID: reportOverride ? 'https://example.org/device/master' : device } : {},
        sensorReport: [{ type: 'Temperature', value: site === 'A' ? 3 : 8, uom: 'CEL',
          ...(reportOverride ? { deviceID: device } : {}) }],
      }],
    };
  });
}
const doc = eventList => ({
  '@context': 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld',
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T12:00:00Z',
  epcisBody: { eventList },
});
const run = (list, opts = {}) => sensorTraceAnomaly([doc(list)], { method: 'focus-online', ...opts });

test('missing device identifiers never fabricate a point series, at different or identical locations', () => {
  for (const sameLocation of [false, true]) {
    for (const method of ['focus-online', 'knn']) {
      const out = run(events({ sameLocation }), { method });
      assert.equal(out.series.length, 0);
      assert.deepEqual(out.anomalies, []);
      assert.equal(out.insufficient, true);
      assert.equal(out.reviewRequired, true);
      assert.deepEqual(out.sourceAudit.reasons, { SENSOR_SOURCE_UNKNOWN: 16 });
      assert.equal(out.sourceAudit.numericReports, 16);
      assert.equal(out.sourceAudit.eligiblePointReports, 0);
      assert.equal(out.sourceAudit.withheldReports, 16);
      assert.deepEqual(out.disclosure.warnings, [{ code: 'SENSOR_SOURCE_UNKNOWN', count: 16 }]);
    }
  }
});

test('known distinct devices are separate; a known device moving retains its actual shift', () => {
  for (const reportOverride of [false, true]) {
    const out = run(events({ known: true, reportOverride }));
    assert.deepEqual(out.series.map(s => s.points.length), [8, 8]);
    assert.ok(out.series.every(s => s.scored));
    assert.equal(out.anomalies.length, 0);
    assert.equal(out.sourceAudit, undefined);
  }
  const moving = run(events({ known: true, sameDevice: true }));
  assert.equal(moving.series.length, 1);
  assert.equal(moving.series[0].points.length, 16);
  assert.equal(moving.anomalies.length, 1);
  assert.equal(moving.anomalies[0].reason, 'FOCUS_CHANGEPOINT');
});

test('a mixed stream scores only declared point observations; mean and interval ambiguity remain review evidence', () => {
  const list = events({ known: true, sameDevice: true });
  delete list[8].sensorElementList[0].sensorMetadata.deviceID;
  const aggregate = list[9].sensorElementList[0].sensorReport[0];
  aggregate.meanValue = aggregate.value;
  delete aggregate.value;
  const unresolved = list[10].sensorElementList[0].sensorMetadata;
  unresolved.startTime = '2026-12-26T10:00:00Z';
  unresolved.endTime = '2026-12-26T10:10:00Z';
  const timed = list[11].sensorElementList[0];
  timed.sensorMetadata.startTime = '2026-12-26T10:00:00Z';
  timed.sensorMetadata.endTime = '2026-12-26T10:11:00Z';
  timed.sensorReport[0].time = '2026-12-26T10:11:00Z';
  const out = run(list, { envelope: true });
  assert.equal(out.advisory.series.length, 1);
  assert.equal(out.advisory.series[0].points.length, 13);
  assert.equal(out.advisory.insufficient, false);
  assert.equal(out.advisory.reviewRequired, true);
  assert.deepEqual(out.advisory.sourceAudit.reasons, {
    SENSOR_AGGREGATE_NOT_POINT: 1, SENSOR_POINT_TIME_UNRESOLVED: 1, SENSOR_SOURCE_UNKNOWN: 1,
  });
  assert.equal(out.advisory.sourceAudit.eligiblePointReports, 13);
  assert.equal(out.advisory.sourceAudit.withheldReports, 3);
});

test('withheld examples are bounded and deterministic and counts are not truncated', () => {
  const list = events({ n: 70 });
  const forward = run(list), reverse = run([...list].reverse());
  assert.deepEqual(forward.sourceAudit, reverse.sourceAudit);
  assert.equal(forward.sourceAudit.withheldReports, 70);
  assert.equal(forward.sourceAudit.examples.length, 64);
  assert.equal(forward.sourceAudit.omittedExamples, 6);
});

test('CLI emits the audit and marks an unknown source for review without inventing a signal', t => {
  const dir = mkdtempSync(join(tmpdir(), 'epcis-sensor-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'events.json');
  writeFileSync(file, JSON.stringify(doc(events())));
  const out = spawnSync(process.execPath, ['scripts/epcis.cjs', 'contracts', 'sensorTraceAnomaly',
    '--file', file, '--method', 'focus-online', '--envelope'], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const payload = JSON.parse(out.stdout);
  assert.equal(payload.advisory.reviewRequired, true);
  assert.equal(payload.advisory.sourceAudit.withheldReports, 16);
  assert.equal(payload.advisory.anomalies.length, 0);
  assert.match(out.stderr, /SENSOR_SOURCE_UNKNOWN/);
  const strict = spawnSync(process.execPath, ['scripts/epcis.cjs', 'contracts', 'sensorTraceAnomaly',
    '--file', file, '--method', 'focus-online', '--fail-on-review'], { encoding: 'utf8' });
  assert.equal(strict.status, 2, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).sourceAudit.withheldReports, 16);
});
