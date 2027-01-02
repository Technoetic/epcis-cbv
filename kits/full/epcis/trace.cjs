'use strict';

const { TERMS, check, uri, expand, instant, byTime } = require('./profile.cjs');
const { contentKey } = require('./hash.cjs');
const { packingReview } = require('./packing.cjs');
const { handoverOf } = require('./handover.cjs');
const { clockSensitivity } = require('./unpacking.cjs');
const { foldState, excludedAtCutoff } = require('./fold.cjs');
const { describe, keyOf, namesMany, typed, almostTheSame } = require('./identity.cjs');
const { passOn, NOTHING_ADDED_UP } = require('./notes.cjs');
const { LEAVES, ARRIVES, BEFORE_LEAVING, SOLD, GATES, AT_HAND, name, step, scraps, destroys, things, processID, orderID, read, reaches, carrier, containerByName, underGoods, met, present, wasInside,
  amountAt, quantityAt, addUp, plus, otherCompany } = require('./joins.cjs');

// Ways in which goods get away without a shipment. They are stated, not counted.
const OTHER_WAYS_OUT = new Set([...SOLD, ...GATES]);
const EXAMPLES = 5;
// A number can be given out before the goods are there, and at another company.
const NUMBERED = new Set(['commissioning', 'creating_class_instance', 'encoding']);
// Alerts about how often something was counted, or by which way it went. They do
// not question which things and processes the root reaches, so a report about
// those does not repeat them.
const ABOUT_THE_COUNT = new Set(['ARRIVED_WITHOUT_LEAVING', 'CLASS_MEMBERSHIP_NOT_SERIALIZED', 'ELSEWHERE_WITHOUT_LEAVING', 'EQUAL_EVENTS_WITHOUT_ID', 'GONE_BEFORE_SCAN',
  'LATE_TRANSFORMATION_INPUT', 'LEFT_BEFORE_USE', 'LOT_AMOUNT_UNCERTAIN', 'LOT_LEFT_MORE_THAN_MADE', 'LOT_MAY_BE_COUNTED_TWICE', 'OBSERVED_WITHOUT_STEP',
  'OLD_LOAD_MAY_REMAIN', 'OUTPUT_AFTER_SCAN', 'PACKED_AFTER_LEAVING', 'POSSIBLE_COPY_OF_EVENT', 'POSSIBLE_SHIPMENT', 'PREPARED_NOT_SHIPPED',
  'REVIEW_VOID_SHIPPING', 'UNDECLARED_PREFIX', 'UNKNOWN_BUSINESS_STEP', 'UNSUPPORTED_SHIPMENT_OBSERVATION', 'USED_LOT_MAY_REMAIN']);

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

// One entry per reason. A finding that occurs once keeps its own fields; more
// of the same become a count and a few examples.
function merge(list) {
  const groups = new Map(), seen = new Set();
  for (const { reason, ...rest } of list) {
    const text = JSON.stringify([reason, rest]);
    if (!seen.has(text)) push(groups, reason, rest);
    seen.add(text);
  }
  return [...groups].map(([reason, all]) => (all.length === 1 ? { ...all[0], reason }
    : { reason, count: all.reduce((n, x) => n + (x.count ?? 1), 0), examples: all.slice(0, EXAMPLES) }));
}

const amountOf = (key, quantity, uom) => ({ epcClass: key, ...(quantity === null ? {} : { quantity }), ...(uom === null ? {} : { uom }) });

// Add amounts per unit. Never compare kilograms to pieces.
function perUnit(amounts) {
  const units = new Map();
  for (const q of amounts) if (q.quantity !== null) push(units, q.uom, q.quantity);
  return [...units].sort(([a], [b]) => compareText(a ?? '', b ?? '')).map(([uom, all]) => ({ quantity: Number(addUp(all)), uom }));
}

// Follow goods from the root: what goes into a process reaches what it makes,
// and a lot reaches the serials that the documents place in it. `since` keeps
// the time at which the documents had shown each connection. One that was
// recorded after a scan still counts, and that scan is reported for review.
// `from` is the time before which a thing was not affected at all, see reaches().
// `before` is the way back, to what the root was made from.
function follow(reading, root) {
  const next = new Map(), previous = new Map(), since = new Map([[root, -Infinity]]), before = new Map();
  const { from } = reaches(reading, root);
  function walk(edges, found, queue, mark) {
    for (const node of queue) {
      for (const dest of edges.get(node) || []) {
        if (found.has(dest)) continue;
        found.set(dest, mark);
        queue.push(dest);
      }
    }
  }
  function link(src, dst, time) {
    push(previous, dst, src);
    if (typeof dst !== 'string' && time < from.get(src)) return; // used before it was affected
    push(next, src, dst);
    if (!since.has(src) || since.has(dst)) return;
    since.set(dst, time);
    walk(next, since, [dst], time);
  }
  // A serial is part of its lot from the start, whenever that was written down.
  for (const [lot, serials] of reading.lots) for (const serial of serials.keys()) link(lot, serial, -Infinity);
  const links = [];
  for (const p of reading.processes.values()) {
    for (const x of [...p.inputs, ...p.contents]) links.push([x.time, x.key, p]);
    for (const x of p.outputs) links.push([x.time, p, x.key]);
  }
  links.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [time, src, dst] of links) link(src, dst, time);
  walk(previous, before, [root, ...(reading.lots.get(root)?.keys() || [])], true);
  return { since, from, before };
}

// Work in equal decimal units without binary rounding. Never infer a share
// for an individual serial, or compare kilograms to pieces.
function balance({ inputs, outputs }) {
  const both = [...inputs, ...outputs];
  if (!inputs.length || !outputs.length || both.some(q => q.serial || q.quantity === null) ||
    new Set(both.map(q => q.uom)).size !== 1) return null;
  const input = addUp(inputs.map(q => q.quantity)), output = addUp(outputs.map(q => q.quantity));
  return { uom: both[0].uom, input, output, equal: input === output };
}

// Keep relevant empty containers after removal. Do not return every
// unrelated transaction and machine in the supplied history.
function holders(reading, kind, scope) {
  const above = new Map(), members = new Map(), relevant = new Set(scope);
  const known = id => { if (!members.has(id)) members.set(id, []); return members.get(id); };
  for (const m of reading.memberships) {
    if (m.kind !== kind) continue;
    push(above, m.member, m.container);
    if (m.to === null) known(m.container).push(m); else known(m.container);
  }
  for (const g of reading.gaps) {
    if (g.kind !== kind) continue;
    known(g.container);
    if (g.member) push(above, g.member, g.container);
  }
  for (const id of relevant) for (const container of above.get(id) || []) relevant.add(container);
  return [...members].filter(([id]) => relevant.has(id)).sort(([a], [b]) => compareText(a, b)).map(([parent, now]) => {
    const lots = now.filter(m => !m.serial).map(m => amountOf(m.member, m.quantity, m.uom)).sort((a, b) => compareText(a.epcClass, b.epcClass));
    return { parent, members: now.map(m => m.member).sort(), ...(lots.length ? { lots } : {}) };
  });
}

// Business transactions link by explicit ADD and DELETE only.
function ledger() {
  const map = new Map();
  function apply(written, action, children, time) {
    const missing = [];
    if (action === 'OBSERVE') return missing;
    const id = orderID(written); // the first spelling is shown
    if (!map.has(id)) map.set(id, { written, now: new Map(), ever: new Set() });
    const { now, ever } = map.get(id);
    // Clears what was there before that instant, as for a container.
    if (action === 'DELETE' && !children.length) for (const [child, since] of now) if (since < time) now.delete(child);
    for (const child of children) {
      ever.add(child);
      if (action === 'ADD') now.set(child, time);
      else if (!now.delete(child)) missing.push(child);
    }
    return missing;
  }
  const entries = scope => [...map].filter(([, { ever }]) => scope.some(id => ever.has(id)))
    .map(([, { written, now }]) => ({ parent: written, members: [...now.keys()].sort() })).sort((a, b) => compareText(a.parent, b.parent));
  return { apply, entries };
}

// Snapshot the ancestor graph once per scan. Parents can be unscanned.
// Count paths over a DAG without materializing exponentially many routes.
function explain(reading, items, observed, time, arriving) {
  const nodes = new Set(items), edges = [], conflicts = [], pending = new Map(), below = new Map();
  for (const child of nodes) {
    const live = (reading.holding.get(child) || []).filter(m => m.kind === 'packed' && (arriving ? wasInside(reading, m, time) : present(m, time)))
      .sort((a, b) => compareText(a.container, b.container));
    if (live.length > 1) conflicts.push({ child, parents: live.map(m => m.container) });
    pending.set(child, live.length);
    for (const m of live) {
      nodes.add(m.container);
      push(below, m.container, child);
      edges.push({ parent: m.container, child, eventID: m.addedBy });
    }
  }
  const ready = [...nodes].filter(id => pending.get(id) === 0);
  const paths = new Map();
  for (const id of ready) {
    const n = (paths.get(id) || 0) + Number(observed.has(id));
    paths.set(id, n);
    for (const child of below.get(id) || []) {
      // Saturate before losing precision. Never report a rounded path count.
      paths.set(child, Math.min(Number.MAX_SAFE_INTEGER + 1, (paths.get(child) || 0) + n));
      pending.set(child, pending.get(child) - 1);
      if (!pending.get(child)) ready.push(child);
    }
  }
  return {
    cyclic: ready.length !== nodes.size,
    conflicts: conflicts.sort((a, b) => compareText(a.child, b.child)),
    edges: edges.sort((a, b) => compareText(a.child, b.child) || compareText(a.parent, b.parent)),
    routes: items.map(id => ({ id, scannedPaths: pending.get(id) || !Number.isSafeInteger(paths.get(id))
      ? null : paths.get(id) })),
  };
}

// Review only evidence touching this root, a contributing transformation,
// or a container holding a related object at the event in question.
// The diagnostic pass never mutates the effective packing graph.
function recordReview(h, until, scope, reading, processes) {
  const absent = h.absentOriginals;
  const hidden = h.asOf?.recordTime ? h.bitemporal.ignored.filter(x => x.reason !== 'AFTER_EVENT_TIME') : [];
  if (!absent.length && !hidden.length) return { alerts: [], history: h, unknown: 0, later: 0 };
  const known = new Set(scope);
  const declarations = new Map(h.raw.filter(e => e.errorDeclaration).map(e => [e.eventID, e]));
  const related = new Map();
  // Tie order matches the main trace. A missing clear inspects membership
  // after same-time ADDs and before same-time removals.
  const inside = (m, time, ev) => (ev.action === 'ADD' ? m.from < time : m.from <= time) &&
    (m.to === null || (ev.action === 'ADD' || ev.action === 'DELETE' || ev.type === 'TransformationEvent' ? m.to >= time : m.to > time));
  const touches = (id, time, ev) => {
    const queue = [id], seen = new Set(queue);
    for (const at of queue) {
      if (known.has(at)) return true;
      for (const m of reading.inside.get(at) || []) {
        if (seen.has(m.member) || !inside(m, time, ev)) continue;
        seen.add(m.member);
        queue.push(m.member);
      }
    }
    return false;
  };
  for (const id of new Set([...absent, ...hidden.map(x => x.eventID)])) {
    const e = declarations.get(id) || excludedAtCutoff(h, id);
    // A rehydrated fold has no private index. Retain a conservative warning.
    if (!e) { related.set(id, null); continue; }
    const time = instant(e.eventTime);
    if (until !== null && time > until) continue;
    const targets = ['epc', 'input', 'output', 'child'].flatMap(role => things(e, role)).map(x => x.key);
    // A named unrelated child does not affect a previous shipment on the same pallet.
    if (e.parentID && (!targets.length || known.has(keyOf(e.parentID)))) targets.push(keyOf(e.parentID));
    if ((e.transformationID && processes.has(processID(e))) || targets.some(x => touches(x, time, e))) related.set(id, e);
  }
  const alerts = [], counts = new Map();
  const missing = absent.filter(id => related.has(id));
  if (missing.length) alerts.push({ reason: 'MISSING_ORIGINALS', ids: missing });
  const ignored = hidden.filter(x => related.has(x.eventID) && !declarations.has(x.eventID));
  const unknown = ignored.filter(x => x.reason === 'UNKNOWN_RECORD_TIME');
  for (const { eventID } of unknown) {
    const e = related.get(eventID);
    const impacts = new Set();
    if (e) {
      if (e.type === 'TransformationEvent') impacts.add('lineage');
      if (e.type === 'AggregationEvent' && e.action !== 'OBSERVE') impacts.add('packing');
      if (e.type === 'AssociationEvent') impacts.add('associations');
      if (e.type === 'TransactionEvent') impacts.add('transactions');
      if (e.persistentDisposition) impacts.add('disposition');
      if (LEAVES.has(step(e)) || step(e) === 'void_shipping') impacts.add('shipping');
      if (ARRIVES.has(step(e))) impacts.add('receiving');
    }
    if (!impacts.size) impacts.add(e ? 'observation' : 'scope_unavailable');
    for (const impact of impacts) counts.set(impact, (counts.get(impact) || 0) + 1);
  }
  for (const impact of [...counts.keys()].sort()) {
    alerts.push({ reason: 'UNKNOWN_RECORD_TIME', impact, count: counts.get(impact) });
  }
  const history = { ...h, absentOriginals: missing };
  if (h.bitemporal) history.bitemporal = { ...h.bitemporal, ignored, unknownRecordTime: unknown,
    absentOriginalDetails: h.bitemporal.absentOriginalDetails.filter(x => related.has(x.eventID)) };
  return { alerts, history, unknown: unknown.length, later: ignored.filter(x => x.reason === 'NOT_YET_RECORDED').length };
}

const plain = ev => ev.type === 'ObjectEvent' && ev.action === 'OBSERVE';

function trace(h, root, at, options = {}) {
  uri(root, 'root');
  check(!h.unresolved.length, 'correctiveEventIDs', 'include the missing corrective events before a recall');
  check([undefined, 'extra', 'total'].includes(options.inputAmount), 'inputAmount', 'extra or total');
  const until = at === undefined ? null : instant(at, 'at');
  const asked = root;
  root = keyOf(expand(root, h.context?.[1])); // the documents may declare its prefix
  const alerts = [], notices = [];
  const prints = new Map();
  const print = ev => { if (!prints.has(ev)) prints.set(ev, contentKey(ev)); return prints.get(ev); };
  const tie = (a, b) => (options.contentKeyOrder === true ? compareText(print(a), print(b)) : 0) || byTime(a, b);
  // At a tie, apply adds, then transformations, then removals, then scans. What
  // is in a container at a tie is settled in joins.cjs, for all reports alike.
  const priority = ({ ev, kind }) => (kind === 'void_shipping' ? 4 : ev.type === 'TransformationEvent' ? 1
    : ev.action === 'ADD' ? 0 : ev.action === 'DELETE' ? 2 : 3);
  const events = h.effective.map(ev => ({ ev, time: instant(ev.eventTime), kind: step(ev) }))
    .filter(x => until === null || x.time <= until)
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : priority(a) - priority(b) || tie(a.ev, b.ev)));
  const packing = packingReview(options);
  const reading = read(h.effective, { until, tie, inputAmount: options.inputAmount, packing });
  const { processes, lots: lotSerials, lotOf, siteOf, lostSite, placesOf } = reading;
  // Can this be one site? Also when a place is missing or cannot be read.
  const oneSite = (a, b) => a === b || lostSite(a) || lostSite(b);
  // An input in a later part of the same transformation can have contributed
  // to a previously recorded output. Report this as a candidate for review.
  const { since, from: affectedFrom, before } = follow(reading, root);
  const affected = id => since.has(id);
  const notYet = (id, time) => time < affectedFrom.get(id); // before it came back for rework

  const makes = new Map(), born = new Map(), uses = new Map(), usedLoads = new Map(), spentAt = new Map(), pours = new Map(), otherUses = new Map(), processOf = new Map(), brought = new Map(), statedIn = new Map();
  for (const p of processes.values()) {
    for (const e of p.events) processOf.set(e.eventID, p);
    for (const x of p.outputs) push(makes, x.key, x);
    // What went into a process that was written down late was there before it.
    for (const x of p.outputs) if (!p.late.has(x.key)) push(born, x.key, x);
    if (!affected(p)) for (const x of p.inputs) push(otherUses, x.key, x);
    for (const x of p.inputs) push(statedIn, x.eventID, x);
    for (const x of [...p.inputs, ...p.contents]) push(uses, x.key, x);
    const back = new Set(p.outputs.map(x => x.key));
    for (const x of p.contents) {
      push(brought, x.eventID, x);
      if (x.left) continue; // it is still in there
      usedLoads.set(x.membership, x.time);
      if (!back.has(x.key)) push(spentAt, x.membership, x.time);
      push(pours, x.membership, x);
    }
  }
  const exists = (id, time) => !notYet(id, time) && (id === root || !born.has(id) || born.get(id).some(x => x.time <= time));
  const ends = new Map(), endedLots = new Map(); // the document says that the thing ceased to exist
  for (const { ev, time, kind } of events) {
    if (ev.type !== 'ObjectEvent' || ev.action !== 'DELETE' || LEAVES.has(kind) || ARRIVES.has(kind)) continue;
    const all = things(ev, 'epc'), how = { time, eventID: ev.eventID, scrapped: scraps(ev), sold: OTHER_WAYS_OUT.has(kind), told: new Set(all.filter(x => !x.serial).map(x => x.key)) };
    for (const x of all) {
      if (x.serial) push(ends, x.key, how);
      else if (!how.sold) push(endedLots, x.key, { ...how, kind, quantity: x.quantity, uom: x.uom });
    }
  }
  // Used up in a process, or ended, and not made again since.
  function gone(id, time = null) {
    const last = [...(uses.get(id) || []), ...(ends.get(id) || [])].filter(x => time === null || x.time <= time)
      .reduce((n, x) => (n === null || x.time > n ? x.time : n), null);
    return last !== null && !(makes.get(id) || []).some(x => x.time >= last && (time === null || x.time <= time));
  }

  // Affected things per trade item, for amounts that do not say which lot.
  const byItem = new Map(), lotItems = new Map(), amounted = new Set();
  for (const { ev } of events) {
    for (const role of ['epc', 'child', 'input', 'output']) for (const x of things(ev, role)) if (!x.serial) amounted.add(x.key);
  }
  if (describe(root).level === 'lot') amounted.add(root);
  for (const id of since.keys()) {
    const item = typeof id === 'string' && describe(id).item;
    if (!item || item === id) continue;
    push(byItem, item, id);
    if (amounted.has(id)) push(lotItems, item, id);
  }
  // An amount of a lot, or of a trade item without its lot, may include
  // affected things. Nobody can tell from the amount alone.
  function mayInclude(id) {
    if (affected(id)) return [];
    const { level, item } = describe(id);
    if (level === 'lot') return [...(lotSerials.get(id)?.keys() || [])].filter(affected);
    return level === 'class' && item === id ? byItem.get(id) || [] : [];
  }
  // A lot that no process on record made may also be the lot of affected
  // serials for which the documents name none.
  const bare = new Map();
  function lotless(id) {
    const { level, item } = describe(id);
    if (level !== 'lot' || affected(id) || makes.has(id)) return [];
    if (!bare.has(item)) bare.set(item, (byItem.get(item) || []).filter(x => !amounted.has(x) && !lotOf.has(x)));
    return bare.get(item);
  }
  const ownOrigin = id => makes.has(id) || [...(lotOf.get(id) || [])].some(lot => makes.has(lot));
  const noLot = (id, open) => !affected(id) && !amounted.has(id) && !lotOf.has(id) && !makes.has(id) && (lotItems.get(describe(id).item) || []).some(open);
  // Affected goods that are recorded by item only, against a lot or serial of
  // that item. Asked for the whole item, the summary says so once.
  function onlyItem(id, open) {
    const { item } = describe(id);
    return item && item !== id && item !== root && affected(item) && !affected(id) && !ownOrigin(id) && open(item);
  }

  // Cases by amount. A GTIN that starts with 1 to 8 names a grouping, and the
  // digits after it are those of the item inside. The case is explained when
  // the lot of that item with the same number was made from something else.
  // A lot number alone says less: many plants use the date for every product.
  const inner = id => describe(id).parts[0][1].slice(1, 13), number = id => (describe(id).level === 'lot' ? describe(id).parts[1][1] : null);
  const numbersOf = id => (number(id) !== null ? [number(id)] : [...(lotOf.get(id) || [])].map(number).filter(x => x !== null));
  const kin = new Map(), kinOf = (x, text) => push(kin, text, x);
  for (const id of new Set([...makes.keys(), ...since.keys()])) {
    if (typeof id !== 'string' || !describe(id).item) continue;
    if (affected(id)) kinOf(id, 'item ' + inner(id));
    if (number(id) === null) continue;
    if (affected(id)) kinOf(id, 'lot ' + number(id));
    kinOf(id, 'both ' + inner(id) + ' ' + number(id));
  }
  function caseOf(id, open) {
    const { holds, item } = describe(id);
    if (affected(id) || !item || holds !== 'maybe' || makes.has(id) || reading.inside.has(id)) return null;
    const find = text => kin.get(text) || [], mine = numbersOf(id), twins = mine.flatMap(x => find('both ' + inner(id) + ' ' + x)), rows = new Map();
    const add = (list, why) => { for (const x of [...list].sort()) if (!rows.has(x) && affected(x) && open(x)) rows.set(x, { id: x, why }); };
    add(twins, 'same item inside, same lot number');
    if (twins.length && !rows.size) return { fine: true };
    if (!twins.length) add(find('item ' + inner(id)), 'same item inside');
    const inside = rows.size > 0;
    for (const x of mine) add(find('lot ' + x), 'same lot number');
    const candidates = [...rows.values()];
    return { inside, named: candidates.some(x => x.why !== 'same item inside'), candidates: candidates.slice(0, 3) };
  }
  // The other way round: affected cases of which nobody recorded the inside.
  // When the item in them is used or goes out by itself, somebody opened one.
  const sealed = new Map();
  for (const id of since.keys()) {
    if (typeof id !== 'string' || !describe(id).item) continue;
    if (describe(id).holds === 'maybe' && !reading.inside.has(id)) push(sealed, inner(id), id);
  }
  function opened(eventID, id, word, time) {
    if (!sealed.size) return;
    const { holds, item } = describe(id);
    if (!item || holds !== 'no' || affected(id) || ownOrigin(id)) return;
    const mine = numbersOf(id), cases = (sealed.get(inner(id)) || []).filter(x => bornAt(x) !== null && bornAt(x) <= time);
    let found = cases.filter(x => numbersOf(x).some(y => mine.includes(y)));
    const named = found.length > 0;
    // Goods with another lot number, or none, may have come in by themselves.
    if (!named) found = word === 'RECEIPT' || cameIn(id, time) ? [] : cases.filter(x => openAt(x, word, time, eventID));
    if (!found.length) return;
    (word === 'RECEIPT' ? notices : alerts).push({ eventID, id: found.sort()[0], reason: 'NO_KNOWN_CONTENTS', other: id,
      why: named ? 'same item inside, same lot number' : 'same item inside' });
  }
  // What was known about the inside of a container, and whether not knowing it
  // matters. A logistic unit always holds something. Other things only count
  // when the documents use them as a container or their identifier says so.
  const gapped = new Set(reading.gaps.map(g => g.container)), elsewhere = new Set();
  for (const { ev, kind } of events) {
    if (['ObjectEvent', 'TransactionEvent'].includes(ev.type) && (kind === null || !TERMS.BizStep.includes(kind) ||
      LEAVES.has(kind) || ARRIVES.has(kind) || BEFORE_LEAVING.has(kind) || kind === 'void_shipping')) continue;
    if (ev.parentID) elsewhere.add(keyOf(ev.parentID));
    for (const role of ['epc', 'child', 'input', 'output']) for (const x of things(ev, role)) elsewhere.add(x.key);
  }
  // A crate that was washed, or that went through a process with the goods in it, was not made there.
  const washed = x => { const p = processOf.get(x.eventID); return p.back.has(x.key) || p.late.has(x.key); };
  let byName = null;
  const likeBox = id => (byName ||= containerByName({ parents: events.filter(({ ev }) => ev.type === 'AggregationEvent' && ev.parentID).map(({ ev }) => keyOf(ev.parentID)),
    goods: [...since.keys()].filter(x => typeof x === 'string' && !(x !== root && carrier(reading, x) && makes.get(x)?.every(washed))),
    made: x => makes.has(x) && !makes.get(x).every(washed) }))(id);
  const onPallet = underGoods(reading, likeBox), packedIn = id => (reading.inside.get(id) || []).some(m => m.kind === 'packed');
  function unseen(id, time, { nested = false, input = false, arriving = false } = {}) {
    const { holds, scheme, item } = describe(id);
    if (holds === 'no' || affected(id)) return null;
    const crate = scheme === 'grai' || likeBox(id);
    // A logger on a pallet says nothing about what the pallet holds.
    const all = (reading.inside.get(id) || []).filter(m => m.kind === 'packed' || !(crate || holds === 'always'));
    const now = all.filter(m => (input ? m.from <= time && (m.to === null || m.to >= time) : arriving ? wasInside(reading, m, time) : present(m, time)));
    if (now.some(m => m.kind === 'packed') || (holds !== 'always' && now.length)) return null;
    const used = all.length > 0 || gapped.has(id);
    if (!now.length && !gapped.has(id) && all.some(m => m.from <= time) && (holds !== 'always' || arriving)) return 'empty';
    if (holds === 'always' || used) return 'unknown';
    if (nested) return crate && !onPallet(id, time) ? 'unknown' : null;
    if (input) return crate ? 'unknown' : null;
    if (crate) return 'unknown';
    // Goods get numbers of the company too, and those are named before they leave.
    return (item ? makes.has(id) : elsewhere.has(id)) ? null : 'unknown';
  }

  // What is in sight when these things are scanned: themselves and, through any
  // depth, what was packed in them or attached to them at that moment. An
  // arriving container shows what was in it until then, and `either` all that
  // was in it before or after what happened at that very moment. A packing event
  // puts the amounts that it names into a container itself.
  function look(items, amounts, time, { arriving = false, either = false, packs = false, sample = null } = {}) {
    const observed = new Set(items), inferred = new Map(), lots = [], early = new Set(), counted = new Set(), loadOf = new Map();
    const nested = new Set(), vague = new Set(), past = new Set();
    const hit = id => {
      if (!affected(id)) return false;
      if (notYet(id, time)) { past.add(id); return false; }
      if (exists(id, time)) return true;
      early.add(id);
      return false;
    };
    const direct = [...observed].filter(hit).sort();
    for (const q of amounts) {
      if (hit(q.key)) lots.push({ ...amountOf(q.key, q.quantity, q.uom) });
      else if (!affected(q.key)) vague.add(q.key);
    }
    // Cases without serial numbers are named with an amount and hold something too.
    for (const container of [...new Set([...observed, ...amounts.map(q => q.key).filter(id => reading.inside.has(id))])].sort()) {
      const from = new Map([[container, null]]), queue = [container];
      const route = id => { const path = []; for (let m = from.get(id); m; m = from.get(m.container)) path.unshift(m); return path; };
      for (const holder of queue) {
        const inside = (reading.inside.get(holder) || []).filter(m => (either ? m.from <= time && (m.to === null || m.to >= time)
          : arriving ? wasInside(reading, m, time) : present(m, sample ? sample(m) : time)))
          .sort((a, b) => compareText(a.member, b.member));
        for (const m of inside) {
          if (!m.serial) {
            if (reading.inside.has(m.member) && !from.has(m.member)) { from.set(m.member, m); queue.push(m.member); }
            if (counted.has(m)) continue;
            const when = sample ? sample(m) : time;
            if (amountAt(m, when, arriving || either)?.ended) { if (!affected(m.member)) vague.add(m.member); continue; }
            counted.add(m);
            if (!hit(m.member)) { if (!affected(m.member)) vague.add(m.member); continue; }
            const path = route(holder), adds = m.amounts.filter(x => x.time <= time && !x.used).map(x => x.eventID);
            lots.push({ ...amountOf(m.member, quantityAt(m, when, arriving || either), m.uom), inferred: true, container,
              packingEvents: [...path.map(x => x.addedBy), ...new Set(adds)],
              ...([...path, m].some(x => x.kind === 'attached') ? { kind: 'attached' } : {}) });
            loadOf.set(lots.at(-1), m);
            continue;
          }
          if (from.has(m.member)) continue;
          from.set(m.member, m);
          queue.push(m.member);
          if (observed.has(m.member)) continue;
          nested.add(m.member);
          if (inferred.has(m.member) || !hit(m.member)) continue;
          const path = route(m.member);
          inferred.set(m.member, { id: m.member, container, packingEvents: path.map(x => x.addedBy),
            ...(path.some(x => x.kind === 'attached') ? { kind: 'attached' } : {}) });
        }
      }
    }
    // An event may name both a container and the amount inside it.
    const twice = [];
    for (const id of new Set(lots.filter(q => !q.inferred).map(q => q.epcClass))) {
      const stated = lots.filter(q => q.epcClass === id && !q.inferred), found = lots.filter(q => q.epcClass === id && q.inferred);
      if (!found.length) continue;
      const total = all => (all.some(q => q.quantity === undefined) ? null
        : JSON.stringify(perUnit(all.map(q => ({ quantity: q.quantity, uom: q.uom ?? null })))));
      const same = total(stated) !== null && total(stated) === total(found);
      // What an event itself puts into a container is part of the load in it.
      if (!packs) twice.push({ id, same });
      if (same && !packs && stated.length + found.length === 2) loadOf.set(stated[0], loadOf.get(found[0]));
      if (same || packs) for (const q of packs ? stated : found) lots.splice(lots.indexOf(q), 1);
    }
    return { direct, inferred: [...inferred.values()], affected: [...direct, ...inferred.keys()].sort(), lots,
      early: [...early], past: [...past], counted, loadOf, nested, vague: [...vague], twice };
  }

  // Everything that one event names, whatever its type. An unpacking event that
  // lists nothing means all that was inside.
  function named(ev) {
    let list = ev.type === 'TransformationEvent' ? [...things(ev, 'input'), ...things(ev, 'output')]
      : things(ev, ev.type === 'ObjectEvent' || ev.type === 'TransactionEvent' ? 'epc' : 'child');
    if (!list.length && ev.action === 'DELETE' && ev.parentID) {
      list = (reading.inside.get(keyOf(ev.parentID)) || []).filter(m => m.removedBy === ev.eventID).map(m => ({ ...m, key: m.member }));
    }
    const items = list.filter(x => x.serial).map(x => x.key);
    if (ev.parentID) items.unshift(keyOf(ev.parentID));
    return { items: [...new Set(items)], amounts: list.filter(x => !x.serial) };
  }

  const status = new Map(), transactions = ledger(), scans = [], voided = [], voidedAt = new Map();
  const outward = new Map(), arrivals = new Map(); // key -> scans that name it
  const steps = new Map(), foreign = new Map(), prepared = [], stepless = [], hints = [], others = [], withdrawn = [], passing = new Map();
  const touched = view => view.affected.length > 0 || view.lots.length > 0;
  let openSince, firstSeen = null, accounts = null, resting = null; // see hides()
  const outside = new Map(), seenAt = new Map(); // serials that had left, and where else they were seen
  // Loads of which a record says how much they are in all, and when. Then nobody
  // has to ask whether the pieces beside a crate are those in it.
  const settled = new Map(), settle = (m, time) => push(settled, m, time);
  // Containers that came out of a process beside a lot, where they were sold or destroyed with their pallet, and where they were seen.
  const beside = new Map(), goneWith = new Map(), sightings = new Map();
  for (const list of reading.unpacked.values()) for (const x of list) push(beside, x.container, x);
  for (const p of processes.values()) for (const x of p.contents) if (x.stated || x.returned) settle(x.membership, x.returned || x.time);
  const unsure = [], odd = [], undone = [], taken = new Set(reading.memberships.filter(m => m.to !== null && !usedLoads.has(m)).map(m => m.to));
  const idsOf = view => [...view.affected, ...view.lots.map(q => q.epcClass)];

  function scanOf(s) {
    const { ev, view } = s;
    const support = explain(reading, view.affected, new Set([...s.items, ...s.amounts.map(q => q.key)]), s.time, !s.leaving);
    return { support, scan: { eventID: ev.eventID, eventTime: ev.eventTime, bizStep: s.kind,
      ...(plain(ev) ? {} : { eventType: ev.type, action: ev.action }), readPoint: ev.readPoint?.id ?? null,
      // Who got it, in the words of the event: the first question of a recall.
      ...Object.fromEntries(['destinationList', 'bizTransactionList'].filter(k => ev[k]?.length).map(k => [k, ev[k]])),
      scanned: s.items, direct: view.direct, inferred: view.inferred, affected: view.affected, lots: view.lots,
      ...(s.voidedBy.length ? { voidedBy: s.voidedBy } : {}),
      ...(options.disclosure === true || options.packingEvidence === true || support.cyclic || support.conflicts.length
        ? { packingEvidence: support } : {}) } };
  }

  // Cancel a prior scan, or some of what it named, only when there is exactly
  // one scan that the declaration can mean. Never guess.
  function cancel(ev, time, items, amounts) {
    const names = amounts.length ? amounts.map(q => q.key) : items;
    let found = names.map(id => outward.get(id) || []);
    if (amounts.length && !items.length && found[0].length > 1) {
      // A lot leaves in several shipments. The one that states the very same
      // amounts is meant; between two such, the totals are the same.
      const text = list => JSON.stringify(list.map(q => [q.key, q.quantity, q.uom]).sort());
      const twin = amounts.every(q => q.quantity !== null) && found[0].findLast(s => !s.items.length && s.time < time && text(s.amounts) === text(amounts));
      if (twin) found = names.map(() => [twin]);
    }
    const prior = found[0]?.[0];
    const single = plain(ev) && names.length > 0 && !(items.length && amounts.length) && prior && plain(prior.ev) &&
      prior.time < time && found.every(all => all.length === 1 && all[0] === prior) &&
      !names.some(id => (arrivals.get(id) || []).some(s => s.time >= prior.time));
    const rest = { items: [], amounts: [] };
    let sure = single && (amounts.length ? !prior.items.length : !prior.amounts.length);
    if (sure && amounts.length) {
      for (const q of prior.amounts) {
        const off = amounts.filter(x => x.key === q.key);
        if (!off.length) { rest.amounts.push(q); continue; }
        if (off.length > 1 || prior.amounts.filter(x => x.key === q.key).length > 1 || off[0].quantity === null ||
          q.quantity === null || off[0].uom !== q.uom || off[0].quantity > q.quantity) { sure = false; break; }
        const left = Number(addUp([q.quantity, -off[0].quantity]));
        if (left) rest.amounts.push({ ...q, quantity: left });
      }
    } else if (sure) {
      rest.items = prior.items.filter(id => !names.includes(id));
      if (rest.items.length) {
        // Part of a shipment: what is cancelled must be the same as what was
        // scanned, and must not be on its way inside something that stays.
        const now = names.map(id => insideText(id, time)), then = names.map(id => insideText(id, prior.time));
        const off = new Set([...names, ...names.flatMap(id => [...look([id], [], prior.time).nested])]);
        sure = now.every((x, i) => x === then[i]) &&
          ![...rest.items, ...look(rest.items, [], prior.time).nested].some(id => off.has(id));
      }
    }
    if (!sure) {
      const matters = touched(look(items, amounts, time)) || amounts.some(q => mayInclude(q.key).length) ||
        found.some((all, i) => all.some(({ view }) => view.direct.includes(names[i]) || view.inferred.some(x => x.container === names[i]) ||
          view.lots.some(q => q.epcClass === names[i] || q.container === names[i])));
      if (matters) alerts.push({ eventID: ev.eventID, reason: 'REVIEW_VOID_SHIPPING', ids: names.slice(0, EXAMPLES) });
      return;
    }
    const was = scanOf(prior).scan, whole = !rest.items.length && !rest.amounts.length, { lots, loadOf } = prior.view;
    Object.assign(prior, rest, { view: look(rest.items, rest.amounts, prior.time) });
    prior.voidedBy.push(ev.eventID);
    for (const id of names) if (!rest.amounts.some(q => q.key === id)) outward.set(id, outward.get(id).filter(s => s !== prior));
    const cancelled = was.affected.filter(id => !prior.view.affected.includes(id));
    const less = amounts.filter(q => affected(q.key)).map(q => amountOf(q.key, q.quantity, q.uom));
    if (whole) less.push(...was.lots.filter(q => q.inferred));
    else less.push(...was.lots.filter(q => q.inferred && names.includes(q.container)));
    if (!cancelled.length && !less.length) return;
    undone.push({ eventID: ev.eventID, time, prior, cancelled, lines: lots.filter(q => whole || names.includes(q.inferred ? q.container : q.epcClass))
      .map(q => ({ id: q.epcClass, quantity: q.quantity ?? null, uom: q.uom ?? null, scan: prior, load: loadOf.get(q) ?? null })) });
    voided.push({ eventID: ev.eventID, prior: was, cancelled, ...(less.length ? { cancelledLots: less } : {}), ...(whole ? {} : { partial: true }) });
    for (const id of [...cancelled, ...less.map(q => q.epcClass)]) voidedAt.set(id, time);
  }
  // The contents of a container as one text, to compare two moments.
  function insideText(id, time) {
    const seen = new Set([id]), lines = [];
    for (const holder of seen) {
      for (const m of reading.inside.get(holder) || []) {
        if (!present(m, time)) continue;
        lines.push(holder + ' ' + m.kind + ' ' + m.member + ' ' + (m.serial ? '' : quantityAt(m, time) + ' ' + m.uom));
        seen.add(m.member);
      }
    }
    return lines.sort().join('\n');
  }

  // Signs that goods left although no step says so.
  function sign(ev, kind) {
    if (kind === 'transporting') return kind;
    if (ev.disposition && name('Disp', ev.disposition) === 'in_transit') return 'in_transit';
    return kind === null ? transfer(ev) : null;
  }
  function transfer(ev) {
    if (ev.sourceList || ev.destinationList) return 'source or destination';
    return ev.bizTransactionList?.some(x => x.type && name('BTT', x.type) === 'desadv') ? 'despatch advice' : null;
  }

  // Every event that shows an affected thing, itself or through its container,
  // and where that was. What a process took with a container was there as well.
  // What was sold or destroyed of an amount says nothing about the rest.
  const spots = new Map(), boxAt = new Map(), takenAt = new Map();
  function spot(ev, time, kind, view) {
    const { eventID } = ev, object = ev.type === 'ObjectEvent', process = ev.type === 'TransformationEvent' ? processOf.get(eventID) : null, places = placesOf(eventID);
    const load = process && brought.get(eventID) || [], into = process && [...statedIn.get(eventID) || [], ...load], out = process && things(ev, 'output'), makes = new Set(out?.map(x => x.key));
    const x = { eventID, time, kind, places, process, into, out, makes, lots: view.lots, ended: scraps(ev), adds: NUMBERED.has(kind) || (object && ev.action === 'ADD') };
    for (const id of new Set([...idsOf(view), ...load.map(y => y.key).filter(id => affected(id) && exists(id, time))])) {
      if (amounted.has(id) && (x.ended || OTHER_WAYS_OUT.has(kind) || (object && ev.action === 'DELETE'))) continue;
      push(spots, id, x);
      if (process && places.length && !makes.has(id) && (id === root || lotOf.get(id)?.has(root))) takenAt.set(places.join(' '), places);
    }
    // Seen before it was made: the making was written down later.
    if (!x.adds) for (const id of view.early) push(spots, id, { ...x, early: true });
  }

  // A product that came back was scanned and used before that, and was fine then.
  const earlier = (eventID, id) => { if (!carrier(reading, id)) notices.push({ eventID, id, reason: 'EARLIER_THAN_REWORK' }); };

  for (const { ev, time, kind } of events) {
    const { type, eventID, action } = ev, { items, amounts } = named(ev);
    if (type === 'TransactionEvent') {
      const children = [...new Set([...items, ...amounts.map(q => q.key)])];
      for (const { bizTransaction } of ev.bizTransactionList) {
        for (const id of transactions.apply(bizTransaction, action, children, time)) {
          if (affected(id) || before.has(id)) alerts.push({ eventID, reason: 'UNMATCHED_DELETE', id, transaction: bizTransaction });
        }
      }
    }
    if (ev.persistentDisposition) {
      for (const { key } of things(ev, type === 'TransformationEvent' ? 'output' : 'epc')) {
        if (!status.has(key)) status.set(key, new Map());
        for (const x of ev.persistentDisposition.set || []) status.get(key).set(name('Disp', x), eventID);
        for (const x of ev.persistentDisposition.unset || []) status.get(key).delete(name('Disp', x));
      }
    }
    if (kind === 'void_shipping') { cancel(ev, time, items, amounts); continue; }
    const leaving = LEAVES.has(kind), arriving = ARRIVES.has(kind);
    const standard = kind === null || (kind !== 'other' && TERMS.BizStep.includes(kind));
    const whole = ['ObjectEvent', 'TransactionEvent', 'TransformationEvent'].includes(type) || leaving || arriving ||
      !standard || BEFORE_LEAVING.has(kind) || sign(ev, kind) !== null;
    // Packing one more thing says nothing new about what is already inside.
    const packs = action === 'ADD' && ['AggregationEvent', 'AssociationEvent'].includes(type);
    const view = look(whole || affected(items[0]) ? items : items.slice(ev.parentID ? 1 : 0), amounts, time, { arriving, packs });
    for (const { id, same } of view.twice) if (same) for (const m of view.counted) if (m.member === id) settle(m, time);
    if (beside.size) for (const id of new Set([...items, ...view.nested])) if (beside.has(id)) push(sightings, id, { time, site: siteOf(eventID) });
    if (touched(view)) {
      if (!steps.has(kind)) steps.set(kind, { things: new Set(), lots: new Set() });
      for (const id of view.affected) steps.get(kind).things.add(id);
      for (const q of view.lots) steps.get(kind).lots.add(q.epcClass);
      if (!standard) push(foreign, kind, eventID);
      // A process or a first scan makes things, and packing on its own moves nothing.
      const maybe = !standard && (type === 'TransactionEvent' || (type === 'ObjectEvent' ? action !== 'ADD' : type !== 'TransformationEvent' && (sign(ev, kind) || transfer(ev))));
      const mark = (list, more) => {
        for (const id of view.affected) list.push({ id, eventID, time, ...more });
        for (const q of view.lots) {
          list.push({ id: q.epcClass, eventID, time, ...more, lot: { quantity: q.quantity ?? null, uom: q.uom ?? null, load: view.loadOf.get(q) } });
        }
      };
      if (BEFORE_LEAVING.has(kind)) mark(prepared, { bizStep: kind });
      if (maybe) mark(odd, { bizStep: kind });
      if (OTHER_WAYS_OUT.has(kind)) {
        mark(others, { bizStep: kind });
        // Not when the container had left before: then its load is counted there.
        const sent = id => [...view.counted].filter(m => m.member === id).every(m => scans.some(s => s.leaving && s.view.counted.has(m)));
        for (const { id, same } of view.twice) if (!same && !sent(id)) alerts.push({ eventID, id, reason: 'LOT_AMOUNT_UNCERTAIN' });
      }
      for (const id of leaving || OTHER_WAYS_OUT.has(kind) || AT_HAND.has(kind) ? view.affected : []) {
        if (type === 'TransformationEvent' && processOf.get(eventID).late.has(id)) continue; // written down late
        const last = seenAt.get(id)?.at(-1), way = AT_HAND.has(kind) ? 'here' : 'other';
        if (way === 'here' && (!outside.has(id) || (last?.way === way && last.time > outside.get(id) && siteOf(last.eventID) === siteOf(eventID)))) continue;
        if (way !== 'here') outside.set(id, time);
        if (!leaving) push(seenAt, id, { eventID, time, kind, way });
      }
      const why = !leaving && !arriving && !BEFORE_LEAVING.has(kind) && type !== 'TransformationEvent' && sign(ev, kind);
      if (why) mark(hints, { sign: why });
      else if (kind === null && type === 'ObjectEvent' && action !== 'ADD') mark(stepless, {});
    }
    if (beside.size && OTHER_WAYS_OUT.has(kind) && type !== 'TransformationEvent') {
      for (const id of new Set([...items, ...view.nested])) if (beside.has(id)) push(goneWith, id, { eventID, time, told: new Set(amounts.map(q => q.key)), on: !items.includes(id) });
    }
    if (type !== 'TransactionEvent') { // an order can be written anywhere
      spot(ev, time, kind, view);
      // Packing shows where the container is, and with it what was in it before.
      const box = !whole && ev.parentID && !affected(items[0]) ? items[0] : null, place = placesOf(eventID).join(' ');
      const rest = box && boxAt.get(box) !== place ? look([box], [], time) : null;
      if (rest) spot(ev, time, kind, rest);
      for (const id of [...items, ...view.nested, ...(rest?.nested || [])]) if (reading.inside.has(id)) boxAt.set(id, place);
    }
    if (OTHER_WAYS_OUT.has(kind)) for (const id of view.past) earlier(eventID, id);
    if (!leaving && !arriving && ['ObjectEvent', 'TransactionEvent'].includes(type) && action !== 'ADD' &&
      (kind === null || !standard || BEFORE_LEAVING.has(kind) || OTHER_WAYS_OUT.has(kind) || sign(ev, kind))) {
      const shown = new Set(idsOf(view)); // one for all: a truck can hold very many pallets
      for (const id of [...items, ...view.nested]) push(passing, id, { eventID, time, bizStep: kind, view, shown });
    }
    // Taken out at the very moment at which the container may have left.
    if (!arriving && taken.has(time) && (leaving || (['ObjectEvent', 'TransactionEvent'].includes(type) &&
      (kind === null || !standard || BEFORE_LEAVING.has(kind) || sign(ev, kind))))) unsure.push({ eventID, time, view, was: look(items, amounts, time, { either: true }) });
    if (!leaving && !arriving) continue;
    // A process has two sides, and taking goods out of an order says that they
    // did not go with it. Neither can be read as a movement of what it names.
    if (type === 'TransformationEvent' || (type === 'TransactionEvent' && action === 'DELETE')) {
      if (touched(view) || view.early.length || view.vague.some(id => mayInclude(id).length)) {
        alerts.push({ eventID, reason: 'UNSUPPORTED_SHIPMENT_OBSERVATION', bizStep: kind, eventType: type, ids: idsOf(view).slice(0, EXAMPLES) });
      }
      continue;
    }
    const scan = { ev, eventID, time, kind, leaving, items, amounts, view, first: view, voidedBy: [] };
    scans.push(scan);
    for (const id of new Set([...items, ...amounts.map(q => q.key)])) push(leaving ? outward : arrivals, id, scan);
  }

  // A departure that was declared not to have happened answers the loading
  // before it in the same way as a void does.
  const kept = new Set(h.effective.map(e => e.eventID));
  for (const e of h.raw) {
    const reason = e.errorDeclaration?.reason, time = instant(e.eventTime);
    if (!reason || name('ER', reason) !== 'did_not_occur' || kept.has(e.eventID) || !LEAVES.has(step(e)) || (until !== null && time > until)) continue;
    const { items, amounts } = named(e), view = look(items, amounts, time);
    withdrawn.push({ ev: e, time, leaving: true, first: view });
    for (const id of view.affected) if (!(voidedAt.get(id) > time)) voidedAt.set(id, time);
  }

  // ---- What the remaining scans say, and what they leave open. ----
  const shipments = [], receipts = [], moves = new Map(), shippedLoads = new Map(), receivedLoads = new Map();
  const unsettled = load => load?.twice !== undefined && !settled.has(load);
  const amountsOf = { shipped: new Map(), received: new Map() }, flow = new Map(), trail = new Map(), closed = [];
  for (const s of scans) {
    const { view, eventID, time, leaving } = s;
    if (!s.items.length && !s.amounts.length) continue;
    for (const id of [...s.items, ...view.nested]) if (reading.inside.has(id) || gapped.has(id) || describe(id).holds !== 'no') push(moves, id, s);
    s.shown = new Set(idsOf(view));
    for (const id of view.early) alerts.push({ eventID, id, reason: 'OUTPUT_AFTER_SCAN' });
    for (const id of view.past) earlier(eventID, id);
    for (const id of s.shown) if (since.get(id) > time) alerts.push({ eventID, id, reason: 'LATE_TRANSFORMATION_INPUT' });
    const used = leaving ? time : time - 1n; // it arrives, then it is used
    for (const x of view.inferred) if (gone(x.id, used)) alerts.push({ eventID, id: x.id, reason: 'GONE_BEFORE_SCAN', container: x.container });
    for (const id of view.direct) if (ends.get(id)?.some(x => !x.sold) && gone(id, time)) alerts.push({ eventID, id, reason: 'GONE_BEFORE_SCAN' });
    for (const m of view.counted) {
      if (affected(m.member) && usedLoads.get(m) <= used) alerts.push({ eventID, id: m.member, reason: 'GONE_BEFORE_SCAN', container: m.container });
    }
    // A packing event lists what is in its parent.
    const told = ['AggregationEvent', 'AssociationEvent'].includes(s.ev.type) && s.ev.parentID ? keyOf(s.ev.parentID) : null;
    // A kind of crate that stands in a list of units is asked about like a crate.
    const crates = s.amounts.filter(q => q.single && !describe(q.key).item).map(q => q.key);
    for (const [ids, nested] of [[[...s.items, ...crates], false], [view.nested, true]]) {
      for (const id of ids) {
        if (id === told) continue;
        const why = unseen(id, time, { nested, arriving: !leaving });
        if (why === 'unknown') closed.push({ eventID, time, leaving, id });
        if (why === 'empty' && !nested) notices.push({ eventID, reason: 'EMPTY_CONTAINER_SCANNED', id });
        // A process took an amount of an affected lot from it, perhaps not all.
        const rest = why && leaving && (reading.inside.get(id) || []).findLast(m => m.from <= time);
        if (rest && !rest.serial && usedLoads.has(rest) && affected(rest.member) && !poured(rest)) {
          alerts.push({ eventID, id: rest.member, reason: 'USED_LOT_MAY_REMAIN', container: id });
        }
      }
    }
    for (const q of view.lots) {
      if (q.quantity !== undefined) continue;
      if (q.inferred) alerts.push({ eventID, reason: 'CLASS_MEMBERSHIP_NOT_SERIALIZED', id: q.epcClass, container: q.container });
      else notices.push({ eventID, reason: 'LOT_AMOUNT_NOT_STATED', id: q.epcClass });
    }
    for (const { id, same } of view.twice) {
      (same ? notices : alerts).push({ eventID, id, reason: same ? 'LOT_NAMED_WITH_ITS_CONTAINER' : 'LOT_AMOUNT_UNCERTAIN' });
    }
    if (!touched(view)) continue;
    const { scan, support } = scanOf(s);
    if (options.handover) s.disputedPacking = support.cyclic || support.conflicts.length > 0;
    if (support.cyclic) alerts.push({ eventID, reason: 'PACKING_CYCLE' });
    if (support.conflicts.length) {
      (options.singleParent === true ? alerts : notices)
        .push({ eventID, reason: 'PACKING_PARENT_CONFLICT', count: support.conflicts.length });
    }
    if (!plain(s.ev)) notices.push({ eventID, reason: 'MOVEMENT_ON_OTHER_EVENT', bizStep: s.kind, eventType: s.ev.type, action: s.ev.action });
    (leaving ? shipments : receipts).push(scan);
    const returned = s.ev.disposition !== undefined && name('Disp', s.ev.disposition) === 'returned';
    for (const id of view.affected) push(trail, id, { eventID, time, leaving, returned });
    // The same load in the same container is one amount, however often the
    // container is scanned; what was added since the last scan comes on top.
    // Amounts that a scan states itself are added up. Where it states the load
    // of a container that it also names, the load counts: the next scan of the
    // container knows it again.
    const loads = leaving ? shippedLoads : receivedLoads, total = leaving ? amountsOf.shipped : amountsOf.received;
    const bound = new Set(view.twice.filter(x => x.same).map(x => x.id));
    for (const q of view.lots.filter(x => !x.inferred && !bound.has(x.epcClass))) {
      const line = { quantity: q.quantity ?? null, uom: q.uom ?? null, scan: s, load: null };
      push(total, q.epcClass, line);
      push(flow, q.epcClass, line);
    }
    for (const m of view.counted) {
      if (!affected(m.member) || !exists(m.member, time)) continue;
      const quantity = quantityAt(m, time, !leaving), known = loads.get(m);
      // What was added at the very moment of an arrival is not part of it.
      const until = !leaving && m.amounts.some(x => x.time < time) ? time - 1n : time;
      push(flow, m.member, { quantity, uom: m.uom, scan: s, load: m });
      if (known) {
        const more = quantity === null ? null : added(m, known.until, until);
        known.quantity = known.quantity === null || more === null ? null : Number(addUp([known.quantity, more]));
        known.until = until;
        continue;
      }
      loads.set(m, { quantity, uom: m.uom, scan: s, load: m, until });
      push(total, m.member, loads.get(m));
    }
  }
  // A thing that ended for good is at hand again, by its own number: it did not
  // end, or something else has that number now. Departures and arrivals are above.
  for (const { ev, time, kind } of ends.size ? events : []) {
    const process = ev.type === 'TransformationEvent';
    if (ev.type === 'TransactionEvent' || ev.action === 'DELETE' || destroys(ev) || kind === 'void_shipping' || (!process && (LEAVES.has(kind) || ARRIVES.has(kind)))) continue;
    for (const id of process ? things(ev, 'input').map(x => x.key) : named(ev).items) {
      const end = affected(id) && !notYet(id, time) ? ends.get(id)?.findLast(x => !x.sold && x.time < time) : null;
      if (!end || (makes.get(id) || []).some(x => x.time >= end.time && (process ? x.time < time : x.time <= time))) continue;
      alerts.push({ eventID: ev.eventID, id, reason: 'GONE_BEFORE_SCAN', ended: end.eventID });
    }
  }
  // The container itself was the input of one process, once, and that event did
  // not say that less than its load went in: then all of it did.
  function poured(m) {
    const [x, ...more] = pours.get(m);
    if (more.length || x.again) return false;
    if (x.told || options.inputAmount === 'extra') return true;
    const named = processOf.get(x.eventID).inputs.filter(y => y.key === m.member);
    return !named.length || (x.quantity !== null && !named.some(y => y.quantity === null || y.uom !== x.uom) && perUnit(named)[0].quantity >= x.quantity);
  }
  // What was put on top of a load after one moment and up to another, or up to a process.
  function added(m, from, to, eventID = null) {
    const all = m.amounts.filter(x => x.time <= to), own = all.findIndex(x => x.used && x.eventID === eventID), list = own < 0 ? all : all.slice(0, own), first = list.findIndex(x => x.time > from);
    if (first < 0) return 0;
    if (list.slice(Math.max(0, first - 1)).some(x => x.quantity === null)) return null;
    let more = 0; // what a process took of it, by the amount that it states, is what was put in last
    for (let i = Math.max(1, first); i < list.length; i++) {
      const change = Number(addUp([list[i].quantity, -list[i - 1].quantity]));
      if (change > 0 || list[i].used) more = Math.max(0, Number(addUp([more, change])));
    }
    return more;
  }
  const shipped = new Set(shipments.flatMap(s => s.affected)), received = new Set(receipts.flatMap(s => s.affected));
  const shippedLots = new Set(amountsOf.shipped.keys()), receivedLots = new Set(amountsOf.received.keys());
  const left = id => shipped.has(id) || shippedLots.has(id);

  // What processes made and used of each lot, and what a first scan brought in.
  const made = new Map(), used = new Map(), births = new Map(), books = new Map(), rests = new Map(), doubles = new Map(), otherUnits = new Map();
  for (const p of processes.values()) {
    for (const x of p.outputs) if (!x.serial && affected(x.key)) push(made, x.key, x);
    for (const x of [...p.inputs, ...p.contents]) if (!x.serial && affected(x.key)) push(used, x.key, x);
  }
  for (const { ev, time } of events) {
    if (ev.type !== 'ObjectEvent' || ev.action !== 'ADD') continue;
    for (const x of things(ev, 'epc')) if (!x.serial && affected(x.key)) push(births, x.key, { ...x, time, eventID: ev.eventID });
  }
  for (const [id, list] of births) if (!makes.has(id)) made.set(id, list);
  // Each load once, as it was at its last use: its container can come out of a
  // process and go into the next one. Of cases without serial numbers every use can
  // be another one. An input that states what a container brings is left out.
  const many = x => !x.membership || namesMany(x.membership.container), lastUses = new Map();
  function lastOf(rows) {
    const last = new Map();
    for (const x of rows) if (!x.told && !many(x) && !(last.get(x.membership)?.time > x.time)) last.set(x.membership, x);
    return last;
  }
  function once(rows) {
    const last = lastOf(rows);
    return rows.filter(x => !x.told && (many(x) || last.get(x.membership) === x));
  }
  const usedOnce = (id, fits = () => true) => once((used.get(id) || []).filter(x => !x.again)).filter(fits);
  // An amount of a lot: more of it is at hand than was left when some had ended.
  // Taken off its number and then destroyed is one end, so the steps are not added up.
  const seenAmounts = new Map(); // where such lots are counted, packed or used
  for (const { ev, time, kind } of endedLots.size ? events : []) {
    const process = ev.type === 'TransformationEvent';
    if (ev.type === 'TransactionEvent' || ev.action === 'DELETE' || destroys(ev) || kind === 'void_shipping' || (!process && (LEAVES.has(kind) || ARRIVES.has(kind)))) continue;
    for (const x of process ? things(ev, 'input') : named(ev).amounts) if (endedLots.has(x.key)) push(seenAmounts, x.key, { eventID: ev.eventID, time, x });
  }
  for (const [id, list] of endedLots) {
    const source = made.get(id) || (flow.get(id) || []).filter(q => !q.scan.leaving);
    if (!affected(id) || lotSerials.get(id)?.size || [...source, ...list].some(x => x.quantity === null)) continue;
    // Per unit, what had ended up to each of these records, by the step that says the most.
    const lost = new Map(), sums = perUnit(source);
    for (const { kind, eventID, time, quantity, uom } of list) {
      if (!lost.has(uom)) lost.set(uom, { steps: new Map(), rows: [] });
      const { steps, rows } = lost.get(uom);
      steps.set(kind, addUp([steps.get(kind) ?? 0, quantity]));
      rows.push({ eventID, time, most: Math.max(rows.at(-1)?.most ?? 0, Number(steps.get(kind))) });
    }
    const compare = (eventID, time, { quantity, uom }, more = {}) => {
      const rows = lost.get(uom)?.rows || [], all = sums.find(x => x.uom === uom);
      let from = 0, to = rows.length;
      while (from < to) { const at = (from + to) >> 1; if (rows[at].time < time) from = at + 1; else to = at; }
      if (!from || !all || notYet(id, time)) return;
      const rest = Number(addUp([all.quantity, -rows[from - 1].most]));
      if (quantity === null ? rest <= 0 : quantity > rest) alerts.push({ eventID, id, reason: 'GONE_BEFORE_SCAN', ended: rows[from - 1].eventID, ...more });
    };
    for (const q of flow.get(id) || []) compare(q.scan.eventID, q.scan.time, q, q.load ? { container: q.load.container } : {});
    for (const { eventID, time, x } of seenAmounts.get(id) || []) compare(eventID, time, x);
  }

  // ---- Goods that got away without a shipment, and goods that came back. ----
  // For a serial the last scan counts. A gate right behind a departure belongs
  // to it, and what the till saw is not told again by the door behind it.
  const otherwise = new Map(), cameBack = [], rank = { in: 0, here: 1, other: 2, out: 3 };
  for (const id of new Set([...seenAt.keys(), ...trail.keys()])) {
    const all = [...(seenAt.get(id) || []), ...(trail.get(id) || []).map(x => ({ ...x, way: x.leaving ? 'out' : 'in' }))]
      .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : rank[a.way] - rank[b.way]));
    const at = all.findLastIndex(x => x.way === 'out' || x.way === 'other');
    if (at < 0) continue;
    if (at === all.length - 1) {
      const from = all.findLastIndex(x => x.way !== 'other') + 1, group = all.slice(from);
      const x = group.find(y => SOLD.has(y.kind)) || (all[from - 1]?.way === 'out' ? null : group[0]);
      if (x) otherwise.set(id, { id, eventID: x.eventID, bizStep: x.kind, lot: null });
      continue;
    }
    // Seen again: brought back, or at a place that it had left.
    const places = new Set(all.slice(0, at + 1).filter(x => x.way === 'out').map(x => siteOf(x.eventID)).filter(x => x !== null));
    const x = all.slice(at + 1).find(y => y.returned || SOLD.has(all[at].kind) || places.has(siteOf(y.eventID)));
    if (x) cameBack.push({ id, eventID: x.eventID });
  }
  // For an amount, take away first what a departure shows as well. An amount is
  // added up within one step only: the till and the door see the same goods.
  const perStep = new Map();
  for (const x of others) if (x.lot) push(perStep, x.id, x);
  for (const [id, list] of perStep) {
    const moved = flow.get(id) || [], stops = moved.filter(q => !q.scan.leaving).map(q => q.scan.time), known = new Set(), kinds = new Map();
    const between = (a, b) => stops.some(t => t > minBig(a, b) && t <= maxBig(a, b));
    const own = perUnit(originOf(id)), gone = perUnit([...(amountsOf.shipped.get(id) || []), ...list.map(x => x.lot)]);
    const fits = uom => (own.find(q => q.uom === uom)?.quantity ?? Infinity) >= (gone.find(q => q.uom === uom)?.quantity ?? 0);
    for (const x of list) {
      const same = moved.find(q => q.scan.leaving && !known.has(q) && !between(q.scan.time, x.time) && (x.lot.load && q.load === x.lot.load ? true
        : x.lot.quantity !== null && q.quantity === x.lot.quantity && q.uom === x.lot.uom && (GATES.has(x.bizStep) || (q.scan.time >= x.time && !fits(q.uom)))));
      if (same) known.add(same); else push(kinds, x.bizStep, x);
    }
    let most = null;
    for (const [bizStep, all] of kinds) {
      const [sum, ...more] = perUnit(all.map(x => x.lot)), lot = sum && !more.length ? sum : { quantity: null, uom: null };
      if (!most || lot.quantity > most.lot.quantity) most = { id, eventID: all[0].eventID, bizStep, lot, lines: all };
    }
    if (most) otherwise.set(id, most);
  }

  // The amounts that brought a lot into being, as far as it is affected. What
  // went back into the process that it came out of is taken off again: rework
  // changes an amount only by what was lost in it.
  function originOf(id, leaveOut = () => false) {
    const from = affectedFrom.get(id), lines = [], seen = new Set();
    let own = false;
    for (const x of makes.get(id) || []) {
      if (x.serial || x.time < from) continue;
      const p = processOf.get(x.eventID);
      lines.push(x);
      if (seen.has(p)) continue;
      seen.add(p);
      const into = p.back.get(id) === from ? [] : wentInto(p, id);
      if (into.length) lines.push(...into.filter(y => !leaveOut(y.membership)).map(y => ({ ...y, quantity: y.quantity === null ? null : -y.quantity }))); else own = true;
    }
    return own ? lines : [...(births.get(id) || []).filter(x => x.time >= from), ...lines];
  }
  // The last process that has a load takes all of it off, also what had been used
  // before. So a repair that comes before that only took what was really in there.
  function wentInto(p, id) {
    if (!lastUses.has(id)) lastUses.set(id, lastOf((used.get(id) || []).filter(x => !x.again)));
    const later = y => { const x = lastUses.get(id).get(y.membership); return x && processOf.get(x.eventID) !== p; };
    return once([...p.inputs, ...p.contents].filter(y => y.key === id && !y.again))
      .map(y => (y.quantity !== null && y.before?.process > 0 && y.before.process <= y.quantity && later(y) ? { ...y, quantity: Number(addUp([y.quantity, -y.before.process])) } : y));
  }
  // How much of a lot has neither left, nor gone into a process, nor ended, per
  // unit; null when the documents do not say. What came back counts as left.
  function restOf(id) {
    if (!rests.has(id)) { rests.set(id, null); rests.set(id, countRest(id)); }
    return rests.get(id);
  }
  // One amount of a lot, or all of it, that ended at two steps: which step came
  // last, and what to leave out if both mean the same goods.
  const endedTwice = new Map(), tooMany = new Map(), noPlace = new Map(), sentOn = new Set();
  function endedAgain(ends) {
    const steps = new Map();
    for (const x of ends) if (x.quantity !== null) push(steps, x.kind + ' ' + x.uom, x);
    const told = [...steps.values()].map(rows => {
      const sum = Number(addUp(rows.map(x => x.quantity)));
      return { rows, uom: rows[0].uom, sum, amounts: new Set([sum, ...rows.map(x => x.quantity)]) };
    });
    const twins = told.filter(x => told.some(y => y !== x && y.uom === x.uom && [...x.amounts].some(n => y.amounts.has(n))));
    if (!twins.length) return null;
    const pair = twins.filter(x => x.uom === twins[0].uom).sort((x, y) => y.sum - x.sum);
    return { uom: pair[0].uom, last: pair.flatMap(x => x.rows).reduce((x, y) => (y.time > x.time ? y : x)), less: pair.slice(1).flatMap(x => x.rows) };
  }
  // The last entry of a stock up to a moment.
  function lastBy(course, time) {
    let from = 0, to = course.length;
    while (from < to) { const at = (from + to) >> 1; if (course[at].time <= time) from = at + 1; else to = at; }
    return from - 1;
  }
  // The most of a number of a stock after an entry, and the least of it from one entry to another.
  const tables = new Map(); // course -> what -> a table made of it
  function tableOf(course, what, make) {
    const own = tables.get(course) || tables.set(course, new Map()).get(course);
    if (!own.has(what)) own.set(what, make(course.map(x => x[what])));
    return own.get(what);
  }
  const later = (course, what, at) => tableOf(course, what, list => { for (let i = list.length - 2; i >= 0; i--) list[i] = Math.max(list[i], list[i + 1]); return list; })[at + 1] ?? -Infinity;
  function least(course, what, from, to) {
    if (from > to) return Infinity;
    const rows = tableOf(course, what, list => { const all = [list]; for (let n = 1; 2 * n <= list.length; n *= 2) { const row = all.at(-1); all.push(row.slice(n).map((x, i) => Math.min(x, row[i]))); } return all; }); // of 1, 2, 4 ... entries from each one on
    const n = 31 - Math.clz32(to - from + 1);
    return Math.min(rows[n][from], rows[n][to + 1 - 2 ** n]);
  }
  // How much of a stock can have been in one container at an entry, at most: all of it that was not
  // taken by its amount later on, and did not lie in another container then. The goods of a container
  // that came back can lie in another one since.
  const roomIn = (course, at, back = false) => plus(course[at].all, plus(course[at].net, -later(course, back ? 'drawn' : 'peak', at)));
  // Goods of a second place can be here without a record.
  const onePlace = slot => !(reading.homes.get(slot)?.size > 1);
  // A crate was destroyed with goods in it on record, and nobody wrote down that they went
  // with it. No question is what had been used or sold before, or what is in others by now.
  const wrecked = new Map();
  for (const [box, list] of ends) {
    for (const { time, eventID, told } of reading.inside.has(box) ? list.filter(x => x.scrapped) : []) {
      const { counted, nested } = look([box], [], time);
      for (const id of nested) if (beside.has(id)) push(goneWith, id, { eventID, time, told, on: true });
      for (const m of counted) {
        const id = m.member;
        if (!affected(id) || told.has(id)) continue;
        const used = spentAt.get(m)?.findLast(t => t <= time), sold = (perStep.get(id) || []).findLast(x => x.lot.load === m && x.time <= time)?.time, since = used > sold || sold === undefined ? used : sold;
        const quantity = since === undefined ? m.amounts.findLast(x => x.time <= time)?.quantity ?? null : added(m, since, time);
        const course = quantity && onePlace(id + ' ' + m.uom) ? reading.stocks.get(id + ' ' + m.uom + ' ' + siteOf(m.addedBy)) : null, last = course ? lastBy(course, time) : -1;
        const start = last < 0 ? -1 : lastBy(course, since ?? m.from);
        if (start >= 0) {
          // Nothing of it was in there any more if all of it lay in another container since, or was
          // used later. While nothing was taken by its amount, the crate held nothing, or at least
          // what was put in last.
          const [had, now] = [{ quantity: 0 }, ...m.amounts.filter(x => x.time <= time)].slice(-2);
          const most = Math.min(roomIn(course, last), least(course, 'spare', lastBy(course, now.time) + 1, last));
          if (most <= 0 || (most < (now.quantity > had.quantity ? Math.min(quantity, plus(now.quantity, -had.quantity)) : quantity) && course[last].takes === course[start].takes)) continue;
        }
        if (quantity !== 0) push(wrecked, id, { eventIDs: [eventID], loads: new Set([m]), time, lost: { eventID, time, membership: m, quantity, uom: m.uom } });
      }
    }
  }
  // Where a container had stood before a moment, on a pallet with an amount of the lot beside it.
  // That amount can be what is in the container.
  function stoodWith(container, id, time) {
    const found = [], seen = new Set(), queue = [{ at: container, from: null, to: null }];
    for (const x of queue) for (const m of reading.holding.get(x.at) || []) {
      const from = x.from > m.from ? x.from : m.from, to = m.to === null || (x.to !== null && x.to < m.to) ? x.to : m.to;
      if (seen.has(m) || (to !== null && to < from)) continue;
      seen.add(m);
      queue.push({ at: m.container, from, to });
      if (to !== null && to <= time && (reading.inside.get(m.container) || []).some(y => y.member === id)) found.push({ from, to });
    }
    return found.sort((x, y) => (x.from < y.from ? -1 : x.from > y.from ? 1 : 0));
  }
  // A pallet was packed with containers and the very amount of the lot that they had come out with. Then
  // that is what is in them, as in the record of a process, and what the pallet takes along is counted.
  const loaded = new Map(); // that amount on the pallet -> whether it is the very amount
  function loadedWith(container, id, uom, eventID, time) {
    const there = m => present(m, time) || m.removedBy === eventID, slot = id + ' ' + uom, on = (reading.holding.get(container) || []).filter(there), all = on.length === 1 ? reading.inside.get(on[0].container) : [];
    const row = all.find(y => y.member === id && y.uom === uom && y.addedBy === on[0].addedBy && y.twice === undefined && there(y));
    if (row && !loaded.has(row)) {
      const came = new Set(all.filter(y => y.serial && y.addedBy === row.addedBy).flatMap(y => (beside.get(y.member) || []).filter(x => x.from <= row.from && (x.to === null || x.to > row.from)).map(x => x.of)).filter(of => of.made.has(slot)));
      const rest = [...came].flatMap(of => [of.made.get(slot), ...of.told.filter(x => x.slot === slot && x.time <= row.from).map(x => -x.quantity)]);
      loaded.set(row, !rest.includes(null) && row.amounts[0].quantity === Number(addUp(rest)));
    }
    return Boolean(row) && loaded.get(row);
  }
  // Can such a container have held some of the lot at a moment? Not when all that had come out
  // beside it was named together with it, nor when nothing of the lot was loose at some time since,
  // or later records need all of it. What nobody knows is no reason to say so.
  function mayHold({ of: { container, of }, on, eventIDs, time }, id) {
    for (const { uom } of perUnit(of.lots.get(id))) {
      const slot = id + ' ' + uom, made = of.made.get(slot), { course, first } = of.since.get(slot), last = lastBy(course, time);
      if (made !== null && Number(addUp([made, ...of.told.filter(x => x.slot === slot && x.time <= time).map(x => -x.quantity)])) <= 0) continue;
      if (on && loadedWith(container, id, uom, eventIDs[0], time)) continue;
      if (!onePlace(slot)) return true;
      if (roomIn(course, last, sightings.get(container)?.some(x => x.time > time && (x.site === null || x.site === of.site))) <= 0) continue;
      let from = first, loose = Infinity;
      for (const x of stoodWith(container, id, time)) {
        loose = Math.min(loose, least(course, 'loose', from, lastBy(course, x.from - 1n)));
        from = Math.max(from, lastBy(course, x.to - 1n) + 1);
      }
      if (Math.min(loose, least(course, 'loose', from, last)) > 0) return true;
    }
    return false;
  }
  // The events of which nobody can say how much of the lot they used. One that gave
  // back another amount than its crate holds on paper matters when the crate moves on.
  const questions = new Map();
  function unclearOf(id) {
    if (!questions.has(id)) questions.set(id, askAbout(id));
    return questions.get(id);
  }
  function askAbout(id) {
    const spent = used.get(id) || [], sold = (perStep.get(id) || []).filter(x => x.lot.load), emptied = new Map(), steps = new Map();
    for (const y of spent) if (y.membership) push(steps, y.membership, y);
    for (const q of flow.get(id) || []) if (q.load) push(steps, q.load, { time: q.scan.time, leaving: q.scan.leaving });
    for (const y of sold) push(steps, y.lot.load, { time: y.time });
    for (const list of steps.values()) list.sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : 0));
    const on = x => {
      let next;
      for (const m of x.loads) {
        const list = steps.get(m) || [];
        let from = 0, to = list.length;
        while (from < to) { const at = (from + to) >> 1; if (list[at].time < x.time) from = at + 1; else to = at; }
        // The customer destroyed a part of what had left, or the crate only came to another place.
        if (x.part && list.slice(0, from).some(y => y.leaving)) continue;
        while (list[from] && (x.eventIDs.includes(list[from].eventID) || (x.part && (list[from].leaving === false || list[from].time === x.time)))) from++;
        if (from < list.length && !(next <= list[from].time)) next = list[from].time;
      }
      // What was filled in after a repair is no question if the crate goes on with a record of how much is in it.
      return next !== undefined && !(x.filled && [...x.loads].every(m => settled.get(m)?.some(time => time > x.time && time <= next)));
    };
    // Sold in a container that a process had used before, so that it was not full any
    // more. A shipment of it says so by itself.
    for (const y of sold.length ? spent : []) if (y.membership && (!y.left || y.stated) && !(emptied.get(y.membership) <= y.time) && !processOf.get(y.eventID).outputs.some(z => z.key === id)) emptied.set(y.membership, y.time);
    const doubts = sold.filter(x => emptied.get(x.lot.load) < x.time).map(x => ({ eventIDs: [x.eventID], loads: new Set([x.lot.load]), time: emptied.get(x.lot.load) }));
    // A process that states all that its pallet has on record, although a crate of that had left on its own: the
    // amount was copied from there, or other goods were used too. Nobody can say.
    const copied = new Map(), makers = new Set(originOf(id).map(x => siteOf(x.eventID)));
    for (const x of spent) for (const load of x.of ? (statesAll(x.of) ? x.of.loads.map(y => y.load) : []) : x.stated && !x.told && x.membership ? [x.membership] : []) {
      if (leftAlone(id, load, x, makers)) push(copied, x, load);
    }
    for (const [{ eventID, time }, loads] of copied) doubts.push({ eventIDs: [eventID], loads: new Set(loads), time });
    // What a process put into a container, without a packing record, left with it. A process that
    // used the container is among the questions of the reading.
    const open = (reading.unclear.get(id) || []).filter(x => x.of);
    for (const of of reading.unpacked.get(id) || []) {
      const { container, from, to, emptied } = of, scans = (moves.get(container) || []).filter(s => s.leaving).map(({ eventID, time, amounts, items }) => ({ eventID, time, told: new Set(amounts.map(q => q.key)), on: !items.includes(container) }));
      const away = [...scans, ...(ends.get(container) || []).filter(x => x.scrapped), ...(goneWith.get(container) || [])].filter(x => x.time >= from && (to === null || x.time < to || (emptied && x.time === to)));
      if (!away.some(x => x.told.has(id))) for (const { eventID, time, on = false } of away) open.push({ eventIDs: [eventID], loads: new Set(), time, unknown: true, of, on });
    }
    return [...(reading.unclear.get(id) || []).filter(x => !x.of), ...doubts, ...open.filter(x => mayHold(x, id)), ...(wrecked.get(id) || [])].filter(x => x.time >= affectedFrom.get(id) && (!x.later || on(x)));
  }
  // Such an event used what it states, and perhaps the load of its container too.
  // The rest is a number only if it is the same with and without that load, and if
  // the load did not move on: then nobody knows how much was still in it.
  const someLeft = new Map(); // lot -> whether something can be left of it, when nobody can say how much
  const forget = id => { for (const found of [otherUnits, endedTwice, noPlace, tooMany, sentOn]) found.delete(id); };
  // Goods that went with their crate, or did not: a number only if both give the same one.
  function countRest(id) {
    const lost = wrecked.get(id)?.map(x => x.lost), without = lost && JSON.stringify(countOpen(id, lost));
    if (lost) forget(id);
    const rest = countOpen(id);
    if (!lost || !rest?.length || without === JSON.stringify(rest)) return rest;
    someLeft.set(id, true);
    noPlace.delete(id);
    return null;
  }
  // With a container that can have taken some of the lot along, only nothing is a number.
  function countOpen(id, lost = []) {
    const rest = countBoth(id, lost);
    if (!unclearOf(id).some(x => x.unknown) || (rest && !rest.length)) return rest;
    forget(id);
    someLeft.set(id, true);
    return null;
  }
  function countBoth(id, lost = []) {
    const twice = twiceOf(id), asked = unclearOf(id).filter(x => !x.lost && !x.unknown), since = new Map();
    if (twice && !twice.packed) return null;
    if (!twice && !asked.length) return countAs(id, undefined, undefined, lost);
    for (const { loads, time } of asked) for (const m of loads) if (!(since.get(m) <= time)) since.set(m, time);
    const most = twice ? null : countAs(id, undefined, since, lost), moved = [...(flow.get(id) || []).map(q => [q.load, q.scan.time]), ...(perStep.get(id) || []).map(x => [x.lot.load, x.time])].some(([load, time]) => since.get(load) <= time);
    tooMany.delete(id);
    const least = countAs(id, (load, time = null) => Boolean(load) && (unsettled(load) || (since.has(load) && (time === null || since.get(load) <= time))), undefined, lost);
    someLeft.set(id, !least || least.length > 0);
    if (most && least && !moved && JSON.stringify(most) === JSON.stringify(least)) return most;
    noPlace.delete(id);
    return null;
  }
  const namedFor = new Map(); // event of a process -> load -> what the event named that it came in
  function broughtBy(eventID) {
    if (!namedFor.has(eventID)) { namedFor.set(eventID, new Map()); for (const x of brought.get(eventID) || []) push(namedFor.get(eventID), x.membership, x.container); }
    return namedFor.get(eventID);
  }
  // The departure of a load that was not seen back, where the lot was made, before a process names it again.
  const trips = new Map(); // lot -> load -> where it was seen
  function awaySince(id, load, { eventID, time }, makers) {
    if (!trips.has(id)) { trips.set(id, new Map()); for (const q of flow.get(id) || []) if (q.load) push(trips.get(id), q.load, q.scan); }
    const all = (trips.get(id).get(load) || []).filter(s => s.time < time), gone = all.findLast(s => s.leaving), last = all.at(-1), site = siteOf(eventID), at = last && siteOf(last.eventID);
    return (last?.leaving ? makers.has(site) || at === site : gone && makers.has(site) && at !== null && !makers.has(at)) ? gone : null;
  }
  // A crate that left by its own number, without the pallet that the process names, is not on that pallet any more.
  function leftAlone(id, load, x, makers) {
    const gone = awaySince(id, load, x, makers), by = gone && broughtBy(x.eventID).get(load);
    return Boolean(by) && !by.some(c => c === load.container || (moves.get(c) || []).includes(gone));
  }
  const statesAll = ({ amount, loads }) => amount === Number(addUp([0, ...loads.map(x => x.quantity ?? 0)]));
  function countAs(id, leaveOut = () => false, asked = new Map(), lost = []) {
    const origin = originOf(id, leaveOut), units = new Set(origin.map(x => x.uom)), lines = [], from = affectedFrom.get(id);
    if (!origin.length || origin.some(x => x.quantity === null)) return null;
    const add = (way, list) => { for (const x of list) lines.push({ way, kind: x.kind, time: x.time, eventID: x.eventID, quantity: x.quantity, uom: x.uom, fresh: x.fresh ?? x.quantity, unsaid: x.unsaid, step: x.step, due: x.due, from: x.from, stored: x.stored }); };
    const homes = origin.map(x => placesOf(x.eventID)), makers = new Set(origin.map(x => siteOf(x.eventID))), foreign = new Map();
    const abroad = eventID => {
      if (!foreign.has(eventID)) { const at = placesOf(eventID); foreign.set(eventID, at.length > 0 && homes.every(home => home.length && home.every(a => at.every(b => otherCompany(a, b))))); }
      return foreign.get(eventID);
    };
    // Every departure and arrival of a load, not only the first: it can come back.
    // Scanned again on its way, only what was added since is new. Seen at a second
    // place without a departure from the first, it went on from there. Its very
    // first place is where it was packed: what was packed where the lot was made
    // and then arrives in a warehouse of the company was never away. If the same
    // amount had left without a number, it can be that load, sent back.
    const loads = new Map(), loose = new Map();
    for (const { scan: { ev, kind, eventID, time, leaving }, load, quantity, uom } of flow.get(id) || []) {
      const line = { eventID, time, quantity, uom, step: load ? null : kind + ' ' + ev.type, due: true };
      if (leaveOut(load, time)) continue;
      if (!load) {
        add(leaving ? 'out' : 'in', [line]);
        if (leaving) push(loose, quantity + ' ' + uom, time);
        continue;
      }
      const known = loads.get(load) || { packed: load.from, eventID: load.addedBy }, first = known.packed !== undefined, from = siteOf(known.eventID), ours = first && makers.has(from);
      if (ours && !leaving && !abroad(eventID)) {
        if (loose.get(quantity + ' ' + uom)?.some(t => t >= known.packed)) add('in', [{ ...line, due: false, stored: true }]);
        continue;
      }
      const more = leaving && known.left !== undefined ? added(load, known.left, time) : quantity; // the rest of it had left before
      loads.set(load, { leaving, eventID, left: leaving ? time : known.left });
      if (leaving && !known.leaving) add('out', [{ ...line, fresh: more, from: ours ? known.eventID : undefined }]);
      else if (leaving) add('out', more === 0 ? [] : [{ ...line, quantity: more }]);
      else if (known.leaving || ours || from === null) add('in', [{ ...line, due: known.leaving === true }]);
      else if (from !== siteOf(eventID) && first && abroad(known.eventID)) {
        add('out', [{ ...line, eventID: known.eventID, fresh: 0, unsaid: true }]);
        add('in', [line]);
      } else if (from !== siteOf(eventID)) add('moved', [{ ...line, from: known.eventID }]);
    }
    // What had left in its crate is not used here again, for example with the pallet that still
    // has the crate on record. Only what was put in after that counts, and as much as came back
    // here by its amount alone. While there is a question about the crate, it is one: nobody can
    // say whether those goods came back in it.
    const back = [];
    for (const q of flow.get(id) || []) if (!q.load && !q.scan.leaving && q.quantity !== null) back.push({ time: q.scan.time, site: siteOf(q.scan.eventID), uom: q.uom, rest: q.quantity });
    const freshIn = (load, { eventID, time }, held) => {
      const gone = asked.has(load) ? null : awaySince(id, load, { eventID, time }, makers), site = siteOf(eventID);
      if (!gone) return held;
      const more = added(load, gone.time, time, eventID);
      if (more === null || held === null) return null;
      let counts = Math.min(more, held);
      for (const x of back) {
        if (x.uom !== load.uom || x.time <= gone.time || x.time > time || (x.site !== null && site !== null && x.site !== site)) continue;
        const n = Math.min(x.rest, Number(addUp([held, -counts])));
        x.rest = Number(addUp([x.rest, -n]));
        counts = Number(addUp([counts, n]));
      }
      return counts;
    };
    const spent = usedOnce(id, x => x.time >= from && !leaveOut(x.membership) && !processOf.get(x.eventID).outputs.some(y => y.key === id));
    add('used', [...spent, ...lost].flatMap(x => {
      if (!x.of) return x.membership ? [{ ...x, quantity: freshIn(x.membership, x, x.quantity) }].filter(y => y.quantity !== 0) : [x];
      // The amount that a process states is what it took out of such a crate, and more than was in there is more.
      const { amount, loads } = x.of, all = loads.map(y => y.quantity), fresh = loads.map(y => freshIn(y.load, x, y.quantity));
      const held = statesAll(x.of) ? all : all.map((n, i) => (leftAlone(id, loads[i].load, x, makers) ? fresh[i] : n));
      if (amount === null || x.quantity === null || [...held, ...fresh].includes(null)) return [x];
      const over = Math.max(0, Number(addUp([amount, ...held.map(n => -n)]))), taken = Number(addUp([over, Math.min(amount, Number(addUp([0, ...fresh])))])), less = Number(addUp([amount, -taken]));
      return less === 0 ? [x] : [{ ...x, quantity: Number(addUp([x.quantity, -less])) }];
    }));
    add('ended', endedLots.get(id) || []);
    add('sold', (otherwise.get(id)?.lines || []).filter(x => !leaveOut(x.lot.load, x.time)).map(x => ({ ...x, ...x.lot })));
    // Its serials, each once. An event that names some of them and an amount as
    // well means the same goods.
    const one = new Map();
    for (const serial of units.has(null) ? lotSerials.get(id)?.keys() || [] : []) {
      const where = trail.get(serial)?.find(x => x.leaving) || otherwise.get(serial) || (gone(serial) ? [...(uses.get(serial) || []), ...(ends.get(serial) || [])][0] : null);
      if (where) one.set(where.eventID, (one.get(where.eventID) || 0) + 1);
    }
    for (const [eventID, n] of one) {
      const told = lines.filter(x => x.eventID === eventID && x.uom === null && x.way !== 'in').reduce((sum, x) => sum + (x.quantity ?? n), 0);
      if (n > told) lines.push({ way: 'serials', time: events[0].time, eventID, quantity: n - told, uom: null });
    }
    const goes = x => x.way !== 'in' && x.way !== 'moved', strange = [...new Set(lines.filter(x => goes(x) && x.quantity !== null && !units.has(x.uom)).map(x => x.uom))];
    if (strange.length) otherUnits.set(id, { made: [...units], gone: strange });
    if (strange.length || lines.some(x => goes(x) && x.quantity === null)) return null;
    // A part of the lot was made before it had anything to do with the root, or a
    // container left empty: the sum says nothing about the records then.
    const whole = [...(births.get(id) || []), ...(makes.get(id) || [])].every(x => x.serial || x.time >= from) && !bookOf(id).emptied.length, out = [];
    for (const { quantity, uom } of perUnit(origin)) {
      const own = origin.filter(x => x.uom === uom), list = lines.filter(x => x.uom === uom && x.quantity !== null), again = endedAgain(list.filter(x => x.way === 'ended'));
      let found = balanceAt(quantity, own, list, abroad);
      // Taken off its number at one step and destroyed at another: the same goods
      // when there was not enough for both. Else nobody can say.
      if (again) {
        if (!found.short && !found.unsent) { endedTwice.set(id, again.last); return null; }
        found = balanceAt(quantity, own, list.filter(x => !again.less.includes(x)), abroad);
      }
      if (found.onward) sentOn.add(id);
      if (found.upTo) noPlace.set(id, { counted: found.left, upTo: found.upTo, ...(uom === null ? {} : { uom }) });
      if (found.short && whole) {
        const sum = (way, rows = list.filter(x => x.way === way && !again?.less.includes(x))) => Number(addUp([0, ...rows.map(x => x.quantity)])), returned = sum('in');
        tooMany.set(id, { eventID: found.short, made: quantity, used: sum('used'), shipped: sum('out'), ended: sum('ended'), ...(returned ? { returned } : {}), ...(uom === null ? {} : { uom }) });
      }
      if (found.left === null || tooMany.has(id)) return null;
      if (found.left > 0) out.push({ quantity: found.left, uom });
    }
    return out;
  }
  // What stays where it was made. A place first sends on what had arrived there,
  // and a process at another place uses what was sent. So does another company
  // that destroys, sells or ships goods, although it did not write down that they
  // came. At a second site of one's own they can be of the rest as well, brought
  // there without a record: then only one answer both ways is an answer. But a
  // site that sent out more than had been sent to it is a part of the plant, like
  // a dock with a number of its own.
  // Goods that arrive with nothing on its way came from another place that did not
  // write down their departure, or it is one arrival told twice. The same loose
  // amount at the next step of a place (arriving, then receiving) is one arrival.
  // A plant can also write down as received what comes out of its production. It
  // does so if goods arrived there, or in a warehouse of the company, that cannot
  // have come back because less was anywhere else. From then on an arrival can be
  // either, while so much had been made and not yet received.
  // A reading that leaves an arrival without goods does not count when another one
  // leaves none. That says nothing about what was taken first: with some records
  // of the one kind and some of the other, both can be wrong. So all that is left
  // of both has to give one answer.
  // Without a place, take the records for different goods while there is enough
  // for all of them, and tell how much more it can be. What was received without
  // a place may have come back or arrived at a customer.
  //   short   the record that wants more than there was, however it is read
  //   unsent  another company ended more than had been sent
  //   onward  goods were shipped by the place that they had been sent to
  //   upTo    what is left if the records without a place are about sent goods
  function balanceAt(total, origin, lines, abroad) {
    const sites = new Set([...origin, ...lines.filter(x => x.way !== 'serials')].map(x => siteOf(x.eventID)));
    // A place that cannot be read is one place while there is no other one.
    const siteAt = eventID => { const site = siteOf(eventID); return sites.size > 1 && lostSite(site) ? null : site; };
    const whole = (a, b) => Number.isSafeInteger(a) && Number.isSafeInteger(b), more = (a, b) => (whole(a, b) ? a + b : Number(addUp([a, b])));
    const less = (a, b) => Math.max(0, whole(a, b) ? a - b : Number(addUp([a, -b]))), home = new Set(origin.map(x => siteAt(x.eventID)));
    const rank = x => (x.way === 'made' ? 0 : x.unsaid ? 1 : x.way === 'in' || x.way === 'moved' ? 2 : 3), inOrder = list => list.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : rank(a) - rank(b)));
    const all = inOrder([...lines]), course = inOrder([...origin.filter(x => x.quantity > 0).map(x => ({ way: 'made', time: x.time, quantity: x.quantity })), ...lines]);
    let guessed = false, toldAgain = false, stocks = false, doubtful = 0;
    const play = (once, sentFirst, movedOn, stored) => {
      const at = new Map(), docks = new Set(), came = new Map(), now = place => (docks.has(place) && home.size === 1 ? [...home][0] : place);
      // One arrival at several steps of its place: the steps so far, and how many arrivals are that far.
      const partOf = (key, step) => {
        for (const [steps, n] of came.get(key) || []) if (n > 0 && !steps.includes(step) && (!step.startsWith('arriving') || steps.every(x => x.startsWith('arriving')))) return steps;
        return null;
      };
      const stepOn = (key, steps, step) => {
        if (!came.has(key)) came.set(key, new Map());
        const all = came.get(key), known = [...all.keys()], next = [...(steps || []), step], same = known.find(x => x.length === next.length && x.every(y => next.includes(y))) || next;
        if (steps) all.set(steps, all.get(steps) - 1);
        all.set(same, (all.get(same) || 0) + 1);
      };
      const fromElsewhere = (wanted, site) => {
        let got = 0;
        if (movedOn && wanted > 0) for (const [other, q] of at) {
          if (got >= wanted) break;
          if (!(q > 0) || other === site || home.has(other)) continue;
          const n = Math.min(q, less(wanted, got));
          at.set(other, less(q, n));
          got = more(got, n);
          guessed = true;
        }
        return got;
      };
      const sent = ({ way, eventID }, site) => {
        if (site === null) return sentFirst && (way === 'used' || way === 'ended' || way === 'sold');
        if (way === 'serials' || home.has(site)) return false;
        return way === 'used' || abroad(eventID) || (sentFirst && !docks.has(site));
      };
      let left = total, away = 0, ready = 0, doubts = 0, short = null, unsent = false, onward = false, lacking = false;
      for (const x of course) {
        const { way, eventID, quantity } = x;
        if (way === 'made') { ready = more(ready, quantity); continue; }
        const place = siteAt(eventID);
        if (way === 'out' && x.from && place !== null && !home.has(place) && !abroad(eventID)) docks.add(place); // packed at home, never away
        const site = now(way === 'out' && x.from ? siteAt(x.from) : place), there = at.get(site) ?? 0;
        if (way === 'moved') {
          const past = now(siteAt(x.from)), n = past === site ? 0 : Math.min(quantity, at.get(past) ?? 0);
          at.set(past, less(at.get(past) ?? 0, n));
          if (site !== null || sentFirst) at.set(site, more(at.get(site) ?? 0, n));
          continue;
        }
        if (way === 'in') {
          if (x.stored) { doubts++; if (stored) continue; }
          const n = Math.min(quantity, away), lacks = less(quantity, n), loose = x.step && site !== null, key = place + ' ' + quantity;
          const steps = loose ? partOf(key, x.step) : null;
          if (steps) {
            toldAgain = true;
            if (once || lacks > 0) { stepOn(key, steps, x.step); continue; }
          }
          if (loose) stepOn(key, null, x.step);
          if (loose && !abroad(eventID)) {
            if (lacks > 0 && lacks > [...at].reduce((sum, [other, q]) => (home.has(other) || other === site ? sum : more(sum, q)), 0)) stocks = true;
            if (stocks && Math.min(ready, left) >= quantity && (lacks > 0 || home.has(site))) {
              if (lacks === 0) doubts++;
              if (lacks > 0 || stored) { ready = less(ready, quantity); if (!home.has(site)) docks.add(site); continue; }
            }
          }
          if (x.due && lacks > 0) lacking = true;
          const m = site === null ? 0 : fromElsewhere(lacks, site);
          away = less(away, n);
          if (site !== null || sentFirst) at.set(site, more(there, more(n, m))); // else it arrived somewhere, not here
          continue;
        }
        const near = way === 'serials' ? 0 : Math.min(quantity, there);
        let rest = site === null ? Math.min(less(quantity, near), x.fresh ?? quantity) : less(quantity, near);
        at.set(site, less(there, near));
        if (sent(x, site)) {
          const n = Math.min(rest, away), m = abroad(eventID) ? fromElsewhere(less(rest, n), site) : 0;
          away = less(away, n);
          rest = less(rest, more(n, m));
          if (way === 'out' && !x.unsaid && more(n, m) > 0) onward = true;
          if (way === 'ended' && rest > 0 && abroad(eventID)) unsent = true;
        }
        if (way === 'out' || way === 'sold') away = more(away, quantity);
        if (rest > 0 && way !== 'serials' && site !== null && !abroad(eventID)) docks.add(site);
        if (rest > left) short ||= eventID;
        left = less(left, rest);
      }
      doubtful = Math.max(doubtful, doubts);
      return { left, short, unsent, onward, lacking, stored };
    };
    const arrives = x => x.way === 'in' || x.way === 'moved', taken = all.filter(x => !arrives(x)), sum = Number(addUp([0, ...taken.map(x => x.fresh ?? x.quantity)]));
    // What the till saw may be delivered later, serials may be told again by
    // amount, and at one instant nobody knows what came first.
    const arrived = new Set(all.filter(arrives).map(x => x.time)), sure = !taken.some(x => x.way === 'serials' || x.way === 'sold' || (!x.unsaid && arrived.has(x.time)));
    const plain = sum <= total && !all.some(x => x.way !== 'used' && abroad(x.eventID)) && (home.has(null) || all.some(x => x.way !== 'serials' && siteAt(x.eventID) === null));
    if (all.some(x => x.way === 'in' && x.step && !abroad(x.eventID))) play(true, true, true, true); // does the plant receive its own production?
    const plainly = less(total, sum), readings = [true, false].flatMap(sentFirst => {
      const list = [];
      for (const once of [true, false]) for (const movedOn of [true, false]) for (const stored of [true, false]) {
        if ((once || toldAgain) && (movedOn || guessed) && (stored || doubtful > 0)) list.push(play(once, sentFirst, movedOn, stored));
      }
      return list.filter(x => !x.lacking || list.every(y => y.lacking || (doubtful > 1 && y.stored !== x.stored)));
    });
    const [first] = readings, found = new Set([...readings.map(x => x.left), ...(plain ? [plainly] : [])]);
    if (plain && !all.some(arrives)) return { left: plainly, ...(first.left > plainly ? { upTo: first.left } : {}) };
    return { ...first, left: found.size === 1 ? first.left : null, short: sure && readings.every(x => x.short) ? first.short : null };
  }
  // Two records of the same amount among the departures of a lot, or one that put
  // it on a pallet together with boxes that held just as much.
  function twiceOf(id) {
    if (!doubles.has(id)) {
      const twice = sameTwice(amountsOf.shipped.get(id) || [], (flow.get(id) || []).filter(q => !q.scan.leaving));
      const load = twice ? null : [...(amountsOf.shipped.get(id) || []), ...(amountsOf.received.get(id) || []), ...(perStep.get(id) || []).map(x => x.lot)].find(q => unsettled(q.load))?.load ??
        (made.has(id) ? used.get(id)?.find(x => unsettled(x.membership))?.membership : null);
      doubles.set(id, twice?.scan ?? (load ? { eventID: load.twice, packed: true } : null));
    }
    return doubles.get(id);
  }

  // A void takes back one record. The same goods may stand in a second one that
  // was there before the void: at another step, by amount and in a container, or
  // on an order and at the dock. Nobody can say whether the void means that too.
  // Several scans of one line of an order may have been taken back one by one.
  const takenBack = new Map();
  for (const { time, lines } of undone) for (const x of lines) push(takenBack, x.id, { ...x, taken: true, at: time });
  for (const { eventID, time, prior, cancelled, lines } of undone) {
    // Another departure, and no arrival between the two.
    const again = seen => seen.some(x => x.leaving && x.time < time && !seen.some(y => !y.leaving && (y.time > x.time) !== (y.time > prior.time)));
    const twin = x => {
      const all = (flow.get(x.id) || []).filter(q => q.scan.time < time);
      if (x.load && again(all.filter(q => q.load === x.load).map(q => q.scan))) return true;
      const still = (amountsOf.shipped.get(x.id) || []).filter(q => q.scan !== prior && q.scan.time < time), stops = all.filter(q => !q.scan.leaving);
      const standing = new Set(still.map(q => q.scan)), others = takenBack.get(x.id).filter(l => l.scan !== prior && l.scan.time < time && !standing.has(l.scan));
      if (sameTwice([...still, x], stops, x) !== null || (others.length > 0 && sameTwice([...still, ...others, x], stops, x) !== null)) return true;
      // The first record of these goods was taken back before, and more of the lot has
      // left since: the void may mean a part of that.
      return takenBack.get(x.id).some(l => l.scan !== prior && l.at > prior.time && l.at < time && sameTwice([l, x], stops) !== null &&
        still.some(q => q.scan.time > l.at && q.uom === x.uom && !(q.quantity < x.quantity)));
    };
    const ids = new Set([...cancelled.filter(id => again(trail.get(id) || [])), ...lines.filter(twin).map(x => x.id)]);
    if (ids.size) alerts.push({ eventID, reason: 'REVIEW_VOID_SHIPPING', ids: [...ids].slice(0, EXAMPLES) });
  }

  // Two events at one instant, and the answer depends on which came first.
  for (const s of unsure) {
    if (voided.some(v => v.prior.eventID === s.eventID && !v.partial)) continue;
    const out = [...s.was.affected.filter(id => !s.view.affected.includes(id) && !left(id) && !gone(id)),
      ...[...s.was.counted].filter(m => affected(m.member) && exists(m.member, s.time) && !s.view.counted.has(m) && !usedLoads.has(m) && remains(m.member)).map(m => m.member)];
    if (out.length) alerts.push({ eventID: s.eventID, reason: 'ORDER_AT_SAME_TIME_UNKNOWN', ids: [...new Set(out)].slice(0, EXAMPLES) });
  }
  for (const t of reading.ties) {
    const view = look(t.members.filter(x => x.serial).map(x => x.key), t.members.filter(x => !x.serial), t.time);
    if (touched(view)) alerts.push({ eventID: t.eventID, reason: 'ORDER_AT_SAME_TIME_UNKNOWN', container: t.container, ids: idsOf(view).slice(0, EXAMPLES) });
  }

  // Packers scan what they put in and seldom what they take out, so goods that
  // have left can still be written in an old crate. The documents cannot say
  // whether they are in it. Ask when that crate goes on.
  const carries = (s, id) => s.items.includes(id) || s.view.nested.has(id);
  const holds = (m, time) => (m.serial ? touched(look([m.member], [], time)) : affected(m.member) && exists(m.member, time));
  const doubted = new Set(), seenOn = new Map(); // affected serial -> scans that show it
  for (const s of scans) for (const id of s.shown || []) if (!amounted.has(id)) push(seenOn, id, s);
  // The last departure of a serial, unless it came back or was packed again since.
  function lastLeft(id, time, route) {
    const past = (seenOn.get(id) || []).filter(s => s.time < time), last = past.findLast(s => s.leaving);
    if (!last || past.some(s => !s.leaving && s.time >= last.time) || route.some(m => m.from >= last.time)) return null;
    return last;
  }
  for (const [id, all] of moves) {
    // It left, was filled again, and nothing was taken out of it in between.
    const packed = (reading.inside.get(id) || []).filter(m => m.kind === 'packed'), out = all.filter(s => s.leaving);
    if (!packed.length || !out.length) continue;
    const next = [...out.map(({ eventID, time }) => ({ eventID, time })), ...(uses.get(id) || []).map(({ eventID, time }) => ({ eventID, time, use: true }))];
    for (const { eventID, time, use } of next) {
      const first = out.findLast(s => s.time < time);
      if (!first || doubted.has(id)) continue;
      const old = packed.filter(m => m.from <= first.time && (m.to === null || m.to >= first.time)), during = x => x.time > first.time && x.time <= time;
      const changes = old.flatMap(m => m.amounts.map((x, i) => ({ ...x, before: m.amounts[i - 1]?.quantity })).filter(x => x.before !== undefined && during(x)));
      const filled = packed.some(m => m.from > first.time && m.from <= time) || changes.some(x => x.quantity > x.before);
      const emptied = old.some(m => m.to !== null && (m.to < time || (m.to === time && !use))) || changes.some(x => x.quantity === null || x.quantity < x.before);
      const rest = filled && !emptied ? old.filter(m => (m.to === null || m.to >= time) && holds(m, first.time)) : [];
      if (!rest.length) continue;
      doubted.add(id);
      alerts.push({ eventID, reason: 'OLD_LOAD_MAY_REMAIN', id, left: first.eventID, ids: rest.map(m => m.member).slice(0, EXAMPLES) });
    }
  }
  for (const s of scans) {
    // It leaves in this container although it has left in another one.
    if (!s.leaving || !s.shown) continue;
    for (const x of s.view.inferred) {
      const route = [], events = new Set(x.packingEvents);
      for (let at = x.id, m; (m = (reading.holding.get(at) || []).find(m => events.has(m.addedBy) && present(m, s.time) && !route.includes(m)));) { route.push(m); at = m.container; }
      const last = lastLeft(x.id, s.time, route);
      if (!last || last.items.includes(x.id) || route.some(m => carries(last, m.container) || doubted.has(m.container))) continue;
      doubted.add(route[0]?.container);
      alerts.push({ eventID: s.eventID, reason: 'OLD_LOAD_MAY_REMAIN', id: route[0]?.container ?? x.container, left: last.eventID, ids: [x.id] });
    }
  }
  for (const p of processes.values()) {
    // The way up to the container that was used, for each such container alone:
    // one box can be on record in two of them, and two boxes in each other.
    let above = null;
    for (const x of p.contents) {
      if (!x.serial || !affected(x.key) || notYet(x.key, x.time)) continue;
      above ||= new Map(p.contents.map(y => [[y.eventID, y.container, y.key].join(' '), y.membership]));
      const route = [];
      for (let m = x.membership; m && !route.includes(m); m = m.container === x.container ? null : above.get([x.eventID, x.container, m.container].join(' '))) route.push(m);
      const last = lastLeft(x.key, x.time, route);
      if (!last || doubted.has(x.container) || (moves.get(x.container) || []).some(s => s.leaving && s.time <= x.time && s.time >= x.membership.from)) continue;
      alerts.push({ eventID: x.eventID, id: x.key, reason: 'LEFT_BEFORE_USE', container: x.container, left: last.eventID });
    }
  }

  // Could something affected be in a container that nobody can look into? Only
  // from the time at which it existed, and only while the documents do not say
  // what became of it. What arrived somewhere can go on from that place: name
  // the event unless the container came in with it.
  function hides(time, eventID = null) {
    if (openSince === undefined) {
      const times = [...since.keys()].filter(id => typeof id === 'string' && remains(id)).map(bornAt).filter(t => t !== null);
      openSince = times.length ? times.reduce((a, b) => (a < b ? a : b)) : null;
    }
    if (openSince !== null && openSince <= time) return true;
    if (eventID === null) return false;
    resting ||= restingPlaces();
    const at = siteOf(eventID);
    return [...resting].some(([site, from]) => from <= time && oneSite(site, at));
  }
  // The last scan of a serial shows that it arrived. It may go on from there.
  function stayed(id, time) {
    const last = trail.get(id)?.at(-1);
    return last !== undefined && !last.leaving && last.time <= time;
  }
  // The places at which affected goods arrived and stayed, as far as the
  // documents say, and since when.
  function restingPlaces() {
    const out = new Map(), rest = (eventID, time) => { const at = siteOf(eventID); if (!(out.get(at) <= time)) out.set(at, time); };
    for (const [id, seen] of trail) if (!seen.at(-1).leaving && !gone(id)) rest(seen.at(-1).eventID, seen.at(-1).time);
    for (const [id, moved] of flow) {
      const came = moved.filter(q => !q.scan.leaving).map(q => q.scan);
      for (const { rows } of came.length ? bookOf(id).units : []) {
        const none = rows.findLastIndex(r => r.here <= 0), from = rows[none + 1]?.time;
        if (from !== undefined) for (const s of came) if (s.time >= from) rest(s.eventID, s.time);
      }
    }
    return out;
  }
  // When something was named for the first time.
  function seenFirst(id) {
    if (!firstSeen) {
      firstSeen = new Map();
      for (const { ev, time } of events) {
        const { items, amounts } = named(ev);
        for (const key of [...items, ...amounts.map(q => q.key)]) if (!firstSeen.has(key)) firstSeen.set(key, time);
      }
    }
    return firstSeen.get(id) ?? null;
  }
  function bornAt(id) {
    const first = id !== root && born.has(id) ? born.get(id).map(x => x.time).reduce(minBig) : seenFirst(id);
    return first !== null && notYet(id, first) ? affectedFrom.get(id) : first;
  }
  // Goods with an origin of their own on record: a first scan or an arrival.
  let came = null;
  function cameIn(id, time) {
    if (!came) {
      came = new Map();
      const add = (key, at) => { if (!(came.get(key) <= at)) came.set(key, at); };
      for (const { ev, time: at } of events) if (ev.type === 'ObjectEvent' && ev.action === 'ADD') for (const x of things(ev, 'epc')) add(x.key, at);
      for (const s of scans) if (!s.leaving) for (const key of [...s.items, ...s.amounts.map(q => q.key), ...s.view.nested, ...s.view.vague]) add(key, s.time);
    }
    return came.get(id) <= time;
  }
  // The last moment at which a container can have been filled. A pallet with a
  // number of its own, or a case, is packed once: it moved with its load in it.
  function filledBy(id, time) {
    const { holds, item } = describe(id), first = moves.get(id)?.[0].time;
    return first < time && (holds === 'always' || item) && !reading.inside.has(id) && !gapped.has(id) ? first : time;
  }
  // No departure, end or use is known, or for a lot not of all that was made
  // of it. Where nobody recorded the making, what arrived stands for it.
  function remains(id) {
    const rest = amounted.has(id) ? restOf(id) : null;
    if (rest) return rest.length > 0;
    if (someLeft.has(id)) return someLeft.get(id);
    if (!accounts) {
      accounts = { left: new Set(scans.filter(s => s.leaving).flatMap(s => s.view.affected)), lots: new Map() };
      const row = key => { if (!accounts.lots.has(key)) accounts.lots.set(key, { made: [], came: new Map(), out: [], loads: new Set() }); return accounts.lots.get(key); };
      for (const p of processes.values()) {
        for (const x of p.outputs) if (!x.serial) row(x.key).made.push(x);
        for (const x of [...p.inputs, ...p.contents]) if (!x.serial && !x.again && !x.told) row(x.key).out.push(x);
      }
      for (const { ev, kind } of events) {
        if (ev.type !== 'ObjectEvent' || ev.action === 'OBSERVE' || LEAVES.has(kind) || ARRIVES.has(kind)) continue;
        for (const x of things(ev, 'epc')) if (!x.serial && (ev.action === 'DELETE' || !makes.has(x.key))) row(x.key)[ev.action === 'DELETE' ? 'out' : 'made'].push(x);
      }
      for (const s of scans) for (const q of s.view.lots) {
        const { out, came, loads } = row(q.epcClass), load = s.view.loadOf.get(q), amount = { quantity: q.quantity ?? null, uom: q.uom ?? null };
        if (!s.leaving) push(came, s.kind, amount);
        else if (!load || !loads.has(load)) { out.push(amount); loads.add(load); }
      }
    }
    if (!amounted.has(id)) return !accounts.left.has(id) && !gone(id) && !otherwise.has(id);
    if (!reading.seen.has(id)) return false; // only its serials are in the documents
    const { made, came, out } = accounts.lots.get(id) || { made: [], came: new Map(), out: [] };
    // Arriving and accepting are two views of one delivery.
    const all = made.length ? [made] : [...came.values()], had = all.map(perUnit);
    if (!all.length || all.flat().some(q => q.quantity === null)) return true;
    const away = new Map(perUnit(out).map(q => [q.uom, q.quantity])), serials = [...(lotSerials.get(id)?.keys() || [])].filter(x => !remains(x)).length;
    return had.some(list => list.some(q => Math.max(away.get(q.uom) ?? 0, q.uom === null ? serials : 0) < q.quantity));
  }

  // Two records of one amount: another step, another type of event, or the load
  // of a container. One line of an order may stand for several scans of the dock
  // right before or after it. What came back in between can go again. Amounts
  // are compared to six decimals. With `only`, a pair has to include that record
  // and, on the other side, one that has not been taken back.
  function sameTwice(list, between, only = null) {
    const groups = new Map(), at = q => q.scan.time, inTime = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    for (const q of list) if (q.quantity !== null) push(groups, JSON.stringify([q.uom, q.load ? 'load' : q.scan.kind, q.load ? null : q.scan.ev.type]), q);
    const rows = [...groups.values()].map(all => all.sort((x, y) => inTime(at(x), at(y)))), stops = between.map(at).sort(inTime);
    for (const row of rows) {
      const times = row.map(at), sizes = row.map(q => Math.round(q.quantity * 1e6)), its = only ? row.indexOf(only) : -1;
      for (const single of rows) {
        if (single === row || single[0].uom !== row[0].uom) continue;
        for (const q of only && its < 0 ? single.filter(x => x === only) : single) {
          // Only as far as the last arrival before it and the next one after it.
          const before = placeOf(stops, at(q), true), after = placeOf(stops, at(q)), size = Math.round(q.quantity * 1e6);
          let first = before ? placeOf(times, stops[before - 1], true) : 0;
          const end = after < stops.length ? placeOf(times, stops[after]) : row.length;
          if (its >= 0) {
            if (its < first || its >= end) continue;
            let from = its;
            for (let sum = sizes[its]; from > first && sum + sizes[from - 1] <= size;) sum += sizes[--from];
            first = from;
          }
          for (let i = first, j = first, sum = 0; j < end && (its < 0 || i <= its); j++) {
            sum += sizes[j];
            while (i <= j && sum > size) sum -= sizes[i++];
            if (i > j) sum = 0;
            if (sum === size && i <= j && (its < 0 || (i <= its && j >= its)) && (i === j || lineOf(q, row, i, j)) && !(only && (its < 0 ? row.slice(i, j + 1) : [q]).every(y => y.taken)) &&
              !row.slice(i, j + 1).some(x => packedSince(q, x) || packedSince(x, q))) return at(row[j]) > at(q) ? row[j] : q;
          }
        }
      }
    }
    return null;
  }
  // What had left by then was not put into a container afterwards. Only an order
  // may be written before its goods are packed.
  function packedSince({ scan, load }, { scan: later, load: m }) {
    return !load && m && scan.leaving && scan.ev.type !== 'TransactionEvent' && (m.from > scan.time || added(m, scan.time, later.time) > 0);
  }
  // Where in a list in order of time this moment begins, or where it is over.
  function placeOf(times, time, over = false) {
    let from = 0, to = times.length;
    while (from < to) {
      const middle = (from + to) >> 1;
      if (over ? times[middle] <= time : times[middle] < time) from = middle + 1; else to = middle;
    }
    return from;
  }
  function lineOf(q, row, i, j) {
    if (q.load || row.slice(i, j + 1).some(x => x.scan.ev.type === q.scan.ev.type)) return false;
    return !(row[j].scan.time < q.scan.time && row[j + 1]?.scan.time < q.scan.time) && !(row[i].scan.time > q.scan.time && row[i - 1]?.scan.time > q.scan.time);
  }

  // One running balance per lot and unit, in time order: how much is here, and
  // how much is on its way or at another place. A process may use what was
  // shipped, because the other place does not always record the arrival. Only
  // what was made here or has come back can leave (again).
  function bookOf(id) {
    if (books.has(id)) return books.get(id);
    // A lot that was made in a process is often commissioned as well: the same
    // goods. Rework gives back what it took, so it is no other source.
    const outputs = makes.get(id) || [], own = outputs.some(x => !wentInto(processOf.get(x.eventID), id).length);
    const source = [...(own ? [] : births.get(id) || []), ...outputs].filter(x => !x.serial), moves = flow.get(id) || [], poured = new Set(), steps = [];
    for (const x of source) steps.push({ way: 'made', time: x.time, quantity: x.quantity, uom: x.uom, eventID: x.eventID });
    for (const x of uses.get(id) || []) {
      // A drum that feeds two batches is emptied once.
      if (x.serial || x.told || (x.membership && poured.has(x.membership))) continue;
      if (x.membership) poured.add(x.membership);
      steps.push({ way: 'used', time: x.time, quantity: x.quantity, uom: x.uom, eventID: x.eventID, named: !x.membership && !x.total });
    }
    for (const q of moves) steps.push({ way: q.scan.leaving ? 'shipped' : 'received', time: q.scan.time, quantity: q.quantity, uom: q.uom, eventID: q.scan.eventID, load: q.load });
    const arrived = moves.filter(q => !q.scan.leaving), unclear = source.some(x => x.quantity === null) ||
      (!source.length && (!arrived.length || arrived.some(q => q.quantity === null) || sameTwice(arrived, moves.filter(q => q.scan.leaving)) !== null));
    const book = { source: source.length > 0, unclear, emptied: [], units: [] };
    books.set(id, book);
    const uoms = new Set(steps.filter(x => x.quantity !== null).map(x => x.uom));
    for (const uom of uoms) book.units.push(balanceOf(id, book, uom, steps));
    return book;
  }
  function balanceOf(id, book, uom, steps) {
    const unit = { uom, rows: [], short: null }, where = new Map(), order = ['made', 'used', 'shipped', 'received'];
    const less = (a, b) => (b ? Number(addUp([a, -b])) : a), more = (a, b) => Number(addUp([a, b])), byName = steps.filter(x => x.named);
    let here = 0, away = 0, origin = 0, used = 0, shipped = 0, returned = 0;
    // Output is often booked at the end of the day, after the first truck.
    let late = Number(addUp([0, ...steps.filter(x => x.way === 'made' && x.quantity !== null && x.uom === uom).map(x => x.quantity)]));
    // A load that has left and not come back only brings what was added since.
    const amount = x => (x.load && where.get(x.load)?.away ? added(x.load, where.get(x.load).time, x.time) ?? 0 : x.quantity ?? 0);
    const enough = x => (x.way === 'used' ? more(more(here, late), away) >= amount(x) : x.way === 'shipped' ? more(here, late) >= amount(x) : true);
    const lacking = x => {
      const made = more(origin, late);
      if (!unit.short && book.source && made && !book.unclear) unit.short = { eventID: x.eventID, made, used, shipped, ...(returned ? { returned } : {}), ...(uom === null ? {} : { uom }) };
    };
    function apply(x) {
      const n = amount(x);
      if (x.way === 'made') { here = more(here, n); origin = more(origin, n); late = less(late, n); return; }
      if (x.way === 'used') {
        const far = Math.min(n, away), near = Math.min(less(n, far), more(here, late)), lacks = !enough(x);
        away = less(away, far);
        here = less(here, near);
        used = more(used, n);
        if (lacks) lacking(x);
        return;
      }
      if (x.way === 'received') {
        const known = x.load && where.get(x.load);
        if (x.load) where.set(x.load, { away: false, time: x.time });
        if (known && !known.away) return;
        // Nobody wrote down how much came back: it may be all of it.
        const back = x.quantity === null ? away : Math.min(x.quantity, away), rest = x.quantity === null ? 0 : less(x.quantity, back);
        here = more(here, back);
        away = less(away, back);
        returned = more(returned, back);
        if (!book.source) { here = more(here, rest); origin = more(origin, rest); }
        return;
      }
      if (x.load && emptied(x, n)) return;
      const lacks = !enough(x);
      if (x.load) where.set(x.load, { away: true, time: x.time });
      here = less(here, Math.min(more(here, late), n));
      away = more(away, n);
      shipped = more(shipped, n);
      if (lacks) lacking(x);
    }
    // The lot was used by name after it was put into this container, and nobody
    // recorded what was taken out. Can there be a full load left in it?
    function emptied(x, n) {
      const { load, quantity, time, eventID } = x;
      if (quantity === null || usedLoads.get(load) <= time) return false;
      const taken = byName.filter(y => y.time >= load.from && y.time <= time);
      if (!taken.length) return false;
      const vague = taken.some(y => y.quantity === null || y.uom !== uom), all = more(used, quantity);
      const say = (list, reason) => { book.emptied.push([list, { eventID, id, reason, container: load.container }]); return reason === 'GONE_BEFORE_SCAN'; };
      const known = !book.unclear && origin > 0;
      if (known && (all > origin || (vague && all === origin) || here < n)) return say(alerts, 'GONE_BEFORE_SCAN');
      // Enough of the lot for both: it may have been taken from here or not.
      return (vague || Number(addUp(taken.map(y => y.quantity))) >= quantity) && say(known ? notices : alerts, 'USED_LOT_MAY_REMAIN');
    }
    const todo = steps.filter(x => (x.quantity === null ? x.way !== 'made' : x.uom === uom)).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : order.indexOf(a.way) - order.indexOf(b.way)));
    for (let i = 0; i < todo.length;) {
      // At one instant, take first what the balance allows.
      const { time } = todo[i], now = [];
      while (i < todo.length && todo[i].time === time) now.push(todo[i++]);
      while (now.length) apply(now.splice(Math.max(0, now.findIndex(enough)), 1)[0]);
      unit.rows.push({ time, here, all: more(here, away) });
    }
    return unit;
  }
  // Is there some of this lot whose way the documents do not show? A departure
  // or use that comes later also shows that it was still here.
  function amountOpen(id, word, time) {
    const book = bookOf(id);
    if (book.unclear) return true;
    if (word === 'RECEIPT') {
      const [total, got] = [perUnit(makes.get(id) || births.get(id) || []), perUnit(amountsOf.received.get(id) || [])];
      return !total.length || total.some(q => !got.some(x => x.uom === q.uom && x.quantity >= q.quantity));
    }
    return book.units.some(({ rows }) => {
      const left = row => (word === 'INPUT' ? row.all : row.here) > 0, next = rows.findIndex(row => row.time >= time);
      const before = rows[next < 0 ? rows.length - 1 : next - 1], later = next < 0 ? [] : rows.slice(next);
      return (before ? left(before) : later[0]?.time === time) && later.every(left);
    });
  }

  for (const { eventID, time, leaving, id } of closed) {
    const box = caseOf(id, x => openAt(x, leaving ? 'SHIPMENT' : 'RECEIPT', time, eventID)), fits = !box || box.candidates?.length > 0;
    if (box?.fine) continue;
    (fits && hides(filledBy(id, time), leaving ? eventID : null) ? alerts : notices)
      .push({ eventID, reason: 'NO_KNOWN_CONTENTS', id, ...(box && fits ? { candidates: box.candidates } : {}) });
  }

  // Amounts that may include affected things, and serials whose lot is not given.
  for (const s of scans) {
    const word = s.leaving ? 'SHIPMENT' : 'RECEIPT', stated = new Set(s.amounts.map(q => q.key));
    for (const id of s.view.vague) doubt(s.eventID, id, word, s.time, stated.has(id) && s.leaving);
    for (const id of [...s.items, ...s.view.nested]) {
      // A lot in the list of serials is still a lot.
      if (['lot', 'class'].includes(describe(id).level)) doubt(s.eventID, id, word, s.time, null);
      else doubtSerial(s.eventID, id, word, s.time);
    }
  }
  // Can this affected thing have been in an amount that moved at that time? Not
  // before it was made, and not when the documents show where it went.
  function openAt(id, word, time, eventID) {
    if (!exists(id, time)) return false;
    if (amounted.has(id)) return amountOpen(id, word, time);
    if (gone(id) || gone(id, time)) return false;
    const seen = trail.get(id) || [];
    if (otherwise.has(id)) return false;
    if (word === 'SHIPMENT') {
      if (!seen.some(x => x.leaving)) return true;
      const [here, there] = stayed(id, time) ? [siteOf(eventID), siteOf(seen.at(-1).eventID)] : [];
      return here !== undefined && oneSite(here, there);
    }
    const own = lotOf.has(id); // the documents say which lot, so only its own arrival or use answers
    if (word === 'RECEIPT') return own ? seen.every(x => x.leaving) : !seen.length;
    return own || seen.every(x => !x.leaving) || (seen.findLast(x => x.time <= time)?.leaving === false && !seen.some(x => x.leaving && x.time > time));
  }
  function doubt(eventID, id, word, time, leaves = false) {
    opened(eventID, id, word, time);
    const open = x => openAt(x, word, time, eventID), found = [...mayInclude(id), ...lotless(id)].filter(open).sort();
    if (found.length) {
      alerts.push({ eventID, id, reason: describe(id).level === 'lot' ? 'LOT_' + word + '_MAY_INCLUDE_SERIAL' : 'CLASS_' + word + '_WITHOUT_LOT',
        candidates: found.length, examples: found.slice(0, 3) });
    }
    if (onlyItem(id, open)) alerts.push({ eventID, id: describe(id).item, reason: 'CLASS_WITHOUT_LOT', other: id });
    if (found.length) return;
    // A case with a serial number is asked about when it leaves. So is an
    // amount of cases; on a pallet, on arrival and in a process only when the
    // item inside is one of the affected ones: bought goods come in cases too.
    const box = leaves !== null && describe(id).level !== 'instance' && caseOf(id, open);
    if (box && !box.fine && (leaves || box.inside)) {
      // Cases that were there before the goods hold others, unless they carry
      // the same lot number: then more of them may have been packed since.
      const filled = box.named ? time : minBig(seenFirst(id) ?? time, time), fits = box.candidates.length > 0;
      (fits && hides(filled, word === 'RECEIPT' ? null : eventID) ? alerts : notices)
        .push({ eventID, reason: 'NO_KNOWN_CONTENTS', id, ...(fits ? { candidates: box.candidates } : {}) });
    }
  }
  function doubtSerial(eventID, id, word, time) {
    opened(eventID, id, word, time);
    const open = x => openAt(x, word, time, eventID);
    if (noLot(id, open)) alerts.push({ eventID, id, reason: 'SERIAL_WITHOUT_LOT', ...(reading.lotFields.has(id) && { lotField: reading.lotFields.get(id) }) });
    if (onlyItem(id, open)) alerts.push({ eventID, id: describe(id).item, reason: 'CLASS_WITHOUT_LOT', other: id });
  }
  for (const p of processes.values()) {
    if (!affected(p)) {
      for (const x of [...p.inputs, ...p.contents]) {
        if (affected(x.key) && notYet(x.key, x.time)) earlier(x.eventID, x.key);
        if (!x.serial) doubt(x.eventID, x.key, 'INPUT', x.time);
        else doubtSerial(x.eventID, x.key, 'INPUT', x.time);
      }
    }
    for (const x of p.contents) {
      if (x.serial && x.again && affected(x.key)) alerts.push({ eventID: x.eventID, id: x.key, reason: 'CONTENTS_USED_TWICE', container: x.container });
    }
    if (affected(p) && !before.has(p)) continue;
    // Only its name says that it is a container, and a case can be a part of the root.
    const guess = id => !packedIn(id) && !gapped.has(id) && likeBox(id);
    const list = x => ((before.has(p) && !guess(x.key)) || hides(filledBy(x.key, x.time), x.eventID) ? alerts : notices);
    for (const x of p.contents) {
      if (x.serial && !x.again && unseen(x.key, x.time, { nested: true, input: true }) === 'unknown') {
        list(x).push({ eventID: x.eventID, id: x.key, reason: 'UNKNOWN_INPUT_CONTENTS' });
      }
    }
    const brought = new Set(p.contents.map(x => x.container).filter(packedIn));
    for (const x of p.inputs) {
      if ((x.serial || x.single) && !brought.has(x.key) && unseen(x.key, x.time, { input: true }) === 'unknown') {
        list(x).push({ eventID: x.eventID, id: x.key, reason: 'UNKNOWN_INPUT_CONTENTS' });
      }
    }
  }

  // Only one half of a process is on record. What went in became something that
  // the documents do not connect with it, or they do not say what the product
  // was made of. With an output after the moment asked about, it was running.
  const eventOf = new Map(events.map(x => [x.ev.eventID, x.ev]));
  const running = new Set(until === null ? [] : h.effective.filter(ev => ev.type === 'TransformationEvent' && instant(ev.eventTime) > until &&
    things(ev, 'output').length).map(processID));
  for (const p of processes.values()) {
    const say = (list, reason, x, all) => list.push({ eventID: x.eventID, reason, transformationID: p.transformationID, ids: [...new Set(all.map(y => y.key))].slice(0, EXAMPLES) });
    if (!p.outputs.length) {
      const lost = [...p.inputs, ...p.contents].filter(x => affected(p) && affected(x.key) && !notYet(x.key, x.time) && !destroys(eventOf.get(x.eventID)));
      if (lost.length) say(running.has(p.id) ? notices : alerts, 'PROCESS_WITHOUT_OUTPUT', lost[0], lost);
    } else if (!p.inputs.length) {
      const x = p.outputs.find(y => hides(y.time, y.eventID));
      say(x || before.has(p) ? alerts : notices, 'PROCESS_WITHOUT_INPUT', x || p.outputs[0], p.outputs);
    }
  }

  // Events that the caller knows of and could not hand over. They can concern
  // these goods as long as the others do not say what became of all of them.
  if (options.notChecked) {
    const last = events.at(-1)?.time;
    (last !== undefined && (hides(last) || (resting ||= restingPlaces()).size) ? alerts : notices).push({ reason: 'OTHER_EVENTS_NOT_CHECKED', count: options.notChecked,
      detail: 'events that nothing connects with the goods were not looked at; goods can be in a container of which nobody recorded the contents' });
  }

  // Goods that were written into a container only after it had gone.
  const lateFor = (m, id) => {
    const past = (moves.get(m.container) || []).filter(s => s.time < m.from), last = past.at(-1);
    if (!last?.leaving || (reading.inside.get(m.container) || []).some(x => x.to !== null && x.to >= last.time && x.to <= m.from)) return;
    alerts.push({ eventID: m.addedBy, id, reason: 'PACKED_AFTER_LEAVING', container: m.container, left: last.eventID });
  };
  for (const id of since.keys()) {
    if (typeof id !== 'string') continue;
    const seen = new Set(), queue = left(id) && !amounted.has(id) ? [] : (reading.holding.get(id) || []).filter(m => m.serial || !shippedLoads.has(m));
    for (const m of queue) {
      if (seen.has(m)) continue;
      seen.add(m);
      lateFor(m, id);
      queue.push(...(reading.holding.get(m.container) || []).filter(x => met(m, x)));
    }
  }

  // A logistic unit that only passed at a step nobody can read, or was only
  // loaded, may have left with something in it that is not recorded. A crate goes
  // round: that it once arrived or left before does not answer for this load.
  for (const [id, list] of passing) {
    const once = describe(id).holds === 'always', last = once ? null : (moves.get(id) || []).reduce((t, s) => (t === null || s.time > t ? s.time : t), null);
    const all = last === null ? list : list.filter(x => x.time > last);
    if (!all.length || (once ? moves.has(id) : describe(id).scheme !== 'grai' && !likeBox(id))) continue;
    const known = reading.inside.has(id) || gapped.has(id), hidden = x => hides(known || !once ? x.time : all[0].time, x.eventID);
    const unknown = all.filter(x => unseen(id, x.time, { nested: x.view.nested.has(id) }) === 'unknown'), x = unknown.find(hidden) || unknown[0];
    if (x) (hidden(x) ? alerts : notices).push({ eventID: x.eventID, reason: 'NO_KNOWN_CONTENTS', id, bizStep: x.bizStep });
  }

  // Events about packing. Only those that concern this root are mentioned.
  for (const { ev, time, kind } of events) {
    if (ev.type !== 'AggregationEvent' && ev.type !== 'AssociationEvent') continue;
    const { eventID, action } = ev, { items, amounts } = named(ev);
    const list = things(ev, 'child'), parent = ev.parentID && keyOf(ev.parentID);
    const view = look(parent ? items.slice(1) : items, amounts, time);
    if (action === 'DELETE' && !list.length && touched(view)) notices.push({ eventID, reason: 'DELETE_ALL', id: parent });
    if (action !== 'OBSERVE') continue;
    if (touched(view)) notices.push({ eventID, reason: 'OBSERVATION_ONLY', ...(parent ? { id: parent } : {}) });
    if (!parent) continue;
    // Seen inside, but never recorded as put in: scans of the container miss
    // it, and so does a process that took the container with all that was in it.
    const known = new Set((reading.inside.get(parent) || []).filter(m => m.from <= time && (m.to === null || m.to >= time)).map(m => m.member));
    const loose = list.filter(x => !known.has(x.key));
    const missed = idsOf(look(loose.filter(x => x.serial).map(x => x.key), loose.filter(x => !x.serial), time));
    // Another amount of the same lot in the same load does not stand for this one.
    const shows = (s, id) => (amounted.has(id) ? [...s.view.counted].some(m => m.container === parent && m.member === id) : s.shown.has(id));
    if (missed.length && ((otherUses.get(parent) || []).some(x => x.time >= time) || [...(moves.get(parent) || []), ...(passing.get(parent) || [])]
      .some(s => s.eventID !== eventID && missed.some(id => !shows(s, id))))) {
      alerts.push({ eventID, reason: 'OBSERVED_NOT_PACKED', id: parent, ids: missed.slice(0, EXAMPLES), ...(kind ? { bizStep: kind } : {}) });
    }
  }
  // Where the wrong container was written, the records still have the thing in
  // another one, and what is put into it later seems to go wherever that one goes.
  const goesAlong = (id, time) => (reading.holding.get(id) || []).some(m => m.from <= time && (m.to === null || m.to > time) &&
    [...(moves.get(m.container) || []).map(x => x.time), ...(uses.get(m.container) || []).map(x => x.time - 1n)]
      .some(t => t > time && (m.to === null || t <= m.to) && touched(look([id], [], t))));
  for (const g of reading.gaps) {
    const { eventID, container, member } = g;
    if (member === null) {
      // It held something unknown. That matters if it had moved or been used
      // since it was last known to be empty.
      const empty = (reading.inside.get(container) || []).findLast(m => m.to !== null && m.to <= g.time)?.to ?? null;
      if ([...(moves.get(container) || []), ...(uses.get(container) || [])].some(x => x.time <= g.time && (empty === null || x.time >= empty) && hides(x.time, x.eventID))) alerts.push({ eventID, reason: 'UNMATCHED_DELETE_ALL', id: container });
    } else if (affected(member) || mayInclude(member).length || touched(look([member], [], g.time)) || goesAlong(member, g.time)) {
      alerts.push({ eventID, reason: 'UNMATCHED_DELETE', id: member, container });
    }
  }

  // ---- Summary. ----
  const ids = list => [...new Set(list)].filter(id => id !== root).sort();
  const all = [...processes.values()];
  const produced = ids([...all.flatMap(p => p.outputs.filter(x => x.serial).map(x => x.key)),
    ...[...lotSerials].filter(([lot]) => affected(lot)).flatMap(([, serials]) => [...serials.keys()])].filter(affected));
  const outputClasses = ids(all.flatMap(p => p.outputs.filter(x => !x.serial).map(x => x.key)).filter(affected));
  const contributingInputs = ids(all.flatMap(p => [...p.inputs, ...p.contents].map(x => x.key)).filter(id => before.has(id)));
  const transformations = all.filter(p => affected(p) || before.has(p)).map(p => {
    const contents = p.contents.filter(x => affected(x.key) || before.has(x.key))
      .map(x => ({ id: x.key, container: x.container, packedBy: x.addedBy, eventID: x.eventID }));
    return { events: p.events.map(e => e.eventID), balance: balance(p), ...(contents.length ? { contents } : {}) };
  });

  const lots = [...amounted].filter(affected).sort().map(id => {
    const [p, s, r] = [made, amountsOf.shipped, amountsOf.received].map(map => map.get(id) || []);
    return { id, ...(id === root ? { isRoot: true } : {}), produced: perUnit(p), shipped: perUnit(s), received: perUnit(r),
      unknownQuantity: [...p, ...s, ...r].some(q => q.quantity === null), notLeft: p.length ? restOf(id) : null };
  });
  for (const { id } of lots) {
    checkAmounts(id);
    if (otherUnits.has(id)) notices.push({ id, reason: 'LOT_UNITS_DIFFER', ...otherUnits.get(id) });
    if (noPlace.has(id)) notices.push({ id, reason: 'LOT_PLACE_NOT_STATED', ...noPlace.get(id) });
  }
  // Read as written down late, although no scan of it lies in between.
  const askedLate = new Set(alerts.filter(a => a.reason === 'LATE_TRANSFORMATION_INPUT').map(a => a.id));
  for (const p of all) {
    for (const id of p.late) if (id !== root && affected(id) && !askedLate.has(id)) notices.push({ eventID: p.outputs.find(x => x.key === id).eventID, id, reason: 'LATE_TRANSFORMATION_INPUT' });
  }
  function checkAmounts(id) {
    const out = amountsOf.shipped.get(id) || [], got = amountsOf.received.get(id) || [], all = flow.get(id) || [], back = all.filter(q => !q.scan.leaving), book = bookOf(id);
    for (const [list, x] of book.emptied) list.push(x);
    if (sameTwice(got, all.filter(q => q.scan.leaving))) notices.push({ id, reason: 'LOT_COUNTED_AT_EACH_SCAN', scans: got.length, arrivals: true });
    const twice = twiceOf(id), ended = endedTwice.get(id);
    if (twice || ended) alerts.push({ eventID: twice?.eventID ?? ended.eventID, id, reason: 'LOT_MAY_BE_COUNTED_TWICE' });
    // A process that names a container and an amount. Only what was made here has a rest to be wrong about.
    const asked = made.has(id) ? unclearOf(id) : [];
    for (const eventID of new Set(made.has(id) ? reading.restated.get(id) : [])) notices.push({ eventID, id, reason: 'LOT_NAMED_WITH_ITS_CONTAINER' });
    if (asked.length && restOf(id) === null) for (const eventID of new Set(asked.flatMap(x => x.eventIDs))) alerts.push({ eventID, id, reason: 'LOT_AMOUNT_UNCERTAIN' });
    if (twice && !twice.packed) return;
    // Where a record can mean less, only what is too much in any case counts.
    const short = twice || asked.some(x => !x.lost) ? null : book.units.find(u => u.short && out.some(q => q.uom === u.uom))?.short;
    // One record that wants more than was left when some had ended is told already.
    const more = short || (tooMany.has(id) && !alerts.some(x => x.id === id && x.reason === 'GONE_BEFORE_SCAN' && x.ended) ? tooMany.get(id) : null);
    if (more) alerts.push({ id, reason: 'LOT_LEFT_MORE_THAN_MADE', ...more });
    else if (made.has(id) && out.length > 1 && (sentOn.has(id) || back.some(b => out.some(q => q.scan.time >= b.scan.time)))) {
      notices.push({ id, reason: 'LOT_COUNTED_AT_EACH_SCAN', scans: out.length });
    }
  }

  // Goods that something else says are on their way or nearly so.
  // A serial is one thing: it left or it did not. An amount of a lot is
  // answered by the departure of that same load. Without a container, loading
  // is answered by a later departure of exactly that much, a sign of transport
  // by an earlier one, and a scan that gives no step by nothing. A load that is
  // still in its container has not left, or been used, in another one.
  const apart = (load, other, at) => load && other && load !== other && (load.to === null || load.to > at);
  const departures = [...scans.filter(s => s.leaving), ...withdrawn].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
    .flatMap(scan => scan.first.lots.map(q => ({ scan, id: q.epcClass, time: scan.time, stands: scan.view === scan.first, quantity: q.quantity ?? null, uom: q.uom ?? null, load: scan.first.loadOf.get(q) })));
  // Part of it left loose, and a container was packed after that: not one load.
  const mixed = list => list.some((d, i) => d.stands && list.slice(i + 1).some(x => packedSince(d, x)));
  // A despatch advice is often written before the truck leaves, so a later
  // departure answers it too. When nothing of a lot is left, all of it went,
  // unless some arrived last and was loaded again.
  const arrivedLast = (id, time) => { const last = flow.get(id)?.at(-1)?.scan; return last !== undefined && !last.leaving && last.time <= time; };
  function unanswered(list, what) {
    const taken = new Map(), out = new Map(), rest = new Map(), scanned = new Set(list.map(x => x.lot?.load).filter(Boolean));
    for (const x of list) {
      const { id, time, lot } = x;
      if (!lot) {
        if ((!left(id) || (what !== 'no step' && stayed(id, time))) && !(voidedAt.get(id) >= time) && !(uses.get(id) || []).some(u => u.time >= time)) out.set(id, x);
        continue;
      }
      if (made.has(id) && !remains(id) && !(what === 'loading' && arrivedLast(id, time))) continue;
      const known = taken.get(x.bizStep) || new Set(), either = ['despatch advice', 'source or destination'].includes(x.sign);
      const all = departures.filter(d => d.id === id && (what === 'loading' ? d.time >= time : d.stands && (lot.load || either || d.time <= time)));
      taken.set(x.bizStep, known);
      // The same container at the same step again is the same load.
      if (lot.load && (known.has(lot.load) || all.some(d => d.load === lot.load))) continue;
      // Destroyed since, before any of the lot left: it does not leave any more.
      const end = lot.load?.amounts.find(y => y.ended && y.time >= time)?.time;
      if (end !== undefined && !all.some(d => d.time >= time && d.time <= end)) continue;
      if (lot.load) known.add(lot.load);
      // An amount that nobody stated, in a container, only leaves with it.
      if (what === 'no step' || (lot.load && lot.quantity === null)) { out.set(id, x); continue; }
      const once = new Set(); // a container that is scanned at two steps leaves once
      const free = all.filter(d => !known.has(d) && !apart(lot.load, d.load, d.time) && (lot.quantity === null || (d.quantity !== null && d.uom === lot.uom)) &&
        (!d.load || (!once.has(d.load) && once.add(d.load))));
      const exact = free.find(d => lot.quantity === null || d.quantity === lot.quantity);
      if (exact) { known.add(exact); continue; }
      let n = 0, sum = 0;
      while (n < free.length && sum < lot.quantity) sum = Number(addUp([sum, free[n++].quantity]));
      if (n && sum === lot.quantity && !(what === 'loading' && mixed(free.slice(0, n)))) { for (const d of free.slice(0, n)) known.add(d); continue; }
      push(rest, JSON.stringify([id, x.bizStep ?? null, lot.uom]), x);
    }
    // Several loads that left together. A departure takes whole loads, the first
    // or the last of those that wait; anything else was not among them. Or all of
    // the loads left in all of the departures, whatever went with which. A
    // container that was full before the first of them is another load, and so
    // is everything that left after it, unless it had been loaded as well.
    const add = (a, b) => Number(addUp([a, b]));
    const run = (loads, amount) => { let n = 0, sum = 0; while (n < loads.length && sum < amount) sum = add(sum, loads[n++].lot.quantity); return n && sum === amount ? n : 0; };
    for (const all of rest.values()) {
      const { id, bizStep, lot: { uom } } = all[0], once = new Set();
      const next = what !== 'loading' || all.some(x => x.lot.quantity === null) ? [] : departures.filter(d => d.id === id && d.uom === uom && d.quantity !== null &&
        !taken.get(bizStep).has(d) && !all.some(x => apart(x.lot.load, d.load, d.time)) && (!d.load || (d.load.from >= all[0].time && !once.has(d.load) && once.add(d.load))));
      let waits = [], i = 0, sum = 0;
      for (const d of next) {
        for (; i < all.length && all[i].time <= d.time; i++) { waits.push(all[i]); if (sum !== null) sum = add(sum, all[i].lot.quantity); }
        const first = run(waits, d.quantity), last = first ? 0 : run(waits.toReversed(), d.quantity);
        waits = waits.slice(first, waits.length - last);
        sum = sum === null || sum < d.quantity ? null : add(sum, -d.quantity);
      }
      const others = () => departures.some(d => d.id === id && d.uom === uom && d.load && d.load.from < all[0].time && !scanned.has(d.load) && d.time >= all[0].time && d.time <= next.at(-1).time);
      if (i < all.length || (waits.length && (sum !== 0 || mixed(next) || others()))) out.set(id, all.at(-1));
    }
    return [...out.values()];
  }
  function open(found, reason, list) {
    if (!found.length) return;
    list.push({ reason, count: found.length, examples: found.slice(0, EXAMPLES).map(({ id, eventID, bizStep, sign: why, lot, alsoShipped }) => ({ id, eventID,
      ...(bizStep ? { bizStep } : {}), ...(why ? { sign: why } : {}), ...(lot && lot.quantity !== null ? { quantity: lot.quantity, uom: lot.uom } : {}),
      ...(alsoShipped === undefined ? {} : { alsoShipped }) })) });
  }
  open(unanswered(prepared, 'loading'), 'PREPARED_NOT_SHIPPED', alerts);
  open(unanswered(stepless, 'no step'), 'OBSERVED_WITHOUT_STEP', alerts);
  open(unanswered(hints, 'transport'), 'POSSIBLE_SHIPMENT', alerts);
  // What went to a shop and was sold there is counted in `shipped` already.
  const sold = [...otherwise.values()].map(x => ({ ...x, alsoShipped: left(x.id) }));
  open(sold, 'LEFT_BY_OTHER_STEP', notices);
  if (sold.length) notices.at(-1).alsoShipped = sold.filter(x => x.alsoShipped).length;
  notices.push(...cameBack.map(x => ({ ...x, reason: 'CAME_BACK' })));

  // Asked about a pallet, a crate or a case, or one came out of a process: the
  // trace follows the container, not what was in it. While everything stayed in
  // it that is the same. Goods that were taken out went their own way.
  const inBoxes = new Map(), onTheirOwn = new Map();
  for (const id of since.keys()) {
    if (typeof id !== 'string' || !reading.inside.has(id)) continue;
    const { holds, item } = describe(id), found = new Map(), queue = [[id, null]], seen = new Set();
    if (id !== root && holds !== 'always' && !(item && holds === 'maybe')) continue;
    for (const [at, outer] of queue) {
      for (const m of reading.inside.get(at) || []) {
        if (m.kind !== 'packed' || seen.has(m) || (outer && !met(m, outer))) continue;
        seen.add(m);
        if (!affected(m.member)) push(found, m.member, m);
        queue.push([m.member, m]);
      }
    }
    if (found.size) inBoxes.set(id, found);
  }
  for (const [id, found] of inBoxes) for (const key of found.keys()) push(onTheirOwn, key, id);
  const alone = new Set(); // box and member: a scan or another process that names the member and not the box
  for (const s of onTheirOwn.size ? scans : []) {
    for (const key of [...s.items, ...s.amounts.map(q => q.key)]) {
      for (const id of onTheirOwn.get(key) || []) {
        if (!s.items.includes(id) && !s.view.nested.has(id) && inBoxes.get(id).get(key).some(m => m.from <= s.time)) alone.add(id + ' ' + key);
      }
    }
  }
  for (const [id, found] of inBoxes) {
    const out = [], within = [];
    for (const [key, all] of found) {
      const lost = (uses.get(key) || []).some(x => !affected(processOf.get(x.eventID)) && all.some(m => m.from <= x.time));
      const less = all.some(m => (m.to !== null && !usedLoads.has(m)) || m.amounts.some((x, i) => i && !x.used && !x.ended && (x.quantity === null || x.quantity < m.amounts[i - 1].quantity)));
      if (lost || less || alone.has(id + ' ' + key)) out.push(key); else if (all.some(m => m.to === null)) within.push(key);
    }
    const [list, keys] = out.length ? [alerts, out] : [notices, within];
    if (keys.length) list.push({ reason: 'CONTENTS_NOT_FOLLOWED', id, contents: keys.length, ids: keys.sort().slice(0, EXAMPLES) });
  }

  // The number of a thing ended, and nothing says that the thing was destroyed.
  // It may go on under a new number.
  let numbers = null;
  for (const [id, list] of ends) {
    const last = list.at(-1);
    if (!affected(id) || notYet(id, last.time) || last.scrapped || last.sold || left(id) || !gone(id) || (uses.get(id) || []).some(x => x.time >= last.time)) continue;
    const candidates = freshNumbers(id, last.time);
    (candidates.length ? alerts : notices).push({ reason: 'ENDED_NOT_DESTROYED', id, eventID: last.eventID, ...(candidates.length ? { candidates: candidates.slice(0, 3) } : {}) });
  }
  // Numbers of the same item that were first seen since, with no origin and no
  // other lot on record.
  function freshNumbers(id, time) {
    const { item } = describe(id), own = lotOf.get(id);
    if (!item || seenFirst(id) === null) return [];
    if (!numbers) {
      numbers = new Map();
      for (const key of firstSeen.keys()) if (describe(key).level === 'instance' && describe(key).item) push(numbers, describe(key).item, key);
    }
    return (numbers.get(item) || []).filter(x => x !== id && !affected(x) && seenFirst(x) >= time && !ownOrigin(x) &&
      (!own || !lotOf.has(x) || [...lotOf.get(x)].some(lot => own.has(lot)))).sort();
  }
  const packingAmounts = packing.relevant(affected, notYet, alerts);
  const clock = options.clockSkewMs ? clockSensitivity(events, moves, look, reading, alerts, options) : null;
  const handover = options.handover ? handoverOf(flow, alerts, { full: options.disclosure === true, allowSplitHandover: options.allowSplitHandover === true }) : null;
  const finished = merge(alerts);
  // A step outside the standard may mean that goods left. That is a question
  // only about goods of which the documents do not say what became of them.
  const usedLater = x => x.lot && x.lot.quantity !== null && (uses.get(x.id) || []).some(u => u.time >= x.time && u.quantity === x.lot.quantity && u.uom === x.lot.uom && !apart(x.lot.load, u.membership, u.time));
  for (const [bizStep, eventIDs] of foreign) {
    const marks = odd.filter(x => x.bizStep === bizStep && !usedLater(x));
    const ids = new Set(unanswered(marks, 'no step').map(x => x.id).filter(remains));
    if (ids.size) {
      finished.push({ reason: 'UNKNOWN_BUSINESS_STEP', bizStep, count: ids.size,
        eventIDs: [...new Set(marks.filter(x => ids.has(x.id)).map(x => x.eventID))].slice(0, EXAMPLES), ids: [...ids].slice(0, EXAMPLES) });
    } else {
      notices.push({ reason: 'UNKNOWN_BUSINESS_STEP', bizStep, count: steps.get(bizStep).things.size + steps.get(bizStep).lots.size, eventIDs: eventIDs.slice(0, EXAMPLES) });
    }
  }

  // Made, and no scan shows that it left. Goods that went into a later process
  // are in its products; they are counted apart, and so are those that ended.
  // A lot of which only a part has left or was used still has a rest that is
  // here. When that rest is no more than its serials here, they stand for it.
  const covers = (id, b) => {
    const a = perUnit(made.get(id) || []);
    return a.length === 1 && b.length === 1 && a[0].uom === b[0].uom && b[0].quantity >= a[0].quantity;
  };
  const fullyUsed = id => covers(id, perUnit(usedOnce(id)));
  const away = id => otherwise.has(id) && (!amounted.has(id) || covers(id, [otherwise.get(id).lot]));
  const waiting = [...produced, ...(affected(root) && !amounted.has(root) && reading.seen.has(root) ? [root] : [])].filter(id => !left(id));
  const here = waiting.filter(id => !gone(id) && !away(id)), hereSet = new Set(here);
  const lotsHere = [...outputClasses, ...(made.has(root) ? [root] : [])].filter(id => {
    const rest = restOf(id), serials = [...(lotSerials.get(id)?.keys() || [])].filter(x => hereSet.has(x)).length;
    if (rest) return rest.some(q => q.uom !== null || q.quantity > serials);
    return someLeft.has(id) ? someLeft.get(id) : !left(id) && !fullyUsed(id) && !away(id);
  });
  // What became of the others that did not leave: used, or ended for good.
  const byTimeOnly = (a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0);
  const fate = id => { const last = [...(uses.get(id) || []), ...(ends.get(id) || [])].sort(byTimeOnly).at(-1); return last.sold === undefined ? 'used' : last.sold ? 'sold' : 'ended'; };
  const fates = [...waiting.filter(id => gone(id) && !otherwise.has(id)).map(fate), ...outputClasses.filter(id => !left(id) && !lotsHere.includes(id) && !otherwise.has(id))
    .map(id => (used.has(id) ? 'used' : endedLots.has(id) ? 'ended' : 'sold'))];
  const notLeft = { things: here.length, lots: lotsHere.length, used: fates.filter(x => x === 'used').length, ended: fates.filter(x => x === 'ended').length,
    examples: [...here, ...lotsHere].slice(0, EXAMPLES) };
  const homes = new Map(), sentOf = new Map();
  let carried = null; // see lotHomes(), beyond() and carriedOff()
  if (here.length + lotsHere.length) {
    notices.push({ reason: 'NOT_SEEN_LEAVING', count: here.length + lotsHere.length, examples: notLeft.examples, ...lastPlaces([...here, ...lotsHere]) });
  }
  // What was sold before it arrived anywhere had left, though not in a shipment.
  const soldBefore = id => seenAt.get(id)?.some(x => x.way === 'other' && x.time <= trail.get(id)[0].time);
  const still = new Set([...here, ...lotsHere]), arrived = [...received, ...receivedLots].filter(id => !left(id) && !(trail.has(id) && soldBefore(id)));
  const strayed = movedAway(arrived.filter(id => still.has(id)));
  for (const [list, ids] of [[finished, arrived.filter(id => strayed.has(id))], [notices, arrived.filter(id => id !== root && !strayed.has(id))]]) {
    if (ids.length) list.push({ reason: 'ARRIVED_WITHOUT_LEAVING', count: ids.length, examples: ids.slice(0, EXAMPLES) });
  }
  // Goods without a departure that another company has, or has used. An arrival
  // there is told above, and what was sold or destroyed is counted by itself.
  const spent = id => !left(id) && !otherwise.has(id) && !still.has(id);
  const inProducts = [...waiting.filter(id => spent(id) && gone(id) && fate(id) === 'used'), ...outputClasses.filter(id => spent(id) && used.has(id)),
    ...(amounted.has(root) && spent(root) && (used.has(root) || !endedLots.has(root)) ? [root] : [])];
  const inPart = [...outputClasses, ...(amounted.has(root) ? [root] : [])].filter(left); // more can be there than had left
  const astray = [...new Set([...here, ...lotsHere, ...inProducts, ...inPart])].filter(id => !strayed.has(id))
    .map(id => [id, amounted.has(id) ? lotElsewhere(id) : elsewhereNow(id)]).filter(([, x]) => x);
  if (astray.length) {
    finished.push({ reason: 'ELSEWHERE_WITHOUT_LEAVING', count: astray.length, examples: astray.slice(0, EXAMPLES).map(([id, { places, eventID }]) => ({ id, place: places[0], eventID })) });
  }
  // The records that show something, and of these the ones that say where. Not
  // the process that took what was asked about: that is where it ends, not where
  // it went. Before a process made it, nobody had more of it than its number.
  function wayOf(id) {
    const way = spots.get(id) || [];
    if (id !== root) return way;
    const first = (makes.get(id) || []).filter(x => !wentInto(processOf.get(x.eventID), id).length).map(x => x.time).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0];
    return way.filter(x => !(x.time < first && x.adds)).map(x => (x.time < first ? { ...x, early: true } : x));
  }
  function ending(id, x) { return id === root && x.process !== null && !x.makes.has(id); }
  function placed(id) { return wayOf(id).filter(x => x.places.length && !ending(id, x)); }
  function awayFrom(list, x) {
    return list.length > 0 && list.every(home => home.every(a => x.places.every(b => otherCompany(a, b))));
  }
  // Where an amount belongs: where it was made, or else where it was seen first
  // and where it was delivered. What no process made is material: it belongs where
  // a process took it, and only its maker is somebody else.
  function lotHomes(id) {
    if (!homes.has(id)) {
      const way = placed(id).filter(x => !x.early), born = new Set((births.get(id) || []).map(x => x.eventID));
      const own = way.filter(x => (makes.has(id) ? x.makes.has(id) && !wentInto(x.process, id).length : born.has(x.eventID)));
      homes.set(id, [...(own.length ? own : way.slice(0, 1)), ...(made.has(id) ? [] : way.filter(x => ARRIVES.has(x.kind)))].map(x => x.places).concat(ownOrigin(id) ? [] : [...takenAt.values()]));
    }
    return homes.get(id);
  }
  // Parts of an amount can be at any of its places.
  function lotElsewhere(id) {
    return placed(id).find(x => awayFrom(lotHomes(id), x) && beyond(id, x)) || null;
  }
  // The first known place of a thing against the last one, so that goods that
  // were in a laboratory and are back are no question.
  function elsewhereNow(id) {
    const lots = [...(lotOf.get(id) || [])].filter(affected), early = [];
    if (lots.some(lot => shippedLots.has(lot) || SOLD.has(otherwise.get(lot)?.bizStep))) return null; // it went with its lot
    let home = null, last = null, way = null, ended = false, inside = false;
    for (const x of wayOf(id)) {
      if (x.early) { early.push(x); continue; }
      // Inside a product that has left it goes with that, until it is taken out.
      const out = x.makes.has(id);
      if (inside && !out) continue;
      // What was sold or collected and then received is where it was brought.
      if (OTHER_WAYS_OUT.has(x.kind)) way = x.kind;
      if (inside || (way && ARRIVES.has(x.kind))) way = home = null;
      inside = x.process !== null && !out && carriedOff().has(x.process);
      ended = x.ended;
      if (!x.places.length || ending(id, x)) continue;
      home ||= x.places;
      last = x;
    }
    if (!last || ended || SOLD.has(way)) return null;
    // One of a lot, named here for the first time, had been where its lot was.
    const from = makes.has(id) ? [] : lots.flatMap(lotHomes), where = from.length ? from : [...(home ? [home] : []), ...(ownOrigin(id) ? [] : takenAt.values())];
    return awayFrom(where, last) ? last : early.find(x => x.places.length && awayFrom(where, x)) || null;
  }
  // The processes of which something has left since, also as a part of something else.
  function carriedOff() {
    if (carried) return carried;
    const away = id => left(id) || otherwise.has(id) || !!seenAt.get(id)?.some(x => SOLD.has(x.kind));
    carried = new Set(all.filter(p => p.outputs.some(x => away(x.key) || [...(lotSerials.get(x.key)?.keys() || [])].some(away))));
    for (const p of carried) for (const x of [...p.inputs, ...p.contents]) for (const y of makes.get(x.key) || []) carried.add(processOf.get(y.eventID));
    return carried;
  }
  // Does this record show more of a lot than had left? Its serials that left
  // count too, and so does what was sold or what went into cases that left. Two
  // scales seldom agree, so a weight has to be more by a twentieth.
  function beyond(id, x) {
    if (!sentOf.has(id)) {
      const serials = [...(lotSerials.get(id)?.keys() || [])].filter(left).length;
      const cased = y => carriedOff().has(processOf.get(y.eventID)) && processOf.get(y.eventID).outputs.some(({ key }) => describe(key).item && describe(key).holds === 'maybe' && inner(key) === inner(id));
      const sent = [...(amountsOf.shipped.get(id) || []), ...(perStep.get(id) || []).filter(y => SOLD.has(y.bizStep)).map(y => y.lot), ...(serials ? [{ quantity: serials, uom: null }] : []),
        ...(describe(id).item ? usedOnce(id).filter(cased) : [])];
      sentOf.set(id, { none: !sent.length, unknown: sent.some(q => q.quantity === null), sums: perUnit(sent) });
    }
    const { none, unknown, sums } = sentOf.get(id);
    return none || (!unknown && perUnit(amountIn(x, id)).some(q => q.quantity > (sums.find(y => y.uom === q.uom)?.quantity ?? Infinity) * (q.uom === null ? 1 : 1.05)));
  }
  function amountIn({ into, out, lots }, id) {
    if (!into) return lots.filter(q => q.epcClass === id).map(q => ({ quantity: q.quantity ?? null, uom: q.uom ?? null }));
    const taken = into.filter(x => x.key === id);
    return taken.length ? taken.filter(x => !x.told) : out.filter(x => x.key === id);
  }
  // Where the rest of a lot was last seen: back from the last record until the
  // amounts, one for each place, are all of it. Once a part has left, only places
  // where the lot had been before, or where more stands than had left.
  function lotPlaces(id) {
    const way = placed(id), sent = way.findIndex(x => LEAVES.has(x.kind)), before = new Set(way.slice(0, sent + 1).map(x => x.places[0]));
    const rest = restOf(id) || perUnit(made.get(id) || []), found = new Set(), counted = new Map();
    for (const x of way.filter(x => x.makes.has(id) || before.has(x.places[0]) || beyond(id, x)).reverse()) {
      const [place] = x.places;
      found.add(place);
      if (LEAVES.has(x.kind) || counted.has(place)) continue;
      const amounts = amountIn(x, id);
      counted.set(place, amounts);
      const sums = perUnit([...counted.values()].flat());
      if (amounts.some(q => q.quantity === null) || rest.every(q => sums.some(y => y.uom === q.uom && y.quantity >= q.quantity))) break;
    }
    return [...found];
  }
  function lastPlaces(ids) {
    const counts = new Map();
    for (const id of ids) {
      for (const place of amounted.has(id) ? lotPlaces(id) : placed(id).slice(-1).map(x => x.places[0])) counts.set(place, (counts.get(place) || 0) + 1);
    }
    const lastSeen = [...counts].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0])).map(([place, count]) => ({ place, count })), more = lastSeen.length - EXAMPLES;
    return { ...(lastSeen.length ? { lastSeen: lastSeen.slice(0, EXAMPLES) } : {}), ...(more > 0 ? { morePlaces: more } : {}) };
  }
  // Those of these things that arrived at another place than the one at which
  // the documents had them before, or in an arrival that names a sender: they
  // have left, although no scan says so. What was bought in was nowhere before.
  function movedAway(ids) {
    const order = new Map(events.map((x, i) => [x.ev.eventID, i])), seen = new Map(ids.map(id => [id, new Map()])), found = new Set();
    if (ids.length) events.forEach(({ ev }, i) => {
      const { items, amounts } = named(ev);
      for (const id of [...items, ...amounts.map(q => q.key)]) seen.get(id)?.set(i, false);
    });
    for (const [id, all] of seen) {
      const scans = amounted.has(id) ? (flow.get(id) || []).map(q => q.scan) : trail.get(id) || [];
      for (const s of scans) if (!s.leaving) all.set(order.get(s.eventID), true);
      let known = false, last = null;
      for (const i of [...all.keys()].sort((a, b) => a - b)) {
        const { ev } = events[i], place = siteOf(ev.eventID);
        if (all.get(i) && known && (transfer(ev) || (last !== null && place !== null && place !== last))) found.add(id);
        known = true;
        last = place ?? last;
      }
    }
    return found;
  }
  // What was asked about is counted when it moved itself. Next to its products
  // the number could be taken for one of them.
  const countedIn = Object.entries({ shipped, shippedLots, received, receivedLots }).filter(([, set]) => set.has(root)).map(([field]) => field);
  if (countedIn.length && produced.length + outputClasses.length) notices.push({ reason: 'ROOT_ITSELF_MOVED', id: root, countedIn });

  const observed = reading.seen.has(root) || lotSerials.has(root);
  // The documents name it, and no process took it and no scan shows that it left.
  if (observed && !produced.length && !outputClasses.length && !uses.has(root) && !left(root) && !still.has(root) && !gone(root) && !otherwise.has(root)) {
    notices.push({ reason: 'NOT_SEEN_USED', id: root });
  }
  if (!observed) finished.push({ reason: 'ROOT_NOT_OBSERVED', ...lookalikes(reading, root) });
  else if (describe(root).item === root && describe(root).level === 'class') {
    const finer = [...reading.seen].filter(id => id !== root && describe(id).item === root && !affected(id)).sort();
    if (finer.length) finished.push({ reason: 'CLASS_ROOT_NOT_EXPANDED', count: finer.length, examples: finer.slice(0, EXAMPLES) });
  }
  const flags = [...status].filter(([id, ds]) => affected(id) && ds.size)
    .map(([id, ds]) => ({ id, set: [...ds.keys()].sort(), events: [...new Set(ds.values())] }));
  const scope = observed ? [root, ...produced, ...outputClasses, ...contributingInputs] : [];
  const packaging = holders(reading, 'packed', scope);
  const relevant = [...scope, ...packaging.map(x => x.parent)];
  const associations = holders(reading, 'attached', relevant);
  const near = new Set([...relevant, ...associations.map(x => x.parent)]);
  const keysOf = ev => { const { items, amounts } = named(ev); return [...items, ...amounts.map(q => q.key)]; };
  const about = keys => keys.some(id => near.has(id) || affected(id));

  // An identifier that cannot be read may be another name of something here.
  const broken = new Map(reading.problems.map(x => [x.id, x.reason]));
  if (describe(root).problem) broken.set(root, describe(root).problem);
  // A company may name its goods below a GTIN, such as /units/17. A record that
  // does so throughout is complete, and only what is not seen leaving is asked about.
  const own = new Set(reading.problems.filter(x => x.own).map(x => x.id));
  const linked = new Set(own.has(root) ? [] : [root]);
  if (broken.size) {
    // While something affected is not seen leaving, a name that nobody can read
    // may be that thing, or what it is packed in, once it moved, was packed or
    // was used. Not when its item can be read and is none of those in question.
    const got = perUnit(amountsOf.received.get(root) || []), spent = perUnit(usedOnce(root));
    const usedUp = spent.length > 0 && got.every(q => spent.some(x => x.uom === q.uom && x.quantity >= q.quantity));
    const rest = observed && amounted.has(root) && !lotSerials.has(root) && !left(root) && !usedUp;
    const open = here.length + lotsHere.length > 0 || rest;
    if (rest) still.add(root);
    const items = new Set([...near].map(id => describe(id).item));
    const hidden = id => open && (itemText(id) === null || items.has(itemText(id)));
    const travelled = new Set([...scans.flatMap(s => [...s.items, ...s.view.nested, ...s.view.vague]), ...passing.keys()]);
    for (const { ev } of events) {
      const keys = keysOf(ev), close = about(keys);
      const moved = new Set(ev.type === 'TransformationEvent' ? things(ev, 'input').map(x => x.key) : /^A/.test(ev.type) ? keys : []);
      for (const id of keys) if (broken.has(id) && ((own.has(id) ? still.has(id) : close) || ((moved.has(id) || travelled.has(id)) && hidden(id)))) linked.add(id);
    }
  }
  const unread = [...broken].sort(([a], [b]) => compareText(a, b)).map(([id, detail]) => ({ id, reason: 'UNRESOLVED_EPC_SCHEME', detail }));
  finished.push(...merge(unread.filter(x => linked.has(x.id))));
  notices.push(...unread.filter(x => !linked.has(x.id)));

  // What the reader noticed. A disposition whose prefix nobody declared may be
  // one that this report would have listed.
  const seen = new Map(events.map(({ ev }) => [ev.eventID, ev]));
  const noted = passOn(h, (id, gone, name) => {
    const ev = seen.get(id) || (gone && (until === null || instant(gone.eventTime) <= until) ? gone : null);
    return ev ? about(name === undefined ? keysOf(ev) : [keyOf(name), ...reading.lots.get(keyOf(name))?.keys() || []]) : undefined;
  }, {
    UNDECLARED_PREFIX: (close, where) => close && /\.(?:disposition|persistentDisposition)$/.test(where) && 'alert' });
  finished.push(...noted.alerts);
  notices.push(...noted.notices);

  const reported = new Set(all.filter(p => affected(p) || before.has(p)).map(p => p.id));
  const review = recordReview(h, until, [root, ...scope], reading, reported);
  finished.push(...review.alerts);
  const aliases = reading.aliases.slice();
  if (asked !== root && !aliases.some(x => x.from === asked)) aliases.unshift({ from: asked, to: root });
  const out = {
    schema: 'epcis/trace/2.0', root, at: at ?? null, ...(options.inputAmount ? { inputAmount: options.inputAmount } : {}), observed, reviewRequired: finished.length > 0,
    counts: { produced: produced.length, producedLots: outputClasses.length, shipped: shipped.size, shippedLots: shippedLots.size,
      received: received.size, receivedLots: receivedLots.size,
      nonConformant: flags.filter(f => f.set.includes('non_conformant')).length },
    produced, outputClasses, contributingInputs, transformations, shipped: [...shipped].sort(), received: [...received].sort(), lots, notLeft,
    steps: [...steps].map(([bizStep, seen]) => ({ bizStep, things: seen.things.size, lots: seen.lots.size }))
      .sort((a, b) => compareText(a.bizStep ?? '', b.bizStep ?? '')),
    shipments, receipts, voided, flags, packaging, associations, transactions: transactions.entries(relevant), aliases,
    ...(packingAmounts.length ? { packingAmounts } : {}),
    ...(handover ? { handover } : {}),
    ...(clock ? { clockSensitivity: clock } : {}),
    alerts: finished, notices: merge(notices),
  };
  if (options.disclosure === true) {
    out.evidencePolicy = { schema: 'epcis/trace-review/1.1', singleParent: options.singleParent === true,
      recordWindow: h.asOf?.recordTime ? { at: h.asOf.recordTime, unknown: review.unknown, later: review.later } : null };
  }
  if (options.leadTime === true) {
    out.leadTime = leadTimeOf(review.history, asked, { ...options, at });
    if (h.asOf?.recordTime) {
      // The lower-level fold diagnostic keeps IDs for local reconciliation.
      // The trace surface discloses a reason only, even with --lead-time.
      const reasons = new Set(out.leadTime.missing.map(m => m.reason));
      out.leadTime.missing = [...reasons].sort().map(reason => ({ node: null, reason }));
    }
  }
  return out;
}

// The key of the trade item in a name that cannot be read as a whole, or null
// when that part cannot be read either.
function itemText(id) {
  const [, prefix, ref] = /^urn:epc:(?:id|class|idpat):(?:sgtin|lgtin|upui):(\d{6,12})\.(\d{1,7})\./i.exec(id) || [];
  if (prefix) return describe('urn:epc:idpat:sgtin:' + prefix + '.' + ref + '.*').item;
  const [, gtin] = /^https?:[^?#]*\/(?:01|gtin)\/(\d{8}|\d{12,14})(?:\/|$)/i.exec(id) || [];
  return gtin ? describe('https://id.gs1.org/01/' + gtin).item : null;
}

// Up to three things in the documents that the reader may have meant.
function lookalikes(reading, root) {
  const wanted = describe(root), group = typed(root)?.group, found = [];
  const fine = d => (d.parts?.length > 1 ? d.parts[1].join(' ').toLowerCase() : null);
  for (const id of new Set([...reading.seen, ...reading.lots.keys()])) {
    const d = describe(id);
    const why = id.toLowerCase() === root.toLowerCase() ? 'other letter case'
      : group && typed(id)?.group === group && almostTheSame(id, root) ? 'other signs or zeros'
      : fine(wanted) && fine(d) === fine(wanted) ? 'same number, other item'
        : wanted.item && d.item === wanted.item ? 'same item' : null;
    if (why) found.push({ id, why });
  }
  const rank = ['other letter case', 'other signs or zeros', 'same number, other item', 'same item'];
  found.sort((a, b) => rank.indexOf(a.why) - rank.indexOf(b.why) || compareText(a.id, b.id));
  return found.length ? { candidates: found.slice(0, 3) } : {};
}

// ---------------------------------------------------------------------------
// lineageLeadTime (opt-in): critical-path lead time over transformation groups
// ---------------------------------------------------------------------------

function minBig(a, b) { return a < b ? a : b; }
function maxBig(a, b) { return a > b ? a : b; }
function roundMinutes(diff) { return Number((Number(diff) / 60000000).toFixed(6)); }

// Alerts of a trace that can mean that a process is missing, although they are
// not about the event of a process.
const MAY_HIDE_A_PROCESS = new Set(['ROOT_NOT_OBSERVED', 'CLASS_ROOT_NOT_EXPANDED', 'CONTAINER_WITHOUT_SERIAL', 'UNRESOLVED_EPC_SCHEME', 'MISSING_ORIGINALS',
  'OBSERVED_NOT_PACKED', 'UNMATCHED_DELETE', 'UNMATCHED_DELETE_ALL', 'ORDER_AT_SAME_TIME_UNKNOWN', 'PACKING_CYCLE', 'IDENTIFIER_ALMOST_THE_SAME']);

/**
 * The lead time as a report of its own: what leadTimeOf() says, and why it may
 * be wrong. A trace with a lead time has these findings among its own alerts.
 */
function lineageLeadTime(input, root, options = {}) {
  const h = Array.isArray(input) ? foldState(input, options.fold || {}) : input;
  const { schema, root: key, complete, ...rest } = leadTimeOf(h, root, options);
  const until = options.at === undefined || options.at === null ? null : instant(options.at, 'at');
  const events = new Map((h.effective || []).filter(ev => until === null || instant(ev.eventTime) <= until).map(ev => [ev.eventID, ev]));
  // Without a hidden or missing record the same history can be traced.
  const known = complete || rest.missing.every(x => ['NO_TRANSFORMATION_PATH', 'PROCESS_WITHOUT_OUTPUT'].includes(x.reason));
  const process = x => events.get(x.eventID)?.type === 'TransformationEvent';
  const doubts = known ? trace(h, root, options.at ?? undefined).alerts.filter(x => !ABOUT_THE_COUNT.has(x.reason) &&
    (MAY_HIDE_A_PROCESS.has(x.reason) || process(x) || x.examples?.some(process) || x.count > EXAMPLES)) : [];
  const way = new Set(rest.criticalPath.map(x => x.node));
  // The trace has said which goods may have another name.
  const noted = passOn(h, (id, gone, name) => (events.has(id) ? name === undefined && way.has(processID(events.get(id))) : undefined), NOTHING_ADDED_UP);
  const told = new Set([...rest.missing, ...noted.alerts].map(x => x.reason));
  const alerts = [...merge(rest.missing), ...doubts.filter(x => !told.has(x.reason)), ...noted.alerts];
  return { schema, root: key, complete, reviewRequired: alerts.length > 0, ...rest, alerts, notices: noted.notices };
}

function leadTimeOf(h, root, options) {
  uri(root, 'root');
  root = keyOf(expand(root, h.context?.[1])); // the documents may declare its prefix
  const until = options.at === undefined || options.at === null ? null : instant(options.at, 'at');

  // Fail closed: any record hidden by the fold (other than a deliberate
  // event-time cutoff) or unresolved correction leaves the lead time unknown.
  const missingKeys = new Map();
  const addMissing = (node, reason) => {
    const key = String(node) + '\u0000' + reason;
    if (!missingKeys.has(key)) missingKeys.set(key, { node: node ?? null, reason });
  };
  if (h.bitemporal) {
    for (const item of h.bitemporal.ignored || []) {
      if (item.reason === 'AFTER_EVENT_TIME') continue;
      addMissing(item.eventID, item.reason);
    }
    for (const item of h.bitemporal.unknownRecordTime || []) addMissing(item.eventID, item.reason);
    for (const item of h.bitemporal.absentOriginalDetails || []) addMissing(item.eventID, item.reason);
    for (const item of h.bitemporal.unresolvedDetails || []) addMissing(item.correctiveEventID, item.reason);
  }
  for (const id of h.unresolved || []) addMissing(id, 'UNRESOLVED_CORRECTION');
  const missing = [...missingKeys.values()].sort((a, b) =>
    compareText(String(a.node ?? ''), String(b.node ?? '')) || compareText(a.reason, b.reason));
  const incomplete = entries => ({
    schema: 'epcis/lineage-lead-time/1.0', root, complete: false,
    leadTimeMinutes: null, criticalPath: [],
    parallel: { branches: 0, slowestBranch: null }, missing: entries,
  });
  if (missing.length) return incomplete(missing);
  const made = new Set(), ended = new Set();
  for (const ev of h.effective || []) {
    if (ev.type !== 'TransformationEvent') continue;
    if (things(ev, 'output').length) made.add(processID(ev));
    if (destroys(ev)) ended.add(processID(ev));
  }

  // The same processes, keys and container contents as in the trace. A serial
  // that the documents place in a lot stands for that lot where it matters:
  // when the lot is the root, or when a process made the lot.
  const reading = read(h.effective || [], { until });
  const groups = new Map();
  for (const p of reading.processes.values()) {
    const g = { id: p.id, events: p.events.map(e => e.eventID).sort(), input: new Set(), output: new Set(),
      start: p.events.map(e => e.time).reduce(minBig), end: p.events.map(e => e.time).reduce(maxBig) };
    for (const x of [...p.inputs, ...p.contents]) g.input.add(reading.lots.get(root)?.has(x.key) ? root : x.key);
    for (const x of p.outputs) {
      g.output.add(x.key);
      for (const serial of reading.lots.get(x.key)?.keys() || []) g.output.add(serial);
    }
    groups.set(p.id, g);
  }
  const producerOf = new Map(), consumerOf = new Map();
  const link = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const g of groups.values()) {
    for (const r of g.input) link(consumerOf, r, g.id);
    for (const r of g.output) link(producerOf, r, g.id);
  }
  // Transformation groups that the root reaches, by the same rule as in the trace.
  const reachable = new Set([...reaches(reading, root).processes].map(p => p.id));
  if (!reachable.size) return incomplete([{ node: root, reason: 'NO_TRANSFORMATION_PATH' }]);
  const reachList = [...reachable].sort(compareText).map(id => groups.get(id));
  // Nobody knows when a process was over that has no product on record.
  const open = reachList.filter(g => !made.has(g.id) && !ended.has(g.id));
  if (open.length) return incomplete(open.map(g => ({ node: g.id, reason: 'PROCESS_WITHOUT_OUTPUT' })));
  // Root availability: earliest start among reachable groups consuming it.
  const rootConsumers = reachList.filter(g => g.input.has(root));
  const rootReady = rootConsumers.reduce((t, g) => t === null || g.start < t ? g.start : t, null);
  if (rootReady === null) return incomplete([{ node: root, reason: 'NO_TRANSFORMATION_PATH' }]);
  // The reachable groups that made a resource for this group, latest first. A
  // group that comes later than this one made another part of the same lot.
  const makersOf = (resource, g) => {
    const all = [...(producerOf.get(resource) || [])].filter(id => reachable.has(id) && id !== g.id).map(id => groups.get(id))
      .sort((a, b) => (a.end > b.end ? -1 : a.end < b.end ? 1 : compareText(a.id, b.id)));
    const earlier = all.filter(x => x.end <= g.end);
    return earlier.length ? earlier : all;
  };
  // The path runs through the root and what was made from it. A part that was
  // bought in is there when the group starts, and says nothing about the time
  // since the root. It counts only when there is nothing else.
  const criticalInput = g => {
    let best = null, bestT = null;
    for (const r of [...g.input].sort(compareText)) {
      const t = r === root ? rootReady : makersOf(r, g)[0]?.end;
      if (t !== undefined && (bestT === null || t > bestT)) { best = r; bestT = t; }
    }
    return { resource: best ?? [...g.input].sort(compareText)[0] ?? null, ready: bestT ?? g.start };
  };
  let terminal = null;
  for (const g of reachList) {
    if (terminal === null || g.end > terminal.end || (g.end === terminal.end && g.id < terminal.id)) terminal = g;
  }
  const leadTimeMinutes = roundMinutes(terminal.end - rootReady);
  // Critical path chain: follow the slowest producing branch back to the root.
  const chain = [];
  const visited = new Set();
  let current = terminal, wanted = null;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    const crit = criticalInput(current);
    const from = crit.resource;
    const to = wanted ?? [...current.output].sort(compareText)[0] ?? null; // what the next step took
    wanted = from;
    chain.push({ node: current.id, from, to,
      minutes: roundMinutes(current.end - crit.ready),
      durationMinutes: roundMinutes(current.end - current.start) });
    if (from === null || from === root) break;
    current = makersOf(from, current).find(x => !visited.has(x.id));
  }
  chain.reverse();
  // Latest downstream finish for each reachable group (memo, cycle-safe).
  const downstreamEnd = new Map();
  const finishMemo = new Map();
  const downstreamOf = g => {
    if (downstreamEnd.has(g.id)) return downstreamEnd.get(g.id);
    if (finishMemo.has(g.id)) return finishMemo.get(g.id); // cycle guard
    finishMemo.set(g.id, g.end);
    let latest = g.end;
    for (const out of g.output) {
      for (const next of consumerOf.get(out) || []) {
        if (!reachable.has(next)) continue;
        const ng = groups.get(next);
        if (ng.id === g.id) continue;
        const d = downstreamOf(ng);
        if (d > latest) latest = d;
      }
    }
    downstreamEnd.set(g.id, latest);
    return latest;
  };
  // Parallel branches: the resource consumed by the most reachable groups.
  let branches = 1, slowestBranch = null, branchResource = null;
  for (const [resource, consumers] of [...consumerOf].sort((a, b) => compareText(a[0], b[0]))) {
    const list = [...consumers].filter(id => reachable.has(id));
    if (list.length > branches) {
      branches = list.length;
      branchResource = resource;
      slowestBranch = list.map(id => groups.get(id))
        .sort((a, b) => {
          const da = downstreamOf(a), db = downstreamOf(b);
          return da > db ? -1 : da < db ? 1 : compareText(a.id, b.id);
        })[0].id;
    }
  }
  return {
    schema: 'epcis/lineage-lead-time/1.0', root, complete: true,
    leadTimeMinutes, criticalPath: chain,
    parallel: { branches, slowestBranch, ...(branchResource !== null ? { resource: branchResource } : {}) },
    missing: [],
  };
}

module.exports = { trace, lineageLeadTime, ABOUT_THE_COUNT };
