'use strict';

// Every event of several documents, with an ID to join it by.
//
// eventID is optional in EPCIS 2.0. An event without one is recognized by its
// content, as section 7.4.1.2 of the standard describes for error declarations:
// everything except errorDeclaration and recordTime. The key is the CBV Event
// Hash where it can be computed, so that two spellings of one event match, and
// otherwise a fingerprint of the JSON content.
//
// A derived ID says so itself: urn:epcis-cbv:event-hash:… or
// urn:epcis-cbv:content:…. It is for reports only. asWritten() gives back the
// event of the author, and only that goes into documents.
const { PINNED, CONTEXT, PREDECLARED, ProfileError, check, instant, context } = require('./profile.cjs');
const { validateDocument } = require('./validate.cjs');
const { eventHash, contentKey } = require('./hash.cjs');
const { ignore } = require('./notes.cjs');

const DERIVED = 'urn:epcis-cbv:';
const isDerived = id => typeof id === 'string' && id.startsWith(DERIVED);

const written = new WeakMap();
const asWritten = event => written.get(event) || event;

function contentID(event, ext) {
  const { eventID, errorDeclaration, recordTime, ...data } = event;
  try {
    return DERIVED + 'event-hash:sha-256:' + /;([0-9a-f]{64})/.exec(eventHash(data, ext).eventID)[1];
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return DERIVED + 'content:sha-256:' + contentKey(data);
  }
}

function sameOrConflict(map, entries, reason) {
  for (const [k, v] of Object.entries(entries)) {
    // GS1 writes the address of cbvmda in two ways, which is no conflict.
    if (map.has(k) && Object.hasOwn(PREDECLARED, k)) continue;
    check(!map.has(k) || JSON.stringify(map.get(k)) === JSON.stringify(v), '@context', reason, 'Conflict');
    map.set(k, v);
  }
}

/**
 * rows     [{ event, derived }], events with an ID of their author first.
 *          derived is true when the ID was made here.
 * context  one context that covers all documents
 */
function assertions(documents, note = ignore) {
  const prefixes = new Map(), types = new Map(), rows = [];
  documents.forEach((doc, i) => {
    const unnamed = []; // findings inside events that get their ID below
    const tell = (kind, reason, detail, example) => {
      const found = documents.length === 1 ? { ...example } : { document: i, ...example };
      note(kind, reason, detail, found);
      const at = found.eventID === undefined && /^eventList\[(\d+)\]/.exec(found.path);
      if (at) (unnamed[at[1]] ||= []).push(found);
    };
    const events = validateDocument(doc, true, tell);
    const ext = context(doc['@context']);
    sameOrConflict(prefixes, ext, 'conflicting extension prefix. Two documents give one prefix different addresses, so rename it in one of them');
    sameOrConflict(types, ext[CONTEXT].types, 'conflicting value type for one extension field in two documents');
    events.forEach((event, j) => rows.push({ event, ext, tell, path: 'eventList[' + j + ']', found: unnamed[j] || [] }));
  });
  if (!rows.length) note('alert', 'NO_EVENTS', 'there is no event in the input, so nothing was checked');

  const without = rows.filter(x => !Object.hasOwn(x.event, 'eventID'));
  if (without.length) {
    // The same event may also be here with its ID, from another source.
    const moment = x => x.event.type + ' ' + instant(x.event.eventTime);
    const moments = new Set(without.map(moment)), known = new Map();
    for (const x of rows) {
      if (!Object.hasOwn(x.event, 'eventID') || !moments.has(moment(x))) continue;
      const key = contentID(x.event, x.ext), id = x.event.eventID;
      known.set(key, known.has(key) && known.get(key) !== id ? null : id);
    }
    for (const x of without) {
      const key = contentID(x.event, x.ext), id = known.get(key);
      const event = { eventID: id || key, ...x.event };
      written.set(event, x.event);
      Object.assign(x, { event, derived: true });
      for (const found of x.found) found.eventID = event.eventID;
      if (id) x.tell('notice', 'EVENT_ID_FROM_SAME_CONTENT', 'an event without eventID has the same content as one with an ID and is counted as that event', { eventID: id, path: x.path });
      else x.tell('notice', 'DERIVED_EVENT_ID', 'eventID is optional in EPCIS. These events have none, so an ID was made from their content for this report', { eventID: key, path: x.path });
    }
  }
  const extra = { ...Object.fromEntries(prefixes), ...Object.fromEntries(types) };
  return {
    rows: [...rows.filter(x => !x.derived), ...rows.filter(x => x.derived)].map(({ event, derived = false }) => ({ event, derived })),
    context: Object.keys(extra).length ? [PINNED, extra] : [PINNED],
  };
}

module.exports = { assertions, asWritten, isDerived };
