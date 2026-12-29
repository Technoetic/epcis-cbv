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
const { validateDocument, SCHEMES } = require('./validate.cjs');
const { lookup } = require('./cbv/catalog.cjs');
const { eventHash, preHash, canonicalJson, contentKey } = require('./hash.cjs');
const { describe, keyOf, beside, namesMany, namesOne, plain, typed, alike } = require('./identity.cjs');
const { LEAVES, SOLD, lotNumbers, things, addsUp, name, step, processID } = require('./joins.cjs');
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

// An eventID in all its spellings, as any other address (see identity.cjs). RFC
// 6920: the digits of a hash are the same in capitals.
const oneSpelling = id => (/^ni:\/\/\/sha-256;[0-9a-f]{64}(?:\?|$)/i.test(id) ? id.toLowerCase() : plain(id));

// A quantity list, or a lot among single units: two such events may be two
// parts of one amount, while a single unit does one thing at a time.
const hasAmount = ev => ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'].some(k => ev[k]?.some(q => !namesOne(q.epcClass))) ||
  ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'].some(k => ev[k]?.some(namesMany));

// Every identifier in the fields of the standard, with its place. The kinds are
// those that one report compares with each other: an order number that ends like
// a serial number is no other name of that serial.
const COMPARED = new Map(Object.entries({
  thing: 'parentID epcList childEPCs inputEPCList outputEPCList epcClass', place: 'id source destination', event: 'eventID correctiveEventIDs',
}).flatMap(([kind, names]) => names.split(' ').map(name => [name, kind])));
function identifiers(value, path, found = [], key = '', kind = COMPARED.get(key) || key) {
  if (Array.isArray(value)) value.forEach((x, i) => identifiers(x, path + '[' + i + ']', found, key, kind));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) if (!k.includes(':')) identifiers(v, path + '.' + k, found, k, isParty(k, value) ? 'party' : undefined);
  } else if (typeof value === 'string' && KIND.get(key) === 'address') found.push({ id: value, path, kind });
  return found;
}
// Who owns or holds the goods is somebody and no place.
const isParty = (key, { type }) => ['source', 'destination'].includes(key) && typeof type === 'string' && /^(?:owning|possessing)_party$/.test(name('SDT', type));

// Two names with the same letters, once as one sign and once as a letter with
// its marks (a file name of macOS), are one name to everybody who reads them.
// RFC 3987 section 5.3.2.2 compares them as they are, so they stay two.
function lookAlikes(named) {
  const seen = new Map();
  for (const [x, ids] of named) for (const { id, path, kind } of ids) {
    if (!/[^\0-\x7f]|%[89a-f]/i.test(id)) continue;
    const key = plain(id), at = kind + ' ' + key.normalize('NFC'), first = seen.get(at);
    if (!first) seen.set(at, { key, id });
    else if (first.key !== key) {
      x.tell('alert', 'IDENTIFIER_LOOKS_THE_SAME', 'two names look the same and are not: a letter is one sign in one of them and is put together from several in the other, as macOS writes it. ' +
        'They are compared as they are written, so both may name one thing. Write both in Unicode form NFC', { path, other: first.id });
    }
  }
}

// A name such as pump:7 is one of a company's own, or the short form of an
// address whose prefix nobody declared. It may be the latter when the input has
// an address or a URN that ends in the same text. validate.cjs has said it
// already where a context was not read. Of a GS1 number the whole number has to
// be in it: tote:7 is no short form of the unit with the serial number 7.
function shortForms(named) {
  const whole = (text, end) => {
    const { gs1, key } = describe(text);
    if (!gs1) return true;
    // Before the number of urn:epc:id:sgtin:… there are four names.
    return /^urn:/i.test(text) ? /^(?:[^:]*:){1,4}$/.test(text.slice(0, -end.length)) : keyOf('https://example.com/' + end) === key;
  };
  const open = [], wanted = new Map(), full = [];
  for (const [x, ids] of named) for (const found of ids) {
    // Two systems number their events from one, so only events of one moment are compared. A replacement has another moment.
    const y = /\.eventID$/.test(found.path) ? { ...found, kind: 'event ' + moment(x) } : found;
    if (y !== found) full.push(found);
    const colon = y.id.indexOf(':'), prefix = y.id.slice(0, colon);
    if (/^(?:https?|urn)$/i.test(prefix)) full.push(y);
    else if (!SCHEMES.test(prefix) && !y.id.startsWith('//', colon + 1) && !x.ext[CONTEXT]?.remote.length) open.push({ ...y, x, ends: [y.id.slice(colon + 1), keyOf(y.id).slice(colon + 1)] });
  }
  if (!open.length) return;
  for (const { kind, ends } of open) for (const end of ends) wanted.set(kind + ' ' + end, null);
  for (const { id, kind } of full) for (const text of new Set([id, keyOf(id)])) {
    for (const { index } of text.matchAll(/[/#:=]/g)) {
      const end = text.slice(index + 1), at = kind + ' ' + end;
      if (wanted.get(at) === null && whole(text, end)) wanted.set(at, id);
    }
  }
  for (const { x, id, path, kind, ends } of open) {
    const other = ends.map(end => wanted.get(kind + ' ' + end)).find(Boolean);
    if (other) x.tell('alert', 'IDENTIFIER_PREFIX_NOT_READ', 'an identifier has a prefix that no document declares, and another one ends in the same text, so both may name one thing. ' +
      'They are compared as plain text. Declare the prefix in @context, or write the whole address', { path, other });
  }
}

// The Event Hash rounds the time to milliseconds.
const moment = ({ event }) => event.type + ' ' + (instant(event.eventTime) + 500n) / 1000n;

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
  const named = rows.map(x => [x, identifiers(x.event, x.path)]);
  shortForms(named);
  lookAlikes(named);

  // One spelling for each ID, the first one.
  const first = new Map(), one = id => { const key = oneSpelling(id); if (!first.has(key)) first.set(key, id); return first.get(key); };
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
    // The same event may also be here with its ID, from another source.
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
      if (id) x.tell('notice', 'EVENT_ID_FROM_SAME_CONTENT', 'an event without eventID has the same content as one with an ID, with the time compared to the millisecond, and is counted as that event', { eventID: id, path: x.path });
      else {
        for (const key of keys) made.set(key, name);
        x.tell('notice', 'DERIVED_EVENT_ID', 'eventID is optional in EPCIS. These events have none, so an ID was made from their content for this report', { eventID: name, path: x.path });
        if (ids.size && hasAmount(event)) {
          x.tell('alert', 'EQUAL_EVENTS_WITHOUT_ID', 'an event without eventID says the same as several events with one, with times compared to the millisecond, and is counted beside them. If it repeats one of them, leave it out', { eventID: name, path: x.path });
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

// What the Event Hash does not read in a value: comments, certificates, and what
// a web address has beside the key of the thing, such as an expiry date. That goes
// with the amount of its line: 60 of December and 40 of January are not 40 and 60.
function leftOut(value, key = '', found = new Map(), line = '') {
  const add = (at, text) => { if (text) (found.get(at) || found.set(at, []).get(at)).push(text); }, comment = key === 'rdfs:comment';
  if (Array.isArray(value)) for (const x of value) leftOut(x, key, found, line);
  else if (value !== null && typeof value === 'object') {
    // Of a comment only the text counts, not its language.
    const beyond = value.epcClass ? ` ${value.quantity ?? ''} ${value.uom ?? ''}` : line;
    for (const [k, v] of Object.entries(comment && '@value' in value ? { text: value['@value'] } : value)) leftOut(v, comment ? key : k, found, beyond);
  } else if (comment) add(key, String(value ?? '').normalize().replace(/\r\n?/g, '\n').trim());
  else if (typeof value === 'string') {
    const id = value.trim();
    if (key === 'certificationInfo') add(key, keyOf(id));
    for (const [k, v] of Object.entries(beside(id))) add(keyOf(id) + ' ' + k, v + line);
  }
  return found;
}

// What a copy says, by place: each field as the Event Hash reads it, but with
// the numbers as they are written, and what the hash leaves out of the field.
function details(x) {
  if (x.details) return x.details;
  const { event: { eventID, errorDeclaration, recordTime, ...data }, ext } = x, found = new Map();
  for (const [name, list] of Map.groupBy(Object.entries(data), ([k]) => fullName(k, ext))) {
    const [[field]] = list, part = Object.fromEntries(list), texts = [list.map(([k, v]) => canonicalJson(usual({ [k]: v }, ext))).join()];
    try { texts.push(preHash(rewrite(part, { term: y => fullTerm(y, ext) }), ext, null)); } catch (e) { if (!(e instanceof ProfileError)) throw e; }
    if (texts[1] !== '') found.set(name, { field, texts });
    for (const [at, all] of leftOut(part)) found.set(name + ' ' + at, { field, texts: [[...all].sort().join('\n')] });
  }
  return (x.details = found);
}
const oneText = (p, q) => p.texts.some(text => q.texts.includes(text));
// The field in which two copies with one derived ID say two things, by the name
// that the author of the first gave it. What only one of them says got lost on
// the way of the other.
function twoThings(a, b) {
  const other = details(b);
  return [...details(a)].find(([at, said]) => other.has(at) && !oneText(said, other.get(at)))?.[1].field;
}
// Whether the first says nothing that the second does not say as well.
const repeats = (a, b) => [...details(a)].every(([at, said]) => details(b).has(at) && oneText(said, details(b).get(at)));

/**
 * The copy beside which x may be one more event, or nothing: any one in the same
 * document, or one in another document that says something else in a field. Of
 * several it is the one that was recorded first. What only repeats a copy in
 * another document brings up no new question.
 */
function inQuestion(x, copies) {
  const near = y => y.document === x.document, before = y => !(y.at > x.at), sibling = copies.find(y => near(y) && before(y));
  if (sibling) return sibling;
  const repeated = copies.some(y => !near(y) && before(y) && repeats(x, y)), all = copies.filter(y => near(y) || (!repeated && twoThings(x, y)));
  return all.reduce((a, b) => (b.at < a.at ? b : a), all[0]);
}

/**
 * Events without an ID of their author that say almost the same as another one:
 * one moment, step, action and goods with the same amounts, and something else
 * in another field. The other one has an ID or comes first. Two containers, two
 * processes or two orders with a number each are two. Returns [{ x, other, field }].
 */
function nearlyEqual(rows) {
  const made = rows.filter(x => isDerived(x.event.eventID)), moments = new Set(made.map(moment)), found = [];
  if (!made.length) return found;
  const said = ({ event, ext }) => canonicalJson([event.type, event.action ?? null, event.bizStep === undefined ? null : fullTerm(event.bizStep, ext),
    ...['epc', 'child', 'input', 'output'].map(role => things(event, role).map(x => canonicalJson([x.key, x.quantity, x.uom])).sort())]);
  const number = ({ event, ext }, k) => event[k] && canonicalJson(usual({ [k]: event[k] }, ext));
  const two = (a, b) => ['parentID', 'transformationID', ...(a.event.type === 'TransactionEvent' ? ['bizTransactionList'] : [])]
    .some(k => number(a, k) && number(b, k) && number(a, k) !== number(b, k));
  for (const all of Map.groupBy(rows.filter(x => moments.has(moment(x))), x => moment(x) + said(x)).values()) {
    const [named, others] = [false, true].map(derived => all.filter(x => isDerived(x.event.eventID) === derived));
    others.forEach((x, i) => {
      for (const other of [...named, ...others.slice(0, i)]) {
        const field = x.event.eventID === other.event.eventID || two(x, other) ? null : firstDifference(x, other);
        if (field) { found.push({ x, other, field }); break; }
      }
    });
  }
  return found;
}

/** Say it where a report adds an amount up twice if the two are one event. For an event whose amount none adds up it is a normal fact. */
function possibleCopies(rows, events) {
  for (const { x, other, field } of nearlyEqual(events.map(ev => rows.get(ev.eventID).seen.original[0]).filter(x => hasAmount(x.event)))) {
    const same = 'an event without eventID has the same time, business step, action, goods and amounts as another event and differs in some other field';
    x.tell(...(addsUp(x.event) ? ['alert', 'POSSIBLE_COPY_OF_EVENT', same + ', so both are counted. If it is a copy of that event, leave it out or give both the same eventID']
      : ['notice', 'POSSIBLE_COPY_OF_EVENT', same + '. No report adds up the amount of an observation like this one, so nothing is counted twice']), { eventID: x.event.eventID, path: x.path, otherEventID: other.event.eventID, field });
  }
}

// The goods and the process that an event names, with the lots that its numbers
// or its master data give to them: [{ x, kind, key, id, path, field }], x being the row.
const NAMED = ['parentID', 'transformationID', 'epcList', 'childEPCs', 'inputEPCList', 'outputEPCList',
  'quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'];
const madeBy = event => (event.type === 'TransformationEvent' ? 'output' : event.type === 'ObjectEvent' && event.action === 'ADD' ? 'epc' : null);
function namesIn(x) {
  const { event, path } = x, found = [];
  const add = (kind, id, at, field) => {
    const { key, lot } = describe(id);
    found.push({ x, kind, key, id, path: at, field });
    if (lot && lot !== key) found.push({ x, kind, key: lot, id: lot, path: at, field });
  };
  for (const k of NAMED) if (event[k] !== undefined) for (const y of identifiers(event[k], path + '.' + k, [], k)) add(y.kind, y.id, y.path, k);
  for (const item of new Set(event.ilmd && madeBy(event) ? things(event, madeBy(event)).filter(y => y.serial).map(y => describe(y.id).item) : [])) {
    if (item) for (const number of lotNumbers(event, item)) add('thing', keyOf(item + '/10/' + encodeURIComponent(number)), path + '.ilmd', 'ilmd');
  }
  return found;
}

// What the events say about two names together. Two units that got their numbers
// in one event are two. And nothing is missing in an answer about either name
// when one went into nothing but what the other came out of: a lot that got
// another label, or a unit in a case.
function sides(names) {
  const at = new Map(), INTO = /^(?:input|child)/, OUT_OF = /^(?:output|parentID|ilmd)/;
  for (const { x: { event }, kind, key, id, field } of names) {
    const name = kind + ' ' + key, place = processID(event);
    if (!at.has(name)) at.set(name, { into: new Set(), from: new Set(), born: new Set() });
    const { into, from, born } = at.get(name), made = madeBy(event), bizStep = step(event);
    if (INTO.test(field) || (/^(?:epc|quantity)List$/.test(field) && (LEAVES.has(bizStep) || SOLD.has(bizStep)))) into.add(place);
    if (OUT_OF.test(field)) from.add(place);
    if (made && field.startsWith(made === 'epc' ? 'epcList' : 'outputEPC') && key === keyOf(id) && !namesMany(id)) born.add(place);
  }
  const meet = (a, b) => [...a].some(x => b.has(x)), passed = (a, b) => a.into.size > 0 && [...a.into].every(x => b.from.has(x));
  return (a, b) => { const [x, y] = [at.get(a), at.get(b)]; return meet(x.born, y.born) || passed(x, y) || passed(y, x); };
}

const MANY = 1000; // so many names that differ only in signs are not compared one by one
/**
 * Names in use that may be one number, typed in two ways. They are compared as
 * they are written, so a trace of one goes past the other. Both are told where
 * they stand: a report hears only of the events that it went through.
 */
function typedTwice(rows, events) {
  // One copy of an event may name a lot that the other one leaves out.
  const all = events.map(ev => rows.get(ev.eventID).seen.original), known = new Set(), groups = new Map(), crowded = new Map();
  for (const copies of all) for (const { kind, key } of copies.flatMap(namesIn)) {
    const name = kind + ' ' + key;
    if (known.has(name)) continue;
    known.add(name);
    const form = typed(key), group = form && kind + ' ' + form.group;
    if (!form) continue;
    const first = groups.get(group);
    if (first === undefined) { groups.set(group, key); continue; }
    if (Array.isArray(first)) first.push(key);
    else { groups.set(group, [first, key]); crowded.set(kind + ' ' + first, group); }
    crowded.set(name, group);
  }
  if (!crowded.size) return;
  const named = all.map(copies => copies.flatMap(namesIn).filter(({ kind, key }) => crowded.has(kind + ' ' + key))), apart = sides(named.flat());
  // One sign of two letters is another question, which lookAlikes has asked.
  const others = new Map(), asks = (x, y) => alike(x.form, y.form) && x.key.normalize('NFC') !== y.key.normalize('NFC') && !apart(x.name, y.name);
  for (const group of new Set(crowded.values())) {
    const list = groups.get(group).map(key => ({ key, name: group.split(' ', 1)[0] + ' ' + key, form: typed(key) }));
    for (const x of list) {
      const other = list.find((y, i) => y !== x && (i >= MANY || asks(x, y)));
      if (other) others.set(x.name, other.key);
    }
  }
  if (!others.size) return;
  const written = new Map(), told = named.map(names => names.filter(({ kind, key }) => others.has(kind + ' ' + key)));
  for (const { key, id } of told.flat()) if (!written.has(key)) written.set(key, id);
  for (const names of told) for (const [name, [{ x, id, path }]] of Map.groupBy(names, y => y.kind + ' ' + y.key)) {
    x.tell('alert', 'IDENTIFIER_ALMOST_THE_SAME', 'two names differ only in capital letters, in signs or spaces between their parts, in zeros in front of a number, or in what a table or a scanner puts around one. They are compared as they are written, ' +
      'so both may name one thing, and what follows from one of them is missing in an answer about the other. If they are one, write it in one way everywhere', { eventID: x.event.eventID, path, id, other: written.get(others.get(name)) });
  }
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
        'whatever the spelling of an address. It compares times to the millisecond, leaves out certificationInfo and comments and reads 01 as 1', { eventID, path: x.path, field: respelled });
    }

    if (before) {
      replayed++;
      const other = x.derived && slot === 'original' && hasAmount(x.event) ? inQuestion(x, row.seen[slot]) : undefined;
      if (other) {
        // The question came up with the second copy that was recorded.
        const since = x.at > other.at ? x.at : other.at;
        if (other.document === x.document) {
          x.tell('alert', 'EQUAL_EVENTS_WITHOUT_ID', 'events without eventID say the same in one document, with an amount and with times compared to the millisecond, and are counted once. ' +
            'Whether that is one event twice or two real events, the document does not say. If they are two, give each an eventID', { eventID, path: x.path }, x.event, since);
        } else {
          x.tell('alert', 'EQUAL_EVENTS_WITHOUT_ID', 'an event without eventID agrees with one in another document in everything that the CBV Event Hash covers, and says something else in a field that the hash ' +
            'leaves out or reads as a number, such as 01 and 1. Both have an amount and are counted once. Whether that is one event twice or two real events, the documents do not say. ' +
            'If they are two, give each an eventID. If they are one, give both the same one', { eventID, path: x.path, field: twoThings(x, other) }, x.event, since);
        }
      } else if (x.derived) {
        note('notice', 'DUPLICATE_EVENT', 'an event without eventID is reported more than once and is counted once. The copies agree in everything that the CBV Event Hash covers, ' +
          'whatever the spelling of an address. It compares times to the millisecond, leaves out certificationInfo and comments and reads 01 as 1', { eventID });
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

module.exports = { records, assertions, possibleCopies, typedTwice, nearlyEqual, agree, hasAmount, inQuestion, fullTerm, inFull, queryInFull, asWritten, withID, isDerived, oneSpelling };
