'use strict';

// Opt-in prefix-monotonic online changepoint detection (FOCuS / functional
// online CUSUM pattern: Dilillo et al. arXiv:2312.08817 Poisson-FOCuS &
// Romano et al. arXiv:2110.08205 / JMLR 2023 Gaussian-FOCuS) and irregular-
// sampling interval-weighted statistics (arXiv:1304.6616) for EPCIS sensor
// series (v0.14.0).
//
// Nothing here runs unless a caller requests method: 'focus-online' or
// intervalWeighted: true. The k-NN scores and alarms do not depend on it.

const { check } = require('./profile.cjs');

const round6 = n => Number(n.toFixed(6));

// Default alarm threshold. docs/sensor-benchmark.md has the false alarm and
// detection rates it was chosen by.
const FOCUS_THRESHOLD = 10;

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Order statistics of a growing set. Sorting it again for every sample would
// make a long series quadratic with a large constant.
function insert(sorted, value) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, value);
}

function middle(sorted) {
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Median of |x - center| over a sorted array, walking outward from the center.
function deviation(sorted, center) {
  let hi = sorted.findIndex(x => x >= center);
  if (hi < 0) hi = sorted.length;
  let lo = hi - 1, last = 0, before = 0;
  for (let taken = 0; taken <= sorted.length >> 1; taken++) {
    before = last;
    const left = lo >= 0 ? center - sorted[lo] : Infinity;
    const right = hi < sorted.length ? sorted[hi] - center : Infinity;
    if (left <= right) { last = left; lo--; } else { last = right; hi++; }
  }
  return sorted.length % 2 ? last : (before + last) / 2;
}

function deltaTime(a, b) {
  if (typeof a === 'bigint' && typeof b === 'bigint') return Number(b - a) / 1e6;
  return Number(b) - Number(a);
}

// ---------------------------------------------------------------------------
// 1. Exact Gaussian-FOCuS quadratic functional envelope (causal, O(log t))
// ---------------------------------------------------------------------------

// Each candidate represents a changepoint starting at startIdx with
// quadratic log-likelihood q(d) = s * d - 0.5 * n * d^2 for shift d > 0.
// Differences (n_a - n_b) and (s_a - s_b) are invariant as future points
// arrive, so concave upper-envelope pruning is exact and strictly causal.
function updateFocusEnvelope(envelope, signedZ, idx) {
  const next = [];
  for (let i = 0; i < envelope.length; i++) {
    const c = envelope[i];
    const n = c.n + 1;
    const s = c.s + signedZ;
    if (s > 0) next.push({ startIdx: c.startIdx, n, s });
  }
  if (signedZ > 0) {
    next.push({ startIdx: idx, n: 1, s: signedZ });
  }
  // Drop any older candidate strictly dominated everywhere on d > 0 by a newer
  // candidate with smaller n and >= s.
  const pruned = [];
  for (let i = 0; i < next.length; i++) {
    const cur = next[i];
    while (pruned.length > 0 && pruned[pruned.length - 1].s <= cur.s) {
      pruned.pop();
    }
    // Three-point FOCuS dominance: given n_a > n_b > n_c, c_b is dominated
    // on d > 0 whenever intersection(a, b) >= intersection(b, c):
    //   (s_a - s_b) / (n_a - n_b) >= (s_b - s_c) / (n_b - n_c)
    while (pruned.length >= 2) {
      const a = pruned[pruned.length - 2];
      const b = pruned[pruned.length - 1];
      const lhs = (a.s - b.s) * (b.n - cur.n);
      const rhs = (b.s - cur.s) * (a.n - b.n);
      if (lhs >= rhs) pruned.pop();
      else break;
    }
    pruned.push(cur);
  }
  return pruned;
}

// Variance of a sum of n readings with lag-1 correlation r, divided by the
// variance it would have if they were independent: the reciprocal of the share
// of independent readings among them (effective sample size). 1 for n = 1.
function correlationFactor(n, r) {
  if (r <= 0) return 1;
  return (1 + r) / (1 - r) - 2 * r * (1 - r ** n) / (n * (1 - r) ** 2);
}

// The score of a run is its log-likelihood ratio for independent noise around a
// known level. Two things make long runs of ordinary noise look like a change:
// neighbouring readings that resemble each other, and a level that was itself
// estimated from a few readings (a median has pi/2 times the variance of a
// mean). Both widen the noise of the run, so the score is divided by that.
// Candidates that the envelope dropped are not looked at again, therefore the
// result is never above the exact maximum.
function evaluateEnvelope(envelope, minShift, noise) {
  let bestScore = 0;
  let bestStartIdx = null;
  const { scale, correlation, levelFrom } = noise;
  const level = levelFrom === Infinity ? 0
    : Math.PI / 2 * correlationFactor(levelFrom, correlation) / levelFrom;
  for (let i = 0; i < envelope.length; i++) {
    const { n, s, startIdx } = envelope[i];
    if (s <= 0 || n <= 0) continue;
    const dStar = Math.max(minShift * scale, s / n);
    const score = (dStar * s - 0.5 * n * dStar * dStar) / (scale * scale) /
      (correlationFactor(n, correlation) + n * level);
    if (score > bestScore) {
      bestScore = score;
      bestStartIdx = startIdx;
    }
  }
  return { score: bestScore, startIdx: bestStartIdx };
}

// What the readings so far say about their own noise. Only readings that
// arrived before the one being judged go in, and none that raised an alarm.
class Noise {
  constructor(floor) {
    this.floor = floor;
    this.values = [];
    this.steps = [];
    this.previous = null;
  }
  // `joined` is false after a gap or an alarm: the step is then not noise.
  add(value, joined = true) {
    insert(this.values, value);
    if (joined && this.previous !== null) insert(this.steps, Math.abs(value - this.previous));
    this.previous = value;
  }
  skip() { this.previous = null; }
  read() {
    const spread = this.values.length ? 1.4826 * deviation(this.values, middle(this.values)) : 0;
    const scale = Math.max(this.floor, spread);
    // var(x[i] - x[i-1]) = 2 var(x) (1 - r). What the floor adds to the scale
    // is resolution of the sensor and counts as independent.
    const step = 1.4826 * (middle(this.steps) ?? 0);
    const r = spread > 0 && this.steps.length ? 1 - step * step / (2 * spread * spread) : 0;
    return { scale, correlation: Math.min(0.95, Math.max(0, r)) * Math.min(1, (spread / scale) ** 2) };
  }
}

const MIN_REFERENCE = 12;

const gapBefore = (points, i, usual) => ({
  index: i,
  startIdx: i - 1,
  endIdx: i,
  startT: points[i - 1].tRaw ?? points[i - 1].t,
  endT: points[i].tRaw ?? points[i].t,
  ratio: round6(deltaTime(points[i - 1].t, points[i].t) / usual),
  evidenceEventIDs: points[i - 1].eventID && points[i].eventID
    ? [...new Set([points[i - 1].eventID, points[i].eventID])].sort() : [],
});

// Pauses among the first samples. How long a pause usually is shows only when
// this block is complete, so its own pauses are judged then, or at the end of
// a series that is shorter. The block has at least four samples: of two pauses
// nobody can tell which one is unusual.
function earlyGaps(points, warmup, timeGapFactor) {
  const gaps = [];
  for (let i = 1; i < Math.min(points.length, Math.max(warmup, 4)); i++) gaps.push(deltaTime(points[i - 1].t, points[i].t));
  const usual = median(gaps.filter(dt => dt > 0));
  return usual === null ? [] : gaps.slice(0, warmup - 1)
    .flatMap((dt, i) => (dt > usual * timeGapFactor ? [gapBefore(points, i + 1, usual)] : []));
}

/**
 * Where the normal level comes from:
 *   options.reference  readings of a known good run: judged from the first sample
 *   options.target     a stated value: the first `warmup` samples only measure
 *                      the noise and are judged together when the last one is in
 *   neither            the first `warmup` samples ARE the normal level. A
 *                      shipment that was wrong from the start cannot be seen.
 */
function focusOnlineDetect(points, options = {}) {
  const warmup = options.warmup === undefined ? 6 : Number(options.warmup);
  const threshold = options.threshold === undefined ? FOCUS_THRESHOLD : Number(options.threshold);
  const minShift = options.minShift === undefined ? 1.5 : Number(options.minShift);
  const scaleFloor = options.scaleFloor === undefined ? 0.25 : Number(options.scaleFloor);
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  check(Number.isSafeInteger(warmup) && warmup >= 3, 'warmup', 'expected an integer >= 3', 'InvalidInput');
  check(Number.isFinite(threshold) && threshold > 0, 'threshold', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(minShift) && minShift >= 0, 'minShift', 'expected a non-negative number', 'InvalidInput');
  check(Number.isFinite(scaleFloor) && scaleFloor > 0, 'scaleFloor', 'expected a positive number', 'InvalidInput');
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');

  const { target, reference } = options;
  check(target === undefined || Number.isFinite(target), 'target', 'expected a number', 'InvalidInput');
  check(target === undefined || reference === undefined, 'target', 'give a target or a reference, not both', 'InvalidInput');
  check(reference === undefined || (Array.isArray(reference) && reference.length >= MIN_REFERENCE && reference.every(Number.isFinite)),
    'reference', `expected at least ${MIN_REFERENCE} readings`, 'InvalidInput');
  const source = reference ? 'reference' : target !== undefined ? 'target' : 'from-first-samples';
  const needed = reference ? 1 : target !== undefined ? warmup : warmup + 1;

  if (points.length < needed) {
    return {
      scored: false,
      baseline: null,
      flaggedIndices: [],
      flaggedPoints: [],
      intervals: [],
      causalTimeGaps: earlyGaps(points, warmup, timeGapFactor),
    };
  }

  // The level is fixed before the first sample is judged and never revised by
  // later ones; the noise is read again before each sample from what arrived
  // until then. Both keep earlier alarms when more samples follow in time order.
  const noise = new Noise(scaleFloor);
  const learn = reference || points.slice(0, warmup).map(p => p.value);
  for (const value of learn) noise.add(value);
  const mu0 = target !== undefined ? target : median(learn);
  const first = noise.read();
  const sigma0 = first.scale;
  const levelFrom = target !== undefined ? Infinity : learn.length;
  const start = reference ? 0 : warmup;
  if (reference) noise.skip();

  const pastGaps = [];
  for (let i = 1; i < start; i++) {
    const dt = deltaTime(points[i - 1].t, points[i].t);
    if (dt > 0) insert(pastGaps, dt);
  }

  let upper = [];
  let lower = [];
  const flaggedPoints = [];
  // Known too late to restart the scores at such a pause, they stay as they are.
  const causalTimeGaps = earlyGaps(points, warmup, timeGapFactor);

  function judge(i, now) {
    const x = points[i].value - mu0;
    upper = updateFocusEnvelope(upper, x, i);
    lower = updateFocusEnvelope(lower, -x, i);
    const up = evaluateEnvelope(upper, minShift, { ...now, levelFrom });
    const down = evaluateEnvelope(lower, minShift, { ...now, levelFrom });
    const best = up.score >= down.score ? { ...up, direction: 'up' } : { ...down, direction: 'down' };
    if (best.score < threshold) return null;
    // Causal post-alarm reset (Page's CUSUM): isolates spikes without alert
    // bleed while immediately re-arming for sustained excursions.
    upper = [];
    lower = [];
    return { ...best, x };
  }
  function flag(i, hit, now) {
    flaggedPoints.push({
      index: i,
      t: points[i].t,
      tRaw: points[i].tRaw ?? points[i].t,
      score: round6(hit.score),
      zScore: round6(hit.x / now.scale),
      direction: hit.direction,
      changepointStartIdx: hit.startIdx,
      eventID: points[i].eventID ?? null,
    });
  }

  if (target !== undefined) {
    // The noise is known only now. An alarm inside this block is raised at its
    // last sample, when an observer could first know, and names its start.
    const hits = [];
    for (let i = 0; i < warmup; i++) {
      const hit = judge(i, first);
      if (hit) hits.push(hit);
    }
    if (hits.length) {
      const top = hits.reduce((a, b) => b.score > a.score ? b : a);
      flag(warmup - 1, { ...top, startIdx: hits[0].startIdx }, first);
    }
  }

  for (let i = start; i < points.length; i++) {
    const dt = i ? deltaTime(points[i - 1].t, points[i].t) : 0;
    const medGap = i >= warmup ? middle(pastGaps) : null;
    let joined = true;
    if (medGap !== null && medGap > 0 && dt > medGap * timeGapFactor) {
      joined = false;
      causalTimeGaps.push(gapBefore(points, i, medGap));
      // Reset streaming envelopes causally across a dropout gap.
      upper = [];
      lower = [];
    }
    if (dt > 0) insert(pastGaps, dt);

    const read = noise.read();
    const now = { scale: Math.max(sigma0, read.scale), correlation: read.correlation };
    const hit = judge(i, now);
    if (hit) {
      flag(i, hit, now);
      noise.skip();
    } else noise.add(points[i].value, joined);
  }

  // Merge adjacent same-direction flagged indices into contiguous intervals.
  const intervals = [];
  for (const fp of flaggedPoints) {
    const last = intervals[intervals.length - 1];
    if (last && fp.index === last.endIdx + 1 && fp.direction === last.direction) {
      last.endIdx = fp.index;
      last.endT = fp.tRaw;
      last.endValT = fp.t;
      last.score = Math.max(last.score, fp.score);
      last.changeIdx = Math.min(last.changeIdx, fp.changepointStartIdx);
      if (fp.eventID) last.evidenceEventIDs = [...new Set([...last.evidenceEventIDs, fp.eventID])].sort();
    } else {
      intervals.push({
        startIdx: fp.index,
        endIdx: fp.index,
        startT: fp.tRaw,
        endT: fp.tRaw,
        startValT: fp.t,
        endValT: fp.t,
        changeIdx: fp.changepointStartIdx,
        score: fp.score,
        direction: fp.direction,
        evidenceEventIDs: fp.eventID ? [fp.eventID] : [],
      });
    }
  }

  return {
    scored: true,
    baseline: { source, warmup, median: round6(mu0), scale: round6(sigma0),
      ...(reference ? { readings: reference.length } : {}),
      correlation: round6(noise.read().correlation) },
    flaggedIndices: flaggedPoints.map(x => x.index),
    flaggedPoints,
    intervals,
    causalTimeGaps,
  };
}

// Exhaustive mathematical prefix-monotonicity check for a single series:
// verifies that for every prefix length L in [1..N], the set of flagged point
// indices in points[0..L-1] equals fullFlagged.filter(idx < L) with zero
// retroactive additions or revocations.
function checkFocusPrefixMonotonicity(points, options = {}) {
  const full = focusOnlineDetect(points, options);
  const fullSet = new Set(full.flaggedIndices);
  let checks = 0;
  let violations = 0;
  const violationCases = [];
  for (let L = 1; L < points.length; L++) {
    checks++;
    const sub = focusOnlineDetect(points.slice(0, L), options);
    const expected = [...fullSet].filter(idx => idx < L).sort((a, b) => a - b);
    const actual = sub.flaggedIndices;
    if (expected.length !== actual.length || expected.some((v, i) => v !== actual[i])) {
      violations++;
      if (violationCases.length < 20) violationCases.push({ prefixLength: L, expected, actual });
    }
  }
  return { checks, violations, monotonic: violations === 0, violationCases };
}

// ---------------------------------------------------------------------------
// 2. Irregular-sampling interval-weighted statistics (arXiv:1304.6616)
// ---------------------------------------------------------------------------

function intervalWeightedStatistics(points, options = {}) {
  const timeGapFactor = options.timeGapFactor === undefined ? 3 : Number(options.timeGapFactor);
  check(Number.isFinite(timeGapFactor) && timeGapFactor > 0, 'timeGapFactor', 'expected a positive number', 'InvalidInput');
  const n = points.length;
  if (n === 0) return null;

  const vals = points.map(p => p.value);
  const uMean = vals.reduce((a, b) => a + b, 0) / n;
  const uVar = vals.reduce((a, b) => a + (b - uMean) * (b - uMean), 0) / n;
  const uStd = Math.sqrt(uVar);

  if (n === 1) {
    return {
      points: 1,
      unweightedMean: round6(uMean),
      weightedMean: round6(uMean),
      meanShift: 0,
      unweightedStd: 0,
      weightedStd: 0,
      effectiveSampleSize: 1,
      effectiveSampleRatio: 1,
      samplingIrregularity: 0,
      cappedGaps: 0,
      caveat: 'Interval-weighted statistics adjust for uneven timestamp spacing; they summarize sampled readings and do not reconstruct unobserved values during gaps.',
    };
  }

  const rawGaps = [];
  for (let i = 1; i < n; i++) {
    const dt = deltaTime(points[i - 1].t, points[i].t);
    rawGaps.push(dt > 0 ? dt : 0);
  }
  const positiveGaps = rawGaps.filter(g => g > 0);
  const medGap = median(positiveGaps);
  const gapCap = medGap !== null && medGap > 0 ? medGap * timeGapFactor : Infinity;
  let cappedGaps = 0;
  const effGaps = rawGaps.map(g => {
    if (g > gapCap) { cappedGaps++; return gapCap; }
    return g;
  });

  // Trapezoidal / half-adjacent spacing weights:
  //   w_0 = 0.5 * dt_1, w_i = 0.5 * (dt_i + dt_{i+1}), w_{n-1} = 0.5 * dt_{n-1}
  const weights = new Array(n);
  weights[0] = 0.5 * effGaps[0];
  for (let i = 1; i < n - 1; i++) weights[i] = 0.5 * (effGaps[i - 1] + effGaps[i]);
  weights[n - 1] = 0.5 * effGaps[n - 2];

  const sumW = weights.reduce((a, b) => a + b, 0);
  const normW = sumW > 0 ? weights.map(w => w / sumW) : weights.map(() => 1 / n);

  const wMean = vals.reduce((acc, v, i) => acc + normW[i] * v, 0);
  const wVar = vals.reduce((acc, v, i) => acc + normW[i] * (v - wMean) * (v - wMean), 0);
  const wStd = Math.sqrt(Math.max(0, wVar));
  const sumW2 = normW.reduce((acc, w) => acc + w * w, 0);
  const nEff = sumW2 > 0 ? 1 / sumW2 : n;

  // Sampling irregularity = CV of raw positive gaps (0 for perfectly uniform sampling).
  let samplingIrregularity = 0;
  if (positiveGaps.length > 1) {
    const gMean = positiveGaps.reduce((a, b) => a + b, 0) / positiveGaps.length;
    const gVar = positiveGaps.reduce((a, b) => a + (b - gMean) * (b - gMean), 0) / positiveGaps.length;
    samplingIrregularity = gMean > 0 ? Math.sqrt(gVar) / gMean : 0;
  }

  return {
    points: n,
    unweightedMean: round6(uMean),
    weightedMean: round6(wMean),
    meanShift: round6(wMean - uMean),
    unweightedStd: round6(uStd),
    weightedStd: round6(wStd),
    effectiveSampleSize: round6(nEff),
    effectiveSampleRatio: round6(nEff / n),
    samplingIrregularity: round6(samplingIrregularity),
    cappedGaps,
    caveat: 'Interval-weighted statistics adjust for uneven timestamp spacing; they summarize sampled readings and do not reconstruct unobserved values during gaps.',
  };
}

module.exports = {
  FOCUS_THRESHOLD,
  MIN_REFERENCE,
  focusOnlineDetect,
  checkFocusPrefixMonotonicity,
  intervalWeightedStatistics,
};
