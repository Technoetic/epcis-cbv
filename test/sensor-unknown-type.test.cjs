'use strict';

// A misspelt "gs1:Temprature" may be the very reading that the limits are for.
// Until somebody has looked at it, "within" and exit code 0 would be a guess.
// Beside each row stands the one that must stay quiet: a term of the standard,
// a term that the sender declared, a unit that no temperature can have.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');

const start = Date.UTC(2026, 11, 1), iso = minutes => new Date(start + minutes * 60000).toISOString();
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (n, sensorReport, more) => ({ type: 'ObjectEvent', eventID: id(n), eventTime: iso(n * 10), eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
  epcList: ['https://id.gs1.org/00/095212345678901235'],
  sensorElementList: [{ sensorMetadata: { deviceID: 'https://id.gs1.org/8004/9521234SENSOR01', time: iso(n * 10) }, sensorReport }], ...more });
const document = (eventList, prefixes = { ext: 'https://example.com/v#' }) => ({
  '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld', prefixes],
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList } });
const good = [1, 2, 3, 4].map(n => event(n, [{ type: 'Temperature', value: 4, uom: 'CEL' }]));
// Four good temperatures and a fifth event with the reports given.
const fifth = (...reports) => document([...good, event(5, reports)]);
const warm = (type, more) => ({ type, value: 25, uom: 'CEL', ...more });
const NAMED = { measurement: 'Temperature', limits: { min: 2, max: 8 } };
const MISSPELT = 'the type is not in the standard, and nothing shows that it is a term of the sender, so it may be a misspelt one';

// verdict readings notCompared | alerts | notices without the one about few samples
function answer(name, documents, options, expected) {
  const r = sensorTraceAnomaly([].concat(documents), options), l = r.limitCheck;
  const told = list => list.filter(x => x.reason !== 'INSUFFICIENT_SAMPLES').map(x => x.reason + ' ' + x.count).sort().join(', ');
  assert.deepEqual([[l.verdict, l.readings, l.notCompared].join(' '), told(r.alerts), told(r.notices)], expected.split('|').map(x => x.trim()), name);
  return r;
}
const OPEN = 'NOT_COMPARED 1, UNKNOWN_SENSOR_TERM 1';

test('a reading under an unknown type may be the one that the limits are for', () => {
  for (const type of ['Temperature', 'gs1:Temperature']) answer(type, fifth(warm(type)), NAMED, 'exceeded 5 0 | ANOMALIES_FOUND 1 |');
  for (const type of ['gs1:Temprature', 'gs1:temperature', 'cbv:Temperature', 'https://ref.gs1.org/cbv/Temperature', 'acme:DoorTemp']) {
    const r = answer(type, fifth(warm(type)), NAMED, `incomplete 4 1 | ${OPEN} |`);
    assert.deepEqual(r.alerts.find(x => x.reason === 'NOT_COMPARED').examples, [{ eventID: id(5), type, why: MISSPELT }]);
    assert.equal(r.reviewRequired, true);
    // Inside the limits, but nobody knows that it is a temperature.
    answer(type + ' 4', fifth(warm(type, { value: 4 })), NAMED, `incomplete 4 1 | ${OPEN} |`);
  }
  // Without a unit, or in one that the table of the standard does not know, it is just as open.
  for (const more of [{ uom: undefined }, { uom: 'ZZ' }, { uom: 'FAH' }]) {
    answer(String(more.uom), JSON.parse(JSON.stringify(fifth(warm('gs1:Temprature', more)))), NAMED, `incomplete 4 1 | ${OPEN} |`);
  }
  answer('a maximum', fifth({ type: 'gs1:Temprature', maxValue: 25, uom: 'CEL' }), NAMED, `incomplete 4 1 | ${OPEN} | SENSOR_AGGREGATE_NOT_POINT 1`);
  answer('a text', fifth({ type: 'gs1:Temprature', stringValue: '25' }), NAMED, `incomplete 4 1 | ${OPEN} |`);
  answer('an alarm', fifth({ type: 'gs1:Temprature', exception: 'ALARM_CONDITION' }), NAMED, 'incomplete 4 1 | NOT_COMPARED 1, SENSOR_REPORTED_ALARM 1, UNKNOWN_SENSOR_TERM 1 |');
  answer('nothing else', document([event(5, [warm('gs1:Temprature')])]), NAMED, 'not-checked 0 1 | NOT_COMPARED 1, REFERENCE_NOT_APPLIED 1, UNKNOWN_SENSOR_TERM 1 |');
  // Beyond the limits stays beyond the limits.
  answer('exceeded', fifth(warm('Temperature', { value: 9 }), warm('gs1:Temprature')), NAMED, 'exceeded 5 1 | ANOMALIES_FOUND 1, NOT_COMPARED 1, UNKNOWN_SENSOR_TERM 1 |');
});

// Everybody can write any address. One on the host of GS1 is the standard,
// written with a wrong path, and never a term of the sender.
test('an address of GS1 that is no term is as open as a misspelt name', () => {
  for (const type of ['https://gs1.org/vocab/Temperature', 'http://www.gs1.org/Temperature', 'https://GS1.org./Temperature', 'https://ref.gs1.org/v/Temperature', 'https://gs1.org']) {
    const r = answer(type, fifth(warm(type)), NAMED, `incomplete 4 1 | NOT_COMPARED 1${/ref\./.test(type) ? ', UNKNOWN_SENSOR_TERM 1' : ''} |${/ref\./.test(type) ? '' : ' OWN_SENSOR_TERM 1'}`);
    assert.deepEqual(r.alerts.find(x => x.reason === 'NOT_COMPARED').examples, [{ eventID: id(5), type, why: MISSPELT }]);
  }
  answer('with a prefix', JSON.parse(JSON.stringify(document([...good, event(5, [warm('gsv:Temperature')])], { gsv: 'https://gs1.org/vocab/' }))), NAMED, 'incomplete 4 1 | NOT_COMPARED 1 | OWN_SENSOR_TERM 1');
  // The real address is the temperature, and percent is none.
  answer('the real one', fifth(warm('https://gs1.org/voc/Temperature')), NAMED, 'exceeded 5 0 | ANOMALIES_FOUND 1 |');
  answer('percent', fifth(warm('https://gs1.org/vocab/Humidity', { uom: 'P1' })), NAMED, 'within 4 0 | | OTHER_MEASUREMENT 1, OWN_SENSOR_TERM 1');
  // Other hosts belong to others, whatever they are called.
  for (const type of ['https://example.com/gs1.org/Temperature', 'https://mygs1.org/Temperature', 'https://gs1.org.example.com/Temperature', 'https://gs1.org@example.com/Temperature']) {
    answer(type, fifth(warm(type)), NAMED, 'within 4 0 | | OTHER_MEASUREMENT 1, OWN_SENSOR_TERM 1');
  }
});

test('a number beside the truth value of a substance is a reading', () => {
  const substance = { chemicalSubstance: 'https://example.com/v#ammonia', booleanValue: true };
  answer('with a number', fifth(warm('gs1:Temprature', substance)), NAMED, `incomplete 4 1 | ${OPEN} |`);
  const late = document([...good, event(5, [warm('gs1:Temprature', substance)], { eventTime: iso(5000) })]);
  answer('outside the window', late, { ...NAMED, window: { lt: iso(1000) } }, 'incomplete 4 1 | NOT_COMPARED 1 |');
  // That a substance is there says nothing about a temperature.
  answer('without one', fifth({ type: 'gs1:Temprature', ...substance }), NAMED, 'within 4 0 | UNKNOWN_SENSOR_TERM 1 | NOT_A_NUMBER 1');
});

test('a target tells which readings it was not compared with', () => {
  const TARGET = { method: 'focus-online', target: 4, measurement: 'Temperature' };
  const told = report => {
    const r = sensorTraceAnomaly([fifth(report)], TARGET), of = list => list.find(x => x.reason === 'REFERENCE_NOT_APPLIED' || x.reason === 'OTHER_MEASUREMENT');
    return [of(r.alerts)?.examples ?? null, of(r.notices)?.examples ?? null];
  };
  for (const type of ['gs1:Temprature', 'https://gs1.org/vocab/Temperature']) assert.deepEqual(told(warm(type)), [[type + ' CEL'], null]);
  assert.deepEqual(told(warm('ext:DoorTemp')), [null, ['ext:DoorTemp CEL']]);
  assert.deepEqual(told(warm('RelativeHumidity', { uom: 'P1' })), [null, ['RelativeHumidity P1']]);
});

test('few samples of an axis that nobody asked about are no alert', () => {
  const shocks = axes => document(good.map((_, i) => event(i + 1, axes.map(component => ({ type: 'Acceleration', value: 1, uom: 'MSK', component })))));
  const few = (axes, more) => sensorTraceAnomaly([shocks(axes)], { measurement: 'Acceleration', component: 'x', limits: { max: 2 }, ...more });
  const said = r => [r.limitCheck?.verdict, r.reviewRequired, r.alerts.map(x => x.reason), r.notices.filter(x => x.reason === 'INSUFFICIENT_SAMPLES').map(x => x.count)];
  assert.deepEqual(said(few(['x', 'y'])), ['within', false, [], [2]]);
  // Without limits the samples are the question.
  assert.deepEqual(sensorTraceAnomaly([shocks(['x', 'y'])]).alerts.map(x => [x.reason, x.count]), [['INSUFFICIENT_SAMPLES', 2]]);
});

test('what cannot be a temperature, and what the sender declared, stays quiet', () => {
  answer('complete', document(good), NAMED, 'within 4 0 | |');
  // The table gives percent and bar to other measurements only.
  for (const [type, uom] of [['gs1:Humidty', 'P1'], ['gs1:Presure', 'BAR']]) {
    answer(type, fifth(warm(type, { uom })), NAMED, 'within 4 0 | UNKNOWN_SENSOR_TERM 1 | OTHER_MEASUREMENT 1');
  }
  answer('declared', fifth(warm('ext:DoorTemp')), NAMED, 'within 4 0 | | OTHER_MEASUREMENT 1, OWN_SENSOR_TERM 1');
  answer('of the standard', fifth(warm('RelativeHumidity', { uom: 'P1' })), NAMED, 'within 4 0 | | OTHER_MEASUREMENT 1');
  answer('no alarm', fifth({ type: 'gs1:Temprature', exception: 'ALARM_CONDITION', booleanValue: false }), NAMED, 'within 4 0 | UNKNOWN_SENSOR_TERM 1 | NOT_A_NUMBER 1');
  // A prefix is declared for its own document, not for the one of a partner.
  const mine = fifth(warm('ext:DoorTemp')), partner = document([event(6, [warm('ext:DoorTemp')])], {});
  answer('declared in one of two', [mine, partner], NAMED, `incomplete 4 1 | ${OPEN} | OTHER_MEASUREMENT 1, OWN_SENSOR_TERM 1, TIME_GAPS_NOT_JUDGED 1`);
  // Whoever names the unknown term means it.
  answer('the term itself', fifth(warm('gs1:Temprature')), { ...NAMED, measurement: 'gs1:Temprature' }, 'exceeded 1 0 | ANOMALIES_FOUND 1, UNKNOWN_SENSOR_TERM 1 | OTHER_MEASUREMENT 1');
});

test('an unknown type counts too when its event is gone, late, or of another component', () => {
  const late = { eventTime: iso(5000) };
  const outside = type => document([...good, event(5, [warm(type)], late)]), window = { lt: iso(1000) };
  answer('outside the window', outside('gs1:Temprature'), { ...NAMED, window }, 'incomplete 4 1 | NOT_COMPARED 1 |');
  answer('outside the window, declared', outside('ext:DoorTemp'), { ...NAMED, window }, 'within 4 0 | |');
  const withdrawn = type => document([...good, event(5, [warm(type)]),
    event(5, [warm(type)], { errorDeclaration: { declarationTime: iso(5000), correctiveEventIDs: [id(9)] } })]);
  answer('replacement missing', withdrawn('gs1:Temprature'), NAMED, 'incomplete 4 0 | UNRESOLVED_CORRECTIONS 1 | READINGS_WITHDRAWN 1');
  answer('replacement missing, declared', withdrawn('ext:DoorTemp'), NAMED, 'within 4 0 | UNRESOLVED_CORRECTIONS 1 | READINGS_WITHDRAWN 1');
  const shock = (value, component) => event(value, [{ type: 'Acceleration', value, uom: 'MSK', component }]);
  const axis = component => document([shock(1, 'x'), shock(9, component)]), X = { measurement: 'Acceleration', component: 'x', limits: { max: 2 } };
  answer('another axis', axis('y'), X, 'within 1 0 | | OTHER_MEASUREMENT 1');
  answer('an unknown axis', axis('gs1:xx'), X, `incomplete 1 1 | ${OPEN} |`);
});

test('the command ends with 3 beside an unknown type and with 0 beside a declared one', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-type-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [type, status, verdict, line] of [['gs1:Temprature', 3, 'incomplete', 'epcis: review required — 2 reason(s): NOT_COMPARED, UNKNOWN_SENSOR_TERM\n'], ['ext:DoorTemp', 0, 'within', '']]) {
    const file = path.join(dir, 'readings.json');
    fs.writeFileSync(file, JSON.stringify(fifth(warm(type))));
    const r = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/epcis.cjs'), 'contracts', 'sensorTraceAnomaly', '--file', file,
      '--measurement', 'Temperature', '--min', '2', '--max', '8'], { encoding: 'utf8', timeout: 60000 });
    assert.deepEqual([r.status, JSON.parse(r.stdout).limitCheck.verdict, r.stderr], [status, verdict, line], type);
  }
});
