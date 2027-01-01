'use strict';

const { keyOf } = require('./identity.cjs');
const { addUp } = require('./joins.cjs');

// All times here are integer microseconds. The supplied tolerance is the
// measured difference between two clocks, not an offset applied to either.
function firstAt(scans, start) {
  let lo = 0, hi = scans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (scans[mid].time < start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function totals(view) {
  const map = new Map();
  for (const q of view.lots) {
    const uom = q.uom ?? null, key = JSON.stringify([q.epcClass, uom]);
    if (!map.has(key)) map.set(key, { epcClass: q.epcClass, uom, values: [] });
    map.get(key).values.push(q.quantity);
  }
  for (const x of map.values()) x.quantity = x.values.includes(undefined) ? null : Number(addUp(x.values));
  return map;
}

// Move just the indicated DELETE across the scan, keeping all the other
// containers at scan time. Never reconstruct a load across another change.
function alternative(ev, parent, time, scan, look, reading) {
  let changed = false, intervening = false;
  const earlier = scan.time < time;
  const low = earlier ? scan.time : time, high = earlier ? time : scan.time;
  const sample = m => {
    if (m.container !== parent || (m.removedBy !== ev.eventID && !m.amounts.some(x => x.eventID === ev.eventID))) return scan.time;
    if (m.from >= low || (m.to !== null && m.to <= high && m.removedBy !== ev.eventID)) intervening = true;
    changed = true;
    return earlier ? time : time - 1n;
  };
  const view = look(scan.items, [], scan.time, { sample });
  if (!changed || intervening) return null;
  // Moving the outer case across another change in its contents would
  // compare more than two events. Inspect paths on both sides of the swap.
  for (const id of new Set([...scan.items, ...scan.view.nested, ...view.nested])) {
    for (const m of reading.inside.get(id) || []) {
      if (m.from > high || (m.to !== null && m.to < low)) continue;
      if ((m.to !== null && m.to <= high && m.removedBy !== ev.eventID) ||
          m.amounts.some(x => x.time >= low && x.time <= high && x.eventID !== ev.eventID)) return null;
    }
  }
  for (const side of [scan.view, view]) {
    for (const q of side.lots) if (side.loadOf.get(q)?.twice !== undefined) return null;
  }
  return earlier ? [totals(scan.view), totals(view)] : [totals(view), totals(scan.view)];
}

function clockSensitivity(events, moves, look, reading, alerts, options) {
  const { clockSkewMs } = options;
  const window = BigInt(clockSkewMs) * 1000n;
  const examples = [], uncertain = new Set();
  let count = 0, comparisons = 0, truncated = false;
  outer: for (const { ev, time } of events) {
    if (ev.type !== 'AggregationEvent' || ev.action !== 'DELETE' || !ev.parentID) continue;
    const parent = keyOf(ev.parentID), nearby = moves.get(parent);
    if (!nearby) continue;
    for (let i = firstAt(nearby, time - window); i < nearby.length && nearby[i].time <= time + window; i++) {
      const scan = nearby[i];
      // A directly stated lot quantity is independent evidence. This
      // sensitivity test is only for departures inferred from container IDs.
      if (!scan.leaving || scan.ev.type !== 'ObjectEvent' || scan.ev.action !== 'OBSERVE' ||
          scan.amounts.length || scan.voidedBy.length) continue;
      if (comparisons === 50000) { truncated = true; break outer; }
      comparisons++;
      const pair = alternative(ev, parent, time, scan, look, reading);
      if (!pair) continue;
      const [first, second] = pair;
      for (const [key, { epcClass, uom, quantity }] of first) {
        const after = second.has(key) ? second.get(key).quantity : 0;
        if (quantity === null || after === null || quantity === after) continue;
        count++;
        uncertain.add(epcClass);
        if (examples.length < 5 || options.disclosure === true) examples.push({
          departure: scan.eventID, unpacking: ev.eventID, parentID: ev.parentID, epcClass, uom,
          gapMicroseconds: Math.abs(Number(scan.time - time)), departureFirst: quantity, unpackingFirst: after,
        });
      }
    }
  }
  for (const id of uncertain) alerts.push({ id, reason: 'UNPACKING_ORDER_CHANGES_QUANTITY' });
  if (truncated) alerts.push({ reason: 'UNPACKING_COMPARISON_LIMIT' });
  return { clockSkewMs, count, shownCount: examples.length, omittedCount: count - examples.length, truncated, examples };
}

module.exports = { clockSensitivity };
