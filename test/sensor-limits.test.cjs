'use strict';

// With stated limits "within" and exit code 0 let goods through. Every row has
// its other side: what stops them, and the complete record that must stay quiet.
// The forms of an alarm and an error are those of CBV 2.0 section 7.7 and of
// the example SensorDataExample9 of the standard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { focusOnlineDetect } = require('../kits/full/epcis/sensor-focus.cjs');

const start = Date.UTC(2026, 11, 1), iso = minutes => new Date(start + minutes * 60000).toISOString();
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const document = (lists, times = lists.map((_, i) => i * 10)) => ({
  '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', { ext: 'https://example.com/v#' }],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList: lists.map((sensorReport, i) => ({
    type: 'ObjectEvent', eventID: id(i + 1), eventTime: iso(times[i]), eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
    epcList: ['https://id.gs1.org/00/095212345678901235'],
    sensorElementList: [{ sensorMetadata: { time: iso(times[i]), deviceID: 'https://id.gs1.org/8004/9521234SENSOR01' }, sensorReport }],
  })) } });
const T = { type: 'Temperature' }, temp = (value, more) => ({ ...T, value, uom: 'CEL', ...more });
const good = i => 4 + (i % 3) / 10;
const LIMITS = { limits: { min: 2, max: 8 } }, FOCUS = { method: 'focus-online' };
// Eight events with one reading each. change(i) gives other reports instead.
const eight = (change = () => null) => document(Array.from({ length: 8 }, (_, i) => change(i) || [temp(good(i))]));
const instead = (...reports) => eight(i => i === 4 && reports), beside = (...reports) => eight(i => i === 4 && [temp(4), ...reports]);
const told = list => list.map(x => x.reason + ' ' + x.count).sort();
const run = (doc, options = LIMITS) => sensorTraceAnomaly([doc], options);
const verdict = r => [r.limitCheck.verdict, r.limitCheck.readings, r.limitCheck.notCompared];
const pauses = r => r.anomalies.filter(a => a.reason === 'TIME_GAP').map(a => [a.interval.start, a.interval.end]);

test('within means that every report of the measurement was compared', () => {
  const plain = run(eight());
  assert.deepEqual([verdict(plain), plain.alerts, plain.notices, plain.reviewRequired], [['within', 8, 0], [], [], false]);
  for (const report of [{ stringValue: '12.5' }, { booleanValue: true }, { booleanValue: false }, { hexBinaryValue: 'f0f0' },
    { uriValue: 'https://example.com/r' }, { rawData: 'https://example.com/raw/1' }]) {
    const r = run(instead({ ...T, ...report }));
    assert.deepEqual([verdict(r), told(r.alerts), r.notices], [['incomplete', 7, 1], ['NOT_COMPARED 1'], []], JSON.stringify(report));
    assert.deepEqual(r.alerts[0].examples, [{ eventID: id(5), type: 'Temperature', why: 'no number' }]);
    // Without limits there is no verdict that could be wrong.
    const free = run(instead({ ...T, ...report }), {});
    assert.deepEqual([free.limitCheck, free.alerts, told(free.notices)], [undefined, [], ['COMPARED_WITH_ITSELF 1', 'NOT_A_NUMBER 1']]);
  }
  // Outside is outside, whatever else could not be compared.
  assert.deepEqual(verdict(run(eight(i => (i === 2 ? [temp(12)] : i > 4 && [{ ...T, stringValue: 'x' }])))), ['exceeded', 5, 3]);
  // Nothing to compare at all. The count is exact, five examples are enough.
  const none = run(eight(() => [{ ...T, stringValue: 'x' }]));
  assert.deepEqual([verdict(none), none.alerts.find(x => x.reason === 'NOT_COMPARED').examples.length], [['not-checked', 0, 8], 5]);
  // A door contact is no temperature.
  const door = run(beside({ type: 'ext:Door', stringValue: 'closed' }));
  assert.deepEqual([verdict(door), door.alerts, told(door.notices)], [['within', 8, 0], [], ['NOT_A_NUMBER 1', 'OWN_SENSOR_TERM 1']]);
  // A value in another unit is a temperature that nobody compared.
  const unit = run(instead(temp(39, { uom: 'FAH' })), { ...LIMITS, uom: 'CEL' });
  assert.deepEqual([verdict(unit), unit.alerts.find(x => x.reason === 'NOT_COMPARED').examples[0].why], [['incomplete', 7, 1], 'in the unit FAH']);
  assert.deepEqual(run(instead({ ...T, value: 4 }), { ...LIMITS, uom: 'CEL' }).alerts.find(x => x.reason === 'NOT_COMPARED').examples[0].why, 'without a unit');
});

test('an alarm or an error of the sensor itself is said, and no verdict covers it', () => {
  for (const [term, reason] of [['ALARM_CONDITION', 'SENSOR_REPORTED_ALARM'], ['ERROR_CONDITION', 'SENSOR_REPORTED_ERROR']]) {
    for (const exception of ['', 'gs1:', 'https://gs1.org/voc/', 'https://www.gs1.org/voc/', 'https://ref.gs1.org/voc/'].map(p => p + term)) {
      for (const more of [{}, { booleanValue: true }, { uriValue: 'https://example.com/ErrorCode-A827' }]) {
        const r = run(beside({ ...T, exception, ...more }));
        assert.deepEqual([verdict(r), told(r.alerts)], [['incomplete', 8, 1], ['NOT_COMPARED 1', reason + ' 1']], exception);
        assert.deepEqual(told(run(beside({ ...T, exception, ...more }), {}).alerts), [reason + ' 1']);
      }
      // "No alarm" is a complete report, alone and on a value.
      for (const quiet of [beside({ ...T, exception, booleanValue: false }), instead(temp(4, { exception, booleanValue: false }))]) {
        const r = run(quiet);
        assert.deepEqual([verdict(r), r.alerts], [['within', 8, 0], []], exception);
        assert.deepEqual(run(quiet, {}).alerts, []);
      }
    }
  }
  // Example 9 of the standard: an error of one measurement, an alarm of another.
  const nine = run(document([[{ ...T, exception: 'ERROR_CONDITION', uriValue: 'https://example.com/ErrorCode-A827' },
    { type: 'AbsoluteHumidity', exception: 'ALARM_CONDITION', booleanValue: true }]]));
  assert.deepEqual([verdict(nine), nine.reviewRequired], [['not-checked', 0, 2], true]);
  // A term of the sender may be an alarm too.
  const own = run(instead(temp(4, { exception: 'ext:LOW_BATTERY' })));
  assert.deepEqual([verdict(own), told(own.alerts), own.alerts[0].examples], [['incomplete', 8, 0], ['SENSOR_REPORTED_OTHER 1'],
    [{ eventID: id(5), type: 'Temperature', exception: 'ext:LOW_BATTERY' }]]);
});

test('a value with an alarm counts, a value that the sensor calls an error does not', () => {
  const inside = run(instead(temp(4, { exception: 'ALARM_CONDITION' }))), outside = run(instead(temp(12, { exception: 'ALARM_CONDITION' })));
  assert.deepEqual([verdict(inside), told(inside.alerts), inside.series[0].points.length], [['incomplete', 8, 0], ['SENSOR_REPORTED_ALARM 1'], 8]);
  assert.deepEqual(verdict(outside), ['exceeded', 8, 0]);
  const failed = instead(temp(85, { minValue: 1, maxValue: 90, exception: 'ERROR_CONDITION' })), r = run(failed);
  assert.deepEqual([verdict(r), told(r.alerts), r.anomalies, r.notices], [['incomplete', 7, 1], ['NOT_COMPARED 1', 'SENSOR_REPORTED_ERROR 1'], [], []]);
  assert.equal(r.alerts.find(x => x.reason === 'NOT_COMPARED').examples[0].why, 'marked as an error by the sensor');
  const free = run(failed, {});
  assert.deepEqual([free.series[0].points.length, told(free.alerts), told(free.notices)], [7, ['SENSOR_REPORTED_ERROR 1'], ['COMPARED_WITH_ITSELF 1']]);

  // The same for the run that sets the normal level.
  const reference = change => document(Array.from({ length: 14 }, (_, i) => [temp(...change(i) || [good(i)])]));
  const judged = change => run(document(Array.from({ length: 12 }, (_, i) => [temp(good(i))])), { ...FOCUS, baselineFrom: [reference(change)] });
  const clean = judged(() => null), one = judged(i => i === 3 && [85, { exception: 'ERROR_CONDITION' }]), four = judged(i => i < 4 && [85, { exception: 'ERROR_CONDITION' }]);
  assert.deepEqual([clean.alerts, clean.parameters.baselineFrom], [[], { 'Temperature CEL': 14 }]);
  assert.deepEqual([told(one.alerts), one.parameters.baselineFrom], [['REFERENCE_SENSOR_ALARM 1'], { 'Temperature CEL': 13 }]);
  assert.deepEqual(one.alerts[0].examples, [{ reported: 'SENSOR_REPORTED_ERROR', eventIDs: [id(4)] }]);
  assert.deepEqual(told(four.alerts), ['REFERENCE_NOT_APPLIED 1', 'REFERENCE_SENSOR_ALARM 4']); // ten readings are too few
});

test('an alarm of another measurement counts unless the measurement is named', () => {
  const doc = beside({ type: 'AbsoluteHumidity', exception: 'ALARM_CONDITION', booleanValue: true });
  const named = run(doc, { ...LIMITS, measurement: 'Temperature' });
  assert.deepEqual([verdict(named), told(named.alerts), named.alerts[0].examples], [['within', 8, 0], ['SENSOR_REPORTED_ALARM 1'], [{ eventID: id(5), type: 'AbsoluteHumidity' }]]);
  assert.equal(run(doc).limitCheck.verdict, 'incomplete');
  // The temperature failed all the way, only the humidity has numbers. Limits
  // that name neither would else say that all is well.
  assert.equal(run(eight(() => [{ ...T, exception: 'ERROR_CONDITION' }, { type: 'RelativeHumidity', value: 5, uom: 'P1' }])).limitCheck.verdict, 'incomplete');
});

test('every number of a summary is compared', () => {
  const summary = (more, options) => { const r = run(instead({ ...T, uom: 'CEL', ...more }), options); return [r.limitCheck.verdict, r.notices.some(x => x.reason === 'EXTREMES_NOT_STATED')]; };
  // EPCIS 2.0.1 section 7.3.7.1.2: percRank percent of the readings lie at or below percValue.
  assert.deepEqual(summary({ percRank: 95, percValue: 12 }), ['exceeded', false]);
  assert.deepEqual(summary({ percRank: 5, percValue: 1 }), ['exceeded', false]);
  assert.deepEqual(summary({ value: 4, percRank: 95, percValue: 12 }), ['exceeded', false]);
  assert.deepEqual(summary({ value: 4, meanValue: 12 }), ['exceeded', false]);
  // Inside, but the hottest reading behind it is not stated.
  assert.deepEqual(summary({ percRank: 95, percValue: 5 }), ['within', true]);
  assert.deepEqual(summary({ meanValue: 5 }), ['within', true]);
  assert.deepEqual(summary({ meanValue: 5, minValue: 3 }), ['within', true]);
  assert.deepEqual(summary({ meanValue: 5, minValue: 3, maxValue: 7 }), ['within', false]);
  assert.deepEqual(summary({ meanValue: 5, maxValue: 7 }, { limits: { max: 8 } }), ['within', false]);
  // A minimum alone says nothing about an upper limit, unless it lies above it.
  const low = value => verdict(run(instead({ ...T, minValue: value, uom: 'CEL' }), { limits: { max: 8 } }));
  assert.deepEqual([low(3), low(9)], [['incomplete', 7, 1], ['exceeded', 8, 0]]);
  // The same with both limits. Two reports may share the minimum and the maximum.
  const least = { ...T, minValue: 3, uom: 'CEL' }, most = { ...T, maxValue: 6, uom: 'CEL' };
  const parts = (...reports) => { const r = run(instead(...reports)); return [...verdict(r), r.alerts.find(x => x.reason === 'NOT_COMPARED')?.examples[0].why]; };
  assert.deepEqual([parts(least), parts(most)], [['incomplete', 7, 1, 'without a maximum'], ['incomplete', 7, 1, 'without a minimum']]);
  const whole = run(instead(least, most, { ...T, meanValue: 5, uom: 'CEL' }));
  assert.deepEqual([verdict(whole), whole.alerts, told(whole.notices)], [['within', 10, 0], [], ['SENSOR_AGGREGATE_NOT_POINT 3']]);
  assert.deepEqual(parts(least, { ...most, component: 'x' }), ['incomplete', 7, 2, 'without a maximum']);
  assert.deepEqual(parts(least, { ...most, exception: 'ERROR_CONDITION' }), ['incomplete', 7, 2, 'without a maximum']);
  assert.deepEqual(parts(least, most, { ...T, uom: 'CEL', exception: 'ERROR_CONDITION' }), ['incomplete', 9, 1, 'no number']);
});

test('limits hold for every component of a vector, a target for one', () => {
  const shock = (y, uom = 'MSK') => eight(() => [['x', 1, 'MSK'], ['y', y, uom], ['z', 1, 'MSK']].map(([component, value, unit]) => ({ type: 'Acceleration', component, value, uom: unit })));
  const max = { limits: { max: 2 } }, others = r => r.notices.filter(x => x.reason === 'OTHER_MEASUREMENT').flatMap(x => x.examples);
  for (const options of [max, { ...max, measurement: 'Acceleration', uom: 'MSK' }]) {
    assert.deepEqual([verdict(run(shock(1), options)), run(shock(1), options).alerts], [['within', 24, 0], []]);
    assert.deepEqual(verdict(run(shock(5), options)), ['exceeded', 24, 0]);
  }
  for (const component of ['x', 'https://ref.gs1.org/cbv/Comp-x']) {
    const x = run(shock(5), { ...max, component });
    assert.deepEqual([verdict(x), x.alerts, others(x)], [['within', 8, 0], [], ['Acceleration y MSK', 'Acceleration z MSK']]);
  }
  assert.deepEqual(verdict(run(shock(5), { ...max, component: 'y' })), ['exceeded', 8, 0]);
  assert.deepEqual(verdict(run(shock(1), { ...max, component: 'azimuth' })), ['not-checked', 0, 0]);
  // An alarm often names no component. It may be about this one.
  const alarm = more => run(eight(i => [{ type: 'Acceleration', component: 'x', value: 1, uom: 'MSK' }, ...(i === 4 ? [{ type: 'Acceleration', exception: 'ALARM_CONDITION', ...more }] : [])]), { ...max, component: 'x' });
  assert.deepEqual([verdict(alarm()), verdict(alarm({ component: 'y', value: 1, uom: 'MSK' }))], [['incomplete', 8, 1], ['within', 8, 0]]);
  // A magnitude without a component is a series of its own.
  assert.deepEqual([verdict(alarm({ component: 'y' })), verdict(alarm({ value: 1, uom: 'MSK' }))], [['within', 8, 0], ['within', 8, 0]]);
  assert.deepEqual(verdict(alarm({ type: 'AbsoluteHumidity' })), ['incomplete', 8, 0]); // no measurement was named
  // The message names the options that lead on, and no other.
  const refused = (doc, options, names) => assert.throws(() => run(doc, options), e => e.code === 'InvalidInput' && e.message.endsWith(' are for with ' + names), names);
  refused(shock(1), { ...FOCUS, target: 1 }, '--component');
  refused(shock(1, 'KMQ'), max, '--component');
  refused(beside({ type: 'RelativeHumidity', value: 80, uom: 'P1' }), LIMITS, '--measurement');
  refused(beside(temp(39, { uom: 'FAH' })), LIMITS, '--uom');
  refused(beside(temp(39, { uom: 'FAH' }), { type: 'RelativeHumidity', value: 80, uom: 'P1' }), LIMITS, '--uom');
  refused(beside(temp(39, { uom: 'FAH' }), temp(3, { type: 'ext:DewPoint' })), LIMITS, '--measurement and --uom');
  // The unit alone may name the measurement. The humidity beside it is then no temperature in a wrong unit.
  const wet = run(eight(i => [temp(good(i)), { type: 'RelativeHumidity', value: 80, uom: 'P1' }]), { ...LIMITS, uom: 'CEL' });
  assert.deepEqual([verdict(wet), wet.alerts, others(wet)], [['within', 8, 0], [], ['RelativeHumidity P1']]);
  assert.equal(run(shock(1), { ...FOCUS, target: 1, component: 'x' }).series.filter(s => s.baseline.source === 'target').length, 1);
  assert.equal(run(shock(1, 'KMQ'), { ...max, component: 'y' }).limitCheck.verdict, 'within');
  assert.throws(() => run(shock(1), { component: 'x' }), /limits or a target/);
});

test('limits without a unit are told apart from temperatures that are not in Celsius', () => {
  const other = (uom, more) => document(Array.from({ length: 8 }, (_, i) => [temp(good(i), { uom, ...more })]));
  const FAHRENHEIT = 'LIMIT_UNIT_NOT_STATED 8';
  for (const uom of ['FAH', 'KEL']) {
    const r = run(other(uom));
    assert.deepEqual([verdict(r), told(r.alerts), r.reviewRequired], [['within', 8, 0], [FAHRENHEIT], true], uom);
    assert.match(r.alerts[0].detail, new RegExp('temperatures in ' + uom + '.*--uom'));
    assert.deepEqual([r.alerts[0].examples, r.limitCheck.appliedTo], [['Temperature ' + uom], ['Temperature ' + uom]]);
    // Whoever names the unit knows it. Another unit is still not compared.
    const same = run(other(uom), { ...LIMITS, uom });
    assert.deepEqual([verdict(same), same.alerts, same.reviewRequired], [['within', 8, 0], [], false], uom);
    const wrong = run(other(uom), { ...LIMITS, uom: 'CEL' });
    assert.deepEqual([verdict(wrong), told(wrong.alerts)], [['not-checked', 0, 8], ['NOT_COMPARED 8', 'REFERENCE_NOT_APPLIED 2']], uom);
  }
  assert.deepEqual(told(run(other('FAH', { type: 'https://ref.gs1.org/voc/Temperature' })).alerts), [FAHRENHEIT]);
  // A summary is compared like a reading, and only what was compared is counted.
  const summary = eight(i => [i === 4 ? { ...T, uom: 'FAH', stringValue: 'x' } : { ...T, uom: 'FAH', minValue: 3, maxValue: 5 }]);
  assert.deepEqual(told(run(summary).alerts), ['LIMIT_UNIT_NOT_STATED 7', 'NOT_COMPARED 1']);
  // The answer stays what it is: beyond the number is beyond it in any unit.
  const beyond = run(document([[temp(41, { uom: 'FAH' })], [temp(5, { uom: 'FAH' })]]));
  assert.deepEqual([verdict(beyond), told(beyond.alerts)], [['exceeded', 2, 0], ['ANOMALIES_FOUND 1', 'LIMIT_UNIT_NOT_STATED 2']]);
  // A temperature under a type of the sender is one too.
  for (const uom of ['FAH', 'KEL']) assert.deepEqual(told(run(other(uom, { type: 'ext:CoreTemperature' })).alerts), [FAHRENHEIT], uom);
  // Silent: Celsius, no unit at all, and another measurement.
  const quiet = [eight(), other('CEL'), JSON.parse(JSON.stringify(other(undefined))), other('P1', { type: 'RelativeHumidity' }), other('BAR', { type: 'Pressure' }),
    other('CEL', { type: 'ext:CoreTemperature' }), other('MTR', { type: 'ext:Depth' })];
  for (const doc of quiet) assert.deepEqual([verdict(run(doc)), run(doc).alerts], [['within', 8, 0], []]);
  // A target of 4 is a number in some unit as well.
  const target = { ...FOCUS, target: 4 };
  for (const more of [{}, { type: 'ext:CoreTemperature' }]) {
    const r = run(other('FAH', more), target);
    assert.deepEqual([told(r.alerts), r.reviewRequired], [[FAHRENHEIT], true]);
    assert.deepEqual([run(other('FAH', more), { ...target, uom: 'FAH' }).alerts, told(run(other('FAH', more), { ...target, ...LIMITS }).alerts)], [[], [FAHRENHEIT]]);
  }
  for (const doc of quiet) assert.deepEqual(run(doc, target).alerts, []);
  // The temperature beside the measurement that the target is for was not compared.
  const beside = eight(i => [{ type: 'RelativeHumidity', value: good(i), uom: 'P1' }, temp(39, { uom: 'FAH' })]);
  for (const options of [target, LIMITS]) assert.deepEqual(run(beside, { ...options, measurement: 'RelativeHumidity' }).alerts, []);
  // A reference run brings its unit along, and without a reference there is nothing to state.
  for (const options of [{}, FOCUS, { ...FOCUS, baselineFrom: [document(Array.from({ length: 14 }, (_, i) => [temp(good(i), { uom: 'FAH' })]))] }]) {
    assert.deepEqual(run(other('FAH'), options).alerts, []);
  }
});

test('a pause among the first samples is reported', () => {
  const series = (n, after, pause = 610) => { let t = 0; return document(Array.from({ length: n }, (_, i) => [temp(good(i))]), Array.from({ length: n }, (_, i) => (i ? t += i === after ? pause : 10 : t))); };
  const reference = series(14), modes = [FOCUS, { ...FOCUS, ...LIMITS }, { ...FOCUS, target: 4.1 }, { ...FOCUS, baselineFrom: [reference] }, { ...FOCUS, warmup: 3 }, { ...FOCUS, warmup: 9 }, LIMITS];
  for (const options of modes) {
    const name = JSON.stringify({ ...options, baselineFrom: undefined });
    assert.deepEqual([run(series(16), options).anomalies, run(series(16), options).alerts], [[], []], name);
    for (const after of [1, 2, 3, 5, 6, 8, 9, 15]) {
      const r = run(series(16, after), options);
      assert.deepEqual([pauses(r), r.reviewRequired], [[[iso(after * 10 - 10), iso(after * 10 + 600)]], true], name + after);
    }
    // Three times the usual pause is allowed, more is not. A short series is judged too.
    assert.deepEqual([30, 31].map(pause => pauses(run(series(16, 3, pause), options)).length), [0, 1], name);
    assert.deepEqual([undefined, 1, 2, 3].map(after => pauses(run(series(4, after), options)).length), [0, 1, 1, 1], name);
    // Of two pauses nobody can tell which one is unusual, and the answer says so.
    for (const n of [1, 2, 3, 4]) assert.equal(run(series(n), options).notices.some(x => x.reason === 'TIME_GAPS_NOT_JUDGED'), n === 2 || n === 3, name + n);
  }
  // Samples that come later neither add nor remove one, and the scores stay as they were.
  const points = [0, 10, 610, 620, 630, 640, 650, 660, 1260, 1270].map((t, i) => ({ t, value: good(i) }));
  assert.deepEqual([6, 7, 8, 9, 10].map(n => focusOnlineDetect(points.slice(0, n)).causalTimeGaps.map(x => [x.index, x.ratio])),
    [[[2, 60]], [[2, 60]], [[2, 60]], [[2, 60], [8, 60]], [[2, 60], [8, 60]]]);
  // Samples of one moment say nothing about the usual pause.
  assert.deepEqual(focusOnlineDetect([0, 0, 0, 0, 10, 20].map((t, i) => ({ t, value: good(i) }))).causalTimeGaps, []);
  // Found before the first block was complete, a pause may turn out to be usual. No promise then that it stays.
  const promise = (n, after, warmup) => run(series(n, after), { ...FOCUS, warmup, baselineFrom: [reference] }).prefixMonotonic;
  assert.deepEqual([promise(5, 2, 6), promise(5, undefined, 6), promise(6, 2, 6), promise(4, 2, 3)], [false, true, true, true]);
  assert.match(run(series(5, 2), { ...FOCUS, baselineFrom: [reference] }).prefixMonotonicReason, /fewer samples than the warm-up/);
  // Hourly in the store and every ten minutes on the way is a change of rhythm, no pause.
  assert.deepEqual(pauses(run(document(Array.from({ length: 20 }, (_, i) => [temp(good(i))]), Array.from({ length: 20 }, (_, i) => (i < 7 ? i * 60 : 360 + (i - 6) * 10))), FOCUS)), []);
});

test('the exit code follows the verdict', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-limits-'));
  try {
    const cli = (doc, ...more) => {
      const file = path.join(dir, 'sensor.json');
      fs.writeFileSync(file, JSON.stringify(doc));
      const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), 'contracts', 'sensorTraceAnomaly', '--file', file, '--min', '2', '--max', '8', ...more], { encoding: 'utf8', windowsHide: true });
      return [r.status, r.stderr.trim()];
    };
    assert.deepEqual(cli(eight()), [0, '']);
    // Most of the trip was not recorded.
    assert.deepEqual(cli(eight(i => i > 1 && [{ ...T, exception: 'ERROR_CONDITION', uriValue: 'https://example.com/ErrorCode-A827' }])),
      [3, 'epcis: review required — 2 reason(s): SENSOR_REPORTED_ERROR, NOT_COMPARED']);
    assert.equal(cli(instead({ ...T, percRank: 95, percValue: 12, uom: 'CEL' }))[0], 2);
    assert.equal(cli(eight(() => [{ type: 'Acceleration', component: 'x', value: 4, uom: 'MSK' }, { type: 'Acceleration', component: 'y', value: 9, uom: 'MSK' }]), '--component', 'x')[0], 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
