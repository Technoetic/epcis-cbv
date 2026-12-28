'use strict';

const { isDeepStrictEqual } = require('node:util');

// Compact names in the EPCIS 2.0.1 context. verify-standards.py checks
// every set against the digest-pinned public context. Never dereference input.
const PINNED = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const CANONICAL = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld';
const { CBV, VOC, TERMS, lookup, reserved } = require('./cbv/catalog.cjs');
const OFFSET = /^[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)$/;
const TYPES = ['ObjectEvent', 'AggregationEvent', 'TransactionEvent', 'TransformationEvent', 'AssociationEvent'];

// The same context under every address where GS1 published it for EPCIS 2.0.
const GS1_CONTEXT = /^https?:\/\/(?:ref\.gs1\.org\/standards\/epcis\/(?:2\.0\.[01]\/)?|gs1\.github\.io\/EPCIS\/)epcis-context\.jsonld$/;
// Prefixes that this context declares, and its other names. A document may
// not give any of them another meaning.
const PREDECLARED = Object.freeze({
  epcis: 'https://ref.gs1.org/epcis/', cbv: CBV, cbvmda: 'urn:epcglobal:cbv:mda:', gs1: VOC,
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#', owl: 'http://www.w3.org/2002/07/owl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#', dcterms: 'http://purl.org/dc/terms/',
});
// GS1 itself writes these two in more than one way.
const SAME = {
  gs1: ['https://gs1.org/voc/', 'https://www.gs1.org/voc/'],
  cbvmda: ['urn:epcglobal:cbv:mda'],
};
const NAMES = Object.freeze(('id type baseURL ObjectEvent AggregationEvent TransformationEvent AssociationEvent TransactionEvent ' +
  'Collection member eventTime recordTime eventTimeZoneOffset action certificationInfo bizStep disposition bizLocation readPoint ' +
  'transformationID epcList sourceList destinationList persistentDisposition quantity epcClass uom quantityList bizTransactionList ' +
  'parentID childEPCs childQuantityList inputEPCList outputEPCList inputQuantityList outputQuantityList sensorElementList ' +
  'errorDeclaration eventID creationDate sender receiver instanceIdentifier schemaVersion ilmd EPCISDocument EPCISQueryDocument ' +
  'epcisHeader masterData vocabularyList epcisBody queryResults subscriptionID queryName resultsBody eventList children').split(' '));

// InvalidInput: the input breaks the standard, or the command line is wrong.
// Unsupported: the standard allows it and this tool does not handle it.
// TooLarge: a limit of this tool.
class ProfileError extends Error {
  constructor(path, reason, code = 'InvalidInput') {
    super(path + ' — ' + reason);
    this.code = code;
    this.path = path;
    this.reason = reason;
  }
}

function check(ok, path, reason, code) {
  if (!ok) throw new ProfileError(path, reason, code);
}

// Whether two parsed files say the same. JSON has one zero: a copy of -0.0
// that passed through another program says 0, and RFC 8785 signs both as 0.
function sameContent(a, b) {
  const written = value => JSON.parse(JSON.stringify(value) ?? null);
  return isDeepStrictEqual(a, b) || isDeepStrictEqual(written(a), written(b));
}

function object(value, path) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), path, 'expected an object');
  return value;
}

function list(value, path, min = 0) {
  check(Array.isArray(value) && value.length >= min, path, min ? 'expected a non-empty array' : 'expected an array');
  return value;
}

function distinct(values, path) {
  check(new Set(values).size === values.length, path, 'duplicate list member');
  return values;
}

function instant(value, path = 'time') {
  // JS Date rounds to milliseconds and normalizes invalid calendar dates.
  // Validate the civil day first and compare using signed epoch microseconds.
  const m = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  check(m && !value.startsWith('0000') && (m[6] === 'Z' || OFFSET.test(m[6])) &&
    Number.isFinite(Date.parse(value)) && new Date(m[1]).toISOString().slice(0, 10) === m[1],
  path, 'expected a real date and time with an explicit offset');
  // The standard allows any number of fraction digits, and .NET writes seven.
  // Those below the microsecond are cut off, as in trace.epcis_instant: that
  // never turns an order around, and events of one microsecond count as events
  // at the same time.
  return BigInt(Date.parse(value)) * 1000n + BigInt((m[5] || '').padEnd(6, '0').slice(3, 6));
}

function byTime(a, b) {
  const diff = instant(a.eventTime) - instant(b.eventTime);
  return diff < 0n ? -1 : diff > 0n ? 1 : a.eventID < b.eventID ? -1 : a.eventID > b.eventID ? 1 :
    Number(!!a.errorDeclaration) - Number(!!b.errorDeclaration);
}

function modulus10(digits) {
  let sum = 0;
  for (let i = digits.length - 1, weight = 1; i >= 0; i--, weight = 4 - weight) {
    sum += (digits.charCodeAt(i) - 48) * weight;
  }
  return sum % 10 === 0;
}

const MAX_URI = 1000;
function uri(value, path = 'uri') {
  check(typeof value === 'string' &&
    /^[a-z][a-z0-9+.-]*:[^\s<>"\\\u0000-\u001f\u007f]+$/i.test(value) &&
    !/%(?![0-9a-f]{2})/i.test(value) && URL.canParse(value), path, 'expected an absolute URI');
  const bytes = Buffer.byteLength(value);
  check(bytes <= MAX_URI, path, 'an absolute URI of ' + bytes + ' bytes. The standard sets no limit, this tool reads up to ' + MAX_URI + '. Use a shorter identifier', 'TooLarge');
  const url = new URL(value);
  const match = /^\/(00|01|414|417)(?:\/([^/]*))?(?:\/|$)/.exec(url.pathname);
  if (/^id\.gs1\.org\.*$/i.test(url.hostname)) {
    check(/^https?:\/\/id\.gs1\.org\//i.test(value) && !url.username && !url.password &&
      !url.port && value.split(/[?#]/, 1)[0].slice(value.indexOf('/', value.indexOf('://') + 3)) === url.pathname &&
      !/^\/[^/]*%/.test(url.pathname), path, 'expected a canonical GS1 Digital Link host and path');
    if (match || url.pathname.startsWith('/8004/')) {
      const parts = url.pathname.slice(1).split('/');
      check(parts.length % 2 === 0 && parts.every((part, i) => i % 2 ? part.length > 0 : /^\d+$/.test(part)),
        path, 'expected a GS1 AI and a non-empty value in each pair');
      const ais = parts.filter((_, i) => i % 2 === 0);
      check(new Set(ais).size === ais.length, path, 'duplicate GS1 Digital Link path AI');
    }
  }
  if (url.hostname === 'id.gs1.org' && match) {
    const [, ai, digits] = match;
    const width = { '00': 18, '01': 14, 414: 13, 417: 13 }[ai];
    check(digits?.length === width && /^[0-9]+$/.test(digits) && modulus10(digits),
      path, 'invalid GS1 Digital Link AI ' + ai + ' length or check digit');
  }
  return value;
}

// prefix:name becomes the full address, everything else stays as it is.
function expand(name, ext = {}) {
  const at = name.indexOf(':');
  if (at < 1 || name.startsWith('//', at + 1)) return name;
  const prefix = name.slice(0, at);
  const base = Object.hasOwn(ext, prefix) ? ext[prefix] : Object.hasOwn(PREDECLARED, prefix) ? PREDECLARED[prefix] : undefined;
  return base === undefined ? name : base + name.slice(at + 1);
}

// The one reader of every spelling of a vocabulary term: compact, with a
// prefix of GS1 (cbv:BizStep-shipping, gs1:Temperature), web address, typed
// URN, and private terms as a web address, a URN or prefix:name.
function classify(group, value, ext = {}) {
  const hit = lookup(value);
  if (hit) return hit.entry.group === group ? hit : { error: 'WrongVocabulary', expected: group, actual: hit.entry.group };
  if (typeof value !== 'string' || !value) return { error: 'InvalidTerm' };
  if (/^(?:urn:epcglobal:cbv:bizstep:|https:\/\/ref\.gs1\.org\/cbv\/BizStep-|cbv:BizStep-|)transforming$/.test(value)) return { error: 'RemovedTerm' };
  if (reserved(value)) return { error: 'ReservedNamespace' };
  const expanded = expand(value, ext);
  const bound = expanded !== value;
  if (bound && reserved(expanded)) return { error: 'ReservedNamespace' };
  if (!bound && /^(?!urn:)[^:/?#\s]+:(?!\/\/)./i.test(value)) return { error: 'UnboundPrefix' };
  try {
    uri(expanded);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return { error: 'UnknownTerm' };
  }
  if (group === 'MeasurementType' && !/^https?:\/\/[^/]/.test(expanded)) return { error: 'MeasurementURI' };
  if (!/^(?:https?:\/\/[^/]|urn:[a-z0-9-]+:.)/i.test(expanded)) return { error: 'UnknownTerm' };
  return { form: 'extension', expanded: bound ? expanded : undefined };
}

const REFUSED = {
  InvalidTerm: 'expected a non-empty string',
  RemovedTerm: 'transforming is not a term of CBV 2.0. Choose the actual business step',
};

// The compact name of a standard term, or a private term as it is written.
// Without ext the prefixes of the document are not known, so any prefix:name
// is taken for a private term.
function term(kind, value, path = kind, ext) {
  const { entry, form, error } = classify(kind, value, ext);
  check(form !== 'urn', path, 'the EPCIS JSON binding does not allow the URN spelling. Write ' + entry?.term + ', or convert the document with cbv normalize');
  if (entry) return entry.term;
  check(error !== 'ReservedNamespace' || reserved(value), path,
    'an address of GS1 written with a prefix of your own. JSON-LD allows it, this tool reads the short name. Write the short name of the term', 'Unsupported');
  check(!error || error === 'UnboundPrefix', path, REFUSED[error] || 'unknown or unsupported CBV term for ' + kind);
  return value;
}

// The document-wide facts about @context that are not prefixes.
const CONTEXT = Symbol('context');
const ofGS1 = prefix => Object.hasOwn(PREDECLARED, prefix) ? [PREDECLARED[prefix], ...SAME[prefix] || []] : undefined;
const TERM_KEYS = ['@id', '@type', '@prefix', '@container', '@language', '@direction', '@protected'];

/**
 * The prefixes that the document itself declares, { prefix: namespace }.
 * context(value)[CONTEXT] also has
 *   remote  addresses of contexts that are not read, because nothing is fetched
 *   types   entries like { "ext:when": { "@type": "xsd:date" } }
 *   single  entries like { "grade": { "@id": "ext:grade" } }, one name each
 *   open    prefixes whose namespace has no "/", "#" or ":" at its end
 *   draft   the only GS1 context is the draft on gs1.github.io
 */
function context(value) {
  const unsupported = (ok, path, reason) => check(ok, path, reason, 'Unsupported');
  const ext = {}, remote = [], types = {}, single = {}, open = [], named = [];
  const parts = Array.isArray(value) ? value : [value];
  const where = i => Array.isArray(value) ? '@context[' + i + ']' : '@context';
  check(value !== undefined && parts.length > 0, '@context', 'missing. Add ' + CANONICAL);
  parts.forEach((part, i) => {
    if (typeof part === 'string') {
      uri(part, where(i));
      if (!GS1_CONTEXT.test(part)) remote.push(part);
      return;
    }
    object(part, where(i));
    for (const [key, entry] of Object.entries(part)) {
      const at = where(i);
      if (key === '@version' && entry === 1.1) continue;
      unsupported(!key.startsWith('@'), at, 'only prefixes are read from a context, not ' + (/^@\w{1,12}$/.test(key) ? key : 'keywords') +
        '. Write the affected names in full');
      const expandedTerm = entry !== null && typeof entry === 'object' && !Array.isArray(entry);
      check(typeof entry === 'string' || expandedTerm || entry === null, at, 'a prefix needs an address');
      unsupported(entry !== null && (!expandedTerm || Object.keys(entry).every(k => TERM_KEYS.includes(k))), at,
        'only prefixes and types of values are read from a context, not nested or cancelled definitions');
      if (key.includes(':')) {
        named.push([key, expandedTerm ? entry : { '@id': entry }, at]);
        continue;
      }
      const base = expandedTerm ? entry['@id'] : entry;
      const same = ofGS1(key);
      if (same) {
        unsupported(same.includes(base), at, key + ' is declared by the GS1 context and cannot get another address. Rename the prefix');
        // An Event Hash ID contains this address as the document spells it.
        if (key === 'cbvmda') ext[key] = base;
        continue;
      }
      unsupported(!NAMES.includes(key), at, key + ' is a field of the standard and cannot get another meaning. Rename the entry');
      unsupported(!/^(?:urn|https?|ni|geo|did|_)$/i.test(key), at, 'a prefix cannot have the name of a URI scheme. Rename it');
      check(key && !/[\s/?#]/.test(key), at, 'not a usable prefix name');
      // Without @prefix this only names one property. It has no colon, so it
      // can only occur inside a field of one's own.
      if (expandedTerm && entry['@prefix'] !== true) { single[key] = entry; continue; }
      check(typeof base === 'string', at, 'a prefix needs an address');
      unsupported(/^(?:https?:\/\/[^/?#]|urn:[a-z0-9-]+:)/i.test(base), at, 'only http, https and urn addresses are supported for a prefix');
      uri(base, at);
      unsupported(!Object.hasOwn(ext, key) || ext[key] === base, at, 'the same prefix has two addresses. Rename one of them');
      if (Object.hasOwn(ext, key)) continue;
      ext[key] = base;
      if (!/[/#:?=]$/.test(base)) open.push(key);
    }
  });
  // JSON-LD lets a name with a prefix repeat its address in full. Its prefix
  // may stand further down. What is kept is the type: the address says nothing
  // new, and the database takes no other one than the name itself.
  for (const [key, entry, at] of named) {
    const { '@id': id = key, ...type } = entry, cut = key.indexOf(':');
    const address = expand(key, ext), quoted = x => JSON.stringify(x).slice(0, 200);
    const addresses = ofGS1(key.slice(0, cut))?.map(base => base + key.slice(cut + 1)) || [address];
    unsupported(typeof id === 'string' && addresses.includes(expand(id, ext)), at, 'a name with a prefix cannot get another address. ' +
      (address === key ? 'Its prefix is not declared' : 'Its prefix gives ' + quoted(address)) + ', this entry gives ' + quoted(id) +
      '. Leave the address out, or take a name with another prefix');
    delete types[key];
    if (id === key || Object.keys(type).length) types[key] = id === key ? entry : type;
  }
  check(parts.length > remote.length + parts.filter(p => typeof p !== 'string').length, '@context',
    'no GS1 EPCIS 2.0 context among the addresses. This tool reads EPCIS 2.0 in JSON only. Use ' + CANONICAL, 'Unsupported');
  const draft = parts.every(p => typeof p !== 'string' || remote.includes(p) || p.includes('//gs1.github.io/'));
  return Object.defineProperty(ext, CONTEXT, { value: { remote, types, single, open, draft } });
}

module.exports = { PINNED, CANONICAL, GS1_CONTEXT, PREDECLARED, NAMES, CONTEXT, CBV, OFFSET, TYPES, TERMS, ProfileError, check, sameContent, object,
  list, distinct, instant, byTime, uri, expand, classify, term, context };
