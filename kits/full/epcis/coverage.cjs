'use strict';

// Opt-in audit of declared expectations against explicitly attributed local files.
// Counts raw original assertions, not effective state, physical movements or truth.
const { check, object, instant, uri, term, TYPES, ProfileError, sameContent } = require('./profile.cjs');
const { validateDocument } = require('./validate.cjs');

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
    check(a.plant !== b.plant || a.lot !== b.lot || a.eventType !== b.eventType ||
      a.step !== b.step || a.lt <= b.ge || b.lt <= a.ge, 'manifest.expected', 'overlapping scopes of the same criterion');
  }
  return { asOf, sources, expected };
}
function containsLot(event, lot) {
  // Direct explicitly identified lot only: no inferred lot/serial equivalence.
  for (const f of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
    if ((event[f] || []).some(q => q.epcClass === lot)) return true;
  }
  for (const f of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList']) {
    if ((event[f] || []).includes(lot)) return true;
  }
  return event.parentID === lot;
}
function keyView(event) {
  const { recordTime, errorDeclaration, ...data } = event;
  return data;
}
function expectedEventCoverage(manifest, documents) {
  const { asOf, sources, expected } = normalize(manifest, documents);
  const reads = [], groups = new Map();
  let records = 0, declarationRecords = 0;
  for (const source of sources) {
    const doc = source.documentIndex === null ? null : documents[source.documentIndex];
    if (doc == null) {
      reads.push({ ...source, status: 'unread', reason: 'document_not_available' });
      continue;
    }
    let events;
    try { events = validateDocument(doc, true); }
    catch (error) {
      if (!(error instanceof ProfileError)) throw error;
      reads.push({ ...source, status: 'unread', reason: 'document_not_valid_in_local_profile' });
      continue;
    }
    records += events.length;
    check(records <= 50000, 'documents', 'coverage record budget exceeded', 'TooLarge');
    reads.push({ ...source, status: 'read', records: events.length });
    for (const event of events) {
      if (event.errorDeclaration) declarationRecords++;
      const group = groups.get(event.eventID) || [];
      group.push({ event, plant: source.plant, source: source.id });
      groups.set(event.eventID, group);
    }
  }
  // Compare assertions sharing an eventID; changes to recordTime are arrival
  // observations, not new facts. An error declaration is not an original.
  const rows = [...groups.values()].map(entries => {
    const assertions = entries.filter(e => !e.event.errorDeclaration);
    return { assertions, declarations: entries.filter(e => e.event.errorDeclaration) };
  });
  const findings = [], incompleteReasons = [];
  const scopes = [];
  for (const scope of expected) {
    const scopedReads = reads.filter(s => s.plant === scope.plant);
    const unreadSources = scopedReads.filter(s => s.status === 'unread').length;
    let observed = 0, replayed = 0, late = 0, unknownRecordTime = 0, unknownStep = 0,
      ambiguous = 0, declarationOnly = 0;
    const observedSources = new Set();
    const near = ({ event, plant }) => plant === scope.plant && event.type === scope.eventType &&
      instant(event.eventTime) >= scope.ge && instant(event.eventTime) < scope.lt && containsLot(event, scope.lot);
    const stepMatches = ({ event }) => event.bizStep !== undefined && term('BizStep', event.bizStep) === scope.step;
    const visible = ({ event }) => asOf === null || (event.recordTime !== undefined && instant(event.recordTime) <= asOf);
    const unknownArrival = ({ event }) => asOf !== null && event.recordTime === undefined;
    for (const group of rows) {
      const candidates = group.assertions.filter(r => near(r) && stepMatches(r));
      const visibleCandidates = candidates.filter(visible);
      if (group.assertions.some(r => near(r) && r.event.bizStep === undefined && (visible(r) || unknownArrival(r))))
        unknownStep++;
      if (group.declarations.some(r => near(r) && stepMatches(r) && (visible(r) || unknownArrival(r))) &&
          !visibleCandidates.length) declarationOnly++;
      if (!candidates.length) continue;
      if (!visibleCandidates.length) {
        if (candidates.some(unknownArrival)) unknownRecordTime++;
        else late++;
        continue;
      }
      // Consider only assertions visible or of unknown arrival. Later-only
      // conflicting evidence is not known as-of; unknown arrival is unresolved.
      const relevant = group.assertions.filter(r => visible(r) || unknownArrival(r));
      const first = visibleCandidates[0];
      if (relevant.some(r => r.plant !== first.plant || !sameContent(keyView(r.event), keyView(first.event)))) {
        ambiguous++;
        continue;
      }
      observed++;
      replayed += visibleCandidates.length - 1;
      for (const row of visibleCandidates) observedSources.add(row.source);
    }

    const reasons = [];
    if (!scopedReads.length) reasons.push('no_declared_source_for_plant');
    if (unreadSources) reasons.push('unread_source');
    if (unknownRecordTime) reasons.push('unknown_record_time');
    if (unknownStep) reasons.push('unknown_business_step');
    if (declarationOnly) reasons.push('declaration_without_original');
    if (ambiguous) reasons.push('ambiguous_event_identity_or_origin');
    if (scope.expectedCount === null) reasons.push('unknown_expected_count');
    const knownDenominator = scope.expectedCount !== null;
    const missing = !knownDenominator || reasons.length ? null : Math.max(0, scope.expectedCount - observed);
    const extra = knownDenominator ? Math.max(0, observed - scope.expectedCount) : null;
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
      ambiguous, declarationOnly, observedSources: [...observedSources].sort(), unreadSources, incompleteReasons: reasons,
      coverage: !reasons.length && knownDenominator && scope.expectedCount > 0 ?
        Math.min(observed, scope.expectedCount) / scope.expectedCount : null });
  }
  if (!expected.length) incompleteReasons.push({ code: 'no_declared_expectations' });
  // Unread files outside a declared scope are still disclosed, not silently
  // treated as empty or used to change a scope's denominator.
  for (const source of reads) if (source.status === 'unread' && !expected.some(s => s.plant === source.plant))
    incompleteReasons.push({ source: source.id, code: 'unread_source_outside_scope' });
  return { schema: 'epcis-expected-event-coverage/v1', manifestSchema: VERSION,
    asOfRecordTime: manifest.asOfRecordTime ?? null, sourceAttribution: 'declared_manifest_only',
    eventBasis: 'raw_original_assertions_not_effective_state',
    verdict: findings.length ? 'fail' : incompleteReasons.length ? 'incomplete' : 'pass',
    sources: reads, scopes, findings, incompleteReasons, records, declarationRecords,
    caveat: 'Declared local coverage only. No inferred expectations, plant ownership, effective shipment state or physical completeness. Scopes may share events; no aggregate denominator or coverage is inferred.' };
}
module.exports = { expectedEventCoverage };
