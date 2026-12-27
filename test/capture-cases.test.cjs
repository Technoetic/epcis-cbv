'use strict';

// The way into the database, without a server: what the command line sends for
// each document of scripts/capture-cases.cjs and what it says when PostgreSQL
// refuses. verify-epcis.cjs stores the same documents and reads them back.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const kit = (...name) => path.resolve(__dirname, '../kits/full', ...name);
const { database, REFUSALS } = require(kit('epcis/postgres.cjs'));
const { capture } = require(kit('epcis/input.cjs'));
const { validateDocument, envelope } = require(kit('epcis/validate.cjs'));
const { PINNED, CONTEXT, NAMES, TERMS, ProfileError } = require(kit('epcis/profile.cjs'));
const { compile } = require(kit('epcis/query.cjs'));
const { listen } = require(kit('epcis/http.cjs'));
const { taken, refused, unread } = require('../scripts/capture-cases.cjs');

const list = doc => doc.epcisBody.eventList;
const sql = ['03_epcis.sql', '03_epcis_capture.sql'].map(name => fs.readFileSync(kit('sql', name), 'utf8')).join('\n');
const DB = { db: 'postgresql://lab@127.0.0.1:5432/lab', plant: 10 };
const PLACE = 'eventList[0]';

// What psql prints with VERBOSITY=verbose. The first word depends on the server.
const printed = (state, message, { word = 'ERROR', place, more = '' } = {}) => word + ':  ' + state + ': ' + message + '\n' +
  (place ? 'DETAIL:  ' + place + '\n' : '') + more + 'CONTEXT:  PL/pgSQL function trace.capture_epcis(integer,jsonb,text) line 9 at RAISE\nLOCATION:  exec_stmt_raise, pl_exec.c:3911\n';
const refusing = (text, old = false) => database({ ...DB, transport: async script => {
  if (script.includes("to_regprocedure('trace.epcis_prefixes(jsonb)') IS NULL")) return old + '\n';
  throw new Error(text);
} });
const answering = stats => database({ ...DB, transport: async () => JSON.stringify(stats) });
const said = async (store, doc = taken.plain, policy) => capture(store, doc, policy).then(() => assert.fail('taken'), e => e);

test('the command line sends one address, one object of prefixes and the events as their author wrote them', async () => {
  for (const [name, doc] of Object.entries(taken)) {
    let sent;
    const before = JSON.stringify(doc);
    await capture({ capture: async d => { sent = d; return { inserted: 0, replayed: 0, declared: 0, errors: [] }; } }, doc);
    assert.equal(JSON.stringify(doc), before, name);
    assert.deepEqual(Object.keys(sent), ['@context', 'type', 'schemaVersion', 'creationDate', 'epcisBody'], name);
    assert.deepEqual([sent['@context'][0], sent.type, sent.schemaVersion], [PINNED, 'EPCISDocument', '2.0'], name);
    assert.ok(sent['@context'].length <= 2, name);
    assert.deepEqual(list(sent), list(doc), name);
    // The names in the events mean the same as before.
    const own = ({ [CONTEXT]: more, ...prefixes }) => ({ prefixes, types: more.types });
    assert.deepEqual(own(envelope(sent).ext), own(envelope(doc).ext), name);
    validateDocument(sent);
  }
  assert.ok(Object.keys(taken).length > 40);
});

test('an address that nobody reads is refused before anything is sent, with the way out', async () => {
  const store = { capture: async () => assert.fail('sent') };
  const e = await said(store, unread);
  assert.equal(e.code, 'Unsupported');
  assert.equal(e.path, '@context');
  assert.match(e.reason, /Declare the prefixes in the document itself/);
  assert.ok(!e.message.includes('https://example.com/context.jsonld'));
});

test('a field beside eventList is refused before anything is sent, because nobody could report it later', async () => {
  const sent = [], store = { capture: async d => { sent.push(d); return { inserted: 1, replayed: 0, declared: 0, errors: [] }; } };
  const having = (more, context = taken.plain['@context']) => ({ ...taken.plain, '@context': context, epcisBody: { ...taken.plain.epcisBody, ...more } });
  const others = list(taken['one lot on two lines']);
  for (const [doc, place, words] of [
    [having({ moreEvents: others }), 'epcisBody.moreEvents', /^a field beside eventList\. .*Move the events into eventList, or remove the field$/],
    [having({ 'ext:moreEvents': others }, taken['own fields: in ilmd']['@context']), 'epcisBody.ext:moreEvents', /^a field beside/],
    [having({ note: null, moreEvents: others }), 'epcisBody.note', /^one of 2 fields beside/],
    [having({ 'two words': 1 }), 'epcisBody', /^a field beside/],
  ]) for (const [policy, cbv] of [['rollback'], ['proceed'], ['rollback', 'compatible']]) {
    const e = await capture(store, doc, policy, cbv).then(() => assert.fail('taken'), x => x);
    assert.deepEqual([e.code, e.path], ['Unsupported', place]);
    assert.match(e.reason, words);
  }
  assert.equal(sent.length, 0);
  // The head of a document says nothing about goods, and is left out as before.
  await capture(store, taken['the head of a document']);
  assert.equal(sent.length, 1);
});

test('a field that repeats its address in full is stored with its type alone, which the SQL takes', async () => {
  const EXT = { ext: 'https://example.com/vocab/' }, own = taken['context: the type of a field'];
  for (const [entry, stored] of [
    [{ '@id': EXT.ext + 'when', '@type': 'xsd:date' }, { 'ext:when': { '@type': 'xsd:date' } }],
    [{ '@id': 'ext:when', '@type': 'xsd:date' }, { 'ext:when': { '@id': 'ext:when', '@type': 'xsd:date' } }],
    [EXT.ext + 'when', {}],
  ]) {
    let sent;
    await capture({ capture: async d => { sent = d; return { inserted: 1, replayed: 0, declared: 0, errors: [] }; } },
      { ...own, '@context': [PINNED, { ...EXT, 'ext:when': entry }] });
    assert.deepEqual(sent['@context'], [PINNED, { ...EXT, ...stored }]);
  }
});

test('every fixed refusal of the SQL has its advice here, word for word', () => {
  const raised = [...sql.matchAll(/RAISE EXCEPTION '([^']+)'[^;]*?HINT = '((?:[^']|'')+)'/g)].filter(([, message]) => !message.includes('%'));
  assert.deepEqual(Object.fromEntries(raised.map(([, message, hint]) => [message, hint.replaceAll("''", "'")])), REFUSALS);
  // What verify-epcis.cjs provokes on a server is among them.
  for (const [name, [, , , reason]] of Object.entries(refused)) assert.equal(Object.keys(REFUSALS).filter(m => reason.test(m)).length, 1, name);
});

test('the SQL knows the terms and the names that the reader knows', () => {
  const lists = [...sql.matchAll(/WHEN '(\w+)' THEN '([a-z_ ]+)'\n/g)];
  assert.deepEqual(lists.map(x => x[1]), ['BizStep', 'Disp', 'BTT', 'SDT', 'ER']);
  for (const [, kind, terms] of lists) assert.deepEqual(terms.split(' ').sort(), [...TERMS[kind]].sort(), kind);
  const names = /names constant text := '([^']+)'/.exec(sql)[1].split(' ');
  assert.deepEqual(names, [...NAMES]);
  // A context may give none of them another meaning, neither here nor there.
  for (const name of names) {
    assert.throws(() => envelope({ ...taken.plain, '@context': [PINNED, { [name]: 'https://example.com/x/' }] }), ProfileError, name);
  }
});

test('a refusal names the event, the reason and what to do, in any language of the server', async () => {
  const message = 'EPCIS eventID reused with different body or namespace';
  for (const word of ['ERROR', '오류', 'FEHLER', 'psql:<stdin>:9: ERROR']) {
    const e = await said(refusing(printed('23505', message, { word, place: PLACE })));
    assert.equal(e.code, 'Conflict', word);
    assert.equal(e.message, 'postgres — statement rejected (23505). ' + PLACE + ': ' + message + '. ' + REFUSALS[message], word);
  }
  const missing = await said(refusing(printed('23503', 'Missing corrective event', { place: 'eventList[12]' })));
  assert.equal(missing.code, 'InvalidInput');
  assert.match(missing.reason, /^statement rejected \(23503\)\. eventList\[12\]: Missing corrective event\. .*Capture the replacement first/);
  // Without a message, as psql prints it with VERBOSITY=sqlstate.
  assert.equal((await said(refusing('ERROR:  23505\n'))).message, 'postgres — statement rejected (23505)');
});

test('a message that is not ours is not passed on', async () => {
  const secret = 'https://id.gs1.org/01/09520123456788/21/SECRET';
  for (const [state, text] of [['23505', 'duplicate key value violates unique constraint "' + secret + '"'], ['22P02', 'invalid input syntax: "' + secret + '"'],
    ['22023', 'EPCIS eventID reused with different body or namespace ' + secret], ['23503', 'Missing corrective event: ' + secret]]) {
    const e = await said(refusing(printed(state, text, { place: 'eventList[0] ' + secret, more: 'HINT:  ' + secret + '\n' })));
    assert.ok(!(e.message + JSON.stringify(e)).includes('SECRET'), state);
    assert.match(e.message, new RegExp('statement rejected \\(' + state + '\\)'));
  }
  // A line of the data that looks like the first line does not count either.
  const e = await said(refusing(printed('22023', 'x', { more: 'DETAIL:  ' + secret + '\nQUERY:  ERROR:  23505: Missing corrective event\n' })));
  assert.match(e.message, /\(22023\)\. A check of the database refuses what this tool reads/);
});

test('a database of an older version says so', async () => {
  const e = await said(refusing(printed('22023', 'Unsupported namespace dictionary'), true));
  assert.equal(e.code, 'Unavailable');
  assert.match(e.message, /older than this version.*from_0_3_0\.sql/);
  // Its other refusals keep their reason.
  const conflict = await said(refusing(printed('23505', 'Cannot replace an error declaration'), true));
  assert.equal(conflict.code, 'Conflict');
  assert.match(conflict.message, /already withdrawn by another declaration/);
  const old = await capture(answering({ inserted: 0, replayed: 0, declared: 0, rejected: 1, errors: [{ index: 0, sqlstate: '22023' }] }), taken.plain, 'proceed');
  assert.match(old.errors[0].reason, /older than this version/);
});

test('with proceed each refused event has its reason', async () => {
  const [event] = list(taken.plain);
  const doc = { ...taken.plain, epcisBody: { eventList: [{ ...event, action: 'MOVE' }, event, { ...event, bizStep: 'shipping' }] } };
  const message = 'EPCIS eventID reused with different body or namespace';
  const stats = await capture(answering({ inserted: 1, replayed: 0, declared: 0, rejected: 1, errors: [{ index: 1, sqlstate: '23505', message }] }), doc, 'proceed');
  assert.deepEqual([stats.inserted, stats.rejected], [1, 2]);
  assert.deepEqual(stats.errors.map(e => e.index), [0, 2]);
  assert.ok(stats.errors[0].path && stats.errors[0].reason);
  assert.deepEqual(stats.errors[1], { index: 2, sqlstate: '23505', reason: message + '. ' + REFUSALS[message] });
  const other = await capture(answering({ inserted: 0, replayed: 0, declared: 0, rejected: 1, errors: [{ index: 0, sqlstate: '23505', message: 'Key (id)=(SECRET) exists' }] }), taken.plain, 'proceed');
  assert.deepEqual(other.errors, [{ index: 0, sqlstate: '23505' }]);
});

test('an identifier with a prefix and its full address are the same in a query', () => {
  const event = { ...list(taken.plain)[0], epcList: ['ext:1001'], readPoint: { id: 'https://example.com/vocab/dock1' } };
  const ext = { ext: 'https://example.com/vocab/' };
  for (const query of [{ MATCH_epc: ['ext:1001'] }, { MATCH_epc: ['https://example.com/vocab/1001'] }, { EQ_readPoint: ['ext:dock1'] }]) {
    assert.equal(compile(query, ext)([event]).length, 1, JSON.stringify(query));
  }
  assert.equal(compile({ MATCH_epc: ['https://example.com/vocab/1001'] }, { ext: 'https://example.org/' })([event]).length, 0);
  assert.equal(compile({ MATCH_epc: ['https://example.com/vocab/1001'] })([event]).length, 0);
});

test('the HTTP service names the reason of the database and nothing of the document', async t => {
  const store = refusing(printed('23505', 'Extension namespace collision'));
  store.ready = async () => {};
  const key = 'w'.repeat(40), server = await listen(store, { token: key, readToken: 'r'.repeat(40) });
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const port = server.address().port;
  const request = (method, target, body) => new Promise((resolve, reject) => {
    const data = body && JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false,
      headers: { Authorization: 'Bearer ' + key, ...(data && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }) } }, res => {
      let text = '';
      res.on('data', d => { text += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: text && JSON.parse(text) }));
    });
    req.on('error', reject).end(data);
  });
  const doc = taken.plain, [event] = list(doc);
  const one = await request('POST', '/events', { '@context': doc['@context'], ...event });
  assert.equal(one.status, 409);
  assert.match(one.data.detail, /Extension namespace collision\. .*use another prefix in this document/);
  const job = await request('POST', '/capture', doc);
  let state;
  do state = await request('GET', new URL(job.headers.location).pathname); while (state.data.running);
  assert.equal(state.data.success, false);
  assert.equal(state.data.errors[0].status, 409);
  assert.match(state.data.errors[0].detail, /Extension namespace collision\. .*use another prefix in this document/);
  assert.ok(!JSON.stringify([one.data, state.data]).includes(event.epcList[0]));
});
