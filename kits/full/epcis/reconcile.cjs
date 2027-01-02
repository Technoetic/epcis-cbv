'use strict';

// Two sets of EPCIS documents side by side, offline (v0.17.0):
// - partnerReconcile: two partners (--left, --right)
// - snapshotRevisit:  an earlier and a later export of one repository (--before, --after)
//
// A difference is explained when both sides say the same thing in another way
// (spelling, order in a list, unit, a clock within the tolerance) or when a
// side has withdrawn the event. Every other difference is a conflict and is
// named with its field. recordTime says when a repository heard of an event, so
// it differs between two of them and is not compared.
//
// Research lineage (patterns only, zero external API calls):
// - AstroQ /object/anomalies & /revisit: explicit checked[] list, explained vs unexplained
//   discrepancies, nUnexplained + needsConfirmation gating.
// - Catalog relationship classification (equal/subset/superset/disjoint/overlapping): arXiv:1203.0847
// - Cross-measurement disagreement beyond stated tolerance: arXiv:2610.04707

const { PREDECLARED, ProfileError, check, instant, expand, sameContent } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { assertions, asWritten, isDerived, oneSpelling } = require('./eventid.cjs');
const { describe, keyOf, plain, beside } = require('./identity.cjs');
const { preHash } = require('./hash.cjs');
const { ignore } = require('./notes.cjs');
const { lookup } = require('./cbv/catalog.cjs');
const { canConvert, convertUnit } = require('./cbv/unit-convert.cjs');

const RECONCILE_CAVEAT =
  'Reconciliation compares supplied EPCIS JSON records offline using structural, identifier, clock-skew, and unit-conversion tolerances; explained differences do not certify physical agreement, and unexplained conflicts require human review. recordTime is not compared.';

const RECONCILE_NOT_ANSWERED = Object.freeze([
  'Whether physical goods on the shop floor match either partner or snapshot export; reconciliation compares supplied JSON records only.',
  'Events omitted identically by both sides or absent from the exported windows.',
  'Cryptographic authenticity or revocation status of the supplied documents (verify separately with dte verify or contracts verifyArtifact).',
]);

function idNamespaceOf(raw) {
  if (typeof raw !== 'string') return 'other';
  if (/^urn:epc:/i.test(raw)) return 'epc-urn';
  if (/^https?:\/\//i.test(raw)) return 'digital-link';
  if (/^urn:uuid:/i.test(raw)) return 'uuid-urn';
  if (/^ni:\/\/\/sha-256;/i.test(raw)) return 'ni-hash';
  return 'other';
}

function collectIdentifiersFromEvents(events) {
  const seen = [];
  const push = v => { if (typeof v === 'string' && v.length > 0) seen.push(v); };
  for (const ev of events || []) {
    push(ev.eventID);
    push(ev.parentID);
    push(ev.transformationID);
    for (const f of UNITS) for (const v of ev[f] || []) push(v);
    for (const f of AMOUNTS) for (const q of ev[f] || []) push(q?.epcClass);
    push(ev.readPoint?.id);
    push(ev.bizLocation?.id);
    for (const t of ev.bizTransactionList || []) push(t?.bizTransaction);
  }
  return seen;
}

// Opt-in self-verifying resolution audit (NR-2026.3554 conservation identity,
// NR-2026.3628 / BioQ /pubchem N:1 cardinality ambiguity check, and BioQ /civic
// 4-way evidence decomposition + explicit notAnswered boundary).
function buildResolutionAudit({ left, right, sides, ids, matched, withdrawnOnBoth, appeared, vanished, unexplainedConflicts, retracted, half }) {
  const sideStats = {};
  const namespaces = {};
  const keyMap = new Map(); // canonical key -> { formats: Map<ns, Set<raw>>, qualifiers: Set<string>, sides: Set<string> }

  [left, right].forEach(({ state, rows }, idx) => {
    const side = sides[idx];
    const rawOriginals = state.raw.filter(e => !e.errorDeclaration).length;
    const rawDeclarations = state.raw.filter(e => !!e.errorDeclaration).length;
    const rowOriginals = [...rows.values()].filter(r => r.event && !r.event.errorDeclaration).length;
    const rowDeclarations = [...rows.values()].filter(r => !!r.declaration).length;
    const droppedCount = Math.max(0, (rawOriginals - rowOriginals) + (rawDeclarations - rowDeclarations));
    sideStats[side] = {
      rawInputEvents: state.raw.length + (state.replayed || 0),
      replayedDuplicates: state.replayed || 0,
      distinctRawRecords: state.raw.length,
      rawOriginals,
      rawDeclarations,
      resolvedUniqueEvents: rows.size,
      pairedDeclarations: state.raw.length - rows.size,
      droppedCount,
      conservationHolds: droppedCount === 0 && (state.raw.length === rowOriginals + rowDeclarations),
    };

    for (const raw of collectIdentifiersFromEvents(state.raw)) {
      const ns = idNamespaceOf(raw);
      namespaces[ns] = (namespaces[ns] || 0) + 1;
      const k = keyOf(raw);
      if (!keyMap.has(k)) keyMap.set(k, { key: k, formats: new Map(), rawBySide: new Map(), qualifiers: new Set() });
      const slot = keyMap.get(k);
      if (!slot.formats.has(ns)) slot.formats.set(ns, new Set());
      slot.formats.get(ns).add(raw);
      if (!slot.rawBySide.has(side)) slot.rawBySide.set(side, new Set());
      slot.rawBySide.get(side).add(raw);
      const q = JSON.stringify(beside(raw));
      slot.qualifiers.add(q);
    }
  });

  let crossFormatEquivalentKeys = 0;
  const cardinalityAmbiguities = [];
  for (const slot of keyMap.values()) {
    if (slot.formats.size > 1) crossFormatEquivalentKeys++;
    const sameFormatCollisions = [];
    for (const [ns, set] of slot.formats.entries()) {
      if (set.size > 1) sameFormatCollisions.push({ namespace: ns, rawSpellings: [...set].sort() });
    }
    const qualifierConflict = slot.qualifiers.size > 1;
    if (sameFormatCollisions.length > 0 || qualifierConflict) {
      cardinalityAmbiguities.push({
        canonicalKey: slot.key,
        reason: qualifierConflict ? 'QUALIFIER_COLLISION' : 'SAME_NAMESPACE_MANY_TO_ONE',
        sameFormatCollisions,
        distinctQualifierSets: slot.qualifiers.size,
      });
    }
  }
  cardinalityAmbiguities.sort((a, b) => compareText(a.canonicalKey, b.canonicalKey));

  const conflictIds = new Set(unexplainedConflicts.map(c => c.eventID));
  const halfSet = new Set(half);
  const supported = matched.length + withdrawnOnBoth.length;
  const conflict = conflictIds.size;
  const refuted = retracted - [...conflictIds].filter(id => halfSet.has(id)).length;
  const inconclusive = [...appeared, ...vanished].filter(x => !conflictIds.has(x.eventID)).length;
  const totalClassified = supported + refuted + inconclusive + conflict;

  return {
    schema: 'epcis/resolution-audit/1.0',
    conservation: {
      sides: sideStats,
      unionEventCount: ids.length,
      partitionTotal: totalClassified,
      partitionComplete: totalClassified === ids.length,
      allSidesConserved: Object.values(sideStats).every(s => s.conservationHolds),
    },
    identifiers: {
      canonicalKeysObserved: keyMap.size,
      crossFormatEquivalentKeys,
      namespaceCounts: namespaces,
      cardinalityAmbiguityCount: cardinalityAmbiguities.length,
      cardinalityAmbiguities: cardinalityAmbiguities.slice(0, 20),
    },
    evidenceSummary: { supported, refuted, inconclusive, conflict },
    notAnswered: [...RECONCILE_NOT_ANSWERED],
  };
}

const SIDES = { partner: ['left', 'right'], revisit: ['before', 'after'] };
const WHERE = { left: 'on the left', right: 'on the right', before: 'before', after: 'after' };
const UNITS = ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'];
const AMOUNTS = ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'];

// How each field of the standard is compared. One without a kind has to be the same.
const KIND = new Map(Object.entries({
  address: 'id parentID transformationID deviceID deviceMetadata rawData dataProcessingMethod bizRules uriValue microorganism chemicalSubstance coordinateReferenceSystem',
  term: 'type bizStep disposition exception component reason',
  time: 'eventTime declarationTime time startTime endTime',
  offset: 'eventTimeZoneOffset',
  addresses: UNITS.join(' ') + ' certificationInfo correctiveEventIDs',
  terms: 'set unset',
  typed: 'bizTransactionList sourceList destinationList',
  amounts: AMOUNTS.join(' '),
  parts: 'readPoint bizLocation persistentDisposition ilmd errorDeclaration sensorMetadata',
  elements: 'sensorElementList',
  reports: 'sensorReport',
}).flatMap(([kind, names]) => names.split(' ').map(name => [name, kind])));
const NUMBERS = ['value', 'minValue', 'maxValue', 'meanValue', 'percValue', 'sDev'];
const TIMES = ['time', 'startTime', 'endTime'];
// The worst one gives the code of an event with several differences.
const CODES = ['CLOCK_SKEW_EXCEEDED', 'EVENT_ORDER_EXCHANGED', 'QUANTITY_OR_SENSOR_DISAGREEMENT', 'EVENT_PAYLOAD_CONFLICT', 'DECLARATION_CONFLICT'];
const SHOWN = 10; // differences that are written out for one event
// What a conversion may change in the last digits of a double.
const NOISE = 1e-12;

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const none = v => v === undefined || (v !== null && typeof v === 'object' && !Object.keys(v).length);
const shown = v => { const text = v === undefined ? 'missing' : JSON.stringify(v); return text.length > 160 ? text.slice(0, 160) + '…' : text; };

// The same for all identifiers inside a value of one's own.
function besideWithin(value) {
  const found = new Map();
  (function read(x) {
    if (x !== null && typeof x === 'object') return Object.values(x).forEach(read);
    if (typeof x !== 'string') return;
    const id = x.trim();
    for (const [k, v] of Object.entries(beside(id))) {
      const at = keyOf(id) + ' ' + k;
      if (found.has(at)) found.get(at).push(v); else found.set(at, [v]);
    }
  })(value);
  return Object.fromEntries([...found].map(([at, list]) => [at, list.sort().join('\n')]));
}
function sameBeside(p, q) {
  const names = Object.keys({ ...p, ...q });
  if (names.some(k => Object.hasOwn(p, k) && Object.hasOwn(q, k) && p[k] !== q[k])) return null;
  return [names.every(k => Object.hasOwn(p, k) && Object.hasOwn(q, k)) ? 'IDENTIFIER_FORMAT_EQUIVALENT' : 'IDENTIFIER_DETAIL_ON_ONE_SIDE_ONLY'];
}
// Why two texts name the same thing. Nothing when they do not.
function sameThing(x, y) {
  if (x === y) return ['']; // one text
  return keyOf(x) === keyOf(y) ? sameBeside(beside(x), beside(y)) : null;
}
const wordKey = (x, ext) => (x === undefined ? '' : lookup(x)?.entry.term ?? plain(expand(x, ext)));

// As eventid.cjs compares names and values of fields of one's own: the prefix
// is an abbreviation, and nobody here knows what the value is.
const fullName = (name, ext) => expand(name, ext).replace(/^urn:epcglobal:cbv:mda:?/, PREDECLARED.cbvmda)
  .replace(/^https:\/\/(?:www\.)?gs1\.org\/voc\//, PREDECLARED.gs1);
function ownText(value, ext) {
  if (Array.isArray(value)) return '[' + value.map(x => ownText(x, ext)).join() + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.entries(value).map(([k, v]) => JSON.stringify(k.includes(':') ? fullName(k, ext) : k) + ':' + ownText(v, ext)).sort().join() + '}';
}
function ownFields(obj, ext) {
  const found = new Map();
  for (const [k, v] of Object.entries(obj)) {
    if (!k.includes(':')) continue;
    let full = fullName(k, ext);
    // Two prefixes may stand for one address. Neither field may get lost.
    while (found.has(full)) full += ' ';
    found.set(full, [k, v]);
  }
  return found;
}
// The standard has one text for "a" and ["a"], for 5 and "5", and none for a
// comment. It reads 0100 as 100, which is another number to most people.
function hashText([name, value], ext) {
  const respelled = new Set();
  try {
    const text = preHash({ ilmd: name === undefined ? {} : { [name]: value } }, ext, respelled);
    return respelled.size ? null : text.slice('ilmd'.length);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return null;
  }
}

// An amount to sort by, whatever its unit.
function size(value, unit) {
  if (value === undefined || !unit) return value ?? -Infinity;
  try { return convertUnit(value, unit, unit).siValue; } catch (e) { if (!(e instanceof ProfileError)) throw e; return value; }
}
const dimension = unit => { try { return convertUnit(1, unit || 'C62', unit || 'C62').dimension; } catch (e) { if (!(e instanceof ProfileError)) throw e; return unit; } };
function byOrder({ order: a }, { order: b }) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] === undefined || a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * What two copies of one event say differently:
 * { reasons: Map of reason -> fields, conflicts: [{ field, code, detail }], more, codes, seconds }.
 * a and b are { event, declaration, ext }. rule has the tolerances, the names of
 * the sides, and moved: whether a prefix has two addresses.
 */
function compare(a, b, { clockSkewSec, unitTolerance, sides, moved }) {
  const ext = [a.ext, b.ext], [here, there] = sides.map(x => WHERE[x]);
  const found = { reasons: new Map(), conflicts: [], more: 0, codes: new Set(), seconds: 0 };
  const top = at => /^[A-Za-z]+(?=[.[]|$)/.exec(at)?.[0] ?? at;
  const say = (at, reason) => { if (!reason) return; if (!found.reasons.has(reason)) found.reasons.set(reason, new Set()); found.reasons.get(reason).add(top(at)); };
  const codeOf = at => (at === 'eventTime' ? 'CLOCK_SKEW_EXCEEDED' : /^(?:\w*[qQ]uantityList|sensorElementList)\b/.test(at) ? 'QUANTITY_OR_SENSOR_DISAGREEMENT'
    : at.startsWith('errorDeclaration') ? 'DECLARATION_CONFLICT' : 'EVENT_PAYLOAD_CONFLICT');
  const differ = (at, detail) => {
    const code = codeOf(at);
    found.codes.add(code);
    if (found.conflicts.length < SHOWN) found.conflicts.push({ field: at, code, detail }); else found.more++;
  };
  const unlike = (at, x, y) => differ(at, `${at} is ${shown(x)} ${here} and ${shown(y)} ${there}`);

  // A list in which the order says nothing. key() is the same for every
  // spelling of a member, and like() gives the reasons why two members with one
  // key are the same, or nothing when they are not.
  function members(at, x, y, key, like) {
    const lists = [x, y].map((v, i) => [].concat(v).map((m, n) => ({ m, n, key: key(m, ext[i]), text: JSON.stringify(m) })));
    const [p, q] = lists.map(list => [...list].sort((r, s) => compareText(r.key, s.key) || compareText(r.text, s.text)));
    const only = [[], []], why = new Set();
    for (let i = 0, j = 0; i < p.length || j < q.length;) {
      const order = i === p.length ? 1 : j === q.length ? -1 : compareText(p[i].key, q[j].key), reasons = order ? null : like(p[i].m, q[j].m);
      if (reasons) reasons.forEach(reason => why.add(reason));
      if (reasons && p[i].n !== q[j].n) why.add('LIST_ORDER_EQUIVALENT');
      if (!reasons && order <= 0) only[0].push(p[i]);
      if (!reasons && order >= 0) only[1].push(q[j]);
      if (order <= 0) i++;
      if (order >= 0) j++;
    }
    if (only[0].length || only[1].length) {
      const some = list => (list.length ? list.sort((r, s) => r.n - s.n).slice(0, 3).map(r => shown(r.m)).join(', ') + (list.length > 3 ? ' and ' + (list.length - 3) + ' more' : '') : 'nothing');
      return differ(at, `${at} has ${some(only[0])} only ${here} and ${some(only[1])} only ${there}`);
    }
    // The standard takes one text as well as a list with one text in it.
    if (Array.isArray(x) !== Array.isArray(y)) why.add('LIST_OF_ONE_EQUIVALENT');
    why.forEach(reason => say(at, reason));
  }

  // Entries that are about the same thing are paired by time and size, so that
  // two of them cannot change places without a word.
  function pairUp(at, x, y, about, order, two) {
    if (x.length !== y.length) return differ(at, `${at} has ${x.length} entries ${here} and ${y.length} ${there}, so they were not compared one by one`);
    const groups = new Map(), rest = [[], []];
    [x, y].forEach((list, i) => list.forEach((item, n) => {
      const key = about(item, ext[i]);
      if (!groups.has(key)) groups.set(key, [[], []]);
      groups.get(key)[i].push({ item, n, order: order(item) });
    }));
    let turned = false;
    for (const [p, q] of groups.values()) {
      p.sort(byOrder); q.sort(byOrder);
      for (let k = 0; k < Math.max(p.length, q.length); k++) {
        if (p[k] && q[k]) { turned ||= p[k].n !== q[k].n; two(at + '[' + p[k].n + ']', p[k].item, q[k].item); }
        else if (p[k]) rest[0].push(p[k]); else rest[1].push(q[k]);
      }
    }
    if (turned) say(at, 'LIST_ORDER_EQUIVALENT');
    // What is left has no counterpart. In its own order, to name the field that differs.
    const [p, q] = rest.map(list => list.sort((r, s) => r.n - s.n));
    p.forEach(({ item, n }, k) => {
      const before = found.conflicts.length + found.more;
      two(at + '[' + n + ']', item, q[k].item);
      if (found.conflicts.length + found.more === before) unlike(at + '[' + n + ']', item, q[k].item);
    });
  }

  // unitTolerance is a share of the amount. A temperature is compared in degrees
  // Celsius whatever its unit, and 0 degrees are not nothing, so there the share is one of at least one degree.
  function amount(at, x, unitX, y, unitY, { exact = false, spread = false, measurement } = {}) {
    if (x === y && unitX === unitY) return;
    const said = (v, unit) => (v === undefined ? 'missing' : v + (unit ? ' ' + unit : ' without a unit'));
    const no = (why = '') => differ(at, `${at} is ${said(x, unitX)} ${here} and ${said(y, unitY)} ${there}${why && ': ' + why}`);
    if (x === undefined || y === undefined || !unitX !== !unitY || (exact && unitX === unitY)) return no();
    const degrees = !!unitX && canConvert(unitX, 'CEL') && canConvert(unitY, 'CEL'), to = degrees ? 'CEL' : unitY;
    const read = (v, unit) => (unit === to ? v : convertUnit(v, unit, to, { measurement }).value - (spread ? convertUnit(0, unit, to, { measurement }).value : 0));
    let p, q;
    try { [p, q] = [read(x, unitX), read(y, unitY)]; } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return no(e.reason);
    }
    const apart = Math.abs(p - q), of = Math.max(Math.abs(p), Math.abs(q), degrees && !spread ? 1 : 0);
    if (apart > Math.max(unitTolerance, NOISE) * of) return no(unitX === unitY ? '' : `${p} and ${q} ${to}`);
    if (unitX !== unitY) say(at, 'UNIT_CONVERSION_EQUIVALENT');
    if (unitX === unitY || apart > NOISE * of) say(at, 'MEASUREMENT_WITHIN_TOLERANCE');
  }

  function fields(at, x, y) {
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
      if (k.includes(':')) continue;
      const [p, q] = [x[k], y[k]];
      if (none(p) && none(q)) { if (p === undefined || q === undefined) say(at + k, 'EMPTY_FIELD_EQUIVALENT'); }
      else if (none(p) || none(q)) unlike(at + k, p, q);
      else by[KIND.get(k) || 'value'](at + k, p, q);
    }
    const [p, q] = [x, y].map((obj, i) => ownFields(obj, ext[i]));
    for (const full of new Set([...p.keys(), ...q.keys()])) {
      const [one, other] = [p.get(full) || [], q.get(full) || []], name = at + (moved ? full : one[0] ?? other[0]);
      if (one.length && other.length && ownText(one[1], ext[0]) === ownText(other[1], ext[1])) {
        if (one[0] !== other[0] || ownText(one[1], {}) !== ownText(other[1], {})) say(name, 'PREFIX_NAME_EQUIVALENT');
      } else {
        // The hash reads a serial number without the lot beside it.
        const text = hashText(one, ext[0]), why = text !== null && text === hashText(other, ext[1]) && sameBeside(besideWithin(one[1]), besideWithin(other[1]));
        if (!why) { unlike(name, one[1], other[1]); continue; }
        say(name, 'EQUAL_BY_EVENT_HASH');
        if (why[0] === 'IDENTIFIER_DETAIL_ON_ONE_SIDE_ONLY') say(name, why[0]);
      }
    }
  }

  const reference = m => m.bizTransaction ?? m.source ?? m.destination;
  const by = {
    value: (at, x, y) => { if (!sameContent(x, y)) unlike(at, x, y); },
    address: (at, x, y) => { const why = sameThing(x, y); if (why) say(at, why[0]); else unlike(at, x, y); },
    term: (at, x, y) => { if (wordKey(x, ext[0]) !== wordKey(y, ext[1])) unlike(at, x, y); else if (x !== y) say(at, 'VOCABULARY_FORMAT_EQUIVALENT'); },
    time: (at, x, y) => {
      if (x === y) return;
      const seconds = Number(instant(y) - instant(x)) / 1e6;
      if (at === 'eventTime') found.seconds = seconds;
      if (!seconds) say(at, 'TIME_FORMAT_EQUIVALENT');
      else if (Math.abs(seconds) <= clockSkewSec) say(at, 'CLOCK_SKEW_WITHIN_TOLERANCE');
      else differ(at, `${at} differs by ${seconds}s (tolerance ${clockSkewSec}s)`);
    },
    // Both name the moment itself in full, so this is only the local time of the place.
    offset: (at, x, y) => { if (x !== y) say(at, 'TIMEZONE_OFFSET_REPRESENTATION'); },
    addresses: (at, x, y) => members(at, x, y, keyOf, sameThing),
    terms: (at, x, y) => members(at, x, y, wordKey, (p, q) => [p !== q && 'VOCABULARY_FORMAT_EQUIVALENT']),
    typed: (at, x, y) => members(at, x, y, (m, prefixes) => wordKey(m.type, prefixes) + ' ' + keyOf(reference(m)), (p, q) => {
      const why = sameThing(reference(p), reference(q));
      return why && [...why, p.type !== q.type && 'VOCABULARY_FORMAT_EQUIVALENT'];
    }),
    parts: (at, x, y) => fields(at + '.', x, y),
    // A number without a unit counts pieces, and so do C62 and units that the
    // table does not have, such as boxes. One piece more is one piece more.
    amounts: (at, x, y) => pairUp(at, x, y, q => keyOf(q.epcClass) + ' ' + (q.quantity === undefined ? '' : dimension(q.uom)), q => [size(q.quantity, q.uom)], (name, p, q) => {
      by.address(name + '.epcClass', p.epcClass, q.epcClass);
      if (p.quantity === q.quantity && p.uom !== q.uom && [p, q].every(z => (z.uom || 'C62') === 'C62')) say(name, 'UNIT_CONVERSION_EQUIVALENT');
      else amount(name, p.quantity, p.uom, q.quantity, q.uom, { exact: p.uom === 'C62' || !canConvert(p.uom, p.uom) });
    }),
    elements: (at, x, y) => {
      pairUp(at, x, y, aboutElement, orderOfElement, (name, p, q) => { around = [p, q].map(el => el.sensorMetadata); fields(name + '.', p, q); });
      // A clock that is off moves all readings of a device alike, so their order says which state came last.
      for (const list of readings.values()) {
        const i = list.sort(byOrder).findIndex(({ order }, k) => k && order[1] < list[k - 1].order[1]);
        if (i > 0) differ(list[i].at, `${list[i].at} is after ${list[i - 1].at} ${here} and before it ${there}`);
      }
    },
    reports: (at, x, y) => pairUp(at, x, y, aboutReport, orderOfReport, report),
  };
  // What one device said about one property: the two times of each reading.
  const readings = new Map();
  let around = [];
  function reading(at, ...reports) {
    const [p, q] = reports.map((r, i) => ({ ...around[i], ...r })), order = [p, q].map(r => r.time ?? r.endTime ?? r.startTime);
    if (order.includes(undefined)) return;
    const series = JSON.stringify([...['deviceID', 'microorganism', 'chemicalSubstance'].map(k => p[k] && keyOf(p[k])), ...['type', 'component'].map(k => wordKey(p[k], ext[0]))]);
    if (!readings.has(series)) readings.set(series, []);
    readings.get(series).push({ at, order: order.map(instant) });
  }

  // What an entry is about: everything but times and numbers.
  const about = (obj, prefixes, but) => Object.entries(obj).filter(([k, v]) => !but.includes(k) && !none(v)).map(([k, v]) => {
    const kind = KIND.get(k);
    return k.includes(':') ? hashText([k, v], prefixes) ?? fullName(k, prefixes) + '=' + ownText(v, prefixes) : k + '=' + (kind === 'address' ? keyOf(v) : kind === 'term' ? wordKey(v, prefixes) : JSON.stringify(v));
  }).filter(Boolean).sort().join('\n');
  const aboutReport = (r, prefixes) => about(r, prefixes, ['uom', ...TIMES, ...NUMBERS]) + '\n' + NUMBERS.filter(k => k in r);
  const aboutElement = (el, prefixes) => JSON.stringify([about(el.sensorMetadata || {}, prefixes, TIMES), about(el, prefixes, ['sensorMetadata', 'sensorReport']),
    el.sensorReport.map(r => aboutReport(r, prefixes)).sort()]);
  const times = obj => TIMES.map(k => (obj?.[k] === undefined ? -Infinity : Number(instant(obj[k]))));
  const orderOfReport = r => [...times(r), ...NUMBERS.map(k => size(r[k], r.uom))];
  const orderOfElement = el => [...times(el.sensorMetadata), ...el.sensorReport.map(r => ({ order: orderOfReport(r) })).sort(byOrder).flatMap(r => r.order)];

  function report(at, x, y) {
    const bare = r => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'uom' && !NUMBERS.includes(k)));
    fields(at + '.', bare(x), bare(y));
    const type = lookup(x.type)?.entry.term, numbers = NUMBERS.filter(k => k in x || k in y);
    for (const k of numbers) amount(at + '.' + k, x[k], x.uom, y[k], y.uom, { measurement: type, exact: type === 'Count', spread: k === 'sDev' });
    if (!numbers.length && x.uom !== y.uom) unlike(at + '.uom', x.uom, y.uom);
    reading(at, x, y);
  }

  const written = [a, b].map(({ event }) => asWritten(event));
  const [one, other] = written.map(({ eventID, recordTime, errorDeclaration, ...said }) => said);
  if (moved || !sameContent(one, other)) {
    const [x, y] = [a, b].map(({ event: { eventID, recordTime, errorDeclaration, ...said } }) => said);
    fields('', x, y);
    // A prefix in an identifier is written out before anything is compared.
    if (!found.reasons.size && !found.codes.size && !sameContent(one, other)) say('identifiers', 'IDENTIFIER_FORMAT_EQUIVALENT');
  }
  if (written[0].eventID !== written[1].eventID) say('eventID', written.every(x => x.eventID !== undefined) ? 'IDENTIFIER_FORMAT_EQUIVALENT' : 'EVENT_ID_ON_ONE_SIDE_ONLY');
  if (a.declaration && b.declaration) by.parts('errorDeclaration', a.declaration.errorDeclaration, b.declaration.errorDeclaration);
  return found;
}

// Both sides, each event under one ID. An eventID in two spellings is one, and
// an event without an eventID is the event of the other side that says the same.
// The reader settles both for several documents, so it also reads all of them together.
function readSides(documents, sides) {
  const states = documents.map((docs, i) => {
    try { return history(docs); } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      throw new ProfileError(sides[i] + ': ' + e.path, e.reason, e.code);
    }
  });
  const { rows } = assertions(documents.flat(), ignore, (i, e) => { throw e; });
  const named = new Map(rows.flatMap(({ event }) => [[asWritten(event), event.eventID], ...(isDerived(event.eventID) ? [] : [[oneSpelling(event.eventID), event.eventID]])]));
  return states.map(state => {
    const ext = state.context[1] || {}, found = new Map(), own = new Map();
    for (const event of [...state.raw].sort((x, y) => isDerived(x.eventID) - isDerived(y.eventID))) {
      let id = (isDerived(event.eventID) ? named.get(asWritten(event)) : named.get(oneSpelling(event.eventID))) ?? event.eventID;
      // The other side may give this ID to what is here another event.
      if ((own.get(id) ?? event.eventID) !== event.eventID) id = event.eventID;
      own.set(id, event.eventID);
      if (!found.has(id)) found.set(id, { ext });
      const row = found.get(id);
      if (event.errorDeclaration) row.declaration = event; else row.event = event;
    }
    // A declaration repeats what its event said.
    for (const row of found.values()) row.event ||= row.declaration;
    return { state, ext, rows: found };
  });
}

// The goods, containers and process of an event. The number of a kind of goods names none of them.
// A reading without goods is about its device, or about the place when it names none.
function goodsOf(ev) {
  let ids = [ev.parentID, ev.transformationID, ...UNITS.flatMap(k => ev[k] || []), ...AMOUNTS.flatMap(k => (ev[k] || []).map(q => q.epcClass))].filter(Boolean);
  if (!ids.length && ev.sensorElementList) {
    ids = ev.sensorElementList.flatMap(el => [el.sensorMetadata, ...el.sensorReport]).flatMap(x => x?.deviceID ?? []);
    if (!ids.length && ev.readPoint) ids = [ev.readPoint.id];
  }
  return new Set(ids.flatMap(id => { const { key, lot, level } = describe(id); return level === 'class' ? [] : lot ? [key, lot] : [key]; }));
}

// Within the tolerance two events about the same goods may stand in another
// order, and a trace then follows the goods to another place. Returns the pairs
// whose own time moved, each with one event that it changed places with.
function exchanged(pairs) {
  const about = new Map(), found = new Map();
  if (!pairs.some(x => x.found.seconds)) return found;
  for (const x of pairs) {
    x.at = [x.left, x.right].map(({ event }) => instant(event.eventTime));
    // Only one of the two sides may name the lot.
    for (const key of new Set([x.left, x.right].flatMap(({ event }) => [...goodsOf(event)]))) if (about.has(key)) about.get(key).push(x); else about.set(key, [x]);
  }
  for (const [key, list] of about) {
    if (list.length < 2 || !list.some(x => x.found.seconds)) continue;
    // Forwards against the latest one before, and backwards against the earliest one after.
    for (const sign of [1n, -1n]) {
      const late = (x, i) => sign * x.at[i];
      list.sort((x, y) => (late(x, 0) < late(y, 0) ? -1 : Number(late(x, 0) > late(y, 0))));
      let latest = null;
      for (let from = 0, to; from < list.length; from = to) {
        for (to = from; to < list.length && list[to].at[0] === list[from].at[0]; to++) {
          if (latest && late(latest, 1) > late(list[to], 1) && list[to].found.seconds && !found.has(list[to])) found.set(list[to], { other: latest.id, key, first: sign > 0n });
        }
        for (let i = from; i < to; i++) if (!latest || late(list[i], 1) > late(latest, 1)) latest = list[i];
      }
    }
  }
  return found;
}

function catalogRelation(leftIds, rightIds) {
  let inBoth = 0;
  for (const id of leftIds) if (rightIds.has(id)) inBoth++;
  if (inBoth === leftIds.size && inBoth === rightIds.size) return 'equal';
  if (inBoth === leftIds.size) return 'subset';
  if (inBoth === rightIds.size) return 'superset';
  return inBoth === 0 ? 'disjoint' : 'overlapping';
}

function reconcileDocumentSets(leftDocs, rightDocs, options = {}) {
  const mode = options.mode === 'revisit' ? 'revisit' : 'partner', sides = SIDES[mode], [here, there] = sides.map(x => WHERE[x]);
  const { clockSkewSec = 60, unitTolerance = 0.001, auditResolution = false } = options;
  check(typeof auditResolution === 'boolean', 'auditResolution', 'expected a boolean', 'InvalidInput');
  [leftDocs, rightDocs].forEach((docs, i) => check(Array.isArray(docs) && docs.length > 0, sides[i], 'supply at least one EPCIS document', 'InvalidInput'));
  check(Number.isFinite(clockSkewSec) && clockSkewSec >= 0, 'clockSkewSec', 'expected a non-negative number', 'InvalidInput');
  // With 1, every amount would be as good as any other.
  check(Number.isFinite(unitTolerance) && unitTolerance >= 0 && unitTolerance < 1, 'unitTolerance', 'expected a fraction from 0 to below 1, such as 0.01 for one percent', 'InvalidInput');

  const [left, right] = readSides([leftDocs, rightDocs], sides);
  const prefixes = [...new Set([left, right].flatMap(x => Object.keys(x.ext)))].filter(k => !k.includes(':'));
  const rule = { clockSkewSec, unitTolerance, sides, moved: prefixes.some(k => left.ext[k] !== right.ext[k]) };
  const ids = [...new Set([...left.rows.keys(), ...right.rows.keys()])].sort(compareText);
  const pairs = ids.filter(id => left.rows.has(id) && right.rows.has(id)).map(id => {
    const [l, r] = [left.rows.get(id), right.rows.get(id)];
    return { id, left: l, right: r, found: compare(l, r, rule) };
  });
  const inUse = pairs.filter(x => !x.left.declaration && !x.right.declaration);
  const turned = exchanged(inUse.filter(x => !x.found.codes.has('CLOCK_SKEW_EXCEEDED')));
  for (const [{ found }, { other, key, first }] of turned) {
    found.codes.add('EVENT_ORDER_EXCHANGED');
    found.conflicts.unshift({ field: 'eventTime', code: 'EVENT_ORDER_EXCHANGED', detail: `eventTime differs by ${found.seconds}s, which is within the tolerance of ${clockSkewSec}s, ` +
      `but the event is ${first ? 'after' : 'before'} ${other} ${here} and ${first ? 'before' : 'after'} it ${there}. Both are about ${key}` });
  }

  const matched = [], withdrawnOnBoth = [], appeared = [], vanished = [], explainedDifferences = [], unexplainedConflicts = [];
  const compared = new Map(pairs.map(x => [x.id, x])), brief = (id, { event }) => ({ eventID: id, type: event.type });
  const replacements = row => row.declaration.errorDeclaration.correctiveEventIDs || [];
  const half = []; // withdrawn on one side, and the other side still has it in use
  let resurrected = 0, retracted = 0, known = 0;
  const explain = (id, reasons, found, more = {}) => explainedDifferences.push({ eventID: id, reasons: [...reasons, ...(found ? found.reasons.keys() : [])],
    ...(found?.reasons.size ? { fields: [...new Set([...found.reasons.values()].flatMap(x => [...x]))] } : {}),
    ...(found?.seconds ? { clockSkewSeconds: found.seconds } : {}), ...more });
  const conflict = (id, { conflicts, codes, more }, withdrawnOn) => {
    const details = conflicts.slice(0, 5).map(x => x.detail), rest = conflicts.length + more - details.length;
    unexplainedConflicts.push({ eventID: id, code: CODES.find(x => codes.has(x)), ...(withdrawnOn ? { withdrawnOn } : {}), detail: details.join('; ') + (rest ? '; and ' + rest + ' more' : ''),
      differences: conflicts, ...(more ? { omittedDifferences: more } : {}) });
  };
  for (const id of ids) {
    const l = left.rows.get(id), r = right.rows.get(id);
    if (l && r) {
      const { found } = compared.get(id), withdrawn = [l, r].map(x => !!x.declaration);
      if (withdrawn[0] && !withdrawn[1] && mode === 'revisit') {
        // A withdrawal is final, so a later export cannot lack it.
        resurrected++;
        appeared.push({ ...brief(id, r), eventTime: r.event.eventTime });
        unexplainedConflicts.push({ eventID: id, code: 'UNEXPLAINED_RESURRECTION', detail: 'event retracted by errorDeclaration in earlier snapshot reappeared active in later snapshot' });
        continue;
      }
      const one = withdrawn[0] !== withdrawn[1];
      if (one) { retracted++; half.push(id); }
      if (found.codes.size) { known++; conflict(id, found, one ? sides[withdrawn[0] ? 0 : 1] : withdrawn[0] ? 'both' : null); continue; }
      const status = found.reasons.size ? 'explained' : 'exact';
      if (one) {
        explain(id, [withdrawn[1] ? 'RETRACTED_BY_ERROR_DECLARATION' : 'RETRACTED_ON_LEFT_BY_ERROR_DECLARATION'], found, { correctiveEventIDs: replacements(withdrawn[1] ? r : l) });
        continue;
      }
      (withdrawn[0] ? withdrawnOnBoth : matched).push({ ...brief(id, l), status });
      if (found.reasons.size) explain(id, [], found);
    } else if (l && mode === 'revisit') {
      vanished.push({ ...brief(id, l), eventTime: l.event.eventTime, ...(l.declaration ? { withdrawn: true } : {}) });
      unexplainedConflicts.push({ eventID: id, code: 'UNEXPLAINED_VANISHED', detail: l.declaration ? 'event that was withdrawn in the earlier snapshot is not in the later one, and neither is its errorDeclaration'
        : 'event present in earlier snapshot disappeared without an errorDeclaration in the later snapshot' });
    } else if ((l || r).declaration) {
      retracted++;
      explain(id, [mode === 'revisit' ? 'APPEARED_ALREADY_RETRACTED' : l ? 'RETRACTED_ON_LEFT_UNKNOWN_ON_RIGHT' : 'RETRACTED_ON_RIGHT_UNKNOWN_ON_LEFT'], null, { correctiveEventIDs: replacements(l || r) });
    } else (l ? vanished : appeared).push({ ...brief(id, l || r), eventTime: (l || r).event.eventTime });
  }

  const nUnexplained = unexplainedConflicts.length, lone = appeared.length + vanished.length, gone = mode === 'revisit' ? vanished.length : 0;
  const effective = [left, right].map(({ rows }) => new Set([...rows].filter(([, x]) => !x.declaration).map(([id]) => id)));
  // The relation is one of event IDs. Two sides that contradict each other are not equal, and none holds the other.
  let relation = effective.every(x => x.size) ? catalogRelation(...effective) : null;
  if ((known && relation !== 'disjoint' || nUnexplained && relation === 'equal') && relation) relation = 'overlapping';

  const alerts = [], notices = [];
  const alert = (reason, detail, list, more = {}) => { if (list.length) alerts.push({ reason, detail, count: list.length, examples: list.slice(0, 5), ...more }); };
  [left, right].forEach(({ state, rows }, i) => {
    const side = sides[i], own = x => ({ ...x, side });
    if (!rows.size) alerts.push({ reason: 'NO_EVENTS', detail: `there is no event ${side === 'before' ? 'in the earlier snapshot' : side === 'after' ? 'in the later snapshot' : WHERE[side]}, so nothing was compared`, side });
    else if (!effective[i].size) alerts.push({ reason: 'NO_EVENT_IN_USE', detail: 'every event of this side was withdrawn, so only the withdrawals were compared', side });
    alert('MISSING_ORIGINALS', 'these events are here with their errorDeclaration only, so what they said is known from the declaration alone', state.absentOriginals, { side });
    alert('UNRESOLVED_CORRECTIONS', 'an errorDeclaration names these events as replacements, and this side does not have them', state.unresolved, { side });
    // A name that such a context may define has an alert of its own where it occurs.
    const address = x => x.reason === 'CONTEXT_NOT_READ';
    alerts.push(...state.alerts.filter(x => x.reason !== 'NO_EVENTS' && !address(x)).map(own));
    notices.push(...[...state.alerts.filter(address), ...state.notices].map(own));
  });
  const read = alerts.length;
  alert('UNEXPLAINED_CONFLICTS', `${nUnexplained} event conflict(s) could not be reconciled within stated tolerances`, unexplainedConflicts.map(c => c.eventID));
  if (mode === 'partner') alert('PARTNER_SET_ASYMMETRY', `${appeared.length} event(s) only on right, ${vanished.length} event(s) only on left`, [...appeared, ...vanished].map(x => x.eventID));
  // A later snapshot may withdraw an event. Two partners who do not agree on it tell two histories.
  if (mode === 'partner') alert('WITHDRAWN_ON_ONE_SIDE', `${half.length} event(s) were withdrawn on one side, and the other side still has them in use`, half);
  alert('UNEXPLAINED_VANISHED', `${gone} event(s) disappeared between snapshots without errorDeclaration`, unexplainedConflicts.filter(x => x.code === 'UNEXPLAINED_VANISHED').map(x => x.eventID));
  alert('UNEXPLAINED_RESURRECTION', `${resurrected} retracted event(s) reappeared active in later snapshot`, unexplainedConflicts.filter(x => x.code === 'UNEXPLAINED_RESURRECTION').map(x => x.eventID));

  // A check that had nothing to look at did not pass.
  const having = (...codes) => pairs.filter(x => codes.some(code => x.found.codes.has(code))).length;
  const explainedBy = (...reasons) => pairs.filter(x => !x.found.codes.size && reasons.some(reason => x.found.reasons.has(reason))).length;
  const status = (conflicts, explained, looked = pairs.length) => (conflicts ? 'conflict' : !looked ? 'skipped' : explained ? 'explained' : 'passed');
  const measured = pairs.filter(x => [x.left, x.right].some(({ event }) => event.sensorElementList || AMOUNTS.some(k => event[k]))).length;
  const late = having('CLOCK_SKEW_EXCEEDED'), skewed = explainedBy('CLOCK_SKEW_WITHIN_TOLERANCE'), unlike = having('QUANTITY_OR_SENSOR_DISAGREEMENT');
  const converted = explainedBy('UNIT_CONVERSION_EQUIVALENT', 'MEASUREMENT_WITHIN_TOLERANCE'), payload = having('EVENT_PAYLOAD_CONFLICT'), respelled = explainedBy('IDENTIFIER_FORMAT_EQUIVALENT');
  const declared = [left, right].some(({ rows }) => [...rows.values()].some(x => x.declaration)), quarrels = unexplainedConflicts.filter(x => x.withdrawnOn === 'both').length;
  const checked = [
    { check: 'input_reading', status: read ? 'incomplete' : 'passed', count: read,
      detail: read ? 'what the reader could not read or found odd is in alerts, with its side' : 'the events of both sides were read in full' },
    { check: 'event_id_alignment', status: status((mode === 'partner' ? lone : gone) + resurrected, 0, ids.length), count: ids.length,
      detail: `${inUse.length} shared, ${appeared.length} appeared, ${vanished.length} vanished` },
    { check: 'error_declaration_lineage', status: status(resurrected + quarrels, retracted, declared), count: retracted + resurrected + quarrels,
      detail: !declared ? 'no errorDeclaration' : `${withdrawnOnBoth.length} event(s) withdrawn on both sides alike, ${quarrels} not alike; ${retracted} withdrawn on one side only, ${resurrected} active again without errorDeclaration` },
    { check: 'identifier_urn_dl_equivalence', status: status(0, respelled), count: respelled,
      detail: `${respelled} event(s) matched after URN/Digital Link canonicalization` },
    { check: 'clock_skew_tolerance', status: status(late, skewed), count: skewed + late,
      detail: `tolerance=${clockSkewSec}s; ${skewed} within tolerance, ${late} exceeded` },
    { check: 'event_order', status: status(turned.size, 0, inUse.length), count: turned.size,
      detail: `${turned.size} event(s) changed places with another one about the same goods, device or place` },
    { check: 'unit_conversion_equivalence', status: status(unlike, converted, measured), count: measured,
      detail: measured ? `tolerance=${unitTolerance}; ${converted} equal after conversion or within tolerance, ${unlike} disagreement(s)` : 'no shared events contained quantity lists or sensor reports' },
    { check: 'payload_integrity', status: status(payload, 0), count: payload,
      detail: `${payload} shared event(s) with conflicts in fields other than time, amounts and sensors` },
  ];

  const resolutionAudit = auditResolution
    ? buildResolutionAudit({ left, right, sides, ids, matched, withdrawnOnBoth, appeared, vanished, unexplainedConflicts, retracted, half })
    : null;
  if (resolutionAudit && resolutionAudit.identifiers.cardinalityAmbiguityCount > 0) {
    alert('IDENTIFIER_CARDINALITY_AMBIGUOUS',
      `${resolutionAudit.identifiers.cardinalityAmbiguityCount} canonical identifier(s) collided from multiple distinct spellings or qualifiers (N:1 mapping); review before trusting equivalence`,
      resolutionAudit.identifiers.cardinalityAmbiguities.map(x => x.canonicalKey));
  }

  return {
    schema: mode === 'revisit' ? 'epcis/snapshot-revisit/1.0' : 'epcis/partner-reconcile/1.0',
    mode,
    tolerances: { clockSkewSec, unitTolerance },
    catalogRelationship: relation,
    counts: {
      [sides[0] + 'Effective']: effective[0].size,
      [sides[1] + 'Effective']: effective[1].size,
      matched: matched.length,
      withdrawnOnBoth: withdrawnOnBoth.length,
      appeared: appeared.length,
      vanished: vanished.length,
      explainedDifferences: explainedDifferences.length,
      nUnexplained,
    },
    needsConfirmation: alerts.length > 0,
    reviewRequired: alerts.length > 0,
    checked,
    matched,
    withdrawnOnBoth,
    appeared,
    vanished,
    explainedDifferences,
    unexplainedConflicts,
    ...(resolutionAudit ? { resolutionAudit } : {}),
    alerts,
    notices,
    caveat: RECONCILE_CAVEAT,
  };
}

function partnerReconcile(leftDocs, rightDocs, options = {}) {
  return reconcileDocumentSets(leftDocs, rightDocs, { ...options, mode: 'partner' });
}

function snapshotRevisit(beforeDocs, afterDocs, options = {}) {
  return reconcileDocumentSets(beforeDocs, afterDocs, { ...options, mode: 'revisit' });
}

module.exports = {
  RECONCILE_CAVEAT,
  partnerReconcile,
  snapshotRevisit,
};
