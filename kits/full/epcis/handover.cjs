'use strict';

// Evidence of agreement between records, not proof of a physical delivery.
// Never pair on time, equal numbers, a shared lot, or an inferred route alone.
const { addUp, name, orderID } = require('./joins.cjs');
const { evidence } = require('./packing.cjs');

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

// A scan can have several lines of one lot. Repeated scans can be the
// same shipment, even if they have different event IDs. Do not sum them.
function side(events, full) {
  const only = events.size === 1 ? events.values().next().value : null;
  const known = only && only.amounts.every(x => x !== null);
  const scans = evidence(events.keys(), full);
  const packing = evidence([...events.values()].flatMap(x => x.packedBy), full);
  return { scans, packing, quantity: known ? Number(addUp(only.amounts)) : null,
    basis: !only ? null : only.direct ? 'direct' : 'packing' };
}

function compare(group, sent, received) {
  const { departures, receipts, transaction } = group;
  if (!transaction) return 'NO_SINGLE_TRANSACTION';
  if (departures.size > 1 || receipts.size > 1) return 'MULTIPLE_SCANS';
  if (!departures.size) return 'NO_DEPARTURE';
  if (group.nonObservation) return 'NOT_A_SCAN';
  if (group.uncertain) return 'UNCERTAIN_EVIDENCE';
  if (sent.quantity === null || (receipts.size && received.quantity === null)) return 'QUANTITY_UNKNOWN';
  if (!receipts.size) return 'NO_RECEIPT';
  const departure = departures.values().next().value, receipt = receipts.values().next().value;
  if (receipt.time <= departure.time) return 'ORDER_UNCLEAR';
  if (receipt.kind === 'arriving') return 'ARRIVAL_ONLY';
  if (!receipt.direct) return 'CONTENTS_INFERRED';
  if (received.quantity > sent.quantity) return 'RECEIPT_EXCEEDS_DEPARTURE';
  if (received.quantity < sent.quantity) return 'PARTIAL_RECEIPT';
  return null;
}

function handoverOf(flow, alerts, full) {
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
    if (!events.has(eventID)) events.set(eventID, { time, kind, direct: false, amounts: [], packedBy: [] });
    const record = events.get(eventID);
    record.amounts.push(quantity);
    if (!load || tallied.has(epcClass)) record.direct = true;
    if (load) for (const id of paths.get(load) || [load.addedBy]) record.packedBy.push(id);
  }
  const rows = [];
  for (const group of groups.values()) {
    const { transaction, epcClass, uom } = group;
    const sent = side(group.departures, full), received = side(group.receipts, full);
    const reason = compare(group, sent, received);
    const matched = !reason || reason === 'PARTIAL_RECEIPT';
    const confirmed = matched ? received.quantity : null;
    const unconfirmed = matched ? Number(addUp([sent.quantity, -confirmed]))
      : ['NO_RECEIPT', 'CONTENTS_INFERRED', 'ARRIVAL_ONLY', 'NO_SINGLE_TRANSACTION'].includes(reason) && !group.uncertain
        ? sent.quantity : null;
    rows.push({ transaction, epcClass, uom, sent, received, confirmed, unconfirmed, reason });
    if (reason) alerts.push({ id: epcClass, reason: 'HANDOVER_UNCONFIRMED', cause: reason,
      eventID: sent.scans.eventIDs[0] ?? received.scans.eventIDs[0] });
  }
  return rows;
}

module.exports = { handoverOf };
