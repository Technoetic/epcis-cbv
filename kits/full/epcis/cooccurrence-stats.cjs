'use strict';

// Whether two things of lotCooccurrence meet more often than chance explains
// (--null-control). It reads the given documents only.
//
// A run counts once: one process, or all events about the same goods (runsOf).
// Three reports about one lot are one observation.
//
// For the comparison the runs are shuffled. Each thing stays in as many runs as
// before, and only who meets whom is left to chance. Things change places
// between runs of one shape: with the doors of a warehouse among them, every
// material would look tied to the only machine that uses any. Where runs have
// several things of a kind, each one is dealt out by itself, to runs with as
// many lots of its item as before. In one heap, two lots of one ingredient would
// meet in a shuffle. No recipe does that, so resin and pigment would look tied.
//
// The strongest of many pairs looks strong by chance alone. So a pair is a
// signal only if it is stronger than the strongest of all pairs in 95 of 100
// shuffles (Westfall and Young 1993, single step).
const { check, term } = require('./profile.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { things, lotNumbers, orderID } = require('./joins.cjs');

const round6 = n => (n === null || n === undefined || !Number.isFinite(n) ? n : Number(n.toFixed(6)));

const NULL_CONTROL_CAVEAT =
  'Null-control p-values, LLR scores, and pairReadiness labels are offline statistical filters over the supplied local contexts; corroborated co-occurrence is still not proof of causation or contamination. ' +
  'A fixed recipe or routing, or a lot that was open in the same week, makes two things meet more often than a shuffle does.';

const KINDS = ['material', 'equipment', 'supplier'];
const LEVEL = 0.05;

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

// What an event is about: { keys, main }. A process is about what it made, and any
// other event about what it names. main is what tells its run from others: its
// orders, else its lot if it names just one, else its pallet with what is on it.
function goodsOf(ev) {
  const made = ev.type === 'TransformationEvent', isPallet = id => describe(id).scheme === 'sscc', lots = new Set(), units = [], used = [];
  const all = made ? things(ev, 'output') : [...(ev.parentID ? [{ id: ev.parentID }] : []), ...things(ev, 'epc'), ...things(ev, 'child')];
  for (const { id } of all) {
    const { key, level, lot, item, scheme } = describe(id);
    if (lot) lots.add(lot);
    else if (item) for (const number of lotNumbers(ev, item)) lots.add(keyOf(item + '/10/' + encodeURIComponent(number)));
    // A kind of goods without a lot says nothing. A truck or a crate comes back
    // with other goods, so it counts only where nothing else is named.
    if (level !== 'class' && key !== lot) (scheme === 'grai' || scheme === 'giai' ? used : units).push(key);
  }
  const orders = (ev.bizTransactionList || []).filter(x => ONE_ORDER.has(orderType(x.type))).map(x => 'order ' + orderID(x.bizTransaction)), named = [...orders, ...lots, ...units];
  // A sensor that names no goods tells about its place, however often it does.
  const place = made || all.length ? undefined : ev.readPoint?.id ?? ev.bizLocation?.id ?? ev.sensorElementList?.[0]?.sensorMetadata?.deviceID;
  const main = orders.length ? orders : lots.size === 1 ? [...lots] : ev.childEPCs && isPallet(ev.parentID ?? '') && !ev.childEPCs.some(isPallet) ? [keyOf(ev.parentID)] : [];
  const about = list => list.map(x => (made ? 'made ' : 'seen ') + x);
  return { order: orders.length > 0, main: about(main), keys: about(named.length ? named : used.length ? used : place ? ['place ' + keyOf(place)] : []) };
}

/**
 * The contexts, each with its run and with the goods that another one has too.
 * An order, a lot or a pallet is one run with all that is said to belong to it.
 * Any other context goes to the first run that has some of its goods, and joins
 * no two: a truck with ten lots does not turn ten runs into one. A process and a
 * later event about its product are two observations.
 */
function runsOf(contexts) {
  const list = [...contexts].map(([id, { events }]) => {
    const all = events.map(goodsOf), order = all.some(x => x.order), distinct = keys => [...new Set(keys)].sort();
    const names = distinct(all.flatMap(x => x.keys)), main = distinct(all.flatMap(x => (x.order === order ? x.main : [])));
    return { id, names, main, rank: order ? 0 : main.length ? 1 : 2, text: JSON.stringify(names) };
  }).sort((a, b) => a.rank - b.rank || a.names.length - b.names.length || (a.text < b.text ? -1 : Number(a.text > b.text)));
  const first = new Map(), times = new Map();
  for (const { names } of list) for (const x of names) times.set(x, (times.get(x) || 0) + 1);
  return new Map(list.map(({ id, names, main }) => {
    const known = (main.length ? main : names).find(x => first.has(x)), run = known === undefined ? id : first.get(known);
    if (main.length || known === undefined) for (const x of names) if (!first.has(x)) first.set(x, run);
    return [id, { run, goods: names.filter(x => times.get(x) > 1) }];
  }));
}

/** How many of these contexts are of different runs and have no goods in common. */
function apart(ids, runOf) {
  const taken = new Set();
  let n = 0;
  for (const id of ids) {
    const { run, goods } = runOf.get(id), all = ['run ' + run, ...goods];
    if (all.some(x => taken.has(x))) continue;
    for (const x of all) taken.add(x);
    n++;
  }
  return n;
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
    const { run } = runOf.get(id);
    if (!found.has(run)) found.set(run, KINDS.map(() => new Set()));
    for (const r of resources.values()) found.get(run)[kind(r)].add(number.get(keyFor(r)));
  }
  const runs = [...found.values()].map(sets => {
    const members = sets.map(set => Int32Array.from(set).sort());
    return { members, shape: members.map(x => Math.min(2, x.length)).join(''), text: members.join(';') };
  }).sort((a, b) => (a.text < b.text ? -1 : Number(a.text > b.text)));

  const observed = runs.map(x => x.members), total = new Int32Array(size);
  for (const lists of observed) for (const list of lists) for (const x of list) total[x]++;
  const often = Uint8Array.from(total, n => Number(n >= minIndependentRuns));

  // Lots of one item are a sort. Of all other names nobody knows which belong
  // together, so machines are one sort and so are suppliers.
  const kinds = Uint8Array.from(sorted, kind), groups = new Map(KINDS.map((x, i) => [x, i]));
  const sort = Int32Array.from(sorted, r => {
    const name = r.type + ' ' + ((r.type === 'material' && describe(r.id).item) || '');
    if (!groups.has(name)) groups.set(name, groups.size);
    return groups.get(name);
  });

  // Two things are compared over the runs in which both could have been: those
  // with a thing of each kind, and for one kind those with a thing of each sort,
  // or with two of the one sort. beside counts the runs of a thing, or of a
  // group, that have something of another group.
  const beside = new Map(), W = groups.size, count = (x, g) => beside.get(x * W + g) || 0;
  for (const lists of observed) {
    const here = lists.flatMap((list, k) => [...(list.length ? [[k, list]] : []), ...Map.groupBy(list, x => sort[x])]);
    for (const [g, all] of here) for (const [h, others] of here) {
      if (g < KINDS.length ? h >= KINDS.length || g === h : h < KINDS.length || kinds[all[0]] !== kinds[others[0]] || (g === h && all.length < 2)) continue;
      for (const x of [size + g, ...all]) beside.set(x * W + h, count(x, h) + 1);
    }
  }
  const among = (a, b) => {
    const [g, h] = kinds[a] === kinds[b] ? [sort[a], sort[b]] : [kinds[a], kinds[b]];
    return { withA: count(a, h), withB: count(b, g), compared: count(size + g, h) };
  };
  const strength = (a, b, together) => { const { withA, withB, compared } = among(a, b); return computeLLR(together, withA, withB, compared); };
  // What occurs in few runs or in all of them cannot stand out, whatever the shuffle does.
  const enough = (n, compared) => n >= minIndependentRuns && n < compared, ready = new Map();
  for (const [key, n] of beside) {
    const x = Math.floor(key / W), h = key % W;
    if (x >= size) continue;
    const g = h < KINDS.length ? kinds[x] : sort[x];
    if (enough(n, count(size + g, h))) ready.set(g * W + h, (ready.get(g * W + h) || 0) + 1);
  }
  let testedPairs = 0;
  for (const [key, left] of ready) {
    const g = Math.floor(key / W), h = key % W;
    if (g <= h) testedPairs += g === h ? left * (left - 1) / 2 : left * (ready.get(h * W + g) || 0);
  }

  // Where a thing can go in a shuffle: in the place of another one if each run has
  // one of the kind, and else to the runs with as many things of its sort.
  const single = [], heaps = new Map();
  for (const [shape, list] of Map.groupBy(runs.map((x, i) => i), i => runs[i].shape)) for (let k = 0; k < KINDS.length; k++) {
    if (shape[k] === '1') single.push({ k, list });
    else for (const r of list) for (const [s, all] of Map.groupBy(observed[r][k].filter(x => often[x]), x => sort[x])) {
      const key = shape + ' ' + s + ' ' + all.length, heap = heaps.get(key) || { k, list: [], times: new Map() };
      heaps.set(key, heap);
      heap.list.push(r);
      for (const x of all) heap.times.set(x, (heap.times.get(x) || 0) + 1);
    }
  }

  const seen = pairs.map(pair => {
    const [a, b] = [number.get(keyFor(pair.a)), number.get(keyFor(pair.b))].sort((x, y) => x - y), { withA, withB, compared } = among(a, b);
    return { a, b, withA, withB, compared, tested: enough(withA, compared) && enough(withB, compared), together: 0, sum: 0, squares: 0, asMany: 0 };
  });
  const ofThing = Array.from({ length: size }, () => []);
  for (const x of seen) ofThing[x.a].push(x);

  // Counts how often things are together, and calls tell(x, n) for the pairs of
  // the answer and look(a, b, n) for any two that are together often enough.
  const starts = new Int32Array(size + 1), together = new Int32Array(size), touched = new Int32Array(size);
  for (let x = 0; x < size; x++) starts[x + 1] = starts[x] + total[x];
  const where = new Int32Array(starts[size]), every = new Uint8Array(size).fill(1);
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
  meetings(observed, every, (x, n) => { x.together = n; }, () => {});
  const above = permutations - Math.floor((1 - LEVEL) * permutations); // values from the 95th percentile on
  for (const x of seen) {
    x.llr = strength(x.a, x.b, x.together);
    if (x.tested) x.highest = new Uint16Array(above);
  }

  const rng = mulberry32(seed), below = n => Math.floor(rng() * n);
  const state = observed.map(members => members.map(x => [...x]));
  function shuffle() {
    for (const { k, list } of single) for (let i = list.length - 1; i > 0; i--) { const a = state[list[i]][k], b = state[list[below(i + 1)]][k], x = a[0]; a[0] = b[0]; b[0] = x; }
    for (const { k, list } of heaps.values()) for (const r of list) state[r][k].length = 0;
    for (const { k, list, times } of heaps.values()) for (const [x, n] of times) {
      for (let i = 0; i < n; i++) { const j = i + below(list.length - i), r = list[j]; list[j] = list[i]; list[i] = r; state[r][k].push(x); }
    }
  }

  const strongest = [];
  for (let i = 0; testedPairs && i < permutations; i++) {
    let most = 0;
    shuffle();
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

  const holds = (d, ids) => ids.every(id => contexts.get(id).documents.has(d));
  const oneOf = ids => Array.from({ length: documentCount }, (_, d) => d).some(d => holds(d, ids));
  // A file that is given twice, or that another one contains, is no second source.
  const severalSources = documentCount > 1 && !oneOf([...contexts.keys()]);
  const inside = Array.from({ length: documentCount }, () => []);
  for (const [id, { documents }] of contexts) for (const d of documents) inside[d].push(id);
  const sourceOf = inside.map(ids => ids.join('\n')).map((x, _, all) => all.indexOf(x));
  const contextsOf = new Map([...known.keys()].map(key => [key, new Set()]));
  for (const id of runOf.keys()) for (const key of contexts.get(id).resources.keys()) contextsOf.get(key).add(id);

  const counts = { no_claim: 0, preliminary: 0, corroborated: 0 }, inOneDocument = [];
  let signalCount = 0;
  const evaluatedPairs = pairs.map((pair, i) => {
    const x = seen[i], other = contextsOf.get(keyFor(pair.b)), shared = [...contextsOf.get(keyFor(pair.a))].filter(id => other.has(id));
    const independentContexts = apart(shared, runOf);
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
    const beyondChance = adjustedPValue !== null && adjustedPValue <= LEVEL && independentContexts >= minIndependentRuns;
    const disproportionalitySignal = pairReadiness === 'corroborated' && beyondChance;
    if (disproportionalitySignal) signalCount++;
    else if (beyondChance) inOneDocument.push({ a: pair.a.id, b: pair.b.id });
    return {
      a: pair.a,
      b: pair.b,
      observedContexts: pair.lotCount,
      independentContexts,
      sourceDocuments: new Set(shared.flatMap(id => [...contexts.get(id).documents]).map(d => sourceOf[d])).size,
      singleSourceOnly,
      pairReadiness,
      readinessReason,
      runs: { together: x.together, ...(number.get(keyFor(pair.a)) === x.a ? { withA: x.withA, withB: x.withB } : { withA: x.withB, withB: x.withA }), compared: x.compared },
      expectedHypergeometric: round6(x.compared ? (x.withA * x.withB) / x.compared : 0),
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
  // A pair that meets as often in every shuffle was not compared with anything.
  const moved = seen.some(x => x.tested && (x.sum !== x.together * permutations || x.squares !== x.together ** 2 * permutations));
  if (eventCount && (!testedPairs || (seen.length && !moved))) {
    alerts.push({ reason: 'NULL_CONTROL_NOT_POSSIBLE', detail: 'no two things occur in ' + minIndependentRuns + ' or more independent runs each in which a shuffle could change how often they meet, so nothing was compared with chance. ' +
      'No signal here does not mean that there is no connection. Give more records' });
  } else if (chosen && testedPairs) {
    alerts.push({ reason: 'NULL_CONTROL_WITHOUT_OTHER_RUNS', detail: 'with --root only events connected with it are compared. What occurs in all of them cannot stand out, so the root itself never becomes a signal. ' +
      'Leave --root out to compare with the other runs' });
  }
  // A long export has to be cut into files, and a lot is often used up within one of them.
  if (inOneDocument.length) {
    alerts.push({ reason: 'SIGNAL_IN_ONE_DOCUMENT_ONLY', detail: 'things that meet more often than chance explains are no signal here, because all of their runs are in one of the documents. ' +
      'If the documents are parts of one export, look at these pairs too', count: inOneDocument.length, examples: inOneDocument.slice(0, 5) });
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
