'use strict';

// Opt-in statistical co-occurrence controls for lotCooccurrence (v0.17.0):
// 1. pairReadiness (BioQ /unexplored_with_known + Engine Guarantee):
//    downgrades single-context or single-source pairs to 'no_claim'.
// 2. Seeded permutation null & matched control (BioQ /cell_neighbour + AstroQ /controls/sample):
//    deterministic Mulberry32 PRNG shuffling contexts per resource while preserving marginals.
// 3. Log-Likelihood Ratio (LLR) disproportionality score (BioQ /drug_profile FAERS LLR):
//    complements raw Jaccard/lift on sparse lots with explicit non-causation caveat.
//
// Zero external npm dependencies; runs offline on local EPCIS documents only.

const { check } = require('./profile.cjs');

const round6 = n => (n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(6)));

const NULL_CONTROL_CAVEAT =
  'Null-control p-values, LLR scores, and pairReadiness labels are offline statistical filters over the supplied local contexts; corroborated co-occurrence is still not proof of causation or contamination.';

// Deterministic 32-bit PRNG (Mulberry32)
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Compute 2x2 excess co-occurrence Log-Likelihood Ratio (FAERS-style LLR)
// over N total contexts where resource A occurs in dA contexts, B in dB contexts,
// and both occur together in obs contexts.
function computeLLR(obs, dA, dB, N) {
  if (!Number.isFinite(N) || N <= 0 || obs <= 0 || dA <= 0 || dB <= 0) return 0;
  const expected = (dA * dB) / N;
  if (!(obs > expected) || expected <= 0) return 0;
  let llr = obs * Math.log(obs / expected);
  const remObs = N - obs;
  const remExp = N - expected;
  if (remObs > 0 && remExp > 0) {
    llr += remObs * Math.log(remObs / remExp);
  }
  return Math.max(0, llr);
}

// Fisher-Yates partial shuffle to sample k distinct indices from [0..N-1]
function sampleIndices(n, k, rng) {
  const arr = Array.from({ length: n }, (_, i) => i);
  const take = Math.min(k, n);
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rng() * (n - i));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr.slice(0, take);
}

/**
 * Evaluate pairReadiness, seeded permutation null baseline, and FAERS-style LLR
 * for observed co-occurrence pairs.
 *
 * @param {object} params
 * @param {Array}  params.pairs - filtered pair objects from lotCooccurrence
 * @param {Map}    params.resourceContexts - Map(resourceKey -> Set(ctxId))
 * @param {Map}    params.contextDocuments - Map(ctxId -> Set(docIndex))
 * @param {number} params.totalContexts
 * @param {number} params.documentCount
 * @param {object} options - { seed, permutations, minIndependentRuns }
 */
function evaluateCooccurrenceNullControl({ pairs, resourceContexts, contextDocuments, totalContexts, documentCount }, options = {}) {
  const seed = options.seed === undefined ? 42 : Number(options.seed);
  const permutations = options.permutations === undefined ? 200 : Number(options.permutations);
  const minIndependentRuns = options.minIndependentRuns === undefined ? 3 : Number(options.minIndependentRuns);
  check(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xFFFFFFFF,
    'seed', 'expected an integer in 0..4294967295', 'InvalidInput');
  check(Number.isSafeInteger(permutations) && permutations >= 20 && permutations <= 2000,
    'permutations', 'expected an integer in 20..2000', 'InvalidInput');
  check(Number.isSafeInteger(minIndependentRuns) && minIndependentRuns >= 2 && minIndependentRuns <= 100,
    'minIndependentRuns', 'expected an integer in 2..100', 'InvalidInput');

  const keyOf = r => r.type + '\u0000' + r.id;
  const rng = mulberry32(seed);

  // Collect all unique resource keys involved in pairs
  const involvedKeys = [...new Set(pairs.flatMap(p => [keyOf(p.a), keyOf(p.b)]))].sort();
  const degreeByKey = new Map(involvedKeys.map(k => [k, resourceContexts.get(k)?.size || 0]));

  // Run P deterministic marginal-preserving permutations over [0..totalContexts-1]
  // For each permutation, each resource independently receives a matched random subset
  // of contexts of its exact observed cardinality deg(r).
  const permCountsByPair = pairs.map(() => new Array(permutations).fill(0));
  const permLlrsByPair = pairs.map(() => new Array(permutations).fill(0));
  const pairKeyIndices = pairs.map(p => [keyOf(p.a), keyOf(p.b)]);

  if (totalContexts > 0 && pairs.length > 0) {
    for (let pIdx = 0; pIdx < permutations; pIdx++) {
      const sampled = new Map();
      for (const rk of involvedKeys) {
        const d = degreeByKey.get(rk);
        sampled.set(rk, new Set(sampleIndices(totalContexts, d, rng)));
      }
      for (let i = 0; i < pairs.length; i++) {
        const [ka, kb] = pairKeyIndices[i];
        const setA = sampled.get(ka);
        const setB = sampled.get(kb);
        let inter = 0;
        if (setA.size <= setB.size) {
          for (const x of setA) if (setB.has(x)) inter++;
        } else {
          for (const x of setB) if (setA.has(x)) inter++;
        }
        permCountsByPair[i][pIdx] = inter;
        permLlrsByPair[i][pIdx] = computeLLR(inter, setA.size, setB.size, totalContexts);
      }
    }
  }

  let noClaimCount = 0;
  let preliminaryCount = 0;
  let corroboratedCount = 0;
  let signalCount = 0;

  const evaluatedPairs = pairs.map((pair, idx) => {
    const ka = keyOf(pair.a);
    const kb = keyOf(pair.b);
    const ctxA = resourceContexts.get(ka) || new Set();
    const ctxB = resourceContexts.get(kb) || new Set();
    const sharedCtxs = [];
    for (const c of ctxA) if (ctxB.has(c)) sharedCtxs.push(c);

    const sharedDocs = new Set();
    for (const c of sharedCtxs) {
      for (const d of (contextDocuments.get(c) || [])) sharedDocs.add(d);
    }

    const independentContexts = sharedCtxs.length;
    const sourceDocuments = sharedDocs.size;
    const singleSourceOnly = documentCount > 1 && sourceDocuments === 1;
    let pairReadiness;
    let readinessReason;
    if (independentContexts < 2) {
      pairReadiness = 'no_claim';
      readinessReason = 'SINGLE_CONTEXT_ONLY';
      noClaimCount++;
    } else if (singleSourceOnly) {
      pairReadiness = 'no_claim';
      readinessReason = 'SINGLE_SOURCE_DOCUMENT_ONLY';
      noClaimCount++;
    } else if (independentContexts < minIndependentRuns) {
      pairReadiness = 'preliminary';
      readinessReason = 'BELOW_MIN_INDEPENDENT_RUNS';
      preliminaryCount++;
    } else {
      pairReadiness = 'corroborated';
      readinessReason = 'MULTI_CONTEXT_CORROBORATED';
      corroboratedCount++;
    }

    const obs = pair.lotCount;
    const expectedNull = totalContexts > 0 ? (ctxA.size * ctxB.size) / totalContexts : 0;
    const llr = computeLLR(obs, ctxA.size, ctxB.size, totalContexts);

    const permCounts = permCountsByPair[idx];
    const permMean = permCounts.reduce((a, b) => a + b, 0) / permutations;
    const permVar = permCounts.reduce((a, b) => a + (b - permMean) * (b - permMean), 0) / permutations;
    const permStd = Math.sqrt(Math.max(0, permVar));
    let geCount = 0;
    for (const c of permCounts) if (c >= obs) geCount++;
    // Exact Monte Carlo smoothed p-value (Phipson & Smyth): never returns 0.
    const empiricalPValue = (1 + geCount) / (1 + permutations);

    const sortedLlrs = [...permLlrsByPair[idx]].sort((a, b) => a - b);
    const llrNull95 = sortedLlrs[Math.min(sortedLlrs.length - 1, Math.floor(0.95 * sortedLlrs.length))] || 0;
    const disproportionalitySignal = pairReadiness === 'corroborated' &&
      llr > 0 && llr > llrNull95 && empiricalPValue <= 0.05;
    if (disproportionalitySignal) signalCount++;

    return {
      a: pair.a,
      b: pair.b,
      observedContexts: obs,
      independentContexts,
      sourceDocuments,
      singleSourceOnly,
      pairReadiness,
      readinessReason,
      expectedHypergeometric: round6(expectedNull),
      permutationNullMean: round6(permMean),
      permutationNullStd: round6(permStd),
      empiricalPValue: round6(empiricalPValue),
      llr: round6(llr),
      llrNull95: round6(llrNull95),
      disproportionalitySignal,
    };
  });

  return {
    schema: 'epcis/cooccurrence-null-control/1.0',
    seed,
    permutations,
    minIndependentRuns,
    totalContexts,
    documentCount,
    summary: {
      evaluatedPairs: evaluatedPairs.length,
      noClaim: noClaimCount,
      preliminary: preliminaryCount,
      corroborated: corroboratedCount,
      disproportionalitySignals: signalCount,
    },
    pairs: evaluatedPairs,
    caveat: NULL_CONTROL_CAVEAT,
  };
}

module.exports = {
  NULL_CONTROL_CAVEAT,
  mulberry32,
  computeLLR,
  evaluateCooccurrenceNullControl,
};
