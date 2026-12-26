'use strict';

const { CONTEXT, PREDECLARED, TYPES, OFFSET, ProfileError, check, object, list, distinct, instant, uri, expand,
  classify, term, context } = require('./profile.cjs');
const { ignore } = require('./notes.cjs');
const { flaw, namesMany } = require('./identity.cjs');

const COMMON = 'type eventID eventTime eventTimeZoneOffset recordTime errorDeclaration certificationInfo bizStep disposition readPoint bizLocation bizTransactionList sourceList destinationList sensorElementList';
const EXTRA = {
  ObjectEvent: 'action epcList quantityList persistentDisposition ilmd',
  AggregationEvent: 'action parentID childEPCs childQuantityList',
  AssociationEvent: 'action parentID childEPCs childQuantityList',
  TransactionEvent: 'action parentID epcList quantityList',
  TransformationEvent: 'inputEPCList inputQuantityList outputEPCList outputQuantityList transformationID persistentDisposition ilmd',
};
const UOM = /^[A-Z0-9]{2,3}$/;

// Limits of this tool. The standard has none.
const LIMITS = { events: 1000, answer: 10000, depth: 20, values: 20000 };
const count = n => n.toLocaleString('en-US');

// What one event (or the document head) is checked against: ext are the
// prefixes of the document, left counts down the values inside extensions.
const scope = (ext, note, eventID) => ({ ext, eventID, left: LIMITS.values,
  tell: (kind, reason, detail, path) => note(kind, reason, detail, eventID === undefined ? { path } : { eventID, path }) });

// Field names are shown to the user, but only when they look like names.
const shown = name => /^[\w.@-]{1,40}(?::[\w.-]{1,60})?$/.test(name) ? '"' + name + '"' : 'a field';

// Returns the full address of an extension field.
function ownName(key, path, at, nested) {
  if (key.startsWith('@')) {
    if (nested) {
      check(['@id', '@type', '@value', '@language', '@direction'].includes(key), path,
        shown(key) + ' inside an extension. JSON-LD allows it, this tool reads plain values, lists, objects and @id, @type, @value. Write the value without it', 'Unsupported');
      return key;
    }
    check(key !== '@context', path, 'a context of its own. JSON-LD allows it, this tool reads one context for the whole document. Move the prefixes there', 'Unsupported');
  }
  const colon = key.indexOf(':');
  if (colon < 1 || colon === key.length - 1 || /\s/.test(key)) {
    check(nested, path, 'unknown field ' + shown(key) + '. A field that is not in the standard needs a prefix that @context declares, such as ext:name');
    if (!['id', 'type'].includes(key)) {
      at.tell('alert', 'NAME_WITHOUT_PREFIX', 'JSON-LD readers drop a name that has no prefix and is not in the context', path);
    }
    return key;
  }
  const full = expand(key, at.ext);
  if (full === key && !/^(?:https?:\/\/[^/]|urn:[a-z0-9-]+:.)/i.test(key)) {
    const what = 'undeclared prefix of ' + shown(key);
    check(!at.ext[CONTEXT]?.remote.length, path, what + '. It may come from another context address, and this tool fetches none. Declare the prefix in the document itself', 'Unsupported');
    check(false, path, what + '. Declare it in @context, such as { "ext": "https://example.com/vocab/" }');
  }
  check(!full.startsWith(PREDECLARED.epcis), path, 'a field of the standard in its long form. JSON-LD allows it, this tool reads the short name only', 'Unsupported');
  if (!/^[a-z][a-z0-9+.-]*$/i.test(key.slice(0, colon))) {
    at.tell('notice', 'PREFIX_NOT_A_SCHEME_NAME', 'the GS1 JSON schema refuses a field whose prefix has other characters than letters, digits, "+", "." and "-"', path);
  }
  return full;
}

// Master data attributes of the CBV with type Date (sections 9.1.1 and 9.2),
// and the certification dates of the GS1 Web Vocabulary.
const DATES = new RegExp('^urn:epcglobal:cbv:mda:?(?:bestBeforeDate|firstFreezeDate|harvestEndDate|harvestStartDate|itemExpirationDate|sellByDate)$|' +
  '^https://(?:(?:ref|www)\\.)?gs1\\.org/voc/(?:certification\\w*|initialCertification)Date$');

function isDate(value) {
  if (Array.isArray(value)) return value.length > 0 && value.every(isDate);
  if (value !== null && typeof value === 'object') return isDate(value['@value']);
  const m = typeof value === 'string' && /^(\d{4})(?:-(0[1-9]|1[0-2])(?:-(\d\d))?)?(?:Z|[+-]\d\d:\d\d)?$/.exec(value);
  if (!m) return false;
  const day = m[1] + '-' + (m[2] || '01') + '-' + (m[3] || '01');
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

// The meaning of an extension belongs to the partners. Check that it can be
// kept and written again, and leave it untouched.
function extension(value, path, at, depth = 1) {
  check(--at.left >= 0, path, 'more than ' + count(LIMITS.values) + ' values in the extensions of one event. Keep the large part outside and link to it', 'TooLarge');
  if (value === null || typeof value !== 'object') return;
  check(depth <= LIMITS.depth, path, 'an extension nested more than ' + LIMITS.depth + ' levels deep. Keep the large part outside and link to it', 'TooLarge');
  if (Array.isArray(value)) value.forEach(x => extension(x, path, at, depth + 1));
  else own(value, [], path, at, depth);
}

function own(obj, known, path, at, depth = 0) {
  for (const [k, value] of Object.entries(obj)) {
    if (known.includes(k)) continue;
    const full = ownName(k, path, at, depth > 0);
    check(!DATES.test(full) || isDate(value), path, shown(k) + ' needs a date such as 2027-12-16, 2027-12 or 2027');
    extension(value, path, at, depth + 1);
  }
}

// at is left out where the standard has no extension point.
function fields(obj, names, path, at) {
  const known = names.split(' ');
  object(obj, path);
  if (at) return own(obj, known, path, at);
  for (const k of Object.keys(obj)) check(known.includes(k), path, 'unknown field ' + shown(k) + '. Extensions are not allowed here');
}

// JSON-LD also allows prefix:name for an identifier. Reports read it as the
// full address (see eventid.cjs), because another document may write that one
// or give the address another prefix. A prefix of GS1 names terms, not things.
// Which prefixes a context defines that nobody read is not known.
const SCHEMES = /^(?:https?|urn|ni|geo|did|tag|info|mailto|tel)$/i;
function link(value, path, at) {
  uri(value, path);
  const prefix = value.slice(0, value.indexOf(':')), full = expand(value, at.ext);
  check(!Object.hasOwn(PREDECLARED, prefix), path,
    'an identifier written with a prefix of the context. JSON-LD allows it, this tool compares full addresses. Write the whole address', 'Unsupported');
  if (full !== value) {
    uri(full, path);
    at.tell('notice', 'IDENTIFIER_PREFIX_EXPANDED', 'an identifier with a prefix of the document is read as its full address', path);
  } else if (at.ext[CONTEXT]?.remote.length && !SCHEMES.test(prefix) && !value.startsWith('//', prefix.length + 1)) {
    at.tell('alert', 'IDENTIFIER_PREFIX_NOT_READ', 'may be written with a prefix from the context that is not read, and is compared as plain text', path);
  }
  const wrong = flaw(full);
  if (wrong) at.tell('alert', 'UNREADABLE_IDENTIFIER', 'looks like a GS1 identifier and is compared as plain text: ' + wrong.reason, path);
  return value;
}

// The schema asks for distinct members in epcList of an ObjectEvent and in the
// EPC lists of a TransformationEvent only.
function uris(values, path, at, unique = false) {
  if (values === undefined) return [];
  const all = list(values, path).map((x, i) => link(x, path + '[' + i + ']', at));
  if (unique) return distinct(all, path);
  if (new Set(all).size < all.length) at.tell('notice', 'REPEATED_MEMBER', 'the same identifier is in one list more than once', path);
  return all;
}

function quantities(values, path, at) {
  if (values === undefined) return [];
  const keys = [];
  list(values, path).forEach((q, i) => {
    const p = path + '[' + i + ']';
    fields(q, 'epcClass quantity uom', p);
    keys.push(link(q.epcClass, p + '.epcClass', at));
    if (q.quantity === undefined) {
      check(q.uom === undefined, p, 'a unit requires a quantity');
      return;
    }
    check(Number.isFinite(q.quantity) && q.quantity > 0 &&
      (q.uom === undefined ? Number.isSafeInteger(q.quantity) : typeof q.uom === 'string' && UOM.test(q.uom)),
    p, 'expected a positive integer count or a positive amount with a unit');
  });
  // The same lot in two amounts, for example from two pallets, is normal.
  if (new Set(keys).size < keys.length) at.tell('notice', 'REPEATED_MEMBER', 'the same identifier is in one list more than once', path);
  return keys;
}

// A term of bizStep, disposition, reason or a list type.
function vocabulary(kind, value, path, at) {
  const compact = term(kind, value, path, at.ext);
  if (classify(kind, value, at.ext).error === 'UnboundPrefix') {
    uri(value, path);
    at.tell('alert', 'UNDECLARED_PREFIX', 'a term with a prefix that @context does not declare is read as a private term', path);
  }
  return compact;
}

// The schema fixes the short names and forbids own terms under gs1.org/voc.
// Any other URI is allowed there, but nobody can tell what is measured.
function sensorTerm(kind, value, path, at) {
  const { entry, form, error } = classify(kind, value, at.ext);
  if (entry && form !== 'urn') return;
  check(!entry && error !== 'InvalidTerm' && value.includes(':') && !/^(?:https?:\/\/(?:www\.)?gs1\.org\/voc\/|urn:epcglobal:cbv:|https?:\/\/ns\.gs1\.org\/cbv\/)/i.test(value),
    path, 'unknown term for ' + { MeasurementType: 'a measurement type', SensorAlertType: 'an exception', Comp: 'a component' }[kind] +
      '. Check the spelling, or use a term of your own under a declared prefix');
  uri(expand(value, at.ext), path);
  if (error) at.tell('alert', 'UNKNOWN_SENSOR_TERM', 'not a term of the standard and not a private term with a declared address (' + error + ')', path);
  else at.tell('notice', 'OWN_SENSOR_TERM', 'a private term, its meaning is not known here', path);
}

function sensors(values, path, at, when) {
  const late = (time, p) => {
    if (time > when) at.tell('alert', 'SENSOR_TIME_AFTER_EVENT', 'EPCIS 2.0.1 section 7.3.7.1.1 asks for a sensor time that is not later than eventTime', p);
  };
  list(values, path).forEach((element, i) => {
    const p = path + '[' + i + ']';
    fields(element, 'sensorMetadata sensorReport', p, at);
    const meta = element.sensorMetadata === undefined ? {} : object(element.sensorMetadata, p + '.sensorMetadata');
    fields(meta, 'time deviceID deviceMetadata rawData startTime endTime dataProcessingMethod bizRules', p + '.sensorMetadata', at);
    const time = Object.fromEntries(['time', 'startTime', 'endTime'].filter(k => k in meta).map(k => [k, instant(meta[k], p + '.' + k)]));
    check(!(time.startTime >= time.endTime), p, 'empty or inverted sensor interval');
    for (const k of Object.keys(time)) late(k === 'startTime' ? time[k] + 1n : time[k], p + '.' + k);
    const links = ['deviceID', 'deviceMetadata', 'rawData', 'dataProcessingMethod', 'bizRules'];
    for (const k of links) if (k in meta) link(meta[k], p + '.' + k, at);
    list(element.sensorReport, p + '.sensorReport', 1).forEach((r, j) => {
      const key = p + '.sensorReport[' + j + ']';
      fields(r, 'type exception deviceID deviceMetadata rawData dataProcessingMethod bizRules time microorganism chemicalSubstance coordinateReferenceSystem value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom', key, at);
      check(typeof r.type === 'string' && r.type.length > 0, key, 'sensor type required');
      sensorTerm('MeasurementType', r.type, key + '.type', at);
      if ('exception' in r) sensorTerm('SensorAlertType', r.exception, key + '.exception', at);
      if ('component' in r) sensorTerm('Comp', r.component, key + '.component', at);
      if ('time' in r) late(instant(r.time, key + '.time'), key + '.time');
      for (const k of [...links, 'uriValue', 'microorganism', 'chemicalSubstance', 'coordinateReferenceSystem']) if (k in r) link(r[k], key + '.' + k, at);
      if ('uom' in r) check(typeof r.uom === 'string' && UOM.test(r.uom), key, 'invalid unit. EPCIS 2.0.1 section 7.3.7.1.5 asks for a code of 2 or 3 characters from UN/ECE Recommendation 20, such as CEL');
      for (const k of ['value', 'minValue', 'maxValue', 'meanValue', 'sDev', 'percRank', 'percValue']) {
        if (k in r) check(Number.isFinite(r[k]), key + '.' + k, 'expected a number');
      }
      check(!(r.minValue > r.maxValue || r.sDev < 0), key, 'invalid sensor statistics');
      if ('booleanValue' in r) check(typeof r.booleanValue === 'boolean', key, 'expected booleanValue');
      if ('stringValue' in r) check(typeof r.stringValue === 'string', key, 'expected stringValue');
      if ('hexBinaryValue' in r) check(typeof r.hexBinaryValue === 'string' && /^(?:[a-f0-9]{2})+$/i.test(r.hexBinaryValue), key, 'expected hexBinaryValue');
    });
  });
}

function validateEvent(ev, ext = {}, path = 'event', note = ignore) {
  const name = key => path + '.' + key;
  object(ev, path);
  check(TYPES.includes(ev.type) || typeof ev.type !== 'string' || !ev.type.includes(':'), name('type'),
    'an event type of its own. The standard allows it, this tool reads the five types of EPCIS 2.0. Leave these events out', 'Unsupported');
  check(TYPES.includes(ev.type), name('type'), 'expected one of the five EPCIS event types');
  const at = scope(ext, note, typeof ev.eventID === 'string' ? ev.eventID : undefined);
  fields(ev, COMMON + ' ' + EXTRA[ev.type], path, at);
  if ('eventID' in ev) link(ev.eventID, name('eventID'), at);
  const when = instant(ev.eventTime, name('eventTime'));
  check(typeof ev.eventTimeZoneOffset === 'string' && OFFSET.test(ev.eventTimeZoneOffset),
    name('eventTimeZoneOffset'), 'expected an offset from -14:00 to +14:00');
  if ('recordTime' in ev) instant(ev.recordTime, name('recordTime'));
  for (const k of ['parentID', 'transformationID']) if (k in ev) link(ev[k], name(k), at);
  if (ev.type !== 'TransformationEvent') {
    check(['ADD', 'OBSERVE', 'DELETE'].includes(ev.action), name('action'), 'expected ADD, OBSERVE or DELETE');
  }
  for (const k of ['readPoint', 'bizLocation']) {
    if (!(k in ev)) continue;
    fields(ev[k], 'id', name(k), at);
    link(ev[k].id, name(k) + '.id', at);
  }
  if ('bizStep' in ev) vocabulary('BizStep', ev.bizStep, name('bizStep'), at);
  if ('disposition' in ev) vocabulary('Disp', ev.disposition, name('disposition'), at);
  if ('persistentDisposition' in ev) {
    const pd = ev.persistentDisposition;
    const p = name('persistentDisposition');
    fields(pd, 'set unset', p);
    check(Object.keys(pd).length, p, 'expected set or unset');
    distinct(Object.values(pd).flatMap(a => list(a, p, 1).map(t => vocabulary('Disp', t, p, at))), p);
  }
  if ('certificationInfo' in ev) uris([].concat(ev.certificationInfo), name('certificationInfo'), at);
  if ('sensorElementList' in ev) sensors(ev.sensorElementList, name('sensorElementList'), at, when);
  if ('ilmd' in ev) {
    check(ev.type === 'TransformationEvent' || ev.action === 'ADD', name('ilmd'), 'ILMD needs a transformation or an ObjectEvent ADD');
    fields(ev.ilmd, '', name('ilmd'), at);
  }
  for (const k of ['bizTransaction', 'source', 'destination']) {
    const key = k + 'List';
    if (!(key in ev)) continue;
    list(ev[key], name(key)).forEach((item, i) => {
      const p = name(key) + '[' + i + ']';
      fields(item, k + ' type', p);
      link(item[k], p + '.' + k, at);
      if (k !== 'bizTransaction' || 'type' in item) vocabulary(k === 'bizTransaction' ? 'BTT' : 'SDT', item.type, p + '.type', at);
    });
  }
  if ('errorDeclaration' in ev) {
    const err = ev.errorDeclaration;
    const p = name('errorDeclaration');
    fields(err, 'declarationTime reason correctiveEventIDs', p, at);
    // The time of the event may be what was wrong.
    if (instant(err.declarationTime, p + '.declarationTime') < when) at.tell('notice', 'DECLARATION_BEFORE_EVENT_TIME', 'the error declaration is older than the time of its event, as it is when that time was wrong', p);
    if ('reason' in err) vocabulary('ER', err.reason, p + '.reason', at);
    const corrective = uris(err.correctiveEventIDs, p + '.correctiveEventIDs', at);
    check(!('eventID' in ev) || !corrective.includes(ev.eventID), p, 'self correction');
  }

  const unique = ev.type === 'ObjectEvent' || ev.type === 'TransformationEvent';
  const ids = (key, qty) => {
    const single = uris(ev[key], name(key), at, unique);
    single.forEach((id, i) => {
      if (namesMany(expand(id, at.ext))) at.tell('alert', 'LOT_IN_LIST_OF_UNITS', 'a lot or an item number stands in a list of single units, so its amount is not known. Write it in ' + qty + ' with its quantity', name(key) + '[' + i + ']');
    });
    return [...single, ...quantities(ev[qty], name(qty), at)];
  };
  if (ev.type === 'TransformationEvent') {
    const input = ids('inputEPCList', 'inputQuantityList');
    const output = ids('outputEPCList', 'outputQuantityList');
    check((input.length && output.length) || (ev.transformationID && input.length + output.length),
      path, 'expected input and output, or at least one side with a transformationID');
  } else if (ev.type === 'ObjectEvent' || ev.type === 'TransactionEvent') {
    const objects = ids('epcList', 'quantityList').length;
    if (ev.type === 'ObjectEvent') {
      check(objects || (ev.action === 'OBSERVE' && ev.sensorElementList?.length && ev.readPoint), path,
        'expected objects or a physical location observation with sensors and a readPoint');
    } else {
      check(ev.bizTransactionList?.length && (objects || (ev.action === 'DELETE' && !ev.parentID)),
        path, 'transaction requires business transactions and objects, or DELETE all without parentID');
    }
  } else {
    const children = ids('childEPCs', 'childQuantityList');
    check(ev.parentID || (ev.type === 'AggregationEvent' && ev.action === 'OBSERVE'), name('parentID'), 'missing parent');
    check(children.length || ev.action === 'DELETE', path, 'expected children or DELETE all');
    check(!children.includes(ev.parentID), path, 'parent cannot contain itself');
  }
  return ev;
}

// Master data is accepted and kept. No answer of this tool uses it.
function masterData(values, path, at) {
  list(values, path).forEach((vocabularyType, i) => {
    const p = path + '[' + i + ']';
    uri(object(vocabularyType, p).type, p + '.type');
    list(vocabularyType.vocabularyElementList ?? [], p + '.vocabularyElementList').forEach((element, j) => {
      const e = p + '.vocabularyElementList[' + j + ']';
      uri(object(element, e).id, e + '.id');
      list(element.attributes ?? [], e + '.attributes').forEach((x, k) => {
        const a = e + '.attributes[' + k + ']';
        uri(object(x, a).id, a + '.id');
        check(x.attribute === undefined || ['string', 'number'].includes(typeof x.attribute) || object(x.attribute, a), a, 'expected text, a number or an object');
      });
      list(element.children ?? [], e + '.children').forEach((x, k) => uri(x, e + '.children[' + k + ']'));
    });
  });
  if (values.length) at.tell('notice', 'MASTER_DATA_NOT_READ', 'master data is accepted, but no answer uses it', path);
}

function head(doc, query, at) {
  fields(doc, '@context id type schemaVersion creationDate epcisBody ' + (query ? 'disclosure' : 'sender receiver instanceIdentifier epcisHeader'), 'document', at);
  // The standard leaves the version and the date out of a query answer.
  if (!query || 'schemaVersion' in doc) {
    check(typeof doc.schemaVersion === 'string' && /^\d+(?:\.\d+)*$/.test(doc.schemaVersion), 'document', 'expected schemaVersion 2.0');
    check(/^2\.0(?:\.\d+)*$/.test(doc.schemaVersion), 'document', 'this tool reads schemaVersion 2.0, not ' + doc.schemaVersion.slice(0, 12) + '. Convert the document to EPCIS 2.0 first', 'Unsupported');
  }
  if (!query || 'creationDate' in doc) instant(doc.creationDate, 'creationDate');
  if ('id' in doc) uri(doc.id, 'id');
  for (const k of ['sender', 'receiver', 'instanceIdentifier']) check(!(k in doc) || typeof doc[k] === 'string', k, 'expected a string');
  if ('epcisHeader' in doc) {
    fields(doc.epcisHeader, 'epcisMasterData', 'epcisHeader', at);
    const data = doc.epcisHeader.epcisMasterData;
    if (data !== undefined) masterData(object(data, 'epcisHeader.epcisMasterData').vocabularyList ?? [], 'epcisHeader.epcisMasterData.vocabularyList', at);
  }
}

function envelope(doc, allowQuery = false, note = ignore) {
  object(doc, 'document');
  check(!TYPES.includes(doc.type), 'document', 'a single event without a document. The standard allows it in some interfaces, this tool reads whole documents. Put it into epcisBody.eventList of an EPCISDocument', 'Unsupported');
  const query = doc.type === 'EPCISQueryDocument' && allowQuery;
  check(query || doc.type === 'EPCISDocument', 'document', 'expected EPCISDocument' + (allowQuery ? ' or EPCISQueryDocument' : '') + ' with schemaVersion 2.0');
  const ext = context(doc['@context']);
  const at = scope(ext, note);
  const { remote, open } = ext[CONTEXT];
  if (remote.length) at.tell('alert', 'CONTEXT_NOT_READ', 'another context address is named. Nothing is fetched, so what it says about own fields is not known here', '@context');
  if (open.length) at.tell('notice', 'NAMESPACE_WITHOUT_ENDING', 'the address of a prefix does not end in "/" or "#", so prefix and name run together', '@context');
  head(doc, query, at);
  const body = object(doc.epcisBody, 'epcisBody');
  let events = body.eventList;
  if (query) {
    fields(body, 'queryResults', 'epcisBody', at);
    const results = object(body.queryResults, 'epcisBody.queryResults');
    fields(results, 'queryName subscriptionID resultsBody', 'epcisBody.queryResults', at);
    check(typeof results.queryName === 'string' && (results.subscriptionID === undefined || typeof results.subscriptionID === 'string'),
      'epcisBody.queryResults', 'expected queryName, and subscriptionID as text');
    fields(results.resultsBody, 'eventList vocabularyList', 'epcisBody.queryResults.resultsBody', at);
    events = results.resultsBody.eventList;
    if ('vocabularyList' in results.resultsBody) masterData(results.resultsBody.vocabularyList, 'epcisBody.queryResults.resultsBody.vocabularyList', at);
  } else {
    // The schema allows more fields here. Nobody reads them.
    for (const k of Object.keys(body)) {
      if (k !== 'eventList') at.tell('alert', 'UNREAD_FIELD', 'a field beside eventList is not a field of the standard and was not read', shown(k) === 'a field' ? 'epcisBody' : 'epcisBody.' + k);
    }
  }
  list(events, 'eventList');
  const limit = query ? LIMITS.answer : LIMITS.events;
  check(events.length <= limit, 'eventList', count(events.length) + ' events, this tool reads up to ' + count(limit) + ' in one document. Split the eventList into several documents and give each with its own --file', 'TooLarge');
  return { events, ext };
}

function validateDocument(doc, allowQuery = false, note = ignore) {
  const { events, ext } = envelope(doc, allowQuery, note);
  events.forEach((ev, i) => validateEvent(ev, ext, 'eventList[' + i + ']', note));
  return events;
}

// The first problem of the head, or the first one of each event.
function documentErrors(doc, allowQuery = false) {
  const errors = [];
  const attempt = fn => {
    try { return fn(); }
    catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      errors.push({ path: e.path, code: e.code, reason: e.reason });
    }
  };
  const read = attempt(() => envelope(doc, allowQuery));
  read?.events.forEach((ev, i) => attempt(() => validateEvent(ev, read.ext, 'eventList[' + i + ']')));
  return errors;
}

module.exports = { validateDocument, validateEvent, envelope, documentErrors, LIMITS };
