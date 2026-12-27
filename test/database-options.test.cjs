'use strict';

// What the --db commands do before and after PostgreSQL: which program runs,
// what is sent, how much is read and what the answer says about it. The live
// checks in scripts/verify-epcis.cjs run the same statements on a server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const kit = name => require(path.join(root, 'kits/full/epcis', name));
const { findProgram } = kit('program-path.cjs');
const { database, eventWindow } = kit('postgres.cjs');
const { readForTrace, limitedRead } = kit('database-read.cjs');
const { compile, queryDocument } = kit('query.cjs');
const { history } = kit('history.cjs');
const { trace } = kit('trace.cjs');
const { PINNED, ProfileError } = kit('profile.cjs');

const PSQL = process.platform === 'win32' ? 'psql.exe' : 'psql';
const DB = 'postgresql://qa_recall_ro@127.0.0.1:5432/lab';

function folders(t, ...names) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-db-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return names.map(name => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
}
// A text file is enough: the tests look at the path and never run it.
const plant = dir => { const file = path.join(dir, PSQL); fs.writeFileSync(file, 'not a program\n', { mode: 0o755 }); return file; };

test('a program is found only in absolute PATH folders that are not the current folder', t => {
  const [here, tools, empty] = folders(t, 'here', 'tools', 'empty');
  plant(here);
  const wanted = plant(tools);
  const find = (...entries) => findProgram('psql', { search: entries.join(path.delimiter), cwd: here, option: 'pg-bin' });
  assert.equal(find(here, '', '.', path.join('..', 'here'), empty, tools), wanted);
  assert.equal(find(path.join(here, '..', 'here'), tools), wanted);
  assert.throws(() => find(here, '', '.', empty, path.join(empty, 'missing')),
    e => e instanceof ProfileError && /--pg-bin/.test(e.message) && /never searched/.test(e.message));
  // On Windows "\tools" looks absolute and depends on the current drive.
  assert.throws(() => find(process.platform === 'win32' ? tools.slice(2) : path.relative(process.cwd(), tools)), /was not found/);
  fs.mkdirSync(path.join(empty, PSQL));
  assert.throws(() => find(empty), /was not found/);
  if (process.platform === 'win32') assert.equal(find('"' + tools + '"'), wanted);
  else {
    fs.chmodSync(wanted, 0o644);
    assert.throws(() => find(tools), /was not found/);
  }
});

test('a psql file in the current folder is not run by a database command', t => {
  const [here] = folders(t, 'here');
  plant(here);
  const env = { ...process.env, PATH: ['.', here].join(path.delimiter), PGPASSWORD: 's3cret' };
  delete env.Path;
  const r = spawnSync(process.execPath, [path.join(root, 'scripts/epcis.cjs'), 'trace', '--db', DB, '--plant', '10',
    '--root', 'https://id.gs1.org/01/09520123456788/10/A'], { cwd: here, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /psql(\.exe)? was not found in an absolute PATH folder.*--pg-bin/);
  assert.doesNotMatch(r.stderr, /s3cret/);
});

// ---------------------------------------------------------------- statements

function recorder(answers, user = DB) {
  const scripts = [];
  const transport = async script => {
    scripts.push(script);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return JSON.stringify(answer);
  };
  return { scripts, db: database({ db: user, plant: '10', transport }) };
}
const decoded = script => [...script.matchAll(/decode\('([^']*)'/g)].map(m => Buffer.from(m[1], 'base64').toString('utf8'));

test('a window reaches the database as data and never as SQL text', async () => {
  const { scripts, db } = recorder([5, { until: 'x', rows: [] }, { events: [], prefixes: null }]);
  const time = '2026-12-01T00:00:00Z';
  assert.equal(await db.count({ ge: time }), 5);
  await db.links({ lt: time }, { after: ['2026-12-01T00:00:00.000000Z', "urn:x:'; DROP TABLE x; --", false], until: time, size: 10 });
  await db.events(["urn:x:'"]);
  for (const s of scripts) {
    assert.match(s, /^BEGIN READ ONLY;/);
    assert.match(s, /plant_id = 10/);
    assert.doesNotMatch(s, /DROP TABLE|2026-12-01|urn:x/);
  }
  assert.deepEqual(decoded(scripts[0]), [JSON.stringify(time)]);
  assert.match(scripts[0], /event_at >= /);
  assert.match(scripts[1], /event_at < /);
});

test('a prefix that another document of the plant declares is asked for, and only when it is missing', async () => {
  const EXT = { ext: 'https://example.com/id/' }, at = '2026-12-01T00:00:00Z';
  const scan = more => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-000000000001', eventTime: at, eventTimeZoneOffset: '+09:00', action: 'OBSERVE', ...more });
  const page = (event, prefixes) => ({ until: at, rows: [[at, false, event]], prefixes });
  const answer = (event, prefixes) => queryDocument(prefixes ? [PINNED, prefixes] : [PINNED], [event]);
  for (const [event, declared, name] of [
    [scan({ epcList: ['ext:pump1'] }), null, 'ext'], [scan({ epcList: ['ext:pump1'] }), { my: 'https://example.com/my/' }, 'ext'], [scan({ readPoint: { id: 'ext:dock' } }), null, 'ext'],
    [scan({ epcList: ['ext:pump1'] }), EXT], [scan({ epcList: ['urn:epc:id:sgtin:9521234.056789.1', 'https://example.com/id/pump1'] }), null],
    [scan({ epcList: [], 'cbvmda:lotNumber': 'L1' }), null],
  ]) for (const [first, ask, contextOf] of [
    [page, db => db.links(), read => read.prefixes || {}], [answer, db => db.query({}), read => read['@context'][1] || {}],
    [(e, prefixes) => ({ events: [e], prefixes }), db => db.events([event.eventID]), read => read['@context'][1] || {}],
  ]) {
    const { scripts, db } = recorder([first(event, declared), EXT]), read = await ask(db);
    assert.equal(scripts.length, name ? 2 : 1, JSON.stringify([event, declared]));
    assert.deepEqual(contextOf(read), { ...(name ? EXT : {}), ...declared });
    if (!name) continue;
    assert.deepEqual(decoded(scripts[1]), [JSON.stringify([name])]);
    assert.match(scripts[1], /^BEGIN READ ONLY;[^]*plant_id = 10/);
  }
  // Nobody declares it: the answer stays as it is.
  assert.deepEqual((await recorder([answer(scan({ epcList: ['ext:pump1'] })), {}]).db.query({}))['@context'], [PINNED]);
});

test('a search for an address asks for the short spelling as well, and other conditions stay as they are', async () => {
  const sent = async filter => { const { scripts, db } = recorder([queryDocument([PINNED], [])]); await db.query(filter); return scripts[0]; };
  const id = "https://example.com/id/pump'1";
  for (const name of ['MATCH_epc', 'MATCH_anyEPCClass', 'EQ_readPoint', 'EQ_bizLocation', 'EQ_eventID', 'EQ_transformationID']) {
    const sql = await sent({ [name]: [id], EQ_action: ['OBSERVE'] });
    assert.match(sql, /starts_with\(f\.id, p\.base\)/, name);
    // The condition can have a prefix of its own.
    assert.match(sql, /starts_with\(v\.value, p\.key \|\| ':'\)/, name);
    assert.deepEqual(decoded(sql), [JSON.stringify({ [name]: [id], EQ_action: ['OBSERVE'] })]);
    assert.doesNotMatch(sql, /pump/);
  }
  for (const filter of [{}, { EQ_action: ['ADD'], GE_eventTime: '2026-12-01T00:00:00Z' }, { EQ_bizStep: ['shipping'] }]) assert.doesNotMatch(await sent(filter), /starts_with/);
});

test('a prefix that only the condition has is asked for, and the events are compared by address', async () => {
  const event = { type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-000000000001', eventTime: '2026-12-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
    action: 'OBSERVE', sourceList: [{ type: 'location', source: 'https://example.com/id/dock' }] };
  for (const [wanted, base, found] of [['two:dock', 'https://example.com/id/', 1], ['two:dock', 'https://example.com/other/', 0]]) {
    const { scripts, db } = recorder([queryDocument([PINNED], [event]), { two: base }]);
    const { eventList } = (await db.query({ EQ_source_location: [wanted] })).epcisBody.queryResults.resultsBody;
    assert.equal(eventList.length, found, base);
    assert.deepEqual(decoded(scripts[1]), [JSON.stringify(['two'])]);
  }
  // A wrong check digit behind the prefix is refused, as from files. No answer
  // would look like a search that found nothing.
  for (const [number, wrong] of [['095212340123456784', true], ['095212340123456780', false]]) {
    const { db } = recorder([queryDocument([PINNED], []), { dl: 'https://id.gs1.org/' }]), asked = db.query({ MATCH_epc: ['dl:00/' + number] });
    if (wrong) await assert.rejects(asked, e => e.code === 'InvalidInput' && /check digit/.test(e.message));
    else assert.deepEqual((await asked).epcisBody.queryResults.resultsBody.eventList, []);
  }
  // A full address needs no prefix, and no second statement.
  const { scripts, db } = recorder([queryDocument([PINNED], [event])]);
  assert.equal((await db.query({ EQ_source_location: ['https://example.com/id/dock'] })).epcisBody.queryResults.resultsBody.eventList.length, 1);
  assert.equal(scripts.length, 1);
});

test('an event that is stored without its prefix is no repetition of the one that has it', async () => {
  const writer = answers => recorder(answers, DB.replace('qa_recall_ro', 'mes_app_rw'));
  const EXT = { ext: 'https://example.com/id/' }, done = { inserted: 0, replayed: 1, declared: 0, rejected: 0, errors: [] };
  const scan = (n, id, more) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-00000000000' + n, eventTime: '2026-12-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
    action: 'OBSERVE', epcList: [id], ...more });
  const doc = (prefixes, ...eventList) => ({ '@context': prefixes ? [PINNED, prefixes] : [PINNED], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-01T00:00:00Z', epcisBody: { eventList } });
  // What the database has for it decides, and it is asked before anything is stored.
  const late = writer([[[1, ['ext']]]]);
  await assert.rejects(late.db.capture(doc(EXT, scan(1, 'ext:pump1'), scan(2, 'ext:pump2'))),
    e => e.code === 'Conflict' && e.path === 'eventList[1]' && /without the prefix ext /.test(e.reason) && /errorDeclaration/.test(e.reason));
  assert.equal(late.scripts.length, 1);
  assert.match(late.scripts[0], /^BEGIN READ ONLY;[^]*plant_id = 10 AND effective/);
  assert.deepEqual(JSON.parse(decoded(late.scripts[0])[0]), [1, 2].map(n => ({ i: n - 1, id: scan(n).eventID, used: ['ext'] })));
  const same = writer([[], done]);
  assert.deepEqual(await same.db.capture(doc(EXT, scan(1, 'ext:pump1'))), done);
  assert.equal(same.scripts.length, 2);
  // Nothing to ask: no prefix, one that no event uses, a full address, and a
  // declaration that withdraws the stored event.
  const gone = scan(1, 'ext:pump1', { errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z' } });
  for (const d of [doc(null, scan(1, 'ext:pump1')), doc({ my: 'https://example.com/my/' }, scan(1, 'ext:pump1')), doc(EXT, scan(1, EXT.ext + 'pump1')),
    doc({ 'ext:day': { '@type': 'xsd:date' }, ...EXT }, scan(1, 'urn:epc:id:sgtin:9521234.056789.1')), doc(EXT, scan(1, 'ext:pump1'), gone)]) {
    const { scripts, db } = writer([done]);
    await db.capture(d);
    assert.equal(scripts.length, 1, JSON.stringify(d));
    assert.match(scripts[0], /trace\.capture_epcis/);
  }
  // With proceed the others are stored, and every number is the one of the document.
  const mixed = writer([[[0, ['ext']]], { inserted: 1, replayed: 0, declared: 0, rejected: 1, errors: [{ index: 1, sqlstate: '23505', message: 'x' }] }]);
  const stats = await mixed.db.capture(doc(EXT, scan(1, 'ext:pump1'), scan(2, 'ext:pump2'), scan(3, 'ext:pump3')), 'proceed');
  assert.deepEqual([stats.inserted, stats.rejected, stats.errors.map(e => [e.index, e.sqlstate, /ext/.test(e.reason)])], [1, 2, [[0, '23505', true], [2, '23505', false]]]);
  assert.deepEqual(JSON.parse(decoded(mixed.scripts[1])[0]).epcisBody.eventList.map(e => e.epcList[0]), ['ext:pump2', 'ext:pump3']);
  const none = writer([[[0, ['ext']]]]);
  assert.deepEqual([(await none.db.capture(doc(EXT, scan(1, 'ext:pump1')), 'proceed')).rejected, none.scripts.length], [1, 1]);
});

test('the prefixes that each event declared itself are read by event ID, without error declarations', async () => {
  const { scripts, db } = recorder([[[{}, ['urn:x:1']]]]);
  assert.deepEqual(await db.declared(["urn:x:'1"]), [[{}, ['urn:x:1']]]);
  assert.match(scripts[0], /plant_id = 10 AND NOT is_declaration[^]*GROUP BY prefixes/);
  assert.doesNotMatch(scripts[0], /urn:x/);
});

test('a read over the limit says how many events there are and which options narrow it', async () => {
  const over = () => new Error('ERROR:  54000');
  const first = recorder([over(), 12256]);
  await assert.rejects(first.db.query({}), e => e.code === 'TooLarge' && /12256 events/.test(e.message) &&
    /at most 10000/.test(e.message) && /--ge-event-time/.test(e.message) && !/54000/.test(e.message));
  const filtered = recorder([over(), 12000]);
  await assert.rejects(filtered.db.query({ EQ_action: ['ADD'], GE_eventTime: '2026-12-01T00:00:00Z' }),
    /more than 10000 events match; this window has 12000 events/);
  assert.deepEqual(decoded(filtered.scripts[1]), ['"2026-12-01T00:00:00Z"']);
  const big = Object.assign(new Error('stdout'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
  await assert.rejects(recorder([big]).db.query({}), e => e.code === 'TooLarge' && /16 MiB/.test(e.message));
});

test('database faults keep their code and say no more than the state', async () => {
  for (const [text, code] of [['ERROR:  23505', 'Conflict'], ['ERROR:  42501', 'Unavailable'], ['ERROR:  22023', 'InvalidInput'],
    ['ERROR:  57014', 'Unavailable'], ['connection to server at 127.0.0.1 failed', 'Unavailable']]) {
    await assert.rejects(recorder([new Error(text)]).db.query({}), e => e.code === code && !/127\.0\.0\.1/.test(e.message));
  }
});

test('the event time window is checked before anything is read', () => {
  assert.deepEqual(eventWindow(), {});
  assert.throws(() => eventWindow('2026-12-02'), /ge-event-time/);
  assert.throws(() => eventWindow('2026-12-02T00:00:00Z', '2026-12-02T09:00:00+09:00'), /after --ge-event-time/);
  const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/epcis.cjs'), ...args], { encoding: 'utf8', timeout: 20000 });
  const r7 = path.join(root, 'kits/full/examples/epcis/r7.json');
  const r = cli('trace', '--file', r7, '--root', 'urn:x:1', '--around', 'urn:x:1');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /use it with --db/);
});

// ------------------------------------------------- which events a trace reads

const LOT = 'https://id.gs1.org/01/09520123456788/10/L1';
const PALLET = 'https://id.gs1.org/00/095201234567891235';
const serial = (n, form = 0) => ['https://id.gs1.org/01/09520123456788/21/' + n, 'urn:epc:id:sgtin:9520123.045678.' + n,
  'https://example.com/x/01/09520123456788/21/' + n + '?v=1'][form];
const event = (n, minute, body) => ({ eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  eventTime: '2026-12-01T00:' + String(minute).padStart(2, '0') + ':00Z', eventTimeZoneOffset: '+00:00', ...body });
const make = event(1, 1, { type: 'TransformationEvent', transformationID: 'urn:uuid:00000000-0000-4000-8000-0000000000aa',
  inputQuantityList: [{ epcClass: LOT, quantity: 2 }] });
const made = event(2, 2, { type: 'TransformationEvent', transformationID: make.transformationID, outputEPCList: [serial('A'), serial('B')] });
const pack = event(3, 3, { type: 'AggregationEvent', action: 'ADD', parentID: PALLET, childEPCs: [serial('A', 1)] });
const ship = event(4, 4, { type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', epcList: [PALLET] });
const wrong = event(5, 5, { type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', epcList: [serial('B', 2)] });
const right = event(6, 30, { type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', epcList: [serial('B')] });
const declared = { ...wrong, errorDeclaration: { declarationTime: '2026-12-01T00:31:00Z', reason: 'incorrect_data',
  correctiveEventIDs: [right.eventID] } };
const byClass = event(7, 7, { type: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping',
  quantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456788', quantity: 3 }] });
const otherLot = event(8, 8, { type: 'TransformationEvent', outputEPCList: ['https://id.gs1.org/01/09520123456788/21/Z'],
  inputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/L2', quantity: 1 }] });
const plantEvents = [make, made, pack, ship, wrong, declared, right, byClass, otherLot];

// The adapter's contract over an array, with small pages.
function memory(events, { limit = 10000, page = 2 } = {}) {
  const calls = { links: 0, events: 0 };
  const inWindow = ({ ge, lt } = {}) => events.filter(e => (!ge || e.eventTime >= ge) && (!lt || e.eventTime < lt));
  return { limit, calls,
    count: async window => inWindow(window).length,
    query: async filter => {
      const found = compile(filter)(events);
      if (found.length > limit) throw new ProfileError('postgres', found.length + ' events', 'TooLarge');
      return queryDocument([PINNED], found);
    },
    links: async (window, { after, until, size }) => {
      calls.links++;
      if (size > page) throw new ProfileError('postgres', 'the answer is too large', 'TooLarge');
      const all = inWindow(window), key = e => e.eventTime + e.eventID + Number(!!e.errorDeclaration);
      const rest = all.sort((a, b) => (key(a) < key(b) ? -1 : 1))
        .filter(e => !after || key(e) > after[0] + after[1] + Number(after[2]));
      assert.ok(!after || until === 'T0');
      return { until: 'T0', rows: rest.slice(0, size).map(e => [e.eventTime, !!e.errorDeclaration, e]) };
    },
    events: async ids => { calls.events++; return queryDocument([PINNED], events.filter(e => ids.includes(e.eventID))); } };
}
const result = (read, at) => limitedRead(trace(history(read.documents), at), read);
const ids = read => read.documents.flatMap(d => d.epcisBody.queryResults.resultsBody.eventList).map(e => e.eventID.slice(-1)).sort().join('');

test('--around follows processes, containers, corrections and other spellings, and gives the same trace', async () => {
  const db = memory(plantEvents);
  const all = result(await readForTrace(db, { root: LOT }), LOT);
  const read = await readForTrace(db, { root: LOT, around: LOT });
  assert.equal(ids(read), '12345567'); // everything except the unrelated lot of the same product
  const near = result(read, LOT);
  for (const key of ['shipments', 'shipped', 'produced', 'packaging', 'alerts', 'reviewRequired']) assert.deepEqual(near[key], all[key], key);
  assert.deepEqual(near.databaseRead, { eventsRead: 8, eventsInPlant: 9, around: LOT });
  assert.ok(db.calls.links >= 5);
  // Starting anywhere in the chain gives the same events.
  for (const start of [PALLET, serial('A', 2), serial('B', 1)]) {
    assert.equal(ids(await readForTrace(db, { root: start, around: start })), '12345567', start);
  }
  // The root is always read, also when --around names something else.
  assert.equal(ids(await readForTrace(db, { root: LOT, around: 'https://id.gs1.org/01/09520123456788/21/Z' })), '123455678');
});

test('--around finds an order and a correction in another spelling', async () => {
  const PO = 'https://example.com/po/', order = (n, action, bizTransaction, more) => event(n, n + 20, { type: 'TransactionEvent', action, bizTransactionList: [{ type: 'po', bizTransaction }], ...more });
  const old = { ...wrong, eventID: 'https://example.com/events/%ea%b0%80' }, fixed = { ...right, eventID: 'https://EXAMPLE.com/events/6' };
  const gone = { ...old, eventID: 'https://example.com/events/\uAC00', errorDeclaration: { declarationTime: '2026-12-01T00:31:00Z', reason: 'incorrect_data', correctiveEventIDs: ['https://example.com/events/6'] } };
  const db = memory([make, made, old, gone, { ...fixed, epcList: [serial('A')] }, order(21, 'ADD', PO + '%EA%B0%80', { epcList: [serial('B')] }), order(22, 'DELETE', PO + '\uAC00'), order(23, 'DELETE', PO + 'other')]);
  const read = await readForTrace(db, { root: serial('B'), around: serial('B') }), near = result(read, LOT), all = result(await readForTrace(db, { root: LOT }), LOT);
  for (const key of ['shipped', 'transactions', 'alerts']) assert.deepEqual(near[key], all[key], key);
  assert.deepEqual([near.shipped, near.transactions, near.databaseRead.eventsRead], [[serial('A')], [{ parent: PO + '%EA%B0%80', members: [] }], 7]);
});

test('a window that leaves events out is an alert, a window that holds everything is not', async () => {
  const db = memory(plantEvents);
  const late = result(await readForTrace(db, { root: LOT, window: { ge: '2026-12-01T00:04:00Z' } }), LOT);
  const alert = late.alerts.find(a => a.reason === 'WINDOW_LIMITED');
  assert.equal(alert.count, 3);
  assert.equal(alert.geEventTime, '2026-12-01T00:04:00Z');
  assert.equal(late.reviewRequired, true);
  const wide = result(await readForTrace(db, { root: LOT, window: { ge: '2026-01-01T00:00:00Z' } }), LOT);
  assert.equal(wide.alerts.some(a => a.reason === 'WINDOW_LIMITED'), false);
  assert.equal(wide.databaseRead.eventsOutsideWindow, 0);
  const both = result(await readForTrace(db, { root: LOT, around: LOT, window: { lt: '2026-12-01T00:04:00Z' } }), LOT);
  assert.equal(both.alerts.find(a => a.reason === 'WINDOW_LIMITED').count, 6);
});

test('a replacement outside the window is read, because the trace needs it', async () => {
  const read = await readForTrace(memory(plantEvents), { root: LOT, window: { ge: '2026-12-01T00:05:00Z', lt: '2026-12-01T00:06:00Z' } });
  assert.equal(ids(read), '556');
  assert.deepEqual(history(read.documents).unresolved, []);
});

test('an unknown identifier and a linked set over the limit are said plainly', async () => {
  const id = 'https://id.gs1.org/01/09520123456788/21/NONE';
  const none = result(await readForTrace(memory([otherLot]), { root: id, around: id }), id);
  assert.ok(none.alerts.some(a => a.reason === 'ROOT_NOT_OBSERVED'));
  await assert.rejects(readForTrace(memory(plantEvents, { limit: 5 }), { root: LOT, around: LOT }),
    e => e.code === 'TooLarge' && /8 of 9 events/.test(e.message) && /at most 5/.test(e.message) && /--ge-event-time/.test(e.message));
  await assert.rejects(readForTrace(memory(plantEvents, { limit: 5 }), { root: LOT }), /--around/);
});
