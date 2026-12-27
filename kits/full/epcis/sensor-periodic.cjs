'use strict';

// Opt-in periodic defrost separation, multi-deviceID cross-sensor coherence/drift,
// PDRS O(N) linear burst segmentation, and clean-room VUS range metrics (v0.17.0).
// Pure JavaScript stdlib, zero npm dependencies.
//
// Research lineage (patterns & math only; zero third-party code copied):
// - Robust 1-norm (L1) periodogram for irregular non-Gaussian time series: arXiv:2405.12324
// - Analytical Baluev FAP upper bound for Lomb-Scargle periodograms: arXiv:0711.0330
// - Multi-instrument GLS offset projection: arXiv:2608.20436
// - Lomb-Scargle window aliasing checks: arXiv:1703.09824
// - PDRS O(N) linear high-activity segmentation: arXiv:2605.02843
// - Cross-sensor missing-data coherence & ensemble drift calibration: arXiv:2505.06368, arXiv:2502.15074
// - Clean-room VUS-ROC / VUS-PR range evaluation math: DOI:10.14778/3551793.3551830 (PVLDB 2022)

const { check } = require('./profile.cjs');

const round6 = n => (n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(6)));
const round4 = n => (n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(4)));

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function toMinutes(t, t0) {
  if (typeof t === 'bigint' && typeof t0 === 'bigint') {
    return Number(t - t0) / 60_000_000;
  }
  return Number(t) - Number(t0);
}

// Solve small dense linear system A x = b (k <= 8) via Gaussian elimination with partial pivoting.
function solveLinear(A, b) {
  const k = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < k; col++) {
    let pivot = col;
    for (let r = col + 1; r < k; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let j = col; j <= k; j++) M[col][j] /= diag;
    for (let r = 0; r < k; r++) {
      if (r === col) continue;
      const f = M[r][col];
      if (f === 0) continue;
      for (let j = col; j <= k; j++) M[r][j] -= f * M[col][j];
    }
  }
  return M.map(row => row[k]);
}

// Weighted least squares fit for design matrix X (n x p) and targets y with weights w.
function fitWeightedLS(X, y, w) {
  const n = y.length;
  const p = X[0].length;
  const A = Array.from({ length: p }, () => new Array(p).fill(0));
  const b = new Array(p).fill(0);
  for (let i = 0; i < n; i++) {
    const wi = w[i];
    const xi = X[i];
    const yi = y[i];
    for (let r = 0; r < p; r++) {
      const wr = wi * xi[r];
      b[r] += wr * yi;
      for (let c = r; c < p; c++) A[r][c] += wr * xi[c];
    }
  }
  for (let r = 0; r < p; r++) {
    A[r][r] += 1e-10; // tiny Tikhonov floor against collinear sampling
    for (let c = 0; c < r; c++) A[r][c] = A[c][r];
  }
  return solveLinear(A, b);
}

// Deterministic IRLS L1 (1-norm) regression: minimizes sum |y_i - X_i beta|.
function fitL1IRLS(X, y, iterations = 14) {
  const n = y.length;
  const eps = 1e-4;
  let w = new Array(n).fill(1);
  let beta = fitWeightedLS(X, y, w);
  if (!beta) return null;
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      let pred = 0;
      const xi = X[i];
      for (let j = 0; j < beta.length; j++) pred += xi[j] * beta[j];
      const r = Math.abs(y[i] - pred);
      w[i] = 1 / Math.max(eps, r);
    }
    const next = fitWeightedLS(X, y, w);
    if (!next) break;
    beta = next;
  }
  return beta;
}

// ---------------------------------------------------------------------------
// 1. Robust 1-Norm Periodogram + Multi-Instrument GLS + Baluev FAP
//    (arXiv:2405.12324, arXiv:2608.20436, arXiv:0711.0330, arXiv:1703.09824)
// ---------------------------------------------------------------------------

// Lanczos approximation for ln(Gamma(x)), x > 0 (accurate to < 1e-13).
function logGamma(x) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  const z = x - 1;
  let sum = p[0];
  for (let i = 1; i < p.length; i++) sum += p[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}

// Analytical Baluev (2008, arXiv:0711.0330 Table 1) FAP upper bound for
// normalized floating-mean GLS power z in [0, 1] with N points and M offsets
// (N_H = N - M, N_K = N - M - 2):
//   P_single(z) = (1 - z)^(N_K / 2)
//   gamma(N_H)  = Gamma(N_H / 2) / Gamma((N_H - 1) / 2)
//   W           = f_max * sqrt(4 * pi * Var(t))  (approx f_max * T * sqrt(pi / 3) if times omitted)
//   tau(z)      = gamma(N_H) * W * sqrt(z) * (1 - z)^((N_K - 1) / 2)
//   FAP(z)     <= 1 - (1 - P_single(z)) * exp(-tau(z))
function baluevFap(z, n, fMax, tSpan, offsetCount = 1, times = null) {
  if (!Number.isFinite(z) || z <= 0) return 1;
  if (z >= 1) return 0;
  const nH = n - offsetCount;
  const nK = n - offsetCount - 2;
  if (nK <= 1 || nH <= 2) return 1;
  let wEff;
  if (Array.isArray(times) && times.length >= 2) {
    const meanT = times.reduce((a, b) => a + b, 0) / times.length;
    const varT = times.reduce((a, b) => a + (b - meanT) * (b - meanT), 0) / times.length;
    wEff = Math.max(0.5, fMax * Math.sqrt(4 * Math.PI * Math.max(1e-12, varT)));
  } else {
    wEff = Math.max(0.5, fMax * tSpan * Math.sqrt(Math.PI / 3));
  }
  const gammaRatio = Math.exp(logGamma(nH / 2) - logGamma((nH - 1) / 2));
  const pSingle = Math.pow(1 - z, nK / 2);
  const tau = gammaRatio * wEff * Math.sqrt(z) * Math.pow(1 - z, (nK - 1) / 2);
  const fap = 1 - (1 - Math.min(1, pSingle)) * Math.exp(-Math.min(700, tau));
  return Math.max(0, Math.min(1, fap));
}

// Closed-form multi-instrument GLS power (arXiv:2608.20436): removes per-group
// baseline offsets via orthogonal projection before evaluating sinusoidal power.
function multiInstrumentGlsPower(times, values, groupIndices, omega) {
  const n = values.length;
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const g = groupIndices ? groupIndices[i] : 0;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(i);
  }
  const centeredY = new Array(n);
  const cosV = new Array(n);
  const sinV = new Array(n);
  for (let i = 0; i < n; i++) {
    cosV[i] = Math.cos(omega * times[i]);
    sinV[i] = Math.sin(omega * times[i]);
  }
  // Project out group means from y, cos, and sin simultaneously (exact Frisch-Waugh-Lovell).
  let yy = 0;
  const cProj = new Array(n);
  const sProj = new Array(n);
  for (const idxs of groups.values()) {
    const m = idxs.length;
    let my = 0, mc = 0, ms = 0;
    for (const i of idxs) { my += values[i]; mc += cosV[i]; ms += sinV[i]; }
    my /= m; mc /= m; ms /= m;
    for (const i of idxs) {
      centeredY[i] = values[i] - my;
      cProj[i] = cosV[i] - mc;
      sProj[i] = sinV[i] - ms;
      yy += centeredY[i] * centeredY[i];
    }
  }
  if (yy <= 1e-12) return { power: 0, a: 0, b: 0 };
  let cc = 0, ss = 0, cs = 0, yc = 0, ys = 0;
  for (let i = 0; i < n; i++) {
    cc += cProj[i] * cProj[i];
    ss += sProj[i] * sProj[i];
    cs += cProj[i] * sProj[i];
    yc += centeredY[i] * cProj[i];
    ys += centeredY[i] * sProj[i];
  }
  const det = cc * ss - cs * cs;
  if (det <= 1e-12) return { power: 0, a: 0, b: 0 };
  const a = (ss * yc - cs * ys) / det;
  const b = (cc * ys - cs * yc) / det;
  const explained = a * yc + b * ys;
  const power = Math.max(0, Math.min(1, explained / yy));
  return { power, a, b };
}

function spectralWindowPower(times, omega) {
  const n = times.length;
  if (!n) return 0;
  let re = 0, im = 0;
  for (let i = 0; i < n; i++) {
    const ph = omega * times[i];
    re += Math.cos(ph);
    im -= Math.sin(ph);
  }
  return (re * re + im * im) / (n * n);
}

/**
 * Detect and optionally subtract a confirmed periodic cycle (such as cold-chain
 * scheduled defrost) from an irregular sensor series using:
 *   1) Multi-instrument / floating-mean GLS periodogram + Baluev FAP upper bound
 *   2) Robust L1 (1-norm) harmonic fit to prevent single spikes/excursions from
 *      mimicking a periodic cycle
 *   3) Spectral window aliasing check
 *
 * Returns { detected, periodMinutes, glsPower, l1Reduction, baluevFap, windowAliasPower,
 *           harmonics, detrendedPoints, reason, caveat }.
 */
function analyzePeriodicDefrost(points, options = {}) {
  const fapThreshold = options.fapThreshold === undefined ? 0.01 : Number(options.fapThreshold);
  const minL1Reduction = options.minL1Reduction === undefined ? 0.15 : Number(options.minL1Reduction);
  const minCycles = options.minCycles === undefined ? 2.2 : Number(options.minCycles);
  const harmonics = options.harmonics === undefined ? 2 : Number(options.harmonics);
  check(Number.isFinite(fapThreshold) && fapThreshold > 0 && fapThreshold < 1,
    'fapThreshold', 'expected a number in (0, 1)', 'InvalidInput');
  check(Number.isSafeInteger(harmonics) && harmonics >= 1 && harmonics <= 3,
    'harmonics', 'expected an integer in 1..3', 'InvalidInput');

  const n = points.length;
  const caveat = 'Periodic defrost estimation fits the full inspected series window (not prefix-monotonic) and separates repeating cycles only; it is not a physical equipment fault diagnosis.';
  if (n < 18) {
    return {
      detected: false,
      reason: 'INSUFFICIENT_POINTS_FOR_PERIODICITY',
      periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
      windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
    };
  }

  const t0 = points[0].t;
  const times = points.map(p => toMinutes(p.t, t0));
  const values = points.map(p => p.value);
  const groupIndices = options.groupIndices || null;
  const offsetCount = groupIndices ? new Set(groupIndices).size : 1;
  const tSpan = times[n - 1] - times[0];
  const dts = [];
  for (let i = 1; i < n; i++) {
    const dt = times[i] - times[i - 1];
    if (dt > 0) dts.push(dt);
  }
  const medDt = median(dts);
  if (!medDt || tSpan <= 0 || tSpan < medDt * 12) {
    return {
      detected: false,
      reason: 'INSUFFICIENT_SPAN',
      periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
      windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
    };
  }

  // Frequency grid: from minCycles / tSpan up to Nyquist proxy 0.45 / medDt (at least 4 points/cycle).
  const fMin = minCycles / tSpan;
  const fMax = Math.min(0.25 / medDt, 1 / Math.max(medDt * 4, 1));
  if (!(fMax > fMin)) {
    return {
      detected: false,
      reason: 'EMPTY_FREQUENCY_BAND',
      periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
      windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
    };
  }

  const oversample = 5;
  const df = 1 / (oversample * tSpan);
  const steps = Math.max(16, Math.min(2000, Math.ceil((fMax - fMin) / df)));

  // Baseline L1 dispersion around median (per group if multi-instrument).
  const medVal = median(values);
  let baseL1 = 0;
  for (let i = 0; i < n; i++) baseL1 += Math.abs(values[i] - medVal);
  if (baseL1 <= 1e-9) {
    return {
      detected: false,
      reason: 'CONSTANT_SERIES',
      periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
      windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
    };
  }

  // Compute rank-transformed values (tie-averaged ranks) so a single extreme
  // non-repeating excursion cannot mask an underlying repeating defrost cycle
  // during Stage 1 frequency discovery (robust L1/rank periodogram discipline).
  const orderIdx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const rankValues = new Array(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && orderIdx[j + 1].v === orderIdx[i].v) j++;
    const avgRank = (i + j) / 2;
    for (let k = i; k <= j; k++) rankValues[orderIdx[k].i] = avgRank;
    i = j + 1;
  }

  // Stage 1: fast GLS scan across full frequency grid (raw + rank-robust) to pick top 8 candidate peaks.
  const candidates = [];
  for (let s = 0; s <= steps; s++) {
    const f = fMin + (fMax - fMin) * (s / steps);
    const omega = 2 * Math.PI * f;
    const glsRaw = multiInstrumentGlsPower(times, values, groupIndices, omega);
    const glsRank = multiInstrumentGlsPower(times, rankValues, groupIndices, omega);
    candidates.push({
      f,
      omega,
      glsPower: Math.max(glsRaw.power, glsRank.power),
      rawGlsPower: glsRaw.power,
    });
  }
  candidates.sort((a, b) => b.glsPower - a.glsPower);
  const shortlist = [];
  for (const cand of candidates) {
    if (shortlist.length >= 8) break;
    if (shortlist.every(prev => Math.abs(prev.f - cand.f) >= 0.5 / tSpan)) {
      shortlist.push(cand);
    }
  }

  // Build a phase-folded robust cycle-median template for a candidate period P:
  // bin observations by phase (t mod P) / P across distinct cycles. A single-cycle
  // excursion affects at most 1 cycle per phase bin so the median across >= 2.2
  // cycles stays at baseline (immune to non-repeating excursions), while a repeating
  // defrost pulse appears across cycles and is captured accurately even for narrow
  // rectangular duty cycles.
  const phaseFoldTemplate = (period, medBaseline) => {
    const bins = Math.max(4, Math.min(24, Math.round(period / medDt)));
    const bucketVals = Array.from({ length: bins }, () => []);
    const bucketCycles = Array.from({ length: bins }, () => new Set());
    const pointBin = new Array(n);
    for (let i = 0; i < n; i++) {
      const cycleIdx = Math.floor(times[i] / period);
      const phase = ((times[i] % period) + period) % period;
      const b = Math.min(bins - 1, Math.floor((phase / period) * bins));
      pointBin[i] = b;
      bucketVals[b].push(values[i]);
      bucketCycles[b].add(cycleIdx);
    }
    const binOffset = new Array(bins).fill(0);
    for (let b = 0; b < bins; b++) {
      // Only trust a phase bin backed by >= 2 distinct cycles (single-cycle spikes stay 0).
      if (bucketCycles[b].size >= 2) {
        binOffset[b] = median(bucketVals[b]) - medBaseline;
      }
    }
    // Re-center so the majority baseline stays at 0.
    const offMed = median(binOffset);
    const wave = new Array(n);
    for (let i = 0; i < n; i++) wave[i] = binOffset[pointBin[i]] - offMed;
    return wave;
  };

  // Stage 2: evaluate shortlisted GLS peaks with BOTH 1-norm (L1) multi-harmonic fit
  // (arXiv:2405.12324) and phase-folded cycle-median template so both smooth periodic
  // cycles and pulsed rectangular defrost cycles are separated cleanly without touching
  // single non-repeating excursions.
  let best = null;
  for (const cand of shortlist) {
    const period = 1 / cand.f;
    const X1 = times.map(t => [1, Math.cos(cand.omega * t), Math.sin(cand.omega * t)]);
    const beta1 = fitL1IRLS(X1, values, 12);
    let l1RedHarm = 0;
    let harmWave = new Array(n).fill(0);
    if (beta1) {
      const Xh = times.map(t => {
        const row = [1];
        for (let h = 1; h <= harmonics; h++) {
          row.push(Math.cos(h * cand.omega * t), Math.sin(h * cand.omega * t));
        }
        return row;
      });
      const betaH = fitL1IRLS(Xh, values, 14) || beta1;
      const rawH = new Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        const limit = betaH === beta1 ? 3 : betaH.length;
        const row = betaH === beta1 ? X1[i] : Xh[i];
        for (let j = 1; j < limit; j++) s += betaH[j] * row[j];
        rawH[i] = s;
      }
      const hm = median(rawH);
      harmWave = rawH.map(v => v - hm);
      let resH = 0;
      for (let i = 0; i < n; i++) resH += Math.abs((values[i] - harmWave[i]) - medVal);
      l1RedHarm = Math.max(0, 1 - resH / baseL1);
    }

    const foldWave = phaseFoldTemplate(period, medVal);
    let resFold = 0;
    for (let i = 0; i < n; i++) resFold += Math.abs((values[i] - foldWave[i]) - medVal);
    const l1RedFold = Math.max(0, 1 - resFold / baseL1);

    const useFold = l1RedFold >= l1RedHarm;
    const templateWave = useFold ? foldWave : harmWave;
    const l1Red = Math.max(l1RedFold, l1RedHarm);
    const winPow = spectralWindowPower(times, cand.omega);
    const fap = baluevFap(cand.glsPower, n, fMax, tSpan, offsetCount, times);

    // Count distinct cycles where subtracting the template reduces L1 dispersion
    // (evaluated against cycle-local median or excluding isolated single-cycle extreme excursions)
    const cycleCount = Math.floor(tSpan / period) + 1;
    let cyclesImproved = 0;
    for (let c = 0; c < cycleCount; c++) {
      let count = 0, before = 0, after = 0;
      for (let i = 0; i < n; i++) {
        const ci = Math.min(cycleCount - 1, Math.floor(times[i] / period));
        if (ci !== c) continue;
        count++;
        before += Math.abs(values[i] - medVal);
        after += Math.abs((values[i] - templateWave[i]) - medVal);
      }
      if (count >= 4 && before > 1e-6 && after < before * 0.92) cyclesImproved++;
    }

    const maxAmp = Math.max(...templateWave.map(v => Math.abs(v)));
    const rankScore = (fap <= fapThreshold ? 1 : 0.1) * l1Red * (1 - Math.min(0.95, winPow)) * (cyclesImproved >= 2 ? 1 : 0.2);
    if (!best || rankScore > best.rankScore) {
      best = {
        ...cand,
        periodMinutes: period,
        l1Reduction: l1Red,
        baluevFap: fap,
        windowAliasPower: winPow,
        cyclesImproved,
        templateWave,
        templateMode: useFold ? 'phase-folded-median' : 'l1-harmonic',
        templateAmplitude: maxAmp,
        rankScore,
      };
    }
  }

  if (!best) {
    return {
      detected: false,
      reason: 'NO_VALID_CANDIDATE',
      periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
      windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
    };
  }

  const madResidual = median(values.map((v, i) => Math.abs((v - best.templateWave[i]) - medVal)));
  // Scale-invariant amplitude gate: template must exceed 3.0 * robust residual sigma
  // (works across arbitrary units without hardcoding a Celsius-only floor).
  const minSignificantAmp = Math.max(1e-6, 3.0 * 1.4826 * (madResidual || 0));
  const detected = best.baluevFap <= fapThreshold &&
    best.l1Reduction >= minL1Reduction &&
    best.windowAliasPower < 0.5 &&
    best.cyclesImproved >= 2 &&
    best.templateAmplitude >= minSignificantAmp;

  const detrendedPoints = detected
    ? points.map((p, i) => ({ ...p, value: round6(p.value - best.templateWave[i]) }))
    : points;

  return {
    detected,
    reason: detected ? 'PERIODIC_CYCLE_DETECTED'
      : best.windowAliasPower >= 0.5 ? 'SAMPLING_WINDOW_ALIAS'
      : best.cyclesImproved < 2 ? 'NON_REPEATING_EXCURSION'
      : best.baluevFap > fapThreshold ? 'BELOW_BALUEV_SIGNIFICANCE'
      : best.templateAmplitude < minSignificantAmp ? 'LOW_AMPLITUDE_RIPPLE'
      : 'BELOW_L1_REDUCTION',
    periodMinutes: round4(best.periodMinutes),
    glsPower: round6(best.glsPower),
    l1Reduction: round6(best.l1Reduction),
    baluevFap: Number(best.baluevFap.toExponential(4)),
    windowAliasPower: round6(best.windowAliasPower),
    cyclesImproved: best.cyclesImproved,
    templateMode: best.templateMode,
    templateAmplitude: round6(best.templateAmplitude),
    harmonics,
    detrendedPoints,
    caveat,
  };
}

// ---------------------------------------------------------------------------
// 2. PDRS O(N) Linear High-Activity Segmentation (arXiv:2605.02843)
// ---------------------------------------------------------------------------

function pdrsLinearDetect(points, options = {}) {
  const threshold = options.threshold === undefined ? 3.5 : Number(options.threshold);
  const scaleFloor = options.scaleFloor === undefined ? 0.25 : Number(options.scaleFloor);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const minPoints = options.minPoints === undefined ? 6 : Number(options.minPoints);
  check(Number.isFinite(threshold) && threshold > 0, 'threshold', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');

  if (points.length < minPoints) {
    return { scored: false, baseline: null, intervals: [], timeGaps: [], complexity: 'O(N)' };
  }

  const values = points.map(p => p.value);
  const mu = median(values);
  const mad = median(values.map(v => Math.abs(v - mu)));
  const sigma = Math.max(scaleFloor, 1.4826 * mad);

  // Detect TIME_GAP boundaries in O(N)
  const rawGaps = [];
  for (let i = 1; i < points.length; i++) {
    const dt = toMinutes(points[i].t, points[i - 1].t);
    if (dt > 0) rawGaps.push(dt);
  }
  const medGap = median(rawGaps);
  const gapIndices = new Set();
  const timeGaps = [];
  if (medGap !== null && medGap > 0) {
    for (let i = 1; i < points.length; i++) {
      const dt = toMinutes(points[i].t, points[i - 1].t);
      if (dt > medGap * timeGapFactor) {
        gapIndices.add(i);
        timeGaps.push({
          startIdx: i - 1,
          endIdx: i,
          startT: points[i - 1].tRaw ?? points[i - 1].t,
          endT: points[i].tRaw ?? points[i].t,
          ratio: round6(dt / medGap),
          evidenceEventIDs: points[i - 1].eventID && points[i].eventID
            ? [...new Set([points[i - 1].eventID, points[i].eventID])].sort() : [],
        });
      }
    }
  }

  // Single-pass O(N) PDRS (Prefix-Difference / linear burst segmentation)
  // Baseline slack offset = 2.0 sigma so normal +/-1.5 sigma noise resets to 0.
  const slack = 2.0;
  const intervals = [];
  const scanDirection = (sign, direction) => {
    let curSum = 0;
    let curStart = -1;
    let bestPeak = 0;
    let bestEnd = -1;
    let bestPeakZ = 0;
    let curMaxZ = 0;
    const flush = () => {
      if (curStart >= 0 && bestEnd >= curStart && bestPeak >= threshold) {
        const ids = [...new Set(points.slice(curStart, bestEnd + 1).map(p => p.eventID).filter(Boolean))].sort();
        intervals.push({
          startIdx: curStart,
          endIdx: bestEnd,
          startT: points[curStart].tRaw ?? points[curStart].t,
          endT: points[bestEnd].tRaw ?? points[bestEnd].t,
          score: round6(bestPeak),
          peakZ: round6(bestPeakZ),
          direction,
          evidenceEventIDs: ids,
        });
      }
      curSum = 0;
      curStart = -1;
      bestPeak = 0;
      bestEnd = -1;
      bestPeakZ = 0;
      curMaxZ = 0;
    };
    for (let i = 0; i < points.length; i++) {
      if (gapIndices.has(i)) flush();
      const z = (sign * (points[i].value - mu)) / sigma;
      const excess = z - slack;
      // If a completed burst (bestPeak >= threshold) has decayed by >= threshold
      // below its peak and a new positive rise begins, flush the first burst so a
      // distinct second burst is neither merged nor dropped.
      if (bestPeak >= threshold && excess > 0 && (bestPeak - curSum) >= threshold) {
        flush();
      }
      if (curSum + excess > 0) {
        if (curStart < 0) curStart = i;
        curSum += excess;
        if (z > curMaxZ) curMaxZ = z;
        if (curSum >= bestPeak) {
          bestPeak = curSum;
          bestEnd = i;
          bestPeakZ = curMaxZ;
        }
      } else {
        flush();
      }
    }
    flush();
  };

  scanDirection(1, 'up');
  scanDirection(-1, 'down');
  intervals.sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);

  return {
    scored: true,
    baseline: { median: round6(mu), scale: round6(sigma), slack },
    intervals,
    timeGaps,
    complexity: 'O(N)',
  };
}

// ---------------------------------------------------------------------------
// 3. Multi-deviceID Cross-Sensor Coherence & Ensemble Drift Separation
//    (arXiv:2505.06368 missing-data coherence, arXiv:2502.15074 ensemble drift)
// ---------------------------------------------------------------------------

function interpolateAt(seriesPoints, targetMin, t0, maxGapMin) {
  // Assumes seriesPoints are sorted by t; returns null if targetMin falls outside
  // [start, end] or across an unobserved gap > maxGapMin (never fabricates across gaps).
  const n = seriesPoints.length;
  if (!n) return null;
  const first = toMinutes(seriesPoints[0].t, t0);
  const last = toMinutes(seriesPoints[n - 1].t, t0);
  if (targetMin < first - 1e-6 || targetMin > last + 1e-6) return null;
  for (let i = 0; i < n; i++) {
    const ti = toMinutes(seriesPoints[i].t, t0);
    if (Math.abs(ti - targetMin) <= 1e-6) return seriesPoints[i].value;
    if (ti > targetMin && i > 0) {
      const tPrev = toMinutes(seriesPoints[i - 1].t, t0);
      const span = ti - tPrev;
      if (span <= 0 || span > maxGapMin) return null;
      const alpha = (targetMin - tPrev) / span;
      return seriesPoints[i - 1].value + alpha * (seriesPoints[i].value - seriesPoints[i - 1].value);
    }
  }
  return null;
}

function pearsonCorr(xs, ys) {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denom = Math.sqrt(dx2 * dy2);
  if (denom <= 1e-12) return null;
  return num / denom;
}

function linearSlope(timesMin, diffs) {
  const n = timesMin.length;
  if (n < 3) return 0;
  const mt = timesMin.reduce((a, b) => a + b, 0) / n;
  const md = diffs.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const dt = timesMin[i] - mt;
    num += dt * (diffs[i] - md);
    den += dt * dt;
  }
  return den > 1e-12 ? (num / den) * 60 : 0; // per hour
}

/**
 * Evaluate multi-deviceID coherence & ensemble drift across series that share
 * (type, component, uom) with >= 2 distinct explicit deviceIDs.
 */
function crossSensorCoherenceAudit(seriesEntries, options = {}) {
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const driftThreshold = options.driftThreshold === undefined ? 1.5 : Number(options.driftThreshold);
  const byPhysical = new Map();
  for (const s of seriesEntries) {
    if (!s.deviceID || !s.points?.length) continue;
    const gk = [s.type, s.component ?? '', s.uom ?? ''].join('\u0000');
    if (!byPhysical.has(gk)) byPhysical.set(gk, []);
    byPhysical.get(gk).push(s);
  }

  const groups = [];
  let singleDeviceDriftCount = 0;
  let corroboratedExcursionCount = 0;

  for (const [, list] of [...byPhysical].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (list.length < 2) continue;
    const sortedList = [...list].sort((a, b) => (a.deviceID < b.deviceID ? -1 : 1));
    const allT = sortedList.flatMap(s => s.points.map(p => p.t));
    const t0 = allT.reduce((min, cur) => (cur < min ? cur : min), allT[0]);

    // Determine conservative interpolation cap per series from its own median gap
    const maxGapByDevice = new Map();
    for (const s of sortedList) {
      const dts = [];
      for (let i = 1; i < s.points.length; i++) {
        const dt = toMinutes(s.points[i].t, s.points[i - 1].t);
        if (dt > 0) dts.push(dt);
      }
      const med = median(dts) ?? 10;
      maxGapByDevice.set(s.deviceID, med * timeGapFactor);
    }

    // Union of exact observed timestamps (deduplicated within 1e-9 min so sub-minute
    // exact observations never drift past interpolateAt tolerance).
    const rawMins = allT.map(t => toMinutes(t, t0)).sort((a, b) => a - b);
    const grid = [];
    for (const tm of rawMins) {
      if (!grid.length || tm - grid[grid.length - 1] > 1e-9) grid.push(tm);
    }

    // Pairwise coherence and offset
    const pairs = [];
    for (let i = 0; i < sortedList.length; i++) {
      for (let j = i + 1; j < sortedList.length; j++) {
        const a = sortedList[i];
        const b = sortedList[j];
        const xs = [], ys = [], ts = [], diffs = [];
        const maxA = maxGapByDevice.get(a.deviceID);
        const maxB = maxGapByDevice.get(b.deviceID);
        for (const tm of grid) {
          const va = interpolateAt(a.points, tm, t0, maxA);
          const vb = interpolateAt(b.points, tm, t0, maxB);
          if (va !== null && vb !== null) {
            xs.push(va); ys.push(vb); ts.push(tm); diffs.push(va - vb);
          }
        }
        if (xs.length < 4) {
          pairs.push({
            deviceA: a.deviceID, deviceB: b.deviceID,
            alignedPoints: xs.length, status: 'insufficient_overlap',
            coherence: null, medianOffset: null, driftSlopePerHour: null,
          });
          continue;
        }
        const corr = pearsonCorr(xs, ys);
        const medOff = median(diffs);
        const slope = linearSlope(ts, diffs);
        const maxAbsResidual = Math.max(...diffs.map(d => Math.abs(d - medOff)));
        const spanA = Math.max(...xs) - Math.min(...xs);
        const spanB = Math.max(...ys) - Math.min(...ys);
        const bothMoved = spanA >= driftThreshold && spanB >= driftThreshold;
        const oneMoved = (spanA >= driftThreshold) !== (spanB >= driftThreshold);

        let classification = 'consistent';
        const hasOffsetBias = Math.abs(medOff) >= driftThreshold * 1.5;
        if (hasOffsetBias || oneMoved || maxAbsResidual >= driftThreshold) {
          classification = 'single_device_drift';
          singleDeviceDriftCount++;
        } else if (bothMoved && (corr === null || corr >= 0.5) && maxAbsResidual < Math.max(spanA, spanB) * 0.6) {
          classification = 'corroborated_excursion';
          corroboratedExcursionCount++;
        }
        pairs.push({
          deviceA: a.deviceID,
          deviceB: b.deviceID,
          alignedPoints: xs.length,
          status: classification,
          coherence: corr === null ? null : round6(corr),
          medianOffset: round6(medOff),
          maxResidualDeviation: round6(maxAbsResidual),
          driftSlopePerHour: round6(slope),
        });
      }
    }

    // Ensemble per-device residual relative to peer median (for >= 2 sensors)
    const deviceDiagnostics = sortedList.map(dev => {
      const residuals = [];
      const ts = [];
      for (const tm of grid) {
        const selfV = interpolateAt(dev.points, tm, t0, maxGapByDevice.get(dev.deviceID));
        if (selfV === null) continue;
        const peerVals = [];
        for (const other of sortedList) {
          if (other.deviceID === dev.deviceID) continue;
          const ov = interpolateAt(other.points, tm, t0, maxGapByDevice.get(other.deviceID));
          if (ov !== null) peerVals.push(ov);
        }
        if (peerVals.length > 0) {
          residuals.push(selfV - median(peerVals));
          ts.push(tm);
        }
      }
      const medRes = residuals.length ? median(residuals) : null;
      const peakRes = residuals.length ? Math.max(...residuals.map(r => Math.abs(r))) : null;
      const slope = residuals.length >= 3 ? linearSlope(ts, residuals) : null;
      const isolatedDrift = peakRes !== null && peakRes >= driftThreshold;
      return {
        deviceID: dev.deviceID,
        alignedWithPeers: residuals.length,
        medianPeerResidual: medRes === null ? null : round6(medRes),
        peakPeerResidual: peakRes === null ? null : round6(peakRes),
        driftSlopePerHour: slope === null ? null : round6(slope),
        isolatedDrift,
      };
    });

    groups.push({
      key: { type: sortedList[0].type, component: sortedList[0].component, uom: sortedList[0].uom },
      devices: sortedList.map(s => s.deviceID),
      pairs,
      deviceDiagnostics,
    });
  }

  return {
    schema: 'epcis/sensor-cross-sensor-audit/1.0',
    multiDeviceGroups: groups.length,
    corroboratedExcursionCount,
    singleDeviceDriftCount,
    reviewRequired: singleDeviceDriftCount > 0,
    groups,
    caveat: 'Cross-sensor coherence compares declared deviceID series on overlapping intervals without interpolating across dropout gaps; it helps separate single-sensor drift from shared excursions but is not a physical calibration certificate.',
  };
}

// ---------------------------------------------------------------------------
// 4. Clean-Room VUS-ROC & VUS-PR Range Metrics (Paparrizos et al. PVLDB 2022)
//    DOI:10.14778/3551793.3551830 — implemented from mathematical definition only.
// ---------------------------------------------------------------------------

function buildBufferedTarget(n, binaryLabels, bufferLen) {
  const target = new Array(n).fill(0);
  // Extract contiguous ground-truth intervals [start, end]
  const intervals = [];
  let inRun = false;
  let start = 0;
  for (let i = 0; i < n; i++) {
    if (binaryLabels[i] && !inRun) { inRun = true; start = i; }
    else if (!binaryLabels[i] && inRun) { intervals.push([start, i - 1]); inRun = false; }
  }
  if (inRun) intervals.push([start, n - 1]);

  for (const [a, b] of intervals) {
    for (let i = a; i <= b; i++) target[i] = 1;
    if (bufferLen > 0) {
      for (let d = 1; d <= bufferLen; d++) {
        const slope = Math.sqrt(Math.max(0, 1 - d / (bufferLen + 1)));
        if (a - d >= 0 && slope > target[a - d]) target[a - d] = slope;
        if (b + d < n && slope > target[b + d]) target[b + d] = slope;
      }
    }
  }
  return { target, intervals };
}

function rangeAucAtBuffer(scores, binaryLabels, bufferLen) {
  const n = scores.length;
  const { target, intervals } = buildBufferedTarget(n, binaryLabels, bufferLen);
  const posMass = target.reduce((a, b) => a + b, 0);
  const negMass = n - posMass;
  if (posMass <= 0 || negMass <= 0 || !intervals.length) {
    return { aucRoc: null, aucPr: null };
  }

  // Evaluate over sorted unique thresholds (+Infinity down to minScore)
  const uniqueThresholds = [...new Set(scores)].sort((a, b) => b - a);
  const rocPts = [[0, 0]];
  const prRealPts = [];

  for (const tau of uniqueThresholds) {
    let tp = 0;
    let fp = 0;
    let predCount = 0;
    for (let i = 0; i < n; i++) {
      if (scores[i] >= tau) {
        predCount++;
        tp += target[i];
        fp += 1 - target[i];
      }
    }
    let hitIntervals = 0;
    for (const [a, b] of intervals) {
      const lo = Math.max(0, a - bufferLen);
      const hi = Math.min(n - 1, b + bufferLen);
      let found = false;
      for (let i = lo; i <= hi; i++) {
        if (scores[i] >= tau) { found = true; break; }
      }
      if (found) hitIntervals++;
    }
    const existFactor = hitIntervals / intervals.length;
    const rawRecall = tp / posMass;
    // Paparrizos et al. (PVLDB 2022) existence-weighted range recall
    const rRecall = rawRecall * existFactor;
    const fpr = fp / negMass;
    const precision = predCount > 0 ? tp / predCount : 0;
    rocPts.push([fpr, rRecall]);
    prRealPts.push([rRecall, precision]);
  }
  rocPts.push([1, 1]);

  // Trapezoidal integration on ROC (sorted by FPR)
  rocPts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let aucRoc = 0;
  for (let i = 1; i < rocPts.length; i++) {
    const dx = rocPts[i][0] - rocPts[i - 1][0];
    aucRoc += dx * 0.5 * (rocPts[i][1] + rocPts[i - 1][1]);
  }
  // Right-step Average-Precision integration on PR (no fake (0, 1) anchor that would
  // inflate constant-score classifiers to >= 0.5): integrate p_k * (r_k - r_{k-1}).
  prRealPts.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let aucPr = 0;
  let prevRecall = 0;
  for (let i = 0; i < prRealPts.length; i++) {
    const [r, p] = prRealPts[i];
    if (r > prevRecall) {
      aucPr += (r - prevRecall) * p;
      prevRecall = r;
    }
  }
  return {
    aucRoc: Math.max(0, Math.min(1, aucRoc)),
    aucPr: Math.max(0, Math.min(1, aucPr)),
  };
}

/**
 * Compute clean-room Volume Under Surface (VUS-ROC & VUS-PR) by integrating
 * range-AUC over buffer half-widths l = 0..maxBuffer.
 */
function computeVus(scores, binaryLabels, maxBuffer = 3) {
  check(Array.isArray(scores) && Array.isArray(binaryLabels) && scores.length === binaryLabels.length,
    'scores', 'scores and binaryLabels must be arrays of equal length', 'InvalidInput');
  check(scores.every(v => typeof v === 'number' && Number.isFinite(v)),
    'scores', 'every score must be a finite number', 'InvalidInput');
  check(binaryLabels.every(v => v === 0 || v === 1 || v === false || v === true),
    'binaryLabels', 'every label must be 0/1 or boolean', 'InvalidInput');
  check(Number.isSafeInteger(maxBuffer) && maxBuffer >= 1 && maxBuffer <= 16,
    'maxBuffer', 'expected an integer in 1..16', 'InvalidInput');

  const perBuffer = [];
  for (let l = 0; l <= maxBuffer; l++) {
    const res = rangeAucAtBuffer(scores, binaryLabels, l);
    if (res.aucRoc === null) return { vusRoc: null, vusPr: null, maxBuffer, perBuffer: [] };
    perBuffer.push({ buffer: l, rangeAucRoc: round6(res.aucRoc), rangeAucPr: round6(res.aucPr) });
  }
  let vusRoc = 0;
  let vusPr = 0;
  for (let i = 1; i < perBuffer.length; i++) {
    vusRoc += 0.5 * (perBuffer[i].rangeAucRoc + perBuffer[i - 1].rangeAucRoc);
    vusPr += 0.5 * (perBuffer[i].rangeAucPr + perBuffer[i - 1].rangeAucPr);
  }
  vusRoc /= maxBuffer;
  vusPr /= maxBuffer;
  return {
    vusRoc: round6(vusRoc),
    vusPr: round6(vusPr),
    maxBuffer,
    perBuffer,
  };
}

module.exports = {
  baluevFap,
  multiInstrumentGlsPower,
  spectralWindowPower,
  analyzePeriodicDefrost,
  pdrsLinearDetect,
  crossSensorCoherenceAudit,
  computeVus,
};
