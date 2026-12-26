'use strict';

// Which events of a plant a trace has to read.
//
// Without options a trace reads the whole plant. An event time window reads
// less and can cut the history, so the answer carries an alert. --around reads
// the events that are linked to an identifier: they name it, or share a
// process, a container, a lot or a transaction with an event that does, step
// by step until nothing new appears. The links are read with the same
// identifier rules as the trace itself, so a second spelling is not missed.
//
// A pallet of which nobody recorded the contents is linked to nothing, and
// still the goods may be on it. The trace of a file asks about it. So the other
// events of the plant go to the trace as well, as they were read for the links.
const { PINNED, check, uri, ProfileError } = require('./profile.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { things, processID, lotNumbers } = require('./joins.cjs');
const { queryDocument } = require('./query.cjs');
const { documentErrors } = require('./validate.cjs');
const { history } = require('./history.cjs');

const MAX_LINKS = 1000000;
const MAX_OTHERS = 100000; // past this number the others are only counted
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

async function linked(db, window, seeds, most) {
  const index = new Map(), found = new Set(), queue = [];
  const events = new Map();
  let rows = 0, after = null, until = null, size = 5000, pages = [];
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
    if (rows > most) pages = null;
    pages?.push({ prefixes: page.answer.prefixes, events: page.answer.rows.map(row => row[2]) });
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
  const others = (pages || []).map(page => queryDocument(page.prefixes ? [PINNED, page.prefixes] : [PINNED],
    page.events.filter(ev => !found.has(ev.eventID)).map(withoutValues).filter(Boolean))).filter(doc => eventsOf(doc).length);
  return { ids: [...found], wanted, rows, keys: seen, others, notChecked: pages ? 0 : rows - wanted };
}

// No trace needs what a sensor measured. A reading of a room names no goods
// either, but it can say that a door belongs to a hall: it keeps an empty report.
function withoutValues({ sensorElementList, certificationInfo, ...ev }) {
  if (ev.type !== 'ObjectEvent' || ev.epcList?.length || ev.quantityList?.length) return ev;
  return ev.readPoint && ev.bizLocation ? { ...ev, sensorElementList: [{ sensorReport: [{ type: 'Temperature' }] }] } : null;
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
const count = documents => documents.reduce((n, doc) => n + eventsOf(doc).length, 0);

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
 * Read what a trace of root needs. db is the adapter of postgres.cjs.
 * documents   the events that the answer rests on
 * others      with --around: the other events of the window, see historyOf()
 * notChecked  how many other events there are that the trace does not see
 */
async function readForTrace(db, { root, around, window = {}, mostOthers = MAX_OTHERS }) {
  uri(root, 'root');
  const limited = window.ge !== undefined || window.lt !== undefined;
  let documents, links = null, others = [];
  if (around === undefined) {
    const query = { ...(window.ge !== undefined ? { GE_eventTime: window.ge } : {}),
      ...(window.lt !== undefined ? { LT_eventTime: window.lt } : {}) };
    documents = [await db.query(query).catch(e => {
      if (e.code === 'TooLarge') throw new ProfileError(e.path, e.reason + ', or read only what is linked to one identifier with --around', e.code);
      throw e;
    })];
  } else {
    uri(around, 'around');
    links = await linked(db, window, [around, root], mostOthers);
    check(links.wanted <= db.limit, 'around', links.wanted + ' of ' + links.rows + ' events are linked to the identifier and one trace reads at most ' +
      db.limit + '. ' + HINT, 'TooLarge');
    // An empty document keeps the usual answer for an identifier that nobody recorded.
    documents = links.ids.length ? await byID(db, links.ids) : [await db.events([])];
    others = links.others;
  }
  if (limited) {
    documents = await replacements(db, documents);
    if (others.length) others = await replacements(db, others);
  }
  const read = count(documents);
  const total = limited || links ? await db.count({}) : read;
  return { documents, others, notChecked: links?.notChecked ?? 0, refused: [], limited, window, around, links, read, total: Math.max(total, read) };
}

// The database can keep events that this version refuses, for example from an
// older one. A ledger cannot be changed, so such an event must not end every
// trace for ever: it is left out, and the answer says so. It goes with its
// declaration, because without the declaration it would count again.
function leaveOutRefused(documents) {
  const refused = new Map();
  for (const doc of documents) {
    for (const { path, reason } of documentErrors(doc, true)) {
      const at = /^eventList\[(\d+)\]\.?(.*)$/.exec(path), eventID = at && eventsOf(doc)[at[1]].eventID;
      if (at && !refused.has(eventID)) refused.set(eventID, { eventID, path: at[2], detail: reason });
    }
  }
  return { refused: [...refused.values()],
    documents: documents.map(doc => queryDocument(doc['@context'], eventsOf(doc).filter(ev => !refused.has(ev.eventID)))) };
}
const storedRefused = refused => ({ reason: 'STORED_EVENT_REFUSED', count: refused.length, examples: refused.slice(0, 5),
  detail: 'the database holds events that this version does not accept. No conclusion was drawn from them' });

/**
 * The history of everything that was read; load is history() or a fold.
 */
function historyOf(read, load) {
  const attempt = () => load([...read.documents, ...read.others]);
  const keep = others => {
    read.notChecked += count(read.others) - count(others);
    read.others = others;
  };
  try { return attempt(); }
  catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    const near = leaveOutRefused(read.documents.map(doc => queryDocument(doc['@context'], eventsOf(doc).map(withoutValues).filter(Boolean))));
    read.refused = near.refused;
    read.documents = near.documents;
    keep(leaveOutRefused(read.others).documents);
  }
  try { return attempt(); }
  catch (e) {
    if (!(e instanceof ProfileError) || !read.others.length) throw e;
    keep([]);
  }
  return attempt();
}

/**
 * What the reader says about the events of an answer, as it does for a file.
 * The answer itself keeps them as they were stored.
 */
async function answerAlerts(db, doc) {
  // An empty answer is an answer. A plant without any event is not.
  if (!eventsOf(doc).length && await db.count({})) return [];
  try { return history([doc]).alerts; }
  catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    const { refused, documents } = leaveOutRefused([doc]);
    // Not one of the events, but something that concerns all of them.
    if (!refused.length) return [{ ...storedRefused([{ path: e.path, detail: e.reason }]), count: count([doc]) }];
    return [storedRefused(refused), ...(count(documents) ? history(documents).alerts : [])];
  }
}

/** State in the result of a trace what was not read. */
function limitedRead(result, { limited, window, around, links, read, total, refused }) {
  // Other spellings of goods that have nothing to do with these are no news.
  if (links) result.aliases = result.aliases.filter(x => links.keys.has(x.to));
  const outside = links ? total - links.rows : total - read;
  result.databaseRead = { eventsRead: read, eventsInPlant: total, ...(around !== undefined ? { around } : {}),
    ...(limited ? { geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, eventsOutsideWindow: Math.max(outside, 0) } : {}) };
  if (limited && outside > 0) {
    result.alerts.push({ reason: 'WINDOW_LIMITED', geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, count: outside,
      detail: 'events outside the window were not read; production, packing or shipments there are missing from this answer' });
  }
  if (refused.length) result.alerts.push(storedRefused(refused));
  result.reviewRequired = result.alerts.length > 0;
  return result;
}

module.exports = { readForTrace, historyOf, limitedRead, answerAlerts, keysOf };
