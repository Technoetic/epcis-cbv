'use strict';

// Evidence of agreement between records, not proof of a physical delivery.
// Never pair on time, equal numbers, a shared lot, or an inferred route alone.
const { addUp, name, orderID } = require('./joins.cjs');
const { evidence } = require('./packing.cjs');
const { keyOf } = require('./identity.cjs');

function reference(ev) {
  const keys = new Map();
  for (const t of ev.bizTransactionList || []) {
    if (!t.type) return null;
    const type = name('BTT', t.type);
    const id = orderID(t.bizTransaction);
    keys.set(JSON.stringify([type, id]), { type, id });
  }
  return keys.size === 1 ? [...keys.values()][0] : null;
}

// Detect likely duplicate scans on the same side when split-handover accumulation
// is enabled: two scans sharing a packing event, or sharing identical time/amount/place,
// or occurring within 60 seconds with identical quantity, kind and readPoint.
function hasSuspectedDuplicate(events) {
  const list = [...events.values()];
  if (list.length <= 1) return false;
  const seenPacked = new Set();
  for (const r of list) {
    for (const id of new Set(r.packedBy)) {
      if (seenPacked.has(id)) return true;
      seenPacked.add(id);
    }
  }
  const knownTotal = r => (r.amounts.every(x => x !== null) ? Number(addUp(r.amounts)) : null);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      const qa = knownTotal(a), qb = knownTotal(b);
      const dtMicros = a.time >= b.time ? a.time - b.time : b.time - a.time;
      const normPlace = p => (typeof p === 'string' && p.length ? keyOf(p) : null);
      const samePlace = normPlace(a.readPoint) === normPlace(b.readPoint) && normPlace(a.bizLocation) === normPlace(b.bizLocation);
      if (dtMicros <= 60000000n && qa !== null && qa === qb && a.kind === b.kind && samePlace) {
        return true;
      }
    }
  }
  return false;
}

// A scan can have several lines of one lot. Repeated scans can be the
// same shipment, even if they have different event IDs. Do not sum them
// unless allowSplitHandover is explicitly opted in and scans are distinct.
function side(events, full, allowSplitHandover = false) {
  const scans = evidence(events.keys(), full);
  const packing = evidence([...events.values()].flatMap(x => x.packedBy), full);
  if (events.size === 1) {
    const only = events.values().next().value;
    const known = only.amounts.every(x => x !== null);
    return { scans, packing, quantity: known ? Number(addUp(only.amounts)) : null,
      basis: only.direct ? 'direct' : 'packing' };
  }
  if (!allowSplitHandover || events.size === 0) {
    return { scans, packing, quantity: null, basis: null };
  }
  if (hasSuspectedDuplicate(events)) {
    return { scans, packing, quantity: null, basis: null, duplicateSuspected: true };
  }
  const list = [...events.values()];
  const allKnown = list.every(r => r.amounts.every(x => x !== null));
  const quantity = allKnown ? Number(addUp(list.flatMap(r => r.amounts))) : null;
  const allDirect = list.every(r => r.direct);
  const anyDirect = list.some(r => r.direct);
  const basis = allDirect ? 'direct' : anyDirect ? 'mixed' : 'packing';
  return { scans, packing, quantity, basis, splitCount: events.size };
}

function compare(group, sent, received, allowSplitHandover = false) {
  const { departures, receipts, transaction } = group;
  if (!transaction) return 'NO_SINGLE_TRANSACTION';
  if (!allowSplitHandover && (departures.size > 1 || receipts.size > 1)) return 'MULTIPLE_SCANS';
  if (sent.duplicateSuspected || received.duplicateSuspected) return 'DUPLICATE_SCAN_SUSPECTED';
  if (!departures.size) return 'NO_DEPARTURE';
  if (group.nonObservation) return 'NOT_A_SCAN';
  if (group.uncertain) return 'UNCERTAIN_EVIDENCE';
  if (sent.quantity === null || (receipts.size && received.quantity === null)) return 'QUANTITY_UNKNOWN';
  if (!receipts.size) return 'NO_RECEIPT';
  const depList = [...departures.values()];
  const recList = [...receipts.values()];
  const minDepTime = depList.reduce((m, r) => (r.time < m ? r.time : m), depList[0].time);
  const minRecTime = recList.reduce((m, r) => (r.time < m ? r.time : m), recList[0].time);
  if (minRecTime <= minDepTime) return 'ORDER_UNCLEAR';
  if (allowSplitHandover && (depList.length > 1 || recList.length > 1)) {
    // Prefix causality: at every receipt timestamp t, cumulative received up to t
    // must not exceed cumulative departed strictly before t.
    const sortedRecs = [...recList].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    const recTimes = [...new Set(sortedRecs.map(r => r.time))];
    for (const t of recTimes) {
      const cumRec = Number(addUp(recList.filter(r => r.time <= t).flatMap(r => r.amounts)));
      const cumDep = Number(addUp(depList.filter(d => d.time < t).flatMap(d => d.amounts)));
      if (depList.some(d => d.time >= t) && cumRec > cumDep) return 'ORDER_UNCLEAR';
    }
  }
  if (recList.some(r => r.kind === 'arriving')) return 'ARRIVAL_ONLY';
  if (recList.some(r => !r.direct)) return 'CONTENTS_INFERRED';
  if (received.quantity > sent.quantity) return 'RECEIPT_EXCEEDS_DEPARTURE';
  if (received.quantity < sent.quantity) return 'PARTIAL_RECEIPT';
  return null;
}

function handoverOf(flow, alerts, fullOrOptions = false) {
  const full = typeof fullOrOptions === 'boolean' ? fullOrOptions : fullOrOptions?.full === true;
  const allowSplitHandover = typeof fullOrOptions === 'object' && fullOrOptions?.allowSplitHandover === true;
  const groups = new Map(), references = new Map();
  const limited = alerts.some(x => x.reason === 'UNPACKING_COMPARISON_LIMIT');
  const uncertain = new Set(alerts.map(x => x.id));
  const questioned = new Set(alerts.map(x => x.eventID));
  for (const [epcClass, lines] of flow) for (const { scan, load, uom, quantity } of lines) {
    const { ev, time, kind, leaving, eventID } = scan;
    if (!references.has(ev)) {
      const paths = new Map();
      for (const q of scan.view.lots) if (q.packingEvents) paths.set(scan.view.loadOf.get(q), q.packingEvents);
      const tallied = new Set(scan.view.twice.filter(x => x.same).map(x => x.id));
      references.set(ev, { transaction: reference(ev), paths, tallied });
    }
    const { transaction, paths, tallied } = references.get(ev);
    const key = JSON.stringify([epcClass, uom, transaction ?? eventID]);
    if (!groups.has(key)) groups.set(key, {
      epcClass, uom, transaction, departures: new Map(), receipts: new Map(), uncertain: false,
    });
    const group = groups.get(key);
    if (ev.type !== 'ObjectEvent' || ev.action !== 'OBSERVE') group.nonObservation = true;
    if (limited || uncertain.has(epcClass) || questioned.has(eventID) || scan.disputedPacking || scan.voidedBy.length) group.uncertain = true;
    const events = leaving ? group.departures : group.receipts;
    if (!events.has(eventID)) {
      events.set(eventID, {
        time, kind, direct: false, amounts: [], packedBy: [],
        readPoint: ev.readPoint?.id ?? null, bizLocation: ev.bizLocation?.id ?? null,
      });
    }
    const record = events.get(eventID);
    record.amounts.push(quantity);
    if (!load || tallied.has(epcClass)) record.direct = true;
    if (load) for (const id of paths.get(load) || [load.addedBy]) record.packedBy.push(id);
  }
  const rows = [];
  for (const group of groups.values()) {
    const { transaction, epcClass, uom } = group;
    const sent = side(group.departures, full, allowSplitHandover);
    const received = side(group.receipts, full, allowSplitHandover);
    const reason = compare(group, sent, received, allowSplitHandover);
    const matched = !reason || reason === 'PARTIAL_RECEIPT';
    const confirmed = matched ? received.quantity : null;
    const unconfirmed = matched ? Number(addUp([sent.quantity, -confirmed]))
      : ['NO_RECEIPT', 'CONTENTS_INFERRED', 'ARRIVAL_ONLY', 'NO_SINGLE_TRANSACTION'].includes(reason) && !group.uncertain
        ? sent.quantity : null;
    const cleanSide = ({ duplicateSuspected: _, ...rest }) => rest;
    rows.push({ transaction, epcClass, uom, sent: cleanSide(sent), received: cleanSide(received), confirmed, unconfirmed, reason });
    if (reason) alerts.push({ id: epcClass, reason: 'HANDOVER_UNCONFIRMED', cause: reason,
      eventID: sent.scans.eventIDs[0] ?? received.scans.eventIDs[0] });
  }
  return rows;
}

module.exports = { handoverOf };
