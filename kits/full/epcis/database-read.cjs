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
const { PINNED, PREDECLARED, NAMES, TYPES, check, uri, expand, ProfileError } = require('./profile.cjs');
const { describe, keyOf, flaw } = require('./identity.cjs');
const { inFull } = require('./eventid.cjs');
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

// Events by the names that they share. They keep the ID under which they are
// stored; ext has the prefixes of the documents they came with.
function network() {
  const index = new Map(), events = new Map(), prefixes = {}, withLot = new Set();
  // Single units with a trade item, and whether the event states their lot.
  const units = ev => ['epc', 'child', 'input', 'output'].flatMap(role => things(ev, role)).map(x => describe(x.id))
    .filter(d => d.item && d.level === 'instance').map(d => ({ ...d, stated: !!d.lot || lotNumbers(ev).length > 0 }));
  function add(ev, ext = {}) {
    Object.assign(prefixes, ext);
    const full = inFull(ev, ext), keys = keysOf(full);
    for (const d of units(full)) if (d.stated) withLot.add(d.key);
    if (!events.has(ev.eventID)) events.set(ev.eventID, { rows: 0, items: new Set(), names: new Set() });
    const entry = events.get(ev.eventID);
    entry.rows++;
    for (const k of keys.items) entry.items.add(k);
    for (const k of keys.names) {
      if (entry.names.has(k)) continue;
      entry.names.add(k);
      if (!index.has(k)) index.set(k, []);
      index.get(k).push(ev.eventID);
    }
  }
  // Everything that hangs together with these identifiers, from name to event
  // to name: { ids, rows, keys }. mayBelong tells whether an event names a unit
  // that nobody states the lot of, while one of these lots is of the same item.
  function reach(seeds) {
    const seen = new Set(), found = new Set(), queue = [];
    const visit = key => { if (!seen.has(key)) { seen.add(key); queue.push(key); } };
    for (const id of seeds) {
      const d = describe(expand(id, prefixes));
      for (const key of [d.key, d.lot, d.item]) if (key) visit(key);
    }
    let rows = 0;
    for (const key of queue) {
      for (const id of index.get(key) || []) {
        if (found.has(id)) continue;
        found.add(id);
        const entry = events.get(id);
        rows += entry.rows;
        for (const k of [...entry.names, ...entry.items]) visit(k);
      }
    }
    const lots = new Set([...seen].map(describe).filter(d => d.item && d.level === 'lot').map(d => d.item));
    return { ids: found, rows, keys: seen, mayBelong: (ev, ext) => units(inFull(ev, ext)).some(d => lots.has(d.item) && !withLot.has(d.key)) };
  }
  return { add, reach, has: eventID => events.has(eventID) };
}

async function linked(db, window, seeds, most) {
  const net = network();
  let rows = 0, after = null, until = null, size = 5000, pages = [];
  for (;;) {
    const page = await smaller(size, n => db.links(window, { after, until, size: n }));
    size = page.n;
    until = page.answer.until;
    for (const [, , ev] of page.answer.rows) net.add(ev, page.answer.prefixes || {});
    rows += page.answer.rows.length;
    check(rows <= MAX_LINKS, 'around', 'the window has more than ' + MAX_LINKS + ' events. ' + HINT, 'TooLarge');
    if (rows > most) pages = null;
    pages?.push({ prefixes: page.answer.prefixes, events: page.answer.rows.map(row => row[2]) });
    if (page.answer.rows.length < size) break;
    const [at, declaration, last] = page.answer.rows.at(-1);
    after = [at, last.eventID, declaration];
  }
  const { ids, rows: wanted, keys } = net.reach(seeds);
  const others = (pages || []).map(page => queryDocument(page.prefixes ? [PINNED, page.prefixes] : [PINNED],
    page.events.filter(ev => !ids.has(ev.eventID)).map(withoutValues).filter(Boolean))).filter(doc => eventsOf(doc).length);
  return { ids: [...ids], wanted, rows, keys, net, others, notChecked: pages ? 0 : rows - wanted };
}

// No trace needs what a sensor measured. A reading of a room names no goods
// either, but it can say that a door belongs to a hall: it keeps an empty report.
const strange = ev => Object.keys(ev).some(k => !k.includes(':') && !NAMES.includes(k)); // a field that nobody knows may name goods
function withoutValues({ sensorElementList, certificationInfo, ...ev }) {
  if (ev.type !== 'ObjectEvent' || ev.epcList?.length || ev.quantityList?.length || strange(ev)) return ev;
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

// The database gives the prefixes of an answer together, and next to each event
// it keeps what its own document declared. An event that needs a prefix from
// another document gets a document of its own here, so that the reader says of
// it what it says of the same files. A term of one's own can have a prefix too.
const texts = value => (value !== null && typeof value === 'object' ? Object.values(value).flatMap(texts) : [value]);
const uses = (ev, prefixes) => texts(ev).some(x => typeof x === 'string' && Object.hasOwn(prefixes, x.split(':', 1)[0]) && expand(x, prefixes) !== x);
async function byAuthor(db, documents) {
  const out = [];
  for (const doc of documents) {
    const all = prefixesOf(doc), events = eventsOf(doc), using = Object.keys(all).length ? events.filter(ev => uses(ev, all)) : [];
    const own = new Map(), ids = [...new Set(using.map(ev => ev.eventID))];
    for (let i = 0, size = 5000; i < ids.length; i += size) {
      const part = await smaller(size, n => db.declared(ids.slice(i, i + n)));
      size = part.n;
      for (const [prefixes, those] of part.answer) for (const id of those) own.set(id, prefixes);
    }
    const apart = new Map(), taken = new Set();
    for (const ev of using) {
      const mine = own.get(ev.eventID), part = has => Object.fromEntries(Object.entries(all).filter(([k]) => Object.hasOwn(mine, k) === has));
      if (!mine || !uses(ev, part(false))) continue;
      const alone = queryDocument(contextOf(part(true)), [ev]), key = Object.keys(part(true)).join(' ');
      // Events of older versions can have a field with such a prefix. Without
      // the prefix they could not be read at all.
      if (documentErrors(alone, true).length) continue;
      if (!apart.has(key)) apart.set(key, alone);
      else eventsOf(apart.get(key)).push(ev);
      taken.add(ev);
    }
    out.push(...(taken.size ? [queryDocument(doc['@context'], events.filter(ev => !taken.has(ev))), ...apart.values()] : [doc]));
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
  documents = await byAuthor(db, documents);
  others = await byAuthor(db, others);
  const read = count(documents);
  const total = limited || links ? await db.count({}) : read;
  return { root, documents, others, notChecked: links?.notChecked ?? 0, refused: { near: [], elsewhere: [] }, limited, window, around, links, read, total: Math.max(total, read) };
}

// The database can keep events that this version refuses, for example from an
// older one. A ledger cannot be changed, so such an event must not end every
// trace for ever: it is left out, and the answer says so. It goes with its
// declaration, because without the declaration it would count again.
// shared has the prefixes of the whole answer, for an event with none of its own.
function leaveOutRefused(documents, shared) {
  const refused = new Map();
  for (const doc of documents) {
    for (const { path, reason } of documentErrors(doc, true)) {
      const at = /^eventList\[(\d+)\]\.?(.*)$/.exec(path), event = at && eventsOf(doc)[at[1]];
      if (at && !refused.has(event.eventID)) refused.set(event.eventID, { eventID: event.eventID, path: at[2], detail: reason, event, ext: { ...shared, ...prefixesOf(doc) } });
    }
  }
  return { refused: [...refused.values()],
    documents: documents.map(doc => queryDocument(doc['@context'], eventsOf(doc).filter(ev => !refused.has(ev.eventID)))) };
}
const ALERT = 'the database holds events that this version does not accept. No conclusion was drawn from them';
const ELSEWHERE = 'the database holds events that this version does not accept. Nothing in them names what this answer is about';
const storedRefused = (refused, detail = ALERT) => ({ reason: 'STORED_EVENT_REFUSED', count: refused.length,
  examples: refused.slice(0, 5).map(({ event, ext, ...shown }) => shown), detail });
// The documents of a database have one object of prefixes, or none.
const prefixesOf = doc => doc['@context'][1] || {};
const contextOf = prefixes => (Object.keys(prefixes).length ? [PINNED, prefixes] : [PINNED]);

const goodsOf = ev => [ev.parentID, ...['epc', 'child', 'input', 'output'].flatMap(role => things(ev, role).map(x => x.id))].filter(x => x !== undefined);

// Whether all names in a refused event can be compared with others. A field
// that nobody knows, or a text that is no identifier, may stand for anything.
function legible({ event, ext }) {
  const ids = ev => [...goodsOf(ev), ev.transformationID,
    ...(ev.type === 'TransactionEvent' ? (ev.bizTransactionList || []).map(t => t.bizTransaction) : [])].filter(x => x !== undefined);
  const readable = id => {
    try { return !!uri(id) && !flaw(id)?.sure; }
    catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return false;
    }
  };
  if (!TYPES.includes(event.type) || strange(event)) return false;
  const written = ids(event), full = ids(inFull(event, ext));
  return (full.length > 0 || !!event.sensorElementList) && full.every(readable) && !written.some(id => Object.hasOwn(PREDECLARED, String(id).split(':')[0]));
}

/**
 * The history of everything that was read; load is history() or a fold. An
 * event that is refused can be the replacement in a correction: the correction
 * holds, and the replacement is known but not read.
 */
function historyOf(read, load) {
  let refused;
  const attempt = () => load([...read.documents, ...read.others], { refused });
  try { return attempt(); }
  catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    const before = read.documents.map(doc => queryDocument(doc['@context'], eventsOf(doc).map(withoutValues).filter(Boolean)));
    const shared = Object.assign({}, ...[...before, ...read.others].map(prefixesOf));
    const near = leaveOutRefused(before, shared), far = leaveOutRefused(read.others, shared);
    // The answer is about the root. What was read may be more: the whole plant,
    // or what hangs together with another identifier of --around.
    const net = read.links?.net || network();
    // The links know what is in the window, and a replacement can be outside it.
    const events = [...before, ...read.others].flatMap(doc => eventsOf(doc).map(event => ({ event, ext: { ...shared, ...prefixesOf(doc) } })));
    for (const { event, ext } of events.filter(x => !net.has(x.event.eventID))) net.add(event, ext);
    const { ids: connected, mayBelong } = net.reach([read.root]);
    const all = [...near.refused, ...far.refused], asks = x => connected.has(x.eventID) || !legible(x) || mayBelong(x.event, x.ext);
    read.refused = { near: all.filter(asks), elsewhere: all.filter(x => !asks(x)) };
    // The goods can be in something that such an event names, but not in another single unit.
    const apart = new Set(read.refused.elsewhere.map(x => x.eventID));
    read.notChecked += events.filter(({ event, ext }) => apart.has(event.eventID) && goodsOf(inFull(event, ext)).some(id => describe(id).holds !== 'no')).length;
    refused = new Set(all.map(({ eventID, ext }) => expand(eventID, ext)));
    read.documents = near.documents;
    read.others = far.documents;
  }
  try { return attempt(); }
  catch (e) {
    if (!(e instanceof ProfileError) || !read.others.length) throw e;
    read.notChecked += count(read.others);
    read.others = [];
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
  const read = await byAuthor(db, [doc]);
  const alerts = from => inOneStore(history(from).alerts, (d, i) => 'eventList[' + eventsOf(doc).indexOf(eventsOf(from[d])[i]) + ']');
  try { return alerts(read); }
  catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    const { refused, documents } = leaveOutRefused(read, prefixesOf(doc));
    // Not one of the events, but something that concerns all of them.
    if (!refused.length) return [{ ...storedRefused([{ path: e.path, detail: e.reason }]), count: count([doc]) }];
    return [storedRefused(refused), ...(count(documents) ? alerts(documents) : [])];
  }
}

// The number of a document means a file on the command line, and the number in
// eventList an event in it. Here both would only count what was read. The event
// ID says which event it is, and place says where the answer has it, if it does.
function inOneStore(entries, place = () => '') {
  for (const { examples } of entries) examples?.forEach(x => {
    if (x.eventID && x.path) x.path = x.path.replace(/^eventList\[(\d+)\]/, (_, i) => place(x.document ?? 0, i)).replace(/^\./, '');
    delete x.document;
  });
  return entries;
}

/** State in the result of a trace what was not read. */
function limitedRead(result, { limited, window, around, links, read, total, refused }) {
  // Other spellings of goods that have nothing to do with these are no news.
  if (links) result.aliases = result.aliases.filter(x => links.keys.has(x.to));
  inOneStore([...result.alerts, ...result.notices]);
  const outside = links ? total - links.rows : total - read;
  result.databaseRead = { eventsRead: read, eventsInPlant: total, ...(around !== undefined ? { around } : {}),
    ...(limited ? { geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, eventsOutsideWindow: Math.max(outside, 0) } : {}) };
  if (limited && outside > 0) {
    result.alerts.push({ reason: 'WINDOW_LIMITED', geEventTime: window.ge ?? null, ltEventTime: window.lt ?? null, count: outside,
      detail: 'events outside the window were not read; production, packing or shipments there are missing from this answer' });
  }
  if (refused.near.length) result.alerts.push(storedRefused(refused.near));
  if (refused.elsewhere.length) result.notices.push(storedRefused(refused.elsewhere, ELSEWHERE));
  result.reviewRequired = result.alerts.length > 0;
  return result;
}

module.exports = { readForTrace, historyOf, limitedRead, answerAlerts, keysOf };
