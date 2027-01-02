'use strict';

// Offline BioQ/AstroQ-style result contracts. Each function works only on
// local EPCIS documents and standard rules; no service is contacted.
const { check, classify: readTerm, expand, instant, term } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { records } = require('./eventid.cjs');
const { foldState } = require('./fold.cjs');
const { trace, lineageLeadTime, ABOUT_THE_COUNT } = require('./trace.cjs');
const { keyOf, flaw } = require('./identity.cjs');
const { passOn } = require('./notes.cjs');
const { compile } = require('./query.cjs');
const { lookup, entries, groups, atGS1 } = require('./cbv/catalog.cjs');
const { measurements: MEASUREMENTS } = require('./cbv/unit-table.json');
const { inspectIdentifier, toDigitalLink } = require('./digitallink.cjs');
const { canonicalJson } = require('./dte.cjs');
const { contentKey } = require('./hash.cjs');
const { FOCUS_THRESHOLD, MIN_REFERENCE, focusOnlineDetect, intervalWeightedStatistics } = require('./sensor-focus.cjs');
const { analyzePeriodicDefrost, pdrsLinearDetect, crossSensorCoherenceAudit } = require('./sensor-periodic.cjs');
const { TEMP_UOMS, DEFAULT_EA_KJ_PER_MOL, THERMAL_LIMITS, computeMktAndBudget, auditDeviceSwitch, auditQualityStream } = require('./sensor-thermal.cjs');
const { evaluateCooccurrenceNullControl } = require('./cooccurrence-stats.cjs');

const COOCCURRENCE_CAVEAT =
  'Co-occurrence is not proof of causation or contamination; zero co-occurrences do not establish safety.';
const RETIREMENT_CAVEAT =
  'Proposed substitution with evidence only; differences between CBV 1.2.2 and 2.0 do not imply automatic conversion.';
const SENSOR_CAVEAT =
  'Anomaly scores are statistical signals from local sensor reports, not a physical non-conformance determination.';
const TRANSITIVE_CAVEAT =
  '2-hop 경유 동시 출현은 공통 로트·시설을 통한 후보 순위 제안일 뿐 인과·오염의 증거가 아니다. (2-hop co-occurrence via a shared lot or facility is a ranking proposal, not proof of causation or contamination.)';
const BUDGET_THRESHOLDS = [50, 75, 90, 95];

function round6(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? value : Number(value.toFixed(6));
}

function round4(value) {
  return value === null || value === undefined || !Number.isFinite(value) ? value : Number(value.toFixed(4));
}

function sha256Hex(text) {
  return require('node:crypto').createHash('sha256').update(text).digest('hex');
}

function digestOf(value) {
  return 'sha256:' + sha256Hex(canonicalJson(value));
}

function envelopeWanted(options) {
  return options && (options.envelope === true || options.envelope === 'source-advisory');
}

function eventRefs(events) {
  return (events || []).map(ev => ({ eventID: ev.eventID ?? null, eventTime: ev.eventTime ?? null }));
}

// Hydra step_budget.rs-style milestones: report only; never changes results or
// truncation. Boundaries are inclusive (used/limit >= 50%).
function budgetMilestone(limit, used) {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used) || used < 0) return null;
  const pct = (used * 100) / limit;
  const crossed = BUDGET_THRESHOLDS.filter(t => pct >= t);
  const next = BUDGET_THRESHOLDS.find(t => pct < t) ?? null;
  return { limit, used, ratio: round6(used / limit), crossed, next };
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadHistory(documents, options = {}) {
  if (options.history) return options.history;
  if (options.fold) return foldState(documents, options.fold);
  return history(documents);
}

function normalizeWindow(window) {
  if (!window) return null;
  const geRaw = window.ge ?? window.GE_eventTime;
  const ltRaw = window.lt ?? window.LT_eventTime;
  const ge = geRaw !== undefined && geRaw !== null ? instant(geRaw, 'window.ge') : null;
  const lt = ltRaw !== undefined && ltRaw !== null ? instant(ltRaw, 'window.lt') : null;
  if (ge !== null && lt !== null) check(ge < lt, 'window', 'window start must precede its end', 'InvalidInput');
  return { ge, lt, raw: { ge: geRaw ?? null, lt: ltRaw ?? null } };
}

function inWindow(event, window) {
  if (!window) return true;
  const at = instant(event.eventTime);
  return (window.ge === null || at >= window.ge) && (window.lt === null || at < window.lt);
}

const CLASS_LISTS = ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'];

function eventIdentifiers(ev) {
  const out = [];
  for (const f of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList']) for (const v of ev[f] || []) out.push(v);
  if (ev.parentID) out.push(ev.parentID);
  for (const f of CLASS_LISTS) for (const q of ev[f] || []) out.push(q.epcClass);
  return out;
}

// The alerts of a report, in the form that a disclosure uses for warnings.
const asWarnings = alerts => alerts.map(({ reason, ...details }) => ({ code: reason, ...details }));

// What the reader noticed about the events that a report selected. gaps are the
// alerts of the trace behind the selection; what the reader noticed is among
// them too, but about another choice of events.
function notedAbout(h, events, more, gaps = []) {
  const chosen = new Set(events.map(ev => ev.eventID)), inUse = new Set(h.effective.map(ev => ev.eventID));
  const { alerts, notices } = passOn(h, id => (chosen.has(id) ? true : inUse.has(id) ? false : undefined), more);
  const told = new Set(alerts.map(x => x.reason));
  return { alerts: [...gaps.filter(x => !told.has(x.reason)), ...alerts], notices };
}

// The events about one root: those that name something which its trace reaches.
// Keys are compared, because one thing may be written in several ways.
function rootScope(h, root) {
  const result = trace(h, root);
  const scope = new Set([result.root]);
  for (const key of ['produced', 'outputClasses', 'contributingInputs', 'shipped', 'received']) {
    for (const v of result[key] || []) scope.add(v);
  }
  for (const t of result.transformations || []) for (const id of t.events || []) scope.add(id);
  for (const s of [...(result.shipments || []), ...(result.receipts || [])]) {
    for (const v of [...(s.scanned || []), ...(s.affected || []), ...(s.direct || [])]) scope.add(v);
    for (const inf of s.inferred || []) scope.add(inf.id);
  }
  for (const list of ['packaging', 'associations', 'transactions']) {
    for (const entry of result[list] || []) {
      scope.add(entry.parent);
      for (const m of entry.members || []) scope.add(m);
    }
  }
  return { covers: ev => scope.has(ev.eventID) || eventIdentifiers(ev).some(id => scope.has(keyOf(id))),
    alerts: result.alerts.filter(x => !ABOUT_THE_COUNT.has(x.reason)) };
}

// ---------------------------------------------------------------------------
// queryWindowDisclosure
// ---------------------------------------------------------------------------

function normalizeFilterEntry(entry) {
  if (typeof entry === 'string') return { param: entry };
  if (typeof entry === 'number') return { code: String(entry) };
  if (!entry || typeof entry !== 'object') return { param: String(entry) };
  if (typeof entry.code === 'string') return { ...entry };
  return { ...entry };
}

function queryWindowDisclosure(input = {}) {
  const limits = { ...(input.limits || {}) };
  const out = {
    schema: 'epcis/query-window-disclosure/1.0',
    filtersApplied: (input.filtersApplied || []).map(normalizeFilterEntry),
    order: input.order && input.order.by
      ? { by: input.order.by, direction: input.order.direction || 'DESC' } : null,
    eventWindow: input.eventWindow
      ? { ge: input.eventWindow.ge ?? null, lt: input.eventWindow.lt ?? null,
        ...(input.eventWindow.at !== undefined ? { at: input.eventWindow.at } : {}) } : null,
    recordWindow: input.recordWindow
      ? { ge: input.recordWindow.ge ?? null, lt: input.recordWindow.lt ?? null,
        ...(input.recordWindow.at !== undefined ? { at: input.recordWindow.at } : {}) } : null,
    effective: !!input.effective,
    limits,
    truncated: !!input.truncated,
    omittedCount: input.omittedCount ?? 0,
    matchedCount: input.matchedCount ?? null,
    returnedCount: input.returnedCount ?? null,
    page: input.page ?? null,
    appliedBy: input.appliedBy || 'cli',
    warnings: (input.warnings || []).map(normalizeFilterEntry),
  };
  if (input.budgetMilestones) {
    let budget = null;
    if (input.budget && Number.isFinite(input.budget.limit)) {
      budget = budgetMilestone(input.budget.limit, input.budget.used ?? 0);
    } else if (Number.isFinite(limits.eventCountLimit) && out.returnedCount !== null && out.returnedCount !== undefined) {
      budget = budgetMilestone(limits.eventCountLimit, out.returnedCount);
    } else if (Number.isFinite(limits.sqlScanLimit) && out.matchedCount !== null && out.matchedCount !== undefined) {
      budget = budgetMilestone(limits.sqlScanLimit, out.matchedCount);
    }
    if (budget) {
      out.budget = budget;
      if (budget.crossed.length) {
        const last = budget.crossed[budget.crossed.length - 1];
        out.warnings.push({ code: 'BUDGET_MILESTONE_' + last,
          message: 'usage crossed a budget milestone', threshold: last,
          limit: budget.limit, used: budget.used, ratio: budget.ratio });
      }
    }
  }
  if (input.envelope === true || input.envelope === 'source-advisory') {
    const { schema, ...rest } = out;
    return {
      schema: 'epcis/query-window-disclosure/2.0-source-advisory',
      source: { count: out.returnedCount ?? out.matchedCount ?? null, contract: schema },
      advisory: { kind: 'query-metadata',
        reviewRequired: out.truncated === true || out.warnings.length > 0, ...rest },
      summary: { filters: out.filtersApplied.length, warnings: out.warnings.length,
        truncated: out.truncated, matchedCount: out.matchedCount, returnedCount: out.returnedCount,
        digest: digestOf(out) },
    };
  }
  return out;
}

function queryWindowForQuery(query, counts = {}, options = {}) {
  const filters = [];
  for (const key of Object.keys(query).sort()) {
    if (['orderBy', 'orderDirection', 'eventCountLimit', 'maxEventCount'].includes(key)) continue;
    filters.push({ param: key, value: structuredClone(query[key]) });
  }
  const eventWindow = query.GE_eventTime !== undefined || query.LT_eventTime !== undefined
    ? { ge: query.GE_eventTime ?? null, lt: query.LT_eventTime ?? null } : null;
  const recordWindow = query.GE_recordTime !== undefined || query.LT_recordTime !== undefined
    ? { ge: query.GE_recordTime ?? null, lt: query.LT_recordTime ?? null } : null;
  const limits = {};
  if (options.sqlScanLimit !== undefined) limits.sqlScanLimit = options.sqlScanLimit;
  if (query.eventCountLimit !== undefined) limits.eventCountLimit = query.eventCountLimit;
  if (query.maxEventCount !== undefined) limits.maxEventCount = query.maxEventCount;
  if (options.pageSize !== undefined) limits.pageSize = options.pageSize;
  if (options.snapshotTtlSec !== undefined) limits.snapshotTtlSec = options.snapshotTtlSec;
  const matched = counts.matchedCount ?? null;
  const returned = counts.returnedCount ?? null;
  const truncated = !!counts.truncated || (matched !== null && returned !== null && returned < matched);
  const omitted = counts.omittedCount ?? (truncated && matched !== null && returned !== null ? matched - returned : 0);
  const warnings = [...(options.warnings || [])];
  if (truncated && query.eventCountLimit !== undefined) {
    warnings.push({
      code: 'LIMIT_APPLIED',
      message: 'eventCountLimit returned an initial slice of the matching events',
      limit: query.eventCountLimit,
      matchedCount: matched,
      returnedCount: returned,
      omittedCount: omitted,
    });
  }
  if (options.ignoredBySql && options.ignoredBySql.length) {
    warnings.push({
      code: 'FILTER_IGNORED_BY_SQL',
      message: 'some filters are applied only after the SQL scan result and do not narrow the database scan',
      parameters: [...options.ignoredBySql].sort(),
    });
  }
  return queryWindowDisclosure({
    filtersApplied: filters,
    order: query.orderBy ? { by: query.orderBy, direction: query.orderDirection || 'DESC' } : null,
    eventWindow, recordWindow,
    effective: !!options.effective,
    limits,
    truncated,
    omittedCount: omitted,
    matchedCount: matched,
    returnedCount: returned,
    page: options.page ?? null,
    appliedBy: options.appliedBy || 'cli',
    warnings,
    ...(options.budgetMilestones ? { budgetMilestones: true } : {}),
    ...(options.budget ? { budget: options.budget } : {}),
    ...(options.envelope ? { envelope: options.envelope } : {}),
  });
}

function disclosureForLocalQuery(query, events, result, options = {}) {
  const base = {};
  for (const [k, v] of Object.entries(query)) {
    if (['orderBy', 'orderDirection', 'eventCountLimit', 'maxEventCount'].includes(k)) continue;
    base[k] = v;
  }
  const matched = options.matched ?? compile(base)(events).length;
  const returned = result.length;
  return queryWindowForQuery(query, { matchedCount: matched, returnedCount: returned,
    truncated: returned < matched, omittedCount: matched - returned }, {
    ...options, appliedBy: 'cli',
  });
}

// ---------------------------------------------------------------------------
// lotCooccurrence
// ---------------------------------------------------------------------------

function cooccurrenceContextId(ev) {
  if (ev.type === 'TransformationEvent' && ev.transformationID) return 'process:' + keyOf(ev.transformationID);
  if ((ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') && ev.parentID) {
    return 'aggregation:' + ev.eventID;
  }
  return 'event:' + ev.eventID;
}

// Every pair is an entry of the answer, with --null-control two long ones. Many
// more do not fit into one text, and the same pairs in very many contexts take
// as long as very many pairs.
const MAX_PAIRS = { plain: 750000, nullControl: 250000 }, MAX_MEETINGS = 6000000;

function sdTerm(value) {
  const hit = lookup(value);
  if (hit?.entry.group === 'SDT') return hit.entry.term;
  try { return term('SDT', value); } catch { return null; }
}

function lotCooccurrence(documents, options = {}) {
  const h = loadHistory(documents, options);
  let events = (options.events || h.effective).slice();
  const window = normalizeWindow(options.window || options.eventWindow);
  events = events.filter(ev => inWindow(ev, window));
  const scope = options.root ? rootScope(h, options.root) : null;
  if (scope) events = events.filter(scope.covers);
  const resourcesWanted = new Set((options.resources || ['material', 'equipment', 'supplier']));
  for (const r of resourcesWanted) {
    check(['material', 'equipment', 'supplier'].includes(r), 'resources',
      'expected material, equipment or supplier', 'InvalidInput');
  }
  const minCount = options.minCount === undefined ? 1 : Number(options.minCount);
  check(Number.isSafeInteger(minCount) && minCount >= 1, 'minCount', 'expected a positive integer', 'InvalidInput');
  const rareThreshold = options.rareThreshold === undefined ? 1 : Number(options.rareThreshold);
  check(Number.isSafeInteger(rareThreshold) && rareThreshold >= 0, 'rareThreshold', 'expected a non-negative integer', 'InvalidInput');
  const contentKeyOrder = options.contentKeyOrder === true;
  const adjustRaw = options.adjust;
  const adjustEnabled = adjustRaw === true || (adjustRaw !== null && typeof adjustRaw === 'object' && adjustRaw.enabled === true);
  const adjustConfig = adjustEnabled ? {
    maxNeighbors: 16, maxWays: 16, maxRankDrop: 1, maxScoreDropRatio: 0.1, voteWeight: 0.2,
    ...(typeof adjustRaw === 'object' ? adjustRaw : {}),
  } : null;
  if (adjustConfig) {
    check(Number.isSafeInteger(adjustConfig.maxNeighbors) && adjustConfig.maxNeighbors >= 1, 'adjust.maxNeighbors', 'expected a positive integer', 'InvalidInput');
    check(Number.isSafeInteger(adjustConfig.maxWays) && adjustConfig.maxWays >= 1, 'adjust.maxWays', 'expected a positive integer', 'InvalidInput');
    check(Number.isSafeInteger(adjustConfig.maxRankDrop) && adjustConfig.maxRankDrop >= 0, 'adjust.maxRankDrop', 'expected a non-negative integer', 'InvalidInput');
    check(Number.isFinite(adjustConfig.maxScoreDropRatio) && adjustConfig.maxScoreDropRatio >= 0 && adjustConfig.maxScoreDropRatio <= 1,
      'adjust.maxScoreDropRatio', 'expected a number between 0 and 1', 'InvalidInput');
    check(Number.isFinite(adjustConfig.voteWeight) && adjustConfig.voteWeight >= 0 && adjustConfig.voteWeight <= 1,
      'adjust.voteWeight', 'expected a number between 0 and 1', 'InvalidInput');
  }
  const eventKeyById = new Map();
  if (contentKeyOrder) {
    for (const ev of h.effective || []) eventKeyById.set(ev.eventID, contentKey(ev));
    for (const ev of events) if (!eventKeyById.has(ev.eventID)) eventKeyById.set(ev.eventID, contentKey(ev));
  }
  const tailKey = ids => {
    if (!contentKeyOrder) return '';
    return (ids || []).map(id => eventKeyById.get(id) || '').sort().join('\u0000');
  };

  // A resource written in two ways is one resource. The first spelling is shown.
  const spelling = new Map();
  const same = id => { const key = keyOf(id); if (!spelling.has(key)) spelling.set(key, id); return spelling.get(key); };
  const contexts = new Map(); // id -> { resources: Map(key->{type,id}), events:Set, suppliersByRole: Map(role->Map(id->Set eventIDs)) }
  const unmapped = new Map(); // key -> { resource, eventIDs:Set }
  const resourceContexts = new Map();

  function context(id) {
    if (!contexts.has(id)) contexts.set(id, { resources: new Map(), events: new Set(),
      suppliersByRole: new Map() });
    return contexts.get(id);
  }
  function addResource(ctx, ctxId, type, written, field, eventID) {
    if (!written || !resourcesWanted.has(type)) return;
    const id = same(written), key = type + '\u0000' + id;
    if (!ctx.resources.has(key)) ctx.resources.set(key, { type, id, basis: new Set() });
    ctx.resources.get(key).basis.add(type + ':' + field);
    let mapped = !flaw(id);
    if (mapped && type !== 'supplier' && /^urn:epc:/i.test(id)) {
      try { toDigitalLink(id); } catch { mapped = false; }
    }
    if (!mapped) {
      if (!unmapped.has(key)) unmapped.set(key, { resource: { type, id }, eventIDs: new Set() });
      unmapped.get(key).eventIDs.add(eventID);
    }
    if (!resourceContexts.has(key)) resourceContexts.set(key, new Set());
    resourceContexts.get(key).add(ctxId);
  }
  for (const ev of events) {
    const ctxId = cooccurrenceContextId(ev);
    const ctx = context(ctxId);
    ctx.events.add(ev.eventID);
    if (ev.type === 'TransformationEvent') {
      for (const id of ev.inputEPCList || []) addResource(ctx, ctxId, 'material', id, 'inputEPCList', ev.eventID);
      for (const q of ev.inputQuantityList || []) addResource(ctx, ctxId, 'material', q.epcClass, 'inputQuantityList', ev.eventID);
    }
    if (ev.readPoint?.id) addResource(ctx, ctxId, 'equipment', ev.readPoint.id, 'readPoint', ev.eventID);
    if (ev.bizLocation?.id) addResource(ctx, ctxId, 'equipment', ev.bizLocation.id, 'bizLocation', ev.eventID);
    for (const element of ev.sensorElementList || []) {
      if (element.sensorMetadata?.deviceID) {
        addResource(ctx, ctxId, 'equipment', element.sensorMetadata.deviceID, 'sensorMetadata.deviceID', ev.eventID);
      }
      for (const r of element.sensorReport || []) {
        if (r.deviceID) addResource(ctx, ctxId, 'equipment', r.deviceID, 'sensorReport.deviceID', ev.eventID);
      }
    }
    for (const [field, key] of [['sourceList', 'source'], ['destinationList', 'destination']]) {
      for (const row of ev[field] || []) {
        const id = same(row[key]);
        const sdt = sdTerm(row.type);
        if (!(sdt === 'owning_party' || sdt === 'possessing_party')) continue;
        addResource(ctx, ctxId, 'supplier', id, field, ev.eventID);
        const role = field === 'sourceList' ? 'source' : 'destination';
        if (!ctx.suppliersByRole.has(role)) ctx.suppliersByRole.set(role, new Map());
        if (!ctx.suppliersByRole.get(role).has(id)) ctx.suppliersByRole.get(role).set(id, new Set());
        ctx.suppliersByRole.get(role).get(id).add(ev.eventID);
      }
    }
  }
  // Drop contexts without derived resources.
  for (const [ctxId, ctx] of [...contexts]) {
    if (!ctx.resources.size) contexts.delete(ctxId);
  }
  const totalContexts = contexts.size;
  const pairMap = new Map();
  const most = options.nullControl ? MAX_PAIRS.nullControl : MAX_PAIRS.plain;
  const fits = ok => check(ok, 'pairs', 'more than ' + most.toLocaleString('en') + ' pairs of things occur together, or fewer in very many events. ' + (options.nullControl ? 'With --null-control this' : 'This') + ' tool compares up to that many. ' +
    'Take fewer events with --root, --ge-event-time and --lt-event-time, or leave out a kind of thing with --resources', 'TooLarge');
  let meetings = 0;
  for (const { resources: { size } } of contexts.values()) { const n = size * (size - 1) / 2; fits(n <= most); meetings += n; }
  fits(meetings <= MAX_MEETINGS);
  for (const [ctxId, ctx] of contexts) {
    const keys = [...ctx.resources.keys()].sort((x, y) => {
      const a = ctx.resources.get(x), b = ctx.resources.get(y);
      return compareText(a.type, b.type) || compareText(a.id, b.id);
    });
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const pk = keys[i] + '\u0001' + keys[j];
        if (!pairMap.has(pk)) {
          fits(pairMap.size < most);
          pairMap.set(pk, {
            a: ctx.resources.get(keys[i]), b: ctx.resources.get(keys[j]),
            contexts: new Set(), eventIDs: new Set(), basis: new Set(),
          });
        }
        const pair = pairMap.get(pk);
        pair.contexts.add(ctxId);
        for (const eid of ctx.events) pair.eventIDs.add(eid);
        for (const basis of ctx.resources.get(keys[i]).basis) pair.basis.add(basis);
        for (const basis of ctx.resources.get(keys[j]).basis) pair.basis.add(basis);
      }
    }
  }
  const pairList = [...pairMap.values()].map(pair => {
    const ctxA = resourceContexts.get(pair.a.type + '\u0000' + pair.a.id)?.size || 0;
    const ctxB = resourceContexts.get(pair.b.type + '\u0000' + pair.b.id)?.size || 0;
    const lotCount = pair.contexts.size;
    const support = totalContexts ? lotCount / totalContexts : 0;
    const lift = ctxA && ctxB ? (lotCount * totalContexts) / (ctxA * ctxB) : null;
    return {
      a: { type: pair.a.type, id: pair.a.id }, b: { type: pair.b.type, id: pair.b.id },
      cooccurCount: pair.eventIDs.size,
      lotCount,
      support: round6(support),
      lift: lift === null ? null : round6(lift),
      eventIDs: [...pair.eventIDs].sort(),
      basis: [...pair.basis].sort(),
    };
  }).sort((x, y) =>
    y.cooccurCount - x.cooccurCount || y.lotCount - x.lotCount ||
    compareText(x.a.type, y.a.type) || compareText(x.a.id, y.a.id) ||
    compareText(x.b.type, y.b.type) || compareText(x.b.id, y.b.id) ||
    (contentKeyOrder ? compareText(tailKey(x.eventIDs), tailKey(y.eventIDs)) : 0));

  const anomalies = [];
  for (const pair of pairList) {
    if (totalContexts > rareThreshold && pair.lotCount <= rareThreshold) {
      anomalies.push({
        pair: { a: pair.a, b: pair.b },
        reason: 'RARE_COMBINATION',
        score: round6(1 - pair.support),
        evidenceEventIDs: pair.eventIDs,
      });
    }
  }
  // Mixed supplier: a context tied to multiple distinct parties in the same role.
  const mixed = new Map();
  for (const [ctxId, ctx] of contexts) {
    for (const [role, suppliers] of ctx.suppliersByRole) {
      const ids = [...suppliers.keys()].sort();
      if (ids.length < 2) continue;
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          const pk = role + '\u0000' + ids[i] + '\u0000' + ids[j];
          if (!mixed.has(pk)) mixed.set(pk, {
            role,
            pair: { a: { type: 'supplier', id: ids[i] }, b: { type: 'supplier', id: ids[j] } },
            contexts: new Set(), eventIDs: new Set(),
          });
          mixed.get(pk).contexts.add(ctxId);
          for (const eid of ctx.events) mixed.get(pk).eventIDs.add(eid);
        }
      }
    }
  }
  for (const slot of mixed.values()) {
    anomalies.push({
      pair: slot.pair,
      reason: 'MIXED_SUPPLIER',
      score: slot.contexts.size,
      role: slot.role,
      evidenceEventIDs: [...slot.eventIDs].sort(),
    });
  }
  for (const item of unmapped.values()) {
    anomalies.push({
      pair: { a: item.resource, b: null },
      reason: 'UNMAPPED_RESOURCE',
      score: null,
      evidenceEventIDs: [...item.eventIDs].sort(),
    });
  }
  anomalies.sort((x, y) =>
    compareText(x.reason, y.reason) ||
    compareText(x.pair?.a?.type || '', y.pair?.a?.type || '') ||
    compareText(x.pair?.a?.id || '', y.pair?.a?.id || '') ||
    compareText(x.pair?.b?.type || '', y.pair?.b?.type || '') ||
    compareText(x.pair?.b?.id || '', y.pair?.b?.id || '') ||
    (contentKeyOrder ? compareText(tailKey(x.evidenceEventIDs), tailKey(y.evidenceEventIDs)) : 0));

  // A source or destination of a type that nobody can read is not among the suppliers.
  const noted = notedAbout(h, events, { NO_EVENTS: () => 'alert',
    IDENTIFIER_PREFIX_NOT_READ: near => near && 'alert', IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT: near => near && 'alert',
    UNDECLARED_PREFIX: (near, where) => near && /\.(?:source|destination)List\[\d+\]\.type$/.test(where) && 'alert',
  }, scope?.alerts);
  const base = {
    schema: 'epcis/lot-cooccurrence/1.0',
    reviewRequired: true,
    caveat: COOCCURRENCE_CAVEAT,
    stats: { events: events.length, contexts: totalContexts, resources: resourceContexts.size, pairs: pairList.length },
    pairs: pairList.filter(pair => pair.lotCount >= minCount),
    anomalies,
    disclosure: queryWindowDisclosure({
      filtersApplied: [
        ...(options.root ? [{ param: 'root', value: options.root }] : []),
        ...(options.resources ? [{ param: 'resources', value: [...resourcesWanted].sort() }] : []),
      ],
      eventWindow: window?.raw ?? null,
      effective: true,
      limits: { minCount, rareThreshold },
      truncated: false,
      appliedBy: 'cli',
      warnings: [...(h.unresolved?.length ? [{ code: 'UNRESOLVED_CORRECTIONS', eventIDs: h.unresolved }] : []), ...asWarnings(noted.alerts)],
      ...(options.budgetMilestones ? { budgetMilestones: true } : {}),
      ...(options.budget ? { budget: options.budget } : {}),
    }),
    ...(noted.notices.length ? { notices: noted.notices } : {}),
  };

  if (adjustEnabled) {
    // Third-resource (A -> C -> B) cross adjustment. Link strength is the
    // Jaccard overlap of the two resources' context sets (not lift, which is
    // unbounded). Only proposals are added; pairs and anomalies are unchanged.
    const resourceKey = r => r.type + '\u0000' + r.id;
    const infoByKey = new Map();
    const link = new Map(); // "keyA\u0001keyB" -> weight (keys sorted)
    for (const p of pairList) {
      const ka = resourceKey(p.a), kb = resourceKey(p.b);
      infoByKey.set(ka, p.a);
      infoByKey.set(kb, p.b);
    }
    for (const p of pairList) {
      const ka = resourceKey(p.a), kb = resourceKey(p.b);
      const ca = resourceContexts.get(ka) || new Set();
      const cb = resourceContexts.get(kb) || new Set();
      const inter = p.lotCount;
      const union = ca.size + cb.size - inter;
      if (!union) continue;
      const w = inter / union;
      if (w <= 0) continue;
      const lk = ka < kb ? ka + '\u0001' + kb : kb + '\u0001' + ka;
      if (!link.has(lk) || w > link.get(lk)) link.set(lk, w);
    }
    const neighbors = new Map();
    for (const [lk, w] of link) {
      const [ka, kb] = lk.split('\u0001');
      if (!neighbors.has(ka)) neighbors.set(ka, []);
      if (!neighbors.has(kb)) neighbors.set(kb, []);
      neighbors.get(ka).push([kb, w]);
      neighbors.get(kb).push([ka, w]);
    }
    const top = new Map();
    for (const [k, list] of neighbors) {
      list.sort((x, y) => y[1] - x[1] || compareText(x[0], y[0]));
      top.set(k, new Map(list.slice(0, adjustConfig.maxNeighbors)));
    }
    // Candidate pairs sharing a common neighbour c that is in the top list of both.
    const candidates = new Map();
    for (const ka of [...top.keys()].sort(compareText)) {
      for (const c of top.get(ka).keys()) {
        for (const kb of top.get(c).keys()) {
          if (kb === ka || kb === c) continue;
          if (!top.get(kb) || !top.get(kb).has(c)) continue;
          const [x, y] = ka < kb ? [ka, kb] : [kb, ka];
          const ck = x + '\u0001' + y;
          if (!candidates.has(ck)) candidates.set(ck, { x, y, vias: new Map() });
          const way = Math.min(link.get(ka < c ? ka + '\u0001' + c : c + '\u0001' + ka),
            link.get(kb < c ? kb + '\u0001' + c : c + '\u0001' + kb));
          if (!(way > 0)) continue;
          const slot = candidates.get(ck);
          if (!slot.vias.has(c) || way > slot.vias.get(c)) slot.vias.set(c, way);
        }
      }
    }
    const direct = new Map();
    for (const p of pairList) {
      const ka = resourceKey(p.a), kb = resourceKey(p.b);
      direct.set(ka + '\u0001' + kb, p);
    }
    const list = [...candidates.values()].map(slot => {
      const vias = [...slot.vias].map(([c, way]) => ({ c, way }))
        .sort((p, q) => q.way - p.way || compareText(p.c, q.c)).slice(0, adjustConfig.maxWays);
      const sumWay = vias.reduce((n, v) => n + v.way, 0);
      const pair = direct.get(slot.x + '\u0001' + slot.y) || null;
      const baseSupport = pair ? pair.support : 0;
      return { x: slot.x, y: slot.y, vias, sumWay, pair, baseSupport };
    });
    const totalWay = list.reduce((n, item) => n + item.sumWay, 0);
    let maxBase = 0;
    for (const item of list) if (item.baseSupport > maxBase) maxBase = item.baseSupport;
    for (const item of list) {
      item.voteShare = totalWay > 0 ? item.sumWay / totalWay : 0;
      item.adjustedRaw = (1 - adjustConfig.voteWeight) * item.baseSupport + adjustConfig.voteWeight * item.voteShare;
    }
    const byBase = [...list].sort((p, q) => q.baseSupport - p.baseSupport || compareText(p.x, q.x) || compareText(p.y, q.y));
    const byAdj = [...list].sort((p, q) => q.adjustedRaw - p.adjustedRaw || compareText(p.x, q.x) || compareText(p.y, q.y));
    const baseRank = new Map(), adjRank = new Map();
    byBase.forEach((item, i) => baseRank.set(item, i + 1));
    byAdj.forEach((item, i) => adjRank.set(item, i + 1));
    let adoptedCount = 0, guardBlocked = 0;
    const proposals = list.map(item => {
      let guard = null;
      let finalAdjusted = item.adjustedRaw;
      const drop = adjRank.get(item) - baseRank.get(item);
      if (drop > adjustConfig.maxRankDrop) {
        guard = { type: 'RANK_DROP', baseRank: baseRank.get(item), adjustedRank: adjRank.get(item) };
      } else if (item.adjustedRaw < item.baseSupport - adjustConfig.maxScoreDropRatio * maxBase) {
        guard = { type: 'SCORE_DROP', baseSupport: round6(item.baseSupport),
          adjusted: round6(item.adjustedRaw),
          floor: round6(item.baseSupport - adjustConfig.maxScoreDropRatio * maxBase) };
      }
      if (guard) { finalAdjusted = item.baseSupport; guardBlocked++; }
      else adoptedCount++;
      const a = infoByKey.get(item.x), b = infoByKey.get(item.y);
      const match = item.x < item.y ? [a, b] : [b, a];
      return {
        a: { type: match[0].type, id: match[0].id },
        b: { type: match[1].type, id: match[1].id },
        base: { support: round6(item.baseSupport),
          lift: item.pair ? item.pair.lift : null,
          cooccurCount: item.pair ? item.pair.cooccurCount : 0,
          lotCount: item.pair ? item.pair.lotCount : 0 },
        adjusted: round6(finalAdjusted),
        voteShare: round6(item.voteShare),
        via: item.vias.map(v => ({ c: { type: infoByKey.get(v.c).type, id: infoByKey.get(v.c).id },
          weakLink: round6(v.way) })),
        guard,
      };
    }).sort((p, q) => q.adjusted - p.adjusted ||
      compareText(p.a.type, q.a.type) || compareText(p.a.id, q.a.id) ||
      compareText(p.b.type, q.b.type) || compareText(p.b.id, q.b.id));
    base.viaProposals = proposals;
    base.adjust = {
      enabled: true, linkStrength: 'jaccard',
      applied: adoptedCount || false, guardBlocked, candidates: list.length,
      maxNeighbors: adjustConfig.maxNeighbors, maxWays: adjustConfig.maxWays,
      maxRankDrop: adjustConfig.maxRankDrop, maxScoreDropRatio: adjustConfig.maxScoreDropRatio,
      voteWeight: adjustConfig.voteWeight,
    };
    base.transitiveCaveat = TRANSITIVE_CAVEAT;
  }

  const nullControlRaw = options.nullControl;
  check(nullControlRaw === undefined || ['boolean', 'object'].includes(typeof nullControlRaw), 'nullControl', 'expected true, false or an object', 'InvalidInput');
  const nullControlEnabled = nullControlRaw === true ||
    (nullControlRaw !== null && typeof nullControlRaw === 'object' && nullControlRaw.enabled !== false);
  if (!nullControlEnabled) {
    check(options.seed === undefined && options.permutations === undefined && options.minIndependentRuns === undefined,
      'nullControl', 'seed, permutations and minIndependentRuns require nullControl: true', 'InvalidInput');
  }
  if (nullControlEnabled) {
    const ncOpts = typeof nullControlRaw === 'object' && nullControlRaw !== null ? nullControlRaw : {};
    // The reader knows which documents an event came from, also without an
    // eventID or with another spelling of it.
    const { rows } = Array.isArray(documents) ? records(documents) : { rows: new Map() }, byID = new Map(events.map(ev => [ev.eventID, ev]));
    base.nullControl = evaluateCooccurrenceNullControl({
      pairs: base.pairs,
      contexts: new Map([...contexts].map(([id, ctx]) => [id, { resources: ctx.resources, events: [...ctx.events].map(x => byID.get(x)),
        documents: new Set([...ctx.events].flatMap(x => rows.get(x)?.seen.original.map(y => y.document) ?? [])) }])),
      documentCount: Array.isArray(documents) ? documents.length : 1,
      eventCount: rows.size || events.length,
      chosen: scope !== null,
    }, {
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.permutations !== undefined ? { permutations: options.permutations } : {}),
      ...(options.minIndependentRuns !== undefined ? { minIndependentRuns: options.minIndependentRuns } : {}),
      ...ncOpts,
    });
    base.disclosure.warnings.push(...asWarnings(base.nullControl.alerts || []));
  }

  if (envelopeWanted(options)) {
    const { schema, disclosure, ...rest } = base;
    return {
      schema: 'epcis/lot-cooccurrence/2.0-source-advisory',
      source: { count: events.length, eventRefs: eventRefs(events) },
      advisory: { kind: 'statistical-signal', reviewRequired: true, ...rest },
      summary: { events: base.stats.events, contexts: base.stats.contexts,
        resources: base.stats.resources, pairs: base.stats.pairs,
        anomalies: base.anomalies.length, digest: digestOf(base) },
      disclosure,
    };
  }
  return base;
}

// ---------------------------------------------------------------------------
// identifierRetirementChain
// ---------------------------------------------------------------------------

function termStepInput(termInput) {
  if (typeof termInput === 'string') return { group: undefined, value: termInput };
  return termInput && typeof termInput === 'object'
    ? { group: termInput.group, value: termInput.value } : null;
}

function identifierRetirementChain(input = {}, options = {}) {
  const steps = [];
  let reviewRequired = false;
  const rank = { mapped: 0, ambiguous: 1, unmapped: 2, 'fail-closed': 3 };
  function add(step) {
    steps.push(step);
    if (step.status !== 'mapped' || step.deprecated) reviewRequired = true;
  }

  if (input.identifier !== undefined) {
    const value = input.identifier;
    if (typeof value === 'string' && /^urn:epc:/i.test(value)) {
      try {
        const mapped = toDigitalLink(value);
        add({
          from: { kind: 'epc-urn', value },
          to: { kind: 'digital-link', value: mapped.digitalLink },
          scheme: mapped.scheme, level: mapped.level,
          basis: 'TDS_DIGITAL_LINK', status: 'mapped',
        });
      } catch (e) {
        add({
          from: { kind: 'epc-urn', value },
          to: null,
          basis: 'TDS_DIGITAL_LINK',
          status: e.code === 'UnsupportedScheme' ? 'unmapped' : 'fail-closed',
          reason: e.code || 'INVALID_IDENTIFIER',
        });
      }
    } else if (typeof value === 'string' && /^https?:\/\//i.test(value)) {
      const info = inspectIdentifier(value, options);
      if (info.ok && info.gcpLengthRequired) {
        add({
          from: { kind: 'digital-link', value },
          to: { kind: 'digital-link', value },
          basis: 'TDS_DIGITAL_LINK', status: 'mapped', checkDigit: 'valid',
          note: 'ALREADY_DIGITAL_LINK', gcpLengthRequired: true,
        });
      } else if (info.ok) {
        add({
          from: { kind: 'digital-link', value },
          to: { kind: 'digital-link', value },
          basis: 'TDS_DIGITAL_LINK', status: 'mapped', checkDigit: 'valid',
          note: 'ALREADY_DIGITAL_LINK', scheme: info.scheme,
        });
      } else {
        add({
          from: { kind: 'digital-link', value },
          to: null,
          basis: 'TDS_DIGITAL_LINK',
          status: 'fail-closed',
          reason: info.code || 'INVALID_IDENTIFIER',
        });
      }
    } else {
      add({ from: { kind: 'epc-urn', value: value ?? null }, to: null,
        basis: 'TDS_DIGITAL_LINK', status: 'unmapped', reason: 'UNRECOGNISED_IDENTIFIER' });
    }
  }

  if (input.term !== undefined) {
    const t = termStepInput(input.term);
    if (!t || typeof t.value !== 'string' || !t.value) {
      add({ from: { kind: 'cbv-1.2.2-term', value: null }, to: null,
        basis: 'CBV2_CROSSWALK', status: 'fail-closed', reason: 'INVALID_TERM_INPUT' });
    } else {
      const removed = ['transforming', 'urn:epcglobal:cbv:bizstep:transforming',
        'https://ref.gs1.org/cbv/BizStep-transforming'];
      if (removed.includes(t.value)) {
        add({
          from: { kind: 'cbv-1.2.2-term', value: t.value },
          to: null,
          basis: 'CBV2_CROSSWALK',
          status: 'fail-closed',
          reason: 'REMOVED_IN_CBV_2_0',
        });
      } else {
        let candidates = entries.filter(e =>
          (!t.group || e.group === t.group) &&
          (e.term === t.value || e.web === t.value || e.urn === t.value));
        if (!t.group) candidates = entries.filter(e =>
          (e.term === t.value || e.web === t.value || e.urn === t.value));
        if (t.group && !groups.includes(t.group)) {
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK', status: 'fail-closed', reason: 'UNKNOWN_GROUP',
          });
        } else if (candidates.length === 0) {
          const wrong = entries.find(e => e.term === t.value || e.web === t.value || e.urn === t.value);
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK',
            status: wrong ? 'fail-closed' : 'unmapped',
            reason: wrong ? 'WRONG_VOCABULARY' : 'UNKNOWN_TERM',
          });
        } else if (candidates.length > 1) {
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: null, basis: 'CBV2_CROSSWALK', status: 'ambiguous',
            candidates: candidates.map(e => ({ group: e.group, term: e.term, web: e.web })),
          });
        } else {
          const entry = candidates[0];
          add({
            from: { kind: 'cbv-1.2.2-term', value: t.value },
            to: { kind: 'cbv-2.0-term', value: entry.web, term: entry.term, group: entry.group },
            basis: 'CBV2_CROSSWALK', status: 'mapped',
            ...(entry.deprecated ? { deprecated: true } : {}),
          });
        }
      }
    }
  }

  let terminal = null, alerts = [];
  if (input.eventID !== undefined) {
    const docs = options.documents || input.documents || [];
    if (!docs.length) {
      add({
        from: { kind: 'event-id', value: input.eventID },
        to: null, basis: 'ERROR_DECLARATION', status: 'fail-closed', reason: 'NO_CORRECTION_HISTORY',
      });
      terminal = { kind: 'event-id', value: input.eventID, present: false, corrected: false };
    } else {
      const h = history(docs);
      // What can hide an event, or which event another one names.
      ({ alerts } = passOn(h, () => false, { NO_EVENTS: () => 'alert',
        IDENTIFIER_PREFIX_NOT_READ: (near, where) => /\.(?:eventID|correctiveEventIDs\[\d+\])$/.test(where) && 'alert',
        IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT: (near, where) => /\.(?:eventID|errorDeclaration)$/.test(where) && 'alert' }));
      const byId = new Map();
      for (const ev of h.raw) {
        if (!byId.has(ev.eventID)) byId.set(ev.eventID, { originals: [], declarations: [] });
        if (ev.errorDeclaration) byId.get(ev.eventID).declarations.push(ev);
        else byId.get(ev.eventID).originals.push(ev);
      }
      let current = expand(input.eventID, h.context[1]);
      const visited = new Set([current]);
      let corrected = false;
      let stop = false;
      while (!stop) {
        const row = byId.get(current);
        if (!row) {
          if (corrected) {
            terminal = { kind: 'event-id', value: current, present: false, corrected: false };
            reviewRequired = true;
          } else {
            add({ from: { kind: 'event-id', value: current }, to: null,
              basis: 'ERROR_DECLARATION', status: 'unmapped', reason: 'EVENT_NOT_FOUND' });
            terminal = { kind: 'event-id', value: current, present: false, corrected: false };
          }
          break;
        }
        if (!row.declarations.length) {
          terminal = { kind: 'event-id', value: current, present: true, corrected: false };
          break;
        }
        const declaration = row.declarations[0];
        const refs = declaration.errorDeclaration.correctiveEventIDs || [];
        if (!refs.length) {
          add({
            from: { kind: 'event-id', value: current },
            to: null, basis: 'ERROR_DECLARATION', status: 'unmapped', reason: 'NO_CORRECTIVE_EVENT',
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'NO_CORRECTIVE_EVENT' };
          break;
        }
        if (refs.length > 1) {
          add({
            from: { kind: 'event-id', value: current },
            to: null, basis: 'ERROR_DECLARATION', status: 'ambiguous', candidates: [...refs].sort(),
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'MULTIPLE_CORRECTIVE_EVENTS' };
          break;
        }
        const next = refs[0];
        if (visited.has(next)) {
          add({
            from: { kind: 'event-id', value: current },
            to: { kind: 'event-id', value: next }, basis: 'ERROR_DECLARATION',
            status: 'fail-closed', reason: 'CORRECTION_CYCLE',
            declarationTime: declaration.errorDeclaration.declarationTime,
          });
          terminal = { kind: 'event-id', value: current, present: true, corrected: true,
            reason: 'CORRECTION_CYCLE' };
          break;
        }
        visited.add(next);
        corrected = true;
        add({
          from: { kind: 'event-id', value: current },
          to: { kind: 'event-id', value: next,
            eventType: byId.get(next)?.originals[0]?.type ?? null },
          basis: 'ERROR_DECLARATION', status: 'mapped',
          sourceEventIDs: [current],
          declarationTime: declaration.errorDeclaration.declarationTime,
        });
        current = next;
      }
    }
  }

  const statuses = steps.map(s => s.status);
  const hasInput = input.identifier !== undefined || input.term !== undefined || input.eventID !== undefined;
  const status = statuses.length
    ? statuses.reduce((a, b) => rank[b] > rank[a] ? b : a, 'mapped')
    : (terminal && terminal.present ? 'mapped' : 'unmapped');
  if (!hasInput || (!steps.length && !terminal) || alerts.length) reviewRequired = true;
  const base = {
    schema: 'epcis/identifier-retirement-chain/1.0',
    steps,
    terminal,
    status,
    reviewRequired,
    ...(alerts.length ? { alerts } : {}),
    caveat: RETIREMENT_CAVEAT,
  };
  if (envelopeWanted(options)) {
    const sourceInput = Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'documents'));
    return {
      schema: 'epcis/identifier-retirement-chain/2.0-source-advisory',
      source: { count: Object.keys(sourceInput).length, input: structuredClone(sourceInput),
        documents: Array.isArray(options.documents || input.documents) ? (options.documents || input.documents).length : 0 },
      advisory: { kind: 'candidate-proposal', steps: base.steps, terminal: base.terminal,
        status: base.status, reviewRequired: base.reviewRequired, ...(alerts.length ? { alerts } : {}), caveat: base.caveat },
      summary: { steps: steps.length, status, reviewRequired, digest: digestOf(base) },
    };
  }
  return base;
}

// ---------------------------------------------------------------------------
// sensorTraceAnomaly
// ---------------------------------------------------------------------------

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function euclidean(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; sum += d * d; }
  return Math.sqrt(sum);
}

function dtw(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(Infinity));
  dp[0][0] = 0;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = Math.abs(a[i - 1] - b[j - 1]);
      dp[i][j] = cost + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[n][m];
}

// One name for every spelling of a term: the short name in the standard, and for
// a term of the sender, written with a prefix or in full, the first spelling.
// terms has the full address of each and the name that is shown for it.
function oneName(group, value, ext, terms) {
  const full = expand(String(value), ext), hit = lookup(full);
  if (hit?.entry.group === group) return hit.entry.term;
  // Another run may use the same prefix for another address.
  if (!terms.has(full)) terms.set(full, [...terms.values()].includes(value) ? full : String(value));
  return terms.get(full);
}

// What a sensor says about itself: an alarm, an error, or a term of its own.
// booleanValue false says that there was none. How to write it: CBV 2.0
// section 7.7, for example a report of the type Temperature without a value.
const REPORTED = {
  ALARM_CONDITION: ['SENSOR_REPORTED_ALARM', 'the sensor itself reported an alarm condition'],
  ERROR_CONDITION: ['SENSOR_REPORTED_ERROR', 'the sensor itself reported an error condition; a value marked this way is not used'],
};
const OTHER_REPORTED = ['SENSOR_REPORTED_OTHER', 'the sensor reported a condition under a term of its own; nobody here knows whether it is an alarm'];
const reportedBy = (report, name) => (report.exception === undefined || report.booleanValue === false ? null : name('SensorAlertType', report.exception));

// Why a report with a number is in no series.
const WITHHELD = {
  SENSOR_AGGREGATE_NOT_POINT: 'a mean, a minimum, a maximum or a percentile is about a span of time and has no place in a series. State limits to have them compared',
  SENSOR_POINT_TIME_UNRESOLVED: 'a value with a span of time and no time of its own has no place in a series. State limits to have it compared',
  SENSOR_SOURCE_UNKNOWN: 'reports that name no device may come from several, so they are not put into one series. Nobody looked for changes or pauses in them. State limits to have each one compared',
};

// Whether a value in this unit can be of this measurement. The table of the
// standard rules some out: a percentage is no temperature.
const unitFits = (type, uom) => !uom || !Object.hasOwn(MEASUREMENTS, type) || MEASUREMENTS[type].codes.includes(uom) ||
  !Object.values(MEASUREMENTS).some(m => m.codes.includes(uom));

const seriesName = key => [key.type, key.component, key.uom ?? 'no unit'].filter(Boolean).join(' ');

// The options that single out one of several measurements, as few as possible.
// A series without a component or a unit cannot be named by that option.
function optionsThatChoose(all, kindOf) {
  const keys = [...new Map(all.map(key => [seriesName(key), key])).values()];
  const fields = { measurement: 'type', component: 'component', uom: 'uom' }, kinds = new Set(keys.map(kindOf));
  let best = [], most = -1;
  for (const set of ['measurement', 'component', 'uom', 'measurement component', 'measurement uom', 'component uom', 'measurement component uom'].map(x => x.split(' '))) {
    const same = (a, b) => set.every(option => a[fields[option]] === null || a[fields[option]] === b[fields[option]]);
    const chosen = [...kinds].filter(kind => keys.some(a => kindOf(a) === kind && keys.every(b => !same(a, b) || kindOf(b) === kind))).length;
    if (chosen > most) [best, most] = [set, chosen];
  }
  return best.map(option => '--' + option).join(' and ');
}

// Intervals of consecutive readings beyond a stated limit. No statistics: the
// first sample counts like any other, and so do the extremes of a summary.
function limitAnomalies(key, readings, { min, max }) {
  const found = [];
  for (const [direction, beyond, value, limit] of [
    ['up', r => max !== undefined && r.high > max, r => r.high, max],
    ['down', r => min !== undefined && r.low < min, r => r.low, min],
  ]) {
    let open = null;
    for (const r of readings) {
      if (!beyond(r)) { open = null; continue; }
      if (!open) {
        open = { key, interval: { start: r.start, end: r.end }, score: null, kthDistance: null, nearestEventIDs: [],
          direction, reason: 'LIMIT_EXCEEDED', limit, extreme: value(r), readings: 0, evidenceEventIDs: [] };
        found.push(open);
      }
      open.interval.end = r.end;
      open.readings++;
      open.extreme = direction === 'up' ? Math.max(open.extreme, value(r)) : Math.min(open.extreme, value(r));
      if (!open.evidenceEventIDs.includes(r.eventID)) open.evidenceEventIDs.push(r.eventID);
    }
  }
  for (const a of found) a.evidenceEventIDs.sort();
  return found;
}

// The longest time between two readings that were compared, whoever took them.
// A summary covers its whole span.
function longestPause(readings) {
  let last = null, longest = null;
  for (const r of [...readings].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0)) {
    if (last && r.t > last.until && (!longest || r.t - last.until > longest.length)) longest = { start: last.end, end: r.start, length: r.t - last.until };
    if (!last || r.until > last.until) last = r;
  }
  return longest && { start: longest.start, end: longest.end, minutes: round6(Number(longest.length) / 6e7) };
}

// Samples that were recorded after a later one had already been recorded. Only
// recordTime tells the order of arrival; the order inside a file does not.
function lateArrivals(points) {
  if (!points.every(p => p.recordTime)) return null;
  const late = new Set();
  let newest = null;
  for (const p of points.map(p => ({ p, at: instant(p.recordTime, 'recordTime') }))
    .sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.p.t < b.p.t ? -1 : a.p.t > b.p.t ? 1 : 0)
    .map(x => x.p)) {
    if (newest !== null && p.t < newest) late.add(p);
    else newest = p.t;
  }
  return late;
}

const NOT_A_NUMBER = 'reports without a numeric value or mean are not part of any series';
const NUMBERS = ['value', 'meanValue', 'minValue', 'maxValue', 'percValue'];
// With a substance the truth value says whether it is there at all.
const isPresence = report => 'booleanValue' in report && (report.chemicalSubstance ?? report.microorganism) !== undefined;
const isQuantity = (report, type) => !isPresence(report) && report.exception === undefined && lookup(type)?.entry.group === 'MeasurementType';

const OBJECTIVE_PRESETS = Object.freeze({
  alert: Object.freeze({
    lossFocus: 'earliest_alarm_detection',
    recommendedMethod: 'focus-online',
    thresholds: Object.freeze({ knn: 2.2, 'focus-online': 8.5, 'pdrs-linear': 3.0 }),
  }),
  segment: Object.freeze({
    lossFocus: 'interval_boundary_localization',
    recommendedMethod: 'pdrs-linear',
    thresholds: Object.freeze({ knn: 2.5, 'focus-online': 10, 'pdrs-linear': 3.5 }),
  }),
  score: Object.freeze({
    lossFocus: 'continuous_severity_ranking',
    recommendedMethod: 'knn',
    thresholds: Object.freeze({ knn: 2.0, 'focus-online': 8.0, 'pdrs-linear': 2.8 }),
  }),
});

function sensorTraceAnomaly(documents, options = {}) {
  const method = options.method === undefined ? 'knn' : options.method;
  check(['knn', 'focus-online', 'pdrs-linear'].includes(method), 'method',
    'expected knn, focus-online or pdrs-linear', 'InvalidInput');
  const objective = options.objective;
  check(objective === undefined || Object.hasOwn(OBJECTIVE_PRESETS, objective), 'objective',
    'expected alert, segment or score', 'InvalidInput');
  const evidenceAttribution = options.evidenceAttribution === true || options.knownAnomalies !== undefined;
  const knownAnomalies = options.knownAnomalies;
  if (knownAnomalies !== undefined) {
    check(Array.isArray(knownAnomalies) && knownAnomalies.length <= 256, 'knownAnomalies',
      'expected an array of at most 256 known anomaly entries', 'InvalidInput');
  }
  const intervalWeighted = options.intervalWeighted === true;
  const periodicDefrost = options.periodicDefrost === true;
  const crossSensorDrift = options.crossSensorDrift === true;
  const mkt = options.mkt === true;
  const eaKj = options.eaKj === undefined ? undefined : Number(options.eaKj);
  const mktMax = options.mktMax === undefined ? undefined : Number(options.mktMax);
  const maxExcursionMinutes = options.maxExcursionMinutes === undefined ? undefined : Number(options.maxExcursionMinutes);
  const deviceSwitchAudit = options.deviceSwitchAudit === true;
  const dqGate = options.dqGate === true;
  const defrostFap = options.defrostFap === undefined ? 0.01 : Number(options.defrostFap);
  const driftThreshold = options.driftThreshold === undefined ? undefined : Number(options.driftThreshold);
  const windowSize = options.windowSize === undefined ? 4 : Number(options.windowSize);
  const step = options.step === undefined ? 1 : Number(options.step);
  const k = options.k === undefined ? 2 : Number(options.k);
  const excludeOverlappingNeighbors = options.excludeOverlappingNeighbors === true;
  const distanceName = options.distance || 'euclidean';
  const normalize = options.normalize || 'zscore';
  const threshold = options.threshold === undefined
    ? (objective !== undefined ? OBJECTIVE_PRESETS[objective].thresholds[method]
      : (method === 'focus-online' ? FOCUS_THRESHOLD : method === 'pdrs-linear' ? 3.5 : 2.5))
    : Number(options.threshold);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const warmup = options.warmup === undefined ? 6 : Number(options.warmup);
  const minShift = options.minShift === undefined ? 1.5 : Number(options.minShift);
  const scaleFloor = options.scaleFloor === undefined ? 0.25 : Number(options.scaleFloor);
  const classify = options.classify === true;
  const scoreAxes = options.scoreAxes === true;
  const contentKeyOrder = options.contentKeyOrder === true;
  const scoreBands = options.scoreBands;
  check(Number.isSafeInteger(windowSize) && windowSize >= 2, 'windowSize', 'expected an integer >= 2', 'InvalidInput');
  check(Number.isSafeInteger(step) && step >= 1, 'step', 'expected an integer >= 1', 'InvalidInput');
  check(Number.isSafeInteger(k) && k >= 1, 'k', 'expected an integer >= 1', 'InvalidInput');
  check(['euclidean', 'dtw'].includes(distanceName), 'distance', 'expected euclidean or dtw', 'InvalidInput');
  check(['zscore', 'none'].includes(normalize), 'normalize', 'expected zscore or none', 'InvalidInput');
  if (options.defrostFap !== undefined) {
    check(periodicDefrost, 'defrostFap', 'defrostFap requires periodicDefrost', 'InvalidInput');
  }
  check(Number.isFinite(defrostFap) && defrostFap > 0 && defrostFap < 1,
    'defrostFap', 'expected a number in (0, 1)', 'InvalidInput');
  if (options.driftThreshold !== undefined) {
    check(crossSensorDrift || deviceSwitchAudit, 'driftThreshold', 'driftThreshold requires crossSensorDrift or deviceSwitchAudit', 'InvalidInput');
  }
  check(driftThreshold === undefined || (Number.isFinite(driftThreshold) && driftThreshold > 0),
    'driftThreshold', 'expected a positive number', 'InvalidInput');
  if (options.eaKj !== undefined || options.mktMax !== undefined || options.maxExcursionMinutes !== undefined) {
    check(mkt, 'mkt', 'eaKj, mktMax and maxExcursionMinutes require mkt: true', 'InvalidInput');
  }
  check(eaKj === undefined || (Number.isFinite(eaKj) && eaKj > 0 && eaKj <= 500),
    'eaKj', 'expected activation energy in (0, 500] kJ/mol', 'InvalidInput');
  check(mktMax === undefined || Number.isFinite(mktMax), 'mktMax', 'expected a finite number', 'InvalidInput');
  check(maxExcursionMinutes === undefined || (Number.isFinite(maxExcursionMinutes) && maxExcursionMinutes >= 0),
    'maxExcursionMinutes', 'expected a non-negative number of minutes', 'InvalidInput');
  if (method === 'focus-online') {
    check(!scoreAxes, 'scoreAxes', 'scoreAxes is only supported with method knn', 'InvalidInput');
    check(Number.isSafeInteger(warmup) && warmup >= 3, 'warmup', 'expected an integer >= 3', 'InvalidInput');
    check(Number.isFinite(minShift) && minShift >= 0, 'minShift', 'expected a non-negative number', 'InvalidInput');
    check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');
  } else if (method === 'pdrs-linear') {
    check(!scoreAxes, 'scoreAxes', 'scoreAxes is only supported with method knn', 'InvalidInput');
    check(options.warmup === undefined && options.minShift === undefined,
      'method', 'warmup and minShift require method focus-online', 'InvalidInput');
    const unused = ['windowSize', 'step', 'k', 'distance', 'normalize', 'excludeOverlappingNeighbors', 'scoreBands', 'calibration'].find(x => options[x] !== undefined);
    check(!unused, unused, 'only method knn uses this', 'InvalidInput');
    check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');
  } else {
    check(options.warmup === undefined && options.minShift === undefined && options.scaleFloor === undefined,
      'method', 'warmup, minShift and scaleFloor require method focus-online', 'InvalidInput');
  }
  if (scoreAxes && scoreBands !== undefined) {
    check(scoreBands !== null && typeof scoreBands === 'object' && !Array.isArray(scoreBands) &&
      Number.isFinite(scoreBands.high) && Number.isFinite(scoreBands.medium) &&
      scoreBands.high >= scoreBands.medium, 'scoreBands', 'expected { high, medium } with high >= medium', 'InvalidInput');
  }
  const minPoints = options.minPoints === undefined
    ? (method === 'pdrs-linear' ? 6 : windowSize + k)
    : Number(options.minPoints);
  if (method === 'knn') {
    check(Number.isSafeInteger(minPoints) && minPoints >= windowSize + k, 'minPoints',
      'expected minPoints >= windowSize + k', 'InvalidInput');
  } else if (method === 'pdrs-linear') {
    check(Number.isSafeInteger(minPoints) && minPoints >= 4, 'minPoints',
      'expected minPoints >= 4 for pdrs-linear', 'InvalidInput');
  }
  check(Number.isFinite(threshold) && threshold > 0, 'threshold', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');

  const { target, baselineFrom } = options;
  const limits = options.limits && (options.limits.min !== undefined || options.limits.max !== undefined) ? options.limits : null;
  if (limits) {
    for (const side of ['min', 'max']) check(limits[side] === undefined || Number.isFinite(limits[side]), side, 'expected a number', 'InvalidInput');
    check(limits.min === undefined || limits.max === undefined || limits.min <= limits.max, 'min', 'the lower limit is above the upper limit', 'InvalidInput');
  }
  if (maxExcursionMinutes !== undefined) {
    check(limits !== null, 'maxExcursionMinutes', 'maxExcursionMinutes requires --min or --max limits', 'InvalidInput');
  }
  if (target !== undefined || baselineFrom !== undefined) {
    check(method === 'focus-online', 'method', 'target and baselineFrom require method focus-online', 'InvalidInput');
    check(target === undefined || baselineFrom === undefined, 'target', 'give target or baselineFrom, not both', 'InvalidInput');
    check(target === undefined || Number.isFinite(target), 'target', 'expected a number', 'InvalidInput');
  }
  check((options.measurement === undefined && options.uom === undefined && options.component === undefined) || limits || target !== undefined || mktMax !== undefined,
    'measurement', 'measurement, component and uom say what limits or a target apply to; give one of those too', 'InvalidInput');

  const h = loadHistory(documents, options);
  const terms = options.terms || new Map(), name = (group, value) => oneName(group, value, h.context?.[1], terms);
  const measurement = options.measurement === undefined ? undefined : name('MeasurementType', options.measurement);
  const component = options.component === undefined ? undefined : name('Comp', options.component);
  const measured = key => (measurement === undefined || key.type === measurement) && (component === undefined || key.component === component);
  const applies = key => measured(key) && (options.uom === undefined || key.uom === options.uom);

  const window = normalizeWindow(options.window || options.eventWindow);
  const scope = options.root ? rootScope(h, options.root) : null;
  const chosen = ev => inWindow(ev, window) && (!scope || scope.covers(ev));
  const events = (options.events || h.effective).filter(chosen);
  const alerts = [], notices = [];
  // One entry per reason, with a count and at most five different examples.
  const tell = (list, reason, detail, example, count = 1) => {
    let entry = list.find(x => x.reason === reason);
    if (!entry) list.push(entry = { reason, count: 0, detail, examples: [] });
    entry.count += count;
    if (example === undefined || entry.examples.length >= 5) return;
    const text = JSON.stringify(example);
    if (!entry.examples.some(x => JSON.stringify(x) === text)) entry.examples.push(example);
  };
  const limitReadings = new Map(); // JSON of the series key -> { key, list }
  const numeric = new Map(); // JSON of the series key -> { key, oddType, oddComponent }, for all that limits or a target could be meant for
  const leftOut = []; // reports that no limit was compared with
  const withheld = []; // reports with numbers that have no place in a series: { checked, example, row }
  let numericReports = 0;
  const reported = []; // reports that keep the verdict from "within": the sensor says something about itself, or their replacement is missing
  const sides = ['min', 'max'].filter(side => limits?.[side] !== undefined);
  const eventKeyById = new Map();
  if (contentKeyOrder) {
    for (const ev of h.effective || []) eventKeyById.set(ev.eventID, contentKey(ev));
    for (const ev of events) if (!eventKeyById.has(ev.eventID)) eventKeyById.set(ev.eventID, contentKey(ev));
  }

  const rawGroups = new Map(); // base key -> { type, component, deviceID, reports: [] }
  // A device written in two ways is one device. The first spelling is shown.
  const devices = new Map();
  const device = id => { const key = id && keyOf(id); if (key && !devices.has(key)) devices.set(key, id); return key ? devices.get(key) : null; };
  const kind = report => ({ type: name('MeasurementType', report.type), component: report.component !== undefined ? name('Comp', report.component) : null });
  // A name that is neither in the standard nor declared may be a misspelt one, so
  // its report may be what the limits or the target are about. The reader looked at each document
  // with its own prefixes; a copy of a history no longer has all of its findings.
  const unknown = new Set(), place = (ei, ri, field) => `sensorElementList[${ei}].sensorReport[${ri}].${field}`;
  const referred = limits || target !== undefined;
  if (referred) passOn(h, id => id, { UNKNOWN_SENSOR_TERM: (id, where) => { unknown.add(id + ' ' + where?.replace(/^.*?(?=sensorElementList\[)/, '')); } });
  const odd = (ev, report, ei, ri) => {
    const strange = (group, field) => {
      // A truth value about a substance is no measured value, but a number beside it is.
      if (!referred || report[field] === undefined || (isPresence(report) && !NUMBERS.some(k => k in report))) return false;
      const full = expand(String(report[field]), h.context?.[1]);
      return lookup(full)?.entry.group !== group && (atGS1(full) ||
        unknown.has(ev.eventID + ' ' + place(ei, ri, field)) || !!readTerm(group, report[field], h.context?.[1]).error);
    };
    return { oddType: strange('MeasurementType', 'type'), oddComponent: strange('Comp', 'component') };
  };
  // A declaration takes readings away, and the replacement that it names may not be here.
  for (const ev of (h.raw || []).filter(ev => ev.errorDeclaration && ev.sensorElementList?.length && chosen(ev))) {
    tell(notices, 'READINGS_WITHDRAWN', 'an error declaration withdrew these events; their readings are not used', { eventID: ev.eventID });
    const missing = (ev.errorDeclaration.correctiveEventIDs || []).filter(x => h.unresolved.includes(x));
    if (!missing.length) continue;
    tell(alerts, 'UNRESOLVED_CORRECTIONS', 'withdrawn readings have a replacement that is not in the documents; what it says is not known', { eventID: ev.eventID, correctiveEventIDs: missing });
    ev.sensorElementList.forEach((x, ei) => x.sensorReport.forEach((report, ri) => reported.push({ ...kind(report), uom: report.uom, hasNumber: true, ...odd(ev, report, ei, ri) })));
  }
  // A cold store that reports its own temperature names no goods. Whether these were there, the answer cannot know.
  for (const ev of scope && !options.events ? h.effective : []) {
    if (ev.sensorElementList?.length && inWindow(ev, window) && !scope.covers(ev) && !eventIdentifiers(ev).length) {
      tell(notices, 'READINGS_OF_A_PLACE', 'readings of a place that name no goods are not part of an answer about one root', { eventID: ev.eventID, place: (ev.readPoint || ev.bizLocation)?.id });
    }
  }
  // The window goes by the time of the event. A logger that hands over its readings on arrival took them earlier.
  for (const ev of options.events || h.effective) {
    if (inWindow(ev, window) || (scope && !scope.covers(ev))) continue;
    for (const [ei, { sensorMetadata: meta = {}, sensorReport }] of (ev.sensorElementList || []).entries()) for (const [ri, report] of sensorReport.entries()) {
      const point = report.time || meta.time, own = { ...kind(report), uom: report.uom, ...odd(ev, report, ei, ri) }, example = { eventID: ev.eventID, type: own.type };
      const [from, to] = [point || meta.startTime || ev.eventTime, point || meta.endTime || ev.eventTime].map(x => instant(x, 'sensor time')).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      if ((window.lt !== null && from >= window.lt) || (window.ge !== null && (to < window.ge || (to === window.ge && from < to)))) continue;
      const hasNumber = NUMBERS.some(k => k in report);
      if (!hasNumber && !reportedBy(report, name) && !isQuantity(report, own.type) && !(own.oddType && report.exception === undefined)) continue;
      if (!limits) tell(notices, 'READINGS_OUTSIDE_WINDOW', 'readings taken in the time window are not used, because their event is outside it', example);
      else leftOut.push({ ...own, hasNumber, example, open: options.uom === undefined || !hasNumber || report.uom === options.uom, why: 'taken in the time window, but its event is outside' });
    }
  }
  for (const ev of events) {
    for (let ei = 0; ei < (ev.sensorElementList || []).length; ei++) {
      const element = ev.sensorElementList[ei];
      const meta = element.sensorMetadata || {};
      const reports = (element.sensorReport || []).map((report, ri) => {
        const key = { ...kind(report), uom: report.uom ?? null, deviceID: device(report.deviceID || meta.deviceID) };
        const exception = reportedBy(report, name), time = report.time || meta.time;
        // A value that the sensor itself calls an error is no reading.
        return { report, ri, key, strange: odd(ev, report, ei, ri), id: JSON.stringify(key), exception, used: exception === 'ERROR_CONDITION' ? {} : report,
          about: JSON.stringify([key, time ? String(instant(time, 'sensor time')) : null, report.chemicalSubstance, report.microorganism]) };
      });
      // A summary may state its minimum in one report and its maximum in the
      // next, about the same moment and the same substance.
      const extremes = new Set(reports.flatMap(({ about, used }) => sides.filter(side => used[side + 'Value'] !== undefined).map(side => side + about)));
      for (const { report, ri, key, strange, id, exception, used, about } of reports) {
        const { type, component, uom, deviceID } = key, example = { eventID: ev.eventID, type };
        // A percentile or a mean beyond a limit means that readings were beyond it.
        const numbers = NUMBERS.map(k => used[k]).filter(Number.isFinite);
        if (numbers.length && (limits || (used.value ?? used.meanValue) !== undefined)) {
          const { oddType, oddComponent } = numeric.get(id) || strange;
          numeric.set(id, { key, oddType: oddType && strange.oddType, oddComponent: oddComponent && strange.oddComponent });
        }
        const low = Math.min(...numbers), high = Math.max(...numbers), outside = low < limits?.min || high > limits?.max;
        // A minimum alone says nothing about an upper limit, unless it is above it.
        const extreme = side => used.value !== undefined || extremes.has(side + about);
        const missing = sides.find(side => !extreme(side) && used.meanValue === undefined && used.percValue === undefined);
        const checked = limits && applies(key) && numbers.length > 0 && (outside || !missing);
        if (checked) {
          const point = report.time || meta.time;
          if (!limitReadings.has(id)) limitReadings.set(id, { key, list: [] });
          const start = point || meta.startTime || ev.eventTime, end = point || meta.endTime || ev.eventTime;
          limitReadings.get(id).list.push({ start, end, t: instant(start, 'sensor time'), until: instant(end, 'sensor time'), low, high, eventID: ev.eventID });
          if (!outside && !sides.every(extreme)) tell(notices, 'EXTREMES_NOT_STATED',
            'summaries without the minimum or maximum that a limit is about: what they state is inside, single readings may not have been', example);
        }
        if (exception) {
          reported.push({ type, component, uom, hasNumber: numbers.length > 0, ...strange });
          tell(alerts, ...REPORTED[exception] || OTHER_REPORTED, REPORTED[exception] ? example : { ...example, exception });
        }
        if (numbers.length && report.exception === undefined && (['stringValue', 'hexBinaryValue', 'uriValue'].some(k => k in report) || ('booleanValue' in report && !isPresence(report)))) {
          tell(notices, 'VALUE_NOT_READ', 'these reports state a number and beside it a text, a truth value, bytes or an address; only the number was used', example);
        }
        const marked = used !== report && NUMBERS.some(k => k in report);
        // "No alarm" and "no error" are complete reports, there is nothing to compare.
        const nothing = !numbers.length && report.exception !== undefined && !exception;
        if (nothing || (!limits && !numbers.length && !marked)) tell(notices, 'NOT_A_NUMBER', NOT_A_NUMBER, example);
        else if (limits && !checked) {
          leftOut.push({ type, component, uom, hasNumber: numbers.length > 0, ...strange, example, open: !marked && !numbers.length && isQuantity(report, type), why: marked ? 'marked as an error by the sensor' : !numbers.length ? 'no number'
            : applies(key) ? 'without a ' + missing + 'imum' : uom ? 'in the unit ' + uom : 'without a unit' });
        }
        if (!numbers.length) continue;
        numericReports++;
        // Reports that name no device may come from several, and what is said
        // about a span of time is not a sample.
        const reasons = [];
        if (!deviceID) reasons.push('SENSOR_SOURCE_UNKNOWN');
        if (used.value === undefined) reasons.push('SENSOR_AGGREGATE_NOT_POINT');
        else if (!report.time && !meta.time && (meta.startTime || meta.endTime)) reasons.push('SENSOR_POINT_TIME_UNRESOLVED');
        if (reasons.length) {
          withheld.push({ checked, example, row: { eventID: ev.eventID, sensorElementIndex: ei, sensorReportIndex: ri, type, component, uom, deviceID,
            readPoint: ev.readPoint?.id ?? null, bizLocation: ev.bizLocation?.id ?? null, reasons } });
          continue;
        }
        const timeRaw = report.time || meta.time || ev.eventTime;
        const baseKey = [type, component ?? '', deviceID ?? ''].join('\u0000');
        if (!rawGroups.has(baseKey)) rawGroups.set(baseKey, { type, component, deviceID, reports: [] });
        rawGroups.get(baseKey).reports.push({
          tRaw: timeRaw, t: instant(timeRaw, 'sensor time'), value: used.value, uom,
          eventID: ev.eventID, recordTime: ev.recordTime, sensorElementIndex: ei, sensorReportIndex: ri,
        });
      }
    }
  }

  const anomalies = [];
  const knnSpans = new Map();
  const axesData = [];
  const unitGapKeys = new Set();
  for (const [baseKey, group] of rawGroups) {
    const uoms = [...new Set(group.reports.map(r => r.uom ?? ''))].sort();
    if (uoms.length > 1) {
      unitGapKeys.add(baseKey);
      const ts = group.reports.map(r => r.t).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
      const sortedReports = [...group.reports].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : 0);
      anomalies.push({
        key: { type: group.type, component: group.component, uom: uoms.map(u => u || null), deviceID: group.deviceID },
        interval: { start: sortedReports[0].tRaw, end: sortedReports[sortedReports.length - 1].tRaw },
        score: null, kthDistance: null, nearestEventIDs: [],
        reason: 'UNIT_GAP',
        evidenceEventIDs: [...new Set(sortedReports.map(r => r.eventID))].sort(),
        ...(classify ? { class: 'data_gap' } : {}),
      });
    }
  }

  const seriesMap = new Map();
  for (const [baseKey, group] of rawGroups) {
    const byUom = new Map();
    for (const r of group.reports) {
      const ukey = baseKey + '\u0000' + (r.uom ?? '');
      if (!byUom.has(ukey)) byUom.set(ukey, { type: group.type, component: group.component,
        deviceID: group.deviceID, uom: r.uom, points: [], baseKey });
      byUom.get(ukey).points.push(r);
    }
    for (const [ukey, series] of byUom) seriesMap.set(ukey, series);
  }

  // A limit or a target is one number in one unit. Applying it to humidity as
  // well as temperature, or to Celsius and Fahrenheit alike, would be a guess.
  // Limits hold for every component of a vector, a target is one level of one.
  let stated = measurement, appliedTo = [];
  // A report without a number often has neither unit nor component, so it
  // belongs to a measurement by its type.
  const partOf = x => component === undefined || x.component === component || (x.component === null && !x.hasNumber);
  const misspelt = x => (x.oddType ? unitFits(stated, x.uom) && (partOf(x) || x.oddComponent) : x.oddComponent && x.type === stated && !partOf(x));
  if (limits || target !== undefined) {
    const keys = [...numeric.values()].map(x => x.key), meant = keys.filter(applies);
    const kindOf = key => seriesName(target === undefined ? { ...key, component: null } : key);
    const kinds = [...new Set(meant.map(kindOf))].sort();
    if (kinds.length > 1) check(false, 'measurement', 'the documents hold ' + kinds.join(', ') +
      '; say which one the limits or the target are for with ' + optionsThatChoose(meant, kindOf), 'InvalidInput');
    if (!kinds.length) tell(alerts, 'REFERENCE_NOT_APPLIED', 'no reading matches the measurement, component and unit of the limits or the target');
    else stated = meant[0].type;
    appliedTo = [...new Set(meant.map(seriesName))].sort();
    for (const bare of new Set(meant.filter(k => k.uom === null).map(seriesName))) {
      tell(notices, 'UNIT_NOT_STATED', 'the readings name no unit, so the limits or the target were compared with the bare numbers', bare);
    }
    // 2 to 8 are the limits of a refrigerator in Celsius, and all of it is frozen in Fahrenheit.
    // Only temperatures have these units, also under a type of the sender.
    const temperature = ({ type, uom }) => type === 'Temperature' || (!Object.hasOwn(MEASUREMENTS, type) && MEASUREMENTS.Temperature.codes.includes(uom));
    const compared = limits ? [...limitReadings.values()].map(({ key, list }) => ({ key, count: list.length }))
      : [...seriesMap.values()].filter(applies).map(key => ({ key, count: key.points.length }));
    const other = options.uom !== undefined ? [] : compared.filter(({ key }) => key.uom !== null && key.uom !== 'CEL' && temperature(key));
    if (other.length) {
      tell(alerts, 'LIMIT_UNIT_NOT_STATED', 'the limits or the target were compared as numbers with temperatures in ' + other[0].key.uom + ', the unit of the record, and not in degrees Celsius (CEL). ' +
        'Say with --uom which unit they are in. Readings in another unit are not converted', seriesName(other[0].key), other.reduce((sum, x) => sum + x.count, 0));
    }
    // The unit alone may single out the temperature. Then the humidity is another measurement, not one in the wrong unit.
    const same = k => measured(k) && (stated === undefined || k.type === stated);
    for (const other of new Set(keys.filter(k => same(k) && !applies(k)).map(seriesName))) {
      tell(alerts, 'REFERENCE_NOT_APPLIED', 'readings in another unit were not compared with the limits or the target', other);
    }
    const others = maybe => new Set([...numeric.values()].filter(x => !same(x.key) && !!misspelt({ ...x, ...x.key, hasNumber: true }) === maybe).map(x => seriesName(x.key)));
    for (const other of others(false)) tell(notices, 'OTHER_MEASUREMENT', 'the limits or the target are not for these measurements', other);
    // Limits count these reports one by one, see NOT_COMPARED.
    for (const other of limits ? [] : others(true)) {
      tell(alerts, 'REFERENCE_NOT_APPLIED', 'readings under a type or component that may be a misspelt one were not compared with the target', other);
    }
  }
  // Who states limits for one measurement does not ask about the samples of another.
  const notAsked = type => limits && stated !== undefined && type !== stated;
  const asks = x => !x.checked && measured(x.row) && !notAsked(x.row.type);
  for (const x of withheld) for (const reason of x.row.reasons) tell(asks(x) ? alerts : notices, reason, WITHHELD[reason], x.example);
  let notCompared = 0;
  for (const x of leftOut) {
    // All measurements of the standard are quantities. One without a number, or
    // one that the window left out, may be what the limits are about, as long as
    // nobody named the measurement.
    const named = (stated === undefined || x.type === stated || (measurement === undefined && x.open)) && partOf(x);
    if (named || misspelt(x)) {
      notCompared++;
      tell(alerts, 'NOT_COMPARED', 'reports that the limits could not be compared with; the verdict does not cover them. ' +
        'If they are about another measurement, name the one that the limits are for', { ...x.example,
        why: named ? x.why : 'the ' + (x.oddType ? 'type' : 'component') + ' is not in the standard, and nothing shows that it is a term of the sender, so it may be a misspelt one' });
    } else if (x.why === 'no number') tell(notices, 'NOT_A_NUMBER', NOT_A_NUMBER, x.example);
  }
  let limitCheck = null;
  if (limits) {
    let readings = 0;
    for (const [, { key, list }] of [...limitReadings].sort((a, b) => compareText(a[0], b[0]))) {
      list.sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 : compareText(a.eventID, b.eventID));
      readings += list.length;
      for (const a of limitAnomalies(key, list, limits)) anomalies.push({ ...a, ...(classify ? { class: 'deviation' } : {}) });
    }
    const beyond = anomalies.filter(a => a.reason === 'LIMIT_EXCEEDED');
    // Without a stated measurement nobody can tell that an alarm is about another one.
    const doubt = notCompared > 0 || reported.some(x => ((measurement === undefined || x.type === measurement) && partOf(x)) || misspelt(x));
    limitCheck = { min: limits.min ?? null, max: limits.max ?? null, appliedTo, readings, notCompared, intervals: beyond.length,
      longestPause: longestPause([...limitReadings.values()].flatMap(x => x.list)),
      verdict: !readings ? 'not-checked' : beyond.length ? 'exceeded' : doubt ? 'incomplete' : 'within' };
  }

  // Readings of a known good run, pooled over devices of the same measurement.
  const references = new Map();
  const kindOf = key => JSON.stringify([key.type, key.component, key.uom]);
  if (baselineFrom !== undefined) {
    const run = sensorTraceAnomaly(baselineFrom, { terms });
    for (const s of run.series) {
      const kind = kindOf(s.key);
      references.set(kind, [...(references.get(kind) || []), ...s.points.map(p => p.value)]);
    }
    for (const { reason, count, examples } of run.alerts.filter(x => x.reason.startsWith('SENSOR_REPORTED_'))) {
      tell(alerts, 'REFERENCE_SENSOR_ALARM', 'in the reference documents the sensor itself reported an alarm or an error; make sure that this run was good',
        { reported: reason, eventIDs: examples.map(x => x.eventID) }, count);
    }
  }

  const seriesOut = [];
  let lateChanged = false, pauseMayPass = false;
  const orderedSeriesForCross = [], corrected = new Map(); // key of a series that a cycle was taken out of -> its samples as recorded
  const distance = distanceName === 'dtw' ? dtw : euclidean;
  // Keep the stride aligned to the original series, even when a gap falls
  // between two stride positions. Normalize and compare inside a segment.
  const countWindows = (length, offset) => Math.max(0, 1 + Math.floor((length - windowSize - offset) / step));
  function scoreSegment(points, key, offset, data) {
    const windowCount = countWindows(points.length, offset);
    data.windows = windowCount;
    if (points.length < minPoints || windowCount < k + 1) return;
    const values = points.map(p => p.value);
    let norm = values;
    if (normalize === 'zscore') {
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
      const sd = Math.sqrt(variance);
      norm = sd > 0 ? values.map(v => (v - mean) / sd) : values.map(() => 0);
    }
    const windows = [];
    for (let start = offset; start + windowSize <= points.length; start += step) {
      windows.push({ start, end: start + windowSize - 1,
        vector: norm.slice(start, start + windowSize),
        eventIDs: [...new Set(points.slice(start, start + windowSize).map(p => p.eventID))].sort(),
        t0: points[start].tRaw, t1: points[start + windowSize - 1].tRaw });
    }
    const scoredWindows = [];
    for (let i = 0; i < windows.length; i++) {
      // Only the nearest are kept: sorting all of them takes minutes for 16,000 readings.
      const near = [];
      for (let j = 0; j < windows.length; j++) {
        if (i === j) continue;
        if (excludeOverlappingNeighbors &&
            windows[i].start <= windows[j].end && windows[j].start <= windows[i].end) continue;
        const d = distance(windows[i].vector, windows[j].vector);
        if (near.length === k && !(d < near[k - 1].d)) continue;
        let place = near.length;
        while (place && d < near[place - 1].d) place--;
        near.splice(place, 0, { d, j });
        if (near.length > k) near.pop();
      }
      if (near.length < k) continue;
      scoredWindows.push({ i, kth: near[k - 1].d, neighbors: near.map(x => x.j) });
    }
    const med = median(scoredWindows.map(item => item.kth));
    data.windowInfo = scoredWindows.map(({ i, kth }) => ({
      i, start: windows[i].start, kth, score: med > 0 ? kth / med : kth,
    }));
    const flagged = [];
    for (const { i, kth, neighbors } of scoredWindows) {
      const score = med !== null && med > 0 ? kth / med : kth;
      const isAnomaly = med !== null && med > 0 ? score >= threshold : kth > 1e-9;
      if (!isAnomaly) continue;
      flagged.push({
        i, score: round6(score), kthDistance: round6(kth),
        nearestEventIDs: [...new Set(neighbors.flatMap(j => windows[j].eventIDs))].sort(),
        evidenceEventIDs: windows[i].eventIDs,
        startT: windows[i].t0, endT: windows[i].t1,
        startIdx: windows[i].start, endIdx: windows[i].end,
      });
    }
    // Merge overlapping or adjacent flagged windows into intervals.
    const merged = [];
    for (const item of flagged) {
      const last = merged[merged.length - 1];
      if (last && item.startIdx <= last.endIdx + 1) {
        last.endIdx = Math.max(last.endIdx, item.endIdx);
        last.endT = item.endT;
        last.score = Math.max(last.score, item.score);
        last.kthDistance = Math.max(last.kthDistance, item.kthDistance);
        last.nearestEventIDs = [...new Set([...last.nearestEventIDs, ...item.nearestEventIDs])].sort();
        last.evidenceEventIDs = [...new Set([...last.evidenceEventIDs, ...item.evidenceEventIDs])].sort();
      } else merged.push({ ...item });
    }
    for (const item of merged) {
      const anomaly = {
        key, interval: { start: item.startT, end: item.endT },
        score: item.score, kthDistance: item.kthDistance,
        nearestEventIDs: item.nearestEventIDs,
        reason: 'KNN_DISTANCE', evidenceEventIDs: item.evidenceEventIDs,
        ...(classify ? { class: 'deviation' } : {}),
      };
      anomalies.push(anomaly);
      knnSpans.set(anomaly, { data, startIdx: item.startIdx, endIdx: item.endIdx });
    }
  }

  for (const [, series] of [...seriesMap].sort((a, b) => compareText(a[0], b[0]))) {
    const key = {
      type: series.type,
      component: series.component,
      uom: series.uom,
      deviceID: series.deviceID,
    };
    const points = [...series.points].sort((a, b) => a.t < b.t ? -1 : a.t > b.t ? 1 :
      (contentKeyOrder ? compareText(eventKeyById.get(a.eventID) || '', eventKeyById.get(b.eventID) || '') || compareText(a.eventID, b.eventID) : compareText(a.eventID, b.eventID)) ||
      a.sensorElementIndex - b.sensorElementIndex ||
      a.sensorReportIndex - b.sensorReportIndex);
    const gapAllowed = !unitGapKeys.has(series.baseKey);
    const ordered = points.every((p, i) => !i || p.t > points[i - 1].t);
    if (ordered && gapAllowed) {
      orderedSeriesForCross.push({
        type: series.type,
        component: series.component,
        uom: series.uom,
        deviceID: series.deviceID,
        points,
      });
    }
    let defrostMeta = null;
    let activePoints = points;
    const withoutCycle = list => {
      const defrost = periodicDefrost ? analyzePeriodicDefrost(list, { fapThreshold: defrostFap }) : null;
      return { defrost, points: defrost?.detected ? defrost.detrendedPoints : list };
    };
    if (periodicDefrost && ordered && gapAllowed) {
      const { defrost, points: rest } = withoutCycle(points);
      activePoints = rest;
      const { level, highest, lowest } = defrost;
      if (defrost.detected) {
        corrected.set(key, points);
        tell(notices, 'PERIODIC_CYCLE_REMOVED', 'a cycle that repeats was taken out before looking for changes. Whether it is a defrost or something that goes wrong again and again, ' +
          'the numbers do not say. highest and lowest are the readings inside the cycle as they were recorded. State limits to have all readings compared as they were recorded',
        { key, periodMinutes: defrost.periodMinutes, amplitude: defrost.templateAmplitude, cycles: defrost.cyclesImproved, level, highest, lowest });
      } else if (['INSUFFICIENT_POINTS_FOR_PERIODICITY', 'INSUFFICIENT_SPAN', 'EMPTY_FREQUENCY_BAND', 'SAMPLING_WINDOW_ALIAS'].includes(defrost.reason)) {
        tell(notices, 'PERIODIC_CYCLE_NOT_JUDGED', 'too few samples, or samples at unlucky times, to tell whether a cycle repeats; nothing was taken out', { key, because: defrost.reason });
      }
      defrostMeta = {
        detected: defrost.detected,
        reason: defrost.reason,
        periodMinutes: defrost.periodMinutes,
        glsPower: defrost.glsPower,
        l1Reduction: defrost.l1Reduction,
        baluevFap: defrost.baluevFap,
        windowAliasPower: defrost.windowAliasPower,
        cyclesImproved: defrost.cyclesImproved ?? 0,
        cyclesSeen: defrost.cyclesSeen ?? 0,
        templateMode: defrost.templateMode ?? null,
        templateAmplitude: defrost.templateAmplitude ?? 0,
        harmonics: defrost.harmonics,
        ...(defrost.detected ? { level, highest, lowest } : {}),
      };
    }
    if (method === 'focus-online') {
      let focusResult = { scored: false, baseline: null, intervals: [], causalTimeGaps: [] };
      let arrival = { basis: 'unknown' };
      if (ordered && gapAllowed) {
        const reference = references.get(kindOf(key));
        if (baselineFrom !== undefined && !(reference?.length >= MIN_REFERENCE)) {
          tell(alerts, 'REFERENCE_NOT_APPLIED', `the reference documents hold fewer than ${MIN_REFERENCE} readings of this measurement and unit with a device and a time of their own`, key);
        }
        const settings = { warmup, threshold, minShift, scaleFloor, timeGapFactor,
          ...(target !== undefined && applies(key) ? { target } : {}),
          ...(reference?.length >= MIN_REFERENCE ? { reference } : {}) };
        focusResult = focusOnlineDetect(activePoints, settings);
        const late = lateArrivals(points);
        if (late) {
          // Taking out a cycle makes new points, so a point is found by its place.
          const onTime = points.filter(p => !late.has(p));
          const alarms = (list, result) => new Set((result.flaggedPoints || []).map(f => list[f.index])
            .filter(p => !late.has(p)).map(p => p.eventID + ' ' + p.sensorElementIndex + ' ' + p.sensorReportIndex));
          const now = alarms(points, focusResult), then = late.size ? alarms(onTime, focusOnlineDetect(withoutCycle(onTime).points, settings)) : now;
          const changed = now.size !== then.size || [...then].some(x => !now.has(x));
          arrival = { basis: 'recordTime', lateSamples: late.size, changedAlarms: changed };
          if (late.size) tell(changed ? alerts : notices, 'LATE_SAMPLES', changed
            ? 'samples that arrived late changed alarms that had been raised before'
            : 'some samples arrived late; the alarms are the same with and without them',
          { key, samples: late.size, eventIDs: [...new Set([...late].map(p => p.eventID))].sort().slice(0, 5) });
          lateChanged = lateChanged || changed;
        }
        if (focusResult.baseline?.source === 'from-first-samples') {
          tell(notices, 'BASELINE_FROM_FIRST_SAMPLES', 'the first ' + warmup + ' samples were taken as normal; ' +
            'a product that was wrong from the start cannot be seen this way, and one that gets warm slowly may not be. State limits, a target or a reference run', key);
        }
        // Judged before the first block was complete: more samples may show that such a pause is usual.
        if (points.length < Math.max(warmup, 4) && focusResult.causalTimeGaps.length) pauseMayPass = true;
        // Judged by the samples before it, a pause among other long ones is usual. The whole series may show another rhythm.
        const gaps = points.slice(1).map((p, i) => Number(p.t - points[i].t)), usualGap = median(gaps), known = new Set(focusResult.causalTimeGaps.map(gap => gap.index));
        const passed = gaps.map((dt, i) => i + 1).filter(i => gaps[i - 1] > usualGap * timeGapFactor && !known.has(i));
        if (passed.length) {
          tell(notices, 'PAUSES_TAKEN_AS_USUAL', 'pauses that are long for the whole series, but not for the samples before them, are no anomaly here',
            { key, pauses: passed.length, first: { start: points[passed[0] - 1].tRaw, end: points[passed[0]].tRaw } });
        }
        for (const gap of focusResult.causalTimeGaps) {
          anomalies.push({
            key,
            interval: { start: gap.startT, end: gap.endT },
            score: gap.ratio,
            kthDistance: null,
            nearestEventIDs: [],
            reason: 'TIME_GAP',
            evidenceEventIDs: gap.evidenceEventIDs,
            ...(classify ? { class: 'data_gap' } : {}),
          });
        }
        // With an unverified level a fall may be the recovery of a shipment that
        // started warm. The same holds for a rise that most samples stay at.
        const unverified = focusResult.baseline?.source === 'from-first-samples';
        const { median: level, scale } = focusResult.baseline || {};
        const usual = unverified ? median(activePoints.slice(warmup).map(p => p.value)) : null;
        for (const item of focusResult.intervals) {
          const recovery = unverified && (item.direction === 'down' || usual > level + minShift * scale);
          if (recovery) {
            tell(alerts, 'POSSIBLE_RECOVERY', 'possible recovery from an abnormal start: the level these alarms are measured from was never confirmed. ' +
              'Check the first samples against the limits of the product', { key, interval: { start: item.startT, end: item.endT }, direction: item.direction });
          }
          anomalies.push({
            key,
            interval: { start: item.startT, end: item.endT },
            score: item.score,
            kthDistance: null,
            nearestEventIDs: [],
            direction: item.direction,
            changeStart: points[item.changeIdx].tRaw,
            ...(recovery ? { ambiguous: 'possible recovery from an abnormal start' } : {}),
            reason: 'FOCUS_CHANGEPOINT',
            evidenceEventIDs: item.evidenceEventIDs,
            ...(classify ? { class: 'deviation' } : {}),
          });
        }
      }
      const scored = focusResult.scored;
      const status = !ordered ? 'unordered' : (!scored && (gapAllowed || points.length <= warmup)) ? 'insufficient' : 'ok';
      const output = {
        key,
        eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
        points: points.map(p => ({
          t: p.tRaw, value: p.value, eventID: p.eventID,
          sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
        })),
        status, scored,
        ...(focusResult.baseline ? { baseline: { ...focusResult.baseline, ...(corrected.has(key) ? { corrected: true } : {}) }, arrival } : {}),
        ...(defrostMeta ? { periodicDefrost: defrostMeta } : {}),
        ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(points, { timeGapFactor }) } : {}),
        ...(status === 'insufficient' ? { insufficient: true } : {}),
        ...(classify ? { class: scored ? 'scored' : 'data_gap' } : {}),
      };
      seriesOut.push(output);
      continue;
    }
    if (method === 'pdrs-linear') {
      let pdrsResult = { scored: false, baseline: null, intervals: [], timeGaps: [], complexity: 'O(N)' };
      if (ordered && gapAllowed) {
        pdrsResult = pdrsLinearDetect(activePoints, { threshold, scaleFloor, timeGapFactor, minPoints });
        for (const gap of pdrsResult.timeGaps) {
          anomalies.push({
            key,
            interval: { start: gap.startT, end: gap.endT },
            score: gap.ratio,
            kthDistance: null,
            nearestEventIDs: [],
            reason: 'TIME_GAP',
            evidenceEventIDs: gap.evidenceEventIDs,
            ...(classify ? { class: 'data_gap' } : {}),
          });
        }
        for (const item of pdrsResult.intervals) {
          anomalies.push({
            key,
            interval: { start: item.startT, end: item.endT },
            score: item.score,
            peakZ: item.peakZ,
            kthDistance: null,
            nearestEventIDs: [],
            direction: item.direction,
            reason: 'PDRS_SEGMENT',
            evidenceEventIDs: item.evidenceEventIDs,
            ...(classify ? { class: 'deviation' } : {}),
          });
        }
      }
      const scored = pdrsResult.scored;
      const status = !ordered ? 'unordered' : (!scored && (gapAllowed || points.length < minPoints)) ? 'insufficient' : 'ok';
      const output = {
        key,
        eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
        points: points.map(p => ({
          t: p.tRaw, value: p.value, eventID: p.eventID,
          sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
        })),
        status, scored,
        complexity: 'O(N)',
        ...(pdrsResult.baseline ? { baseline: { ...pdrsResult.baseline, ...(corrected.has(key) ? { corrected: true } : {}) } } : {}),
        ...(defrostMeta ? { periodicDefrost: defrostMeta } : {}),
        ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(points, { timeGapFactor }) } : {}),
        ...(status === 'insufficient' ? { insufficient: true } : {}),
        ...(classify ? { class: scored ? 'scored' : 'data_gap' } : {}),
      };
      seriesOut.push(output);
      continue;
    }
    const cuts = [0];
    if (ordered && gapAllowed) {
      // Time gap anomalies are independent of the k-NN feature vectors.
      const gaps = [], iso = [];
      for (let i = 1; i < points.length; i++) {
        const diff = Number(points[i].t - points[i - 1].t) / 1e6;
        if (diff > 0) gaps.push(diff);
        iso.push(diff);
      }
      const med = median(gaps);
      if (med !== null && med > 0) {
        for (let i = 1; i < points.length; i++) {
          const diff = iso[i - 1];
          if (diff > med * timeGapFactor) {
            cuts.push(i);
            anomalies.push({
              key, interval: { start: points[i - 1].tRaw, end: points[i].tRaw },
              score: round6(diff / med), kthDistance: null, nearestEventIDs: [],
              reason: 'TIME_GAP',
              evidenceEventIDs: [...new Set([points[i - 1].eventID, points[i].eventID])].sort(),
              ...(classify ? { class: 'data_gap' } : {}),
            });
          }
        }
      }
    }
    cuts.push(points.length);
    const split = cuts.length > 2;
    const segments = [];
    let retained = 0, scoredCount = 0;
    for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i - 1], end = cuts[i];
      const part = split ? activePoints.slice(start, end) : activePoints;
      const offset = start % step === 0 ? 0 : step - start % step;
      const data = { L: part.length, windows: 0, windowInfo: [] };
      if (ordered && gapAllowed) scoreSegment(part, key, offset, data);
      retained += data.windows;
      scoredCount += data.windowInfo.length;
      const origPart = split ? points.slice(start, end) : points;
      const segment = { start: origPart[0].tRaw, end: origPart.at(-1).tRaw, points: origPart.length,
        windows: data.windows, scoredWindows: data.windowInfo.length,
        status: data.windowInfo.length ? 'ok' : 'insufficient',
        ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(origPart, { timeGapFactor }) } : {}) };
      segments.push(segment);
      data.target = segment;
      axesData.push(data);
    }
    const scored = scoredCount > 0;
    const status = !ordered ? 'unordered' : (!scored && (gapAllowed || points.length < minPoints)) ? 'insufficient' : 'ok';
    const candidate = countWindows(points.length, 0);
    const output = {
      key,
      eventIDs: [...new Set(points.map(p => p.eventID))].sort(),
      points: points.map(p => ({
        t: p.tRaw, value: p.value, eventID: p.eventID,
        sensorElementIndex: p.sensorElementIndex, sensorReportIndex: p.sensorReportIndex,
      })),
      status, scored,
      ...(defrostMeta ? { periodicDefrost: defrostMeta } : {}),
      ...(intervalWeighted && ordered ? { intervalStats: intervalWeightedStatistics(points, { timeGapFactor }) } : {}),
      ...(status === 'insufficient' ? { insufficient: true } : {}),
      ...(classify ? { class: scored ? 'scored' : 'data_gap' } : {}),
    };
    if (split) {
      output.segments = segments;
      output.gapAudit = { candidateWindows: candidate, excludedCrossGap: candidate - retained,
        retainedWindows: retained, scoredWindows: scoredCount };
      if (scoreAxes) output.axes = { L: null, windows: retained, scoredWindows: scoredCount,
        m: null, calibrated: false, band: 'per-segment' };
    } else axesData.at(-1).target = output;
    seriesOut.push(output);
  }

  // What was found after a cycle was taken out has a score of corrected values. The
  // readings behind it are given as they were recorded.
  for (const a of anomalies) {
    if (!corrected.has(a.key) || a.reason === 'TIME_GAP') continue;
    const [from, to] = [a.interval.start, a.interval.end].map(x => instant(x, 'sensor time'));
    const inside = corrected.get(a.key).filter(p => p.t >= from && p.t <= to).map(p => p.value);
    a.corrected = true;
    a.recorded = { lowest: inside.reduce((x, y) => Math.min(x, y)), highest: inside.reduce((x, y) => Math.max(x, y)) };
  }

  const tailKey = ids => (ids || []).map(id => eventKeyById.get(id) || '').sort().join('\u0000');
  anomalies.sort((x, y) => {
    let r = compareText(x.key.type || '', y.key.type || '') ||
      compareText(x.key.component || '', y.key.component || '');
    if (contentKeyOrder) {
      const ux = Array.isArray(x.key.uom) ? x.key.uom.map(u => u || '').join(',') : (x.key.uom ?? '');
      const uy = Array.isArray(y.key.uom) ? y.key.uom.map(u => u || '').join(',') : (y.key.uom ?? '');
      r = r || compareText(ux, uy) || compareText(x.key.deviceID || '', y.key.deviceID || '');
    }
    r = r || compareText(x.reason, y.reason) ||
      compareText(x.interval.start, y.interval.start) ||
      compareText(x.interval.end, y.interval.end);
    if (contentKeyOrder) r = r || compareText(tailKey(x.evidenceEventIDs), tailKey(y.evidenceEventIDs));
    return r;
  });

  // Opt-in score + z axes (via-align pattern, report-only). m(L) is estimated
  // only from at least 20 local (length, kthDistance) samples across at least
  // two distinct series lengths; otherwise z stays null (fail closed).
  let scoreAxesSummary = null;
  let axesCalibrated = false;
  let calibrationSampleCount = 0;
  if (scoreAxes) {
    const samples = [];
    for (const d of axesData) for (const w of d.windowInfo) samples.push({ L: d.L, kth: w.kth });
    for (const item of (Array.isArray(options.calibration) ? options.calibration : [])) {
      const L = Number(Array.isArray(item) ? item[0] : (item?.L ?? item?.length));
      const kth = Number(Array.isArray(item) ? item[1] : (item?.kthDistance ?? item?.kth));
      if (Number.isSafeInteger(L) && L > 0 && Number.isFinite(kth)) samples.push({ L, kth });
    }
    calibrationSampleCount = samples.length;
    const buckets = new Map();
    for (const s of samples) {
      if (!buckets.has(s.L)) buckets.set(s.L, []);
      buckets.get(s.L).push(s.kth);
    }
    const table = samples.length >= 20 && buckets.size >= 2
      ? [...buckets].map(([L, ks]) => [L, median(ks)]).sort((a, b) => a[0] - b[0]) : null;
    axesCalibrated = table !== null;
    const mLen = L => {
      if (!table) return null;
      if (L <= table[0][0]) return table[0][1];
      if (L >= table[table.length - 1][0]) return table[table.length - 1][1];
      for (let i = 1; i < table.length; i++) {
        if (L <= table[i][0]) {
          const [L0, m0] = table[i - 1], [L1, m1] = table[i];
          return m0 + (m1 - m0) * (L - L0) / (L1 - L0);
        }
      }
      return null;
    };
    const all = [];
    axesData.forEach((d, si) => {
      for (const w of d.windowInfo) {
        const m = mLen(d.L);
        const z = m === null || m === 0 ? null : (w.kth - m) / (0.5 * m);
        all.push({ si, i: w.i, score: w.score, kth: w.kth, z });
      }
    });
    const allZ = all.length > 0 && all.every(w => w.z !== null);
    const idOf = w => w.si + ':' + w.i;
    let disagreement = false, compared = 0;
    let top1Score = null, top1Z = null, top1ScoreRank = null, top1ZRank = null;
    let scoreRanks = new Map(), zRanks = new Map();
    if (allZ) {
      const byScore = [...all].sort((a, b) => b.score - a.score || a.si - b.si || a.i - b.i);
      const byZ = [...all].sort((a, b) => b.z - a.z || a.si - b.si || a.i - b.i);
      top1Score = idOf(byScore[0]);
      top1Z = idOf(byZ[0]);
      top1ScoreRank = byScore.findIndex(w => idOf(w) === top1Z) + 1;
      top1ZRank = byZ.findIndex(w => idOf(w) === top1Score) + 1;
      const topKScore = new Set(byScore.slice(0, k).map(idOf));
      const topKZ = new Set(byZ.slice(0, k).map(idOf));
      disagreement = top1Score !== top1Z ||
        [...topKScore].some(x => !topKZ.has(x)) || [...topKZ].some(x => !topKScore.has(x));
      scoreRanks = new Map(byScore.map((w, i) => [idOf(w), i + 1]));
      zRanks = new Map(byZ.map((w, i) => [idOf(w), i + 1]));
      compared = all.length;
    }
    const bandFor = (scoreValue, z) => {
      if (!table || z === null) return 'unknown';
      if (!scoreBands) return 'uncalibrated';
      const sum = scoreValue + z;
      return sum >= scoreBands.high ? 'high' : sum >= scoreBands.medium ? 'medium' : 'low';
    };
    for (const d of axesData) {
      const m = mLen(d.L);
      d.target.axes = { L: d.L, windows: d.windows, scoredWindows: d.windowInfo.length,
        m: m === null ? null : round6(m), calibrated: table !== null,
        band: table === null ? 'unknown' : (scoreBands ? 'per-anomaly' : 'uncalibrated') };
    }
    for (const a of anomalies) {
      if (a.reason !== 'KNN_DISTANCE') continue;
      const d = knnSpans.get(a)?.data;
      const L = d ? d.L : null;
      const m = L === null ? null : mLen(L);
      const z = m === null || m === 0 ? null : round6((a.kthDistance - m) / (0.5 * m));
      const axes = { score: a.score, S: a.kthDistance, L,
        m: m === null ? null : round6(m), z, band: bandFor(a.score, z) };
      if (allZ && d) {
        const span = knnSpans.get(a) || { startIdx: -1, endIdx: -1 };
        let best = null;
        for (const w of d.windowInfo) {
          if (w.start < span.startIdx || w.start > span.endIdx) continue;
          if (!best || w.score > best.score) best = w;
        }
        if (best) {
          const si = axesData.indexOf(d);
          axes.rankScore = scoreRanks.get(si + ':' + best.i) ?? null;
          axes.rankZ = zRanks.get(si + ':' + best.i) ?? null;
        }
      }
      a.axes = axes;
    }
    scoreAxesSummary = { disagreement, compared, top1Score, top1Z, top1ScoreRank, top1ZRank,
      calibrated: table !== null, calibrationSamples: calibrationSampleCount,
      lengthBuckets: buckets.size, bands: scoreBands ?? null };
  }

  let classification = null;
  if (classify) {
    classification = {
      dataGap: anomalies.filter(a => a.class === 'data_gap').length,
      deviation: anomalies.filter(a => a.class === 'deviation').length,
      series: {
        scored: seriesOut.filter(s => s.class === 'scored').length,
        dataGap: seriesOut.filter(s => s.class === 'data_gap').length,
      },
    };
  }

  const anyScored = seriesOut.some(s => s.scored);
  // Nothing scored, nothing kept: true would read like a result.
  const prefixMonotonic = method === 'knn' ? undefined : !anyScored ? null
    : method === 'focus-online' && !periodicDefrost && seriesOut.every(s => s.status !== 'unordered') && unitGapKeys.size === 0 && !lateChanged && !pauseMayPass;
  if (!seriesOut.length && !limitCheck?.readings && !withheld.length) tell(alerts, 'NO_READINGS', 'the selected events hold no numeric sensor reading that can be used');
  for (const s of seriesOut) {
    if (s.status === 'unordered') tell(alerts, 'UNORDERED_SAMPLES', 'two samples of one series have the same time; the series was not scored', s.key);
    else if (s.status === 'insufficient') {
      tell(limitCheck && (applies(s.key) || !measured(s.key) || notAsked(s.key.type)) ? notices : alerts, 'INSUFFICIENT_SAMPLES', 'too few samples to look for changes; that none was found says nothing about the product', s.key);
    } else if (method !== 'focus-online' && !limitCheck) {
      tell(notices, 'COMPARED_WITH_ITSELF', method === 'pdrs-linear'
        ? 'a series is compared with its own median. A level that was wrong for half of the samples or more, or that changed slowly, is not seen, and then the good samples may stand out. State limits to check that'
        : 'a series is compared with itself; a level that was wrong throughout is not seen, and a slow change may not be. State limits to check that', s.key);
    }
    if (s.points.length === 2 || s.points.length === 3) {
      tell(notices, 'TIME_GAPS_NOT_JUDGED', 'with fewer than four samples nobody can tell which pause between them is unusual', s.key);
    }
  }
  let crossSensorAudit = null;
  if (crossSensorDrift) {
    // A freezer and a cooler show different things and are both right. So devices are
    // compared while they are with the same goods or at the same place. A lot may be
    // in several places; it counts where the event names none. A logger that rode
    // along hands over all its readings on arrival: these were not taken there.
    const byID = new Map(events.map(ev => [ev.eventID, ev])), companies = new Map(), handedOver = new Set();
    for (const { points } of orderedSeriesForCross) points.forEach((p, i) => { if (i && points[i - 1].eventID === p.eventID) handedOver.add(p.eventID); });
    const companyOf = ({ eventID }) => {
      if (!companies.has(eventID)) {
        const ev = byID.get(eventID), at = (ev.readPoint || ev.bizLocation)?.id, lots = new Set(CLASS_LISTS.flatMap(f => (ev[f] || []).map(q => q.epcClass)));
        const goods = eventIdentifiers(ev), there = at && !(goods.length && handedOver.has(eventID));
        companies.set(eventID, new Set([eventID, ...(there ? [keyOf(at)] : []), ...goods.filter(id => !at || !lots.has(id)).map(keyOf)]));
      }
      return companies.get(eventID);
    };
    crossSensorAudit = crossSensorCoherenceAudit(orderedSeriesForCross, { timeGapFactor, driftThreshold, companyOf });
    const compared = new Set(), sameKind = Object.groupBy(orderedSeriesForCross, s => JSON.stringify([s.type, s.component]));
    const judged = crossSensorAudit.groups.some(g => g.driftThreshold !== null);
    for (const { key, pairs, deviceDiagnostics, driftThreshold: limit, counts } of crossSensorAudit.groups) {
      const apart = pairs.filter(x => x.status === 'single_device_drift');
      for (const [at, pair] of apart.entries()) {
        tell(alerts, 'SINGLE_DEVICE_DRIFT', 'two devices with the same goods or at the same place differ by at least the drift threshold. One of them may be wrong, or it was in another spot; which one is right, the numbers do not say',
          { ...key, devices: [pair.deviceA, pair.deviceB], difference: pair.lastingDifference, driftThreshold: limit, interval: pair.interval },
        // The list of pairs may be shorter than what was found.
        at ? 1 : 1 + counts.single_device_drift - apart.length);
      }
      for (const pair of pairs.filter(x => x.apartBetweenReadings)) {
        tell(notices, 'APART_BETWEEN_READINGS', 'one device was apart by the drift threshold only between two readings of the other, which may have missed it, for example a door that was open for a short time. This is not counted as a difference',
          { ...key, devices: [pair.deviceA, pair.deviceB], readings: pair.apartBetweenReadings });
      }
      const done = deviceDiagnostics.filter(d => d.alignedWithPeers), less = d => d.alignedWithPeers * 2 < d.readings;
      if (limit === null && done.length) {
        tell(judged ? notices : alerts, 'DRIFT_THRESHOLD_NOT_STATED', 'how far two good sensors may be apart is only known here for temperatures. These devices were compared, but not judged. State it with --drift-threshold, in the unit of the record',
          key, counts.not_judged);
      }
      for (const d of done) {
        compared.add(JSON.stringify([key.type, key.component, key.uom, d.deviceID]));
        if (d.alignedWithPeers === d.readings) continue;
        // One device may stay for a month where others pass by. When both were
        // compared for the smaller part only, the answer is about that part.
        tell(done.every(less) ? alerts : notices, 'COMPARED_IN_PART', 'a device was compared with others only for the readings that another device was beside; drift at other times is not seen',
          { ...key, deviceID: d.deviceID, readings: d.readings, compared: d.alignedWithPeers });
      }
    }
    if (crossSensorAudit.pairsNotCompared) {
      tell(alerts, 'PAIRS_NOT_COMPARED', 'there are more pairs of devices than are compared in one run; choose fewer with --root or a time window');
    }
    // Asked for and not done is not the same as nothing found.
    for (const s of orderedSeriesForCross.filter(s => !compared.has(JSON.stringify([s.type, s.component, s.uom, s.deviceID])))) {
      const peer = sameKind[JSON.stringify([s.type, s.component])].some(x => x.deviceID !== s.deviceID);
      tell(peer || !compared.size ? alerts : notices, 'DEVICES_NOT_COMPARED', 'a device was to be compared with others, but no other device measured the same in the same unit at least four times beside it, with the same goods or at the same place. Several readings of one device in an event about goods were taken on the way there, not at its place',
        { type: s.type, component: s.component, uom: s.uom, deviceID: s.deviceID });
    }
    if (!orderedSeriesForCross.length) tell(alerts, 'DEVICES_NOT_COMPARED', 'there is no series of a device that could be compared with another');
  }
  if (unitGapKeys.size) tell(alerts, 'MIXED_UNITS', 'one device reports one measurement in several units; those series were not scored');

  // Opt-in v0.20.0 cold-chain Arrhenius MKT & cumulative excursion budget,
  // deviceID-switch step/drift divergence audit, and auxiliary DQ stream gating.
  let thermalAudit = null;
  if (mkt) {
    const tempSeries = orderedSeriesForCross.filter(s => TEMP_UOMS.has(s.uom) && applies(s));
    if (mktMax !== undefined && options.uom === undefined) {
      const tempUnits = [...new Set(tempSeries.map(s => s.uom))];
      check(tempUnits.length <= 1, 'uom',
        'temperature series appear in multiple units (' + tempUnits.join(', ') + '); state which unit --mkt-max is in with --uom', 'InvalidInput');
      if (tempUnits.length === 1 && tempUnits[0] !== 'CEL') {
        tell(alerts, 'LIMIT_UNIT_NOT_STATED',
          `--mkt-max was compared as a number with temperatures in ${tempUnits[0]}, not CEL; state --uom explicitly`);
      }
    }
    const thermalSeries = [];
    for (const s of tempSeries) {
      const mktPts = s.points.map(p => ({ t: p.t, v: p.value }));
      const res = computeMktAndBudget(mktPts, s.uom, {
        eaKj, mktMax, maxExcursionMinutes, timeGapFactor,
        min: limits?.min, max: limits?.max,
      });
      const key = { type: s.type, component: s.component, uom: s.uom, deviceID: s.deviceID };
      thermalSeries.push({ key, ...res });
      for (const a of res.alerts || []) tell(alerts, a.reason, a.detail, key);
    }
    if (!thermalSeries.length) {
      tell(alerts, 'MKT_NO_TEMPERATURE_SERIES', 'no ordered temperature series (CEL, FAH or KEL) was available for Arrhenius MKT calculation');
    }
    const verdict = thermalSeries.some(x => x.verdict === 'exceeded') ? 'exceeded'
      : (!thermalSeries.length || thermalSeries.some(x => x.verdict === 'incomplete' || x.verdict === 'censored')) ? 'incomplete'
      : (mktMax !== undefined || maxExcursionMinutes !== undefined) ? 'within'
      : 'evaluated';
    thermalAudit = {
      schema: 'epcis/sensor-thermal-audit/1.0',
      verdict,
      eaKj: eaKj ?? DEFAULT_EA_KJ_PER_MOL,
      mktMax: mktMax ?? null,
      maxExcursionMinutes: maxExcursionMinutes ?? null,
      series: thermalSeries,
      limits: [...THERMAL_LIMITS],
    };
  }

  let deviceSwitchResult = null;
  if (deviceSwitchAudit) {
    deviceSwitchResult = auditDeviceSwitch(
      orderedSeriesForCross.map(s => ({ ...s, points: s.points.map(p => ({ t: p.t, v: p.value })) })),
      { ...(driftThreshold !== undefined ? { stepThreshold: driftThreshold } : {}) },
    );
    for (const a of deviceSwitchResult.alerts || []) tell(alerts, a.reason, a.detail);
  }

  let dqGateResult = null;
  if (dqGate) {
    dqGateResult = auditQualityStream(events);
    for (const a of dqGateResult.alerts || []) tell(alerts, a.reason, a.detail, undefined, a.count ?? 1);
  }

  let attributionSummary = null;
  if (evidenceAttribution) {
    const seriesByKey = new Map(seriesOut.map(s => [JSON.stringify(s.key), s]));
    const byRule = {};
    const matchedIds = new Set();
    let knownMatched = 0;
    let novelCount = 0;
    const normKnown = (knownAnomalies || []).map((item, idx) => {
      const p = `knownAnomalies[${idx}]`;
      check(item !== null && typeof item === 'object' && !Array.isArray(item), p,
        'expected a known anomaly matcher object', 'InvalidInput');
      const hasStart = item.start !== undefined && item.start !== null;
      const hasEnd = item.end !== undefined && item.end !== null;
      const reason = item.reason !== undefined && item.reason !== null ? item.reason : null;
      const deviceID = item.deviceID !== undefined && item.deviceID !== null ? item.deviceID : null;
      const type = item.type !== undefined && item.type !== null ? item.type : null;
      check(reason !== null || deviceID !== null || type !== null || hasStart || hasEnd, p,
        'known anomaly entry must specify at least one matcher field (reason, deviceID, type, start or end)', 'InvalidInput');
      const start = hasStart ? instant(item.start, p + '.start') : null;
      const end = hasEnd ? instant(item.end, p + '.end') : null;
      check(start === null || end === null || start <= end, p, 'start must not be after end', 'InvalidInput');
      return {
        id: typeof item.id === 'string' && item.id ? item.id : `known-${idx + 1}`,
        reason,
        deviceID,
        type,
        start,
        end,
      };
    });
    for (const a of anomalies) {
      const ser = seriesByKey.get(JSON.stringify(a.key));
      const baseMed = ser?.baseline?.median ?? (ser?.points?.length ? median(ser.points.map(p => p.value)) : null);
      const ruleThreshold = a.reason === 'LIMIT_EXCEEDED' ? a.limit
        : a.reason === 'TIME_GAP' ? timeGapFactor
        : a.reason === 'UNIT_GAP' ? null
        : threshold;
      const ruleValue = a.reason === 'LIMIT_EXCEEDED' ? a.extreme : a.score;
      const attr = {
        rule: a.reason,
        value: ruleValue ?? null,
        threshold: ruleThreshold ?? null,
        baseline: baseMed !== null ? round6(baseMed) : null,
        score: a.score ?? null,
        unit: a.key?.uom ?? null,
        events: a.evidenceEventIDs || [],
      };
      if (knownAnomalies !== undefined) {
        const aStart = instant(a.interval.start, 'anomaly.start');
        const aEnd = instant(a.interval.end, 'anomaly.end');
        const hits = normKnown.filter(k =>
          (k.reason === null || k.reason === a.reason) &&
          (k.deviceID === null || k.deviceID === a.key?.deviceID) &&
          (k.type === null || k.type === a.key?.type) &&
          (k.start === null || aEnd >= k.start) &&
          (k.end === null || aStart <= k.end)).map(k => k.id);
        attr.knownMatch = { matched: hits.length > 0, matchedIds: hits };
        if (hits.length > 0) {
          knownMatched++;
          for (const id of hits) matchedIds.add(id);
        } else {
          novelCount++;
        }
      }
      a.evidenceAttribution = attr;
      byRule[a.reason] = (byRule[a.reason] || 0) + 1;
    }
    attributionSummary = {
      totalAttributed: anomalies.length,
      byRule,
      ...(knownAnomalies !== undefined ? { knownMatched, novelCount, matchedIds: [...matchedIds].sort(compareText) } : {}),
    };
  }

  const decisionObjective = objective !== undefined ? {
    objective,
    lossFocus: OBJECTIVE_PRESETS[objective].lossFocus,
    recommendedMethod: OBJECTIVE_PRESETS[objective].recommendedMethod,
    method,
    thresholdApplied: threshold,
    thresholdExplicit: options.threshold !== undefined,
  } : null;

  for (const a of anomalies) {
    if (a.reason !== 'UNIT_GAP') tell(alerts, 'ANOMALIES_FOUND', 'see anomalies', a.reason + ' ' + a.interval.start);
  }
  const strip = list => list.map(({ examples, ...x }) => ({ ...x, ...(examples.length ? { examples } : {}) }));
  // What the reader noticed about these readings, and about the way to them.
  const sensor = near => near && 'alert', named = where => /\.deviceID$/.test(where);
  const noted = notedAbout(h, events, {
    UNKNOWN_SENSOR_TERM: sensor, SENSOR_TIME_AFTER_EVENT: sensor, OWN_SENSOR_TERM: near => near && 'notice',
    UNREADABLE_IDENTIFIER: (near, where) => named(where) && sensor(near), IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT: sensor,
    IDENTIFIER_PREFIX_NOT_READ: (near, where) => (named(where) ? near : scope && near !== undefined &&
      !/\.(?:sensorElementList|certificationInfo|bizTransactionList|sourceList|destinationList)\b/.test(where)) && 'alert',
  }, scope?.alerts);
  const review = { alerts: [...strip(alerts), ...noted.alerts], notices: [...strip(notices), ...noted.notices] };

  const sourceAudit = withheld.length ? {
    schema: 'epcis/sensor-source-audit/1.0',
    reviewRequired: withheld.some(asks),
    numericReports,
    eligiblePointReports: numericReports - withheld.length,
    withheldReports: withheld.length,
    reasons: Object.fromEntries(Object.keys(WITHHELD).sort()
      .map(reason => [reason, withheld.filter(x => x.row.reasons.includes(reason)).length]).filter(x => x[1])),
    examples: withheld.map(x => x.row).sort((a, b) => compareText(a.eventID, b.eventID) ||
      a.sensorElementIndex - b.sensorElementIndex || a.sensorReportIndex - b.sensorReportIndex).slice(0, 64),
    omittedExamples: Math.max(0, withheld.length - 64),
    caveat: 'Device IDs are declared identities, not verified identities. Location is not a substitute. Withheld reports are not scored or evidence of normality.',
  } : null;

  // Without a stated one it depends on the unit; each group of the audit names its own.
  const usedThresholds = [...new Set((crossSensorAudit?.groups || []).map(g => g.driftThreshold))];
  const separated = { ...(periodicDefrost ? { periodicDefrost: true, defrostFap } : {}),
    ...(crossSensorDrift ? { crossSensorDrift: true, driftThreshold: driftThreshold ?? (usedThresholds.length > 1 ? null : usedThresholds.length ? usedThresholds[0] : 1.5) } : {}),
    ...(mkt ? { mkt: true, eaKj: eaKj ?? DEFAULT_EA_KJ_PER_MOL, ...(mktMax !== undefined ? { mktMax } : {}), ...(maxExcursionMinutes !== undefined ? { maxExcursionMinutes } : {}) } : {}),
    ...(deviceSwitchAudit ? { deviceSwitchAudit: true } : {}),
    ...(dqGate ? { dqGate: true } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(evidenceAttribution ? { evidenceAttribution: true } : {}) };
  const parameters = method === 'focus-online'
    ? { method, calculation: 'focus-online/2', warmup, minShift, scaleFloor, threshold, timeGapFactor,
        ...(target !== undefined ? { target } : {}),
        ...(baselineFrom !== undefined ? { baselineFrom: Object.fromEntries([...references].map(([k, v]) => [JSON.parse(k).filter(Boolean).join(' '), v.length])) } : {}),
        ...separated,
        ...(intervalWeighted ? { intervalWeighted: true } : {}) }
    : method === 'pdrs-linear'
      ? { method, threshold, scaleFloor, timeGapFactor, minPoints,
          ...separated,
          ...(intervalWeighted ? { intervalWeighted: true } : {}) }
      : { windowSize, step, k, distance: distanceName, normalize, minPoints, threshold, timeGapFactor,
          ...separated,
          ...(intervalWeighted ? { intervalWeighted: true } : {}),
          ...(scoreAxes ? { scoreAxes: { enabled: true, L: seriesOut.some(row => row.segments) ? 'contiguous segment length' : 'series.points.length',
            calibrationSamples: calibrationSampleCount, calibrated: axesCalibrated,
            scoreBands: scoreBands ?? null } } : {}) };
  const base = {
    schema: 'epcis/sensor-trace-anomaly/1.0',
    caveat: SENSOR_CAVEAT,
    insufficient: !anyScored,
    parameters,
    ...(method !== 'knn' ? { prefixMonotonic,
      prefixMonotonicReason: prefixMonotonic === null ? 'no series was scored'
        : prefixMonotonic ? 'earlier alarms stay when more samples follow; samples must arrive in time order'
          : method === 'pdrs-linear' ? 'a series is measured from the median of all its samples; more samples may change what was found before'
          : periodicDefrost ? 'a repeating cycle is looked for in the whole series; more samples may show another one and change earlier alarms'
            : lateChanged ? 'samples that arrived late changed earlier alarms'
              : pauseMayPass ? 'a pause was found among fewer samples than the warm-up; more samples may show that it is usual'
                : 'some series could not be put in order' } : {}),
    reviewRequired: review.alerts.length > 0,
    ...review,
    ...(limitCheck ? { limitCheck } : {}),
    series: seriesOut,
    anomalies,
    ...(sourceAudit ? { sourceAudit } : {}),
    ...(crossSensorAudit ? { crossSensorAudit } : {}),
    ...(thermalAudit ? { thermalAudit } : {}),
    ...(deviceSwitchResult ? { deviceSwitchAudit: deviceSwitchResult } : {}),
    ...(dqGateResult ? { dqGate: dqGateResult } : {}),
    ...(classification ? { classification } : {}),
    ...(scoreAxesSummary ? { scoreAxes: scoreAxesSummary } : {}),
    ...(decisionObjective ? { decisionObjective } : {}),
    ...(attributionSummary ? { attributionSummary } : {}),
    disclosure: queryWindowDisclosure({
      filtersApplied: [
        ...(options.root ? [{ param: 'root', value: options.root }] : []),
      ],
      eventWindow: window?.raw ?? null,
      effective: true,
      limits: method === 'focus-online'
        ? { warmup, minShift, scaleFloor, threshold, timeGapFactor }
        : method === 'pdrs-linear'
          ? { threshold, scaleFloor, timeGapFactor, minPoints }
          : { windowSize, step, k, minPoints },
      truncated: false,
      appliedBy: 'cli',
      warnings: [
        ...(h.unresolved?.length ? [{ code: 'UNRESOLVED_CORRECTIONS', eventIDs: h.unresolved }] : []),
        ...(sourceAudit ? Object.entries(sourceAudit.reasons).map(([code, count]) => ({ code, count })) : []),
        ...(crossSensorAudit?.reviewRequired ? [{ code: 'SINGLE_DEVICE_DRIFT', count: crossSensorAudit.singleDeviceDriftCount }] : []),
      ],
    }),
  };
  if (envelopeWanted(options)) {
    const { schema, disclosure, ...rest } = base;
    return {
      schema: 'epcis/sensor-trace-anomaly/2.0-source-advisory',
      source: { count: events.length, eventRefs: eventRefs(events) },
      advisory: { kind: 'statistical-signal', ...rest },
      summary: { events: events.length, series: base.series.length,
        anomalies: base.anomalies.length, digest: digestOf(base) },
      disclosure,
    };
  }
  return base;
}

module.exports = {
  asWarnings,
  queryWindowDisclosure,
  queryWindowForQuery,
  disclosureForLocalQuery,
  lotCooccurrence,
  identifierRetirementChain,
  sensorTraceAnomaly,
  lineageLeadTime,
  normalizeWindow,
  COOCCURRENCE_CAVEAT,
  RETIREMENT_CAVEAT,
  SENSOR_CAVEAT,
  TRANSITIVE_CAVEAT,
  BUDGET_THRESHOLDS,
};
