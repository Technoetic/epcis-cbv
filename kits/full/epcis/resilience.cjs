'use strict';

// Opt-in Bitemporal Future-Perturbation Invariance & Targeted Event-Deletion
// Resilience Audit (v0.21.0).
//
// Patterns adapted offline without external ML or network calls:
//  1. Leak-free temporal future-perturbation invariance (figshare:35536399/1):
//     deterministically injects synthetic events and retractions strictly
//     after the requested (asOfEventTime, asOfRecordTime) cutoff(s) and proves
//     that foldState's stateDigest and effectiveEventIDs remain byte-invariant.
//  2. Targeted event-deletion resilience audit (arXiv:2612.38725):
//     evaluates leave-one-out sensitivity of trace() outputs when individual
//     high-centrality bottleneck events (transformations, pack/unpack,
//     shipments) are selectively omitted, flagging single points of failure.

const { check, ProfileError, uri, instant, CANONICAL } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { trace } = require('./trace.cjs');
const { assertions, withID, oneSpelling } = require('./eventid.cjs');
const { entry } = require('./signing.cjs');

const FUTURE_INVARIANCE_SCHEMA = 'epcis/future-invariance/1.0';
const RESILIENCE_AUDIT_SCHEMA = 'epcis/resilience-audit/1.0';
const MAX_DELETION_EVENTS = 256;

const RESILIENCE_LIMITS = Object.freeze([
  'Future-perturbation invariance tests deterministic synthetic events strictly after the requested cutoff(s); it checks lookahead isolation of foldState, not whether real partner timestamps are accurate.',
  'Targeted single-event deletion measures structural fragility of the supplied local trace when one event is omitted at a time; multi-event coordinated omissions can cause larger losses.',
  'Identifying a single point of failure means the current documents hold no redundant record backing that step; it does not prove an omission occurred.',
]);

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round6 = n => Number(n.toFixed(6));

function shiftIsoMicros(micros, deltaSeconds) {
  const ms = Number((micros + BigInt(deltaSeconds) * 1000000n) / 1000n);
  return new Date(ms).toISOString();
}

function syntheticDocument(events, creationDate, docContext) {
  const extObj = docContext && docContext[1] && typeof docContext[1] === 'object' && Object.keys(docContext[1]).length
    ? docContext[1]
    : null;
  return {
    '@context': extObj ? [CANONICAL, extObj] : [CANONICAL],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate,
    epcisBody: { eventList: events },
  };
}

/**
 * Prove zero lookahead leakage by injecting synthetic future events and
 * retractions strictly after the requested (eventTime, recordTime) cutoff(s)
 * and checking byte-identity of foldState's stateDigest & effectiveEventIDs.
 */
function verifyFutureInvariance(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  const eventRaw = options.eventTime ?? options.asOfEventTime ?? options.at ?? null;
  const recordRaw = options.recordTime ?? options.asOfRecordTime ?? null;
  check(eventRaw !== null || recordRaw !== null, 'cutoff',
    'supply --at or --as-of-record-time to run future-perturbation invariance verification', 'InvalidInput');

  const eventCutoff = eventRaw !== null ? instant(eventRaw, 'asOfEventTime') : null;
  const recordCutoff = recordRaw !== null ? instant(recordRaw, 'asOfRecordTime') : null;
  const foldOpts = {
    ...(eventRaw !== null ? { eventTime: eventRaw } : {}),
    ...(recordRaw !== null ? { recordTime: recordRaw } : {}),
    ...(options.contentKeyOrder ? { contentKeyOrder: true } : {}),
  };

  const baseline = foldState(documents, foldOpts);
  const baseDigest = baseline.bitemporal.stateDigest;
  const baseIds = baseline.bitemporal.effectiveEventIDs;

  // Choose synthetic future timestamps strictly beyond every active cutoff.
  const futureEventTime1 = eventCutoff !== null ? shiftIsoMicros(eventCutoff, 5) : '2099-01-01T00:00:05.000Z';
  const futureEventTime2 = eventCutoff !== null ? shiftIsoMicros(eventCutoff, 60) : '2099-01-01T00:01:00.000Z';
  const futureRecordTime1 = recordCutoff !== null ? shiftIsoMicros(recordCutoff, 5) : undefined;
  const futureRecordTime2 = recordCutoff !== null ? shiftIsoMicros(recordCutoff, 60) : undefined;
  const creationTime = recordCutoff !== null ? shiftIsoMicros(recordCutoff, 120)
    : shiftIsoMicros(eventCutoff, 120);

  const futureObj = {
    type: 'ObjectEvent',
    eventID: 'urn:uuid:00000000-0000-4000-8000-f00000000001',
    eventTime: futureEventTime1,
    ...(futureRecordTime1 ? { recordTime: futureRecordTime1 } : {}),
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    bizStep: 'shipping',
    disposition: 'in_transit',
    epcList: ['https://id.gs1.org/01/09520123456788/21/FUTURE1'],
  };

  const futureTransform = {
    type: 'TransformationEvent',
    eventID: 'urn:uuid:00000000-0000-4000-8000-f00000000002',
    eventTime: futureEventTime2,
    ...(futureRecordTime2 ? { recordTime: futureRecordTime2 } : {}),
    eventTimeZoneOffset: '+00:00',
    bizStep: 'commissioning',
    inputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/FUTUREIN', quantity: 10, uom: 'KGM' }],
    outputEPCList: ['https://id.gs1.org/01/09520123456788/21/FUTUREOUT1'],
  };

  const cases = [
    { id: 'future-object-event', events: [futureObj] },
    { id: 'future-transformation-event', events: [futureTransform] },
  ];

  // When a recordTime cutoff is active, pick an effective event that does NOT
  // already have a post-cutoff ErrorDeclaration in documents, and inject a
  // synthetic ErrorDeclaration declared & recorded strictly after recordCutoff.
  const allRows = assertions(documents, () => {}).rows;
  const declaredIds = new Set(allRows.filter(r => r.event.errorDeclaration).map(r => r.event.eventID));
  const declTarget = recordCutoff !== null
    ? baseline.effective.find(ev => !declaredIds.has(ev.eventID))
    : null;
  if (declTarget) {
    const target = structuredClone(withID(declTarget));
    const declTime = shiftIsoMicros(recordCutoff, 10);
    delete target.errorDeclaration;
    const futureDecl = {
      ...target,
      recordTime: declTime,
      errorDeclaration: {
        declarationTime: declTime,
        reason: 'did_not_occur',
      },
    };
    cases.push({ id: 'future-error-declaration', events: [futureDecl] });
    cases.push({ id: 'combined-future-batch', events: [futureObj, futureTransform, futureDecl] });
  } else {
    cases.push({ id: 'combined-future-batch', events: [futureObj, futureTransform] });
  }

  const results = [];
  const alerts = [];
  for (const c of cases) {
    const synthDoc = syntheticDocument(c.events, creationTime, baseline.context);
    const perturbed = foldState([...documents, synthDoc], foldOpts);
    const digestEqual = perturbed.bitemporal.stateDigest === baseDigest;
    const idsEqual = perturbed.bitemporal.effectiveEventIDs.length === baseIds.length &&
      perturbed.bitemporal.effectiveEventIDs.every((id, i) => id === baseIds[i]);
    const invariant = digestEqual && idsEqual;
    results.push({
      case: c.id,
      injectedEvents: c.events.length,
      invariant,
      digestEqual,
      idsEqual,
      perturbedDigest: perturbed.bitemporal.stateDigest,
    });
    if (!invariant) {
      alerts.push(entry('LEAKAGE_DETECTED', `future perturbation "${c.id}" altered foldState output before cutoff`,
        { case: c.id, baselineDigest: baseDigest, perturbedDigest: perturbed.bitemporal.stateDigest }));
    }
  }

  const leakFree = results.every(r => r.invariant);
  return {
    schema: FUTURE_INVARIANCE_SCHEMA,
    leakFree,
    testedCutoffs: { eventTime: eventRaw, recordTime: recordRaw },
    baselineDigest: baseDigest,
    baselineEffectiveCount: baseIds.length,
    casesTested: results.length,
    casesPassed: results.filter(r => r.invariant).length,
    results,
    reviewRequired: !leakFree,
    alerts,
    limits: [RESILIENCE_LIMITS[0]],
  };
}

function classifyEventRole(ev) {
  const step = String(ev.bizStep || '').split(/[:-]/).pop();
  if (ev.type === 'TransformationEvent') return 'transformation';
  if (ev.type === 'AggregationEvent') {
    if (ev.action === 'ADD') return 'aggregation-pack';
    if (ev.action === 'DELETE') return 'aggregation-unpack';
    return 'aggregation-observe';
  }
  if (ev.type === 'AssociationEvent') return 'association';
  if (['shipping', 'departing', 'consigning'].includes(step)) return 'shipment';
  if (['receiving', 'arriving', 'accepting'].includes(step)) return 'receipt';
  if (step === 'inspecting') return 'inspection';
  return 'other';
}

function indexDocumentEventIds(documents) {
  const byDocIdx = new Map();
  const { rows } = assertions(documents, () => {});
  for (const row of rows) {
    const m = /^eventList\[(\d+)\]$/.exec(row.path);
    if (!m) continue;
    const key = row.document + ':' + Number(m[1]);
    byDocIdx.set(key, { eventID: row.event.eventID, isDeclaration: Boolean(row.event.errorDeclaration) });
  }
  return byDocIdx;
}

function omitEventById(documents, targetId, idIndex) {
  return documents.map((doc, docIdx) => {
    const copy = structuredClone(doc);
    const list = copy.epcisBody?.eventList ?? copy.epcisBody?.queryResults?.resultsBody?.eventList;
    if (!Array.isArray(list)) return copy;
    const filtered = [];
    for (let i = 0; i < list.length; i++) {
      const ev = list[i];
      const meta = idIndex.get(docIdx + ':' + i);
      const resolvedId = meta ? meta.eventID : withID(ev).eventID;
      if (!ev.errorDeclaration && resolvedId === targetId) continue;
      if (ev.errorDeclaration && Array.isArray(ev.errorDeclaration.correctiveEventIDs)) {
        const targetCanonical = oneSpelling(targetId);
        const remaining = ev.errorDeclaration.correctiveEventIDs.filter(id => oneSpelling(id) !== targetCanonical);
        if (remaining.length !== ev.errorDeclaration.correctiveEventIDs.length) {
          if (remaining.length > 0) ev.errorDeclaration.correctiveEventIDs = remaining;
          else delete ev.errorDeclaration.correctiveEventIDs;
        }
      }
      filtered.push(ev);
    }
    if (copy.epcisBody.eventList) copy.epcisBody.eventList = filtered;
    else if (copy.epcisBody.queryResults?.resultsBody?.eventList) {
      copy.epcisBody.queryResults.resultsBody.eventList = filtered;
    }
    return copy;
  });
}

/**
 * Targeted single-event deletion resilience audit over a root trace,
 * optionally paired with bitemporal future-perturbation invariance.
 */
function resilienceAudit(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  uri(options.root, 'root');
  const topK = options.topK === undefined ? 10 : options.topK;
  check(typeof topK === 'number' && Number.isSafeInteger(topK) && topK >= 1 && topK <= 256, 'topK',
    'expected an integer in 1..256', 'InvalidInput');

  const eventRaw = options.at ?? options.eventTime ?? null;
  const recordRaw = options.recordTime ?? options.asOfRecordTime ?? null;
  const useFold = eventRaw !== null || recordRaw !== null;
  if (options.verifyLeakFree === true) {
    check(useFold, 'verifyLeakFree',
      '--verify-leak-free requires --at or --as-of-record-time', 'InvalidInput');
  }

  const load = docs => useFold
    ? foldState(docs, {
        ...(eventRaw !== null ? { eventTime: eventRaw } : {}),
        ...(recordRaw !== null ? { recordTime: recordRaw } : {}),
      })
    : history(docs);

  const h = load(documents);
  const atParam = eventRaw === null ? undefined : eventRaw;
  const baseline = trace(h, options.root, atParam);

  const baseShipped = new Set(baseline.shipped);
  const baseProduced = new Set(baseline.produced);
  const baseReceived = new Set(baseline.received);
  const baseLots = new Set(baseline.lots.map(x => x.id));
  const baseTracked = new Set([...baseProduced, ...baseShipped, ...baseReceived, ...baseLots]);
  const baseAlertReasons = new Set((baseline.alerts || []).map(a => a.reason));

  const effectiveEvents = h.effective.map(withID);
  const idIndex = indexDocumentEventIds(documents);
  const truncated = effectiveEvents.length > MAX_DELETION_EVENTS;
  const inspected = effectiveEvents.slice(0, MAX_DELETION_EVENTS);

  const impacts = [];
  for (const ev of inspected) {
    const id = ev.eventID;
    const reducedDocs = omitEventById(documents, id, idIndex);
    let shippedLost = 0;
    let producedLost = 0;
    let receivedLost = 0;
    let trackedLost = 0;
    let observedDropped = false;
    let newAlerts = [];
    let error = null;

    try {
      const rh = load(reducedDocs);
      const rt = trace(rh, options.root, atParam);
      const rShipped = new Set(rt.shipped || []);
      const rProduced = new Set(rt.produced || []);
      const rReceived = new Set(rt.received || []);
      const rLots = new Set((rt.lots || []).map(x => x.id));
      const rTracked = new Set([...rProduced, ...rShipped, ...rReceived, ...rLots]);

      for (const x of baseShipped) if (!rShipped.has(x)) shippedLost++;
      for (const x of baseProduced) if (!rProduced.has(x)) producedLost++;
      for (const x of baseReceived) if (!rReceived.has(x)) receivedLost++;
      for (const x of baseTracked) if (!rTracked.has(x)) trackedLost++;
      observedDropped = baseline.observed === true && rt.observed !== true;
      newAlerts = [...new Set((rt.alerts || []).map(a => a.reason).filter(r => !baseAlertReasons.has(r)))].sort(compareText);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      error = e.message;
      trackedLost = baseTracked.size;
      shippedLost = baseShipped.size;
      producedLost = baseProduced.size;
      receivedLost = baseReceived.size;
      observedDropped = baseline.observed === true;
    }

    const degradationRatio = baseTracked.size > 0
      ? round6(trackedLost / baseTracked.size)
      : (observedDropped ? 1 : 0);
    const isSinglePointOfFailure = shippedLost > 0 || producedLost > 0 || receivedLost > 0 || observedDropped || error !== null;

    impacts.push({
      eventID: id,
      eventType: ev.type,
      role: classifyEventRole(ev),
      eventTime: ev.eventTime,
      isSinglePointOfFailure,
      degradationRatio,
      shippedLost,
      producedLost,
      receivedLost,
      trackedLost,
      observedDropped,
      newAlerts,
      ...(error ? { error } : {}),
    });
  }

  impacts.sort((a, b) =>
    b.degradationRatio - a.degradationRatio ||
    b.shippedLost - a.shippedLost ||
    b.producedLost - a.producedLost ||
    compareText(a.eventID, b.eventID));

  const spofs = impacts.filter(x => x.isSinglePointOfFailure);
  const maxDegradationRatio = impacts.length ? impacts[0].degradationRatio : 0;
  const meanDegradationRatio = impacts.length
    ? round6(impacts.reduce((sum, x) => sum + x.degradationRatio, 0) / impacts.length)
    : 0;
  const resilienceScore = baseTracked.size > 0 || baseline.observed
    ? round6(Math.max(0, 1 - maxDegradationRatio))
    : null;

  let futureInvariance = null;
  if (options.verifyLeakFree === true) {
    futureInvariance = verifyFutureInvariance(documents, { eventTime: eventRaw, recordTime: recordRaw });
  }

  const alerts = [...(baseline.alerts || [])];
  const notices = [];
  if (spofs.length > 0) {
    alerts.push(entry('SINGLE_POINT_OF_FAILURE',
      'omitting a single event degrades traced outputs or root observability',
      { count: spofs.length, examples: spofs.slice(0, 5).map(x => x.eventID) }));
  }
  if (futureInvariance && !futureInvariance.leakFree) {
    alerts.push(...futureInvariance.alerts);
  }
  if (truncated) {
    alerts.push(entry('INSPECTION_TRUNCATED',
      `evaluated first ${MAX_DELETION_EVENTS} of ${effectiveEvents.length} effective events`,
      { evaluated: inspected.length, total: effectiveEvents.length }));
  }
  if (baseTracked.size === 0 && !baseline.observed) {
    notices.push(entry('NO_TRACKED_GOODS', 'root was not observed in baseline trace; resilience score is null'));
  }

  return {
    schema: RESILIENCE_AUDIT_SCHEMA,
    root: options.root,
    at: eventRaw,
    asOfRecordTime: recordRaw,
    baseline: {
      observed: baseline.observed,
      effectiveEvents: effectiveEvents.length,
      produced: baseProduced.size,
      shipped: baseShipped.size,
      received: baseReceived.size,
      lots: baseLots.size,
      trackedEntities: baseTracked.size,
    },
    summary: {
      evaluatedEvents: inspected.length,
      truncated,
      singlePointsOfFailure: spofs.length,
      maxDegradationRatio,
      meanDegradationRatio,
      resilienceScore,
    },
    bottlenecks: spofs.slice(0, topK),
    allImpacts: impacts.slice(0, topK),
    ...(futureInvariance ? { futureInvariance } : {}),
    reviewRequired: alerts.length > 0,
    alerts,
    notices,
    limits: [...RESILIENCE_LIMITS],
  };
}

module.exports = {
  verifyFutureInvariance,
  resilienceAudit,
  FUTURE_INVARIANCE_SCHEMA,
  RESILIENCE_AUDIT_SCHEMA,
  RESILIENCE_LIMITS,
};
