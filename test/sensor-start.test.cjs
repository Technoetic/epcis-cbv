'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { focusOnlineDetect, checkFocusPrefixMonotonicity } = require('../kits/full/epcis/sensor-focus.cjs');
const { noiseSeries } = require('../scripts/benchmark-sensor.cjs');

const EXAMPLE = path.join(__dirname, '../kits/full/examples/epcis/cold-chain-series.json');
const start = Date.UTC(2026, 11, 1);
const iso = minutes => new Date(start + minutes * 60000).toISOString();
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
function document(reports) {
  return { '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'], type: 'EPCISDocument',
    schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList: reports.map(({ at, recorded, ...report }, i) => ({
      type: 'ObjectEvent', eventID: id(i + 1), eventTime: iso(at ?? i * 10), eventTimeZoneOffset: '+00:00',
      ...(recorded !== undefined ? { recordTime: iso(recorded) } : {}),
      action: 'OBSERVE', epcList: ['https://id.gs1.org/00/095212345678901235'],
      sensorElementList: [{ sensorMetadata: { time: iso(at ?? i * 10), deviceID: 'https://id.gs1.org/8004/9521234SENSOR01' },
        sensorReport: [{ type: 'Temperature', uom: 'CEL', ...report }] }],
    })) } };
}
const temperatures = values => document(values.map(value => ({ value })));
const wave = i => [0, .1, -.1, .05, -.05][i % 5];
const flat = (n, more = () => 0) => Array.from({ length: n }, (_, i) => Number((4 + wave(i) + more(i)).toFixed(2)));
const focus = (doc, options = {}) => sensorTraceAnomaly([doc], { method: 'focus-online', ...options });
const reasons = list => list.map(x => x.reason);
const changes = result => result.anomalies.filter(a => a.reason === 'FOCUS_CHANGEPOINT');
const beyond = result => result.anomalies.filter(a => a.reason === 'LIMIT_EXCEEDED');
const warmFirst = flat(36, i => i < 8 ? 4.2 : 0);

test('a shipment that is warm from the start is not called normal without a remark', () => {
  const result = focus(temperatures(warmFirst));
  assert.ok(!changes(result).some(a => a.direction === 'up'));
  const falls = changes(result).filter(a => a.direction === 'down');
  assert.ok(falls.length && falls.every(a => /possible recovery from an abnormal start/.test(a.ambiguous)));
  assert.ok(reasons(result.alerts).includes('POSSIBLE_RECOVERY'));
  assert.equal(result.series[0].baseline.source, 'from-first-samples');

  // Warm all the way: nothing changes, so only the notice can say it.
  const always = focus(temperatures(flat(36, () => 4.2)));
  assert.deepEqual(always.anomalies, []);
  assert.equal(always.reviewRequired, false);
  assert.deepEqual(reasons(always.notices), ['BASELINE_FROM_FIRST_SAMPLES']);
  assert.match(always.notices[0].detail, /wrong from the start cannot be seen/);
});

test('stated limits judge every sample from the first one, with both methods', () => {
  for (const method of ['knn', 'focus-online']) {
    const check = (values, limits = { min: 2, max: 8 }) => sensorTraceAnomaly([temperatures(values)], { method, limits });
    const warm = check(warmFirst);
    assert.equal(warm.limitCheck.verdict, 'exceeded');
    assert.deepEqual(beyond(warm).map(a => [a.interval.start, a.interval.end, a.direction, a.readings, a.extreme]),
      [[iso(0), iso(70), 'up', 8, 8.3]]);
    assert.equal(beyond(check(flat(36, () => 4.2)))[0].readings, 36);
    assert.deepEqual(check(flat(36)).limitCheck, { min: 2, max: 8, appliedTo: ['Temperature CEL'], readings: 36, notCompared: 0, intervals: 0,
      longestPause: { start: iso(0), end: iso(10), minutes: 10 }, verdict: 'within' });
    // The limit itself is allowed; one sample is enough; below zero works.
    assert.equal(check([8, 2]).limitCheck.verdict, 'within');
    assert.equal(check([8.01]).limitCheck.verdict, 'exceeded');
    assert.deepEqual(beyond(check([-18, -14.9, -19], { max: -15 })).map(a => [a.direction, a.extreme, a.readings]), [['up', -14.9, 1]]);
    assert.deepEqual(beyond(check([4, 1.9, 9, 4])).map(a => a.direction).sort(), ['down', 'up']);
  }
});

test('limits also read the extremes of a summary', () => {
  const summary = report => sensorTraceAnomaly([document([report])], { limits: { min: 2, max: 8 } });
  assert.equal(summary({ meanValue: 5, minValue: 3, maxValue: 7 }).limitCheck.verdict, 'within');
  assert.equal(summary({ meanValue: 5, minValue: 3, maxValue: 12 }).limitCheck.verdict, 'exceeded');
  const only = summary({ maxValue: 12 });
  assert.equal(only.limitCheck.verdict, 'exceeded');
  assert.ok(reasons(only.notices).includes('SENSOR_AGGREGATE_NOT_POINT'));
  // Without limits nobody looked at that number.
  assert.ok(reasons(sensorTraceAnomaly([document([{ maxValue: 12 }])]).alerts).includes('SENSOR_AGGREGATE_NOT_POINT'));
});

test('one number is never applied to two measurements or two units', () => {
  const both = document([{ value: 4 }, { value: 80, type: 'RelativeHumidity', uom: 'P1' }]);
  const limits = { min: 2, max: 8 };
  assert.throws(() => sensorTraceAnomaly([both], { limits }), e => e.code === 'InvalidInput' && /RelativeHumidity P1, Temperature CEL/.test(e.message));
  const named = sensorTraceAnomaly([both], { limits, measurement: 'Temperature' });
  assert.equal(named.limitCheck.verdict, 'within');
  assert.equal(named.limitCheck.readings, 1);
  assert.ok(reasons(named.notices).includes('OTHER_MEASUREMENT'));
  const units = sensorTraceAnomaly([document([{ value: 4 }, { value: 39, uom: 'FAH' }])], { limits, uom: 'CEL' });
  assert.equal(units.limitCheck.readings, 1);
  assert.ok(reasons(units.alerts).includes('REFERENCE_NOT_APPLIED'));
  const none = sensorTraceAnomaly([both], { limits, measurement: 'Illuminance' });
  assert.equal(none.limitCheck.verdict, 'not-checked');
  assert.ok(reasons(none.alerts).includes('REFERENCE_NOT_APPLIED'));
  assert.throws(() => sensorTraceAnomaly([both], { measurement: 'Temperature' }), /limits or a target/);
  assert.throws(() => sensorTraceAnomaly([both], { limits: { min: 8, max: 2 }, measurement: 'Temperature' }), /above the upper/);
});

test('a target or a known good run replaces the first samples as the normal level', () => {
  const target = focus(temperatures(warmFirst), { target: 4 });
  const [first] = changes(target);
  assert.equal(first.direction, 'up');
  assert.equal(first.changeStart, iso(0));
  assert.equal(first.interval.start, iso(50)); // raised when the noise of six samples is known
  assert.ok(!changes(target).some(a => a.direction === 'down' || a.ambiguous));
  assert.equal(target.series[0].baseline.source, 'target');

  const good = temperatures(flat(24));
  const known = focus(temperatures(warmFirst), { baselineFrom: [good] });
  assert.equal(changes(known)[0].interval.start, iso(0));
  assert.equal(known.series[0].baseline.source, 'reference');
  assert.deepEqual(known.parameters.baselineFrom, { 'Temperature CEL': 24 });
  assert.equal(focus(temperatures([8.4]), { baselineFrom: [good] }).anomalies.length, 1); // one sample is enough
  for (const options of [{ target: 4 }, { baselineFrom: [good] }]) assert.deepEqual(focus(temperatures(flat(36)), options).anomalies, []);

  const few = focus(temperatures(warmFirst), { baselineFrom: [temperatures(flat(5))] });
  assert.ok(reasons(few.alerts).includes('REFERENCE_NOT_APPLIED'));
  assert.equal(few.series[0].baseline.source, 'from-first-samples');
  assert.throws(() => focus(good, { target: 4, baselineFrom: [good] }), /not both/);
  assert.throws(() => sensorTraceAnomaly([good], { target: 4 }), /focus-online/);
});

test('nothing scored gives no claim about earlier alarms', () => {
  const short = focus(temperatures(flat(6)));
  assert.equal(short.insufficient, true);
  assert.equal(short.prefixMonotonic, null);
  assert.equal(short.prefixMonotonicReason, 'no series was scored');
  assert.ok(reasons(short.alerts).includes('INSUFFICIENT_SAMPLES'));
  const scored = focus(temperatures(flat(7)));
  assert.equal(scored.prefixMonotonic, true);
  assert.match(scored.prefixMonotonicReason, /arrive in time order/);
  const text = focus(document([{ stringValue: 'ok' }]));
  assert.ok(reasons(text.alerts).includes('NO_READINGS'));
  assert.ok(reasons(text.notices).includes('NOT_A_NUMBER'));
});

test('a sample that arrives late and changes earlier alarms is reported', () => {
  const values = [4, 4.1, 3.9, 4, 4.05, 3.95, 4, 4.1, 5.8, 5.9, 4];
  const inOrder = values.map((value, i) => ({ value, at: i * 10, recorded: i * 10 + 1 }));
  const before = focus(document(inOrder));
  assert.equal(changes(before).length, 1);
  assert.deepEqual(before.series[0].arrival, { basis: 'recordTime', lateSamples: 0, changedAlarms: false });
  assert.equal(before.prefixMonotonic, true);
  assert.ok(!reasons([...before.alerts, ...before.notices]).includes('LATE_SAMPLES'));

  const late = [5, 7, 8].map(at => ({ value: 8, at, recorded: 500 }));
  const after = focus(document([...inOrder, ...late]));
  assert.equal(after.series[0].arrival.lateSamples, 3);
  assert.equal(after.series[0].arrival.changedAlarms, true);
  assert.equal(after.prefixMonotonic, false);
  assert.ok(reasons(after.alerts).includes('LATE_SAMPLES'));

  // Late but harmless, and an unknown order of arrival.
  const harmless = focus(document([...inOrder, { value: 4, at: 65, recorded: 500 }]));
  assert.equal(harmless.series[0].arrival.changedAlarms, false);
  assert.ok(reasons(harmless.notices).includes('LATE_SAMPLES'));
  assert.deepEqual(focus(temperatures(values)).series[0].arrival, { basis: 'unknown' });
});

test('the default settings give the values of the formula', () => {
  const quiet = (n, ...more) => [...Array(n).fill(4), ...more].map((value, i) => ({ t: i * 10, value }));
  // One sample x above six equal ones: z = x / 0.25, and the level itself has
  // the variance of a median of six, pi/2/6 of one reading.
  const score = x => (x / .25) ** 2 / 2 / (1 + Math.PI / 2 / 6);
  const hit = focusOnlineDetect(quiet(6, 5.5)).flaggedPoints[0];
  assert.ok(Math.abs(hit.score - score(1.5)) < 1e-6);
  assert.equal(hit.zScore, 6);
  assert.ok(score(1.25) < 10 && score(1.26) > 10);
  assert.equal(focusOnlineDetect(quiet(6, 5.25)).flaggedPoints.length, 0);
  assert.equal(focusOnlineDetect(quiet(6, 5.26)).flaggedPoints.length, 1);
  assert.equal(focusOnlineDetect(quiet(6)).scored, false);
  assert.equal(focusOnlineDetect(quiet(7)).scored, true);
  // A run one scale unit high counts as 1.5 n - 1.125 n under the default
  // minimum shift, over 1 + n pi/12: past 1 at the ninth sample.
  assert.deepEqual(focusOnlineDetect(quiet(20, ...Array(9).fill(4.25)), { threshold: 1 }).flaggedIndices, [28]);
  assert.deepEqual(focusOnlineDetect(quiet(20, ...Array(9).fill(4.25)), { threshold: 1, minShift: 0 }).flaggedIndices[0], 24);
  const gap = minutes => { const p = quiet(8); p[7].t = 60 + minutes; return focusOnlineDetect(p).causalTimeGaps.length; };
  assert.deepEqual([gap(30), gap(31)], [0, 1]);

  const { parameters } = focus(temperatures(flat(12)));
  assert.deepEqual(parameters, { method: 'focus-online', calculation: 'focus-online/2', warmup: 6, minShift: 1.5, scaleFloor: .25, threshold: 10, timeGapFactor: 3 });
});

test('noise and correlation raise few false alarms, and the detector still finds a real change', () => {
  const share = (sd, correlation, samples, shift = () => 0, runs = 150) => {
    let hits = 0;
    for (let seed = 1; seed <= runs; seed++) {
      const points = noiseSeries({ seed, samples, sd, correlation }).map((p, i) => ({ ...p, value: p.value + shift(i) }));
      hits += focusOnlineDetect(points).intervals.length > 0;
    }
    return hits / runs;
  };
  assert.ok(share(.3, .8, 36) <= .05); // 0.52 before v0.18.0
  assert.ok(share(.3, .8, 144) <= .08); // 0.90
  assert.ok(share(.5, 0, 36) <= .10); // 0.27
  assert.ok(share(.12, 0, 36, i => i >= 15 && i < 22 ? 1.05 : 0) >= .85);
  assert.equal(share(.3, 0, 36, i => i === 15 ? 4.2 : 0), 1);
});

test('alarms stay when samples follow, with every kind of reference', () => {
  const reference = noiseSeries({ seed: 99, samples: 30, sd: .3, correlation: .4 }).map(p => p.value);
  for (const options of [{}, { target: 4 }, { reference }, { warmup: 3, threshold: 2 }, { target: 4, warmup: 9, threshold: 3 }]) {
    for (let seed = 1; seed <= 10; seed++) {
      const points = noiseSeries({ seed, samples: 40, sd: .4, correlation: seed % 3 * .4 }).map((p, i) => ({ ...p, value: p.value + (i % 13 < 3 ? 2 : 0) }));
      assert.equal(checkFocusPrefixMonotonicity(points, options).violations, 0);
    }
  }
});

test('the example shows an excursion, and the exit code follows the stated limits', () => {
  const run = (...more) => spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'),
    'contracts', 'sensorTraceAnomaly', '--file', EXAMPLE, ...more], { encoding: 'utf8' });
  const result = run('--method', 'focus-online', '--min', '2', '--max', '8');
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).anomalies.map(a => [a.reason, a.interval.start.slice(11, 16), a.interval.end.slice(11, 16)]),
    [['FOCUS_CHANGEPOINT', '13:00', '13:50'], ['LIMIT_EXCEEDED', '13:10', '13:40']]);
  const unmatched = run('--max', '8', '--uom', 'FAH');
  assert.equal(unmatched.status, 3);
  const wide = run('--min', '-5', '--max', '15', '--envelope');
  assert.equal(wide.status, 0, wide.stderr);
  assert.equal(JSON.parse(wide.stdout).advisory.limitCheck.verdict, 'within');
});
