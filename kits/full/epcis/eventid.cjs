'use strict';

// Every event of several documents, with an ID to join it by, and the copies of
// one event put together.
//
// eventID is optional in EPCIS 2.0. An event without one is recognized by its
// content, as section 7.4.1.2 of the standard describes for error declarations:
// everything except errorDeclaration and recordTime. Two copies are the same
// when their CBV Event Hash is, so that two spellings of one event match, or
// when nothing but the spelling differs in an event that cannot be hashed.
//
// A derived ID says so itself: urn:epcis-cbv:event-hash:… or
// urn:epcis-cbv:content:…. It is for reports only, like the full address of an
// identifier that the author wrote as prefix:name. asWritten() gives back the
// event of the author, and only that goes into documents.
const { PINNED, CONTEXT, PREDECLARED, ProfileError, check, sameContent, instant, expand, context } = require('./profile.cjs');
const { validateDocument } = require('./validate.cjs');
const { lookup } = require('./cbv/catalog.cjs');
const { eventHash, canonicalJson, contentKey } = require('./hash.cjs');
const { describe, keyOf, namesMany } = require('./identity.cjs');
const { lotNumbers } = require('./joins.cjs');
const { ignore } = require('./notes.cjs');

const DERIVED = 'urn:epcis-cbv:';
const isDerived = id => typeof id === 'string' && id.startsWith(DERIVED);

const written = new WeakMap();
const asWritten = event => written.get(event) || event;
// The event of the author, with the ID that was made for it if it has none.
function withID(event) {
  const own = asWritten(event);
  if (Object.hasOwn(own, 'eventID')) return own;
  const shown = { eventID: event.eventID, ...own };
  written.set(shown, own);
  return shown;
}

// What the text in a field of the standard is. Own fields have a colon in
// their name, and nobody here knows what theirs is.
const KIND = new Map(Object.entries({
  address: 'eventID correctiveEventIDs parentID transformationID epcList childEPCs inputEPCList outputEPCList epcClass id bizTransaction source ' +
    'destination deviceID deviceMetadata rawData dataProcessingMethod bizRules uriValue microorganism chemicalSubstance coordinateReferenceSystem certificationInfo',
  term: 'bizStep disposition set unset reason type exception component',
  time: 'eventTime declarationTime time startTime endTime',
}).flatMap(([kind, names]) => names.split(' ').map(name => [name, kind])));

// A copy with another text where change has a function for its kind.
function rewrite(value, change, key = '') {
  if (Array.isArray(value)) return value.map(x => rewrite(x, change, key));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k.includes(':') ? v : rewrite(v, change, k)]));
  }
  return typeof value === 'string' && change[KIND.get(key)] ? change[KIND.get(key)](value) : value;
}

/** The event with every identifier as its full address. */
function inFull(event, ext) {
  let changed = false;
  if (!Object.keys(ext).length) return event;
  const full = rewrite(event, { address: x => { const y = expand(x, ext); changed ||= y !== x; return y; } });
  if (!changed) return event;
  written.set(full, asWritten(event));
  return full;
}

/** The query with the identifiers that it asks for as full addresses, as the events of a history have them. */
function queryInFull(query, { context: [, ext] }) {
  if (!ext || query === null || typeof query !== 'object' || Array.isArray(query)) return query;
  return Object.fromEntries(Object.entries(query).map(([k, v]) => [k, Array.isArray(v) &&
    /^(?:MATCH_|EQ_(?:readPoint|bizLocation|eventID|transformationID|correctiveEventID|(?:bizTransaction|source|destination)_))/.test(k)
    ? v.map(x => (typeof x === 'string' ? expand(x, ext) : x)) : v]));
}

const fullTerm = (x, ext) => lookup(x)?.entry.term ?? expand(x, ext);
// Two documents may give one address different prefixes, and GS1 writes two of its own in more than one way.
const fullName = (name, ext) => expand(name, ext).replace(/^urn:epcglobal:cbv:mda:?/, PREDECLARED.cbvmda)
  .replace(/^https:\/\/(?:www\.)?gs1\.org\/voc\//, PREDECLARED.gs1);

// The same for every spelling of a value: one key for a thing, one name for a
// term, a time in microseconds, lists in one order, nothing for an empty list.
function usual(value, ext, key = '') {
  const own = key.includes(':');
  if (Array.isArray(value)) {
    const all = value.map(x => usual(x, ext, key));
    return own ? all : (key === 'correctiveEventIDs' ? [...new Set(all)] : all).map(x => [canonicalJson(x), x]).sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(x => x[1]);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => k !== 'rdfs:comment' && (own || !Array.isArray(v) || v.length))
      .map(([k, v]) => [k.includes(':') ? fullName(k, ext) : k, usual(v, ext, own ? key : k)]));
  }
  if (own) return value;
  return rewrite(value, { address: x => keyOf(expand(x, ext)), term: x => fullTerm(x, ext), time: x => String(instant(x)) }, key);
}

// What an event says, without who recorded it when, and without what the Event
// Hash leaves out.
const content = ({ eventID, errorDeclaration, recordTime, certificationInfo, ...data }) => data;

// The names under which the same content can be found again.
function contentKeys({ event, ext }) {
  const keys = [DERIVED + 'content:sha-256:' + contentKey(usual(content(event), ext))];
  try {
    const { eventID } = eventHash(rewrite(content(event), { term: x => fullTerm(x, ext) }), ext);
    keys.unshift(DERIVED + 'event-hash:sha-256:' + /;([0-9a-f]{64})/.exec(eventID)[1]);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
  }
  return keys;
}

function sameOrConflict(map, entries, reason) {
  for (const [k, v] of Object.entries(entries)) {
    // GS1 writes the address of cbvmda in two ways, which is no conflict.
    if (map.has(k) && Object.hasOwn(PREDECLARED, k)) continue;
    check(!map.has(k) || JSON.stringify(map.get(k)) === JSON.stringify(v), '@context', reason, 'Conflict');
    map.set(k, v);
  }
}

// RFC 9562 and RFC 6920: a UUID and the digits of a hash are the same in capitals.
const sameCase = id => (/^(?:urn:uuid:|ni:\/\/\/sha-256;[0-9a-f]{64}(?:\?|$))/i.test(id) ? id.toLowerCase() : id);

// A quantity list, or a lot among single units: two such events may be two
// parts of one amount, while a single unit does one thing at a time.
const hasAmount = ev => ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'].some(k => ev[k]?.length) ||
  ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'].some(k => ev[k]?.some(namesMany));

/**
 * rows     [{ event, ext, document, path, tell, derived, otherCase }], events with
 *          an ID of their author first. derived is true when the ID was made here,
 *          otherCase when another spelling of the ID came first and stands for it.
 * context  one context that covers all documents
 *
 * apart, if given, is for a caller that needs no such context. It is told the
 * number and the error of each document that cannot be read, and the others are
 * read. One prefix may then have two addresses, which no other document borrows.
 */
function assertions(documents, note, apart) {
  const prefixes = new Map(), types = new Map(), rows = [];
  documents.forEach((doc, i) => {
    const inside = []; // the findings of each event, which get the ID that the event ends up with
    const tell = (kind, reason, detail, example, ...more) => {
      const found = documents.length === 1 ? { ...example } : { document: i, ...example };
      note(kind, reason, detail, found, ...more);
      const at = /^eventList\[(\d+)\]/.exec(found.path);
      if (at) (inside[at[1]] ||= []).push(found);
    };
    let events;
    try { events = validateDocument(doc, true, tell); }
    catch (e) {
      if (!apart || !(e instanceof ProfileError)) throw e;
      apart(i, e);
      return;
    }
    const ext = context(doc['@context']);
    if (apart) for (const [k, v] of Object.entries(ext)) prefixes.set(k, prefixes.has(k) && prefixes.get(k) !== v ? null : v);
    else {
      sameOrConflict(prefixes, ext, 'conflicting extension prefix. Two documents give one prefix different addresses, so rename it in one of them');
      sameOrConflict(types, ext[CONTEXT].types, 'conflicting value type for one extension field in two documents');
    }
    events.forEach((event, j) => rows.push({ event: inFull(event, ext), ext, document: i, tell, path: 'eventList[' + j + ']', found: inside[j] ||= [], derived: false }));
  });
  for (const [k, v] of prefixes) if (v === null) prefixes.delete(k);
  if (!rows.length) note('alert', 'NO_EVENTS', 'there is no event in the input, so nothing was checked');

  // A document can forget a prefix that another one declares. Its names are read
  // as they were surely meant, and somebody has to look.
  for (const x of rows) {
    const others = Object.fromEntries([...prefixes].filter(([k]) => !Object.hasOwn(x.ext, k)));
    const full = inFull(x.event, others);
    if (full === x.event) continue;
    for (const [k, v] of Object.entries(x.event)) {
      const field = { [k]: v };
      if (inFull(field, others) === field) continue;
      x.tell('alert', 'IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT', 'an identifier has a prefix that its document does not declare and another document does. ' +
        'It is read with the address from there. Declare the prefix in each document', { eventID: full.eventID, path: x.path + '.' + k });
    }
    x.event = full;
  }

  // One spelling for each ID, the first one.
  const first = new Map(), one = id => { const key = sameCase(id); if (!first.has(key)) first.set(key, id); return first.get(key); };
  for (const { event } of rows) if (Object.hasOwn(event, 'eventID')) one(event.eventID);
  for (const x of rows) {
    const { eventID, errorDeclaration } = x.event, refs = errorDeclaration?.correctiveEventIDs;
    x.otherCase = eventID !== undefined && one(eventID) !== eventID;
    if (!x.otherCase && !refs?.some(id => one(id) !== id)) continue;
    const event = { ...x.event, ...(x.otherCase && { eventID: one(eventID) }), ...(refs && { errorDeclaration: { ...errorDeclaration, correctiveEventIDs: refs.map(one) } }) };
    written.set(event, asWritten(x.event));
    x.event = event;
  }

  const without = rows.filter(x => !Object.hasOwn(x.event, 'eventID'));
  if (without.length) {
    // The same event may also be here with its ID, from another source. The
    // Event Hash rounds the time to milliseconds.
    const moment = x => x.event.type + ' ' + (instant(x.event.eventTime) + 500n) / 1000n;
    const moments = new Set(without.map(moment)), known = new Map(), made = new Map();
    for (const x of rows) {
      if (!Object.hasOwn(x.event, 'eventID') || !moments.has(moment(x))) continue;
      for (const key of contentKeys(x)) known.set(key, (known.get(key) || new Set()).add(x.event.eventID));
    }
    for (const x of without) {
      const keys = contentKeys(x), ids = new Set(keys.flatMap(key => [...known.get(key) || []]));
      const [id] = ids.size === 1 ? ids : [], name = id || keys.map(key => made.get(key)).find(Boolean) || keys[0];
      const event = { eventID: name, ...x.event };
      written.set(event, asWritten(x.event));
      Object.assign(x, { event, derived: true });
      if (id) x.tell('notice', 'EVENT_ID_FROM_SAME_CONTENT', 'an event without eventID has the same content as one with an ID and is counted as that event', { eventID: id, path: x.path });
      else {
        for (const key of keys) made.set(key, name);
        x.tell('notice', 'DERIVED_EVENT_ID', 'eventID is optional in EPCIS. These events have none, so an ID was made from their content for this report', { eventID: name, path: x.path });
        if (ids.size && hasAmount(event)) {
          x.tell('alert', 'EQUAL_EVENTS_WITHOUT_ID', 'an event without eventID says the same as several events with one, and is counted beside them. If it repeats one of them, leave it out', { eventID: name, path: x.path });
        }
      }
    }
  }
  for (const { found, event: { eventID } } of rows) for (const x of found) x.eventID = eventID;
  const extra = { ...Object.fromEntries(prefixes), ...Object.fromEntries(types) };
  return { rows: [...rows.filter(x => !x.derived), ...rows.filter(x => x.derived)], context: Object.keys(extra).length ? [PINNED, extra] : [PINNED] };
}

// The first field that says something else, by the name that its author gave it.
function firstDifference(a, b) {
  const [x, y] = [a, b].map(({ event, ext }) => new Map(Object.entries(content(event)).map(([k, v]) => [fullName(k, ext), [k, canonicalJson(usual({ [k]: v }, ext))]])));
  const at = [...x.keys(), ...y.keys()].find(k => x.get(k)?.[1] !== y.get(k)?.[1]);
  return at && (x.get(at) || y.get(at))[0];
}

// A trace goes by the lot, and the Event Hash does not see all of it: it names a
// unit by its serial number alone, and reads lot 01 as lot 1.
function lotsOf(event) {
  const units = new Map(), numbers = lotNumbers(event);
  rewrite(event, { address: x => { const { key, lot, level } = describe(x); if (lot && level === 'instance') units.set(key, x); return x; } });
  return { units, numbers, ilmd: numbers.length ? event.ilmd : undefined };
}
// What the copies of one event say about lots together. They may not say two things.
function addLots(known, more, eventID) {
  const agree = (ok, a, b) => check(ok, 'eventID', 'different content for the same ID ' + eventID + ': one copy names lot ' + a + ' and the other lot ' + b +
    '. If these are two events, give each an eventID of its own', 'Conflict');
  for (const [key, id] of more.units) {
    const had = known.units.get(key), [a, b] = [had ?? id, id].map(x => describe(x).lot);
    agree(a === b, a, b);
    if (!had) known.units.set(key, id);
  }
  const [less, all] = known.numbers.length > more.numbers.length ? [more, known] : [known, more];
  agree(less.numbers.every(x => all.numbers.includes(x)), known.numbers.join(', '), more.numbers.join(', '));
  if (all === more) Object.assign(known, { numbers: more.numbers, ilmd: more.ilmd });
}
// The event with the lots that its other copies name.
function withLots(event, { units, ilmd }) {
  const named = lotsOf(event);
  if (named.numbers.length === lotNumbers({ ilmd }).length && named.units.size === units.size) return event;
  const add = e => ({ ...rewrite(e, { address: x => units.get(keyOf(x)) ?? x }), ...(ilmd && { ilmd }) }), full = add(event);
  written.set(full, add(asWritten(event)));
  return full;
}

const declaration = ({ event, ext }) => canonicalJson(usual({ errorDeclaration: event.errorDeclaration }, ext));

// The field that two copies of one event spell in two ways, or nothing. They may
// not say two things.
function respelling(a, b) {
  const [one, other] = [a, b].map(y => ({ ...asWritten(y.event), eventID: null, recordTime: null, errorDeclaration: null }));
  // One text means one thing, unless a prefix in it has two addresses.
  const moved = Object.keys(a.ext).some(k => Object.hasOwn(b.ext, k) && a.ext[k] !== b.ext[k]);
  if (!moved && sameContent(one, other)) return undefined;
  const field = firstDifference(a, b), keys = contentKeys(a);
  check(!field || contentKeys(b).some(key => keys.includes(key)), 'eventID', 'different content for the same ID ' + b.event.eventID +
    ': ' + field + ' is not the same. If these are two events, give one of them another eventID', 'Conflict');
  // A certificate that only one copy names is more than a spelling, so say that first.
  return ['certificationInfo', ...Object.keys(one), ...Object.keys(other)].find(k => !sameContent(one[k], other[k]));
}

/** Whether these rows with one eventID say the same, as records() asks before it counts them once. */
function agree([first, ...more]) {
  try {
    const lots = more.length && lotsOf(first.event);
    for (const x of more) {
      if (!x.derived) respelling(first, x);
      addLots(lots, lotsOf(x.event), x.event.eventID);
    }
    return true;
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return false;
  }
}

/**
 * One row for each eventID. It has at most one original and one declaration:
 * { data, original, declaration, originalRecordTime, declarationRecordTime }.
 * replayed counts the other copies.
 */
function records(documents, note = ignore) {
  const { rows: all, context: covering } = assertions(documents, note), rows = new Map();
  let replayed = 0;
  for (const x of all) {
    const { eventID, errorDeclaration, recordTime, ...data } = x.event;
    const slot = errorDeclaration ? 'declaration' : 'original', at = recordTime === undefined ? null : instant(recordTime, 'recordTime');
    x.at = at ?? -Infinity;
    let row = rows.get(eventID);
    if (!row) rows.set(eventID, row = { data, first: x, seen: { original: [], declaration: [] } });
    const [before] = row.seen[slot];

    // A derived ID already means the same content, maybe in another spelling.
    let respelled = x.derived || x === row.first ? undefined : respelling(row.first, x);
    if (before && !sameContent(asWritten(before.event).errorDeclaration, asWritten(x.event).errorDeclaration)) {
      check(declaration(before) === declaration(x), 'errorDeclaration', 'cannot replace a declaration. Two of them for ' + eventID +
        ' differ in time, reason or replacements', 'Conflict');
      respelled ||= 'errorDeclaration';
    }
    if (x !== row.first) addLots(row.lots ||= lotsOf(row.first.event), lotsOf(x.event), eventID);
    if (x.otherCase) respelled ||= 'eventID';
    if (respelled) {
      x.tell('notice', 'EVENT_IN_TWO_SPELLINGS', 'one eventID is here in two spellings and is counted once. The copies agree in everything that the CBV Event Hash covers, ' +
        'which leaves out certificationInfo and comments and reads 01 as 1', { eventID, path: x.path, field: respelled });
    }

    if (before) {
      replayed++;
      const beside = row.seen[slot].filter(y => y.document === x.document);
      if (x.derived && slot === 'original' && hasAmount(x.event) && beside.length) {
        // The question came up with the second copy that was recorded.
        const least = beside.map(y => y.at).reduce((a, b) => (a < b ? a : b)), since = x.at > least ? x.at : least;
        x.tell('alert', 'EQUAL_EVENTS_WITHOUT_ID', 'events without eventID say the same in one document, with an amount, and are counted once. ' +
          'Whether that is one event twice or two real events, the document does not say. If they are two, give each an eventID', { eventID, path: x.path }, x.event, since);
      } else if (x.derived) {
        note('notice', 'DUPLICATE_EVENT', 'an event without eventID is reported more than once and is counted once. The copies agree in everything that the CBV Event Hash covers, ' +
          'which leaves out certificationInfo and comments and reads 01 as 1', { eventID });
      }
      if (at !== null && (row[slot + 'RecordTime'] === null || at < row[slot + 'RecordTime'])) row[slot + 'RecordTime'] = at;
    } else {
      row[slot] = x.event;
      row[slot + 'RecordTime'] = at;
    }
    if (row.lots && row.original) row.original = withLots(row.original, row.lots);
    row.seen[slot].push(x);
  }
  return { rows, replayed, context: covering };
}

module.exports = { records, assertions, agree, hasAmount, fullTerm, inFull, queryInFull, asWritten, withID, isDerived };
