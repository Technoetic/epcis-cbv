'use strict';

// Values that are left out of a series, because nobody knows which device
// measured them, or because they are about a span of time. Stated limits still
// apply to each of them, and what is left out is told: as an alert where nobody
// judged the value, as a notice where the limits did.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');

const iso = minutes => new Date(Date.UTC(2026, 11, 1) + minutes * 60000).toISOString();
const DEVICE = 'https://id.gs1.org/8004/9521234SENSOR01';
// [minute, report, metadata]: one event each, without a device unless the metadata names one
const document = (...rows) => ({ '@context': 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList: rows.map(([minute, report, metadata = {}], i) => ({
    type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'), action: 'OBSERVE',
    eventTime: iso(minute), eventTimeZoneOffset: '+00:00', epcList: ['https://id.gs1.org/00/095212345678901235'],
    sensorElementList: [{ sensorMetadata: metadata, sensorReport: [{ type: 'Temperature', uom: 'CEL', ...report }] }] })) } });
const values = (...list) => document(...list.map((value, i) => [i * 10, { value }]));
const run = (doc, options = {}) => sensorTraceAnomaly([doc], options);
const reasons = list => list.map(x => x.reason).sort();
const LIMITS = { limits: { min: 2, max: 8 } };

test('without a device each value is compared with the limits, and that is enough', () => {
  for (const method of ['knn', 'focus-online']) {
    const good = run(values(4, 4.1, 3.9, 4, 4.2), { method, ...LIMITS });
    assert.deepEqual([good.limitCheck.verdict, good.limitCheck.readings, good.limitCheck.notCompared], ['within', 5, 0]);
    assert.deepEqual([good.reviewRequired, good.alerts], [false, []]);
    assert.ok(reasons(good.notices).includes('SENSOR_SOURCE_UNKNOWN'));
    assert.deepEqual([good.series, good.sourceAudit.reviewRequired, good.sourceAudit.withheldReports], [[], false, 5]);

    // Warm from the first value on, and the two devices behind it are not known.
    const warm = run(values(9, 9.1, 8.9, 9, 9.2), { method, ...LIMITS });
    assert.equal(warm.limitCheck.verdict, 'exceeded');
    assert.deepEqual(warm.anomalies.map(x => x.reason), ['LIMIT_EXCEEDED']);

    // Without limits nobody judged the values.
    const none = run(values(4, 4.1, 3.9, 4, 4.2), { method });
    assert.deepEqual([none.reviewRequired, reasons(none.alerts)], [true, ['SENSOR_SOURCE_UNKNOWN']]);
    assert.deepEqual([none.insufficient, none.prefixMonotonic], [true, method === 'knn' ? undefined : null]);
  }
});

test('the longest pause counts between values of any device', () => {
  const pause = (...minutes) => run(document(...minutes.map((m, i) => [m, { value: 4 }, i % 2 ? { deviceID: DEVICE } : {}])), LIMITS).limitCheck.longestPause;
  assert.deepEqual(pause(0, 10, 20, 200, 210), { start: iso(20), end: iso(200), minutes: 180 });
  assert.deepEqual(pause(200, 0, 20), { start: iso(20), end: iso(200), minutes: 180 });
  assert.equal(pause(0), null);
  assert.equal(pause(0, 0), null);
});

test('a summary or a span of time has no place in a series', () => {
  const span = { deviceID: DEVICE, startTime: iso(0), endTime: iso(60) };
  for (const [why, report, metadata] of [
    ['SENSOR_AGGREGATE_NOT_POINT', { meanValue: 4 }, { deviceID: DEVICE }],
    ['SENSOR_AGGREGATE_NOT_POINT', { minValue: 3, maxValue: 5 }, { deviceID: DEVICE }],
    ['SENSOR_AGGREGATE_NOT_POINT', { percRank: 90, percValue: 5 }, { deviceID: DEVICE }],
    ['SENSOR_POINT_TIME_UNRESOLVED', { value: 4 }, span],
  ]) {
    const open = run(document([60, report, metadata])), judged = run(document([60, report, metadata]), LIMITS);
    assert.deepEqual([reasons(open.alerts), open.sourceAudit.reasons], [[why], { [why]: 1 }], why);
    assert.deepEqual([judged.alerts, judged.limitCheck.verdict], [[], 'within'], why);
    assert.ok(reasons(judged.notices).includes(why), why);
  }
  // A moment in the report settles it.
  assert.equal(run(document([60, { value: 4, time: iso(60) }, span]), LIMITS).sourceAudit, undefined);
});

test('a measurement that was not asked for raises no question', () => {
  const doc = document([0, { value: 4 }], [0, { type: 'RelativeHumidity', uom: 'P1', value: 80 }]);
  const asked = run(doc, { ...LIMITS, measurement: 'Temperature' });
  assert.deepEqual([asked.limitCheck.verdict, asked.alerts], ['within', []]);
  assert.equal(asked.sourceAudit.reasons.SENSOR_SOURCE_UNKNOWN, 2);
});

test('--fail-on-review asks for a person only where the limits did not answer already', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-withheld-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const code = (doc, ...args) => {
    fs.writeFileSync(path.join(dir, 'doc.json'), JSON.stringify(doc));
    const out = spawnSync(process.execPath, ['scripts/epcis.cjs', 'contracts', 'sensorTraceAnomaly', '--file', path.join(dir, 'doc.json'), ...args], { encoding: 'utf8' });
    return [out.status, JSON.parse(out.stdout).reviewRequired];
  };
  const limits = ['--min', '2', '--max', '8'];
  const step = document(...Array.from({ length: 24 }, (_, i) => [i * 10, { value: i < 12 ? 3 + (i % 3) / 10 : 7 + (i % 3) / 10 }, { deviceID: DEVICE }]));
  assert.deepEqual(code(values(4, 4), ...limits, '--fail-on-review'), [0, false]);
  assert.deepEqual(code(values(4, 4), '--fail-on-review'), [2, true]);
  assert.deepEqual(code(values(4, 9), ...limits, '--fail-on-review'), [2, true]);
  assert.deepEqual(code(document([0, { value: 40, uom: 'FAH' }]), ...limits, '--uom', 'CEL', '--fail-on-review'), [3, true]);
  // Inside the limits, but the level changed.
  assert.deepEqual(code(step, ...limits, '--method', 'focus-online'), [0, true]);
  assert.deepEqual(code(step, ...limits, '--method', 'focus-online', '--fail-on-review'), [2, true]);
});
