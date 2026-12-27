'use strict';

// Whether two things of lotCooccurrence meet more often than chance explains
// (--null-control). It reads the given documents only.
//
// A run counts once: one process, or all events about the same goods (runsOf).
// Three reports about one lot are one observation.
//
// For the comparison the runs are shuffled. Each run keeps its number of
// materials, machines and suppliers, and each of these stays in as many runs as
// before. Only who meets whom is left to chance. Things change places between
// runs of one shape: with the doors of a warehouse among them, every material
// would look tied to the only machine that uses any.
//
// The strongest of many pairs looks strong by chance alone. So a pair is a
// signal only if it is stronger than the strongest of all pairs in 95 of 100
// shuffles (Westfall and Young 1993, single step). The observed data take a
// random place in the chain of shuffles, which keeps the p-values right however
// slowly the chain moves (Besag and Clifford 1989).
const { check, term } = require('./profile.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { things, lotNumbers, orderID } = require('./joins.cjs');

const round6 = n => (n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(6)));

const NULL_CONTROL_CAVEAT =
  'Null-control p-values, LLR scores, and pairReadiness labels are offline statistical filters over the supplied local contexts; corroborated co-occurrence is still not proof of causation or contamination. ' +
  'A fixed routing or a lot that was open in the same week makes two things meet more often than a shuffle does.';

const KINDS = ['material', 'equipment', 'supplier'];
const LEVEL = 0.05;
const ROUNDS = 3; // of trades between two shuffles that are looked at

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
// over N total runs where resource A occurs in dA runs, B in dB runs,
// and both occur together in obs runs. Less often than expected gives 0.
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

// The papers of one production order or one delivery. A purchase order or a
// contract may cover a whole year.
const ONE_ORDER = new Set(['prodorder', 'desadv', 'recadv', 'bol']);
const orderType = type => { try { return term('BTT', type); } catch { return null; } };

// What tells one run from another: what a process made, or what any other event
// was about. A kind of goods without a lot says nothing. A process and a later
// event about its product are two observations: a truck with ten lots does not
// turn ten runs into one.
function goodsOf(ev) {
  const made = ev.type === 'TransformationEvent', keys = [];
  for (const { id, key, serial } of ev.parentID ? [{ id: ev.parentID, key: keyOf(ev.parentID) }] : (made ? ['output'] : ['epc', 'child']).flatMap(role => things(ev, role))) {
    const { level, lot, item } = describe(id);
    if (level !== 'class') keys.push(lot ?? key);
    if (made && serial && item) for (const number of lotNumbers(ev, item)) keys.push(keyOf(item + '/10/' + encodeURIComponent(number)));
  }
  for (const { type, bizTransaction } of ev.bizTransactionList || []) if (ONE_ORDER.has(orderType(type))) keys.push('order ' + orderID(bizTransaction));
  return keys.map(key => (made ? 'made ' : 'seen ') + key);
}

/** Context -> one context that stands for its run. Contexts that share goods or an order are one run, also through a third one. */
function runsOf(contexts) {
  const up = new Map(), top = x => { while (up.get(x) !== x) { up.set(x, up.get(up.get(x))); x = up.get(x); } return x; };
  for (const [id, { events }] of contexts) {
    up.set(id, id);
    for (const key of events.flatMap(goodsOf)) {
      const name = '\u0000' + key;
      if (up.has(name)) up.set(top(name), top(id)); else up.set(name, id);
    }
  }
  return new Map([...contexts.keys()].map(id => [id, top(id)]));
}

const option = (options, name, usual, min, max) => {
  const value = options[name] === undefined ? usual : Number(options[name]);
  check(Number.isSafeInteger(value) && value >= min && value <= max, name, 'expected an integer in ' + min + '..' + max, 'InvalidInput');
  return value;
};

/**
 * Evaluate pairReadiness, a seeded comparison with chance, and FAERS-style LLR
 * for observed co-occurrence pairs.
 *
 * @param {object} params
 * @param {Array}  params.pairs - filtered pair objects from lotCooccurrence
 * @param {Map}    params.contexts - Map(ctxId -> { resources: Map(key -> { type, id }), events: [event], documents: Set(docIndex) })
 * @param {number} params.documentCount
 * @param {number} params.eventCount - in the documents, also those outside of a time window. Without any, NO_EVENTS says so already
 * @param {boolean} params.chosen - only events connected with one thing were read
 * @param {object} options - { seed, permutations, minIndependentRuns }
 */
function evaluateCooccurrenceNullControl({ pairs, contexts, documentCount, eventCount, chosen }, options = {}) {
  const seed = option(options, 'seed', 42, 0, 0xFFFFFFFF);
  const permutations = option(options, 'permutations', 200, 20, 2000);
  const minIndependentRuns = option(options, 'minIndependentRuns', 3, 2, 100);

  // Things and runs get their numbers from what they are, so that neither the
  // order of the files nor the spelling of an ID changes the answer.
  const keyFor = r => r.type + '\u0000' + r.id, kind = r => KINDS.indexOf(r.type);
  const known = new Map([...contexts.values()].flatMap(ctx => [...ctx.resources.values()]).map(r => [keyFor(r), r]));
  const sorted = [...known.values()].map(r => [kind(r) + keyOf(r.id), r]).sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(([, r]) => r);
  const number = new Map(sorted.map((r, i) => [keyFor(r), i])), size = sorted.length;
  const runOf = runsOf(contexts), found = new Map();
  for (const [id, { resources }] of contexts) {
    const run = runOf.get(id);
    if (!found.has(run)) found.set(run, KINDS.map(() => new Set()));
    for (const r of resources.values()) found.get(run)[kind(r)].add(number.get(keyFor(r)));
  }
  const runs = [...found.values()].map(sets => {
    const members = sets.map(set => Int32Array.from(set).sort());
    return { members, shape: members.map(x => Math.min(2, x.length)).join(''), text: members.join(';') };
  }).sort((a, b) => (a.text < b.text ? -1 : Number(a.text > b.text)));

  // Two things are compared over the runs in which both could have been: those
  // with a thing of each kind, or with two of the one kind.
  const kinds = Uint8Array.from(sorted, kind), compared = [];
  let testedPairs = 0;
  for (let i = 0; i < KINDS.length; i++) for (let j = i; j < KINDS.length; j++) {
    const all = runs.filter(({ shape }) => (i === j ? shape[i] === '2' : shape[i] !== '0' && shape[j] !== '0')), times = new Int32Array(size);
    for (const { members } of all) for (const k of new Set([i, j])) for (const x of members[k]) times[x]++;
    // What occurs in few runs or in all of them cannot stand out, whatever the shuffle does.
    const enough = times.map(n => Number(n >= minIndependentRuns && n < all.length)), [left, right] = [i, j].map(k => enough.filter((yes, x) => yes && kinds[x] === k).length);
    compared[i * KINDS.length + j] = { times, enough, count: all.length };
    testedPairs += i === j ? left * (left - 1) / 2 : left * right;
  }
  // a comes before b, so its kind does too.
  const among = (a, b) => compared[kinds[a] * KINDS.length + kinds[b]];
  const strength = (a, b, together) => { const { times, count } = among(a, b); return computeLLR(together, times[a], times[b], count); };

  const seen = pairs.map(pair => {
    const [a, b] = [number.get(keyFor(pair.a)), number.get(keyFor(pair.b))].sort((x, y) => x - y), { times, enough, count } = among(a, b);
    return { a, b, times, count, tested: enough[a] === 1 && enough[b] === 1, together: 0, sum: 0, squares: 0, asMany: 0 };
  });
  const ofThing = Array.from({ length: size }, () => []);
  for (const x of seen) ofThing[x.a].push(x);

  // Counts how often things are together, and calls tell(x, n) for the pairs of
  // the answer and look(a, b, n) for any two that are together often enough.
  const total = new Int32Array(size), starts = new Int32Array(size + 1), together = new Int32Array(size), touched = new Int32Array(size);
  for (const { members } of runs) for (const list of members) for (const x of list) total[x]++;
  for (let x = 0; x < size; x++) starts[x + 1] = starts[x] + total[x];
  const where = new Int32Array(starts[size]), every = new Uint8Array(size).fill(1), often = Uint8Array.from(total, n => Number(n >= minIndependentRuns));
  function meetings(state, use, tell, look) {
    const next = starts.slice();
    for (let r = 0; r < state.length; r++) for (const list of state[r]) for (const x of list) where[next[x]++] = r;
    for (let a = 0; a < size; a++) {
      if (!use[a]) continue;
      let n = 0;
      for (let i = starts[a]; i < starts[a + 1]; i++) for (const list of state[where[i]]) for (const b of list) if (b > a && use[b] && !together[b]++) touched[n++] = b;
      for (const x of ofThing[a]) tell(x, together[x.b]);
      for (let i = 0; i < n; i++) {
        const b = touched[i];
        if (together[b] >= minIndependentRuns) look(a, b, together[b]);
        together[b] = 0;
      }
    }
  }
  const observed = runs.map(x => x.members);
  meetings(observed, every, (x, n) => { x.together = n; }, () => {});
  const above = permutations - Math.floor((1 - LEVEL) * permutations); // values from the 95th percentile on
  for (const x of seen) {
    x.llr = strength(x.a, x.b, x.together);
    if (x.tested) x.highest = new Uint16Array(above);
  }

  const rng = mulberry32(seed), below = n => Math.floor(rng() * n);
  const mark = new Int32Array(size), pool = new Int32Array(2 * Math.max(1, ...runs.map(x => Math.max(...x.members.map(y => y.length)))));
  let stamp = 0;
  // Two runs put what only one of them has into one heap and draw again.
  function trade(a, b) {
    const own = ++stamp, both = ++stamp;
    let n = 0;
    for (const x of a) mark[x] = own;
    for (const x of b) if (mark[x] === own) mark[x] = both; else pool[n++] = x;
    const less = n;
    for (const x of a) if (mark[x] !== both) pool[n++] = x;
    if (!less || less === n) return;
    for (let i = 0; i < less; i++) { const j = i + below(n - i), x = pool[i]; pool[i] = pool[j]; pool[j] = x; }
    let i = 0;
    for (let k = 0; k < b.length; k++) if (mark[b[k]] !== both) b[k] = pool[i++];
    for (let k = 0; k < a.length; k++) if (mark[a[k]] !== both) a[k] = pool[i++];
  }
  const groups = [...Map.groupBy(runs.map((x, i) => i), i => runs[i].shape)].map(([shape, list]) => ({ shape, list: Int32Array.from(list) })).filter(x => x.list.length > 1);
  function shuffle(state) {
    for (const { shape, list } of groups) for (let k = 0; k < KINDS.length; k++) {
      if (shape[k] === '1') { // one thing each: any order is as good as any other
        for (let i = list.length - 1; i > 0; i--) { const a = state[list[i]][k], b = state[list[below(i + 1)]][k], x = a[0]; a[0] = b[0]; b[0] = x; }
      } else if (shape[k] === '2') for (let round = 0; round < ROUNDS; round++) {
        for (let i = list.length - 1; i > 0; i--) { const j = below(i + 1), x = list[i]; list[i] = list[j]; list[j] = x; }
        for (let i = 0; i + 1 < list.length; i += 2) trade(state[list[i]][k], state[list[i + 1]][k]);
      }
    }
  }

  const strongest = [];
  if (testedPairs) {
    const before = below(permutations + 1);
    for (const steps of [before, permutations - before]) {
      const state = observed.map(members => members.map(x => x.slice()));
      for (let i = 0; i < steps; i++) {
        let most = 0;
        shuffle(state);
        meetings(state, often, (x, n) => {
          if (!x.tested || !n) return;
          x.sum += n;
          x.squares += n * n;
          if (n >= x.together) x.asMany++;
          let at = above - 1; // sorted, the smallest one last
          if (n <= x.highest[at]) return;
          for (; at > 0 && x.highest[at - 1] < n; at--) x.highest[at] = x.highest[at - 1];
          x.highest[at] = n;
        }, (a, b, n) => { most = Math.max(most, strength(a, b, n)); });
        strongest.push(most);
      }
    }
  }

  const holds = (d, ids) => ids.every(id => contexts.get(id).documents.has(d));
  const oneOf = ids => Array.from({ length: documentCount }, (_, d) => d).some(d => holds(d, ids));
  // A file that is given twice, or that another one contains, is no second source.
  const severalSources = documentCount > 1 && !oneOf([...contexts.keys()]);
  const inside = Array.from({ length: documentCount }, () => []);
  for (const [id, { documents }] of contexts) for (const d of documents) inside[d].push(id);
  const sourceOf = inside.map(ids => ids.join('\n')).map((x, _, all) => all.indexOf(x));
  const contextsOf = new Map([...known.keys()].map(key => [key, new Set()]));
  for (const [id, { resources }] of contexts) for (const key of resources.keys()) contextsOf.get(key).add(id);

  const counts = { no_claim: 0, preliminary: 0, corroborated: 0 };
  let signalCount = 0;
  const evaluatedPairs = pairs.map((pair, i) => {
    const x = seen[i], other = contextsOf.get(keyFor(pair.b)), shared = [...contextsOf.get(keyFor(pair.a))].filter(id => other.has(id));
    const independentContexts = new Set(shared.map(id => runOf.get(id))).size;
    const singleSourceOnly = severalSources && oneOf(shared);
    const [pairReadiness, readinessReason] = shared.length < 2 ? ['no_claim', 'SINGLE_CONTEXT_ONLY']
      : independentContexts < 2 ? ['no_claim', 'SINGLE_RUN_ONLY']
        : singleSourceOnly ? ['no_claim', 'SINGLE_SOURCE_DOCUMENT_ONLY']
          : independentContexts < minIndependentRuns ? ['preliminary', 'BELOW_MIN_INDEPENDENT_RUNS'] : ['corroborated', 'MULTI_CONTEXT_CORROBORATED'];
    counts[pairReadiness]++;
    // The smoothed p-value of Phipson and Smyth never is 0.
    const share = n => (1 + n) / (1 + permutations), mean = x.sum / permutations;
    const comparable = x.tested && x.llr > 0 && x.together >= minIndependentRuns;
    const adjustedPValue = !x.tested ? null : !comparable ? 1 : share(strongest.filter(y => y >= x.llr - 1e-9).length);
    const disproportionalitySignal = pairReadiness === 'corroborated' && adjustedPValue !== null && adjustedPValue <= LEVEL;
    if (disproportionalitySignal) signalCount++;
    return {
      a: pair.a,
      b: pair.b,
      observedContexts: pair.lotCount,
      independentContexts,
      sourceDocuments: new Set(shared.flatMap(id => [...contexts.get(id).documents]).map(d => sourceOf[d])).size,
      singleSourceOnly,
      pairReadiness,
      readinessReason,
      runs: { together: x.together, withA: x.times[number.get(keyFor(pair.a))], withB: x.times[number.get(keyFor(pair.b))], compared: x.count },
      expectedHypergeometric: round6(x.count ? (x.times[x.a] * x.times[x.b]) / x.count : 0),
      permutationNullMean: x.tested ? round6(mean) : null,
      permutationNullStd: x.tested ? round6(Math.sqrt(Math.max(0, x.squares / permutations - mean * mean))) : null,
      empiricalPValue: x.tested ? round6(share(x.asMany)) : null,
      adjustedPValue: round6(adjustedPValue),
      llr: round6(x.llr),
      llrNull95: x.tested ? round6(strength(x.a, x.b, x.highest[above - 1])) : null,
      disproportionalitySignal,
    };
  });

  const alerts = [];
  if (eventCount && !testedPairs) {
    alerts.push({ reason: 'NULL_CONTROL_NOT_POSSIBLE', detail: 'no two things occur in ' + minIndependentRuns + ' or more independent runs each and are missing in others, so nothing was compared with chance. ' +
      'No signal here does not mean that there is no connection. Give more records' });
  } else if (chosen && testedPairs) {
    alerts.push({ reason: 'NULL_CONTROL_WITHOUT_OTHER_RUNS', detail: 'with --root only events connected with it are compared. What occurs in all of them cannot stand out, so the root itself never becomes a signal. ' +
      'Leave --root out to compare with the other runs' });
  }
  return {
    schema: 'epcis/cooccurrence-null-control/1.0',
    seed,
    permutations,
    minIndependentRuns,
    totalContexts: contexts.size,
    independentRuns: runs.length,
    documentCount,
    summary: {
      evaluatedPairs: evaluatedPairs.length,
      noClaim: counts.no_claim,
      preliminary: counts.preliminary,
      corroborated: counts.corroborated,
      disproportionalitySignals: signalCount,
    },
    multipleTesting: { testedPairs, level: LEVEL,
      detail: 'adjustedPValue is the share of shuffles in which any pair at all was as strong as this one. A signal needs ' + LEVEL + ' or less. ' +
        'Of 100 reports about data without any connection at most 5 show a signal, however many pairs they have. empiricalPValue looks at one pair alone: there chance gives 5 of 100 pairs a value of 0.05 or less' },
    ...(alerts.length ? { alerts } : {}),
    pairs: evaluatedPairs,
    caveat: NULL_CONTROL_CAVEAT,
  };
}

module.exports = {
  NULL_CONTROL_CAVEAT,
  mulberry32,
  computeLLR,
  runsOf,
  evaluateCooccurrenceNullControl,
};
