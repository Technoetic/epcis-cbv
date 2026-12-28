'use strict';

// trace and query give the same answer, the same alerts and the same review
// line with --db as with --file. The database is an array here; the statements
// themselves are tested in database-options.test.cjs and on a server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const kit = name => require(path.join(__dirname, '..', 'kits', 'full', 'epcis', name));
const { compile, queryDocument } = kit('query.cjs');
const { PINNED } = kit('profile.cjs');
const { readForTrace, historyOf, limitedRead } = kit('database-read.cjs');
const { history } = kit('history.cjs');
const { trace } = kit('trace.cjs');

// own has the prefixes that the document of an event declared, by event ID. The
// database gives them for all events together, and for each one when asked.
let stored = [], own = {}, asked = 0;
const prefixes = () => { const all = Object.assign({}, ...stored.map(e => own[e.eventID])); return Object.keys(all).length ? all : null; };
const answered = events => queryDocument(prefixes() ? [PINNED, prefixes()] : [PINNED], events);
const key =e => e.eventTime + e.eventID + Number(!!e.errorDeclaration);
const inWindow = ({ ge, lt } = {}) => stored.filter(e => (!ge || e.eventTime >= ge) && (!lt || e.eventTime < lt));
const adapter = {
  limit: 10000,
  ready: async () => {},
  count: async window => inWindow(window).length,
  query: async (filter, effective) => {
    const declared = new Set(stored.filter(e => e.errorDeclaration).map(e => e.eventID));
    return answered(compile(filter)(effective ? stored.filter(e => !declared.has(e.eventID)) : stored));
  },
  links: async (window, { after, size }) => {
    if (size > 3) throw new (kit('profile.cjs').ProfileError)('postgres', 'the answer is too large', 'TooLarge');
    const rest = inWindow(window).sort((a, b) => (key(a) < key(b) ? -1 : 1)).filter(e => !after || key(e) > after[0] + after[1] + Number(after[2]));
    return { until: 'T0', prefixes: prefixes(), rows: rest.slice(0, size).map(({ sensorElementList, certificationInfo, ...e }) => [e.eventTime, !!e.errorDeclaration, e]) };
  },
  events: async ids => answered(stored.filter(e => ids.includes(e.eventID))),
  declared: async ids => {
    if (ids.length > 2) throw new (kit('profile.cjs').ProfileError)('postgres', 'the answer is too large', 'TooLarge');
    asked++;
    return ids.map(id => [own[id] || {}, [id]]);
  },
};
const real = kit('postgres.cjs').database;
kit('postgres.cjs').database = () => adapter; // before the command line takes it
const { run } = kit('cli.cjs');
kit('postgres.cjs').database = real; // another test file in this process needs it
const DB = ['--db', 'postgresql://qa_recall_ro@127.0.0.1:5432/lab', '--plant', '10'];

async function cli(t, ...args) {
  const out = [], err = [], before = process.exitCode;
  const mocks = [t.mock.method(console, 'log', x => out.push(x)), t.mock.method(console, 'error', x => err.push(x))];
  try { await run(args); } finally { mocks.forEach(m => m.mock.restore()); }
  const code = process.exitCode ?? 0;
  process.exitCode = before;
  return { answer: JSON.parse(out.join('\n')), said: err, code };
}
function file(t, events, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-answers-')), name = path.join(dir, 'events.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(name, JSON.stringify({ '@context': ext ? [PINNED, ext] : PINNED, type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z', epcisBody: { eventList: events } }));
  return name;
}

// ------------------------------------------------------------------ the goods

const LOT = 'https://id.gs1.org/01/09521000000001/10/L1', ITEM = 'https://id.gs1.org/01/09521234543213';
const unit = n => ITEM + '/21/' + n, other = n => 'https://id.gs1.org/01/09521000000025/21/' + n;
const box = n => ['https://id.gs1.org/00/095201234567891235', 'https://id.gs1.org/00/095212345678901235', 'https://id.gs1.org/00/195212345678901232'][n];
const DOOR = 'https://id.gs1.org/414/9521000000001/254/D1', GATE = 'https://id.gs1.org/414/9521000000018', HALL = 'https://id.gs1.org/414/9521000000025';
let n = 0;
const event = (type, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++n).padStart(12, '0'),
  eventTime: new Date(Date.UTC(2026, 11, 1) + n * 60000).toISOString(), eventTimeZoneOffset: '+00:00', ...more });
const scan = (bizStep, epcList, more) => event('ObjectEvent', { action: 'OBSERVE', bizStep, epcList, ...more });
const pack = (parentID, ...childEPCs) => event('AggregationEvent', { action: 'ADD', parentID, childEPCs, bizStep: 'packing' });
const make = (input, output, more) => event('TransformationEvent', { inputEPCList: input, outputEPCList: output, bizStep: 'commissioning', ...more });
// All of the lot was used. One product left in a box and one is still here, or both left.
const goods = (...left) => {
  n = 0;
  return [event('ObjectEvent', { action: 'OBSERVE', bizStep: 'receiving', quantityList: [{ epcClass: LOT, quantity: 2 }] }),
    event('TransformationEvent', { inputQuantityList: [{ epcClass: LOT, quantity: 2 }], outputEPCList: [unit('A'), unit('B')], bizStep: 'commissioning' }),
    pack(box(0), unit('A')), scan('shipping', [box(0), ...left])];
};

// Events elsewhere in the plant that nothing connects with the goods. The first
// list is a question about them, the second one is a normal record.
const ELSEWHERE = {
  'a pallet of which nobody recorded the contents': [['NO_KNOWN_CONTENTS'],
    () => [scan('shipping', [box(1)])], () => [pack(box(1), other(1)), scan('shipping', [box(1)])]],
  'a pallet of unknown contents that a process used': [['UNKNOWN_INPUT_CONTENTS'],
    () => [make([box(1)], [other(2)])], () => [pack(box(1), other(1)), make([box(1)], [other(2)])]],
  'a process of which only the output is on record': [['PROCESS_WITHOUT_INPUT'],
    () => [make([], [other(2)], { transformationID: 'https://example.com/run/1' })],
    () => [make([other(1)], [], { transformationID: 'https://example.com/run/1' }), make([], [other(2)], { transformationID: 'https://example.com/run/1' })]],
  'a number that nobody can read': [['NO_KNOWN_CONTENTS', 'UNRESOLVED_EPC_SCHEME'],
    () => [scan('shipping', ['urn:epc:id:sgtin:9520123.45.1'])], () => [scan('shipping', [other(1)])]],
};
for (const [name, [asked, wrong, normal]] of Object.entries(ELSEWHERE)) {
  test('--around asks about ' + name + ', as the trace of a file does', async t => {
    for (const [events, reasons] of [[[...goods(), ...wrong()], asked], [[...goods(), ...normal()], []]]) {
      stored = events;
      const whole = await cli(t, 'trace', '--file', file(t, events), '--root', LOT), all = await cli(t, 'trace', ...DB, '--root', LOT);
      const near = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT);
      assert.deepEqual(near.answer.databaseRead, { eventsRead: 4, eventsInPlant: events.length, around: LOT });
      for (const x of [near, all]) {
        delete x.answer.databaseRead;
        assert.deepEqual(x, whole);
      }
      assert.deepEqual(whole.answer.alerts.map(a => a.reason), reasons);
      assert.deepEqual(whole.said, reasons.length ? ['epcis: review required — ' + reasons.length + ' reason(s): ' + reasons.join(', ')] : []);
    }
  });
}

test('a lot that was typed in two ways is asked about as in a trace of a file, although nothing links the two names', async t => {
  const NAME = 'IDENTIFIER_ALMOST_THE_SAME', twin = LOT.replace('/L1', '/l-1'), used = { inputQuantityList: [{ epcClass: twin, quantity: 1 }], outputEPCList: [unit('C')], bizStep: 'commissioning' };
  const master = { action: 'ADD', bizStep: 'commissioning', epcList: ['https://id.gs1.org/01/09521000000001/21/7'], ilmd: { 'cbvmda:lotNumber': 'l 1' } };
  for (const more of [event('TransformationEvent', used), event('ObjectEvent', master)]) {
    stored = [...goods(unit('B')), { ...more, eventTime: '2026-12-01T02:00:00Z', eventID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa' }];
    const whole = await cli(t, 'trace', '--file', file(t, stored), '--root', LOT), all = await cli(t, 'trace', ...DB, '--root', LOT), near = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT);
    assert.deepEqual([near.answer.databaseRead.eventsRead, whole.answer.alerts.map(a => [a.reason, a.examples[0].id])], [4, [[NAME, LOT]]]);
    for (const x of [near, all]) assert.deepEqual([x.answer.shipped, x.answer.alerts.map(a => [a.reason, a.count, a.examples.map(y => [y.eventID, y.id, y.other])]), x.said],
      [whole.answer.shipped, whole.answer.alerts.map(a => [a.reason, a.count, a.examples.map(y => [y.eventID, y.id, y.other])]), whole.said]);
    // A query compares the events of its answer: all of them, or those with the name that was asked for.
    const asked = path.join(path.dirname(file(t, [])), 'query.json');
    fs.writeFileSync(asked, JSON.stringify({ MATCH_anyEPCClass: [LOT] }));
    assert.deepEqual([(await cli(t, 'query', ...DB)).said.join().includes(NAME), (await cli(t, 'query', ...DB, '--where', asked)).said, (await cli(t, 'query', '--file', file(t, stored), '--where', asked)).said.join().includes(NAME)], [true, [], true]);
  }
});

test('--around sees that a sensor names the door and the hall of one place, without its values', async t => {
  // Both products were received at the gate of a hall. A pallet of unknown
  // contents leaves through its door: only the sensor says that this is one place.
  const arrived = [...goods(unit('B')), scan('receiving', [box(0), unit('B')], { readPoint: { id: GATE } })];
  const leaves = scan('shipping', [box(1)], { readPoint: { id: DOOR } });
  const reading = id => event('ObjectEvent', { action: 'OBSERVE', readPoint: { id }, bizLocation: { id: HALL },
    sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }] });
  for (const [events, alerts] of [[[...arrived, reading(GATE), reading(DOOR), leaves], ['NO_KNOWN_CONTENTS']], [[...arrived, reading(GATE), leaves], []]]) {
    stored = events;
    const whole = await cli(t, 'trace', '--file', file(t, events), '--root', LOT), near = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT);
    delete near.answer.databaseRead;
    assert.deepEqual(near, whole);
    assert.deepEqual(near.answer.alerts.map(a => a.reason), alerts);
  }
});

test('a mistyped root gets the same candidates, and spellings of other goods stay out', async t => {
  stored = [...goods(), scan('shipping', ['urn:epc:id:sgtin:9521000.000002.9'])];
  const typed = unit('a'), near = await cli(t, 'trace', ...DB, '--root', typed, '--around', typed);
  assert.deepEqual(near.answer.alerts, [{ reason: 'ROOT_NOT_OBSERVED', candidates: [{ id: unit('A'), why: 'other letter case' }, { id: unit('B'), why: 'same item' }] }]);
  const all = await cli(t, 'trace', ...DB, '--root', LOT), around = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT);
  assert.deepEqual([all.answer.aliases.length, around.answer.aliases], [1, []]);
});

test('more events elsewhere than fit are counted: a question while goods are here, a fact once they left', async () => {
  for (const [events, kind] of [[goods(), 'alerts'], [goods(unit('B')), 'notices']]) {
    stored = [...events, scan('shipping', [box(1)]), scan('receiving', [other(1)])];
    const read = await readForTrace(adapter, { root: LOT, around: LOT, mostOthers: 5 });
    const out = limitedRead(trace(historyOf(read, history), LOT, undefined, { notChecked: read.notChecked }), read);
    assert.equal(out[kind].find(x => x.reason === 'OTHER_EVENTS_NOT_CHECKED').count, 2);
    assert.equal(out.reviewRequired, kind === 'alerts');
    assert.deepEqual(out.shipped, kind === 'alerts' ? [unit('A')] : [unit('A'), unit('B')]);
  }
});

test('a correction elsewhere whose replacement is outside the window does not stop the trace', async t => {
  const events = goods(unit('B')), wrong = scan('shipping', [other(1)]), right = scan('shipping', [other(2)]);
  stored = [...events, wrong, { ...wrong, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'incorrect_data', correctiveEventIDs: [right.eventID] } }, right];
  const { answer } = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT, '--lt-event-time', right.eventTime);
  assert.deepEqual([answer.shipped, answer.alerts.map(a => [a.reason, a.count])], [[unit('A'), unit('B')], [['WINDOW_LIMITED', 1]]]);
});

// ------------------------------------------------- prefixes of other documents

const EXT = { ext: 'https://example.com/id/' }, OTHER = 'IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT';
// Each event stands in a document of its own, with the prefixes given for it.
async function apart(t, documents, ...args) {
  stored = documents.map(([e]) => e);
  own = Object.fromEntries(documents.map(([e, ext]) => [e.eventID, ext || {}]));
  asked = 0;
  t.after(() => { own = {}; });
  const files = documents.flatMap(([e, ext]) => ['--file', file(t, [e], ext)]);
  const answers = [await cli(t, args[0], ...files, ...args.slice(1)), await cli(t, args[0], ...DB, ...args.slice(1))];
  if (args[0] === 'trace') answers.push(await cli(t, args[0], ...DB, ...args.slice(1), '--around', args.at(-1)));
  return answers;
}
const saysWhere = x => x.answer.alerts.filter(a => a.reason === OTHER).flatMap(a => a.examples.map(({ eventID, path: at }) => [eventID, at.replace('eventList[0].', '')]));

test('an identifier whose prefix only another stored document declares is an alert, as from files', async t => {
  n = 0;
  const made = () => make(['ext:steel'], ['ext:pump']), out = () => scan('shipping', ['ext:pump']);
  const full = () => scan('shipping', [EXT.ext + 'pump']), note = () => ({ ...scan('storing', [unit('A')]), 'ext:note': 'x' });
  for (const [name, documents, wrong] of [
    ['the shipment has no prefix', [[made(), EXT], [out()]], [1]],
    ['two of them', [[made(), EXT], [out()], [out()]], [1, 2]],
    ['the process has none', [[made()], [out(), EXT]], [0]],
    ['another prefix is no help', [[made(), EXT], [{ ...out(), 'my:note': 'x' }, { my: 'https://example.com/my/' }]], [1]],
    ['both declare it', [[made(), EXT], [out(), EXT]], []],
    ['the other one writes the address in full', [[made(), EXT], [full()]], []],
    ['the prefix names own fields only', [[make([EXT.ext + 'steel'], [EXT.ext + 'pump'])], [full()], [note(), EXT]], []],
  ]) {
    const [files, all, near] = await apart(t, documents, 'trace', '--root', EXT.ext + 'steel');
    for (const x of [files, all, near]) {
      assert.deepEqual(x.answer.shipped, [EXT.ext + 'pump'], name);
      assert.deepEqual(x.answer.alerts.map(a => a.reason), wrong.length ? [OTHER] : [], name);
      assert.deepEqual(x.answer.alerts.map(a => a.count), files.answer.alerts.map(a => a.count), name);
      assert.deepEqual(saysWhere(x), saysWhere(files), name);
      assert.deepEqual(x.said, files.said, name);
      assert.deepEqual(x.answer.notices.map(a => a.reason), files.answer.notices.map(a => a.reason), name);
    }
    assert.deepEqual([...new Set(saysWhere(all).map(([id]) => id))], wrong.map(i => documents[i][0].eventID), name);
    // The numbers of a document and of an event in it name a file. A database has none.
    for (const x of [...all.answer.alerts, ...all.answer.notices].flatMap(a => a.examples || [])) assert.deepEqual(['document' in x, /eventList/.test(x.path)], [false, false], name);
    // One more statement, and only where an identifier has a prefix.
    if (/own fields only/.test(name)) assert.equal(asked, 0);
  }
});

test('a term whose prefix only another stored document declares is an alert, as from files', async t => {
  n = 0;
  const ACME = { acme: 'https://acme.example/terms/' }, unread = 'UNDECLARED_PREFIX';
  for (const more of [{ disposition: 'acme:held' }, { bizStep: 'acme:loading' }, { bizTransactionList: [{ type: 'acme:order', bizTransaction: 'https://example.com/order/1' }] }]) {
    const first = make([unit('A')], [other(1)], more), second = scan('shipping', [other(1)], more);
    for (const [ext, wrong] of [[undefined, true], [ACME, false]]) for (const command of [['trace', '--root', unit('A')], ['query', '--disclosure']]) {
      const [files, ...all] = await apart(t, [[first, ACME], [second, ext]], ...command), name = JSON.stringify([more, wrong, command]);
      // A trace passes on what can change the answer: here the state of the goods.
      assert.equal(files.said.join().includes(unread), wrong && (command[0] === 'query' || 'disposition' in more), name);
      for (const x of all) assert.deepEqual(x.said, files.said, name);
      if (command[0] === 'trace') for (const x of all) assert.deepEqual([x.answer.shipped, x.answer.alerts.map(a => a.reason)], [files.answer.shipped, files.answer.alerts.map(a => a.reason)], name);
    }
  }
});

test('query says it too, and gives each event as it is stored', async t => {
  n = 0;
  const made = make(['ext:steel'], ['ext:pump']), out = scan('shipping', ['ext:pump']);
  for (const [second, reasons] of [[undefined, [OTHER]], [EXT, []]]) {
    const [files, all] = await apart(t, [[made, EXT], [out, second]], 'query', '--disclosure');
    assert.deepEqual([all.said, files.said], Array(2).fill(reasons.map(r => 'epcis: review required — 1 reason(s): ' + r)));
    assert.deepEqual(all.answer.epcisBody.queryResults.resultsBody.eventList, [made, out]);
    assert.deepEqual(all.answer['@context'], [PINNED, EXT]);
    // The place is the one in this answer, however the events were read.
    assert.deepEqual(all.answer.disclosure.warnings.flatMap(w => w.examples), reasons.map(() => ({ eventID: out.eventID, path: 'eventList[1].epcList' })));
  }
});

test('an event of an older version that needs the prefix for a field is read with the others', async t => {
  n = 0;
  // Without its prefix the field would make the event unreadable, and nothing
  // about the goods would be known.
  const made = make(['ext:steel'], ['ext:pump']), out = { ...scan('shipping', ['ext:pump']), 'ext:note': 'x' };
  stored = [made, out];
  own = { [made.eventID]: EXT };
  t.after(() => { own = {}; });
  const { answer } = await cli(t, 'trace', ...DB, '--root', EXT.ext + 'steel');
  assert.deepEqual([answer.shipped, answer.alerts], [[EXT.ext + 'pump'], []]);
});

// ------------------------------------------- events that this version refuses

const refusedStep = ids => ({ ...scan('shipping', ids), bizStep: 'shiping' });

test('a stored event that is refused does not end every trace: it is left out and named', async t => {
  const events = goods(unit('B')), bad = refusedStep([unit('B')]);
  stored = [...events, bad, { ...bad, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'did_not_occur' } }];
  for (const around of [[], ['--around', LOT]]) {
    const { answer, said, code } = await cli(t, 'trace', ...DB, '--root', LOT, ...around);
    assert.deepEqual(answer.shipped, [unit('A'), unit('B')]);
    const alert = answer.alerts.find(a => a.reason === 'STORED_EVENT_REFUSED');
    assert.deepEqual([alert.count, alert.examples.map(x => [x.eventID, x.path])], [1, [[bad.eventID, 'bizStep']]]);
    assert.deepEqual([said, code], [['epcis: review required — 1 reason(s): STORED_EVENT_REFUSED'], 0]);
  }
  await assert.rejects(cli(t, 'trace', '--file', file(t, stored), '--root', LOT), /eventList\[4\]\.bizStep/);
});

test('a refused sensor value does not hide the shipment that it came with', async t => {
  stored = goods(unit('B'));
  stored[3].sensorElementList = [{ sensorReport: [{ type: 'Latitude', value: 37 }] }];
  await assert.rejects(cli(t, 'trace', '--file', file(t, stored), '--root', LOT), /sensorReport\[0\]\.type/);
  for (const around of [[], ['--around', LOT]]) {
    const { answer } = await cli(t, 'trace', ...DB, '--root', LOT, ...around);
    assert.deepEqual([answer.shipped, answer.alerts], [[unit('A'), unit('B')], []]);
  }
});

test('a refused event elsewhere is a question while goods are here and a fact once they left', async t => {
  for (const [events, kind] of [[goods(), 'alerts'], [goods(unit('B')), 'notices']]) {
    // The goods can be on another pallet. Another single unit holds nothing.
    for (const [id, count] of [[box(2), [1]], [other(1), []]]) {
      stored = [...events, refusedStep([id]), scan('shipping', [other(2)])];
      const { answer } = await cli(t, 'trace', ...DB, '--root', LOT, '--around', LOT);
      assert.deepEqual(answer[kind].filter(x => x.reason === 'OTHER_EVENTS_NOT_CHECKED').map(x => x.count), count);
      assert.deepEqual(answer.notices.filter(x => x.reason === 'STORED_EVENT_REFUSED').map(x => x.count), [1]);
      assert.equal(answer.reviewRequired, kind === 'alerts' && count.length > 0);
    }
  }
});

// ---------------------------------------------------------------------- query

test('query says about stored events what it says about those of a file', async t => {
  const late = { ...scan('shipping', [unit('A')]), sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL', time: '2026-12-31T00:00:00Z' }] }] };
  for (const [events, reasons] of [[[...goods(), late], ['SENSOR_TIME_AFTER_EVENT']], [goods(), []]]) {
    stored = events;
    for (const more of [[], ['--disclosure']]) {
      const whole = await cli(t, 'query', '--file', file(t, events), ...more), all = await cli(t, 'query', ...DB, ...more);
      assert.deepEqual([all.said, all.code], [whole.said, 0]);
      assert.deepEqual(all.said, reasons.map(r => 'epcis: review required — 1 reason(s): ' + r));
      assert.deepEqual(all.answer.epcisBody, whole.answer.epcisBody);
      if (more.length) assert.deepEqual([all, whole].map(x => x.answer.disclosure.warnings.map(w => w.code)), [reasons, reasons]);
    }
  }
});

test('an empty answer is an answer, an empty plant is not', async t => {
  const where = path.join(path.dirname(file(t, [])), 'where.json');
  fs.writeFileSync(where, JSON.stringify({ EQ_bizStep: ['accepting'] }));
  stored = goods();
  assert.deepEqual((await cli(t, 'query', ...DB, '--where', where)).said, []);
  stored = [];
  assert.deepEqual((await cli(t, 'query', ...DB, '--where', where)).said, ['epcis: review required — 1 reason(s): NO_EVENTS']);
});

test('query returns a stored event that is refused, and says that it is', async t => {
  const bad = refusedStep([unit('B')]);
  stored = [...goods(), bad];
  const { answer, said, code } = await cli(t, 'query', ...DB, '--disclosure');
  assert.equal(answer.epcisBody.queryResults.resultsBody.eventList.at(-1).eventID, bad.eventID);
  assert.deepEqual(answer.disclosure.warnings.map(w => [w.code, w.count, w.examples[0].eventID]), [['STORED_EVENT_REFUSED', 1, bad.eventID]]);
  assert.deepEqual([said, code], [['epcis: review required — 1 reason(s): STORED_EVENT_REFUSED'], 0]);
});
