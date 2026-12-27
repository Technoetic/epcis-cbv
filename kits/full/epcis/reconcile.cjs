'use strict';

// Offline multi-partner & snapshot reconciliation contracts (v0.17.0):
// - partnerReconcile: compare two partner EPCIS document sets (--left vs --right)
// - snapshotRevisit:  compare an earlier snapshot against a later one (--before vs --after)
//
// Research lineage (patterns only, zero external API calls):
// - AstroQ /object/anomalies & /revisit: explicit checked[] list, explained vs unexplained
//   discrepancies, nUnexplained + needsConfirmation gating.
// - Catalog relationship classification (equal/subset/superset/disjoint/overlapping): arXiv:1203.0847
// - Cross-measurement disagreement beyond stated tolerance: arXiv:2610.04707

const { check, instant, sameContent } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { keyOf } = require('./identity.cjs');
const { lookup } = require('./cbv/catalog.cjs');
const { convertUnit } = require('./cbv/unit-convert.cjs');

const RECONCILE_CAVEAT =
  'Reconciliation compares supplied EPCIS JSON records offline using structural, identifier, clock-skew, and unit-conversion tolerances; explained differences do not certify physical agreement, and unexplained conflicts require human review.';

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round6(n) {
  return n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(6));
}

const ID_ARRAY_FIELDS = ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList'];
const QTY_ARRAY_FIELDS = ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList'];

function shortMeasurementType(value) {
  const hit = lookup(value);
  if (hit?.entry.group === 'MeasurementType') return hit.entry.term;
  return typeof value === 'string' ? value : String(value ?? '');
}

function shortComponent(value) {
  if (value === undefined || value === null) return null;
  const hit = lookup(value);
  if (hit?.entry.group === 'Comp') return hit.entry.term;
  return typeof value === 'string' ? value : String(value);
}

function normalizeIdentifiers(event) {
  const out = structuredClone(event);
  for (const field of ID_ARRAY_FIELDS) {
    if (Array.isArray(out[field])) out[field] = out[field].map(v => (typeof v === 'string' ? keyOf(v) : v)).sort();
  }
  if (typeof out.parentID === 'string') out.parentID = keyOf(out.parentID);
  if (out.readPoint && typeof out.readPoint.id === 'string') out.readPoint.id = keyOf(out.readPoint.id);
  if (out.bizLocation && typeof out.bizLocation.id === 'string') out.bizLocation.id = keyOf(out.bizLocation.id);
  for (const field of QTY_ARRAY_FIELDS) {
    if (Array.isArray(out[field])) {
      out[field] = out[field].map(q => ({
        ...q,
        ...(typeof q.epcClass === 'string' ? { epcClass: keyOf(q.epcClass) } : {}),
      }));
    }
  }
  return out;
}

function stripRuntimeMetadata(event) {
  const copy = structuredClone(event);
  delete copy.recordTime;
  return copy;
}

function valuesClose(a, b, relTol) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= relTol * scale + 1e-9;
}

function compareQuantityLists(leftList, rightList, unitTol) {
  const l = Array.isArray(leftList) ? leftList : [];
  const r = Array.isArray(rightList) ? rightList : [];
  if (l.length !== r.length) return { status: 'conflict', detail: `quantity list length differs (${l.length} vs ${r.length})` };

  // Group without overwriting duplicate epcClass entries!
  const groupByClass = list => {
    const m = new Map();
    for (const q of list) {
      const k = keyOf(q.epcClass);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(q);
    }
    return m;
  };
  const lm = groupByClass(l);
  const rm = groupByClass(r);
  if (lm.size !== rm.size) return { status: 'conflict', detail: 'quantity epcClass keys differ' };

  let converted = false;
  let toleranceMatched = false;
  let idNormalized = false;
  for (const [cls, lRows] of lm) {
    const rRows = rm.get(cls);
    if (!rRows) return { status: 'conflict', detail: `missing epcClass ${cls}` };
    if (lRows.length !== rRows.length) {
      return { status: 'conflict', detail: `duplicate line count differs for ${cls} (${lRows.length} vs ${rRows.length})` };
    }
    // Match every row in lRows one-to-one with a compatible row in rRows
    const remaining = [...rRows];
    for (const lq of lRows) {
      let matchIdx = -1;
      let usedConversion = false;
      let usedTolerance = false;
      for (let ri = 0; ri < remaining.length; ri++) {
        const rq = remaining[ri];
        if (lq.uom === rq.uom) {
          const bothNum = Number.isFinite(lq.quantity) && Number.isFinite(rq.quantity);
          if (sameContent({ ...lq, epcClass: cls }, { ...rq, epcClass: cls })) {
            matchIdx = ri;
            usedConversion = false;
            usedTolerance = false;
            break;
          }
          if (bothNum && valuesClose(lq.quantity, rq.quantity, unitTol) &&
              sameContent({ ...lq, epcClass: cls, quantity: 0 }, { ...rq, epcClass: cls, quantity: 0 })) {
            matchIdx = ri;
            usedConversion = false;
            usedTolerance = lq.quantity !== rq.quantity;
            break;
          }
        } else if (lq.uom && rq.uom && Number.isFinite(lq.quantity) && Number.isFinite(rq.quantity)) {
          try {
            const conv = convertUnit(lq.quantity, lq.uom, rq.uom);
            if (valuesClose(conv.value, rq.quantity, unitTol) &&
                sameContent({ ...lq, epcClass: cls, quantity: 0, uom: '' }, { ...rq, epcClass: cls, quantity: 0, uom: '' })) {
              matchIdx = ri;
              usedConversion = true;
              usedTolerance = false;
              break;
            }
          } catch { /* incompatible unit, try other rows */ }
        }
      }
      if (matchIdx < 0) {
        return {
          status: 'conflict',
          detail: `quantity mismatch for ${cls}: no compatible match for ${lq.quantity ?? '(unset)'} ${lq.uom || ''}`.trim(),
        };
      }
      const matchedRow = remaining[matchIdx];
      if (lq.epcClass !== matchedRow.epcClass) idNormalized = true;
      remaining.splice(matchIdx, 1);
      if (usedConversion) converted = true;
      if (usedTolerance) toleranceMatched = true;
    }
  }
  const reordered = !converted && !toleranceMatched && !idNormalized && !sameContent(l, r);
  return { status: 'ok', converted, toleranceMatched, idNormalized, reordered };
}

function compareSensorMetadata(metaA, metaB, clockSkewSec) {
  const a = metaA ? structuredClone(metaA) : {};
  const b = metaB ? structuredClone(metaB) : {};
  let skewed = false;
  let idNormalized = false;
  for (const idField of ['deviceID', 'deviceMetadata', 'rawData', 'bizRules']) {
    if (typeof a[idField] === 'string' && typeof b[idField] === 'string' && a[idField] !== b[idField]) {
      if (keyOf(a[idField]) === keyOf(b[idField])) {
        idNormalized = true;
        a[idField] = keyOf(a[idField]);
        b[idField] = keyOf(b[idField]);
      } else {
        return { status: 'conflict', detail: `sensorMetadata.${idField} differs (${a[idField]} vs ${b[idField]})` };
      }
    }
  }
  for (const tField of ['time', 'startTime', 'endTime']) {
    if (a[tField] !== b[tField]) {
      if (typeof a[tField] === 'string' && typeof b[tField] === 'string') {
        const dt = Math.abs(Number(instant(b[tField], `right.sensorMetadata.${tField}`) - instant(a[tField], `left.sensorMetadata.${tField}`)) / 1e6);
        if (dt <= clockSkewSec) {
          skewed = true;
          delete a[tField];
          delete b[tField];
        } else {
          return { status: 'conflict', detail: `sensorMetadata.${tField} skew ${round6(dt)}s exceeds ${clockSkewSec}s` };
        }
      } else {
        return { status: 'conflict', detail: `sensorMetadata.${tField} present on only one side` };
      }
    }
  }
  if (!sameContent(a, b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !sameContent(a[k], b[k])).sort();
    return { status: 'conflict', detail: `sensorMetadata fields differ: ${keys.join(', ')}` };
  }
  return { status: 'ok', skewed, idNormalized };
}

const SENSOR_NUMERIC_UNIT_FIELDS = ['value', 'minValue', 'maxValue', 'meanValue', 'percValue'];

function compareSensorElements(leftList, rightList, { clockSkewSec, unitTol }) {
  const l = Array.isArray(leftList) ? leftList : [];
  const r = Array.isArray(rightList) ? rightList : [];
  if (l.length !== r.length) return { status: 'conflict', detail: `sensorElementList length differs (${l.length} vs ${r.length})` };
  let converted = false;
  let toleranceMatched = false;
  let skewed = false;
  let idNormalized = false;

  for (let i = 0; i < l.length; i++) {
    const metaVerdict = compareSensorMetadata(l[i].sensorMetadata, r[i].sensorMetadata, clockSkewSec);
    if (metaVerdict.status === 'conflict') return metaVerdict;
    if (metaVerdict.skewed) skewed = true;
    if (metaVerdict.idNormalized) idNormalized = true;

    // Check any extra keys on the sensorElement object itself (e.g. extensions)
    const extraL = { ...l[i] }; delete extraL.sensorMetadata; delete extraL.sensorReport;
    const extraR = { ...r[i] }; delete extraR.sensorMetadata; delete extraR.sensorReport;
    if (!sameContent(extraL, extraR)) {
      return { status: 'conflict', detail: `sensorElementList[${i}] extension fields differ` };
    }

    const lr = l[i].sensorReport || [];
    const rr = r[i].sensorReport || [];
    if (lr.length !== rr.length) return { status: 'conflict', detail: `sensorReport[${i}] length differs` };

    for (let j = 0; j < lr.length; j++) {
      const a = structuredClone(lr[j]);
      const b = structuredClone(rr[j]);
      const typeA = shortMeasurementType(a.type);
      const typeB = shortMeasurementType(b.type);
      if (typeA !== typeB) {
        return { status: 'conflict', detail: `sensorReport[${i}][${j}] measurement type differs (${a.type} vs ${b.type})` };
      }
      if (a.type !== b.type) idNormalized = true;
      const compA = shortComponent(a.component);
      const compB = shortComponent(b.component);
      if (compA !== compB) {
        return { status: 'conflict', detail: `sensorReport[${i}][${j}] component differs (${a.component} vs ${b.component})` };
      }
      if ((a.component ?? null) !== (b.component ?? null)) idNormalized = true;

      // Compare deviceID and time on sensorReport if present
      if (typeof a.deviceID === 'string' && typeof b.deviceID === 'string' && a.deviceID !== b.deviceID) {
        if (keyOf(a.deviceID) === keyOf(b.deviceID)) {
          idNormalized = true;
          a.deviceID = keyOf(a.deviceID);
          b.deviceID = keyOf(b.deviceID);
        } else {
          return { status: 'conflict', detail: `sensorReport[${i}][${j}].deviceID differs` };
        }
      }
      if (a.time !== b.time) {
        if (typeof a.time === 'string' && typeof b.time === 'string') {
          const dt = Math.abs(Number(instant(b.time, 'right.sensorReport.time') - instant(a.time, 'left.sensorReport.time')) / 1e6);
          if (dt <= clockSkewSec) {
            skewed = true;
            delete a.time;
            delete b.time;
          } else {
            return { status: 'conflict', detail: `sensorReport[${i}][${j}].time skew ${round6(dt)}s exceeds ${clockSkewSec}s` };
          }
        } else {
          return { status: 'conflict', detail: `sensorReport[${i}][${j}].time present on only one side` };
        }
      }

      // Compare every numeric measurement field (value, minValue, maxValue, meanValue, percValue)
      const uomA = a.uom ?? null;
      const uomB = b.uom ?? null;
      for (const nf of SENSOR_NUMERIC_UNIT_FIELDS) {
        const hasA = a[nf] !== undefined;
        const hasB = b[nf] !== undefined;
        if (!hasA && !hasB) continue;
        if (hasA !== hasB) {
          return { status: 'conflict', detail: `sensorReport[${i}][${j}].${nf} present on only one side` };
        }
        if (Number.isFinite(a[nf]) && Number.isFinite(b[nf])) {
          if (uomA === uomB) {
            if (!valuesClose(a[nf], b[nf], unitTol)) {
              return { status: 'conflict', detail: `sensor ${typeA} ${nf} differs beyond tolerance: ${a[nf]} vs ${b[nf]} ${uomA || ''}`.trim() };
            }
            if (a[nf] !== b[nf]) toleranceMatched = true;
          } else if (uomA && uomB) {
            try {
              const conv = convertUnit(a[nf], uomA, uomB, { measurement: typeA });
              if (!valuesClose(conv.value, b[nf], unitTol)) {
                return { status: 'conflict', detail: `sensor ${typeA} ${nf} converted reading differs: ${a[nf]} ${uomA} (= ${round6(conv.value)} ${uomB}) vs ${b[nf]} ${uomB}` };
              }
              converted = true;
            } catch {
              return { status: 'conflict', detail: `incompatible sensor units for ${typeA}: ${uomA} vs ${uomB}` };
            }
          } else {
            return { status: 'conflict', detail: `sensor ${typeA} uom missing on one side` };
          }
        } else if (!sameContent(a[nf], b[nf])) {
          return { status: 'conflict', detail: `sensorReport[${i}][${j}].${nf} differs` };
        }
        delete a[nf];
        delete b[nf];
      }

      // Compare sDev (scale-only ratio for non-affine units, or exact when uom equal)
      if (a.sDev !== undefined || b.sDev !== undefined) {
        if (a.sDev === undefined || b.sDev === undefined) {
          return { status: 'conflict', detail: `sensorReport[${i}][${j}].sDev present on only one side` };
        }
        if (uomA === uomB) {
          if (!valuesClose(a.sDev, b.sDev, unitTol)) {
            return { status: 'conflict', detail: `sensor ${typeA} sDev differs: ${a.sDev} vs ${b.sDev}` };
          }
          if (a.sDev !== b.sDev) toleranceMatched = true;
        } else if (uomA && uomB) {
          try {
            const delta = convertUnit(a.sDev, uomA, uomB, { measurement: typeA, allowAffine: false });
            if (!valuesClose(delta.value, b.sDev, unitTol)) {
              return { status: 'conflict', detail: `sensor ${typeA} converted sDev differs` };
            }
            converted = true;
          } catch {
            return { status: 'conflict', detail: `cannot convert sensor sDev across ${uomA} vs ${uomB}` };
          }
        } else {
          return { status: 'conflict', detail: `sensor ${typeA} uom missing on one side for sDev` };
        }
        delete a.sDev;
        delete b.sDev;
      }

      // Strip already-verified fields and verify ALL remaining report fields match exactly
      delete a.type; delete b.type;
      delete a.component; delete b.component;
      delete a.uom; delete b.uom;
      if (!sameContent(a, b)) {
        const diffKeys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !sameContent(a[k], b[k])).sort();
        return { status: 'conflict', detail: `sensorReport[${i}][${j}] fields differ: ${diffKeys.join(', ')}` };
      }
    }
  }

  return {
    status: converted ? 'unit_converted' : (toleranceMatched || skewed || idNormalized) ? 'explained' : 'exact',
    converted,
    toleranceMatched,
    skewed,
    idNormalized,
  };
}

function classifyEventPair(leftEv, rightEv, { clockSkewSec, unitTol }) {
  const a0 = stripRuntimeMetadata(leftEv);
  const b0 = stripRuntimeMetadata(rightEv);
  if (sameContent(a0, b0)) return { kind: 'exact', reasons: [] };

  const reasons = [];
  const addReason = r => { if (!reasons.includes(r)) reasons.push(r); };

  const aNorm = normalizeIdentifiers(a0);
  const bNorm = normalizeIdentifiers(b0);
  if (!sameContent(a0, b0) && sameContent(aNorm, bNorm)) {
    return { kind: 'explained', reasons: ['IDENTIFIER_FORMAT_EQUIVALENT'] };
  }

  // Check eventTime skew
  let timeDeltaSec = 0;
  if (aNorm.eventTime !== bNorm.eventTime) {
    const ta = instant(aNorm.eventTime, 'left.eventTime');
    const tb = instant(bNorm.eventTime, 'right.eventTime');
    timeDeltaSec = Number(tb - ta) / 1e6;
    if (Math.abs(timeDeltaSec) <= clockSkewSec) {
      addReason('CLOCK_SKEW_WITHIN_TOLERANCE');
    } else {
      return {
        kind: 'conflict',
        code: 'CLOCK_SKEW_EXCEEDED',
        detail: `eventTime differs by ${round6(timeDeltaSec)}s (tolerance ${clockSkewSec}s)`,
      };
    }
  }

  // Check quantity lists and sensor reports via unit conversion tolerance
  for (const field of QTY_ARRAY_FIELDS) {
    if (a0[field] !== undefined || b0[field] !== undefined) {
      const qRes = compareQuantityLists(a0[field], b0[field], unitTol);
      if (qRes.status === 'conflict') {
        return { kind: 'conflict', code: 'QUANTITY_OR_SENSOR_DISAGREEMENT', detail: `${field}: ${qRes.detail}` };
      }
      if (qRes.converted) addReason('UNIT_CONVERSION_EQUIVALENT');
      if (qRes.toleranceMatched) addReason('MEASUREMENT_WITHIN_TOLERANCE');
      if (qRes.idNormalized) addReason('IDENTIFIER_FORMAT_EQUIVALENT');
      if (qRes.reordered) addReason('LIST_ORDER_EQUIVALENT');
    }
  }
  if (aNorm.sensorElementList !== undefined || bNorm.sensorElementList !== undefined) {
    const sRes = compareSensorElements(aNorm.sensorElementList, bNorm.sensorElementList, { clockSkewSec, unitTol });
    if (sRes.status === 'conflict') {
      return { kind: 'conflict', code: 'QUANTITY_OR_SENSOR_DISAGREEMENT', detail: sRes.detail };
    }
    if (sRes.converted) addReason('UNIT_CONVERSION_EQUIVALENT');
    if (sRes.toleranceMatched) addReason('MEASUREMENT_WITHIN_TOLERANCE');
    if (sRes.skewed) addReason('CLOCK_SKEW_WITHIN_TOLERANCE');
    if (sRes.idNormalized) addReason('IDENTIFIER_FORMAT_EQUIVALENT');
  }

  // Strip the already-compared fields and verify all remaining fields match
  const restA = { ...aNorm };
  const restB = { ...bNorm };
  delete restA.eventTime; delete restB.eventTime;
  delete restA.eventTimeZoneOffset; delete restB.eventTimeZoneOffset;
  for (const f of [...QTY_ARRAY_FIELDS, 'sensorElementList']) {
    delete restA[f]; delete restB[f];
  }
  if (!sameContent(restA, restB)) {
    const differingKeys = [...new Set([...Object.keys(restA), ...Object.keys(restB)])]
      .filter(k => !sameContent(restA[k], restB[k]))
      .sort();
    return {
      kind: 'conflict',
      code: 'EVENT_PAYLOAD_CONFLICT',
      detail: `fields differ: ${differingKeys.join(', ')}`,
    };
  }

  // If identifier normalization was also needed on non-time/non-unit fields, record it
  const rawWithoutTimeUnit = stripRuntimeMetadata(leftEv);
  const rawRightWithoutTimeUnit = stripRuntimeMetadata(rightEv);
  for (const f of ['eventTime', 'eventTimeZoneOffset', ...QTY_ARRAY_FIELDS, 'sensorElementList']) {
    delete rawWithoutTimeUnit[f]; delete rawRightWithoutTimeUnit[f];
  }
  if (!sameContent(rawWithoutTimeUnit, rawRightWithoutTimeUnit)) {
    addReason('IDENTIFIER_FORMAT_EQUIVALENT');
  }
  if (!reasons.length && a0.eventTimeZoneOffset !== b0.eventTimeZoneOffset) {
    addReason('TIMEZONE_OFFSET_REPRESENTATION');
  }
  // Fail-closed: never emit an "explained" verdict with zero concrete reasons!
  if (!reasons.length) {
    return {
      kind: 'conflict',
      code: 'EVENT_PAYLOAD_CONFLICT',
      detail: 'events differ structurally with no recognized tolerance explanation',
    };
  }
  return {
    kind: 'explained',
    reasons,
    ...(timeDeltaSec !== 0 ? { clockSkewSeconds: round6(timeDeltaSec) } : {}),
  };
}

function catalogRelation(leftIds, rightIds) {
  let inBoth = 0;
  for (const id of leftIds) if (rightIds.has(id)) inBoth++;
  if (leftIds.size === 0 && rightIds.size === 0) return 'equal';
  if (inBoth === leftIds.size && inBoth === rightIds.size) return 'equal';
  if (inBoth === leftIds.size && leftIds.size < rightIds.size) return 'subset';
  if (inBoth === rightIds.size && rightIds.size < leftIds.size) return 'superset';
  if (inBoth === 0) return 'disjoint';
  return 'overlapping';
}

function reconcileDocumentSets(leftDocs, rightDocs, options = {}) {
  const mode = options.mode === 'revisit' ? 'revisit' : 'partner';
  const clockSkewSec = options.clockSkewSec === undefined ? 60 : Number(options.clockSkewSec);
  const unitTol = options.unitTolerance === undefined ? 0.001 : Number(options.unitTolerance);
  check(Array.isArray(leftDocs) && leftDocs.length > 0, mode === 'revisit' ? 'before' : 'left',
    'supply at least one EPCIS document', 'InvalidInput');
  check(Array.isArray(rightDocs) && rightDocs.length > 0, mode === 'revisit' ? 'after' : 'right',
    'supply at least one EPCIS document', 'InvalidInput');
  check(Number.isFinite(clockSkewSec) && clockSkewSec >= 0, 'clockSkewSec', 'expected a non-negative number', 'InvalidInput');
  check(Number.isFinite(unitTol) && unitTol >= 0 && unitTol <= 1, 'unitTolerance', 'expected a fraction in [0, 1]', 'InvalidInput');

  const hLeft = history(leftDocs);
  const hRight = history(rightDocs);

  const leftEffective = new Map(hLeft.effective.map(ev => [ev.eventID, ev]));
  const rightEffective = new Map(hRight.effective.map(ev => [ev.eventID, ev]));
  const leftDeclIds = new Set(hLeft.raw.filter(e => e.errorDeclaration).map(e => e.eventID));
  const rightDeclIds = new Set(hRight.raw.filter(e => e.errorDeclaration).map(e => e.eventID));
  const rightCorrectiveMap = new Map();
  for (const decl of hRight.raw.filter(e => e.errorDeclaration)) {
    rightCorrectiveMap.set(decl.eventID, decl.errorDeclaration.correctiveEventIDs || []);
  }
  const leftCorrectiveMap = new Map();
  for (const decl of hLeft.raw.filter(e => e.errorDeclaration)) {
    leftCorrectiveMap.set(decl.eventID, decl.errorDeclaration.correctiveEventIDs || []);
  }

  const matched = [];
  const appeared = [];
  const vanished = [];
  const explainedDifferences = [];
  const unexplainedConflicts = [];

  const allIds = [...new Set([...leftEffective.keys(), ...rightEffective.keys()])].sort(compareText);
  let idFormatExplained = 0;
  let clockSkewExplained = 0;
  let unitConvExplained = 0;
  let retractedExplained = 0;
  let clockSkewConflicts = 0;
  let measurementConflicts = 0;
  let payloadConflicts = 0;
  let unexplainedVanished = 0;
  let unexplainedResurrected = 0;
  let unitChecksAttempted = 0;
  let sensorChecksAttempted = 0;

  for (const id of allIds) {
    const lEv = leftEffective.get(id);
    const rEv = rightEffective.get(id);
    if (lEv && rEv) {
      if (QTY_ARRAY_FIELDS.some(f => lEv[f] || rEv[f])) unitChecksAttempted++;
      if (lEv.sensorElementList || rEv.sensorElementList) sensorChecksAttempted++;
      const verdict = classifyEventPair(lEv, rEv, { clockSkewSec, unitTol });
      if (verdict.kind === 'exact') {
        matched.push({ eventID: id, type: lEv.type, status: 'exact' });
      } else if (verdict.kind === 'explained') {
        matched.push({ eventID: id, type: lEv.type, status: 'explained' });
        if (verdict.reasons.includes('IDENTIFIER_FORMAT_EQUIVALENT')) idFormatExplained++;
        if (verdict.reasons.includes('CLOCK_SKEW_WITHIN_TOLERANCE')) clockSkewExplained++;
        if (verdict.reasons.includes('UNIT_CONVERSION_EQUIVALENT') || verdict.reasons.includes('MEASUREMENT_WITHIN_TOLERANCE')) unitConvExplained++;
        explainedDifferences.push({
          eventID: id,
          reasons: verdict.reasons,
          ...(verdict.clockSkewSeconds !== undefined ? { clockSkewSeconds: verdict.clockSkewSeconds } : {}),
        });
      } else {
        if (verdict.code === 'CLOCK_SKEW_EXCEEDED') clockSkewConflicts++;
        else if (verdict.code === 'QUANTITY_OR_SENSOR_DISAGREEMENT') measurementConflicts++;
        else payloadConflicts++;
        unexplainedConflicts.push({
          eventID: id,
          code: verdict.code,
          detail: verdict.detail,
        });
      }
    } else if (!lEv && rEv) {
      if (leftDeclIds.has(id)) {
        if (mode === 'revisit') {
          // In a monotonic snapshot revisit, an event retracted by errorDeclaration in
          // `before` must never reappear active in `after` without its retraction!
          unexplainedResurrected++;
          appeared.push({ eventID: id, type: rEv.type, eventTime: rEv.eventTime });
          unexplainedConflicts.push({
            eventID: id,
            code: 'UNEXPLAINED_RESURRECTION',
            detail: 'event retracted by errorDeclaration in earlier snapshot reappeared active in later snapshot',
          });
        } else {
          retractedExplained++;
          explainedDifferences.push({
            eventID: id,
            reasons: ['RETRACTED_ON_LEFT_BY_ERROR_DECLARATION'],
            correctiveEventIDs: leftCorrectiveMap.get(id) || [],
          });
        }
      } else {
        appeared.push({ eventID: id, type: rEv.type, eventTime: rEv.eventTime });
      }
    } else if (lEv && !rEv) {
      if (rightDeclIds.has(id)) {
        retractedExplained++;
        explainedDifferences.push({
          eventID: id,
          reasons: ['RETRACTED_BY_ERROR_DECLARATION'],
          correctiveEventIDs: rightCorrectiveMap.get(id) || [],
        });
      } else {
        vanished.push({ eventID: id, type: lEv.type, eventTime: lEv.eventTime });
        if (mode === 'revisit') {
          unexplainedVanished++;
          unexplainedConflicts.push({
            eventID: id,
            code: 'UNEXPLAINED_VANISHED',
            detail: 'event present in earlier snapshot disappeared without an errorDeclaration in the later snapshot',
          });
        }
      }
    }
  }

  const relation = catalogRelation(new Set(leftEffective.keys()), new Set(rightEffective.keys()));
  const checked = [
    {
      check: 'event_id_alignment',
      status: (unexplainedVanished > 0 || unexplainedResurrected > 0) ? 'conflict'
        : allIds.length ? 'passed' : 'skipped',
      count: allIds.length,
      detail: `${matched.length} shared, ${appeared.length} appeared, ${vanished.length} vanished`,
    },
    {
      check: 'error_declaration_lineage',
      status: unexplainedResurrected > 0 ? 'conflict'
        : retractedExplained > 0 ? 'explained'
        : (leftDeclIds.size || rightDeclIds.size ? 'passed' : 'skipped'),
      count: retractedExplained + unexplainedResurrected,
      detail: unexplainedResurrected > 0
        ? `${unexplainedResurrected} retracted event(s) resurrected without errorDeclaration; ${retractedExplained} explained`
        : retractedExplained > 0
          ? `${retractedExplained} absence(s) explained by EPCIS errorDeclaration`
          : 'no errorDeclaration-explained absences',
    },
    {
      check: 'identifier_urn_dl_equivalence',
      status: idFormatExplained > 0 ? 'explained' : 'passed',
      count: idFormatExplained,
      detail: `${idFormatExplained} event(s) matched after URN/Digital Link canonicalization`,
    },
    {
      check: 'clock_skew_tolerance',
      status: clockSkewConflicts > 0 ? 'conflict' : (clockSkewExplained > 0 ? 'explained' : 'passed'),
      count: clockSkewExplained + clockSkewConflicts,
      detail: `tolerance=${clockSkewSec}s; ${clockSkewExplained} within tolerance, ${clockSkewConflicts} exceeded`,
    },
    {
      check: 'unit_conversion_equivalence',
      status: unitChecksAttempted === 0 && sensorChecksAttempted === 0 ? 'skipped'
        : measurementConflicts > 0 ? 'conflict'
        : unitConvExplained > 0 ? 'explained' : 'passed',
      count: unitChecksAttempted + sensorChecksAttempted,
      detail: unitChecksAttempted === 0 && sensorChecksAttempted === 0
        ? 'no shared events contained quantity lists or sensor reports'
        : `tolerance=${unitTol}; ${unitConvExplained} unit-converted equivalent, ${measurementConflicts} disagreement(s)`,
    },
    {
      check: 'payload_integrity',
      status: payloadConflicts > 0 ? 'conflict' : 'passed',
      count: payloadConflicts,
      detail: `${payloadConflicts} shared event(s) with irreconcilable non-time/non-unit field conflicts`,
    },
  ];

  const nUnexplained = unexplainedConflicts.length;
  const needsConfirmation = nUnexplained > 0 || (mode === 'partner' && (appeared.length > 0 || vanished.length > 0));
  const alerts = [];
  if (nUnexplained > 0) {
    alerts.push({
      reason: 'UNEXPLAINED_CONFLICTS',
      detail: `${nUnexplained} event conflict(s) could not be reconciled within stated tolerances`,
      count: nUnexplained,
      examples: unexplainedConflicts.slice(0, 5).map(c => c.eventID),
    });
  }
  if (mode === 'partner' && (appeared.length > 0 || vanished.length > 0)) {
    alerts.push({
      reason: 'PARTNER_SET_ASYMMETRY',
      detail: `${appeared.length} event(s) only on right, ${vanished.length} event(s) only on left`,
      count: appeared.length + vanished.length,
    });
  }
  if (unexplainedVanished > 0) {
    alerts.push({
      reason: 'UNEXPLAINED_VANISHED',
      detail: `${unexplainedVanished} event(s) disappeared between snapshots without errorDeclaration`,
      count: unexplainedVanished,
    });
  }
  if (unexplainedResurrected > 0) {
    alerts.push({
      reason: 'UNEXPLAINED_RESURRECTION',
      detail: `${unexplainedResurrected} retracted event(s) reappeared active in later snapshot`,
      count: unexplainedResurrected,
    });
  }

  return {
    schema: mode === 'revisit' ? 'epcis/snapshot-revisit/1.0' : 'epcis/partner-reconcile/1.0',
    mode,
    tolerances: { clockSkewSec, unitTolerance: unitTol },
    catalogRelationship: relation,
    counts: {
      [mode === 'revisit' ? 'beforeEffective' : 'leftEffective']: leftEffective.size,
      [mode === 'revisit' ? 'afterEffective' : 'rightEffective']: rightEffective.size,
      matched: matched.length,
      appeared: appeared.length,
      vanished: vanished.length,
      explainedDifferences: explainedDifferences.length,
      nUnexplained,
    },
    needsConfirmation,
    reviewRequired: alerts.length > 0,
    checked,
    matched,
    appeared,
    vanished,
    explainedDifferences,
    unexplainedConflicts,
    alerts,
    caveat: RECONCILE_CAVEAT,
  };
}

function partnerReconcile(leftDocs, rightDocs, options = {}) {
  return reconcileDocumentSets(leftDocs, rightDocs, { ...options, mode: 'partner' });
}

function snapshotRevisit(beforeDocs, afterDocs, options = {}) {
  return reconcileDocumentSets(beforeDocs, afterDocs, { ...options, mode: 'revisit' });
}

module.exports = {
  RECONCILE_CAVEAT,
  partnerReconcile,
  snapshotRevisit,
};
