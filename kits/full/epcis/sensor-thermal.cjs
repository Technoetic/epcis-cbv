'use strict';

// Opt-in cold-chain Arrhenius Mean Kinetic Temperature (MKT), cumulative
// thermal excursion budget with gap-censoring guard, device-switch step &
// diverging-drift audit, and auxiliary data-quality stream gating (v0.20.0).
//
// Zero external dependencies; strictly opt-in under contracts sensorTraceAnomaly.
//
// Research & standards lineage (patterns only, no external calls):
// - Haynes (1971), Worldwide virtual temperatures for product stability testing,
//   J. Pharm. Sci. 60(6):927-929: https://doi.org/10.1002/jps.2600600629
// - USP General Chapter <1079.2> Mean Kinetic Temperature:
//   https://www.usp.org/health-quality-safety/usp-general-chapter-1079-2
// - Iskakov (2026), Drifting apart across satellite switch: https://arxiv.org/abs/2612.41248
// - Capturing System Drift with Time Series Calibration: https://arxiv.org/abs/2509.13010
// - Incorporating LIGO Data Quality Streams: https://arxiv.org/abs/2204.03091
// - Controlling Outlier Contamination: https://arxiv.org/abs/2112.05698
// - AstroQ /revisit/ladder (instrument generation transition separation)

const { check } = require('./profile.cjs');
const { canConvert, convertUnit } = require('./cbv/unit-convert.cjs');

const GAS_CONSTANT_J_PER_MOL_K = 8.314462618;
const DEFAULT_EA_KJ_PER_MOL = 83.144; // USP <1079.2> default ΔH = 83.144 kJ/mol (~10,000 K)
const TEMP_UOMS = new Set(['CEL', 'FAH', 'KEL']);

const THERMAL_LIMITS = Object.freeze([
  'Arrhenius Mean Kinetic Temperature (MKT) and cumulative excursion budgets are computed strictly over observed non-gap intervals; unobserved gaps are never interpolated and are flagged as censored.',
  'MKT does not authorize chronically out-of-control lanes (USP <1079.2>) and is not a regulatory disposition or stability certification.',
  'Device-switch discontinuity and drift divergence audits detect statistical shifts across declared deviceID transitions; they do not replace accredited instrument calibration certificates.',
]);

const round4 = n => Number(n.toFixed(4));
const round6 = n => Number(n.toFixed(6));

function deltaSec(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return Number(b - a) / 1e6;
  return Number(b) - Number(a);
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function madScale(values) {
  const med = median(values);
  if (med === null) return 0;
  return 1.4826 * (median(values.map(v => Math.abs(v - med))) ?? 0);
}

function toKelvin(value, uom) {
  if (uom === 'CEL') return value + 273.15;
  if (uom === 'FAH') return (value - 32) * (5 / 9) + 273.15;
  if (uom === 'KEL') return value;
  return null;
}

function fromKelvin(k, uom) {
  if (uom === 'CEL') return k - 273.15;
  if (uom === 'FAH') return (k - 273.15) * (9 / 5) + 32;
  if (uom === 'KEL') return k;
  return null;
}

// Numerically stable log-sum-exp for weighted Arrhenius exponent:
//   MKT_K = (Ea / R) / (-ln( sum(w_i * exp(-Ea / (R * T_i))) / sum(w_i) ))
function arrheniusMktKelvin(kelvins, weights, eaOverR) {
  const exponents = kelvins.map(T => -eaOverR / T);
  let maxExp = -Infinity;
  for (let i = 0; i < exponents.length; i++) {
    if (weights[i] > 0 && exponents[i] > maxExp) maxExp = exponents[i];
  }
  let sumW = 0;
  let sumScaled = 0;
  for (let i = 0; i < exponents.length; i++) {
    if (weights[i] <= 0) continue;
    sumW += weights[i];
    sumScaled += weights[i] * Math.exp(exponents[i] - maxExp);
  }
  if (sumW <= 0 || sumScaled <= 0) return null;
  const logAvg = maxExp + Math.log(sumScaled / sumW);
  if (!(logAvg < 0)) return null;
  return eaOverR / (-logAvg);
}

/**
 * Compute Haynes (1971) / USP <1079.2> equal-weight and gap-aware time-weighted
 * Arrhenius MKT plus cumulative thermal excursion duration and degree-hours.
 */
function computeMktAndBudget(points, uom, options = {}) {
  const eaKj = options.eaKj === undefined ? DEFAULT_EA_KJ_PER_MOL : Number(options.eaKj);
  check(Number.isFinite(eaKj) && eaKj > 0 && eaKj <= 500, 'eaKj',
    'expected activation energy in (0, 500] kJ/mol', 'InvalidInput');
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const mktMax = options.mktMax === undefined ? undefined : Number(options.mktMax);
  const maxExcursionMinutes = options.maxExcursionMinutes === undefined ? undefined : Number(options.maxExcursionMinutes);
  const minLimit = options.min === undefined ? undefined : Number(options.min);
  const maxLimit = options.max === undefined ? undefined : Number(options.max);

  if (!TEMP_UOMS.has(uom)) {
    const detail = `MKT requires a temperature unit (CEL, FAH or KEL); got ${uom || 'none'}`;
    return {
      status: 'unsupported_unit',
      uom,
      eaKj,
      reason: 'MKT_UNSUPPORTED_UNIT',
      detail,
      verdict: 'incomplete',
      alerts: [{ reason: 'MKT_UNSUPPORTED_UNIT', detail }],
    };
  }
  if (!Array.isArray(points) || points.length === 0) {
    return {
      status: 'insufficient',
      uom,
      eaKj,
      reason: 'MKT_NO_READINGS',
      verdict: 'incomplete',
      alerts: [],
    };
  }

  const kelvins = [];
  for (const p of points) {
    const k = toKelvin(p.v, uom);
    if (!Number.isFinite(k) || k <= 0) {
      const detail = `reading ${p.v} ${uom} is at or below absolute zero`;
      return {
        status: 'invalid_reading',
        uom,
        eaKj,
        reason: 'BELOW_ABSOLUTE_ZERO',
        detail,
        verdict: 'incomplete',
        alerts: [{ reason: 'BELOW_ABSOLUTE_ZERO', detail }],
      };
    }
    kelvins.push(k);
  }

  const eaOverR = (eaKj * 1000) / GAS_CONSTANT_J_PER_MOL_K;
  const equalWeights = points.map(() => 1);
  const equalMktK = arrheniusMktKelvin(kelvins, equalWeights, eaOverR);
  const equalMkt = equalMktK !== null ? round4(fromKelvin(equalMktK, uom)) : null;

  // Determine median inter-sample spacing to detect unobserved gaps
  const dts = [];
  for (let i = 1; i < points.length; i++) {
    const dt = deltaSec(points[i - 1].t, points[i].t);
    if (dt > 0) dts.push(dt);
  }
  const usualDt = points.length >= 4 ? median(dts) : null;
  const gapCutoff = usualDt !== null ? usualDt * timeGapFactor : Infinity;

  // Trapezoidal time-weights over continuous non-gap intervals (unobserved gaps censored)
  const trapWeights = new Array(points.length).fill(0);
  let observedSeconds = 0;
  let censoredGapSeconds = 0;
  let gapCount = 0;
  let highExcursionSec = 0;
  let lowExcursionSec = 0;
  let highDegreeHours = 0;
  let lowDegreeHours = 0;
  let highEpisodes = 0;
  let lowEpisodes = 0;
  let inHigh = false;
  let inLow = false;

  for (let i = 0; i < points.length; i++) {
    const v = points[i].v;
    const isHigh = maxLimit !== undefined && v > maxLimit;
    const isLow = minLimit !== undefined && v < minLimit;
    if (isHigh && !inHigh) { highEpisodes++; inHigh = true; } else if (!isHigh) inHigh = false;
    if (isLow && !inLow) { lowEpisodes++; inLow = true; } else if (!isLow) inLow = false;
  }

  for (let i = 1; i < points.length; i++) {
    const dt = deltaSec(points[i - 1].t, points[i].t);
    if (dt <= 0) continue;
    if (dt > gapCutoff) {
      gapCount++;
      censoredGapSeconds += dt;
      continue;
    }
    observedSeconds += dt;
    trapWeights[i - 1] += dt / 2;
    trapWeights[i] += dt / 2;

    const v0 = points[i - 1].v;
    const v1 = points[i].v;
    const vMid = (v0 + v1) / 2;
    if (maxLimit !== undefined) {
      const ex0 = Math.max(0, v0 - maxLimit);
      const ex1 = Math.max(0, v1 - maxLimit);
      if (ex0 > 0 || ex1 > 0) {
        const frac = (ex0 > 0 && ex1 > 0) ? 1 : (ex0 > 0 ? ex0 / (v0 - v1) : ex1 / (v1 - v0));
        const dur = dt * Math.min(1, Math.max(0, frac));
        highExcursionSec += dur;
        const avgExcess = (ex0 > 0 && ex1 > 0) ? (vMid - maxLimit) : (Math.max(ex0, ex1) / 2);
        highDegreeHours += (avgExcess * dur) / 3600;
      }
    }
    if (minLimit !== undefined) {
      const ex0 = Math.max(0, minLimit - v0);
      const ex1 = Math.max(0, minLimit - v1);
      if (ex0 > 0 || ex1 > 0) {
        const frac = (ex0 > 0 && ex1 > 0) ? 1 : (ex0 > 0 ? ex0 / (v1 - v0) : ex1 / (v0 - v1));
        const dur = dt * Math.min(1, Math.max(0, frac));
        lowExcursionSec += dur;
        const avgExcess = (ex0 > 0 && ex1 > 0) ? (minLimit - vMid) : (Math.max(ex0, ex1) / 2);
        lowDegreeHours += (avgExcess * dur) / 3600;
      }
    }
  }

  const totalSpanSec = points.length >= 2 ? Math.max(0, deltaSec(points[0].t, points.at(-1).t)) : 0;
  const timeWeightedMktK = observedSeconds > 0 ? arrheniusMktKelvin(kelvins, trapWeights, eaOverR) : null;
  const timeWeightedMkt = timeWeightedMktK !== null ? round4(fromKelvin(timeWeightedMktK, uom)) : null;
  const arithmeticMean = round4(points.reduce((a, p) => a + p.v, 0) / points.length);
  const peak = round4(Math.max(...points.map(p => p.v)));
  const trough = round4(Math.min(...points.map(p => p.v)));
  const observedFraction = totalSpanSec > 0 ? round6(observedSeconds / totalSpanSec) : (points.length === 1 ? 0 : 1);
  const totalExcursionMinutes = round4((highExcursionSec + lowExcursionSec) / 60);

  const primaryMkt = timeWeightedMkt ?? equalMkt;
  const mktExceeded = mktMax !== undefined && primaryMkt !== null && primaryMkt > mktMax;
  const budgetExceeded = maxExcursionMinutes !== undefined && totalExcursionMinutes > maxExcursionMinutes;
  const gapCensored = gapCount > 0;

  let verdict = 'evaluated';
  if (mktMax !== undefined || maxExcursionMinutes !== undefined) {
    if (mktExceeded || budgetExceeded) verdict = 'exceeded';
    else if (gapCensored || points.length < 2) verdict = 'incomplete';
    else verdict = 'within';
  } else if (gapCensored) {
    verdict = 'censored';
  }

  const alerts = [];
  if (gapCensored) {
    alerts.push({
      reason: 'MKT_GAP_CENSORED',
      detail: `${gapCount} unobserved gap(s) totaling ${round4(censoredGapSeconds / 60)} min were excluded from MKT and excursion duration; observed span covers ${round4(observedFraction * 100)}% of total duration`,
    });
  }
  if (mktExceeded) {
    alerts.push({
      reason: 'MKT_LIMIT_EXCEEDED',
      detail: `computed MKT (${primaryMkt} ${uom}) exceeds --mkt-max (${mktMax} ${uom})`,
    });
  }
  if (budgetExceeded) {
    alerts.push({
      reason: 'EXCURSION_BUDGET_EXCEEDED',
      detail: `cumulative excursion duration (${totalExcursionMinutes} min) exceeds --max-excursion-minutes (${maxExcursionMinutes} min)`,
    });
  }

  return {
    status: 'computed',
    uom,
    eaKj,
    samples: points.length,
    arithmeticMean,
    equalWeightMkt: equalMkt,
    timeWeightedMkt,
    peak,
    trough,
    coverage: {
      totalSpanSeconds: round4(totalSpanSec),
      observedSeconds: round4(observedSeconds),
      censoredGapSeconds: round4(censoredGapSeconds),
      observedFraction,
      gapCount,
      gapCensored,
    },
    excursionBudget: {
      minLimit: minLimit ?? null,
      maxLimit: maxLimit ?? null,
      mktMax: mktMax ?? null,
      maxExcursionMinutes: maxExcursionMinutes ?? null,
      highExcursionMinutes: round4(highExcursionSec / 60),
      lowExcursionMinutes: round4(lowExcursionSec / 60),
      totalExcursionMinutes,
      highDegreeHours: round4(highDegreeHours),
      lowDegreeHours: round4(lowDegreeHours),
      highEpisodes,
      lowEpisodes,
    },
    verdict,
    alerts,
  };
}

// Robust Theil-Sen median slope (unit per hour) for outlier-resistant drift detection (arXiv:2112.05698)
function theilSenSlopePerHour(pairs) {
  const slopes = [];
  const cap = Math.min(pairs.length, 200);
  for (let i = 0; i < cap; i++) {
    for (let j = i + 1; j < cap; j++) {
      const dtHours = deltaSec(pairs[i].t, pairs[j].t) / 3600;
      if (dtHours > 0) slopes.push((pairs[j].diff - pairs[i].diff) / dtHours);
    }
  }
  return median(slopes);
}

/**
 * Audit deviceID transitions within the same measurement type (converting
 * compatible units via unit-convert.cjs) for step discontinuities across the
 * handoff boundary and diverging drift during overlapping operation
 * (NR-2026.1660, arXiv:2509.13010, AstroQ /revisit/ladder).
 */
function auditDeviceSwitch(seriesList, options = {}) {
  const stepThreshold = options.stepThreshold === undefined ? undefined : Number(options.stepThreshold);
  const driftRateThreshold = options.driftRateThreshold === undefined ? undefined : Number(options.driftRateThreshold);
  const windowN = 5;

  // Group series by (type, component)
  const byMeasurement = new Map();
  for (const s of seriesList) {
    if (!s.deviceID || !s.points || s.points.length < 2) continue;
    const key = JSON.stringify([s.type, s.component ?? null]);
    if (!byMeasurement.has(key)) byMeasurement.set(key, []);
    byMeasurement.get(key).push(s);
  }

  const transitions = [];
  const alerts = [];

  for (const group of byMeasurement.values()) {
    if (group.length < 2) continue;
    // Sort devices by their first observation timestamp
    const ordered = [...group].sort((a, b) => (a.points[0].t < b.points[0].t ? -1 : a.points[0].t > b.points[0].t ? 1 : 0));
    const baseUom = ordered[0].uom;

    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const a = ordered[i], b = ordered[j];
        if (a.deviceID === b.deviceID) continue;

        let bVals = b.points.map(p => p.v);
        let convertedUom = baseUom;
        if (a.uom !== b.uom) {
          if (!a.uom || !b.uom || !canConvert(b.uom, a.uom, { measurement: a.type })) continue;
          bVals = b.points.map(p => convertUnit(p.v, b.uom, a.uom, { measurement: a.type }).value);
          convertedUom = a.uom;
        } else {
          convertedUom = a.uom;
        }

        const aStart = a.points[0].t, aEnd = a.points.at(-1).t;
        const bStart = b.points[0].t, bEnd = b.points.at(-1).t;
        const overlapStart = aStart > bStart ? aStart : bStart;
        const overlapEnd = aEnd < bEnd ? aEnd : bEnd;
        const hasOverlap = overlapEnd > overlapStart;

        // 1. Overlapping aligned differences (linearly interpolate A onto B timestamps inside overlap)
        const diffs = [];
        if (hasOverlap) {
          let ai = 0;
          for (let bi = 0; bi < b.points.length; bi++) {
            const bt = b.points[bi].t;
            if (bt < overlapStart || bt > overlapEnd) continue;
            while (ai + 1 < a.points.length && a.points[ai + 1].t < bt) ai++;
            let aEst = null;
            if (a.points[ai].t === bt) aEst = a.points[ai].v;
            else if (ai + 1 < a.points.length && a.points[ai].t <= bt && a.points[ai + 1].t >= bt) {
              const dtTotal = deltaSec(a.points[ai].t, a.points[ai + 1].t);
              if (dtTotal > 0) {
                const frac = deltaSec(a.points[ai].t, bt) / dtTotal;
                aEst = a.points[ai].v + frac * (a.points[ai + 1].v - a.points[ai].v);
              }
            }
            if (aEst !== null) diffs.push({ t: bt, diff: bVals[bi] - aEst });
          }
        }

        // 2. Boundary step discontinuity:
        //    - Sequential / staggered switch (aBefore.length >= 2): compare A tail before bStart vs B head.
        //    - Concurrent overlapping start (hasOverlap && aBefore.length < 2): compare aligned initial differences
        //      so two identical trending sensors never trigger a false step discontinuity.
        const aBefore = a.points.filter(p => p.t <= bStart);
        let stepDelta;
        if (aBefore.length >= 2 || !hasOverlap) {
          const aTail = (aBefore.length >= 2 ? aBefore : a.points).slice(-windowN).map(p => p.v);
          const bHead = bVals.slice(0, windowN);
          stepDelta = round4(median(bHead) - median(aTail));
        } else {
          stepDelta = diffs.length ? round4(median(diffs.slice(0, windowN).map(d => d.diff))) : 0;
        }
        const noiseScale = Math.max(0.25, madScale(a.points.map(p => p.v)), madScale(bVals));
        const effectiveStepThreshold = stepThreshold ?? (convertedUom === 'CEL' ? 1.5 : convertedUom === 'FAH' ? 2.7 : 3 * noiseScale);
        const stepFlagged = Math.abs(stepDelta) >= effectiveStepThreshold;

        // 3. Overlapping diverging drift (Theil-Sen median slope over aligned differences)
        const overlapSamples = diffs.length;
        let overlapSpanHours = 0;
        let driftSlopePerHour = null;
        let totalDriftOverOverlap = null;
        let driftFlagged = false;
        if (hasOverlap && diffs.length >= 4) {
          overlapSpanHours = round4(deltaSec(diffs[0].t, diffs.at(-1).t) / 3600);
          if (overlapSpanHours > 0) {
            const slope = theilSenSlopePerHour(diffs);
            if (slope !== null) {
              driftSlopePerHour = round6(slope);
              totalDriftOverOverlap = round4(slope * overlapSpanHours);
              const driftLimit = driftRateThreshold !== undefined
                ? driftRateThreshold * overlapSpanHours
                : effectiveStepThreshold;
              driftFlagged = Math.abs(totalDriftOverOverlap) >= driftLimit;
            }
          }
        }

        const gapBetweenSec = hasOverlap ? 0 : round4(deltaSec(aEnd, bStart));
        const row = {
          type: a.type,
          component: a.component ?? null,
          uom: convertedUom,
          fromDevice: a.deviceID,
          toDevice: b.deviceID,
          mode: hasOverlap ? 'overlapping-handoff' : 'sequential-switch',
          gapBetweenSeconds: gapBetweenSec,
          stepDelta,
          stepThreshold: round4(effectiveStepThreshold),
          stepDiscontinuity: stepFlagged,
          overlapSamples,
          overlapSpanHours,
          driftSlopePerHour,
          totalDriftOverOverlap,
          driftDivergence: driftFlagged,
        };
        transitions.push(row);

        if (stepFlagged) {
          alerts.push({
            reason: 'DEVICE_SWITCH_STEP_DISCONTINUITY',
            detail: `device switch ${a.deviceID} -> ${b.deviceID} (${a.type}) shows step discontinuity of ${stepDelta} ${convertedUom} (threshold ${round4(effectiveStepThreshold)})`,
          });
        }
        if (driftFlagged) {
          alerts.push({
            reason: 'DEVICE_SWITCH_DRIFT_DIVERGENCE',
            detail: `overlapping devices ${a.deviceID} vs ${b.deviceID} (${a.type}) diverge by ${totalDriftOverOverlap} ${convertedUom} over ${overlapSpanHours}h (slope ${driftSlopePerHour}/h)`,
          });
        }
      }
    }
  }

  return {
    schema: 'epcis/device-switch-audit/1.0',
    transitionsAnalyzed: transitions.length,
    stepDiscontinuities: transitions.filter(t => t.stepDiscontinuity).length,
    driftDivergences: transitions.filter(t => t.driftDivergence).length,
    transitions,
    alerts,
  };
}

/**
 * Gate sensor readings against auxiliary EPCIS data-quality flags
 * (sensorReport.exception, missing deviceID / calibration metadata) per arXiv:2204.03091.
 */
function auditQualityStream(events) {
  let totalReports = 0;
  let cleanReports = 0;
  let exceptionFlagged = 0;
  let missingDeviceMetadata = 0;
  const examples = [];
  const byException = {};

  for (const ev of events) {
    if (!Array.isArray(ev.sensorElementList)) continue;
    ev.sensorElementList.forEach((el, ei) => {
      const meta = el.sensorMetadata || {};
      const reports = Array.isArray(el.sensorReport) ? el.sensorReport : [];
      reports.forEach((r, ri) => {
        totalReports++;
        const flags = [];
        if (r.exception !== undefined && r.booleanValue !== false) {
          exceptionFlagged++;
          const exKey = String(r.exception);
          byException[exKey] = (byException[exKey] || 0) + 1;
          flags.push('exception:' + exKey);
        }
        if (!meta.deviceMetadata && !r.deviceMetadata && !meta.dataProcessingMethod && !r.dataProcessingMethod && !meta.bizRules) {
          missingDeviceMetadata++;
          flags.push('no_calibration_or_method_metadata');
        }
        if (flags.length === 0 || (flags.length === 1 && flags[0] === 'no_calibration_or_method_metadata')) {
          cleanReports++;
        } else if (examples.length < 10) {
          examples.push({
            eventID: ev.eventID ?? null,
            path: `sensorElementList[${ei}].sensorReport[${ri}]`,
            type: r.type ?? null,
            deviceID: r.deviceID ?? meta.deviceID ?? null,
            flags,
          });
        }
      });
    });
  }

  const alerts = [];
  if (exceptionFlagged > 0) {
    alerts.push({
      reason: 'SENSOR_DQ_FLAGGED_EPOCHS',
      detail: `${exceptionFlagged} sensor report(s) carry an exception flag (ALARM_CONDITION/ERROR_CONDITION); inspect clean vs DQ-flagged epochs before trusting statistical scores`,
      count: exceptionFlagged,
    });
  }

  return {
    schema: 'epcis/sensor-dq-gate/1.0',
    totalReports,
    cleanReports,
    exceptionFlagged,
    missingCalibrationMetadata: missingDeviceMetadata,
    byException,
    examples,
    alerts,
  };
}

module.exports = {
  GAS_CONSTANT_J_PER_MOL_K,
  DEFAULT_EA_KJ_PER_MOL,
  TEMP_UOMS,
  THERMAL_LIMITS,
  toKelvin,
  fromKelvin,
  computeMktAndBudget,
  auditDeviceSwitch,
  auditQualityStream,
};
