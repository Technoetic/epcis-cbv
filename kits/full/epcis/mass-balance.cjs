'use strict';

// Opt-in deterministic TransformationEvent mass-balance conservation gate (v0.20.0).
// Never auto-repairs, fabricates missing scrap/yield, or alters input events.
//
// Research lineage (patterns only, zero external API calls):
// - Physics Checks Expose, but Forced Repair Fabricates (Nguyen & Do, 2026):
//   https://arxiv.org/abs/2612.29853
// - When precision exceeds fidelity (systematic error tolerance):
//   https://arxiv.org/abs/2611.33282
// - BioQ /civic & /tox_measured_research (explicit notAnswered boundary and
//   4-way supported / refuted / inconclusive / conflict outcome decomposition)

const { check } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { canConvert, convertUnit, extensiveGroupForCodes, auditUnitCode } = require('./cbv/unit-convert.cjs');

const MASS_BALANCE_NOT_ANSWERED = Object.freeze([
  'Physical weighing scale accuracy, moisture loss, chemical phase/density conversion (such as mass-to-volume), or unrecorded scrap outside supplied EPCIS documents.',
  'Whether recorded TransformationEvent quantities match real factory floor movements; a balanced ledger proves arithmetic conservation of recorded numbers only.',
]);

const MASS_BALANCE_LIMITS = Object.freeze([
  'Deterministic conservation check compares recorded input vs output quantities of effective TransformationEvents without auto-repairing or inferring missing amounts.',
  'Serialized EPCs (inputEPCList/outputEPCList) are counted as dimensionless units (count=1 each) and are not combined with physical mass or volume units.',
]);

const round6 = n => Number(n.toFixed(6));

function collectSide(events, epcField, qtyField) {
  const items = [];
  let missingQuantityCount = 0;
  for (const ev of events) {
    const epcs = Array.isArray(ev[epcField]) ? ev[epcField] : [];
    for (const epc of epcs) {
      items.push({ id: epc, quantity: 1, uom: '__COUNT__', kind: 'serial', eventID: ev.eventID ?? null });
    }
    const qtys = Array.isArray(ev[qtyField]) ? ev[qtyField] : [];
    for (const q of qtys) {
      if (typeof q.quantity !== 'number' || !Number.isFinite(q.quantity) || q.quantity <= 0) {
        missingQuantityCount++;
        items.push({ id: q.epcClass, quantity: null, uom: q.uom || '__COUNT__', kind: 'class', eventID: ev.eventID ?? null });
      } else {
        items.push({ id: q.epcClass, quantity: q.quantity, uom: q.uom || '__COUNT__', kind: 'class', eventID: ev.eventID ?? null });
      }
    }
  }
  return { items, missingQuantityCount };
}

function summarizeUnits(items, convertUnits) {
  const codes = [...new Set(items.map(x => x.uom))];
  if (codes.length === 0) return { comparable: false, reason: 'NO_QUANTITIES', targetUom: null, total: null, converted: false };
  if (items.some(x => x.quantity === null)) return { comparable: false, reason: 'MISSING_QUANTITY', targetUom: null, total: null, converted: false };

  if (codes.length === 1) {
    const total = round6(items.reduce((acc, x) => acc + x.quantity, 0));
    return { comparable: true, targetUom: codes[0], total, converted: false };
  }

  if (!convertUnits) {
    return { comparable: false, reason: 'MIXED_UNITS_NOT_CONVERTED', codes, targetUom: null, total: null, converted: false };
  }
  if (codes.includes('__COUNT__')) {
    return { comparable: false, reason: 'MIXED_COUNT_AND_PHYSICAL_UOM', codes, targetUom: null, total: null, converted: false };
  }

  const group = extensiveGroupForCodes(codes);
  if (!group) {
    return { comparable: false, reason: 'INCOMPATIBLE_UNITS', codes, targetUom: null, total: null, converted: false };
  }

  const targetUom = codes[0];
  let total = 0;
  for (const item of items) {
    if (item.uom === targetUom) {
      total += item.quantity;
    } else {
      if (!canConvert(item.uom, targetUom)) {
        return { comparable: false, reason: 'INCOMPATIBLE_UNITS', codes, targetUom: null, total: null, converted: false };
      }
      total += convertUnit(item.quantity, item.uom, targetUom).value;
    }
  }
  return { comparable: true, targetUom, total: round6(total), converted: true, group };
}

/**
 * Deterministic mass-balance conservation audit over effective TransformationEvents.
 *
 * Options:
 *   tolerance:    relative systematic uncertainty allowed above 100% (default 0, range [0, 0.5])
 *   minYield:     optional minimum output/input ratio in (0, 1] to flag excessive unexplained loss
 *   convertUnits: convert compatible physical units via QUDT table before summing (default false)
 *   at / recordTime: optional bi-temporal fold cutoff
 */
function massBalanceAudit(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  const tolerance = options.tolerance === undefined ? 0 : Number(options.tolerance);
  check(Number.isFinite(tolerance) && tolerance >= 0 && tolerance <= 0.5, 'tolerance',
    'expected a fraction in [0, 0.5]', 'InvalidInput');
  const minYield = options.minYield === undefined ? undefined : Number(options.minYield);
  check(minYield === undefined || (Number.isFinite(minYield) && minYield > 0 && minYield <= 1),
    'minYield', 'expected a fraction in (0, 1]', 'InvalidInput');
  const convertUnits = options.convertUnits === true;

  const h = (options.at !== undefined || options.recordTime !== undefined)
    ? foldState(documents, { eventTime: options.at, recordTime: options.recordTime })
    : history(documents);

  const transforms = h.effective.filter(ev => ev.type === 'TransformationEvent');

  // Group TransformationEvents sharing a transformationID; standalone events get their own group
  const groups = new Map();
  transforms.forEach((ev, idx) => {
    const key = typeof ev.transformationID === 'string' && ev.transformationID.length
      ? `tx:${ev.transformationID}`
      : `ev:${ev.eventID ?? idx}`;
    if (!groups.has(key)) groups.set(key, { transformationID: ev.transformationID ?? null, events: [] });
    groups.get(key).events.push(ev);
  });

  const rows = [];
  const alerts = [];
  const notices = [];
  const deprecatedUnits = new Set();

  // 4-way directional evidence counters (BioQ /tox_measured_research pattern)
  const evidenceCounts = { supported: 0, refuted: 0, inconclusive: 0, conflict: 0 };

  for (const grp of groups.values()) {
    const eventIDs = grp.events.map(e => e.eventID ?? null).filter(Boolean).sort();
    const inputSide = collectSide(grp.events, 'inputEPCList', 'inputQuantityList');
    const outputSide = collectSide(grp.events, 'outputEPCList', 'outputQuantityList');

    // Check deprecated/retired Rec 20 units
    for (const item of [...inputSide.items, ...outputSide.items]) {
      if (item.uom && item.uom !== '__COUNT__') {
        const audit = auditUnitCode(item.uom);
        if (audit.status === 'deprecated' || audit.status === 'deleted') deprecatedUnits.add(item.uom);
      }
    }

    const allItems = [...inputSide.items, ...outputSide.items];
    let status, reason = null, inputTotal = null, outputTotal = null, uom = null, yieldRatio = null, excessFraction = null, converted = false;

    if (!inputSide.items.length || !outputSide.items.length) {
      status = 'incomplete';
      reason = 'MASS_BALANCE_INCOMPLETE';
      evidenceCounts.inconclusive++;
    } else if (inputSide.missingQuantityCount > 0 || outputSide.missingQuantityCount > 0) {
      status = 'incomplete';
      reason = 'MASS_BALANCE_INCOMPLETE';
      evidenceCounts.inconclusive++;
    } else {
      const combined = summarizeUnits(allItems, convertUnits);
      if (!combined.comparable) {
        status = 'uncomparable';
        reason = 'MASS_BALANCE_UNCOMPARABLE';
        evidenceCounts.inconclusive++;
      } else {
        uom = combined.targetUom;
        converted = combined.converted;
        const sumTo = list => round6(list.reduce((acc, x) => {
          if (x.uom === uom) return acc + x.quantity;
          return acc + convertUnit(x.quantity, x.uom, uom).value;
        }, 0));
        inputTotal = sumTo(inputSide.items);
        outputTotal = sumTo(outputSide.items);
        yieldRatio = inputTotal > 0 ? round6(outputTotal / inputTotal) : null;
        excessFraction = inputTotal > 0 ? round6((outputTotal - inputTotal) / inputTotal) : null;

        const maxAllowed = inputTotal * (1 + tolerance) + 1e-12;
        if (outputTotal > maxAllowed) {
          status = 'excess_output';
          reason = 'MASS_BALANCE_EXCEEDS_INPUT';
          evidenceCounts.conflict++;
        } else if (minYield !== undefined && yieldRatio !== null && yieldRatio + 1e-12 < minYield) {
          status = 'yield_below_floor';
          reason = 'MASS_BALANCE_YIELD_LOW';
          evidenceCounts.refuted++;
        } else {
          status = 'balanced';
          evidenceCounts.supported++;
        }
      }
    }

    const row = {
      transformationID: grp.transformationID,
      eventIDs,
      eventCount: grp.events.length,
      status,
      ...(reason ? { reason } : {}),
      uom: uom === '__COUNT__' ? 'count' : uom,
      converted,
      inputTotal,
      outputTotal,
      yieldRatio,
      excessFraction,
      inputLineCount: inputSide.items.length,
      outputLineCount: outputSide.items.length,
    };
    rows.push(row);

    if (reason === 'MASS_BALANCE_EXCEEDS_INPUT') {
      alerts.push({
        reason,
        detail: `transformation ${grp.transformationID || eventIDs[0] || '(unnamed)'} outputs ${outputTotal} vs input ${inputTotal} ${row.uom} (ratio ${yieldRatio}, tolerance ${tolerance}); possible unrecorded input, substitution or unit error`,
        eventID: eventIDs[0] ?? null,
      });
    } else if (reason === 'MASS_BALANCE_YIELD_LOW') {
      alerts.push({
        reason,
        detail: `transformation ${grp.transformationID || eventIDs[0] || '(unnamed)'} yield ${yieldRatio} is below --min-yield ${minYield}`,
        eventID: eventIDs[0] ?? null,
      });
    } else if (reason === 'MASS_BALANCE_UNCOMPARABLE') {
      alerts.push({
        reason,
        detail: `transformation ${grp.transformationID || eventIDs[0] || '(unnamed)'} mixes units that cannot be compared${convertUnits ? '' : ' (try --convert-units for compatible physical units)'}`,
        eventID: eventIDs[0] ?? null,
      });
    } else if (reason === 'MASS_BALANCE_INCOMPLETE') {
      alerts.push({
        reason,
        detail: `transformation ${grp.transformationID || eventIDs[0] || '(unnamed)'} lacks input or output quantities; conservation cannot be verified without fabricating values`,
        eventID: eventIDs[0] ?? null,
      });
    }
  }

  if (transforms.length === 0) {
    notices.push({ reason: 'NO_TRANSFORMATIONS', detail: 'no effective TransformationEvent was found in the supplied documents' });
  }
  if (deprecatedUnits.size > 0) {
    notices.push({ reason: 'DEPRECATED_UNIT_IN_TRANSFORMATION', detail: 'deprecated/deleted Rec 20 units encountered: ' + [...deprecatedUnits].sort().join(', ') });
  }
  if (h.unresolved?.length) {
    alerts.push({
      reason: 'UNRESOLVED_CORRECTIONS',
      detail: `${h.unresolved.length} corrective event(s) referenced by errorDeclaration are missing; mass balance cannot be certified complete`,
      count: h.unresolved.length,
      examples: h.unresolved.slice(0, 5),
    });
  }
  if (h.absentOriginals?.length) {
    alerts.push({
      reason: 'MISSING_ORIGINALS',
      detail: `${h.absentOriginals.length} retracted event(s) lack their original assertion in the supplied documents`,
      count: h.absentOriginals.length,
      examples: h.absentOriginals.slice(0, 5),
    });
  }
  if (h.alerts.length) alerts.push(...h.alerts);

  const historyIncomplete = (h.unresolved?.length || 0) > 0 || (h.absentOriginals?.length || 0) > 0;
  const verdict = evidenceCounts.conflict > 0 ? 'conflict'
    : evidenceCounts.refuted > 0 ? 'yield_low'
    : (evidenceCounts.inconclusive > 0 || historyIncomplete) ? 'incomplete'
    : transforms.length === 0 ? 'no_transformations'
    : 'balanced';

  return {
    schema: 'epcis/mass-balance-audit/1.0',
    verdict,
    reviewRequired: alerts.length > 0,
    parameters: { tolerance, minYield: minYield ?? null, convertUnits },
    counts: {
      transformations: rows.length,
      balanced: rows.filter(r => r.status === 'balanced').length,
      excessOutput: rows.filter(r => r.status === 'excess_output').length,
      yieldBelowFloor: rows.filter(r => r.status === 'yield_below_floor').length,
      uncomparable: rows.filter(r => r.status === 'uncomparable').length,
      incomplete: rows.filter(r => r.status === 'incomplete').length,
    },
    evidenceSummary: evidenceCounts,
    transformations: rows,
    alerts,
    notices,
    notAnswered: [...MASS_BALANCE_NOT_ANSWERED],
    limits: [...MASS_BALANCE_LIMITS],
  };
}

module.exports = {
  MASS_BALANCE_NOT_ANSWERED,
  MASS_BALANCE_LIMITS,
  massBalanceAudit,
};
