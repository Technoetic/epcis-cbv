'use strict';

// The rules of the HTTP service, over a store in memory. scripts/verify-epcis.cjs
// checks the same service against PostgreSQL; the status codes follow the
// OpenAPI file of EPCIS 2.0 and RFC 9110.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const kit = name => require(path.resolve(__dirname, '../kits/full/epcis', name));
const { listen } = kit('http.cjs');
const { compile, queryDocument } = kit('query.cjs');
const { PINNED, ProfileError } = kit('profile.cjs');

const WRITER = 'w'.repeat(40), READER = 'r'.repeat(40);
const event = n => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  eventTime: '2026-12-01T00:00:0' + (n % 10) + 'Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
  epcList: ['https://id.gs1.org/01/09520123456788/21/' + n] });
const document = (...events) => ({ '@context': PINNED, type: 'EPCISDocument', schemaVersion: '2.0',
  creationDate: '2026-12-01T00:00:00Z', epcisBody: { eventList: events } });

function memoryStore(events = []) {
  return {
    events, readyWith: null, before: async () => {},
    async ready(options) { this.readyWith = options; },
    async query(filter) {
      await this.before('query');
      return queryDocument([PINNED], compile(filter)(events));
    },
    async capture(doc) {
      await this.before('capture');
      let inserted = 0, replayed = 0;
      for (const ev of doc.epcisBody.eventList) {
        const known = events.find(e => e.eventID === ev.eventID);
        if (known && JSON.stringify(known) !== JSON.stringify(ev)) throw new ProfileError('postgres', 'statement rejected (23505)', 'Conflict');
        if (known) replayed++;
        else { events.push(ev); inserted++; }
      }
      return { inserted, replayed, declared: 0, errors: [] };
    },
  };
}

async function service(t, store = memoryStore([1, 2, 3, 4, 5, 6, 7].map(event)), options = {}) {
  const clock = { now: Date.parse('2026-12-01T12:00:00Z') };
  const server = await listen(store, { token: WRITER, readToken: READER, now: () => clock.now, ...options });
  t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  // node:http, because fetch rewrites some of the addresses and headers tested here.
  const request = (target, { key = WRITER, body, raw, method = body || raw ? 'POST' : 'GET', headers = {}, chunked = false } = {}) =>
    new Promise((resolve, reject) => {
      const data = raw ?? (body && JSON.stringify(body));
      const req = http.request(base, { method, path: target.replace(base, ''), agent: false, headers: {
        ...(key && { Authorization: 'Bearer ' + key }), ...(data && { 'Content-Type': 'application/json' }),
        ...(data && !chunked && { 'Content-Length': Buffer.byteLength(data) }), ...headers } }, res => {
        const parts = [];
        res.on('data', d => parts.push(d));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          resolve({ status: res.statusCode, headers: res.headers, data: text && JSON.parse(text) });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  const status = async (...args) => (await request(...args)).status;
  return { store, clock, base, request, status, server };
}
const ids = r => r.data.epcisBody.queryResults.resultsBody.eventList.map(e => Number(e.eventID.slice(-12)));
const next = r => /<([^>]+)>; rel="next"/.exec(r.headers.link)?.[1];
const until = async test => { for (let i = 0; i < 500; i++) { const v = await test(); if (v) return v; await new Promise(r => setTimeout(r, 2)); } throw Error('timeout'); };

test('it starts only with strong, separate tokens and a store that may write', async () => {
  const store = memoryStore();
  for (const options of [{}, { token: 'short' }, { token: 'w'.repeat(31) }, { token: 'w'.repeat(39) + ' ' },
    { token: WRITER, readToken: WRITER }, { token: WRITER, readToken: '' }, { token: WRITER, port: 70000 }, { token: WRITER, cbv: 'x' }]) {
    await assert.rejects(listen(store, options), ProfileError);
  }
  assert.equal(store.readyWith, null);
});

test('every request needs a token, and the reader can only read events', async t => {
  const { store, request, status } = await service(t);
  assert.deepEqual(store.readyWith, { write: true });
  for (const key of [null, 'x'.repeat(40), WRITER.slice(1), WRITER + 'w', '']) {
    const r = await request('/events', { key });
    assert.equal(r.status, 401);
    assert.equal(r.headers['www-authenticate'], 'Bearer');
    assert.equal(r.headers['content-type'], 'application/problem+json');
  }
  assert.equal(await status('/events', { key: null, headers: { Authorization: WRITER } }), 401);
  assert.equal(await status('/events', { key: null, headers: { Authorization: 'Basic ' + WRITER } }), 401);
  assert.equal(await status('/nowhere', { key: null }), 401); // an outsider learns nothing about the paths
  assert.equal(await status('/events', { key: READER }), 200);
  assert.equal(await status('/events/' + encodeURIComponent(event(1).eventID), { key: READER }), 200);
  for (const [target, options] of [['/events', { body: event(9) }], ['/capture', { body: document(event(9)) }], ['/queries', {}],
    ['/queries', { body: { name: 'a', query: {} } }], ['/eventsx', {}], ['/', { method: 'OPTIONS' }], ['/queries/a', { method: 'DELETE' }]]) {
    assert.equal(await status(target, { key: READER, ...options }), 403, target);
  }
  assert.equal(store.events.length, 7);
});

test('answers carry versions, must not be stored and are not sniffed', async t => {
  const { request } = await service(t);
  for (const r of [await request('/events'), await request('/none'), await request('/events', { method: 'OPTIONS' })]) {
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['gs1-epcis-version'], '2.0.1');
    assert.equal(r.headers['gs1-cbv-version'], '2.0.0');
  }
});

test('OPTIONS tells each role what it may do and the capture limits', async t => {
  const { request } = await service(t);
  const writer = await request('/events', { method: 'OPTIONS' });
  assert.equal(writer.status, 204);
  assert.equal(writer.headers.allow, 'GET, POST, OPTIONS');
  assert.equal(writer.headers['gs1-epcis-capture-limit'], '1000');
  assert.equal(writer.headers['gs1-epcis-capture-file-size-limit'], String(4 * 1024 * 1024));
  const reader = await request('/events', { method: 'OPTIONS', key: READER });
  assert.equal(reader.headers.allow, 'GET, OPTIONS');
  assert.equal(reader.headers['gs1-epcis-capture-limit'], undefined);
});

test('unknown paths are 404, known paths with another method are 405 with Allow', async t => {
  const { request, status } = await service(t);
  for (const target of ['/x', '/events/a/b', '/capture/XYZ', '/queries/bad%20name', '/capture/00000000-0000-4000-8000-000000000000',
    '/queries/none', '/queries/none/events', '/events/urn:uuid:none']) assert.equal(await status(target), 404, target);
  for (const [target, method, allow] of [['/events', 'DELETE', 'GET, POST, OPTIONS'], ['/capture', 'GET', 'POST, OPTIONS'],
    ['/queries', 'PUT', 'GET, POST, OPTIONS'], ['/queries/a', 'POST', 'GET, DELETE, OPTIONS'], ['/events/x', 'POST', 'GET, OPTIONS']]) {
    const r = await request(target, { method });
    assert.equal(r.status, 405, target);
    assert.equal(r.headers.allow, allow);
  }
});

test('addresses that are too long or ambiguous are refused', async t => {
  const { status } = await service(t);
  assert.equal(await status('/events?EQ_eventID=' + 'x'.repeat(8192)), 414);
  for (const target of ['//example.com/events', '/events#x', '/events\\x', '/events/%zz', '/events?perPage=1&perPage=2',
    '/events?EQ_action=ADD&EQ_action=DELETE', '/events?unknown=1', '/events?GE_eventTime=yesterday', '/queries?x=1']) {
    assert.equal(await status(target), 400, target);
  }
});

test('only JSON in the supported versions is spoken', async t => {
  const { status } = await service(t);
  for (const headers of [{ Accept: 'application/xml' }, { Accept: 'text/html, application/xhtml+xml' }, { 'GS1-EPCIS-Version': '1.2' },
    { 'GS1-CBV-Version': '1.2' }, { 'GS1-EPC-Format': 'Always_EPC_URN' }]) assert.equal(await status('/events', { headers }), 406, JSON.stringify(headers));
  for (const headers of [{ Accept: 'text/html, */*;q=0.1' }, { Accept: 'application/json; q=1' }, { 'GS1-EPCIS-Version': '2.0' },
    { 'GS1-EPC-Format': 'No_Preference' }]) assert.equal(await status('/events', { headers }), 200, JSON.stringify(headers));
  for (const headers of [{ 'Content-Type': 'text/xml' }, { 'Content-Type': 'application/json; charset=latin1' }, { 'Content-Type': '' },
    { 'Content-Encoding': 'gzip' }]) assert.equal(await status('/events', { body: event(9), headers }), 415, JSON.stringify(headers));
  assert.equal(await status('/events', { raw: '{"a":1,"a":2}' }), 400);
  assert.equal(await status('/events', { raw: '[]' }), 400);
  assert.equal(await status('/events', { raw: '{' }), 400);
});

test('a body over 4 MiB is refused with and without a stated length', async t => {
  const { store, status, base } = await service(t);
  const raw = JSON.stringify({ value: 'a'.repeat(4 * 1024 * 1024) });
  // The body is never finished: the answer must come before it has been read.
  const unfinished = (headers, part) => new Promise((resolve, reject) => {
    const req = http.request(base + '/capture', { method: 'POST', headers: { Authorization: 'Bearer ' + WRITER,
      'Content-Type': 'application/json', Connection: 'keep-alive', ...headers } }, res => { resolve(res.statusCode); req.destroy(); });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(Error('no answer')));
    if (part) req.write(part); else req.flushHeaders();
  });
  assert.equal(await unfinished({ 'Content-Length': 4 * 1024 * 1024 + 1 }), 413);
  assert.equal(await unfinished({ 'Transfer-Encoding': 'chunked' }, raw), 413);
  for (const headers of [{ Connection: 'keep-alive' }, { Connection: 'close' }]) {
    assert.equal(await status('/capture', { raw, headers }), 413);
    assert.equal(await status('/capture', { raw, chunked: true, headers: { ...headers, 'Transfer-Encoding': 'chunked' } }), 413);
  }
  assert.equal(await status('/capture', { body: document(...Array.from({ length: 1001 }, (_, i) => event(i + 100))) }), 413);
  assert.equal(store.events.length, 7);
});

test('an early answer reaches a client that is still sending and then closes the connection', async t => {
  const { store, request, status } = await service(t);
  const raw = Buffer.alloc(6 * 1024 * 1024, 32); // far more than a socket buffers
  for (const [expected, target, options] of [[413, '/capture', {}], [401, '/capture', { key: null }], [403, '/capture', { key: READER }],
    [404, '/nowhere', {}], [405, '/capture', { method: 'PUT' }], [400, '/capture?x=1', {}], [406, '/capture', { headers: { Accept: 'text/html' } }],
    [415, '/capture', { raw: raw.subarray(0, 3 * 1024 * 1024), headers: { 'Content-Type': 'text/xml' } }]]) {
    for (let i = 0; i < 3; i++) { // the helper sends Connection: close
      const r = await request(target, { raw, ...options });
      assert.deepEqual([r.status, r.data.status], [expected, expected], target);
    }
  }
  assert.equal(await status('/events'), 200);
  assert.equal(store.events.length, 7);
});

test('a refused body that does not end is cut off after a time and an amount', async t => {
  const { base, server, status } = await service(t);
  const head = (line, connection) => 'POST /capture HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ' + WRITER +
    '\r\nContent-Type: application/json\r\nConnection: ' + connection + '\r\n' + line + '\r\n\r\n';
  const talk = (text, feed) => new Promise(resolve => {
    const start = performance.now(), socket = net.connect(Number(new URL(base).port), '127.0.0.1');
    let answer = '', answered, sent = 0;
    const push = () => { while (feed && !socket.destroyed && socket.write(feed)) sent += feed.length; };
    socket.on('connect', () => { socket.write(text); push(); });
    socket.on('drain', () => { sent += feed ? feed.length : 0; push(); });
    socket.on('data', d => { answered ??= performance.now() - start; answer += d; });
    socket.on('error', () => {}); // the cut itself
    socket.on('close', () => resolve({ answer, answered, sent, ended: performance.now() - start }));
  });
  server.requestTimeout = 600;
  for (const connection of ['close', 'keep-alive']) {
    const silent = await talk(head('Content-Length: 5000000', connection));
    assert.match(silent.answer, /^HTTP\/1\.1 413 [^]*"status":413\}$/);
    assert.ok(silent.ended - silent.answered > 300, 'the answer waited for the body: ' + silent.answered);
    assert.ok(silent.ended < 5000, 'closed after ' + silent.ended);
  }
  server.requestTimeout = 60000;
  const chunk = Buffer.concat([Buffer.from('100000\r\n'), Buffer.alloc(1024 * 1024, 32), Buffer.from('\r\n')]);
  const endless = await talk(head('Transfer-Encoding: chunked', 'close'), chunk);
  assert.ok(endless.ended < 30000, 'never cut off');
  assert.ok(endless.sent > 60 * 1024 * 1024 && endless.sent < 100 * 1024 * 1024, 'read ' + endless.sent);
  assert.equal(await status('/events'), 200);
});

test('a client that leaves before the answer leaves nothing behind', async t => {
  const { base, server, status } = await service(t);
  const waiting = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
  const before = waiting();
  const gone = new Promise(resolve => server.once('connection', socket => socket.on('close', resolve)));
  const socket = net.connect(Number(new URL(base).port), '127.0.0.1');
  socket.write('POST /capture HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ' + WRITER +
    '\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\nabc');
  await new Promise(resolve => server.once('request', resolve));
  socket.destroy();
  await gone;
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
  assert.equal(waiting(), before); // no timer for a body that cannot come any more
  assert.equal(await status('/events'), 200);
});

test('one event is created once, a changed one under the same ID is a conflict', async t => {
  const { store, request, status, base } = await service(t);
  const body = { '@context': PINNED, ...event(9) };
  const made = await request('/events', { body });
  assert.equal(made.status, 201);
  assert.equal(made.headers.location, base + '/events/' + encodeURIComponent(body.eventID));
  assert.deepEqual(ids(await request(made.headers.location)), [9]);
  assert.equal(await status('/events', { body }), 201);
  assert.equal(await status('/events', { body: { ...body, action: 'ADD' } }), 409);
  assert.equal(await status('/events', { body: { ...body, eventID: 'urn:uuid:x', eventTime: 'now' } }), 400);
  assert.equal(await status('/events?x=1', { body }), 400);
  assert.equal(store.events.length, 8);
});

test('a job names a field beside eventList that would be left out, and stores nothing', async t => {
  const { store, request } = await service(t, memoryStore([]));
  const body = document(event(7));
  for (const [more, headers, success] of [[{ moreEvents: [event(8)] }, {}, false], [{ moreEvents: [event(8)] }, { 'GS1-Capture-Error-Behaviour': 'proceed' }, false], [{}, {}, true]]) {
    const { headers: { location } } = await request('/capture', { body: { ...body, epcisBody: { ...body.epcisBody, ...more } }, headers });
    const job = await until(async () => { const j = (await request(location)).data; return !j.running && j; });
    assert.deepEqual([job.success, job.errors.length, store.events.length], [success, success ? 0 : 1, success ? 1 : 0]);
    if (success) continue;
    assert.equal(job.errors[0].status, 400);
    assert.match(job.errors[0].detail, /epcisBody\.moreEvents.*beside eventList.*Move the events into eventList/);
  }
});

test('a capture job reports what happened and is forgotten after 15 minutes', async t => {
  const { request, status, clock } = await service(t);
  const run = async (body, headers) => {
    const r = await request('/capture', { body, headers });
    assert.equal(r.status, 202);
    const job = await until(async () => { const j = (await request(r.headers.location)).data; return !j.running && j; });
    return { ...job, location: r.headers.location };
  };
  const good = await run(document(event(7), event(8)));
  assert.equal(good.success, true);
  assert.equal(good.captureErrorBehaviour, 'rollback');
  assert.deepEqual(good.counts, { inserted: 1, replayed: 1, declared: 0, rejected: 0 });
  const mixed = document(event(20), { ...event(21), action: 'MOVE' });
  const stopped = await run(mixed);
  assert.equal(stopped.success, false);
  assert.equal(stopped.errors[0].status, 400);
  const partial = await run(mixed, { 'GS1-Capture-Error-Behaviour': 'proceed' });
  assert.deepEqual(partial.counts, { inserted: 1, replayed: 0, declared: 0, rejected: 1 });
  assert.match(partial.errors[0].detail, /eventList\[1\]/);
  assert.equal(await status('/capture', { body: mixed, headers: { 'GS1-Capture-Error-Behaviour': 'maybe' } }), 400);
  clock.now += 899999;
  assert.equal(await status(partial.location), 200);
  clock.now += 1;
  assert.equal(await status(partial.location), 404);
});

test('pages come from one snapshot, belong to one role and address, and expire', async t => {
  const { store, request, status, clock, base } = await service(t);
  assert.equal(next(await request('/events?perPage=7')), undefined);
  assert.equal(next(await request('/events')), undefined);
  const first = await request('/events?perPage=3');
  assert.deepEqual(ids(first), [1, 2, 3]);
  assert.equal(first.headers['gs1-next-page-token-expires'], '2026-12-01T12:01:00.000Z');
  store.events.push(event(8)); // arrives between two pages
  const second = await request(next(first));
  assert.deepEqual(ids(second), [4, 5, 6]);
  assert.deepEqual((await request(next(first))).data, second.data);
  const last = await request(next(second));
  assert.deepEqual(ids(last), [7]);
  assert.equal(next(last), undefined);
  assert.equal(last.headers['gs1-next-page-token-expires'], undefined);
  assert.equal(await status(next(first), { key: READER }), 400);
  const token = next(first).split('nextPageToken=')[1];
  for (const query of ['nextPageToken=' + token + '&perPage=3', 'nextPageToken=' + token.replace(/\.3$/, '.4'),
    'nextPageToken=' + token.replace(/\.3$/, '.9'), 'nextPageToken=' + token.replace(/\.3$/, '.0'), 'nextPageToken=x']) {
    assert.equal(await status(base + '/events?' + query), 400, query);
  }
  for (const size of ['0', '1001', '-1', '3.5', 'all', '']) assert.equal(await status('/events?perPage=' + size), 400, size);
  clock.now += 59999;
  assert.equal(await status(next(first)), 200);
  clock.now += 1;
  const late = await request(next(first));
  assert.equal(late.status, 400);
  assert.match(late.data.detail, /expired page token/);
});

test('a named query is stored, run, paged and removed with its pages', async t => {
  const { request, status, base } = await service(t);
  const named = { name: 'seen', query: { EQ_action: ['OBSERVE'] } };
  const made = await request('/queries', { body: named });
  assert.equal(made.status, 201);
  assert.equal(made.headers.location, base + '/queries/seen');
  assert.equal(await status('/queries', { body: named }), 409);
  for (const body of [{ name: 'a b', query: {} }, { name: 'a' }, { name: 'a', query: {}, more: 1 }, { name: 'a', query: { nothing: [1] } }]) {
    assert.equal(await status('/queries', { body }), 400, JSON.stringify(body));
  }
  assert.equal(await status('/queries', { body: { name: 'a', query: { EQ_eventID: ['urn:x:' + 'a'.repeat(33000)] } } }), 413);
  assert.deepEqual((await request('/queries')).data, [named]);
  assert.deepEqual((await request('/queries/seen')).data, named);
  const page = await request('/queries/seen/events?perPage=5');
  assert.deepEqual(ids(page), [1, 2, 3, 4, 5]);
  assert.equal(await status('/queries/seen/events?EQ_action=ADD'), 400);
  assert.equal(await status(next(page).replace('/queries/seen/events', '/events')), 400); // another address
  assert.equal(await status('/queries/seen', { method: 'DELETE' }), 204);
  assert.equal(await status('/queries/seen'), 404);
  assert.equal(await status('/queries', { body: named }), 201);
  assert.equal(await status(next(page)), 400);
});

test('it refuses work over its capacity and recovers', async t => {
  const store = memoryStore([1, 2].map(event));
  const { request, status, clock } = await service(t, store);
  let open;
  const gate = new Promise(resolve => { open = resolve; });
  let waiting = 0;
  store.before = async () => { waiting++; await gate; };
  const held = Array.from({ length: 8 }, () => status('/events'));
  await until(() => waiting === 8);
  assert.equal(await status('/events'), 503);
  open();
  assert.deepEqual(await Promise.all(held), Array(8).fill(200));

  let release;
  const slow = new Promise(resolve => { release = resolve; });
  store.before = async what => { if (what === 'capture') await slow; };
  const jobs = [];
  for (let i = 0; i < 4; i++) jobs.push(await request('/capture', { body: document(event(30 + i)) }));
  assert.deepEqual(jobs.map(j => j.status), Array(4).fill(202));
  assert.equal((await request(jobs[0].headers.location)).data.running, true);
  assert.equal(await status('/capture', { body: document(event(40)) }), 503);
  release();
  await until(async () => !(await request(jobs[3].headers.location)).data.running);
  assert.equal(await status('/capture', { body: document(event(40)) }), 202);

  for (let i = 0; i < 64; i++) assert.equal(await status('/events?perPage=1'), 200);
  assert.equal(await status('/events?perPage=1'), 503);
  assert.equal(await status('/events?perPage=1000'), 200); // needs no page
  clock.now += 60000;
  assert.equal(await status('/events?perPage=1'), 200);
});

test('a store that fails gives the matching status and no internal text', async t => {
  const store = memoryStore();
  const { request } = await service(t, store);
  for (const [error, status] of [[new ProfileError('postgres', 'x', 'TooLarge'), 413], [new ProfileError('postgres', 'x', 'Conflict'), 409],
    [new ProfileError('postgres', 'x', 'Unavailable'), 503], [new ProfileError('query', 'x'), 400], [new Error('secret path'), 500]]) {
    store.before = async () => { throw error; };
    const r = await request('/events');
    assert.equal(r.status, status);
    assert.equal(r.data.status, status);
    assert.doesNotMatch(JSON.stringify(r.data), /secret/);
  }
});
