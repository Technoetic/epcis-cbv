'use strict';

// Opt-in audit of declared expectations against explicitly attributed local files.
// Counts raw original assertions, not effective state, physical movements or truth.
//
// Lots, business steps and event IDs are compared as everywhere in this tool: by
// what they name, not by how somebody wrote it (identity.cjs, eventid.cjs). An
// event that could not be read for sure makes a scope incomplete. It is never
// taken for an event that is not there.
const { CONTEXT, TYPES, check, object, instant, uri, expand, classify, term } = require('./profile.cjs');
const { describe, keyOf, flaw, typed, almostTheSame } = require('./identity.cjs');
const { assertions, nearlyEqual, agree, hasAmount, inQuestion, fullTerm } = require('./eventid.cjs');

const VERSION = 'epcis-coverage-manifest/v1';
const id = (value, path) => {
  check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value), path, 'expected a bounded identifier');
  return value;
};
function shape(value, required, optional, path) {
  object(value, path);
  check(required.every(k => Object.hasOwn(value, k)) &&
    Object.keys(value).every(k => required.includes(k) || optional.includes(k)), path, 'unexpected or missing fields');
  return value;
}
function array(value, max, path) {
  check(Array.isArray(value) && value.length <= max, path, 'expected an array within the item limit');
  return value;
}
function normalize(manifest, documents) {
  shape(manifest, ['schema', 'sources', 'expected'], ['asOfRecordTime'], 'manifest');
  check(manifest.schema === VERSION, 'manifest.schema', 'unsupported coverage manifest version');
  array(documents, 16, 'documents');
  const asOf = manifest.asOfRecordTime == null ? null : instant(manifest.asOfRecordTime, 'manifest.asOfRecordTime');
  const slots = new Set(), sourceIds = new Set(), scopeIds = new Set();
  const sources = array(manifest.sources, 64, 'manifest.sources').map((source, i) => {
    const p = 'manifest.sources[' + i + ']';
    shape(source, ['id', 'plant', 'documentIndex'], [], p);
    id(source.id, p + '.id'); id(source.plant, p + '.plant');
    check(!sourceIds.has(source.id), p, 'duplicate source id'); sourceIds.add(source.id);
    const index = source.documentIndex;
    check(index === null || (Number.isInteger(index) && index >= 0 && index < documents.length && !slots.has(index)),
      p + '.documentIndex', 'expected null or a unique in-range document index');
    if (index !== null) slots.add(index);
    return source;
  });
  check(slots.size === documents.length, 'manifest.sources', 'each document must be attributed exactly once');
  const expected = array(manifest.expected, 256, 'manifest.expected').map((scope, i) => {
    const p = 'manifest.expected[' + i + ']';
    shape(scope, ['id', 'plant', 'lot', 'eventType', 'bizStep', 'window', 'expectedCount'], [], p);
    id(scope.id, p + '.id'); id(scope.plant, p + '.plant');
    check(!scopeIds.has(scope.id), p, 'duplicate scope id'); scopeIds.add(scope.id);
    uri(scope.lot, p + '.lot');
    check(TYPES.includes(scope.eventType), p + '.eventType', 'unknown event type');
    const step = term('BizStep', scope.bizStep, p + '.bizStep');
    shape(scope.window, ['ge', 'lt'], [], p + '.window');
    const ge = instant(scope.window.ge, p + '.window.ge'), lt = instant(scope.window.lt, p + '.window.lt');
    check(ge < lt, p + '.window', 'expected a non-empty half-open interval');
    check(scope.expectedCount === null || (Number.isSafeInteger(scope.expectedCount) &&
      scope.expectedCount >= 0 && scope.expectedCount <= 100000), p + '.expectedCount', 'expected null or a bounded nonnegative integer');
    return { ...scope, step, ge, lt };
  });
  // Overlapping same-criterion windows could double-count the same expectation.
  for (let i = 0; i < expected.length; i++) for (let j = 0; j < i; j++) {
    const a = expected[i], b = expected[j];
    check(a.plant !== b.plant || keyOf(a.lot) !== keyOf(b.lot) || a.eventType !== b.eventType ||
      a.step !== b.step || a.lt <= b.ge || b.lt <= a.ge, 'manifest.expected', 'overlapping scopes of the same criterion');
  }
  return { asOf, sources, expected };
}

// Direct explicitly identified lot only: no inferred lot/serial equivalence.
const LISTS = ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'];
const AMOUNTS = ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'];
const GOODS = ['parentID', ...LISTS, ...AMOUNTS];
const keysOf = event => new Set([event.parentID, ...LISTS.flatMap(f => event[f] || []), ...AMOUNTS.flatMap(f => (event[f] || []).map(q => q.epcClass))]
  .filter(x => x !== undefined).map(keyOf));

// What the reader may say about an event that makes its place in a count unsure.
const DOUBTS = {
  IDENTIFIER_PREFIX_NOT_READ: 'unread', // may be any thing
  IDENTIFIER_LOOKS_THE_SAME: 'unread',
  UNREADABLE_IDENTIFIER: 'broken', // may be any thing with a GS1 number
  IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT: 'guessed',
  EQUAL_EVENTS_WITHOUT_ID: 'equal',
};

// The sources with what became of them, and one row for each event that was read.
function read(sources, documents) {
  const given = sources.filter(s => s.documentIndex !== null && documents[s.documentIndex] != null);
  const failed = new Map(), beside = new Map(), doubts = new Map();
  const note = (kind, reason, detail, { document = 0, path = '' } = {}) => {
    if (reason === 'UNREAD_FIELD') beside.set(document, (beside.get(document) || 0) + 1);
    const [, event, field] = /^(eventList\[\d+\])(?:\.(\w+))?/.exec(path) || [], at = document + ' ' + event;
    if (Object.hasOwn(DOUBTS, reason) && (!field || GOODS.includes(field))) doubts.set(at, { ...doubts.get(at), [DOUBTS[reason]]: true });
  };
  const { rows, context: [, shared] } = assertions(given.map(s => documents[s.documentIndex]), note, (i, error) => failed.set(i, error));
  const count = Map.groupBy(rows, x => x.document);
  const reads = sources.map(source => {
    const i = given.indexOf(source), error = failed.get(i);
    return i < 0 ? { ...source, status: 'unread', reason: 'document_not_available' }
      : error ? { ...source, status: 'unread', reason: 'document_not_valid_in_local_profile', code: error.code, path: error.path }
        : { ...source, status: 'read', records: count.get(i)?.length || 0, unreadFields: beside.get(i) || 0 };
  });
  check(rows.length <= 50000, 'documents', 'coverage record budget exceeded', 'TooLarge');
  const prefixes = new Map([...count].map(([i, [{ ext }]]) => [i, { ...shared, ...ext }]));
  return { reads, prefixes, rows: rows.map(x => {
    const { eventTime, recordTime, bizStep } = x.event;
    const step = bizStep === undefined ? null : fullTerm(bizStep, prefixes.get(x.document));
    // A prefix that this document does not declare, and that a context which
    // nobody read or another document may explain.
    const loose = step !== null && classify('BizStep', bizStep, x.ext).error === 'UnboundPrefix' && (x.ext[CONTEXT].remote.length > 0 || step !== bizStep);
    return { ...x, step, loose, plant: given[x.document].plant, source: given[x.document].id, keys: keysOf(x.event),
      time: instant(eventTime), recorded: recordTime === undefined ? null : instant(recordTime), doubt: doubts.get(x.document + ' ' + x.path) || {} };
  }) };
}

// The copies of one event. Which of them counts depends on what was known at the
// time asked for: a changed recordTime is another arrival, not another fact, and
// an error declaration is not an original.
function together(rows, asOf) {
  const visible = x => asOf === null || (x.recorded !== null && x.recorded <= asOf);
  // Later-only evidence is not known as-of. An unknown arrival is unresolved.
  const known = x => visible(x) || x.recorded === null;
  return [...Map.groupBy(rows, x => x.event.eventID).values()].map(all => {
    const originals = all.filter(x => !x.event.errorDeclaration), relevant = originals.filter(known);
    let same;
    return {
      all, originals, declarations: all.filter(x => x.event.errorDeclaration && known(x)), relevant, visible,
      // Conflicting assertions are not selected.
      agrees: () => (same ??= relevant.every(x => x.plant === relevant[0].plant) && agree(relevant)),
      // One event that is here twice, or two real ones.
      equal: relevant.some((x, i) => x.doubt.equal || (x.derived && hasAmount(x.event) && inQuestion(x, relevant.slice(0, i)))),
      doubtful: all.some(x => x.doubt.unread || x.doubt.broken || x.doubt.guessed),
    };
  });
}

const STATUS_ORDER = ['present', 'missing', 'ambiguous', 'not_expected', 'unread', 'not_known'];
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round6 = n => Number(n.toFixed(6));

function buildCoverageCensus(scopes, priorReport, totalRecords) {
  const total = scopes.length;
  const statusDistribution = {};
  for (const st of STATUS_ORDER) {
    const count = scopes.filter(s => s.status === st).length;
    statusDistribution[st] = { count, share: total > 0 ? round6(count / total) : null };
  }
  const byPlantMap = new Map();
  const byStepMap = new Map();
  for (const s of scopes) {
    if (!byPlantMap.has(s.plant)) byPlantMap.set(s.plant, { plant: s.plant, scopes: 0, observed: 0, expectedKnown: 0, statuses: {} });
    const pl = byPlantMap.get(s.plant);
    pl.scopes++;
    pl.observed += s.observed;
    if (s.expectedCount !== null) pl.expectedKnown += s.expectedCount;
    pl.statuses[s.status] = (pl.statuses[s.status] || 0) + 1;

    if (!byStepMap.has(s.bizStep)) byStepMap.set(s.bizStep, { bizStep: s.bizStep, scopes: 0, observed: 0, statuses: {} });
    const bs = byStepMap.get(s.bizStep);
    bs.scopes++;
    bs.observed += s.observed;
    bs.statuses[s.status] = (bs.statuses[s.status] || 0) + 1;
  }
  const census = {
    totalScopes: total,
    statusDistribution,
    byPlant: [...byPlantMap.values()].sort((a, b) => compareText(a.plant, b.plant)),
    byBizStep: [...byStepMap.values()].sort((a, b) => compareText(a.bizStep, b.bizStep)),
  };
  if (priorReport !== undefined) {
    object(priorReport, 'priorReport');
    check(priorReport.schema === 'epcis-expected-event-coverage/v1' && Array.isArray(priorReport.scopes),
      'priorReport', 'expected a prior epcis-expected-event-coverage/v1 report', 'InvalidInput');
    const priorById = new Map(priorReport.scopes.map(s => [s.id, s]));
    const scopesResolved = [];
    const scopesRegressed = [];
    for (const s of scopes) {
      const prev = priorById.get(s.id);
      if (!prev) continue;
      if (prev.status !== 'present' && s.status === 'present') scopesResolved.push(s.id);
      else if (prev.status === 'present' && s.status !== 'present') scopesRegressed.push(s.id);
    }
    const recordsBefore = Number.isSafeInteger(priorReport.records) ? priorReport.records : 0;
    census.incrementalDelta = {
      recordsBefore,
      recordsAfter: totalRecords,
      recordsAdded: totalRecords - recordsBefore,
      scopesBefore: priorReport.scopes.length,
      scopesAfter: total,
      scopesResolved: scopesResolved.sort(compareText),
      scopesRegressed: scopesRegressed.sort(compareText),
    };
  }
  return census;
}

function expectedEventCoverage(manifest, documents, options = {}) {
  const { asOf, sources, expected } = normalize(manifest, documents);
  const { reads, rows, prefixes } = read(sources, documents);
  // A copy without an ID that differs in some other field is counted as one more event.
  const withdrawn = new Set(rows.filter(x => x.event.errorDeclaration).map(x => x.event.eventID));
  const standing = rows.filter(x => !withdrawn.has(x.event.eventID) && (asOf === null || x.recorded === null || x.recorded <= asOf));
  for (const some of Map.groupBy(standing, x => x.plant).values()) for (const { x } of nearlyEqual(some)) x.doubt = { ...x.doubt, equal: true };
  const events = together(rows, asOf), byKey = new Map(), byForm = new Map(), doubtful = events.filter(x => x.doubtful);
  const put = (map, key, x) => { if (!map.has(key)) map.set(key, []); map.get(key).push(x); };
  for (const x of events) for (const key of new Set(x.all.flatMap(y => [...y.keys]))) {
    put(byKey, key, x);
    const form = typed(key);
    if (form) put(byForm, form.group, x);
  }

  const findings = [], incompleteReasons = [], scopes = [];
  for (const scope of expected) {
    const scopedReads = reads.filter(s => s.plant === scope.plant);
    const unreadSources = scopedReads.filter(s => s.status === 'unread').length;
    let observed = 0, replayed = 0, late = 0, unknownRecordTime = 0, unknownStep = 0,
      ambiguous = 0, declarationOnly = 0, equalWithoutID = 0, identifiersNotRead = 0, unsure = 0;
    const observedSources = new Set();
    // The manifest may use a prefix of a document, which means what it means there.
    const asked = new Map([...prefixes].map(([i, ext]) => {
      const lot = expand(scope.lot, ext);
      return [i, { lot, key: keyOf(lot), gs1: describe(lot).gs1, step: expand(scope.step, ext) }];
    }));
    const near = x => x.plant === scope.plant && x.event.type === scope.eventType && x.time >= scope.ge && x.time < scope.lt;
    const hasLot = x => x.keys.has(asked.get(x.document).key);
    const hasStep = x => x.step === asked.get(x.document).step;
    // CBV has no terms with a colon in their short name, so such a step is a private one.
    const unsureStep = x => x.step === null || (x.loose && scope.step.includes(':'));
    // RM-77 and rm77 may be one lot. Then an event of the other is no missing one, and none that is there.
    // Copies of one event that name both are ambiguous, which is said below.
    const typedTwice = (x, copies) => !copies.some(hasLot) && [...x.keys].some(key => almostTheSame(key, asked.get(x.document).key));
    const unsureLot = (x, copies) => x.doubt.guessed || (!hasLot(x) && (x.doubt.unread || (x.doubt.broken && asked.get(x.document).gs1) || typedTwice(x, copies)));

    const found = new Set([...asked.values()].flatMap(x => [byKey.get(x.key), byForm.get(typed(x.key)?.group)]).flatMap(x => x || []).concat(doubtful));
    for (const { originals, declarations, relevant, visible, agrees, equal } of found) {
      const candidates = originals.filter(x => near(x) && hasLot(x) && hasStep(x)), shown = candidates.filter(visible);
      if (relevant.some(x => near(x) && hasLot(x) && unsureStep(x))) unknownStep++;
      if ((relevant.length ? relevant : declarations).some((x, i, copies) => near(x) && (hasStep(x) || unsureStep(x)) && unsureLot(x, copies))) identifiersNotRead++;
      if (!shown.length && declarations.some(x => near(x) && hasLot(x) && hasStep(x))) declarationOnly++;
      if (!candidates.length) continue;
      if (!shown.length) {
        if (candidates.some(x => x.recorded === null)) unknownRecordTime++;
        else late++;
      } else if (!agrees()) ambiguous++;
      else {
        observed++;
        replayed += shown.length - 1;
        if (equal) equalWithoutID++;
        // Read by a guess, or perhaps a repetition of another event that is counted.
        if (shown.some(x => x.doubt.guessed || x.doubt.equal || unsureStep(x))) unsure++;
        for (const x of shown) observedSources.add(x.source);
      }
    }

    const reasons = [], wrong = [scope, ...asked.values()].map(x => flaw(x.lot)).some(x => x && !x.own);
    if (!scopedReads.length) reasons.push('no_declared_source_for_plant');
    if (unreadSources) reasons.push('unread_source');
    if (scopedReads.some(s => s.unreadFields)) reasons.push('field_not_read');
    if (unknownRecordTime) reasons.push('unknown_record_time');
    if (unknownStep) reasons.push('unknown_business_step');
    if (declarationOnly) reasons.push('declaration_without_original');
    if (ambiguous) reasons.push('ambiguous_event_identity_or_origin');
    if (equalWithoutID) reasons.push('equal_events_without_id');
    if (identifiersNotRead) reasons.push('identifier_not_read');
    if (wrong) reasons.push('lot_of_scope_not_read');
    if (scope.expectedCount === null) reasons.push('unknown_expected_count');
    const knownDenominator = scope.expectedCount !== null;
    const missing = !knownDenominator || reasons.length ? null : Math.max(0, scope.expectedCount - observed);
    const extra = knownDenominator ? Math.max(0, observed - unsure - scope.expectedCount) : null;
    if (missing) findings.push({ scope: scope.id, code: 'missing_expected_events', count: missing });
    if (extra) findings.push({ scope: scope.id, code: 'unexpected_events', count: extra });
    if (ambiguous) findings.push({ scope: scope.id, code: 'ambiguous_event_identity_or_origin', count: ambiguous });
    for (const code of reasons) incompleteReasons.push({ scope: scope.id, code });
    let status;
    if (ambiguous || extra) status = 'ambiguous';
    else if (!knownDenominator) status = 'not_known';
    else if (unreadSources) status = 'unread';
    else if (reasons.length) status = 'not_known';
    else if (scope.expectedCount === 0) status = 'not_expected';
    else if (missing) status = 'missing';
    else status = 'present';
    const { step, ge, lt, ...criteria } = scope;
    scopes.push({ ...criteria, status, observed, missing, extra, replayed, late, unknownRecordTime, unknownStep,
      ambiguous, declarationOnly, equalWithoutID, identifiersNotRead, unsure, observedSources: [...observedSources].sort(), unreadSources, incompleteReasons: reasons,
      coverage: !reasons.length && knownDenominator && scope.expectedCount > 0 ?
        Math.min(observed, scope.expectedCount) / scope.expectedCount : null });
  }
  if (!expected.length) incompleteReasons.push({ code: 'no_declared_expectations' });
  // Unread files outside a declared scope are still disclosed, not silently
  // treated as empty or used to change a scope's denominator.
  for (const source of reads) if (source.status === 'unread' && !expected.some(s => s.plant === source.plant))
    incompleteReasons.push({ source: source.id, code: 'unread_source_outside_scope' });
  const wantsCensus = options.completenessCensus === true || options.priorReport !== undefined;
  return { schema: 'epcis-expected-event-coverage/v1', manifestSchema: VERSION,
    asOfRecordTime: manifest.asOfRecordTime ?? null, sourceAttribution: 'declared_manifest_only',
    eventBasis: 'raw_original_assertions_not_effective_state',
    verdict: findings.length ? 'fail' : incompleteReasons.length ? 'incomplete' : 'pass',
    sources: reads, scopes, findings, incompleteReasons, records: rows.length, declarationRecords: rows.filter(x => x.event.errorDeclaration).length,
    ...(wantsCensus ? { completenessCensus: buildCoverageCensus(scopes, options.priorReport, rows.length) } : {}),
    caveat: 'Declared local coverage only. No inferred expectations, plant ownership, effective shipment state or physical completeness. Scopes may share events; no aggregate denominator or coverage is inferred.' };
}
module.exports = { expectedEventCoverage };
