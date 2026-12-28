'use strict';

// sensorTraceAnomaly with --periodic-defrost, --cross-sensor-drift and --method pdrs-linear:
// what is taken out, compared or left out has to be told, and good data stays quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { analyzePeriodicDefrost, baluevFap, pdrsLinearDetect, crossSensorCoherenceAudit, computeVus } = require('../kits/full/epcis/sensor-periodic.cjs');

const iso = t => new Date(Date.UTC(2026, 0, 1) + t * 60_000).toISOString();
const device = n => 'https://id.gs1.org/8004/9521234SENSOR0' + n;
const PALLET = 'https://id.gs1.org/00/095212345678901235', OTHER_PALLET = 'https://id.gs1.org/00/195212345678901232';
const HERE = 'https://id.gs1.org/414/9521321000018', THERE = 'https://id.gs1.org/414/9521321000025';

// The same noise in every run.
function noise(seed, sd = 0.12) {
  let state = seed | 0;
  const next = () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  return () => sd * Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
}
// One reading every ten minutes: { n, from, dt, at, more } change that.
function series(which, value, { n = 36, from = 0, dt = 10, more = {} } = {}) {
  return Array.from({ length: n }, (_, i) => ({ t: from + i * dt, device: which && device(which), value: Number(value(i).toFixed(3)), ...more }));
}
function documents(...lists) {
  const rows = lists.flat().sort((a, b) => a.t - b.t);
  return [{
    '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-16T07:00:00Z',
    epcisBody: { eventList: rows.map(({ t, device: deviceID, value, uom = 'CEL', type = 'Temperature', epc = PALLET, place, lot, recordTime }, i) => ({
      type: 'ObjectEvent', eventID: 'urn:uuid:5b0f7c1e-6a2d-4c39-9d10-' + String(i + 1).padStart(12, '0'), eventTime: iso(t), eventTimeZoneOffset: '+00:00',
      ...(recordTime ? { recordTime: iso(recordTime) } : {}), ...(lot ? { quantityList: [{ epcClass: lot }] } : { epcList: [epc] }), action: 'OBSERVE', bizStep: 'transporting',
      ...(place ? { readPoint: { id: place } } : {}),
      sensorElementList: [{ sensorMetadata: { time: iso(t), ...(deviceID ? { deviceID } : {}) }, sensorReport: [{ type, value, uom }] }],
    })) },
  }];
}
const reasons = list => (list || []).map(x => x.reason).sort();
const entry = (result, reason) => [...result.alerts, ...result.notices].find(x => x.reason === reason);
const defrost = i => (i % 12 >= 7 && i % 12 <= 9 ? 2.3 : 0);
const at = (start, n = 7, by = 4.2) => i => (i >= start && i < start + n ? by : 0);
const FOCUS = { method: 'focus-online' }, CYCLE = { ...FOCUS, periodicDefrost: true }, PDRS = { method: 'pdrs-linear' }, CROSS = { ...PDRS, crossSensorDrift: true };
const changes = result => result.anomalies.filter(a => ['FOCUS_CHANGEPOINT', 'PDRS_SEGMENT', 'KNN_DISTANCE'].includes(a.reason));
const hits = (result, from, to) => changes(result).some(a => a.interval.start <= iso(to * 10) && a.interval.end >= iso(from * 10));

test('a defrost is taken out, and the result says what was there', () => {
  const e = noise(5), value = i => 4 + e() + defrost(i), docs = documents(series(1, value, { n: 72 }));
  assert.ok(changes(sensorTraceAnomaly(docs, FOCUS)).length >= 3);
  for (const options of [CYCLE, { ...PDRS, periodicDefrost: true }, { periodicDefrost: true }]) {
    const result = sensorTraceAnomaly(docs, options), readings = result.series[0].points.map(p => p.value);
    assert.equal(changes(result).length, 0);
    assert.equal(result.reviewRequired, false);
    const [example] = entry(result, 'PERIODIC_CYCLE_REMOVED').examples;
    assert.ok(Math.abs(example.periodMinutes - 120) < 3);
    assert.equal(example.cycles, 6);
    assert.equal(example.highest.value, Math.max(...readings), 'the highest reading, as it was recorded');
    assert.equal(example.highest.eventID, result.series[0].points.find(p => p.value === example.highest.value).eventID);
    assert.ok(example.lowest.value > example.level + 1);
    assert.deepEqual(result.series[0].periodicDefrost.highest, example.highest);
  }
});

test('limits go by the readings as recorded, not by what is left of them', () => {
  const e = noise(5), docs = documents(series(1, i => 4 + e() + (i % 12 >= 7 && i % 12 <= 8 ? 6 : 0), { n: 72 }));
  const result = sensorTraceAnomaly(docs, { ...CYCLE, limits: { max: 8 } });
  assert.equal(result.series[0].periodicDefrost.detected, true);
  assert.equal(result.limitCheck.verdict, 'exceeded');
  assert.equal(result.limitCheck.intervals, 6);
  assert.ok(result.anomalies.filter(a => a.reason === 'LIMIT_EXCEEDED').every(a => a.extreme > 9 && a.corrected === undefined));
});

test('a cycle is left in when the times of the readings may have made it, or when it explains little', () => {
  // Two readings a day, ten minutes apart, and the first one is always warmer.
  const e = noise(210), daily = Array.from({ length: 20 }, (_, i) => ({ t: (i >> 1) * 1440 + (i % 2) * 10, device: device(1), value: Number((4 + e() + (i % 2 ? 0 : 3)).toFixed(3)) }));
  const result = sensorTraceAnomaly(documents(daily), CYCLE), { detected, reason, windowAliasPower } = result.series[0].periodicDefrost;
  assert.deepEqual([detected, reason], [false, 'SAMPLING_WINDOW_ALIAS']);
  assert.ok(windowAliasPower >= 0.5);
  assert.ok(entry(result, 'PERIODIC_CYCLE_NOT_JUDGED'));
  // A weak cycle, and readings that jump by twelve degrees beside it.
  const f = noise(103), points = Array.from({ length: 96 }, (_, i) => ({ t: i * 10, value: Number((4 + f() + (i % 12 >= 7 && i % 12 <= 9 ? 0.6 : 0) + (i % 29 === 5 ? (i % 2 ? 12 : -12) : 0)).toFixed(3)) }));
  const weak = analyzePeriodicDefrost(points);
  assert.deepEqual([weak.detected, weak.reason], [false, 'BELOW_L1_REDUCTION']);
  assert.equal(weak.detrendedPoints, points);
  assert.equal(analyzePeriodicDefrost(points, { minL1Reduction: 0.1 }).detected, true);
});

test('the bound for a cycle by chance agrees with a calculation by hand', () => {
  // Six readings leave 5 and 3 degrees of freedom. Gamma(5 / 2) / Gamma(2) is 3 / 4 of the root of pi.
  const width = 0.1 * 100 * Math.sqrt(Math.PI / 3), tau = 0.75 * Math.sqrt(Math.PI) * width * Math.sqrt(0.9) * 0.1;
  const byHand = 1 - (1 - 0.1 ** 1.5) * Math.exp(-tau);
  assert.equal(byHand.toFixed(6), '0.733578');
  assert.equal(baluevFap(0.9, 6, 0.1, 100).toFixed(9), byHand.toFixed(9));
});

test('an excursion beside a defrost is found and marked as found in corrected values', () => {
  const e = noise(5), docs = documents(series(1, i => 4 + e() + defrost(i) + at(40)(i), { n: 72 }));
  for (const options of [CYCLE, { ...PDRS, periodicDefrost: true }, { periodicDefrost: true }]) {
    const result = sensorTraceAnomaly(docs, options), [found, ...others] = changes(result);
    assert.equal(others.length, 0);
    assert.ok(found.interval.start <= iso(400) && found.interval.end >= iso(460));
    assert.equal(found.corrected, true);
    const inside = result.series[0].points.filter(p => p.t >= found.interval.start && p.t <= found.interval.end).map(p => p.value);
    assert.deepEqual(found.recorded, { lowest: Math.min(...inside), highest: Math.max(...inside) });
    if (result.series[0].baseline) assert.equal(result.series[0].baseline.corrected, true);
  }
  const without = sensorTraceAnomaly(docs, FOCUS);
  assert.ok(without.anomalies.every(a => a.corrected === undefined && a.recorded === undefined));
  assert.equal(without.series[0].baseline.corrected, undefined);
});

test('one or two excursions are no cycle, wherever they are', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const e = noise(seed), first = 8 + seed % 20, second = first + 10 + (seed * 7) % 25;
    for (const starts of [[first], [first, second]]) {
      const docs = documents(series(1, i => 4 + e() + starts.reduce((sum, s) => sum + at(s)(i), 0), { n: 72 }));
      const result = sensorTraceAnomaly(docs, CYCLE), plain = sensorTraceAnomaly(docs, FOCUS);
      assert.equal(result.series[0].periodicDefrost.detected, false, `seed ${seed}, excursions at ${starts}`);
      assert.deepEqual(changes(result), changes(plain));
      assert.ok(starts.every(s => hits(result, s, s + 6)));
    }
  }
});

test('noise is no cycle', () => {
  for (const sd of [0.12, 0.3, 0.5]) for (let seed = 1; seed <= 15; seed++) {
    const e = noise(seed * 101, sd), points = Array.from({ length: 72 }, (_, i) => ({ t: i * 10, value: 4 + e() }));
    const { detected, detrendedPoints } = analyzePeriodicDefrost(points);
    assert.equal(detected, false);
    assert.equal(detrendedPoints, points);
  }
});

test('taking a cycle out makes no change that was not there', () => {
  for (const sd of [0.12, 0.3]) for (let seed = 1; seed <= 12; seed++) {
    const e = noise(seed * 13, sd), points = Array.from({ length: 72 }, (_, i) => ({ t: i * 10, value: 4 + e() + defrost(i) }));
    const { detected, detrendedPoints, level } = analyzePeriodicDefrost(points);
    assert.equal(detected, true);
    detrendedPoints.forEach((p, i) => {
      assert.ok(Math.abs(p.value - level) <= Math.abs(points[i].value - level) + 3 * sd, `seed ${seed}, sample ${i}`);
    });
  }
});

test('a cycle is found in a long series too, within seconds', () => {
  const e = noise(3, 0.2), points = Array.from({ length: 9000 }, (_, i) => ({ t: i * 10, value: 4 + e() + defrost(i) }));
  const started = Date.now(), { detected, periodMinutes, cyclesImproved, detrendedPoints } = analyzePeriodicDefrost(points);
  assert.equal(detected, true);
  assert.ok(Math.abs(periodMinutes - 120) < 0.02, String(periodMinutes));
  assert.equal(cyclesImproved, 750);
  assert.ok(detrendedPoints.filter(p => p.value > 5.2).length < 10, 'no defrost is left over');
  assert.ok(Date.now() - started < 10_000);
});

test('a series that cannot show a cycle is told', () => {
  const result = sensorTraceAnomaly(documents(series(1, i => 4 + defrost(i), { n: 17 })), CYCLE);
  assert.deepEqual(entry(result, 'PERIODIC_CYCLE_NOT_JUDGED').examples[0].because, 'INSUFFICIENT_POINTS_FOR_PERIODICITY');
  assert.equal(result.series[0].periodicDefrost.detected, false);
});

test('late samples are judged with the cycle taken out as well', () => {
  const e = noise(5), rows = series(1, i => 4 + e() + defrost(i) + at(40)(i), { n: 72 }).map((row, i) => ({ ...row, recordTime: i === 41 ? 900 : i * 10 + 1 }));
  const result = sensorTraceAnomaly(documents(rows), CYCLE);
  assert.equal(result.series[0].arrival.lateSamples, 1);
  assert.ok(entry(result, 'LATE_SAMPLES'));
  assert.equal(result.prefixMonotonic, false);
  assert.match(result.prefixMonotonicReason, /cycle/);
});

test('good sensors beside each other stay quiet, whatever their noise and their minute', () => {
  for (const sd of [0.12, 0.3, 0.5]) for (const from of [0, 1, 5]) for (let seed = 1; seed <= 6; seed++) {
    // At a noise of 0.5 degrees one of 4,000 good pairs still raises an alert.
    const e = noise(seed * 37 + from, sd);
    const result = sensorTraceAnomaly(documents(series(1, () => 4 + e()), series(2, () => 4.2 + e(), { from })), CROSS);
    assert.equal(entry(result, 'SINGLE_DEVICE_DRIFT'), undefined, `noise ${sd}, ${from} minutes later, seed ${seed}`);
    assert.equal(result.crossSensorAudit.corroboratedExcursionCount, 0);
  }
  // A door opens between two readings: both show it, one of them later.
  const e = noise(4), warm = t => (t >= 152 && t < 218 ? 4.2 : 0);
  for (const from of [0, 1, 5, 9]) {
    const { crossSensorAudit } = sensorTraceAnomaly(documents(series(1, i => 4 + e() + warm(i * 10)), series(2, i => 4 + e() + warm(from + i * 10), { from })), CROSS);
    assert.equal(crossSensorAudit.groups[0].pairs[0].status, 'corroborated_excursion');
    assert.deepEqual(crossSensorAudit.groups[0].deviceDiagnostics.map(d => d.isolatedDrift), [false, false]);
  }
});

test('loggers that were started some minutes apart agree about every defrost', () => {
  const e = noise(1, 0.2), loggers = Array.from({ length: 10 }, (_, k) => ({ type: 'Temperature', component: null, uom: 'CEL', deviceID: 'logger' + k, points: [] }));
  for (let i = 0; i < 1000; i++) loggers.forEach(({ points }, k) => points.push({ t: i * 10 + k, value: 4 + e() + (i % 12 >= 9 ? 2.3 : 0) }));
  const { counts } = crossSensorCoherenceAudit(loggers).groups[0];
  assert.equal(counts.single_device_drift, 0);
  assert.equal(counts.corroborated_excursion, 45);
});

test('a logger that measures less often may miss a door that was open for a short time', () => {
  let seenByOne = 0;
  for (const [open, dt] of [[8, 10], [8, 30], [20, 30], [20, 60], [40, 60]]) for (let seed = 1; seed <= 8; seed++) {
    const e = noise(seed * 41 + dt), warm = t => ((t + seed * 23) % 180 < open ? 3 : 0), from = 1 + seed % 9;
    const result = sensorTraceAnomaly(documents(series(1, i => 4 + e() + warm(i * 10), { n: 144 }), series(2, i => 4 + e() + warm(from + i * dt), { n: 1430 / dt | 0, from, dt })), CROSS);
    assert.equal(entry(result, 'SINGLE_DEVICE_DRIFT'), undefined, `open for ${open} minutes, one reading in ${dt}, seed ${seed}`);
    seenByOne += entry(result, 'APART_BETWEEN_READINGS')?.examples[0].readings ?? 0;
  }
  assert.ok(seenByOne > 100, 'that only one of the two saw some of these doors is said');
  // What lasts longer than the pause is still a difference, whichever of the two shows it.
  const e = noise(2), high = t => (t >= 300 && t < 420 ? 4.2 : 0);
  for (const [a, b] of [[high, () => 0], [() => 0, high]]) {
    const result = sensorTraceAnomaly(documents(series(1, i => 4 + e() + a(i * 10), { n: 72 }), series(2, i => 4 + e() + b(5 + i * 60), { n: 12, from: 5, dt: 60 })), CROSS);
    assert.ok(Math.abs(entry(result, 'SINGLE_DEVICE_DRIFT').examples[0].difference) > 3);
  }
});

test('loggers that show whole or half degrees agree, and an offset between them is told', () => {
  const shown = (id, value, step, n = 1000) => ({ type: 'Temperature', component: null, uom: 'CEL', deviceID: id, points: Array.from({ length: n }, (_, i) => ({ t: i * 10, value: Math.round(value(i) / step) * step })) });
  for (const [step, sd] of [[1, 0.25], [1, 0.4], [0.5, 0.25]]) for (let seed = 1; seed <= 5; seed++) {
    const e = noise(seed * 53, sd), pair = other => crossSensorCoherenceAudit([shown('a', () => 4 + e(), step), shown('b', i => 4 + e() + other(i), step)]).singleDeviceDriftCount;
    assert.equal(pair(() => 0), 0, `steps of ${step}, noise ${sd}, seed ${seed}`);
    assert.equal(pair(() => 2), 1);
    assert.equal(pair(at(500, 7)), 1);
  }
});

test('an offset, a slow drift and an excursion of one device are told with their size', () => {
  const e = noise(6);
  for (const [other, least] of [[() => 1.8, 1.5], [i => 3 * i / 35, 2.3], [at(12, 5), 3.8]]) {
    const result = sensorTraceAnomaly(documents(series(1, i => 4 + e() + other(i)), series(2, () => 4 + e())), CROSS), alert = entry(result, 'SINGLE_DEVICE_DRIFT');
    assert.equal(result.reviewRequired, true);
    assert.deepEqual(alert.examples[0].devices, [device(1), device(2)]);
    assert.ok(alert.examples[0].difference >= least, String(alert.examples[0].difference));
    assert.equal(alert.examples[0].driftThreshold, 1.5);
    // Of two devices nobody can tell which one is right.
    assert.deepEqual(result.crossSensorAudit.groups[0].deviceDiagnostics.map(d => d.isolatedDrift), [null, null]);
  }
  const three = sensorTraceAnomaly(documents(series(1, () => 4 + e()), series(2, i => 4 + e() + 3 * i / 35), series(3, () => 4 + e())), CROSS).crossSensorAudit;
  assert.deepEqual(three.groups[0].deviceDiagnostics.map(d => d.isolatedDrift), [false, true, false]);
  assert.equal(three.singleDeviceDriftCount, 2);
});

test('devices are compared only with the same goods or at the same place', () => {
  const e = noise(7), warm = i => 4 + e() + at(15)(i);
  // Two shipments that got warm at the same time say nothing about each other.
  const apart = sensorTraceAnomaly(documents(series(1, warm, { more: { place: HERE } }), series(2, warm, { more: { epc: OTHER_PALLET, place: THERE } })), CROSS);
  assert.equal(apart.crossSensorAudit.corroboratedExcursionCount, 0);
  assert.equal(entry(apart, 'DEVICES_NOT_COMPARED').count, 2);
  const freezer = sensorTraceAnomaly(documents(series(1, () => 4 + e(), { more: { place: HERE } }), series(2, () => -20 + e(), { more: { epc: OTHER_PALLET, place: THERE } })), CROSS);
  assert.equal(entry(freezer, 'SINGLE_DEVICE_DRIFT'), undefined);
  assert.ok(reasons(freezer.alerts).includes('DEVICES_NOT_COMPARED'));
  const samePlace = sensorTraceAnomaly(documents(series(1, warm, { more: { place: HERE } }), series(2, warm, { more: { epc: OTHER_PALLET, place: HERE } })), CROSS);
  assert.equal(samePlace.crossSensorAudit.corroboratedExcursionCount, 1);
  // A lot may be in several places at once.
  const lot = 'https://id.gs1.org/01/09520123456795/10/L7', two = more => sensorTraceAnomaly(documents(series(1, () => 4 + e(), { more: { lot, ...more[0] } }), series(2, () => 4 + e(), { more: { lot, ...more[1] } })), CROSS);
  assert.ok(entry(two([{ place: HERE }, { place: THERE }]), 'DEVICES_NOT_COMPARED'));
  assert.equal(entry(two([{}, {}]), 'DEVICES_NOT_COMPARED'), undefined);
});

test('readings that a logger hands over on arrival were not taken there', () => {
  const e = noise(12), id = n => 'urn:uuid:5b0f7c1e-6a2d-4c39-9d10-' + String(n).padStart(12, '0'), warm = level => t => level + e() + (t >= 200 && t < 280 ? 4 : 0);
  const arrival = (n, value, goods) => ({ type: 'ObjectEvent', eventID: id(n), eventTime: iso(400), eventTimeZoneOffset: '+00:00', epcList: goods, action: 'OBSERVE', bizStep: 'receiving', readPoint: { id: HERE },
    sensorElementList: [{ sensorMetadata: { deviceID: device(n) }, sensorReport: Array.from({ length: 40 }, (_, i) => ({ type: 'Temperature', time: iso(i * 10 + n), value: Number(value(i * 10 + n).toFixed(2)), uom: 'CEL' })) }] });
  const run = (a, b, goodsA = [PALLET], goodsB = [OTHER_PALLET]) => sensorTraceAnomaly([{ ...documents()[0], epcisBody: { eventList: [arrival(1, a, goodsA), arrival(2, b, goodsB)] } }], CROSS);
  // Two trucks, one warehouse: neither a freezer beside a cooler nor two witnesses of one warm hour.
  for (const result of [run(warm(-20), warm(4)), run(warm(4), warm(4))]) {
    assert.equal(entry(result, 'SINGLE_DEVICE_DRIFT'), undefined);
    assert.equal(result.crossSensorAudit.corroboratedExcursionCount, 0);
    assert.equal(entry(result, 'DEVICES_NOT_COMPARED').count, 2);
  }
  // Two loggers on one pallet were together, and so are the two of a room that names no goods.
  assert.equal(run(warm(4), warm(4), [PALLET], [PALLET]).crossSensorAudit.corroboratedExcursionCount, 1);
  assert.equal(run(warm(4), warm(4), [], []).crossSensorAudit.corroboratedExcursionCount, 1);
});

test('what was compared only in part, or not at all, is told', () => {
  const e = noise(8), good = () => 4 + e();
  const little = sensorTraceAnomaly(documents(series(1, good), series(2, good, { from: 310 })), CROSS);
  assert.equal(little.alerts.find(x => x.reason === 'COMPARED_IN_PART').examples[0].compared, 5);
  // One device stays for days, another one passes by.
  const passing = sensorTraceAnomaly(documents(series(1, good, { n: 100 }), series(2, good, { n: 12, from: 200 })), CROSS);
  assert.equal(passing.notices.find(x => x.reason === 'COMPARED_IN_PART').examples[0].readings, 100);
  assert.equal(passing.reviewRequired, false);
  const pause = sensorTraceAnomaly(documents(series(1, good), series(2, good).filter((_, i) => i < 12 || i >= 22)), CROSS);
  assert.equal(pause.crossSensorAudit.groups[0].pairs[0].alignedPoints, 26, 'nothing is made up inside a pause');
  for (const lists of [[series(1, good)], [series(1, good), series(null, good)], [series(1, good), series(2, good, { from: 1000 })],
    [series(1, good), series(2, () => 39.2 + e(), { more: { uom: 'FAH' } })]]) {
    assert.ok(reasons(sensorTraceAnomaly(documents(...lists), CROSS).alerts).includes('DEVICES_NOT_COMPARED'));
  }
});

test('the drift threshold is about one unit', () => {
  const e = noise(9), pair = (a, b, more, options = {}) => sensorTraceAnomaly(documents(series(1, () => a + e(), { more }), series(2, () => b + e(), { more })), { ...CROSS, ...options });
  // Two degrees Fahrenheit are 1.1 degrees Celsius.
  assert.equal(pair(39.2, 41.2, { uom: 'FAH' }).reviewRequired, false);
  assert.ok(entry(pair(39.2, 42.4, { uom: 'FAH' }), 'SINGLE_DEVICE_DRIFT'));
  assert.equal(pair(39.2, 41.2, { uom: 'FAH' }).parameters.driftThreshold, 2.7, 'the parameters name the one that was used');
  assert.equal(pair(4, 4, {}).parameters.driftThreshold, 1.5);
  const humidity = { type: 'RelativeHumidity', uom: 'P1' }, open = pair(45, 48, humidity);
  assert.equal(open.parameters.driftThreshold, null);
  assert.deepEqual(reasons(open.alerts), ['DRIFT_THRESHOLD_NOT_STATED']);
  assert.equal(open.crossSensorAudit.groups[0].pairs[0].status, 'not_judged');
  assert.equal(pair(45, 48, humidity, { driftThreshold: 5 }).reviewRequired, false);
  assert.ok(entry(pair(45, 52, humidity, { driftThreshold: 5 }), 'SINGLE_DEVICE_DRIFT'));
});

test('many devices with many readings are compared within seconds', () => {
  const entries = Array.from({ length: 12 }, (_, d) => {
    const e = noise(d + 1, 0.2);
    return { type: 'Temperature', component: null, uom: 'CEL', deviceID: 'device' + String(d).padStart(2, '0'), points: Array.from({ length: 1000 }, (_, i) => ({ t: i * 10 + d, value: 4 + e() })) };
  });
  let started = Date.now();
  const audit = crossSensorCoherenceAudit(entries);
  assert.equal(audit.groups[0].pairs.length, 66);
  assert.equal(audit.singleDeviceDriftCount, 0);
  assert.ok(Date.now() - started < 5000);
  // Thousands of devices with a few readings each: a part is compared, and that is said.
  started = Date.now();
  const crowd = crossSensorCoherenceAudit(Array.from({ length: 2000 }, (_, d) => ({ type: 'Temperature', component: null, uom: 'CEL', deviceID: 'd' + d, points: Array.from({ length: 4 }, (_, i) => ({ t: i, value: 4 })) })));
  assert.equal(crowd.pairsNotCompared, true);
  assert.equal(crowd.groups[0].pairs.length + crowd.groups[0].omittedPairs, 20_000);
  assert.ok(Date.now() - started < 5000);
  // More pairs than are listed: those with a device that drifts come first.
  const one = Array.from({ length: 50 }, (_, d) => ({ type: 'Temperature', component: null, uom: 'CEL', deviceID: 'd' + String(d).padStart(2, '0'), points: Array.from({ length: 6 }, (_, i) => ({ t: i, value: d === 49 ? 9 : 4 })) }));
  const { groups: [{ pairs, omittedPairs, counts }] } = crossSensorCoherenceAudit(one);
  assert.deepEqual([pairs.length, omittedPairs, counts.single_device_drift], [1000, 225, 49]);
  assert.deepEqual([pairs.slice(0, 49).every(x => x.status === 'single_device_drift'), new Set(pairs.map(x => x.deviceA + x.deviceB)).size], [true, 1000]);
  // A series without a device is compared with nothing.
  assert.equal(crossSensorCoherenceAudit([one[0], { ...one[49], deviceID: null }]).multiDeviceGroups, 0);
});

test('pdrs-linear tells a pause among few samples', () => {
  const docs = documents(series(1, () => 4, { n: 5 }).map((row, i) => ({ ...row, t: i * 10 + (i >= 3 ? 600 : 0) })));
  for (const options of [PDRS, { ...PDRS, limits: { max: 8 } }]) {
    const result = sensorTraceAnomaly(docs, options);
    assert.deepEqual(result.anomalies.map(a => a.reason), ['TIME_GAP']);
    assert.equal(result.reviewRequired, true);
    assert.equal(result.series[0].scored, false);
  }
  assert.equal(pdrsLinearDetect([0, 1, 2, 90].map(t => ({ t, value: 4 }))).timeGaps.length, 1);
});

test('pdrs-linear says what it cannot see and refuses the options of others', () => {
  const e = noise(10), result = sensorTraceAnomaly(documents(series(1, i => 4 + e() + (i < 20 ? 5 : 0))), PDRS);
  // Most of it was warm, so the good rest stands out.
  assert.deepEqual(changes(result).map(a => a.direction), ['down']);
  assert.match(entry(result, 'COMPARED_WITH_ITSELF').detail, /half of the samples/);
  assert.equal(result.prefixMonotonic, false);
  assert.match(result.prefixMonotonicReason, /median of all its samples/);
  assert.equal(sensorTraceAnomaly(documents(series(1, () => 4, { n: 3 })), PDRS).prefixMonotonic, null);
  for (const options of [{ windowSize: 6 }, { step: 2 }, { k: 5 }, { distance: 'dtw' }, { normalize: 'none' }, { calibration: [[1, 2]] }, { scoreBands: { high: 3, medium: 1 } }, { target: 4 }, { scoreAxes: true }, { warmup: 8 }]) {
    assert.throws(() => sensorTraceAnomaly(documents(series(1, () => 4)), { ...PDRS, ...options }), { code: 'InvalidInput' }, Object.keys(options)[0]);
  }
});

test('limits that make no sense are refused by each function too', () => {
  const points = [0, 1, 2, 3].map(t => ({ t, value: 4 }));
  for (const options of [{ threshold: 0 }, { threshold: -1 }, { threshold: 'x' }, { scaleFloor: 0 }]) assert.throws(() => pdrsLinearDetect(points, options), { code: 'InvalidInput' }, JSON.stringify(options));
  for (const options of [{ fapThreshold: 0 }, { fapThreshold: 1 }, { harmonics: 4 }]) assert.throws(() => analyzePeriodicDefrost(points, options), { code: 'InvalidInput' }, JSON.stringify(options));
});

test('an excursion that lasts to the end of the record counts in the benchmark', () => {
  const labels = [0, 0, 0, 0, 0, 0, 1, 1, 1], good = labels.map(x => 0.1 + 9 * x), { vusRoc, vusPr } = computeVus(good, labels, 1);
  assert.ok(vusRoc > 0.9 && vusPr > 0.9, vusRoc + ' ' + vusPr);
  assert.ok(computeVus(good.map(x => 10 - x), labels, 1).vusRoc < 0.2);
});

test('a slow rise that no method finds does not pass without a word', () => {
  const e = noise(1, 0.1), docs = documents(series(1, i => 4 + e() + i * 16 / 35));
  for (const [options, reason] of [[{}, 'COMPARED_WITH_ITSELF'], [PDRS, 'COMPARED_WITH_ITSELF'], [FOCUS, 'BASELINE_FROM_FIRST_SAMPLES']]) {
    const result = sensorTraceAnomaly(docs, options);
    assert.equal(changes(result).length, 0);
    assert.match(entry(result, reason).detail, /slow/);
  }
  assert.equal(sensorTraceAnomaly(docs, { limits: { max: 8 } }).limitCheck.verdict, 'exceeded');
});

test('the command line passes the options on and keeps its exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-cycle-')), file = path.join(dir, 'defrost.json');
  try {
    const e = noise(5);
    fs.writeFileSync(file, JSON.stringify(documents(series(1, i => 4 + e() + defrost(i), { n: 72 }))[0]));
    const run = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), 'contracts', 'sensorTraceAnomaly', '--method', 'pdrs-linear', '--file', file,
      '--periodic-defrost', '--cross-sensor-drift', '--max', '6', '--uom', 'CEL'], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.status, 2, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.limitCheck.intervals, 6);
    assert.ok(reasons(result.notices).includes('PERIODIC_CYCLE_REMOVED'));
    assert.deepEqual(reasons(result.alerts), ['ANOMALIES_FOUND', 'DEVICES_NOT_COMPARED']);
    assert.match(run.stderr, /DEVICES_NOT_COMPARED/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
