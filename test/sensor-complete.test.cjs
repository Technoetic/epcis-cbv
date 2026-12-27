'use strict';

// Exit code 0 with stated limits promises that everything was compared. These
// are the places where a reading, its spelling, its replacement or its unit
// could get lost without a word, each with the complete record beside it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');

const start = Date.UTC(2026, 11, 1), iso = minutes => new Date(start + minutes * 60000).toISOString();
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (minutes, sensorReport, n, meta = { time: iso(minutes) }) => ({ type: 'ObjectEvent', eventID: id(n + 1), eventTime: iso(minutes), eventTimeZoneOffset: '+00:00',
  action: 'OBSERVE', epcList: ['https://id.gs1.org/00/095212345678901235'],
  ...(sensorReport ? { sensorElementList: [{ sensorMetadata: { deviceID: 'https://id.gs1.org/8004/9521234SENSOR01', ...meta }, sensorReport }] } : {}) });
const document = (eventList, prefixes = { ext: 'https://example.com/v#' }) => ({
  '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', prefixes],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList } });
const T = { type: 'Temperature' }, temp = (value, more) => ({ ...T, value, uom: 'CEL', ...more }), wet = (value, more) => ({ type: 'RelativeHumidity', value, uom: 'P1', ...more });
const good = [4, 4.1, 5, 4, 4.2, 4, 4.1, 5];
// Eight events with one reading each. change(i, value) gives other reports instead.
const eight = (change = () => null, prefixes) => document(good.map((v, i) => event(i * 10, change(i, v) || [temp(v)], i)), prefixes);
const each = reports => eight((i, v) => reports(v)), one = (...reports) => eight(i => i === 4 && reports);
const LIMITS = { limits: { min: 2, max: 8 } }, NAMED = { ...LIMITS, measurement: 'Temperature' }, FOCUS = { method: 'focus-online' };
const FIRST = 'BASELINE_FROM_FIRST_SAMPLES 1';

const told = list => list.map(x => x.reason + ' ' + x.count).sort().join(', ');
// verdict readings notCompared | alerts | notices, * for any
function answer(name, documents, options, expected) {
  const r = sensorTraceAnomaly([].concat(documents), options), l = r.limitCheck;
  const got = [l ? [l.verdict, l.readings, l.notCompared].join(' ') : 'no verdict', told(r.alerts), told(r.notices)], want = expected.split('|').map(x => x.trim());
  assert.deepEqual(got, got.map((x, i) => (want[i] === '*' ? x : want[i])), name);
  return r;
}

test('a minimum and a maximum belong together for one moment and one substance', () => {
  const low = more => ({ ...T, minValue: 3, uom: 'CEL', ...more }), high = more => ({ ...T, maxValue: 6, uom: 'CEL', ...more });
  const single = (...reports) => document([event(120, reports, 0, {})]), at = m => ({ time: iso(m) });
  // Two hours in one element. Nobody knows how warm the second one was.
  answer('no maximum for the second hour', single({ ...low(at(60)), maxValue: 6 }, low(at(120))), LIMITS, 'incomplete 1 1 | NOT_COMPARED 1, SENSOR_AGGREGATE_NOT_POINT 1 | SENSOR_AGGREGATE_NOT_POINT 1');
  answer('both hours', single({ ...low(at(60)), maxValue: 6 }, { ...low(at(120)), maxValue: 6 }), LIMITS, 'within 2 0 | | SENSOR_AGGREGATE_NOT_POINT 2');
  answer('both hours in four reports', single(low(at(60)), high(at(60)), low(at(120)), high(at(120))), LIMITS, 'within 4 0 | | SENSOR_AGGREGATE_NOT_POINT 4');
  answer('one moment in two spellings', single(low(at(60)), high({ time: '2026-12-01T10:00:00+09:00' })), LIMITS, 'within 2 0 | | SENSOR_AGGREGATE_NOT_POINT 2');
  answer('one moment, once in the metadata', document([event(60, [low(), high(at(60))], 0)]), LIMITS, 'within 2 0 | | SENSOR_AGGREGATE_NOT_POINT 2');
  const lead = { type: 'MassConcentration', uom: 'KMQ' }, a = 'https://example.com/a', b = 'https://example.com/b';
  for (const field of ['chemicalSubstance', 'microorganism']) {
    answer(field, single({ ...lead, [field]: a, minValue: 3 }, { ...lead, [field]: b, maxValue: 6 }), LIMITS, 'not-checked 0 2 | NOT_COMPARED 2, SENSOR_AGGREGATE_NOT_POINT 2 |');
    answer(field, single({ ...lead, [field]: a, minValue: 3 }, { ...lead, [field]: a, maxValue: 6 }), LIMITS, 'within 2 0 | | SENSOR_AGGREGATE_NOT_POINT 2');
  }
});

test('a term of the sender in two spellings is one measurement', () => {
  const full = 'https://example.com/v#DewPoint', dew = (value, other = full) => eight(i => [temp(i === 4 ? value : 4, { type: i === 4 ? other : 'ext:DewPoint' })]);
  for (const measurement of [undefined, 'ext:DewPoint', full]) {
    answer('outside', dew(12), { ...LIMITS, measurement }, 'exceeded 8 0 | ANOMALIES_FOUND 1 | OWN_SENSOR_TERM 8');
    const inside = answer('inside', dew(4), { ...LIMITS, measurement }, 'within 8 0 | | OWN_SENSOR_TERM 8');
    assert.deepEqual([inside.series.length, inside.limitCheck.appliedTo], [1, [(measurement || 'ext:DewPoint') + ' CEL']]);
  }
  // The same name at another address is another measurement.
  const other = 'https://example.org/w#DewPoint';
  assert.throws(() => sensorTraceAnomaly([dew(4, other)], LIMITS), e => e.code === 'InvalidInput' && e.message.endsWith('--measurement'));
  answer('another address', dew(12, other), { ...LIMITS, measurement: 'ext:DewPoint' }, 'within 7 0 | | INSUFFICIENT_SAMPLES 1, OTHER_MEASUREMENT 1, OWN_SENSOR_TERM 8');
  // Two partners, two prefixes, one address.
  const partner = value => document([event(80, [temp(value, { type: 'y:DewPoint' })], 20)], { y: 'https://example.com/v#' });
  answer('two documents, outside', [dew(4), partner(12)], { ...LIMITS, measurement: 'ext:DewPoint' }, 'exceeded 9 0 | * | OWN_SENSOR_TERM 9');
  answer('two documents, inside', [dew(4), partner(4)], LIMITS, 'within 9 0 | | OWN_SENSOR_TERM 9');
  const up = (value, component) => sensorTraceAnomaly([eight(i => [{ type: 'Acceleration', component: i === 4 ? 'https://example.com/v#up' : 'ext:up', value: i === 4 ? value : 4, uom: 'MSK' }])], { ...LIMITS, component }).limitCheck;
  assert.deepEqual([up(12, 'ext:up'), up(4, 'https://example.com/v#up')].map(x => [x.verdict, x.readings]), [['exceeded', 8], ['within', 8]]);
  // A term of the standard under a prefix that the sender chose for its address.
  const G = { g: 'https://gs1.org/voc/' }, own = (value, more) => eight(i => i === 4 && [temp(value, more)], G);
  answer('type', own(12, { type: 'g:Temperature' }), NAMED, 'exceeded 8 0 | ANOMALIES_FOUND 1, UNKNOWN_SENSOR_TERM 1 |');
  answer('error', own(12, { exception: 'g:ERROR_CONDITION' }), LIMITS, 'incomplete 7 1 | NOT_COMPARED 1, SENSOR_REPORTED_ERROR 1, UNKNOWN_SENSOR_TERM 1 |');
  answer('alarm', own(4, { exception: 'g:ALARM_CONDITION' }), LIMITS, 'incomplete 8 0 | SENSOR_REPORTED_ALARM 1, UNKNOWN_SENSOR_TERM 1 |');
  // The run that sets the normal level has prefixes of its own.
  const run = (value, prefix, address) => document(Array.from({ length: 14 }, (_, i) => event(i * 10, [temp(value + (i % 3) / 10, { type: prefix + ':DewPoint' })], i)), { [prefix]: address });
  const judged = run(4, 'ext', 'https://example.com/v#');
  answer('another prefix', judged, { ...FOCUS, baselineFrom: [run(4, 'y', 'https://example.com/v#')] }, 'no verdict | | OWN_SENSOR_TERM 14');
  answer('another address', judged, { ...FOCUS, baselineFrom: [run(9, 'ext', 'https://example.org/w#')] }, 'no verdict | REFERENCE_NOT_APPLIED 1 | ' + FIRST + ', OWN_SENSOR_TERM 14');
});

test('what a declaration took away is said, and a missing replacement is no "within"', () => {
  const declared = (reports, more) => ({ ...event(40, reports, 4), errorDeclaration: { declarationTime: iso(5000), reason: 'incorrect_data', ...more } });
  const taken = (reports, more, ...others) => {
    const doc = eight();
    doc.epcisBody.eventList[4] = event(40, reports, 4);
    doc.epcisBody.eventList.push(declared(reports, more), ...others);
    return doc;
  };
  const replaced = { correctiveEventIDs: [id(50)] }, GONE = 'READINGS_WITHDRAWN 1', LOST = 'UNRESOLVED_CORRECTIONS 1';
  const lost = answer('missing', taken([temp(12)], replaced), LIMITS, `incomplete 7 0 | ${LOST} | ${GONE}`);
  assert.deepEqual([lost.alerts[0].examples, lost.notices[0].examples], [[{ eventID: id(5), correctiveEventIDs: [id(50)] }], [{ eventID: id(5) }]]);
  answer('missing, no limits', taken([temp(12)], replaced), {}, `no verdict | ${LOST} | COMPARED_WITH_ITSELF 1, ${GONE}`);
  answer('there', taken([temp(12)], replaced, event(40, [temp(4)], 49)), LIMITS, `within 8 0 | | ${GONE}`);
  answer('there and outside', taken([temp(4)], replaced, event(40, [temp(12)], 49)), LIMITS, `exceeded 8 0 | ANOMALIES_FOUND 1 | ${GONE}`);
  answer('none named', taken([temp(12)], {}), LIMITS, `within 7 0 | | ${GONE}`);
  answer('nothing withdrawn', eight(), LIMITS, 'within 8 0 | |');
  // A scan without readings, another measurement, and an event outside the window.
  answer('no sensor', taken(null, replaced), LIMITS, 'within 7 0 | |');
  answer('humidity', taken([wet(60)], replaced), NAMED, `within 7 0 | ${LOST} | ${GONE}`);
  answer('humidity, nothing named', taken([wet(60)], replaced), LIMITS, `incomplete 7 0 | ${LOST} | ${GONE}`);
  answer('window', taken([temp(12)], replaced), { ...LIMITS, window: { lt: iso(35) } }, 'within 4 0 | | INSUFFICIENT_SAMPLES 1');
  // The same for the state of an earlier day, when the replacement was not known.
  const later = taken([temp(12)], replaced, event(6000, [temp(4)], 49));
  answer('fold', later, { ...LIMITS, fold: { eventTime: iso(5500) } }, `incomplete 7 0 | ${LOST} | ${GONE}`);
});

test('a measurement of the standard without numbers may be what the limits are about', () => {
  const text = { ...T, stringValue: '12.5' };
  answer('nothing named', each(() => [text, wet(5)]), LIMITS, 'incomplete 8 8 | NOT_COMPARED 8 |');
  answer('humidity named', each(() => [text, wet(5)]), { ...LIMITS, measurement: 'RelativeHumidity' }, 'within 8 0 | | NOT_A_NUMBER 8');
  answer('temperature named', each(() => [text, wet(5)]), NAMED, 'not-checked 0 8 | NOT_COMPARED 8, REFERENCE_NOT_APPLIED 1 | OTHER_MEASUREMENT 1');
  // A state of the sender, the presence of a substance (EPCIS 2.0.1 section 7.3.7.1.2) and "no alarm" are complete without a number.
  answer('door', each(v => [temp(v), { type: 'ext:Door', stringValue: 'closed' }]), LIMITS, 'within 8 0 | | NOT_A_NUMBER 8, OWN_SENSOR_TERM 8');
  for (const field of ['chemicalSubstance', 'microorganism']) {
    answer(field, each(v => [temp(v), { type: 'AmountOfSubstance', [field]: 'https://example.com/a', booleanValue: false }]), LIMITS, 'within 8 0 | | NOT_A_NUMBER 8');
  }
  answer('no alarm', each(v => [temp(v), { type: 'RelativeHumidity', exception: 'ALARM_CONDITION', booleanValue: false }]), LIMITS, 'within 8 0 | | NOT_A_NUMBER 8');
});

test('the answer says which measurement and unit it is about, and what stood beside the number', () => {
  const bare = answer('no unit', each(v => [{ ...T, value: v }]), LIMITS, 'within 8 0 | | UNIT_NOT_STATED 1');
  assert.deepEqual([bare.limitCheck.appliedTo, bare.notices[0].examples], [['Temperature no unit'], ['Temperature no unit']]);
  answer('no unit, no limits', each(v => [{ ...T, value: v }]), {}, 'no verdict | | COMPARED_WITH_ITSELF 1');
  // 35 degrees Fahrenheit are not above 2 degrees Celsius.
  assert.deepEqual(answer('Fahrenheit', each(() => [temp(35, { uom: 'FAH' })]), { limits: { min: 2 } }, 'within 8 0 | LIMIT_UNIT_NOT_STATED 8 |').limitCheck.appliedTo, ['Temperature FAH']);
  answer('Fahrenheit, stated', each(() => [temp(35, { uom: 'FAH' })]), { limits: { min: 32 }, uom: 'FAH' }, 'within 8 0 | |');
  assert.deepEqual(answer('nothing', eight(), { ...LIMITS, uom: 'KEL' }, 'not-checked 0 8 | * | *').limitCheck.appliedTo, []);
  // The device of the metadata holds for a report that names none of its own.
  const second = 'https://id.gs1.org/8004/9521234SENSOR02', two = each(v => [temp(v), temp(v, { deviceID: second })]);
  assert.deepEqual(answer('two devices', two, LIMITS, 'within 16 0 | |').series.map(s => s.key.deviceID).sort(), [second.replace(/2$/, '1'), second]);
  for (const more of [{ stringValue: 'sensor fault' }, { booleanValue: false }, { hexBinaryValue: 'f0' }, { uriValue: 'https://example.com/r' }]) {
    answer(JSON.stringify(more), one(temp(4, more)), LIMITS, 'within 8 0 | | VALUE_NOT_READ 1');
    answer(JSON.stringify(more), one(temp(4, more)), {}, 'no verdict | | COMPARED_WITH_ITSELF 1, VALUE_NOT_READ 1');
  }
  answer('presence and amount', each(v => [{ type: 'MassConcentration', chemicalSubstance: 'https://example.com/a', booleanValue: true, value: v, uom: 'KMQ' }]), LIMITS, 'within 8 0 | |');
  answer('no alarm', one(temp(4, { exception: 'ALARM_CONDITION', booleanValue: false })), LIMITS, 'within 8 0 | |');
});

test('limits for one measurement raise no alert about the samples of another', () => {
  // SensorDataExample2 and 4 of the standard have such records.
  const range = each(v => [temp(v), { type: 'RelativeHumidity', minValue: 50, maxValue: 60, uom: 'P1' }]), single = eight((i, v) => [temp(v), ...(i === 4 ? [wet(60)] : [])]);
  for (const options of [NAMED, { ...LIMITS, uom: 'CEL' }]) {
    answer('summary', range, options, 'within 8 0 | | OTHER_MEASUREMENT 1, SENSOR_AGGREGATE_NOT_POINT 8');
    answer('one sample', single, options, 'within 8 0 | | INSUFFICIENT_SAMPLES 1, OTHER_MEASUREMENT 1');
  }
  // Nobody judged them without limits.
  answer('summary', range, {}, 'no verdict | SENSOR_AGGREGATE_NOT_POINT 8 | COMPARED_WITH_ITSELF 1');
  answer('one sample', single, {}, 'no verdict | INSUFFICIENT_SAMPLES 1 | COMPARED_WITH_ITSELF 1');
});

test('readings of a place are named when an answer is about one root', () => {
  const store = minutes => { const { epcList, ...ev } = event(minutes, [temp(12)], 30); return { ...ev, readPoint: { id: 'https://id.gs1.org/414/9521234560012' } }; };
  const beside = ev => { const doc = eight(); doc.epcisBody.eventList.push(ev); return doc; }, root = 'https://id.gs1.org/00/095212345678901235';
  const said = answer('store', beside(store(45)), { ...LIMITS, root }, 'within 8 0 | | READINGS_OF_A_PLACE 1');
  assert.deepEqual(said.notices[0].examples, [{ eventID: id(31), place: 'https://id.gs1.org/414/9521234560012' }]);
  answer('without a root', beside(store(45)), LIMITS, 'exceeded 9 0 | * | *');
  answer('outside the window', beside(store(4500)), { ...LIMITS, root, window: { lt: iso(100) } }, 'within 8 0 | |');
  answer('other goods', beside({ ...event(45, [temp(12)], 30), epcList: ['https://id.gs1.org/00/195212345678901232'] }), { ...LIMITS, root }, 'within 8 0 | * |');
  answer('no store', eight(), { ...LIMITS, root }, 'within 8 0 | |');
});

test('readings taken in the time window are named when their event lies outside it', () => {
  const element = (sensorMetadata, ...sensorReport) => ({ sensorMetadata, sensorReport }), at = m => ({ time: iso(m) });
  // A logger that hands over on arrival, 200 minutes after the start. The window ends after 100 minutes.
  const upload = (minutes, ...sensorElementList) => ({ ...event(minutes, null, 20), sensorElementList });
  const and = (ev, doc = eight()) => { doc.epcisBody.eventList.push(ev); return doc; }, window = { ge: iso(0), lt: iso(100) }, W = { ...LIMITS, window };
  const said = answer('in the window', and(upload(200, element(at(45), temp(12)), element(at(150), temp(4)))), W, 'incomplete 8 1 | NOT_COMPARED 1 |');
  assert.deepEqual(said.alerts[0].examples, [{ eventID: id(21), type: 'Temperature', why: 'taken in the time window, but its event is outside' }]);
  answer('no limits', and(upload(200, element(at(45), temp(12)))), { window }, 'no verdict | | COMPARED_WITH_ITSELF 1, READINGS_OUTSIDE_WINDOW 1');
  answer('window that holds the event', and(upload(200, element(at(45), temp(12)))), { ...LIMITS, window: { ge: iso(0), lt: iso(201) } }, 'exceeded 9 0 | ANOMALIES_FOUND 1 | *');
  // The borders: the start belongs to the window, its end does not, a period counts when it reaches in.
  const other = { ge: iso(20), lt: iso(75) };
  for (const [name, minutes, meta, expected] of [
    ['at the start', 200, at(20), 'incomplete 6 1 | * |'], ['before the start', 200, at(19), 'within 6 0 | |'],
    ['at the end', 200, at(75), 'within 6 0 | |'], ['before the end', 200, at(74), 'incomplete 6 1 | * |'],
    ['period up to the start', 200, { startTime: iso(5), endTime: iso(20) }, 'within 6 0 | |'], ['period from the end on', 200, { startTime: iso(75), endTime: iso(90) }, 'within 6 0 | |'],
    ['period into the window', 200, { startTime: iso(5), endTime: iso(21) }, 'incomplete 6 1 | * |'], ['period around the window', 200, { startTime: iso(0) }, 'incomplete 6 1 | * |'],
    ['an event before the window', 5, { endTime: iso(30) }, 'incomplete 6 1 | * |'], ['no time of its own', 200, {}, 'within 6 0 | |'],
  ]) answer(name, and(upload(minutes, element(meta, temp(4)))), { ...LIMITS, window: other }, expected);
  // Only what the limits are about, and nothing that is complete without a number.
  const outside = report => and(upload(200, element(at(45), report)));
  answer('humidity, temperature named', outside(wet(60)), { ...W, measurement: 'Temperature' }, 'within 8 0 | |');
  answer('humidity, the unit named', outside(wet(60)), { ...W, uom: 'CEL' }, 'within 8 0 | |');
  answer('humidity, nothing named', outside(wet(60)), W, 'incomplete 8 1 | NOT_COMPARED 1 |');
  answer('an alarm', outside({ ...T, exception: 'ALARM_CONDITION' }), W, 'incomplete 8 1 | NOT_COMPARED 1 |');
  answer('a text', outside({ ...T, stringValue: '12' }), W, 'incomplete 8 1 | NOT_COMPARED 1 |');
  const damp = report => and(upload(200, element(at(45), report)), each(v => [wet(v)]));
  answer('a text, the unit of the other named', damp({ ...T, stringValue: '12' }), { ...W, uom: 'P1' }, 'incomplete 8 1 | NOT_COMPARED 1 |');
  answer('another measurement in the named unit', damp({ type: 'ext:Load', value: 5, uom: 'P1' }), { ...W, uom: 'P1' }, 'incomplete 8 1 | NOT_COMPARED 1 |');
  answer('no alarm', outside({ ...T, exception: 'ALARM_CONDITION', booleanValue: false }), W, 'within 8 0 | |');
  answer('a door', outside({ type: 'ext:Door', stringValue: 'closed' }), W, 'within 8 0 | |');
  const root = 'https://id.gs1.org/00/095212345678901235';
  answer('other goods', and({ ...upload(200, element(at(45), temp(12))), epcList: ['https://id.gs1.org/00/195212345678901232'] }), { ...W, root }, 'within 8 0 | * |');
  answer('the goods', outside(temp(12)), { ...W, root }, 'incomplete 8 1 | NOT_COMPARED 1 |');
});

test('long pauses that the first samples made usual are named', () => {
  const paced = (...pauses) => { let t = 0; return document(Array.from({ length: 16 }, (_, i) => { if (i) t += pauses[i - 1] ?? 10; return event(t, [temp(good[i % 8])], i); })); };
  const options = { ...FOCUS, ...LIMITS };
  const three = answer('three of five', paced(600, 10, 600, 10, 600), options, `within 16 0 | | ${FIRST}, PAUSES_TAKEN_AS_USUAL 1`);
  const { pauses, first } = three.notices.find(x => x.reason === 'PAUSES_TAKEN_AS_USUAL').examples[0];
  assert.deepEqual([pauses, first], [3, { start: iso(0), end: iso(600) }]);
  answer('hourly, then faster', paced(60, 60, 60, 60, 60, 60), options, `within 16 0 | | ${FIRST}, PAUSES_TAKEN_AS_USUAL 1`);
  // An anomaly is not said twice, and three times the usual pause is allowed.
  answer('one', paced(10, 600), options, `within 16 0 | ANOMALIES_FOUND 1 | ${FIRST}`);
  answer('none', paced(), options, `within 16 0 | | ${FIRST}`);
  answer('three times', paced(30, 30, 30, 30, 30, 30), options, `within 16 0 | | ${FIRST}`);
});
