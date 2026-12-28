'use strict';

// A database can hold events that this version refuses. They are left out of a
// trace, which goes on, and what the answer says depends on what they name. The
// whole plant and --around have to agree. The database is an array here.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const kit = name => require(path.join(__dirname, '..', 'kits', 'full', 'epcis', name));
const { compile, queryDocument } = kit('query.cjs'), { PINNED } = kit('profile.cjs');
const { readForTrace, historyOf, limitedRead } = kit('database-read.cjs');
const { history } = kit('history.cjs'), { foldState } = kit('fold.cjs'), { trace } = kit('trace.cjs');

const key = e => e.eventTime + e.eventID + Number(!!e.errorDeclaration);
function plant(stored, prefixes = null) {
  const context = prefixes ? [PINNED, prefixes] : [PINNED];
  const inside = ({ ge, lt } = {}) => stored.filter(e => (!ge || e.eventTime >= ge) && (!lt || e.eventTime < lt)).sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return { limit: 10000, count: async window => inside(window).length,
    query: async filter => queryDocument(context, compile(filter)(stored)),
    links: async (window, { after, size }) => ({ until: 'T0', prefixes, rows: inside(window).filter(e => !after || key(e) > after[0] + after[1] + Number(after[2]))
      .slice(0, size).map(({ sensorElementList, certificationInfo, ...e }) => [e.eventTime, !!e.errorDeclaration, e]) }),
    events: async ids => queryDocument(context, stored.filter(e => ids.includes(e.eventID))),
    declared: async ids => [[prefixes, ids]] };
}
async function ask(stored, { root = LOT, prefixes, load = history, ...options } = {}) {
  const read = await readForTrace(plant(structuredClone(stored), prefixes), { root, ...options });
  return limitedRead(trace(historyOf(read, load), root, undefined, { notChecked: read.notChecked }), read);
}

const LOT = 'https://id.gs1.org/01/09521000000001/10/L1', RUN = 'https://example.com/run/';
const unit = n => 'https://id.gs1.org/01/09521234543213/21/' + n, other = n => 'https://id.gs1.org/01/09521000000025/21/' + n;
const PIECE = 'https://id.gs1.org/01/09521000000001/21/S1', BOX = 'https://id.gs1.org/00/095201234567891235', ORDER = [{ type: 'po', bizTransaction: 'https://example.com/po/1' }];
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (n, more) => ({ type: 'ObjectEvent', eventID: id(n), eventTime: `2026-12-01T00:${String(n).padStart(2, '0')}:00Z`, eventTimeZoneOffset: '+00:00',
  ...(more.type === 'TransformationEvent' ? {} : { action: 'OBSERVE' }), ...more });
// Everything that was made of the lot left in one box.
const GOODS = [event(1, { bizStep: 'receiving', quantityList: [{ epcClass: LOT, quantity: 2 }] }),
  event(2, { type: 'TransformationEvent', transformationID: RUN + 1, inputQuantityList: [{ epcClass: LOT, quantity: 2 }], outputEPCList: [unit('A'), unit('B')] }),
  event(3, { type: 'AggregationEvent', action: 'ADD', parentID: BOX, childEPCs: [unit('A'), unit('B')] }), event(4, { bizStep: 'shipping', epcList: [BOX] }),
  event(5, { type: 'TransactionEvent', action: 'ADD', epcList: [unit('A')], bizTransactionList: ORDER })];
const REFUSED = 'STORED_EVENT_REFUSED';
const refused = more => event(20, { bizStep: 'inspected', ...more }); // no term of the CBV
const wrong = (epcList, by) => { const e = event(10, { epcList }); return [e, { ...e, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'incorrect_data', correctiveEventIDs: [by] } }]; };
const born = ilmd => event(20, { action: 'ADD', bizStep: 'commissioning', epcList: [PIECE], ilmd });

const window = { ge: '2026-12-01T00:00:00Z', lt: '2026-12-01T01:00:00Z' };
// The answer is about the root, also when --around names something else that the refused event names.
const WAYS = { whole: {}, around: { around: LOT }, 'around something else': { around: other(1) }, window: { window }, 'window around': { around: LOT, window },
  fold: { load: (documents, more) => foldState(documents, { eventTime: '2026-12-31T00:00:00Z', ...more }) } };
async function everyWay(events, kind, count = 1) {
  for (const [way, options] of Object.entries(WAYS)) {
    const answer = await ask([...GOODS, ...events], options), said = list => list.filter(x => x.reason === REFUSED).map(x => x.count);
    assert.deepEqual(answer.shipped, [unit('A'), unit('B')], way);
    assert.deepEqual([said(answer.alerts), said(answer.notices), answer.alerts.length], kind === 'alert' ? [[count], [], 1] : [[], kind === 'notice' ? [count] : [], 0], way);
    assert.equal(answer.reviewRequired, kind === 'alert', way);
  }
}

test('a refused event asks for a look only when it names something of the answer', async () => {
  await everyWay([], 'nothing');
  for (const more of [{ epcList: [unit('A')] }, { epcList: [BOX] }, { quantityList: [{ epcClass: LOT, quantity: 1 }] },
    { type: 'AggregationEvent', parentID: BOX, childEPCs: [other(1)] }, { type: 'TransactionEvent', epcList: [other(1)], bizTransactionList: ORDER },
    { type: 'TransformationEvent', transformationID: RUN + 1, outputEPCList: [other(1)] }]) await everyWay([refused(more)], 'alert');
  for (const more of [{ epcList: [other(1)] }, { epcList: [unit('Z')] }, { type: 'TransactionEvent', epcList: [other(1)], bizTransactionList: [{ ...ORDER[0], bizTransaction: ORDER[0].bizTransaction + '0' }] },
    { type: 'TransformationEvent', transformationID: RUN + 2, outputEPCList: [other(1)] }, { epcList: [], sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }],
      readPoint: { id: RUN + 'door' }, bizLocation: { id: RUN + 'hall' } }]) await everyWay([refused(more)], 'notice');
  // The count is exact and the examples are five, without the events themselves.
  const six = [1, 2, 3, 4, 5, 6].map(n => ({ ...refused({ epcList: [other(n)] }), eventID: id(20 + n) }));
  await everyWay(six, 'notice', 6);
  const { examples } = (await ask([...GOODS, ...six])).notices.find(x => x.reason === REFUSED);
  assert.deepEqual([examples.length, Object.keys(examples[0])], [5, ['eventID', 'path', 'detail']]);
  // An event that is refused for two reasons is one, with the first of them.
  const twice = (await ask([...GOODS, refused({ epcList: [other(1)], disposition: 'lost' })])).notices.find(x => x.reason === REFUSED);
  assert.deepEqual([twice.count, twice.examples.map(x => x.path)], [1, ['bizStep']]);
});

test('a refused event that cannot be compared may be about anything', async () => {
  for (const more of [{ epcList: ['A 1'] }, { epcList: ['urn:epc:id:sgtin:9521000.45.1'] }, { type: 'TransactionEvent', bizTransactionList: [{ bizTransaction: 'A 1' }] },
    { type: 'TransformationEvent' }, { serials: ['A'] }, { epcList: [other(1)], serials: ['A'] }, { type: 'RepairEvent', epcList: [other(1)] }, { epcList: ['gs1:1'] }]) await everyWay([refused(more)], 'alert');
  // A record of a step without any goods, own fields and own addresses are no riddle.
  await everyWay([refused({})], 'nothing');
  await everyWay([refused({ epcList: [RUN + 'x'], 'https://example.com/note': 1 })], 'notice');
  // An order number links goods in a TransactionEvent only.
  const order = { epcList: [other(1)], bizTransactionList: [{ type: 'po', bizTransaction: 'A 1' }] };
  await everyWay([refused({ type: 'TransactionEvent', ...order })], 'alert');
  await everyWay([refused(order)], 'notice');
});

test('a unit whose lot stands in a field that is refused may belong to the lot', async () => {
  await everyWay([born({ lot: 'L1' })], 'alert');
  await everyWay([born({ lot: 'L1', 'cbvmda:lotNumber': 'L1' })], 'alert');
  await everyWay([born({ lot: 'L1', 'cbvmda:lotNumber': 'L2' })], 'notice');
  await everyWay([refused({ epcList: [PIECE] }), { ...born({ 'cbvmda:lotNumber': 'L2' }), eventID: id(21) }], 'notice');
});

test('a correction holds when its replacement is stored and refused', async () => {
  await everyWay([...wrong([other(1)], id(20)), refused({ epcList: [other(1)] })], 'notice');
  // The wrong record named goods of the answer, so the replacement may as well.
  await everyWay([...wrong([unit('A')], id(20)), refused({ epcList: [other(1)] })], 'alert');
  const shipped = async (...events) => (await ask([...GOODS.slice(0, 3), ...events])).shipped;
  const e = event(4, { bizStep: 'shipping', epcList: [BOX] }), gone = { ...e, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', correctiveEventIDs: [id(20)] } };
  assert.deepEqual([await shipped(e), await shipped(e, gone, refused({ epcList: [other(1)] }))], [[unit('A'), unit('B')], []]);
  // A replacement that nobody stored still ends the trace.
  for (const options of Object.values(WAYS)) await assert.rejects(ask([...GOODS, ...wrong([other(1)], id(20))], options), /missing corrective events/);
  // Refused events elsewhere do not hide that one is missing.
  await assert.rejects(ask([...GOODS, ...wrong([other(1)], id(21)), refused({ epcList: [other(1)] })]), /missing corrective events/);
});

test('a refused replacement outside the window asks like one inside it', async () => {
  const late = more => ({ ...refused(more), eventTime: '2026-12-05T00:00:00Z' });
  for (const [first, then, alert] of [[unit('A'), other(1), true], [other(1), unit('A'), true], [other(1), other(1), false]]) {
    for (const [way, options] of Object.entries(WAYS)) {
      const { alerts, notices } = await ask([...GOODS, ...wrong([first], id(20)), late({ epcList: [then] })], options);
      assert.deepEqual([alerts, notices].map(list => list.some(x => x.reason === REFUSED)), [alert, !alert], [first, then, way].join(' '));
    }
  }
});

test('a refused event about another unit is no question while the goods are here', async () => {
  const here = GOODS.slice(0, 3), others = async more => Promise.all(Object.values(WAYS).map(async options => {
    const { alerts, notices } = await ask([...here, refused(more)], options);
    return [alerts, notices].map(list => list.map(x => x.reason).filter(x => [REFUSED, 'OTHER_EVENTS_NOT_CHECKED'].includes(x)));
  }));
  const every = said => Object.keys(WAYS).map(() => said);
  for (const more of [{ epcList: [other(1)] }, { quantityList: [{ epcClass: 'https://id.gs1.org/01/09521000000025/10/F1', quantity: 5 }] }]) assert.deepEqual(await others(more), every([[], [REFUSED]]), JSON.stringify(more));
  // They can be on a pallet, or in a crate with a name of its own.
  for (const epcList of [['https://id.gs1.org/00/095212345678901235'], [RUN + 'crate']]) assert.deepEqual(await others({ epcList }), every([['OTHER_EVENTS_NOT_CHECKED'], [REFUSED]]), epcList[0]);
  assert.deepEqual(await others({ type: 'AggregationEvent', parentID: 'https://id.gs1.org/00/095212345678901235', childEPCs: [other(1)] }), every([['OTHER_EVENTS_NOT_CHECKED'], [REFUSED]]));
  // Named with the goods it asks once.
  assert.deepEqual(await others({ epcList: [unit('A'), RUN + 'crate'] }), every([[REFUSED], []]));
});

test('stored identifiers with a prefix are read, whole and with --around', async () => {
  const NS = 'https://example.com/vocab/', prefixes = { ext: NS };
  const named = x => [event(1, { type: 'TransformationEvent', inputEPCList: [x + 'steel'], outputEPCList: [x + 'pump'], transformationID: x + 'run' }),
    event(2, { bizStep: 'shipping', epcList: [x + 'pump'], readPoint: { id: x + 'dock' } }), event(3, { bizStep: 'storing', epcList: [x + 'desk'] })];
  const full = await ask(named(NS), { root: NS + 'steel', prefixes });
  assert.deepEqual([full.shipped, full.alerts], [[NS + 'pump'], []]);
  for (const root of ['ext:steel', NS + 'steel']) {
    for (const around of [undefined, 'ext:steel', NS + 'pump']) {
      const { shipped, alerts, databaseRead } = await ask(named('ext:'), { root, around, prefixes });
      assert.deepEqual([shipped, alerts, databaseRead.eventsRead], [full.shipped, [], around ? 2 : 3], root + ' ' + around);
    }
  }
  // A replacement that is refused is found under its short name as well.
  const [right] = named('ext:').slice(1), [e, gone] = [right, { ...right, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', correctiveEventIDs: ['ext:e9'] } }];
  const { shipped, alerts } = await ask([...named('ext:').slice(0, 1), e, gone, { ...right, eventID: 'ext:e9', bizStep: 'shiping' }], { root: 'ext:steel', prefixes });
  assert.deepEqual([shipped, alerts.map(x => [x.reason, x.examples.map(y => y.eventID)])], [[], [[REFUSED, ['ext:e9']]]]);
});
