'use strict';

// contracts lotCooccurrence --null-control: what counts as a run, as a source
// and as a signal. The false signals are counted on random data without any
// connection, and the numbers are compared with a calculation by hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lotCooccurrence } = require('../kits/full/epcis/contracts.cjs');
const { computeLLR, mulberry32 } = require('../kits/full/epcis/cooccurrence-stats.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const doc = (events, context = [CONTEXT]) => ({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z', epcisBody: { eventList: events } });
const answer = events => ({ '@context': [CONTEXT], type: 'EPCISQueryDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z',
  epcisBody: { queryResults: { queryName: 'q', resultsBody: { eventList: events } } } });
const uuid = n => 'urn:uuid:aaaaaaaa-1111-4222-8222-' + String(n).padStart(12, '0');
const lot = x => 'https://id.gs1.org/01/09520123456795/10/' + x;
const made = x => ({ outputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/' + x, quantity: 1, uom: 'KGM' }] });
const machine = x => 'https://plant.example.org/machine/' + x;
const time = n => new Date(Date.UTC(2026, 0, 1) + n * 600000).toISOString().replace('.000Z', 'Z');
const run = (n, materials, at, more = {}) => ({ type: 'TransformationEvent', eventID: uuid(n), eventTime: time(n), eventTimeZoneOffset: '+00:00',
  inputQuantityList: materials.map(m => ({ epcClass: lot(m), quantity: 1, uom: 'KGM' })), ...made('P' + n), ...(at ? { readPoint: { id: machine(at) } } : {}), ...more });
const without = (key, ev) => { const { [key]: gone, ...rest } = ev; return rest; };
const others = (from, n) => Array.from({ length: n }, (_, i) => run(from + i, ['x' + i % 3], 'N' + i % 2));
const runs = (n, more = () => ({})) => Array.from({ length: n }, (_, i) => run(i + 1, ['A'], 'M1', more(i + 1)));
const some = (rng, n, k) => { const all = Array.from({ length: n }, (_, i) => i); for (let i = 0; i < k; i++) { const j = i + Math.floor(rng() * (n - i)); [all[i], all[j]] = [all[j], all[i]]; } return all.slice(0, k); };

function look(documents, options = {}) {
  const report = lotCooccurrence(documents, { nullControl: true, ...options }), n = report.nullControl;
  return { ...n, warnings: report.disclosure.warnings, pair: n.pairs.find(x => /\/M1$/.test(x.a.id) && /\/A$/.test(x.b.id)) };
}
const says = ({ pair }) => pair.pairReadiness + ' ' + pair.readinessReason;

test('null-control: several reports about one run are one observation', () => {
  const pallet = { type: 'AggregationEvent', parentID: 'https://id.gs1.org/00/095201234567891235', childEPCs: ['https://id.gs1.org/01/09520123456788/21/1'], action: 'OBSERVE' };
  const pair = { bizLocation: { id: machine('A') } };
  const cases = {
    'one lot in four parts': runs(4, () => made('ONE')),
    'one lot under two spellings': runs(4, n => (n % 2 ? made('ONE') : { outputQuantityList: [{ epcClass: 'urn:epc:class:lgtin:9520123.045678.ONE', quantity: 1, uom: 'KGM' }] })),
    'one production order': runs(4, () => ({ bizTransactionList: [{ type: 'prodorder', bizTransaction: 'urn:epcglobal:cbv:bt:9520123456788:PO-7' }] })),
    'one process': runs(4, () => ({ transformationID: 'https://example.org/process/1' })),
    'one pallet, read three times': [1, 2, 3].map(n => ({ eventID: uuid(n), eventTime: time(n), eventTimeZoneOffset: '+00:00', readPoint: { id: machine('M1') }, ...pallet, ...pair })),
  };
  for (const [name, events] of Object.entries(cases)) {
    const got = look([doc([...events, ...others(10, 8)])]);
    const one = got.pair ?? got.pairs.find(x => /\/A$/.test(x.a.id) && /\/M1$/.test(x.b.id));
    assert.deepEqual([one.pairReadiness, one.independentContexts, one.disproportionalitySignal], ['no_claim', 1, false], name);
    assert.match(one.readinessReason, /^SINGLE_(RUN_ONLY|CONTEXT_ONLY)$/, name);
  }
  const four = look([doc([...runs(4), ...others(10, 8)])]);
  assert.deepEqual([says(four), four.pair.independentContexts, four.independentRuns], ['corroborated MULTI_CONTEXT_CORROBORATED', 4, 12]);
  // One purchase order may cover a year.
  const year = look([doc([...runs(4, () => ({ bizTransactionList: [{ type: 'po', bizTransaction: 'urn:epcglobal:cbv:bt:9520123456788:4711' }] })), ...others(10, 8)])]);
  assert.equal(year.pair.independentContexts, 4);
});

test('null-control: the source documents are counted, however an event is identified', () => {
  const two = (change = x => x, context) => [doc(runs(4).slice(0, 2).map(change).concat(others(10, 4)), context), doc(runs(4).slice(2).map(change).concat(others(20, 4)), context)];
  const cases = { 'with an eventID': two(), 'without one': two(ev => without('eventID', ev)), 'a query answer': two().map(d => answer(d.epcisBody.eventList)),
    'with a short one': two(ev => ({ ...ev, eventID: ev.eventID.replace('urn:uuid:', 'ex:') }), [CONTEXT, { ex: 'urn:uuid:' }]) };
  for (const [name, documents] of Object.entries(cases)) {
    const got = look(documents);
    assert.deepEqual([says(got), got.pair.sourceDocuments, got.pair.singleSourceOnly], ['corroborated MULTI_CONTEXT_CORROBORATED', 2, false], name);
  }
  // All of it in one of two files that both say something.
  const one = look([doc(runs(4)), doc(others(10, 8))]);
  assert.deepEqual([says(one), one.pair.singleSourceOnly], ['no_claim SINGLE_SOURCE_DOCUMENT_ONLY', true]);
  // The same file once more is no second source, also with another spelling of the IDs.
  const capitals = runs(4).map(ev => ({ ...ev, eventID: ev.eventID.toUpperCase().replace('URN:UUID', 'urn:uuid') }));
  for (const twice of [runs(4), capitals]) {
    const got = look([doc(runs(4)), doc(twice), doc(others(10, 8))]);
    assert.deepEqual([says(got), got.pair.sourceDocuments], ['no_claim SINGLE_SOURCE_DOCUMENT_ONLY', 1]);
  }
  // An empty file beside the only one changes nothing.
  const all = doc([...runs(4), ...others(10, 8)]);
  assert.deepEqual([says(look([all, doc([])])), says(look([all, all]))], [says(look([all])), says(look([all]))]);
});

test('null-control: random data without any connection rarely shows a signal', () => {
  const plans = {
    'many machines and lots': rng => Array.from({ length: 60 }, (_, i) => run(i + 1, some(rng, 20, 3).map(x => 'L' + x), 'M' + some(rng, 10, 1))),
    'one machine makes everything, and doors read it': rng => [...Array(40).keys()].map(i => run(i + 1, some(rng, 12, 2).map(x => 'L' + x), 'M1'))
      .concat([...Array(100).keys()].map(i => ({ type: 'ObjectEvent', eventID: uuid(1000 + i), eventTime: time(i), eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
        epcList: ['https://id.gs1.org/01/09520123456788/21/' + i], readPoint: { id: machine('D' + some(rng, 3, 1)) } }))),
    'big blends among small runs': rng => Array.from({ length: 60 }, (_, i) => run(i + 1, some(rng, 25, i % 10 ? 1 : 12).map(x => 'L' + x), 'M' + some(rng, 5, 1))),
    'every lot reported in five parts': rng => Array.from({ length: 30 }, (_, i) => [some(rng, 8, 2).map(x => 'L' + x), 'M' + some(rng, 3, 1)]).flatMap(([lots, m], i) =>
      Array.from({ length: 5 }, (_, j) => run(i * 5 + j + 1, lots, m, made('OUT' + i)))),
  };
  const SETS = 60;
  for (const [name, plan] of Object.entries(plans)) {
    let withOne = 0, small = 0, tested = 0;
    for (let s = 1; s <= SETS; s++) {
      const n = lotCooccurrence([doc(plan(mulberry32(s * 7919)))], { nullControl: true, seed: s, permutations: 40 }).nullControl;
      if (n.summary.disproportionalitySignals) withOne++;
      for (const p of n.pairs) if (p.empiricalPValue !== null) { tested++; if (p.empiricalPValue <= 0.05) small++; }
    }
    // 5 of 100 are expected at most, that is 3 of these 60.
    assert.ok(withOne <= 7, name + ': ' + withOne + ' of ' + SETS + ' data sets show a signal');
    assert.ok(tested > 0 && small / tested < 0.08, name + ': ' + small + ' of ' + tested + ' pairs have a p-value of 0.05 or less');
  }
});

test('null-control: a real connection is found, and one that avoids chance the other way is not called one', () => {
  const rng = mulberry32(5), pick = n => Math.floor(rng() * n);
  // Lot A always goes to machine M1, all others go anywhere.
  const bound = look([doc(Array.from({ length: 100 }, (_, i) => (i % 5 ? run(i + 1, ['L' + pick(10)], 'M' + pick(5)) : run(i + 1, ['A'], 'M1'))))]);
  assert.deepEqual([bound.pair.disproportionalitySignal, bound.pair.adjustedPValue <= 0.05, bound.summary.disproportionalitySignals], [true, true, 1]);
  // Lot A meets machine M1 in 4 of 100 runs, though both occur in half of them.
  const apart = look([doc(Array.from({ length: 100 }, (_, i) => run(i + 1, [i < 50 ? 'A' : 'B'], i < 4 || i >= 54 ? 'M1' : 'M2')))]);
  assert.deepEqual([apart.pair.runs, apart.pair.llr, apart.pair.adjustedPValue, apart.pair.disproportionalitySignal],
    [{ together: 4, withA: 50, withB: 50, compared: 100 }, 0, 1, false]);
  assert.ok(apart.pair.empiricalPValue > 0.9);
});

test('null-control: the numbers agree with a calculation by hand', () => {
  // 10 meetings where 20 * 25 / 100 = 5 are expected: 10 ln 2 + 90 ln (90 / 95)
  assert.equal(computeLLR(10, 20, 25, 100).toFixed(6), '2.065422');
  assert.deepEqual([computeLLR(5, 20, 25, 100), computeLLR(2, 20, 25, 100), computeLLR(0, 0, 0, 0)], [0, 0, 0]);
  // 12 runs with one lot and one machine each, 4 of them with A, 4 with M1, 2 with
  // both. By chance 4 * 4 / 12 meet, and two or more in 201 of 495 cases.
  const plan = 'A1 A1 A2 A2 B1 B1 B2 B2 C2 C2 C2 C2'.split(' ');
  const { pair, permutations } = look([doc(plan.map((x, i) => run(i + 1, [x[0]], 'M' + x[1])))], { permutations: 2000 });
  assert.deepEqual([pair.runs, pair.expectedHypergeometric], [{ together: 2, withA: 4, withB: 4, compared: 12 }, 1.333333]);
  assert.ok(Math.abs(pair.permutationNullMean - 4 / 3) < 0.06, 'mean ' + pair.permutationNullMean);
  assert.ok(Math.abs(pair.empiricalPValue - 201 / 495) < 0.04, 'p ' + pair.empiricalPValue);
  assert.equal(Number.isInteger(Number((pair.empiricalPValue * (permutations + 1)).toFixed(2))), true, 'p is (r + 1) / (n + 1)');
});

test('null-control: the same records give the same answer in any order and spelling', () => {
  const rng = mulberry32(9), events = Array.from({ length: 40 }, (_, i) => run(i + 1, some(rng, 6, 2).map(x => 'L' + x), 'M' + some(rng, 3, 1)));
  const plain = (documents, options) => Object.fromEntries(look(documents, options).pairs.map(({ a, b, ...rest }) => [[a.id, b.id].sort().join(' '), rest]));
  const first = plain([doc(events.slice(0, 20)), doc(events.slice(20))]);
  assert.deepEqual(plain([doc(events.slice(20).reverse()), doc(events.slice(0, 20))]), first);
  const urn = ev => ({ ...ev, inputQuantityList: ev.inputQuantityList.map(q => ({ ...q, epcClass: 'urn:epc:class:lgtin:9520123.045679.' + q.epcClass.split('/').at(-1) })) });
  assert.deepEqual(Object.values(plain([doc(events.slice(0, 20).map(urn)), doc(events.slice(20).map(urn))])), Object.values(first));
  assert.notDeepEqual(plain([doc(events.slice(0, 20)), doc(events.slice(20))], { seed: 43 }), first);
  // Leaving out rare pairs changes the list and none of the numbers.
  const frequent = plain([doc(events.slice(0, 20)), doc(events.slice(20))], { minCount: 6 });
  assert.ok(Object.keys(frequent).length < Object.keys(first).length);
  for (const [key, value] of Object.entries(frequent)) assert.deepEqual(value, first[key]);
});

test('null-control: it says when there was nothing to compare', () => {
  const none = { 'events without machines': runs(4).map(ev => without('readPoint', ev)), 'everything in one run': [run(1, ['A', 'B', 'C'], 'M1')], 'always together': runs(4) };
  for (const [name, events] of Object.entries(none)) {
    const got = look([doc(events)]);
    assert.deepEqual([got.alerts?.map(x => x.reason), got.summary.disproportionalitySignals, got.multipleTesting.testedPairs], [['NULL_CONTROL_NOT_POSSIBLE'], 0, 0], name);
    assert.ok(got.warnings.some(x => x.code === 'NULL_CONTROL_NOT_POSSIBLE' && /nothing was compared with chance/.test(x.detail)), name);
    for (const p of got.pairs) assert.deepEqual([p.empiricalPValue, p.adjustedPValue, p.llrNull95], [null, null, null], name);
  }
  // A time window that holds no event leaves nothing to compare either.
  const outside = look([doc(runs(4))], { window: { ge: '2030-01-01T00:00:00Z' } });
  assert.deepEqual([outside.alerts?.map(x => x.reason), outside.warnings.map(x => x.code)], [['NULL_CONTROL_NOT_POSSIBLE'], ['NULL_CONTROL_NOT_POSSIBLE']]);
  // No event at all has its own warning.
  const empty = look([doc([])]);
  assert.deepEqual([empty.alerts, empty.warnings.map(x => x.code)], [undefined, ['NO_EVENTS']]);
  // With a root, only its own runs are read.
  const root = look([doc([...runs(6), ...others(10, 8)])], { root: lot('A') });
  assert.equal(root.summary.disproportionalitySignals, 0);
  const mixed = Array.from({ length: 12 }, (_, i) => run(i + 1, ['A', 'B' + i % 2], 'M' + i % 2));
  assert.deepEqual(look([doc(mixed)], { root: lot('A') }).alerts.map(x => x.reason), ['NULL_CONTROL_WITHOUT_OTHER_RUNS']);
  assert.equal(look([doc(mixed)]).alerts, undefined);
});

test('null-control: options out of range and too many pairs are refused', () => {
  const documents = [doc(runs(4))];
  const wrong = [['permutations', 0], ['permutations', -5], ['permutations', 1e9], ['permutations', 20.5], ['seed', 1.5], ['seed', -1], ['seed', 'x'], ['seed', 2 ** 32],
    ['minIndependentRuns', 0], ['minIndependentRuns', 1], ['minIndependentRuns', 101], ['nullControl', 'yes']];
  for (const [key, value] of wrong) assert.throws(() => look(documents, { [key]: value }), { code: 'InvalidInput' }, key + ' ' + value);
  // One process with 7,000 serial parts has 24 million pairs.
  const parts = { inputQuantityList: undefined, inputEPCList: Array.from({ length: 7000 }, (_, i) => 'https://id.gs1.org/01/09520123456795/21/' + i) };
  const large = [doc([JSON.parse(JSON.stringify(run(1, [], 'M1', parts)))])];
  for (const options of [{}, { nullControl: true }]) assert.throws(() => lotCooccurrence(large, options), { code: 'TooLarge' });
});

test('null-control: the command says on stderr that nothing could be compared', () => {
  const cli = path.join(__dirname, '..', 'kits/full/epcis/cli.cjs'), file = path.join(__dirname, '..', 'kits/full/examples/epcis/r7.json');
  const got = spawnSync(process.execPath, [cli, 'contracts', 'lotCooccurrence', '--file', file, '--null-control'], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stderr, /review required.*NULL_CONTROL_NOT_POSSIBLE/);
  assert.deepEqual(JSON.parse(got.stdout).nullControl.alerts.map(x => x.reason), ['NULL_CONTROL_NOT_POSSIBLE']);
});
