'use strict';

// Local receiving agreements. Never edit an event, infer a sender from a URI,
// or let a rule for one document silently spread to a different event.
const { check, uri } = require('./profile.cjs');
const { addUp } = require('./joins.cjs');

function clockSkew(value) {
  if (value === undefined) return undefined;
  check(/^[1-9]\d{0,7}$/.test(value), 'clock-skew-ms', 'positive whole milliseconds');
  return Number(value);
}

function agreements({ packingAmount, packingRules, handover, allowSplitHandover, clockSkewMs }) {
  check([undefined, 'extra', 'total'].includes(packingAmount), 'packingAmount', 'extra or total');
  check(handover === undefined || typeof handover === 'boolean', 'handover', 'boolean');
  check(allowSplitHandover === undefined || typeof allowSplitHandover === 'boolean', 'allowSplitHandover', 'boolean');
  check(!allowSplitHandover || handover === true, 'allowSplitHandover', 'allowSplitHandover requires handover: true');
  check(clockSkewMs === undefined || (Number.isSafeInteger(clockSkewMs) && clockSkewMs > 0 && clockSkewMs <= 86400000),
    'clockSkewMs', '1..86400000 milliseconds');
  const byEvent = new Map();
  if (packingRules === undefined) return () => ({ amount: packingAmount ?? 'unknown' });
  check(packingAmount === undefined, 'packingRules', 'choose either a single packing amount or rules');
  const fields = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
    Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
  const label = v => typeof v === 'string' && /^[\p{L}\p{N}._-]{1,64}$/u.test(v);
  check(fields(packingRules, ['rules']) && Array.isArray(packingRules.rules) &&
    packingRules.rules.length > 0 && packingRules.rules.length <= 1000, 'packingRules', 'supply 1..1000 rules');
  for (const rule of packingRules.rules) {
    check(fields(rule, ['source', 'revision', 'amount', 'eventIDs']) && label(rule.source) && label(rule.revision) &&
      ['extra', 'total', 'unknown'].includes(rule.amount) && Array.isArray(rule.eventIDs) && rule.eventIDs.length,
    'packingRules', 'each rule needs source, revision, amount and a non-empty eventIDs list');
    const { source, revision, amount } = rule;
    for (const id of rule.eventIDs) {
      uri(id, 'packingRules.eventIDs');
      check(!byEvent.has(id) && byEvent.size < 50000, 'packingRules', 'use at most 50000 distinct event IDs, each exactly once');
      byEvent.set(id, { source, revision, amount });
    }
  }
  return id => byEvent.get(id) ?? { amount: 'unknown' };
}

function evidence(ids, full = false) {
  const all = [...new Set(ids)].sort();
  const eventIDs = full ? all : all.slice(0, 5);
  return { count: all.length, shownCount: eventIDs.length, omittedCount: all.length - eventIDs.length, eventIDs };
}

// Called on live memberships, before putting the cases on their parent.
// The two numbers are alternatives at this event, not an interval, nor
// predictions for a later shipment after unpacking or destruction.
function packingReview(options) {
  const agreement = agreements(options);
  const rows = [];
  function decide({ ev, time, item, loads, missing, coincident }) {
    const rule = agreement(ev.eventID);
    if (!loads.length && !coincident && rule.amount !== 'total') return null;
    const stated = item.quantity;
    const unknown = coincident || missing || loads.some(x => x.quantity === null || x.unsettled);
    const inside = unknown ? null : Number(addUp(loads.map(x => x.quantity)));
    if (inside === 0) return null;
    const known = stated !== null && inside !== null;
    const extraTotal = known ? Number(addUp([inside, stated])) : null;
    const totalPossible = known && stated >= inside;
    let reason = null;
    if (!known) reason = 'PACKING_AMOUNT_UNKNOWN';
    else if (rule.amount === 'total' && !totalPossible) reason = 'PACKING_AMOUNT_CONFLICT';
    else if (rule.amount === 'unknown' && totalPossible) reason = 'LOT_MAY_BE_COUNTED_TWICE';
    const loose = reason ? null : rule.amount === 'total' ? Number(addUp([stated, -inside])) : stated;
    const row = { eventID: ev.eventID, parentID: ev.parentID, epcClass: item.key, uom: item.uom,
      ...rule, stated, inside, extraTotal, inclusiveTotal: totalPossible ? stated : null, loose, reason,
      contents: evidence(loads.flatMap(x => x.eventIDs), options.disclosure === true) };
    rows.push({ row, time });
    return row;
  }
  function relevant(affected, notYet, alerts) {
    const out = [];
    const uncertain = new Set(alerts.filter(x => x.reason === 'LOT_AMOUNT_UNCERTAIN').map(x => x.id));
    for (const { row, time } of rows) {
      const { epcClass: id, eventID, reason } = row;
      if (!affected(id) || notYet(id, time)) continue;
      out.push(row);
      // A later explicit tally can settle an ambiguous load. The trace
      // already checks for that when goods leave, arrive or enter a process.
      if (reason === 'PACKING_AMOUNT_UNKNOWN' && row.amount === 'unknown' && uncertain.has(id)) continue;
      if (reason && reason !== 'LOT_MAY_BE_COUNTED_TWICE') alerts.push({ id, eventID, reason });
    }
    return out;
  }
  return { decide, relevant };
}

module.exports = { clockSkew, packingReview, evidence };
