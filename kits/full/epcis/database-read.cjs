'use strict';

// Which events of a plant a trace has to read.
//
// Without options a trace reads the whole plant. An event time window reads
// less and can cut the history, so the answer carries an alert. --around reads
// only events that are linked to an identifier: they name it, or share a
// process, a container, a lot or a transaction with an event that does, step
// by step until nothing new appears. The links are read with the same
// identifier rules as the trace itself, so a second spelling is not missed.
const { check, uri, ProfileError } = require('./profile.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { things, processID, lotNumbers } = require('./joins.cjs');

const MAX_LINKS = 1000000;
const HINT = 'Choose a shorter window with --ge-event-time and --lt-event-time';

// Every key under which an event can be found again. An item number without a
// lot or serial is found only by events that name it as such: a shipment of
// "this product" may contain the affected lot, but all lots of the product
// are not linked to each other.
function keysOf(ev) {
  const names = new Set(), items = new Set();
  const add = id => {
    const d = describe(id);
    names.add(d.key);
    if (d.lot) names.add(d.lot);
    if (d.item) items.add(d.item);
  };
  if (ev.parentID) add(ev.parentID);
  for (const role of ['epc', 'child', 'input', 'output']) {
    for (const x of things(ev, role)) {
      add(x.id);
      const { item } = describe(x.id);
      if (item) for (const number of lotNumbers(ev)) names.add(keyOf(item + '/10/' + encodeURIComponent(number)));
    }
  }
  if (ev.transformationID) names.add(processID(ev));
  if (ev.type === 'TransactionEvent') for (const t of ev.bizTransactionList || []) names.add('transaction:' + t.bizTransaction);
  names.add('event:' + ev.eventID);
  for (const id of ev.errorDeclaration?.correctiveEventIDs || []) names.add('event:' + id);
  return { names, items };
}

// Halve the request until the answer fits. One event always fits: a captured
// document is smaller than the largest answer.
async function smaller(size, request) {
  for (let n = size; ; n = Math.ceil(n / 2)) {
    try { return { n, answer: await request(n) }; }
    catch (e) { if (e.code !== 'TooLarge' || n === 1) throw e; }
  }
}

async function linked(db, window, seeds) {
  const index = new Map(), found = new Set(), queue = [];
  const events = new Map();
  let rows = 0, after = null, until = null, size = 5000;
  for (;;) {
    const page = await smaller(size, n => db.links(window, { after, until, size: n }));
    size = page.n;
    until = page.answer.until;
    for (const [, , ev] of page.answer.rows) {
      const keys = keysOf(ev), known = events.get(ev.eventID);
      if (known) known.rows++;
      else events.set(ev.eventID, { rows: 1, items: new Set(), names: new Set() });
      const entry = events.get(ev.eventID);
      for (const k of keys.items) entry.items.add(k);
      for (const k of keys.names) {
        if (entry.names.has(k)) continue;
        entry.names.add(k);
        if (!index.has(k)) index.set(k, []);
        index.get(k).push(ev.eventID);
      }
    }
    rows += page.answer.rows.length;
    check(rows <= MAX_LINKS, 'around', 'the window has more than ' + MAX_LINKS + ' events. ' + HINT, 'TooLarge');
    if (page.answer.rows.length < size) break;
    const [at, declaration, last] = page.answer.rows.at(-1);
    after = [at, last.eventID, declaration];
  }
  const seen = new Set();
  const visit = key => { if (!seen.has(key)) { seen.add(key); queue.push(key); } };
  for (const id of seeds) {
    const d = describe(id);
    for (const key of [d.key, d.lot, d.item]) if (key) visit(key);
  }
  let wanted = 0;
  for (const key of queue) {
    for (const id of index.get(key) || []) {
      if (found.has(id)) continue;
      found.add(id);
      const entry = events.get(id);
      wanted += entry.rows;
      for (const k of [...entry.names, ...entry.items]) visit(k);
    }
  }
  return { ids: [...found], wanted, rows };
}

async function byID(db, ids) {
  const documents = [];
  for (let i = 0, size = 500; i < ids.length; i += size) {
    const part = await smaller(size, n => db.events(ids.slice(i, i + n)));
    size = part.n;
    documents.push(part.answer);
  }
  return documents;
}

const eventsOf = doc => doc.epcisBody.queryResults.resultsBody.eventList;

// A declaration in the window can name a replacement outside it. Without the
// replacement no trace is possible, so read it as well.
async function replacements(db, documents) {
  const known = new Set(documents.flatMap(eventsOf).map(e => e.eventID)), asked = new Set();
  const out = [...documents];
  for (let level = documents; level.length;) {
    const missing = [...new Set(level.flatMap(eventsOf).flatMap(e => e.errorDeclaration?.correctiveEventIDs || []))]
      .filter(id => !known.has(id) && !asked.has(id));
    missing.forEach(id => asked.add(id));
    level = missing.length ? await byID(db, missing) : [];
    for (const ev of level.flatMap(eventsOf)) known.add(ev.eventID);
    out.push(...level.filter(doc => eventsOf(doc).length));
  }
  return out;
}

/**
 * Read what a trace of \`root\` needs. \`db\` is the adapter of postgres.cjs.
 * Returns { documents, read, notRead, limited }.
 */
async function readForTrace(db, { root, around, window = {} }) {
  uri(root, 'root');
  const limited = window.ge !== undefined || window.lt !== undefined;
  let documents, links = null;
  if (around === undefined) {
    const query = { ...(window.ge !== undefined ? { GE_eventTime: window.ge } : {}),
      ...(window.lt !== undefined ? { LT_eventTime: window.lt } : {}) };
    documents = [await db.query(query).catch(e => {
      if (e.code === 'TooLarge') throw new ProfileError(e.path, e.reason + ', or read only what is linked to one identifier with --around', e.code);
      throw e;
    })];
  } else {
    uri(around, 'around');
    links = await linked(db, window, [around, root]);
    check(links.wanted <= db.limit, 'around', links.wanted + ' of ' + links.rows + ' events are linked to the identifier and one trace reads at most ' +
      db.limit + '. ' + HINT, 'TooLarge');
    // An empty document keeps the usual answer for an identifier that nobody recorded.
    documents = links.ids.length ? await byID(db, links.ids) : [await db.events([])];
  }
  if (limited) documents = await replacements(db, documents);
  const read = documents.reduce((n, doc) => n + eventsOf(doc).length, 0);
  const total = limited || links ? await db.count({}) : read;
  return { documents, limited, window, around, links, read, total: Math.max(total, read) };
}

/** State in the result of a trace what was not read. */
function limitedRead(result, { limited, window, around, links, read, total }) {
  const outside = links ? total - links.rows : total - read;
  result.databaseRead = { eventsRead: read, eventsInPlant: total, ...(around !== undefined ? { around } : {}),
    ...(limited ? { geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, eventsOutsideWindow: Math.max(outside, 0) } : {}) };
  if (limited && outside > 0) {
    result.alerts.push({ reason: 'WINDOW_LIMITED', geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, count: outside,
      detail: 'events outside the window were not read; production, packing or shipments there are missing from this answer' });
    result.reviewRequired = true;
  }
  return result;
}

module.exports = { readForTrace, limitedRead, keysOf };
