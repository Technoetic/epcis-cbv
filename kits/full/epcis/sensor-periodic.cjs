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

// Math.max(...list) fails above some 120,000 values.
const largest = list => list.reduce((a, b) => (b > a ? b : a), -Infinity);
const smallest = list => list.reduce((a, b) => (b < a ? b : a), Infinity);

function toMinutes(t, t0) {
  if (typeof t === 'bigint' && typeof t0 === 'bigint') {
    return Number(t - t0) / 60_000_000;
  }
  return Number(t) - Number(t0);
}

const pausesOf = times => times.slice(1).map((t, i) => t - times[i]).filter(dt => dt > 0);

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

const groupsOf = (n, groupIndices) => Object.values(Object.groupBy(Array.from({ length: n }, (_, i) => i), i => groupIndices?.[i] ?? 0));

// Values without the mean of their group, and the sum of their squares.
function centered(values, groups) {
  const y = new Float64Array(values);
  let yy = 0;
  for (const members of groups) {
    let sum = 0;
    for (const i of members) sum += y[i];
    const mean = sum / members.length;
    for (const i of members) { y[i] -= mean; yy += y[i] * y[i]; }
  }
  return { y, yy };
}

// The power of one frequency in several columns of values at the same times.
function powersAt(times, columns, groups, omega) {
  const n = times.length, cos = new Float64Array(n), sin = new Float64Array(n);
  for (let i = 0; i < n; i++) { cos[i] = Math.cos(omega * times[i]); sin[i] = Math.sin(omega * times[i]); }
  const { y: c, yy: cc } = centered(cos, groups), { y: s, yy: ss } = centered(sin, groups);
  let cs = 0;
  for (let i = 0; i < n; i++) cs += c[i] * s[i];
  const det = cc * ss - cs * cs;
  return columns.map(({ y, yy }) => {
    if (yy <= 1e-12 || det <= 1e-12) return { power: 0, a: 0, b: 0 };
    let yc = 0, ys = 0;
    for (let i = 0; i < n; i++) { yc += y[i] * c[i]; ys += y[i] * s[i]; }
    const a = (ss * yc - cs * ys) / det;
    const b = (cc * ys - cs * yc) / det;
    return { power: Math.max(0, Math.min(1, (a * yc + b * ys) / yy)), a, b };
  });
}

// Closed-form multi-instrument GLS power (arXiv:2608.20436): removes per-group
// baseline offsets via orthogonal projection before evaluating sinusoidal power.
function multiInstrumentGlsPower(times, values, groupIndices, omega) {
  const groups = groupsOf(values.length, groupIndices);
  return powersAt(times, [centered(values, groups)], groups, omega)[0];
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

// Two excursions always have some distance, and that is no period. A cycle was
// there at least three times, and in three of four cycles that could show it.
const MIN_REPEATS = 3;
const repeatsEnough = ({ shown, seen }) => shown.size >= MIN_REPEATS && shown.size * 4 >= seen * 3;

// A longer series is searched twice: its middle for a short cycle, and means of
// neighbouring readings for a long one. What is found is then measured on all of it.
const SEARCHED = 2000;
const middleOf = ({ times, values, groupIndices }, size) => {
  const from = (values.length - size) >> 1, cut = list => list?.slice(from, from + size);
  return { times: cut(times), values: cut(values), groupIndices: cut(groupIndices) };
};
function viewsOf(all) {
  const { times, values, groupIndices } = all, size = Math.ceil(values.length / SEARCHED);
  if (size === 1) return [all];
  const blocks = list => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
  const means = list => blocks(list).map(block => block.reduce((a, b) => a + b, 0) / block.length);
  return [middleOf(all, SEARCHED), { times: means(times), values: means(values), groupIndices: groupIndices && blocks(groupIndices).map(block => block[0]) }];
}

// Ranks, equal values share one. A single high excursion cannot cover a cycle there.
function ranksOf(values) {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v), ranks = new Array(values.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].v === order[i].v) j++;
    for (let k = i; k <= j; k++) ranks[order[k].i] = (i + j) / 2;
    i = j + 1;
  }
  return ranks;
}

// All cycles of one period on top of each other, one bin for one sample. A cell
// holds the readings of one bin in one cycle, and wave is what the cycles have in
// common: the median, of two the one that is nearer to the level, of one nothing.
// rest is what stays when each cycle is predicted by the others alone, so that no
// reading explains itself.
function foldAt({ times, values }, period, level) {
  const sampled = period / median(pausesOf(times)), present = values.length * period / (times.at(-1) - times[0]);
  const bins = Math.max(4, Math.round(sampled <= 2 * present ? sampled : present));
  const slots = times.map(t => Math.round(t / period * bins)), cells = [], byBin = Array.from({ length: bins }, () => []);
  for (let i = 0; i < slots.length; i++) {
    if (!i || slots[i] !== slots[i - 1]) {
      cells.push({ slot: slots[i], from: i, to: i });
      byBin[slots[i] % bins].push(cells.at(-1));
    }
    cells.at(-1).to = i;
  }
  for (const cell of cells) cell.off = (cell.from === cell.to ? values[cell.from] : median(values.slice(cell.from, cell.to + 1))) - level;
  let rest = 0;
  const wave = byBin.map(list => {
    list.sort((a, b) => a.off - b.off);
    const n = list.length, others = n - 1;
    list.forEach((cell, rank) => {
      const at = k => list[k < rank ? k : k + 1].off;
      const expected = !others ? 0 : (at((others - 1) >> 1) + at(others >> 1)) / 2;
      for (let i = cell.from; i <= cell.to; i++) rest += Math.abs(values[i] - level - expected);
    });
    if (n > 2) return (list[(n - 1) >> 1].off + list[n >> 1].off) / 2;
    if (n < 2 || list[0].off * list[1].off <= 0) return 0;
    return list[0].off > 0 ? list[0].off : list[1].off;
  });
  return { mode: 'phase-folded-median', period, bins, slots, cells, wave, rest };
}

// The same for a smooth cycle: a sum of harmonics instead of one value for each bin.
function harmonicAt(series, period, level, harmonics) {
  const { times, values } = series, fold = foldAt(series, period, level);
  const terms = phase => [1, ...Array.from({ length: harmonics }, (_, h) => [Math.cos(2 * Math.PI * (h + 1) * phase), Math.sin(2 * Math.PI * (h + 1) * phase)]).flat()];
  const beta = fitL1IRLS(times.map(t => terms(t / period)), values, 14);
  if (!beta) return fold;
  const curve = Array.from({ length: fold.bins }, (_, bin) => terms(bin / fold.bins).reduce((sum, x, j) => (j ? sum + x * beta[j] : 0), 0));
  const middle = median(curve), wave = curve.map(v => v - middle);
  const rest = values.reduce((sum, v, i) => sum + Math.abs(v - level - wave[fold.slots[i] % fold.bins]), 0);
  return { ...fold, mode: 'l1-harmonic', wave, rest };
}

// Whole series long, a period has to hold to a fraction of a sample. Folded with a
// slightly wrong one, a cycle smears.
function foldNear(series, period, level) {
  const step = median(pausesOf(series.times)) * period / (series.times.at(-1) - series.times[0]) / 4;
  let best = null;
  for (const k of [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6, -7, 7, -8, 8]) {
    const fold = foldAt(series, period + k * step, level);
    if (!best || fold.rest < best.rest) best = fold;
  }
  return best;
}

// In which cycles it was there: where the wave is high, their readings are at
// least half as far from the level. A cycle begins in the longest quiet stretch,
// so that one rise is not cut in two and counted twice.
function repeatsOf({ bins, cells, wave }) {
  const amplitude = largest(wave.map(Math.abs)), high = wave.map(w => amplitude > 0 && Math.abs(w) >= amplitude / 2);
  let origin = 0, longest = 0;
  for (let b = 0, quiet = 0; b < 2 * bins; b++) {
    quiet = high[b % bins] ? 0 : quiet + 1;
    if (quiet > longest) { longest = quiet; origin = b - (quiet >> 1); }
  }
  const cycleOf = slot => Math.floor((slot - origin) / bins), sums = new Map();
  for (const { slot, off } of cells.filter(cell => high[cell.slot % bins])) {
    const cycle = cycleOf(slot), sum = sums.get(cycle) || [0, 0], w = wave[slot % bins];
    sums.set(cycle, [sum[0] + off * w, sum[1] + w * w]);
  }
  return { amplitude, high, cycleOf, seen: sums.size, shown: new Set([...sums].filter(([, [off, all]]) => off >= all / 2).map(([cycle]) => cycle)) };
}

const spreadOf = ({ values }, level) => values.reduce((sum, v) => sum + Math.abs(v - level), 0);

// From minCycles in the series to four samples for one cycle. In a series of short
// bursts the shortest periods are left out rather than the rest searched coarsely.
function searchCycle(series, level, { minCycles, harmonics, fapThreshold }) {
  const { times, values, groupIndices } = series, n = values.length, tSpan = times.at(-1) - times[0], pause = median(pausesOf(times));
  const fMin = minCycles / tSpan, df = 1 / (5 * tSpan);
  const fMax = Math.min(0.25 / pause, 1 / Math.max(pause * 4, 1), fMin + 5000 * df);
  if (!(fMax > fMin)) return null;
  const steps = Math.max(16, Math.ceil((fMax - fMin) / df));

  const groups = groupsOf(n, groupIndices), columns = [values, ranksOf(values)].map(column => centered(column, groups));
  const powerAt = f => largest(powersAt(times, columns, groups, 2 * Math.PI * f).map(x => x.power));
  const candidates = Array.from({ length: steps + 1 }, (_, s) => fMin + (fMax - fMin) * (s / steps))
    .map(f => ({ f, power: powerAt(f) })).sort((a, b) => b.power - a.power);
  const shortlist = [];
  for (const { f } of candidates) {
    if (shortlist.length >= 8) break;
    if (shortlist.every(prev => Math.abs(prev - f) >= 0.5 / tSpan)) shortlist.push(f);
  }

  let best = null;
  for (const guess of shortlist) {
    // The top of the peak lies between two frequencies of the search.
    let lo = guess - (fMax - fMin) / steps, hi = guess + (fMax - fMin) / steps;
    for (let i = 0; i < 20; i++) {
      const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3;
      if (powerAt(a) < powerAt(b)) lo = a; else hi = b;
    }
    const f = (lo + hi) / 2, power = powerAt(f);
    const fold = foldNear(series, 1 / f, level), smooth = harmonicAt(series, 1 / f, level, harmonics);
    const found = fold.rest <= smooth.rest ? fold : smooth;
    const l1Reduction = Math.max(0, 1 - found.rest / spreadOf(series, level)), alias = spectralWindowPower(times, 2 * Math.PI * f);
    const fap = baluevFap(power, n, fMax, tSpan, groups.length, times);
    const score = (fap <= fapThreshold ? 1 : 0.1) * l1Reduction * (1 - Math.min(0.95, alias)) * (repeatsEnough(repeatsOf(found)) ? 1 : 0.2);
    if (!best || score > best.score) best = { ...found, power, l1Reduction, alias, fap, score };
  }
  return best;
}

/**
 * Look for a cycle that repeats, such as a defrost, and take it out:
 *   1) floating-mean GLS periodogram of the readings and of their ranks, with the
 *      Baluev bound for the chance that noise does the same
 *   2) the cycles on top of each other, or a harmonic fit with the 1-norm
 *   3) a cycle counts only when it was there again and again (repeatsEnough)
 * It is taken out only in the cycles that show it, and never further than to the
 * usual level and its noise. So whatever stands out afterwards stood out before.
 *
 * Returns { detected, periodMinutes, glsPower, l1Reduction, baluevFap, windowAliasPower,
 *           harmonics, detrendedPoints, reason, caveat }, and for a cycle that was taken
 * out the usual level and the highest and lowest reading inside it, as recorded.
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

  const caveat = 'Periodic defrost estimation fits the full inspected series window (not prefix-monotonic) and separates repeating cycles only; it is not a physical equipment fault diagnosis.';
  const none = reason => ({
    detected: false,
    reason,
    periodMinutes: null, glsPower: 0, l1Reduction: 0, baluevFap: 1,
    windowAliasPower: 0, harmonics, detrendedPoints: points, caveat,
  });
  if (points.length < 18) return none('INSUFFICIENT_POINTS_FOR_PERIODICITY');

  const all = { times: points.map(p => toMinutes(p.t, points[0].t)), values: points.map(p => p.value), groupIndices: options.groupIndices };
  const tSpan = all.times.at(-1), usualPause = median(pausesOf(all.times));
  if (!usualPause || tSpan < usualPause * 12) return none('INSUFFICIENT_SPAN');
  const level = median(all.values);
  if (spreadOf(all, level) <= 1e-9) return none('CONSTANT_SERIES');

  const n = points.length, found = viewsOf(all).map(series => searchCycle(series, level, { minCycles, harmonics, fapThreshold })).filter(Boolean);
  if (!found.length) return none('EMPTY_FREQUENCY_BAND');
  let best = found.reduce((a, b) => (b.score > a.score ? b : a));
  if (n > SEARCHED) {
    // Twice as long, the period has to be twice as exact.
    let { period } = best, fold;
    for (let size = Math.max(SEARCHED, Math.ceil(8 * n * period / tSpan)); fold?.slots.length !== n; size *= 2) {
      fold = foldNear(middleOf(all, Math.min(size, n)), period, level);
      period = fold.period;
    }
    if (best.mode === 'l1-harmonic') fold = harmonicAt(all, period, level, harmonics);
    best = { ...best, ...fold, l1Reduction: Math.max(0, 1 - fold.rest / spreadOf(all, level)) };
  }

  const { bins, slots, wave } = best, repeats = repeatsOf(best), { amplitude, shown } = repeats;
  const inside = i => shown.has(repeats.cycleOf(slots[i]));
  const waveAt = i => (inside(i) ? wave[slots[i] % bins] : 0);
  const noise = 1.4826 * median(all.values.map((v, i) => Math.abs(v - level - waveAt(i))));
  // The wave is taken out of a reading that shows it. Where it came later or was
  // shorter this time, a normal reading stays as it is and one in between counts
  // as normal: taking out more than was there would make a fall out of nothing.
  const left = all.values.map((v, i) => {
    const w = waveAt(i), side = w < 0 ? -1 : 1, off = (v - level) * side, rest = off - w * side;
    return side * (rest >= -2 * noise ? rest : off <= 2 * noise ? off : 0);
  });
  // The wave has to stand out from the noise, in any unit.
  const least = Math.max(1e-6, 3.0 * noise);
  const reason = best.alias >= 0.5 ? 'SAMPLING_WINDOW_ALIAS'
    : !repeatsEnough(repeats) ? 'NON_REPEATING_EXCURSION'
    : best.fap > fapThreshold ? 'BELOW_BALUEV_SIGNIFICANCE'
    : amplitude < least ? 'LOW_AMPLITUDE_RIPPLE'
    : best.l1Reduction < minL1Reduction ? 'BELOW_L1_REDUCTION' : 'PERIODIC_CYCLE_DETECTED';
  const detected = reason === 'PERIODIC_CYCLE_DETECTED';
  const extreme = higher => {
    const top = points.filter((p, i) => inside(i) && repeats.high[slots[i] % bins]).reduce((a, b) => ((higher ? b.value > a.value : b.value < a.value) ? b : a));
    return { value: top.value, time: top.tRaw ?? null, eventID: top.eventID ?? null };
  };

  return {
    detected,
    reason,
    periodMinutes: round4(best.period),
    glsPower: round6(best.power),
    l1Reduction: round6(best.l1Reduction),
    baluevFap: Number(best.fap.toExponential(4)),
    windowAliasPower: round6(best.alias),
    cyclesImproved: shown.size,
    cyclesSeen: repeats.seen,
    templateMode: best.mode,
    templateAmplitude: round6(amplitude),
    harmonics,
    ...(detected ? { level: round6(level), highest: extreme(true), lowest: extreme(false) } : {}),
    detrendedPoints: detected ? points.map((p, i) => ({ ...p, value: round6(level + left[i]) })) : points,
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

  // A pause is told, also where there are too few values to score.
  if (points.length < minPoints) return { scored: false, baseline: null, intervals: [], timeGaps, complexity: 'O(N)' };

  const values = points.map(p => p.value);
  const mu = median(values);
  const mad = median(values.map(v => Math.abs(v - mu)));
  const sigma = Math.max(scaleFloor, 1.4826 * mad);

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

// How far two good sensors may be apart depends on the unit. Without a stated
// threshold only temperatures are judged.
const DRIFT_THRESHOLDS = { CEL: 1.5, KEL: 1.5, FAH: 2.7 };
const driftThresholdFor = ({ type, uom }) => DRIFT_THRESHOLDS[uom] ?? (type === 'Temperature' && !uom ? 1.5 : null);
// 20,000 pairs are 200 devices, each beside every other.
const PAIRS_COMPARED = 20_000, PAIRS_LISTED = 1000;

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

// So many standard deviations are no noise. The deviation itself comes from few readings.
const BEYOND_NOISE = 6;
// From one reading to the next, what changes is mostly noise. A logger that shows
// whole or half degrees hides it: most readings are equal then, and the noise may
// still be half a step.
function noiseOf(values) {
  const steps = values.slice(1).map((v, i) => Math.abs(v - values[i])), usual = median(steps);
  if (usual || !steps.some(Boolean)) return 1.4826 * (usual || 0) / Math.SQRT2;
  const shown = [1, 0.5].find(size => steps.every(d => Math.abs(d / size - Math.round(d / size)) < 1e-6));
  return (shown || 0) / 2;
}

// The mean of neighbouring values that is farthest from zero, among those that
// noise does not explain, or the usual one of all.
function farthest(values, toleranceOf, usual = 0) {
  const sums = [0];
  for (const v of values) sums.push(sums.at(-1) + v);
  let best = { value: usual, from: 0, to: values.length - 1 };
  for (let run = 1; run <= values.length; run *= 2) {
    const tolerance = toleranceOf(run);
    for (let i = 0; i + run <= values.length; i++) {
      const mean = (sums[i + run] - sums[i]) / run;
      if (Math.abs(mean) > Math.max(Math.abs(best.value), tolerance)) best = { value: mean, from: i, to: i + run - 1 };
    }
  }
  return best;
}

// The readings of two devices side by side: at the times of the one that has more,
// and between two readings of the other only where that one made no longer pause
// than usual. meets says whether both were in the same place. When a door opened
// between these two readings, the other device may have shown either of them, so
// only what lies outside of both counts as apart. And it may have been closed again
// before the second one: lasting is what the denser device showed outside of that
// time as well.
function sideBySide(a, b, meets) {
  const [dense, sparse] = a.points.length >= b.points.length ? [a, b] : [b, a], rows = [], used = new Set();
  let j = 0, first = 0, after = 0;
  dense.points.forEach((p, i) => {
    while (j < sparse.points.length && sparse.points[j].t < p.t) { j++; first = i; }
    const next = sparse.points[j], before = sparse.points[j - 1], outside = [];
    let other, low, high;
    if (next?.t === p.t) {
      if (!meets(p, next)) return;
      other = low = high = next.value;
    } else {
      if (!before || !next || toMinutes(next.t, before.t) > sparse.maxPause || !meets(p, before) || !meets(p, next)) return;
      other = before.value + (next.value - before.value) * toMinutes(p.t, before.t) / toMinutes(next.t, before.t);
      const noise = Math.abs(next.value - before.value) <= 4 * sparse.noise;
      [low, high] = noise ? [other, other] : before.value < next.value ? [before.value, next.value] : [next.value, before.value];
      used.add(j - 1);
      while (after < dense.points.length && dense.points[after].t < next.t) after++;
      for (const [q, near] of [[dense.points[first - 1], before], [dense.points[after], next]]) if (q && meets(q, near)) outside.push(q.value);
    }
    used.add(j);
    dense.beside[i] = 1;
    const from = v => (v > high ? v - high : v < low ? v - low : 0), apart = from(p.value), side = Math.sign(apart);
    const lasting = next.t === p.t ? apart : side * Math.max(0, Math.min(apart * side, Math.max(...outside.map(v => from(v) * side))));
    rows.push(dense === a ? { p, a: p.value, b: other, apart, lasting } : { p, a: other, b: p.value, apart: -apart, lasting: -lasting });
  });
  for (const i of used) sparse.beside[i] = 1;
  return { rows, used: used.size, noise: run => BEYOND_NOISE * Math.sqrt(dense.noise ** 2 / run + sparse.noise ** 2 / Math.max(1, run * used.size / rows.length)) };
}

function comparePair(a, b, meets, threshold) {
  const { rows, used, noise } = sideBySide(a, b, meets), devices = { deviceA: a.deviceID, deviceB: b.deviceID, alignedPoints: rows.length };
  if (Math.min(rows.length, used) < 4) {
    return { ...devices, status: 'insufficient_overlap', coherence: null, medianOffset: null, driftSlopePerHour: null };
  }
  const xs = rows.map(r => r.a), ys = rows.map(r => r.b), diffs = rows.map(r => r.apart), offset = median(diffs);
  const corr = pearsonCorr(xs, ys), difference = farthest(rows.map(r => r.lasting), noise, offset);
  const [ownA, ownB] = [[xs, a], [ys, b]].map(([values, { noise: sd }]) => {
    const usual = median(values);
    return farthest(values.map(v => v - usual), run => BEYOND_NOISE * sd / Math.sqrt(run)).value;
  });
  const brief = threshold === null ? 0 : rows.filter(r => Math.abs(r.apart) >= threshold && Math.abs(r.lasting) < threshold).length;
  const status = threshold === null ? 'not_judged'
    : Math.abs(difference.value) >= threshold ? 'single_device_drift'
      : corr >= 0.5 && ownA * ownB > 0 && Math.min(Math.abs(ownA), Math.abs(ownB)) >= threshold ? 'corroborated_excursion' : 'consistent';
  return {
    ...devices,
    status,
    coherence: corr === null ? null : round6(corr),
    medianOffset: round6(offset),
    maxResidualDeviation: round6(largest(diffs.map(d => Math.abs(d - offset)))),
    driftSlopePerHour: round6(linearSlope(rows.map(r => toMinutes(r.p.t, rows[0].p.t)), diffs)),
    lastingDifference: round6(difference.value),
    ...(brief ? { apartBetweenReadings: brief } : {}),
    ...(rows[0].p.tRaw ? { interval: { start: rows[difference.from].p.tRaw, end: rows[difference.to].p.tRaw } } : {}),
    peak: largest(diffs.map(Math.abs)),
  };
}

/**
 * Compare devices that measured the same in the same unit, two at a time, while
 * they were in the same place. companyOf(point) names what a reading was taken with,
 * as a Set: two readings belong together when they share one of these names.
 *
 * A pair is judged by its lasting difference, so that the noise of two good sensors
 * is no drift, and a constant offset is one. Which of two is right nobody can tell;
 * isolatedDrift is true for a device that differs from most of the others, while
 * these agree, and null when that is open.
 */
function crossSensorCoherenceAudit(seriesEntries, options = {}) {
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  const everywhere = new Set(['']), companyOf = options.companyOf || (() => everywhere);
  const meets = (p, q) => {
    const a = companyOf(p), b = companyOf(q);
    if (a === b) return true;
    for (const name of a) if (b.has(name)) return true;
    return false;
  };
  const byPhysical = new Map();
  for (const s of seriesEntries) {
    if (!s.deviceID || !s.points?.length) continue;
    const gk = [s.type, s.component ?? '', s.uom ?? ''].join('\u0000');
    if (!byPhysical.has(gk)) byPhysical.set(gk, []);
    byPhysical.get(gk).push({ ...s, beside: new Uint8Array(s.points.length), noise: noiseOf(s.points.map(p => p.value)),
      maxPause: (median(s.points.slice(1).map((p, i) => toMinutes(p.t, s.points[i].t)).filter(dt => dt > 0)) ?? 0) * timeGapFactor });
  }

  const groups = [];
  let pairsNotCompared = false;
  for (const [, list] of [...byPhysical].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (list.length < 2) continue;
    const { type, component, uom } = list[0], threshold = options.driftThreshold === undefined ? driftThresholdFor(list[0]) : Number(options.driftThreshold);
    list.sort((a, b) => (a.deviceID < b.deviceID ? -1 : 1));

    // Only devices that were in the same place at some time make a pair.
    const met = new Map(), found = new Set();
    list.forEach((s, i) => {
      if (s.points.length < 4) return;
      for (const company of new Set(s.points.map(companyOf))) for (const name of company) {
        if (!met.has(name)) met.set(name, new Set());
        met.get(name).add(i);
      }
    });
    search: for (const members of [...met.values()].map(set => [...set])) {
      for (const [x, i] of members.entries()) for (const j of members.slice(x + 1)) {
        if (found.size === PAIRS_COMPARED && !found.has(i * list.length + j)) { pairsNotCompared = true; break search; }
        found.add(i * list.length + j);
      }
    }
    const pairs = [...found].sort((a, b) => a - b).map(at => {
      const i = Math.floor(at / list.length), j = at % list.length;
      return { i, j, ...comparePair(list[i], list[j], meets, threshold) };
    });

    const compared = list.map(() => []);
    for (const pair of pairs.filter(x => x.status !== 'insufficient_overlap')) { compared[pair.i].push(pair); compared[pair.j].push(pair); }
    const odd = compared.map(mine => mine.filter(x => x.status === 'single_device_drift').length * 2 > mine.length);
    const deviceDiagnostics = list.map((s, i) => {
      const mine = compared[i], signed = (pair, value) => (pair.i === i ? value : -value), middle = f => (mine.length ? round6(median(mine.map(f))) : null);
      const others = mine.map(x => (x.i === i ? x.j : x.i));
      return {
        deviceID: s.deviceID,
        readings: s.points.length,
        alignedWithPeers: mine.length ? s.beside.reduce((a, b) => a + b, 0) : 0,
        medianPeerResidual: middle(x => signed(x, x.medianOffset)),
        peakPeerResidual: middle(x => x.peak),
        driftSlopePerHour: middle(x => signed(x, x.driftSlopePerHour)),
        isolatedDrift: !mine.length || threshold === null ? null : !odd[i] ? false : others.filter(j => odd[j]).length * 2 < others.length ? true : null,
      };
    });

    const listed = pairs.length <= PAIRS_LISTED ? pairs
      : [...pairs.filter(x => x.status === 'single_device_drift'), ...pairs.filter(x => x.status !== 'single_device_drift')].slice(0, PAIRS_LISTED);
    groups.push({
      key: { type, component, uom },
      driftThreshold: threshold,
      devices: list.map(s => s.deviceID),
      pairs: listed.map(({ i, j, peak, ...pair }) => pair),
      ...(pairs.length > listed.length ? { omittedPairs: pairs.length - listed.length } : {}),
      deviceDiagnostics,
      counts: Object.fromEntries(['single_device_drift', 'corroborated_excursion', 'consistent', 'not_judged', 'insufficient_overlap'].map(status => [status, pairs.filter(x => x.status === status).length])),
    });
  }

  const total = status => groups.reduce((sum, group) => sum + group.counts[status], 0);
  return {
    schema: 'epcis/sensor-cross-sensor-audit/1.0',
    multiDeviceGroups: groups.length,
    corroboratedExcursionCount: total('corroborated_excursion'),
    singleDeviceDriftCount: total('single_device_drift'),
    ...(pairsNotCompared ? { pairsNotCompared } : {}),
    reviewRequired: total('single_device_drift') > 0,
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
