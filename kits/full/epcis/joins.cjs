'use strict';

// The reading that the reports share before they answer different questions.
//
// trace, blastRadius, weightedBlastRadius, lineageLeadTime and statusBasis all
// need to know which identifiers name one thing, which transformation events
// are parts of one process, what was inside a container at a given moment, and
// which serials belong to a lot. Each used to decide this alone, and they
// disagreed. They read it here instead.
const { instant, term } = require('./profile.cjs');
const { describe, flaw, keyOf, namesMany, namesOne, plain } = require('./identity.cjs');

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const push = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

// CBV 2.0 section 7.1. "shipping" is the overall process; departing and
// consigning are the points inside it at which goods leave. "receiving" is the
// overall process; arriving and accepting are points inside it. loading and
// staging_outbound come before the goods leave, so on their own they do not
// show that anything was shipped.
const LEAVES = new Set(['shipping', 'departing', 'consigning']);
const ARRIVES = new Set(['receiving', 'arriving', 'accepting']);
const BEFORE_LEAVING = new Set(['loading', 'staging_outbound']);
// Goods also get away without a shipment: over the counter, or past a gate that
// may be scanned on the way in as well.
const SOLD = new Set(['retail_selling', 'dispensing']);
const GATES = new Set(['entering_exiting', 'collecting']);
// Somebody has the goods at hand. What is reworked had been finished before.
const REWORK = new Set(['repairing', 'replacing', 'removing', 'disassembling', 'repackaging']);
const AT_HAND = new Set([...REWORK, 'assembling', 'commissioning', 'creating_class_instance', 'cycle_counting', 'encoding', 'holding', 'inspecting',
  'installing', 'packing', 'picking', 'sampling', 'stock_taking', 'stocking', 'storing', 'unloading', 'unpacking']);

// The GS1 context maps "cbv:" to the CBV web vocabulary, so the prefixed form
// of a standard term means the same as its short form.
const name = (kind, value) => term(kind, value.startsWith('cbv:' + kind + '-') ? value.slice(kind.length + 5) : value);
const step = ev => (ev.bizStep ? name('BizStep', ev.bizStep) : null);

// One entry per thing. A serial is one unit; a quantity entry keeps the amount
// and unit that the document states, or null when it states none. Two lines of
// one lot in one unit, for example from two pallets, are one amount. single
// marks a lot or a kind that stands in a list of units.
const FIELDS = { epc: ['epcList', 'quantityList'], child: ['childEPCs', 'childQuantityList'],
  input: ['inputEPCList', 'inputQuantityList'], output: ['outputEPCList', 'outputQuantityList'] };

function things(ev, role) {
  const [serials, quantities] = FIELDS[role];
  const seen = new Set(), out = [], many = [], amounts = ev[quantities] || [];
  const units = [...ev[serials] || [], ...amounts.map(q => q.epcClass).filter(namesOne)];
  for (const id of units) {
    const key = keyOf(id);
    if (seen.has(key)) continue;
    seen.add(key);
    // A pallet number or a serial is one thing, also where a system writes every
    // line as an amount. A lot among single units is a slip of the writer: how
    // much was meant is not known.
    if (!namesMany(id)) out.push({ key, id, serial: true, quantity: 1, uom: null });
    else if (!amounts.some(q => keyOf(q.epcClass) === key)) many.push({ epcClass: id, single: true });
  }
  const lines = new Map();
  for (const q of [...many, ...amounts]) {
    if (namesOne(q.epcClass)) continue;
    const x = { key: keyOf(q.epcClass), id: q.epcClass, serial: false,
      quantity: typeof q.quantity === 'number' ? q.quantity : null, uom: q.uom ?? null, ...(q.single && { single: true }) };
    const line = x.key + ' ' + x.uom + (x.quantity === null ? ' unknown' : ''), same = lines.get(line);
    if (same) {
      if (x.quantity !== null) same.quantity = Number(addUp([same.quantity, x.quantity]));
      continue;
    }
    lines.set(line, x);
    out.push(x);
  }
  return out;
}

// Transformation events that carry one transformationID are parts of one
// process: an input recorded in the first event contributes to an output
// recorded in the last. Without an ID each event is its own process.
const processID = ev => (ev.transformationID ? 'process:' + keyOf(ev.transformationID) : 'event:' + ev.eventID);

// An order in all its spellings. Only a document number (GDTI) is a URN and a
// Digital Link. In another address the query string may be the number.
const orderID = id => (describe(id).scheme === 'gdti' ? keyOf(id) : plain(id));

// Whether a report adds up the amount that an event states. Somebody who only
// sees the goods, such as a sensor or an inspector, adds nothing.
const ADDED_UP = new Set([...LEAVES, ...ARRIVES, ...BEFORE_LEAVING, ...SOLD, ...GATES, 'void_shipping']);
const addsUp = ev => ev.action !== 'OBSERVE' || ADDED_UP.has(step(ev)) || (!ev.bizStep && !!(ev.sourceList || ev.destinationList || ev.bizTransactionList));

// Lot numbers written as master data on the event that created the serials:
// with a prefix of GS1 or of one's own, or under the full address. JSON-LD
// also writes a value as { "@value": ... } or as a list.
const LOT_FIELD = /(?:[:/#]|^urn:epcglobal:cbv:mda)(?:lotNumber|hasBatchLotNumber)$/;
// Words that a system writes when it does not know the lot, and texts that are
// an address or an element string: no number of a lot.
const NO_LOT = /^(?:n\/a|none|null|undefined|unknown|tbd|[-?.]+|\uC5C6\uC74C|\uBBF8\uC0C1|\uBBF8\uC815)$|^(?:urn:|https?:\/\/|\(\d{2,4}\))/i;
function lotTexts(value, item) {
  if (Array.isArray(value)) return value.flatMap(x => lotTexts(x, item));
  if (value !== null && typeof value === 'object') return lotTexts(value['@value'] ?? value['@id'], item);
  const text = typeof value === 'string' ? value.trim() : Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
  // The identifier of a lot has its number. For goods of another item it says nothing.
  const { lot } = describe(text);
  if (lot) return !item || describe(lot).item === item ? [describe(lot).parts[1][1]] : [];
  return !text || NO_LOT.test(text) ? [] : [text];
}
// The numbers that an event gives to serials of this item, or of any one.
const lotNumbers = (ev, item) => Object.entries(ev.ilmd || {}).filter(([k]) => LOT_FIELD.test(k)).flatMap(([, v]) => lotTexts(v, item));

// The first field of an event that may hold a lot number and was not read: one
// without a readable value, one in another place, or one whose name is close.
const NOT_A_NUMBER = /^(?:size|qty|quantity|amount|count|date|time|start|end|status|type|weight|unit|uom)$/;
function lotLike(key) {
  const words = key.replace(/^.*[:/#]/s, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return words.some(x => /^(?:lot|batch)(?:lot)?(?:s|es|no|nr|num|number|id|code)?$|로트|배치/.test(x)) && !words.some(x => NOT_A_NUMBER.test(x));
}
function unreadLot(ev, item) {
  const find = (value, path) => {
    for (const [k, v] of Object.entries(value !== null && typeof value === 'object' ? value : {})) {
      const at = Array.isArray(value) ? path : path + (/^[\p{L}\p{N}_.:/#@-]{1,120}$/u.test(k) ? k : '?');
      if (/[:/#]/.test(k) && lotLike(k) && !(path === 'ilmd.' && LOT_FIELD.test(k) && lotTexts(v, item).length)) return at;
      const deeper = find(v, Array.isArray(value) ? path : at + '.');
      if (deeper) return deeper;
    }
    return null;
  };
  return find(ev.ilmd, 'ilmd.') || find(Object.fromEntries(Object.entries(ev).filter(([k]) => k.includes(':'))), '');
}

// Work in equal decimal units without binary rounding: 0.1 and 0.2 make 0.3.
function decimal(value) {
  const [mantissa, exponent = 0] = String(value).split('e');
  const [digits, frac = ''] = mantissa.split('.');
  return [BigInt(digits + frac), Number(exponent) - frac.length];
}

// The exact sum as text. A caller that takes an amount away passes it negative.
// Whole numbers, which most amounts are, need no such care.
function addUp(values) {
  let whole = 0;
  for (const x of values) if (!Number.isSafeInteger(x) || !Number.isSafeInteger(whole += x)) { whole = null; break; }
  if (whole !== null) return String(whole);
  const parts = values.map(decimal);
  const scale = parts.reduce((n, [, power]) => Math.min(n, power), 0);
  const total = parts.reduce((n, [v, power]) => n + v * 10n ** BigInt(power - scale), 0n);
  if (!scale) return String(total);
  const s = String(total < 0n ? -total : total).padStart(1 - scale, '0');
  return (total < 0n ? '-' : '') + (s.slice(0, scale) + '.' + s.slice(scale)).replace(/0+$/, '').replace(/\.$/, '');
}

// The same for two amounts as a number, of which one can be infinite.
const plus = (a, b) => (a === 0 ? b : b === 0 ? a : (Number.isInteger(a) && Number.isInteger(b)) || !Number.isFinite(a + b) ? a + b : Number(addUp([a, b])));

// One key for the parts of a site: everything below one location number, and
// the door and the hall that an event names together. A place that cannot be
// read keeps its text, and is listed in lost: it may be any other one. With
// `apart`, places that surely belong to two companies stay two sites, and two
// has the bizLocation of an event that names both.
function sitesOf(events, apart = false) {
  const up = new Map(), one = new Map(), two = new Map(), lost = new Set(), known = new Map();
  const top = x => { const path = []; while (up.has(x)) { path.push(x); x = up.get(x); } for (const y of path) up.set(y, x); return x; };
  const read = id => {
    const d = describe(id), near = d.problem || d.gs1 ? null : flaw(id);
    if (d.problem || (near && !near.own)) return null;
    // Halls and doors with names of the company, below the number of the site.
    const gln = near && /\/(?:414|gln)\/(\d{13})\//.exec(id);
    return gln ? 'https://id.gs1.org/414/' + gln[1] : d.gs1 ? d.key.replace(/\/254\/.*$/, '') : d.key;
  };
  const site = id => { if (!known.has(id)) known.set(id, read(id)); return known.get(id); };
  for (const ev of events) {
    const written = [ev.readPoint?.id, ev.bizLocation?.id].filter(Boolean), [a, b] = written.map(site).filter(x => x !== null);
    if (!written.length) continue;
    if (a === undefined) lost.add(written[0]);
    one.set(ev.eventID, a ?? written[0]);
    if (b === undefined || top(a) === top(b)) continue;
    if (apart && otherCompany(top(a), top(b))) { two.set(ev.eventID, b); continue; }
    // The location number stands for the site: it also says whose site it is.
    if (describe(top(a)).gs1 && !describe(top(b)).gs1) up.set(top(b), top(a)); else up.set(top(a), top(b));
  }
  const tops = map => new Map([...map].map(([id, a]) => [id, top(a)]));
  return { at: tops(one), two: tops(two), lost };
}

// Whether two sites surely belong to two companies. No GS1 company prefix is
// shorter than six digits, so two location numbers that differ in the first six
// have two prefixes. Two addresses are told apart by the domain: what their hosts
// have in common at the end has to be more than an ending below which everybody
// can register a name. Of a location number and an address, of a URN, and of hosts
// that only the own network knows (one word, an IP address, .local) nobody can tell.
const ENDING = /^(?:ac|co|com|ed|edu|go|gob|gouv|gov|gv|ltd|ne|net|nom|or|org|pe|plc|re|sch)\.[a-z]{2}$/;
const NO_DOMAIN = /^[^.]*$|^[\d.]+$|(?:^|\.)(?:arpa|corp|home|internal|intranet|lan|local|localdomain|localhost|private|gs1\.org)$/;
function ownerOf(site) {
  const { gs1, parts } = describe(site);
  if (gs1) return { prefix: parts[0][0] === '414' ? parts[0][1].slice(0, 6) : null };
  const host = /^https?:\/\/(?:[^/?#@]*@)?([^/?#:]*)/.exec(site)?.[1].replace(/\.$/, '') ?? '';
  return { labels: NO_DOMAIN.test(host) ? null : host.split('.').reverse() };
}
function otherCompany(a, b) {
  const x = ownerOf(a), y = ownerOf(b);
  if (x.prefix && y.prefix) return x.prefix !== y.prefix;
  if (!x.labels || !y.labels) return false;
  const differs = x.labels.findIndex((label, i) => label !== y.labels[i]);
  if (differs < 0 || differs === y.labels.length) return false; // one host is the end of the other
  return differs < 2 || (differs === 2 && ENDING.test(x.labels[1] + '.' + x.labels[0]));
}

/**
 * Read effective events once, in time order. At one instant, what was inside
 * before it comes out first, then additions, then transformations, then the
 * other removals: a crate that is emptied and filled within one minute holds
 * the new load, and a container used as an input brings what was put into it
 * at that same moment. A container that already held something is used first
 * and filled afterwards. options.tie orders events of the same kind at the
 * same instant; without it their IDs do. options.inputAmount says what the
 * company means when a process names a container and also an amount of a lot in
 * it: 'total' is all that it used of that lot, 'extra' is what it used besides
 * the load of the container. Without it the amounts alone have to tell.
 *
 * processes   Map id -> { id, transformationID, events, inputs, outputs, contents, back, late }
 *             contents: things that went in only because their container did;
 *             container is the input, membership says where they were in it,
 *             again is true when the same contents had already been used once;
 *             of an amount, before says how much of the load had been used before
 *             this event and before this process, and mixed that nobody knows which
 *             of two processes used it first; part is true when it lies in a
 *             product, not only in boxes;
 *             told is true for an input that states what a container of the same
 *             process brings: one load, which is among the contents already, and
 *             stated is true for that load there. With inputAmount 'total' the input
 *             counts instead: it has total, the load has told, and also left when
 *             some of it, or all of it, stayed in the container
 *             back: Map key -> time at which a thing went in that came out
 *             again; late: such keys that had left before and were not seen back
 * memberships [{ container, member, kind, serial, quantity, uom, from, to, addedBy, removedBy, amounts }]
 *             kind is packed (AggregationEvent) or attached (AssociationEvent);
 *             the period is [from, to) in microseconds, to is null while open;
 *             a process that uses the container ends it, and removedBy names it;
 *             quantity is null once it can no longer be known; it is the last
 *             one, amounts keeps [{ time, quantity, eventID }] for each change, with
 *             used when a process took the difference;
 *             twice names the event that put this amount beside things which held
 *             just as much of the lot
 * inside      Map container -> memberships; holding: Map member -> memberships
 * gaps        [{ eventID, time, kind, container, member }] removals of something that
 *             was not known to be inside; member is null when everything was removed
 * ties        [{ eventID, time, container, members }] things of which the order within
 *             one instant decides whether they are still in the container
 * lots        Map lot key -> Map serial key -> eventID
 * lotOf       Map serial key -> Set of lot keys
 * restated    Map lot key -> IDs of the events with an input that is told
 * unclear     Map lot key -> [{ eventIDs, loads, time, later, unknown }] events that name
 *             a container and another amount than it brings, or only the amount of
 *             another lot in there, and the memberships in it; later is true when that
 *             matters only once the container is used or leaves again: it came out of
 *             a repair with another amount than it holds; unknown is true when no record
 *             says how much was in the container, of is then one of the next line, and on is
 *             true when not the container was named but what it stood on
 * unpacked    Map lot key -> [{ container, from, to, emptied, of }] containers that came out of a
 *             process beside the lot, up to the first packing record of them; emptied is true
 *             when that says that everything was taken out; of is what came out there: site,
 *             lots, made per unit, told [{ time, slot, quantity }] for what other events named
 *             together with such a container, and since per unit { course, first }: the stock
 *             from then on
 * stocks      Map lot, unit and site -> [{ time, loose, held, all, spare, net, drawn, peak, takes }]
 *             after all records of an instant that changed one: at most `loose` of it lies in no
 *             container on record there, containers have `held` on record, and at most `all` is
 *             there; spare is that without what was put into a container then. net is what was
 *             taken by its amount less what came, drawn the most of that at the instant, peak the
 *             same with what was put into a container; takes counts the records that took some
 * homes       Map lot and unit -> Set of the sites at which some of it came into being
 * seen        every key that any event names
 * aliases     [{ from, to }] texts that differ from their key
 * problems    [{ id, reason, own }] keys that look like GS1 identifiers but cannot be read
 *             own is true when a company put names of its own behind a valid key
 * siteOf      eventID -> one key for the site at which it happened, or null
 * lostSite    whether such a key may be any site: none was given, or none that
 *             can be read
 * placesOf    eventID -> the sites that it names: none, one, or two when its
 *             bizLocation (first) and its readPoint surely belong to two companies
 */
function read(events, options = {}) {
  const until = options.until ?? null;
  const processes = new Map(), memberships = [], inside = new Map(), holding = new Map();
  const lots = new Map(), lotOf = new Map(), seen = new Set(), named = new Set(), gaps = [], ties = [];
  const live = new Map(); // container -> Map "kind member" -> membership
  const poured = new Map(); // container -> the same, for what a process used since it was last filled
  const givenBack = new Set(), backWith = new Map(); // loads that a repair gave back, in or beside a container; container -> those
  const unpacked = new Map(), bare = new Map(); // containers that a process put out beside a lot, until something is packed in them
  const stocks = new Map(), homes = new Map(); // see above
  const returns = new Map(), took = new Map(); // process -> keys that come out of it, and keys that it names as inputs
  const products = new Set(); // what came out of a process and had not gone into it
  const tie = options.tie || ((a, b) => compareText(a.eventID, b.eventID));
  const rank = ev => (ev.type === 'TransformationEvent' ? 1 : ev.action === 'ADD' ? 0 : 2);
  const list = events.map(ev => ({ ev, time: instant(ev.eventTime) }))
    .filter(x => until === null || x.time <= until)
    .sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : rank(a.ev) - rank(b.ev) || tie(a.ev, b.ev)));

  let sites = null;
  const siteOf = eventID => (sites ||= sitesOf(list.map(x => x.ev))).at.get(eventID) ?? null;
  const lostSite = site => site === null || sites.lost.has(site);
  const note = id => { if (id) { named.add(id); seen.add(keyOf(id)); } };
  for (const { ev } of list) {
    if (ev.type !== 'TransformationEvent') continue;
    const id = processID(ev);
    if (!returns.has(id)) { returns.set(id, new Set()); took.set(id, new Set()); }
    for (const x of things(ev, 'output')) returns.get(id).add(x.key);
    for (const x of things(ev, 'input')) took.get(id).add(x.key);
  }
  for (const [id, keys] of returns) for (const key of keys) if (!took.get(id).has(key)) products.add(key);

  // Everything inside a container right now, through any depth. A serial is one
  // thing, but two cases on one pallet can each hold an amount of the same lot.
  // Cases without serial numbers are one container under one number.
  function contents(container, from = live) {
    const visited = new Set([container]), found = [], queue = [container];
    for (const at of queue) {
      for (const m of from.get(at)?.values() || []) {
        const again = visited.has(m.member);
        if (m.serial && again) continue;
        found.push(m);
        if (again) continue;
        visited.add(m.member);
        queue.push(m.member);
      }
    }
    return found;
  }

  // What only holds goods: a logistic unit, a crate, or a case. Parts can lie in a
  // product as well, and in what a process made and nobody but the company names.
  const isBox = id => {
    const { holds, scheme, item } = describe(id);
    return holds === 'always' || scheme === 'grai' || (holds === 'maybe' && (item !== null || !products.has(id)) && (inside.get(id) || []).some(m => m.kind === 'packed'));
  };
  // Of the contents of this container, those around which there are only boxes.
  function inBoxes(container, found) {
    if (!isBox(container)) return new Set();
    const boxes = new Set([container]);
    return new Set(found.filter(m => { if (boxes.has(m.container) && isBox(m.member)) boxes.add(m.member); return boxes.has(m.container); }));
  }

  const kindOf = ev => (ev.type === 'AssociationEvent' ? 'attached' : 'packed');
  const packs = ev => (ev.type === 'AggregationEvent' || ev.type === 'AssociationEvent') && !!ev.parentID && ev.action !== 'OBSERVE';

  // Many systems store times to the minute, so one container can be emptied,
  // used and filled at the same instant. Put these events in the only order
  // that makes sense, and note it when there is more than one.
  function inOrder(group) {
    changing = options.packing && group.length > 1 ? new Set(group.filter(x => packs(x.ev)).map(x => keyOf(x.ev.parentID))) : null;
    const loads = new Map(), used = new Map();
    for (const { ev } of group) {
      if (packs(ev) && ev.action === 'ADD') for (const x of things(ev, 'child')) push(loads, kindOf(ev) + ' ' + keyOf(ev.parentID), x);
    }
    if (!loads.size || group.length < 2) return group;
    for (const { ev } of group) {
      if (ev.type !== 'TransformationEvent') continue;
      for (const x of things(ev, 'input')) for (const key of [x.key, ...contents(x.key).map(m => m.member)]) used.set(key, ev.eventID);
    }
    const place = new Map(), tied = new Set();
    for (const { ev, time } of group) {
      if (!packs(ev)) continue;
      const container = keyOf(ev.parentID), kind = kindOf(ev), load = loads.get(kind + ' ' + container), children = things(ev, 'child');
      if (!load) continue;
      const old = [...(live.get(container)?.values() || [])].filter(m => m.kind === kind), all = ev.action === 'DELETE' && !children.length;
      const tie = (eventID, members) => {
        if (tied.has(kind + ' ' + container)) return;
        tied.add(kind + ' ' + container);
        ties.push({ eventID, time, container, members: members.map(({ key, serial, quantity, uom }) => ({ key, serial, quantity, uom })) });
      };
      if (used.has(container)) {
        if (!old.length) continue; // filled, used, and emptied on paper
        place.set(ev, ev.action === 'ADD' ? 1.2 : 1.1);
        const emptied = group.some(x => packs(x.ev) && x.ev.action === 'DELETE' && kindOf(x.ev) === kind && keyOf(x.ev.parentID) === container);
        tie(used.get(container), [...load, ...(emptied ? old.map(m => ({ ...m, key: m.member })) : [])]);
      } else if (all) {
        place.set(ev, -1);
        // Nothing was known inside. Was the new load put in, or taken out again?
        if (!old.length && !poured.get(container)?.size) tie(ev.eventID, load);
      } else if (ev.action === 'DELETE' && children.every(x => poured.get(container)?.has(kind + ' ' + x.key) || old.some(m => m.member === x.key &&
        (x.serial || (x.quantity !== null && x.uom === m.uom && x.quantity <= m.quantity))))) place.set(ev, -1);
    }
    return group.map(x => [place.get(x.ev) ?? rank(x.ev), x]).sort(([a], [b]) => a - b).map(([, x]) => x);
  }

  // The lots of which a packing event names as much as the things that it names
  // hold. It may list what is in them, or what lies beside them.
  const slotOf = (key, uom) => key + ' ' + uom;
  function loadsBeside(children, held = new Map()) {
    const stated = new Map(), seen = new Set(), out = new Set();
    for (const x of children) if (!x.serial) push(stated, slotOf(x.key, x.uom), x);
    for (const id of stated.size ? new Set(children.map(x => x.key)) : []) {
      const found = contents(id), only = inBoxes(id, found);
      for (const m of found) {
        if (m.serial || seen.has(m) || !stated.has(slotOf(m.member, m.uom))) continue;
        seen.add(m);
        push(held, slotOf(m.member, m.uom), { quantity: m.quantity, part: !only.has(m) });
      }
    }
    for (const [slot, loads] of held) {
      const amount = totalOf(stated.get(slot));
      if (amount !== null && [loads, loads.filter(x => !x.part)].some(all => all.length && totalOf(all) === amount)) out.add(slot);
    }
    return out;
  }
  // Only a single ADD naming both serial containers and an amount can
  // describe a total. Never borrow a different pallet's stock. A case
  // reached along two paths still contributes its contents just once.
  const decisions = new WeakMap();
  let changing = null;
  function mixed(ev, time, children, beside) {
    if (!options.packing || ev.type !== 'AggregationEvent' || !children.some(x => !x.serial)) return children;
    const boxes = new Set(children.filter(x => x.serial && isBox(x.key)).map(x => x.key));
    if (!boxes.size) return children;
    const held = new Map(), named = new Map();
    let coincident = false, missing = false;
    for (const box of boxes) {
      if (changing?.has(box)) coincident = true;
      if (!live.has(box)) missing = true;
      for (const m of live.get(box)?.values() || []) {
        if (m.kind !== 'packed') continue;
        if (m.serial) {
          if (isBox(m.member)) boxes.add(m.member);
          continue;
        }
        push(held, slotOf(m.member, m.uom), { ...stillIn(m, goneOf(m)),
          unsettled: m.twice !== undefined, eventIDs: m.amounts.map(x => x.eventID) });
      }
    }
    for (const item of children) if (!item.serial) push(named, slotOf(item.key, item.uom), item);
    const resolved = new Map();
    for (const [slot, matches] of named) {
      const loads = held.get(slot) || [];
      if (!loads.length && !coincident && !missing) continue;
      const item = matches.length === 1 ? matches[0] : { ...matches[0], quantity: null };
      const row = options.packing.decide({ ev, time, item, loads, missing, coincident });
      if (!row) continue;
      if (row.reason) beside.add(slot);
      else {
        beside.delete(slot);
        resolved.set(slot, row.loose);
      }
    }
    if (!resolved.size) return children;
    decisions.set(ev, resolved);
    return children.flatMap(x => {
      const slot = slotOf(x.key, x.uom);
      if (x.serial || !resolved.has(slot)) return [x];
      const quantity = resolved.get(slot);
      return quantity === 0 ? [] : [{ ...x, quantity }];
    });
  }

  // Records of one instant have no order: the one that fills the crate can come
  // after the one that puts it on the pallet.
  function lookAgain(added) {
    for (const { ev } of added) {
      const children = things(ev, 'child'), beside = loadsBeside(children), now = live.get(keyOf(ev.parentID));
      for (const x of children) {
        const m = !x.serial && !decisions.get(ev)?.has(slotOf(x.key, x.uom)) && beside.has(slotOf(x.key, x.uom)) && now.get(kindOf(ev) + ' ' + x.key);
        if (m) m.twice ??= ev.eventID;
      }
    }
  }

  // A container that came out of a process beside lots is a question until somebody packs or
  // empties it on record, or until all of that was named together with it, or with another one
  // that came out there, as taken out, used or gone. Emptied at the very instant at which it
  // came out, it can have been emptied before that.
  function settle(container, time, rows = null, eventID = null, emptied = false) {
    const open = bare.get(container) || [];
    for (const x of open) {
      const { of } = x;
      if (emptied && x.from === time) continue;
      if (rows && of.last !== eventID) {
        of.last = eventID;
        for (const { key, uom, quantity } of rows) {
          const slot = slotOf(key, uom), left = of.rest.get(slot) ?? null;
          if (left === null || quantity === null) continue;
          of.rest.set(slot, Number(addUp([left, -quantity])));
          of.told.push({ time, slot, quantity });
        }
      }
      if (!rows || [...of.rest.values()].every(n => n !== null && n <= 0)) Object.assign(x, { to: time, emptied: emptied && !rows });
    }
    const rest = open.filter(x => x.to === null);
    if (rest.length) bare.set(container, rest); else bare.delete(container);
  }
  // These things, and the crates that stand on them.
  const withCrates = keys => new Set(keys.flatMap(key => [key, ...contents(key).filter(m => m.serial).map(m => m.member)]));

  // Goods come to a place, are put into a container or taken out of it, or go: in a container that
  // is used, or by their amount alone. Then nobody says whether they had been in a container, but
  // there is so much less of them in all. Less than nothing is loose when a container was emptied
  // and nobody wrote it down, and new goods do not make up for that. The records of one instant
  // have no order, so only what was there after all of them counts. What a process gives back had
  // been there before (turned, the most of it in one event).
  const nothing = { loose: 0, held: 0, all: 0, net: 0 }, early = new Map(); // before anybody wrote down how much there was
  function stock(way, { key, uom, quantity, least = quantity ?? 0 }, time, site) {
    const at = slotOf(key, uom) + ' ' + site, course = stocks.get(at), last = course ? course.at(-1) : early.get(at), most = quantity ?? Infinity;
    const now = last?.time === time ? last : { time, was: course ? last : nothing, came: 0, back: 0, out: 0, packed: 0, filled: 0, emptied: 0, used: false, gone: 0, turned: 0, takes: course ? last.takes : 0 };
    if (!course) (way === 'came' || way === 'back' ? stocks.set(at, [now]) : early.set(at, now)); else if (now !== last) course.push(now);
    if (way === 'came' || way === 'back') now[way] = plus(now[way], most);
    if (way === 'packed') Object.assign(now, { packed: plus(now.packed, least), filled: plus(now.filled, most) });
    if (way === 'out' || way === 'used') now.emptied = plus(now.emptied, least);
    if (way === 'out') now.out = plus(now.out, most);
    if (way === 'used') now.used = true;
    if (way === 'gone') Object.assign(now, { gone: plus(now.gone, least), takes: now.takes + 1 });
    if (way === 'turned') now.turned = Math.max(now.turned, least);
    const { was } = now, added = plus(plus(now.came, now.back), now.out), dry = plus(added ? Math.max(0, was.loose) : was.loose, -now.packed), fresh = Math.max(0, plus(now.packed, -now.out)), net = plus(was.net, -now.came);
    now.held = Math.max(0, plus(plus(was.held, now.filled), -now.emptied));
    // What was packed can have come out of another container, if there was one with some of it.
    now.loose = added ? Math.min(plus(Math.max(0, dry), added), plus(plus(dry, added), was.held)) : dry;
    now.all = plus(Math.max(plus(now.came ? Math.max(0, was.all) : was.all, now.came), now.turned), now.back);
    if (now.used) now.all = Math.min(now.all, plus(Math.max(0, now.loose), now.held));
    now.all = plus(now.all, -now.gone);
    now.loose = Math.min(now.loose, now.all);
    now.spare = plus(now.all, -fresh);
    now.net = plus(plus(net, -now.back), now.gone);
    now.drawn = Math.max(now.net, plus(net, now.turned));
    now.peak = Math.max(now.drawn, plus(now.net, fresh));
  }
  const stockAll = (way, rows, time, eventID) => { for (const x of rows) if (!x.serial) stock(way, x, time, siteOf(eventID)); };
  function born(rows, time, eventID) {
    for (const x of rows) if (!x.serial) homes.set(slotOf(x.key, x.uom), (homes.get(slotOf(x.key, x.uom)) || new Set()).add(siteOf(eventID)));
    stockAll('came', rows, time, eventID);
  }
  // What a container holds on record is part of the stock at the place where it was packed.
  function unpack(m, quantity, time, eventID) {
    const x = { key: m.member, uom: m.uom, quantity }, [from, to] = [siteOf(m.addedBy), siteOf(eventID)];
    if (from === to) return stock('out', x, time, to);
    stock('used', x, time, from);
    stock('came', x, time, to);
  }
  // Amounts that arrive, leave, are sold or come to an end. What a container that is named as
  // well has on record is that load.
  function go(ev, time, amounts) {
    const kind = step(ev), object = ev.type === 'ObjectEvent';
    if (kind === 'void_shipping') stockAll('came', amounts.map(x => ({ ...x, quantity: null })), time, ev.eventID);
    else if (object && ev.action === 'ADD') born(amounts, time, ev.eventID);
    else if (ARRIVES.has(kind)) stockAll('came', amounts, time, ev.eventID);
    else if (LEAVES.has(kind) || SOLD.has(kind) || (object && ev.action === 'DELETE')) {
      const boxes = withCrates([...(ev.parentID ? [keyOf(ev.parentID)] : []), ...things(ev, object ? 'epc' : 'child').filter(x => x.serial).map(x => x.key)]), held = new Set();
      for (const box of boxes) for (const m of live.get(box)?.values() || []) if (!m.serial) held.add(m.member);
      for (const box of bare.size ? boxes : []) settle(box, time, amounts, ev.eventID);
      stockAll('gone', amounts.map(x => (held.has(x.key) ? { ...x, quantity: null } : x)), time, ev.eventID);
      if (object && ev.action === 'DELETE' && destroys(ev)) emptyDestroyed(ev, time, amounts);
    }
  }
  // The goods that a crate held on record are counted where the crate was destroyed, or lost its number,
  // with all of them. From then on it holds nothing of them, wherever it stands, so they do not go on with
  // its pallet. What was used of them stays on its books. With less than it held nobody knows where the
  // rest is: a question when the rest goes on.
  function emptyDestroyed(ev, time, amounts) {
    const told = new Map(), there = new Map(), repeated = new Set();
    for (const x of amounts) push(told, slotOf(x.key, x.uom), x);
    for (const x of things(ev, 'epc')) for (const m of x.serial && !namesMany(x.key) ? contents(x.key) : []) {
      if (m.serial) continue;
      const slot = slotOf(m.member, m.uom), loads = there.get(slot) || there.set(slot, new Set()).get(slot);
      if (loads.has(m)) repeated.add(slot);
      loads.add(m);
    }
    const someTold = [...there.keys()].some(slot => told.has(slot));
    for (const [slot, loads] of there) {
      if (!someTold) continue; // no stated amount matches what was in the named crates
      const amount = told.has(slot) ? totalOf(told.get(slot)) : null, inside = m => stillIn(m, goneOf(m)), held = totalOf([...loads].map(inside));
      // Naming a crate and its outer crate can repeat its amount. An amount above the
      // known contents may be loose goods or this repetition. A separate lot left out
      // of a mixed crate is also unknown if its crate moves on.
      if (amount === null || held === null || amount < held || (amount > held && repeated.has(slot))) push(unclear, [...loads][0].member, { eventIDs: [ev.eventID], loads, time, later: true, part: true });
      else for (const m of loads) {
        const quantity = Number(addUp([m.quantity, -inside(m).quantity]));
        if (quantity === m.quantity) continue;
        m.quantity = quantity;
        m.amounts.push({ time, quantity, eventID: ev.eventID, ended: true });
      }
    }
  }

  function change(ev, time) {
    const container = keyOf(ev.parentID), kind = kindOf(ev);
    if (!live.has(container)) live.set(container, new Map());
    const now = live.get(container);
    let children = things(ev, 'child');
    const close = (slot, m) => { m.to = time; m.removedBy = ev.eventID; now.delete(slot); };
    const amount = (m, quantity) => { m.quantity = quantity; m.amounts.push({ time, quantity, eventID: ev.eventID }); };
    const spent = poured.get(container);
    const gap = member => {
      // Emptying a crate on paper after its contents went into a process.
      if (member === null ? spent?.size : spent?.has(kind + ' ' + member)) return;
      gaps.push({ eventID: ev.eventID, time, kind, container, member });
    };
    if (ev.action === 'ADD') {
      const held = new Map(), beside = loadsBeside(children, held);
      children = mixed(ev, time, children, beside);
      settle(container, time);
      for (const x of children) {
        const slot = slotOf(x.key, x.uom), inThem = held.has(slot) && !decisions.get(ev)?.has(slot) ? totalOf(held.get(slot)) : 0;
        // The amount can count what the crates beside it hold.
        if (!x.serial && !beside.has(slot)) stock('packed', { ...x, least: inThem === null || x.quantity === null ? 0 : Math.max(0, plus(x.quantity, -inThem)) }, time, siteOf(ev.eventID));
      }
      // Did the goods come out of a repair in the container, or beside it, so that only this is in there?
      for (const m of backWith.get(container) || []) if (givenBack.delete(m)) push(unclear, m.member, { eventIDs: [ev.eventID], loads: new Set([m]), time, later: true, filled: true });
      backWith.delete(container);
      for (const child of children) {
        const slot = kind + ' ' + child.key, present = now.get(slot);
        spent?.clear();
        if (present) {
          // More of a lot joins what is already there.
          if (!child.serial) {
            amount(present, present.quantity === null || child.quantity === null || present.uom !== child.uom
              ? null : Number(addUp([present.quantity, child.quantity])));
            if (beside.has(slotOf(child.key, child.uom))) present.twice ??= ev.eventID;
          }
          continue;
        }
        const m = { container, member: child.key, kind, serial: child.serial, quantity: child.quantity, uom: child.uom,
          from: time, to: null, addedBy: ev.eventID, removedBy: null, amounts: [], ...(!child.serial && beside.has(slotOf(child.key, child.uom)) ? { twice: ev.eventID } : {}) };
        amount(m, child.quantity);
        now.set(slot, m);
        memberships.push(m);
        push(inside, container, m);
        push(holding, child.key, m);
      }
    } else if (ev.action === 'DELETE') {
      if (!children.length) {
        const all = [...now].filter(([, m]) => m.kind === kind);
        if (kind === 'packed') settle(container, time, null, null, true);
        if (!all.length) gap(null);
        for (const [, m] of all) if (!m.serial) unpack(m, m.quantity, time, ev.eventID);
        for (const [slot, m] of all) close(slot, m);
        // Emptied on record: used again, it no longer brings the old load.
        for (const [slot, m] of spent || []) if (m.kind === kind) spent.delete(slot);
      }
      if (bare.has(container) && children.length) settle(container, time, children.filter(x => !now.has(kind + ' ' + x.key)), ev.eventID, true);
      for (const child of children) {
        const slot = kind + ' ' + child.key, m = now.get(slot);
        if (!m) {
          gap(child.key);
          const old = spent?.get(slot);
          if (old && !(child.quantity !== null && child.uom === old.uom && child.quantity < old.quantity)) spent.delete(slot);
          continue;
        }
        givenBack.delete(m); // it was in there
        // Part of a lot leaves. Without both amounts nobody can say how much
        // stays, so the lot stays and its amount becomes unknown.
        const known = child.quantity !== null && m.quantity !== null && child.uom === m.uom;
        if (!child.serial) unpack(m, known ? Math.min(child.quantity, m.quantity) : null, time, ev.eventID);
        if (!child.serial && !known) amount(m, null);
        else if (!child.serial && child.quantity < m.quantity) amount(m, Number(addUp([m.quantity, -child.quantity])));
        else {
          if (!child.serial && child.quantity > m.quantity && !m.amounts.at(-1).ended) gap(child.key);
          close(slot, m);
        }
      }
    }
  }

  // Serials for which an event has a field that looks like a lot number and is
  // none that this tool reads. The event that made them speaks first.
  const lotFields = new Map();
  function lotOfEvent(ev, item, made) {
    const numbers = made ? lotNumbers(ev, item) : [];
    return { keys: numbers.map(x => keyOf(item + '/10/' + encodeURIComponent(x))), field: numbers.length ? null : unreadLot(ev, item) };
  }
  function lot(key, serial, eventID) {
    if (!lots.has(key)) lots.set(key, new Map());
    if (!lots.get(key).has(serial)) lots.get(key).set(serial, eventID);
    if (!lotOf.has(serial)) lotOf.set(serial, new Set());
    lotOf.get(serial).add(key);
  }

  // How much of a load had been used before, if each use took all that was there. A
  // process that gives the lot back, such as a repair, takes nothing of it. Of cases
  // without serial numbers every use can be another one.
  const drawn = new Map(); // membership -> its last use x by p; gone: how much of it had been used up; filled: whether more came in after that
  const usedBy = new Map(); // process of several events -> the memberships that it used
  const cuts = []; // uses of a load of which more had been taken out since it was used up than was put in
  const unused = Object.freeze({ event: 0, process: 0 });
  function draw(p, x) {
    const m = x.membership, taken = !returns.get(p.id).has(m.member);
    x.before = unused;
    if (taken) givenBack.delete(m);
    if (namesMany(m.container)) return;
    const mine = p.transformationID === null ? null : usedBy.get(p) || usedBy.set(p, new Set()).get(p);
    let now = drawn.get(m);
    if (!now) drawn.set(m, now = { gone: 0, changes: 0, filled: false, all: [], x, p });
    else {
      const was = now.x;
      x.before = { event: was.eventID === x.eventID ? was.before.event : now.gone, process: now.p === p ? was.before.process : now.gone };
      if (now.p !== p && (was.time === x.time || mine?.has(m))) x.mixed = was.mixed = true;
      now.x = x;
      now.p = p;
    }
    mine?.add(m);
    if (now.all.length && now.changes < m.amounts.length) {
      let last = m.amounts[now.changes - 1]?.quantity, cut = false;
      for (const { quantity } of m.amounts.slice(now.changes)) {
        if (quantity > last) now.filled = true;
        if (quantity !== null && quantity < now.gone) cut = true;
        last = quantity;
      }
      if (cut) cuts.push({ x, all: now.all, before: now.all.length, filled: now.filled });
    }
    if (taken) {
      now.gone = x.quantity;
      now.filled = false;
      now.all.push(x);
    }
    now.changes = m.amounts.length;
  }

  // What is really in there: what was used of a load is still on its books.
  const stillIn = ({ quantity }, gone) => ({ quantity: quantity !== null && gone > 0 && gone <= quantity ? Number(addUp([quantity, -gone])) : quantity });
  const goneOf = m => (namesMany(m.container) ? 0 : drawn.get(m)?.gone ?? 0);

  // An event of a company that writes down all that it used: the amount says how much of
  // a load went in, and what stays in the container. A lot in there without an amount was
  // not used. Of a lot in several containers it does not say which one is empty now.
  function measure(ev, time, inputs) {
    const said = new Map(), held = new Map(), left = new Map(), stays = new Set(), stated = new Map(), named = [], keys = new Set(inputs.map(x => x.key));
    for (const x of inputs) if (!x.serial) push(said, slotOf(x.key, x.uom), x);
    for (const { key } of said.size ? inputs : []) {
      const found = contents(key), only = inBoxes(key, found), loads = found.filter(m => !m.serial && only.has(m));
      named.push({ found, loads });
      for (const m of loads) if (said.has(slotOf(m.member, m.uom))) held.set(slotOf(m.member, m.uom), (held.get(slotOf(m.member, m.uom)) || new Set()).add(m));
    }
    for (const [slot, loads] of held) {
      const amount = totalOf(said.get(slot)), there = totalOf([...loads].map(m => stillIn(m, goneOf(m)))), [first, ...more] = loads;
      if (amount === null || there === 0) continue; // it had been used up
      stated.set(slot, { amount, loads: [...loads].map(m => ({ load: m, quantity: stillIn(m, goneOf(m)).quantity })) });
      const rest = there !== null && amount >= there ? 0 : there === null || more.length ? null : Number(addUp([first.quantity, -amount]));
      for (const m of loads) left.set(m, rest);
      if (rest === null) push(unclear, first.member, { eventIDs: [ev.eventID], loads, time, later: true });
    }
    const all = named.filter(x => !x.loads.some(m => left.has(m))), whole = new Set(all.flatMap(x => x.found));
    for (const { found, loads } of named) {
      if (!stated.size || !loads.some(m => left.has(m))) continue;
      for (const m of loads) if (!left.has(m) && !keys.has(m.member) && !whole.has(m)) left.set(m, m.quantity);
      // The container itself goes on, and with it the crates that stand on it, also an empty one.
      if (loads.some(m => left.has(m) && left.get(m) !== 0)) for (const m of found) if (m.serial && isBox(m.member) && !whole.has(m)) stays.add(m);
    }
    return { left, stays, stated };
  }

  const ordered = [], unclear = new Map();
  for (const x of list) {
    if (ordered.at(-1)?.[0].time === x.time) ordered.at(-1).push(x); else ordered.push([x]);
  }
  let added = []; // what was packed at this instant
  for (const group of ordered) for (const { ev, time } of inOrder(group)) {
    const adds = packs(ev) && ev.action === 'ADD';
    if (added.length && (!adds || added[0].time !== time)) { lookAgain(added); added = []; }
    note(ev.parentID);
    for (const role of Object.keys(FIELDS)) for (const x of things(ev, role)) note(x.id);
    const made = ev.type === 'TransformationEvent' ? 'output' : ev.type === 'ObjectEvent' && ev.action === 'ADD' ? 'epc' : null, amounts = [];
    for (const role of ['epc', 'child', 'input', 'output']) {
      const said = new Map(); // item -> what the event says about the lot of its serials
      for (const x of things(ev, role)) {
        if (!x.serial) { amounts.push(x); continue; }
        const d = describe(x.id);
        if (d.lot) lot(d.lot, x.key, ev.eventID);
        // Beside inputs a lot number belongs to what was made of them.
        if (!d.item || role === 'input') continue;
        if (!said.has(d.item)) said.set(d.item, lotOfEvent(ev, d.item, role === made));
        const { keys, field } = said.get(d.item);
        for (const key of keys) lot(key, x.key, ev.eventID);
        if (field && (role === made || !lotFields.has(x.key))) lotFields.set(x.key, { eventID: ev.eventID, name: field });
      }
    }
    if (ev.type === 'TransformationEvent') {
      const id = processID(ev);
      if (!processes.has(id)) {
        processes.set(id, { id, transformationID: ev.transformationID ?? null, events: [], inputs: [], outputs: [], contents: [], back: new Map(), late: new Set() });
      }
      const p = processes.get(id), stamp = x => ({ ...x, eventID: ev.eventID, time });
      p.events.push({ eventID: ev.eventID, time });
      const inputs = things(ev, 'input'), used = options.inputAmount === 'total' ? measure(ev, time, inputs) : null;
      p.inputs.push(...inputs.map(stamp));
      for (const x of used?.stated.size ? p.inputs.slice(-inputs.length) : []) {
        const slot = slotOf(x.key, x.uom), of = !x.serial && used.stated.get(slot);
        if (of) Object.assign(x, { total: true, ...(of.told ? {} : { of }) });
        if (of) of.told = true;
      }
      p.outputs.push(...things(ev, 'output').map(stamp));
      const held = new Set(); // lots that a container brings
      for (const input of inputs) {
        // A drum can feed several batches: a container that is used again and
        // was not filled in between still brings what it brought before.
        let brought = contents(input.key);
        const again = !brought.length && (brought = contents(input.key, poured)).length > 0, only = inBoxes(input.key, brought);
        // The same for a crate that stands on what the process names. An amount beside it says
        // how much was in there, unless the company writes down only what it used besides.
        for (const box of bare.size ? new Set([input.key, ...brought.filter(m => m.serial && !again).map(m => m.member)]) : []) {
          for (const of of bare.get(box) || []) for (const lot of of.of.lots.keys()) {
            if (options.inputAmount === 'extra' || !inputs.some(x => x.key === lot)) push(unclear, lot, { eventIDs: [ev.eventID], loads: new Set(), time, unknown: true, of, on: box !== input.key });
          }
          settle(box, time, options.inputAmount === 'extra' ? [] : returns.get(id).has(box) ? inputs.filter(x => !returns.get(id).has(x.key)) : inputs, ev.eventID);
        }
        for (const m of brought) {
          if (!m.serial) held.add(m.member);
          const x = { key: m.member, id: m.member, serial: m.serial, quantity: m.quantity, uom: m.uom,
            eventID: ev.eventID, time, container: input.key, addedBy: m.addedBy, membership: m };
          if (again) x.again = true;
          if (!m.serial && !only.has(m)) x.part = true;
          const rest = again ? undefined : used?.left.get(m);
          if (!m.serial && (rest === undefined || rest === 0)) draw(p, x);
          p.contents.push(x);
          if (rest !== undefined) {
            Object.assign(x, { told: true, before: x.before || unused });
            if (rest === 0) x.stated = true;
            else {
              x.left = true;
              if (rest !== m.quantity) {
                stock('used', { key: m.member, uom: m.uom, quantity: rest === null || m.quantity === null ? null : Number(addUp([m.quantity, -rest])) }, time, siteOf(m.addedBy));
                m.quantity = rest;
                m.amounts.push({ time, quantity: rest, eventID: ev.eventID, used: true });
              }
              continue;
            }
          } else if (used && m.amounts.at(-1).used && m.amounts.at(-1).time === time && m.amounts.at(-1).eventID !== ev.eventID) {
            // A part of it, and all of it, at one instant: which came first?
            push(unclear, m.member, { eventIDs: [m.amounts.at(-1).eventID, ev.eventID], loads: new Set([m]), time, later: false });
          }
          if (used?.stays.has(m)) continue;
          // What was used is no longer in the crate when the crate is filled
          // again. A container that comes out of the process keeps its contents.
          // Of cases without serial numbers others may still be full.
          const keeps = returns.get(id).has(input.key) && (rest === undefined || returns.get(id).has(m.member));
          if (rest === 0 && (keeps || namesMany(m.container))) x.left = true;
          if (again || keeps || namesMany(m.container)) continue;
          const slot = m.kind + ' ' + m.member;
          if (!m.serial) stock('used', { ...m, key: m.member }, time, siteOf(m.addedBy));
          m.to = time;
          m.removedBy = ev.eventID;
          live.get(m.container).delete(slot);
          if (!poured.has(m.container)) poured.set(m.container, new Map());
          poured.get(m.container).set(slot, m);
        }
      }
      // A repair can give back less than went into it, and the crate that comes
      // out with it still holds all of it on paper.
      const given = new Map(), went = new Map(), kept = new Map(), out = things(ev, 'output');
      for (const x of out) if (!x.serial) push(given, slotOf(x.key, x.uom), x);
      const sent = options.inputAmount === 'extra' ? inputs : inputs.map(x => (held.has(x.key) ? { ...x, quantity: null } : x)), turned = new Map(), returned = x => took.get(id).has(x.key);
      for (const x of sent) if (!x.serial && returns.get(id).has(x.key)) turned.set(slotOf(x.key, x.uom), { ...x, quantity: plus(turned.get(slotOf(x.key, x.uom))?.quantity ?? 0, x.quantity ?? 0) });
      stockAll('gone', sent, time, ev.eventID);
      stockAll('turned', turned.values(), time, ev.eventID);
      stockAll('back', out.filter(returned), time, ev.eventID);
      born(out.filter(x => !returned(x)), time, ev.eventID);
      // Nobody wrote down whether the lot came out in the container or beside it.
      const lotsOut = new Map();
      for (const x of out) if (!x.serial) push(lotsOut, x.key, x);
      const boxes = lotsOut.size ? out.map(x => x.key).filter(key => {
        const { holds, scheme } = describe(key);
        return (holds === 'always' || scheme === 'grai') && !namesMany(key) && !took.get(id).has(key) && !contents(key).length;
      }) : [];
      if (boxes.length) {
        const made = new Map([...given].map(([slot, rows]) => [slot, totalOf(rows)])), since = new Map();
        for (const slot of made.keys()) { const course = stocks.get(slot + ' ' + siteOf(ev.eventID)); since.set(slot, { course, first: course.length - 1 }); }
        const of = { site: siteOf(ev.eventID), lots: lotsOut, made, rest: new Map(made), told: [], last: null, since };
        for (const container of boxes) {
          const now = { container, from: time, to: null, emptied: false, of };
          for (const lot of lotsOut.keys()) push(unpacked, lot, now);
          push(bare, container, now);
        }
      }
      for (const x of given.size ? p.contents : []) if (!x.serial && given.has(slotOf(x.key, x.uom))) push(went, slotOf(x.key, x.uom), x);
      // As much comes out as was in there, and nothing went in beside it: that is how much it was.
      for (const [slot, rows] of went) {
        const total = p.inputs.some(x => !x.serial && slotOf(x.key, x.uom) === slot) ? null : totalOf(given.get(slot));
        if (total !== null && total === totalOf([...new Map(rows.map(x => [x.membership, stillIn(x, x.before.process)])).values()])) for (const x of rows) x.returned = time;
      }
      for (const key of given.size ? new Set(out.map(x => x.key)) : []) {
        for (const m of contents(key)) {
          const slot = slotOf(m.member, m.uom);
          if (m.serial || !given.has(slot)) continue;
          if (!kept.has(slot)) kept.set(slot, new Set());
          kept.get(slot).add(m);
          for (const c of new Set([key, m.container])) push(backWith, c, m);
        }
      }
      for (const [slot, loads] of kept) {
        const [{ member }] = loads;
        if (![...p.inputs, ...p.contents].some(x => x.key === member)) continue;
        if ([...loads].some(m => used?.left.get(m)) || totalOf(given.get(slot)) !== totalOf([...loads].map(m => stillIn(m, goneOf(m))))) push(unclear, member, { eventIDs: [ev.eventID], loads, time, later: true });
        else for (const m of loads) givenBack.add(m);
      }
    } else if (packs(ev)) {
      change(ev, time);
      if (adds && group.length > 1) added.push({ ev, time });
    } else if (amounts.length && ev.type !== 'TransactionEvent') go(ev, time, amounts);
  }
  lookAgain(added);
  const restated = options.inputAmount === 'extra' ? new Map() : tellApart(processes, unclear);
  // A drum of which something is taken out between two uses had it left. But if it had
  // been filled again, or a use before had stated all of it, the record can also take
  // off the books what had been used: then nobody knows how much went in altogether.
  for (const { x, all, before, filled } of cuts) {
    if (filled || all.slice(0, before).some(y => y.stated)) push(unclear, x.key, { eventIDs: [all[before - 1].eventID, x.eventID], loads: new Set([x.membership]), time: all[0].time, later: false });
  }
  // A repair that gives back more than can have been in the container, after another
  // process had used that: it was filled without a record, or it had not been empty.
  for (const p of processes.values()) {
    const back = new Map();
    for (const x of p.contents) if (x.before?.process && !x.again && returns.get(p.id).has(x.key)) push(back, slotOf(x.key, x.uom), x);
    for (const [slot, rows] of back) {
      const of = list => list.filter(x => !x.serial && slotOf(x.key, x.uom) === slot), given = totalOf(of(p.outputs)), loads = new Map(of(p.contents).filter(x => !x.told).map(x => [x.membership, x]));
      const into = totalOf([...of(p.inputs).filter(x => !x.told), ...[...loads.values()].map(x => ({ quantity: x.quantity === null ? null : Number(addUp([x.quantity, -x.before.process])) }))]);
      if (given !== null && into !== null && given > into) push(unclear, rows[0].key, { eventIDs: [rows[0].eventID], loads: new Set(loads.keys()), time: rows[0].time, later: false });
    }
  }
  // What went into a process before it came out of it had been there before, for
  // example a product that came back for a repair. It is not a repair when the
  // process made it first and used some of it later. Nor is it one when the
  // goods had left and nothing shows them back: that process was written down
  // late, often at the end of the shift, and what left had the input in it.
  let atHand = null, whose = null;
  function placesOf(eventID) {
    whose ||= sitesOf(list.map(x => x.ev), true);
    const site = whose.at.get(eventID);
    return site === undefined || whose.lost.has(site) ? [] : [whose.two.get(eventID), site].filter(Boolean);
  }
  for (const p of processes.values()) {
    const first = all => { const at = new Map(); for (const x of all) if (!(at.get(x.key)?.time <= x.time)) at.set(x.key, x); return at; };
    const made = first(p.outputs), used = first([...p.inputs, ...p.contents].filter(x => made.has(x.key)));
    for (const [key, out] of made) {
      const x = used.get(key);
      if (!(x?.time <= out.time)) continue;
      atHand ||= presence(list, { processes, holding, siteOf });
      if (carrier({ inside }, key) || atHand(p, x, out.time)) p.back.set(key, x.time); else p.late.add(key);
    }
  }

  const aliases = [], problems = [], told = new Set();
  for (const id of [...named].sort(compareText)) {
    const d = describe(id), near = d.problem || d.gs1 ? null : flaw(id);
    if (d.problem) problems.push({ id, reason: d.problem });
    // An address of a company that was meant to be a GS1 Digital Link.
    else if (near && !near.sure && !told.has(d.key)) { told.add(d.key); problems.push({ id: d.key, reason: near.reason, own: near.own }); }
    if (d.key !== id) aliases.push({ from: id, to: d.key });
  }
  return { processes, memberships, inside, holding, gaps, ties, lots, lotOf, lotFields, restated, unclear, unpacked, stocks, homes, seen, aliases, problems, siteOf, lostSite, placesOf };
}

// These amounts of one unit together, or null when one of them is not known.
const totalOf = rows => (rows.some(x => x.quantity === null) ? null : Number(addUp([0, ...rows.map(x => x.quantity)])));

// An event can name a container and also the amount of a lot that it used. If the
// container brought just as much, that is one load, which the contents tell already.
// Any other amount can be a part of the load, or goods beside it: nobody can say.
// One process can be written down in several events, and one of them may state what
// went into all of them. When none of them names both, these are different goods,
// unless the amounts are the same: then nobody can say either. A product can have
// the same screws in it that are used to fit it, so there only the same amount is a
// question. What an earlier process had used is not brought again.
// Of two lots in one crate an event can state only the one that it took. Then the
// other one is a question, unless another event used all of it.
function tellApart(processes, unclear) {
  const restated = new Map(), silent = [], sure = new Map(), slotOf = x => x.key + ' ' + x.uom;
  const group = (rows, by) => { const groups = new Map(); for (const x of rows) push(groups, by(x), x); return groups; }, byEvent = rows => group(rows, x => x.eventID);
  const same = (said, rows, since) => {
    const loads = [...new Map(rows.map(x => [x.membership, x])).values()].map(x => ({ quantity: Number(addUp([x.quantity, -x.before[since]])) }));
    return loads.length > 0 && loads.every(x => x.quantity >= 0) && totalOf(said) === totalOf(loads);
  };
  for (const p of processes.values()) {
    // Only an amount can be told twice, and only of what a container brought.
    const amounts = p.inputs.filter(x => !x.serial && !x.total), all = p.inputs.filter(x => x.total), held = amounts.length || all.length ? p.contents.filter(x => !x.serial && !x.told) : [];
    if (!held.length) continue;
    // Is it all that this record used, or all that the whole process did?
    for (const [slot, rows] of all.length ? group(held.filter(x => !x.part && !x.again), slotOf) : []) {
      const said = all.filter(x => slotOf(x) === slot), loads = [...rows, ...p.contents.filter(x => x.told && !x.left && slotOf(x) === slot)];
      if (said.length && !(totalOf(said) < totalOf(loads))) push(unclear, rows[0].key, { eventIDs: [...new Set([...said, ...rows].map(x => x.eventID))], loads: new Set(rows.map(x => x.membership)), time: rows[0].time, later: false });
    }
    const keys = new Set(amounts.map(x => x.key)), slots = group(amounts, slotOf);
    for (const [slot, brought] of group(held.filter(x => keys.has(x.key)), slotOf)) {
      const said = slots.get(slot) || [], [{ key }] = brought;
      if (!said.length || totalOf(said) === null || totalOf(brought) === null) continue;
      const boxes = brought.filter(x => !x.part), stated = byEvent(said), named = byEvent(boxes), both = new Set([...stated.keys()].filter(id => named.has(id)));
      const ask = (list, rows) => push(unclear, key, { eventIDs: [...new Set(list.map(x => x.eventID))], loads: new Set(rows.map(x => x.membership)),
        time: [...list, ...rows].map(x => x.time).reduce((a, b) => (a < b ? a : b)), later: false });
      let rest = said, loads = brought;
      if (both.size) {
        const mixed = boxes.some(x => x.mixed), each = !mixed && [...both].every(id => same(stated.get(id), named.get(id), 'event'));
        if (mixed || (!each && !same(said, boxes, 'process'))) { ask(said, boxes); continue; }
        for (const x of said) if (!each || both.has(x.eventID)) { x.told = true; push(restated, key, x.eventID); }
        for (const x of boxes) if (!each || both.has(x.eventID)) x.stated = true;
        rest = said.filter(x => !x.told);
        loads = brought.filter(x => !both.has(x.eventID));
      }
      if (rest.length && [loads, loads.filter(x => !x.part)].some(rows => same(rest, rows, 'process'))) ask(rest, loads);
    }
    const stated = byEvent(amounts);
    for (const [eventID, rows] of byEvent(held.filter(x => !x.part && stated.has(x.eventID)))) {
      const said = stated.get(eventID), told = new Map(), found = group(rows.filter(x => keys.has(x.key)), slotOf), picked = new Set(); // containers from which one lot can have been taken
      for (const x of said) told.set(x.key, (told.get(x.key) ?? true) && x.told === true);
      for (const [slot, list] of group(said, slotOf)) {
        const loads = found.get(slot) || [];
        if (!(totalOf(list) > (totalOf(loads) ?? Infinity))) for (const x of loads) picked.add(x.container);
      }
      const whole = new Set(picked.size ? rows.filter(x => !picked.has(x.container)).map(x => x.membership) : []);
      for (const x of rows) {
        if (told.has(x.key)) x.asked = !told.get(x.key) || x.before.event !== 0;
        else if (picked.has(x.container) && !whole.has(x.membership)) { x.asked = true; silent.push(x); }
      }
    }
  }
  // A load counts as it was at its last use, so that has to be the same without these.
  const loads = new Map(silent.map(x => [x.membership, new Set([x.membership])]));
  for (const p of loads.size ? processes.values() : []) for (const x of p.contents) if (!x.asked && loads.has(x.membership) && !(sure.get(x.membership)?.time > x.time)) sure.set(x.membership, x);
  for (const x of silent) {
    const last = namesMany(x.membership.container) ? undefined : sure.get(x.membership);
    if (last && (last.time > x.time || last.quantity === x.quantity)) continue;
    push(unclear, x.key, { eventIDs: [x.eventID], loads: loads.get(x.membership), time: x.time, later: false });
  }
  return restated;
}

// Could this thing, or this much of a lot, have been at hand when it went into
// the process? It could unless it had been used up or had left before. After a
// departure something has to show it back: a void, an arrival for the process
// or at its place, or another scan at that place. An arrival at another place
// shows it there, and what was sold, sent on or used of it there was theirs.
// What goes in after the first output may be the output, so only what went in
// up to then has to be there.
function presence(list, { processes, holding, siteOf }) {
  const trips = new Map(), taken = new Map(), made = new Map();
  for (const p of processes.values()) {
    for (const x of [...p.inputs, ...p.contents]) if (!x.again && !x.told) push(taken, x.key, { ...x, p });
    for (const x of p.outputs) push(made, x.key, { ...x, p });
  }
  const steps = new Map(list.map(({ ev }) => [ev.eventID, step(ev)]));
  for (const { ev, time } of list) {
    if (ev.type === 'TransformationEvent' || (ev.type === 'TransactionEvent' && ev.action === 'DELETE')) continue;
    const kind = steps.get(ev.eventID), { eventID } = ev;
    if (ev.type === 'ObjectEvent' && ev.action === 'ADD') for (const x of things(ev, 'epc')) push(made, x.key, { ...x, time, eventID, p: null });
    const way = LEAVES.has(kind) || SOLD.has(kind) ? 'out' : ARRIVES.has(kind) ? 'in' : kind === 'void_shipping' ? 'void' : AT_HAND.has(kind) ? 'here' : null;
    if (!way) continue;
    const trip = { eventID, time, way, kind, returned: ev.disposition !== undefined && name('Disp', ev.disposition) === 'returned' };
    for (const x of [...things(ev, 'epc'), ...things(ev, 'child')]) push(trips, x.key, { ...trip, quantity: x.quantity, uom: x.uom });
    if (ev.parentID) push(trips, keyOf(ev.parentID), { ...trip, quantity: 1, uom: null });
  }
  // The trips of a thing itself, and of every container that it was in.
  function tripsOf(key) {
    const own = trips.get(key) || [], named = new Set(own.map(x => x.eventID)), out = [...own], seen = new Set();
    const up = (m, from, to, line) => {
      for (const x of trips.get(m.container) || []) {
        if (named.has(x.eventID) || x.time < from || (to !== null && (x.way === 'in' ? x.time > to : x.time >= to))) continue;
        out.push({ ...x, quantity: quantityAt(line, x.time, x.way === 'in'), uom: line.uom });
      }
      for (const above of holding.get(m.container) || []) climb(above, from, to, line);
    };
    const climb = (m, from, to, line) => {
      const start = m.from > from ? m.from : from, end = m.to === null || (to !== null && to < m.to) ? to : m.to;
      if (end !== null && end < start) return;
      const slot = [m.container, m.member, m.addedBy, start, end, line.addedBy, line.container].join(' ');
      if (seen.has(slot)) return;
      seen.add(slot);
      up(m, start, end, line);
    };
    for (const m of holding.get(key) || []) climb(m, m.from, m.to, m);
    return out;
  }
  // Amounts of one unit, or null when one of them is not known in it.
  const sum = (all, uom) => (all.some(x => x.quantity === null || x.uom !== uom) ? null : Number(addUp([0, ...all.map(x => x.quantity)])));
  // Two steps can see the same goods, so the largest step counts.
  const most = (all, uom) => {
    const kinds = new Map();
    for (const x of all) push(kinds, x.kind, x);
    const sums = [...kinds.values()].map(one => sum(one, uom));
    return sums.includes(null) ? null : Math.max(0, ...sums);
  };
  // Added as decimals: 0.1 and 0.2 cover 0.3.
  const covers = (have, want) => Number(addUp([0, ...have])) >= Number(addUp([0, ...want]));
  return (p, x, first) => {
    const { key, time, serial, uom } = x, before = (taken.get(key) || []).filter(u => u.p !== p && u.time < time);
    const way = tripsOf(key), place = siteOf(x.eventID), rework = REWORK.has(steps.get(x.eventID));
    const away = t => t.way === 'in' && !t.returned && !rework && place !== null && ![null, place].includes(siteOf(t.eventID));
    if (serial) {
      if (before.some(u => !(made.get(key) || []).some(o => o.p !== p && o.time >= u.time && o.time <= time))) return false;
      const gone = way.filter(t => (t.way === 'out' && t.time < time) || (away(t) && t.time <= time));
      const back = t => t.way === 'void' || (t.way === 'in' && !away(t));
      const shown = t => back(t) || (t.way === 'here' && place !== null && siteOf(t.eventID) === place);
      // Out and back at one instant leaves it where it had been before.
      for (let end = null; ;) {
        const left = gone.filter(t => end === null || t.time < end).map(t => t.time);
        if (!left.length) return true;
        const last = left.reduce((a, b) => (a > b ? a : b));
        if (way.some(t => t.time > last && (end === null ? t.time <= time : t.time < end) && shown(t))) return true;
        if (!way.some(t => t.time === last && back(t))) return false;
        end = last;
      }
    }
    const outs = way.filter(t => t.way === 'out' && t.time < time), came = way.filter(t => t.way === 'in' && t.time <= time);
    if (!outs.length && !before.length && !came.some(away)) return true;
    const source = (made.get(key) || []).filter(o => o.p !== p && o.time <= time);
    const start = outs.length ? outs.map(t => t.time).reduce((a, b) => (a < b ? a : b)) : time;
    const later = came.filter(t => (source.length ? t.time >= start || away(t) : t.time > start));
    // Place -> what others received there, and with it what went on from there.
    const theirs = new Map();
    for (const t of later) if (away(t)) push(theirs, siteOf(t.eventID), t);
    const at = t => (theirs.get(siteOf(t.eventID))?.some(got => got.time <= t.time) ? siteOf(t.eventID) : null);
    const amounts = where => {
      const [some, uses] = [outs, before].map(list => list.filter(t => at(t) === where));
      return [most(some.filter(t => !SOLD.has(t.kind)), uom), most(some.filter(t => SOLD.has(t.kind)), uom), sum(uses, uom)];
    };
    const had = source.length ? sum(source, uom) : most(came.filter(t => t.time <= start), uom);
    const undone = sum(way.filter(t => t.way === 'void' && t.time <= time && at(t) === null), uom), back = most(later.filter(t => !away(t)), uom);
    const needed = sum([...p.inputs, ...p.contents].filter(y => y.key === key && y.time <= first && !y.again && !y.told), uom);
    const [sent, ...ended] = amounts(null), others = [...theirs].map(([where, all]) => [most(all, uom), ...amounts(where)]);
    if ([had, undone, back, needed, sent, ...ended, ...others.flat()].includes(null)) return false;
    // What others received went out from here, even if nobody wrote that down.
    const truck = Math.max(sent, ...others.map(([got]) => got), others.reduce((n, [got, on]) => n + Math.max(0, got - on), 0));
    const still = Math.min(undone, truck), more = others.filter(([got, ...on]) => !covers([got], on));
    return covers([had, ...(covers([back, still], [truck]) ? [truck] : [still, back]), ...more.map(([got]) => got)],
      [truck, ...ended, needed, ...more.flatMap(([, ...on]) => on)]);
  };
}

// A pallet or a crate, as opposed to a product that parts were packed with. It
// goes round, and few people record that it came back empty.
function carrier({ inside }, key) {
  const { holds, scheme, item } = describe(key);
  return !item && holds !== 'no' && (holds === 'always' || scheme === 'grai' || (inside.get(key) || []).some(m => m.kind === 'packed'));
}

// Words for what carries goods, in the names that companies give. A number may
// follow at once (PLT0055), and so may a word for one (palletId). In Korean the
// end of a longer word says what the thing is. hu is a language as well, so
// hardly a letter may come after it.
const NUMBER = '(?:no|nr|num|number|id|code|번호)';
const CARRIER = new RegExp('(?<![\\p{L}\\p{N}])(?:pallets?|palettes?|pals?|plts?|skids?|cartons?|ctns?|box(?:es)?|crates?|cases?|totes?|bins?|containers?|cntrs?|' +
  'cages?|trolleys?|carts?|racks?|baskets?|lpns?|hus?(?:(?=' + NUMBER + '(?!\\p{L}))|(?![^\\p{L}]*\\p{L}[^\\p{L}]*\\p{L}))|trucks?|trailers?|lorry|lorries|vans?|vehicles?|wagons?|' +
  '[\\p{L}\\p{N}]*(?:[팔파빠](?:레트|렛트?)|팰[릿렛]|상자|박스|카톤|대차|카트|용기|[컨콘]테이너|토트|크레이트|케이지|바구니|트럭|트레일러|차량|화물차))' + NUMBER + '?(?!\\p{L})', 'gu');
// A name as it is compared here, and where the host ends: that only says who
// gave the name. The number of an asset (GIAI) begins with that of the company.
function spelled(id) {
  const host = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i.exec(id)?.[0] ?? '';
  let text = id.slice(host.length);
  try { text = decodeURIComponent(text); } catch { /* read it as it is written */ }
  if (describe(id).scheme === 'giai') text = text.replace(/^(\/8004\/\d+)(?=\D)/, '$1-');
  return { text: host + text.normalize('NFC').toLowerCase(), host: host.length };
}
// The last such word in a name: where it ends, what it says together with the
// words that it is joined to (box-labels are no boxes), and whether the name goes
// on to something else (container/3/units/17).
function carrierWord({ text, host }) {
  const m = [...text.slice(host).matchAll(CARRIER)].at(-1);
  if (!m) return null;
  const end = host + m.index + m[0].length, after = end + /^[^/:#?=&]*/.exec(text.slice(end))[0].length;
  return { end, kind: text.slice(0, /\d/.test(text.slice(end, after)) ? end : after), more: /[/:#?=&][^\d/:#?=&]+[/:#?=&]/.test(text.slice(after)) };
}
// What a name shares with others of its kind: everything before its last part.
// Right behind the host, and in the number of an asset, the letters count too:
// P0055 and S0012 are two kinds. A UUID says nothing.
function beginning(id, text) {
  if (/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(text)) return null;
  if (describe(id).scheme === 'giai') return text.replace(/\d+$/, '');
  const [, start = '', last] = /^(.*[^\p{L}\p{N}])?([\p{L}\p{N}]+)[^\p{L}\p{N}]*$/su.exec(text) || [, text, ''];
  return /^(?:[a-z][a-z\d+.-]*:\/\/[^/?#]*\/|urn:[^:]*:)$/.test(start) ? start + /^\p{L}*/u.exec(last)[0] : start;
}

/**
 * Whether a number of the company's own looks like that of a container: by a
 * word in it, or because the documents pack goods into others of that kind.
 * Not when the goods in question are named in this way, and not for what came
 * out of a process. A GS1 identifier says itself what it is, except that of an
 * asset: a trailer and a machine both have one.
 * parents  keys that packing events use as containers
 * goods    keys of the goods in question; made(key): did a process make it?
 */
function containerByName({ parents, goods, made }) {
  const other = id => describe(id).gs1 && describe(id).scheme !== 'giai', own = new Set(), kinds = new Set();
  for (const id of goods) {
    if (other(id)) continue;
    const name = spelled(id), word = carrierWord(name);
    own.add(beginning(id, name.text));
    if (word && !word.more) own.add(word.kind);
  }
  for (const id of parents) if (!other(id) && !made(id)) kinds.add(beginning(id, spelled(id).text));
  return id => {
    if (other(id) || describe(id).holds !== 'maybe' || made(id)) return false;
    const name = spelled(id), word = carrierWord(name), start = beginning(id, name.text), alike = start !== null && own.has(start);
    // Goods and pallets can lie in one folder: things/SN-1 and things/PLT-17.
    if (word) return !own.has(word.kind) && !(alike && start.length >= word.end);
    return start !== null && kinds.has(start) && !alike;
  };
}

// A pallet that was packed together with goods is the one that they stand on,
// and so it is in one logistic unit with full cartons. On a truck, and next to
// others of its kind, a pallet has a load of its own.
function underGoods({ inside, holding }, isBox) {
  const loads = new Map(), kindOf = id => (describe(id).scheme === 'grai' ? /\/8003\/\d{14}/.exec(id)?.[0] : describe(id).gs1 && describe(id).scheme !== 'giai' ? describe(id).scheme : beginning(id, spelled(id).text));
  const full = m => (inside.get(m.member) || []).some(x => x.kind === 'packed' && met(x, m));
  // What each container holds is looked up once, with the kind of the full ones.
  const load = id => loads.get(id) || loads.set(id, inside.get(id).filter(m => m.kind === 'packed').flatMap(m => (!carrier({ inside }, m.member) && !isBox(m.member) ? [{ m, kind: null }]
    : ['sscc', 'grai'].includes(describe(id).scheme) && full(m) ? [{ m, kind: kindOf(m.member) }] : []))).get(id);
  return (key, time) => {
    const own = holding.has(key) ? kindOf(key) : null;
    return (holding.get(key) || []).some(m => m.kind === 'packed' && (time === null || (m.from <= time && (m.to === null || m.to >= time))) &&
      load(m.container).some(x => x.m.member !== key && (x.kind === null || x.kind !== own) && met(x.m, m)));
  };
}

// What goes into a process at such a step is meant to end there. After
// decommissioning only the number is gone; the goods may get another one.
const scraps = ev => step(ev) === 'destroying' ||
  (ev.disposition !== undefined && ['destroyed', 'disposed'].includes(name('Disp', ev.disposition)));
const destroys = ev => step(ev) === 'decommissioning' || scraps(ev);

/**
 * What the root reaches, and from when on. A product that came back, went into
 * a process together with the root and came out of it again was not affected
 * before that process: neither its earlier scans nor what was made from it
 * earlier. Everything else counts from the start (EVER), because an input that
 * was written down late may have gone in before. follow(key) says whether to go
 * on from a thing, and follow(key, x) whether to count one of its uses.
 * from       Map key -> time; processes: Set of the processes that it went into
 */
const EVER = -(10n ** 30n);
function reaches(reading, root, follow = () => true) {
  const uses = new Map(), from = new Map([[root, EVER]]), processes = new Set(), queue = [root];
  for (const p of reading.processes.values()) {
    for (const x of [...p.inputs, ...p.contents]) if (follow(x.key, x)) { if (!uses.has(x.key)) uses.set(x.key, []); uses.get(x.key).push([p, x.time]); }
  }
  const lower = (key, time) => { if (!from.has(key) || time < from.get(key)) { from.set(key, time); queue.push(key); } };
  for (const key of queue) {
    if (!follow(key)) continue;
    const since = from.get(key);
    for (const serial of reading.lots.get(key)?.keys() || []) lower(serial, since);
    for (const [p, time] of uses.get(key) || []) {
      if (time < since || processes.has(p)) continue;
      processes.add(p);
      for (const out of p.outputs) lower(out.key, p.back.get(out.key) ?? EVER);
    }
  }
  return { from, processes };
}

// Two memberships met if their periods share a moment.
const met = (a, b) => (a.to === null || b.from < a.to) && (b.to === null || a.from < b.to);

// A scan at the instant of a removal no longer finds the thing inside.
const present = (m, time) => m.from <= time && (m.to === null || m.to > time);

// What was inside until that instant: goods arrive before they are unpacked. A
// container that the documents knew before arrived before it was filled again.
const wasInside = (reading, m, time) => (m.to === null || m.to >= time) &&
  (reading.inside.get(m.container)[0].from < time ? m.from < time : m.from <= time);
// What ended at an instant was in there until then.
function amountAt(m, time, arriving = false) {
  return (arriving && m.amounts.findLast(x => x.time < time)) || m.amounts.findLast(x => x.time < time || (x.time === time && !x.ended));
}
const quantityAt = (m, time, arriving) => amountAt(m, time, arriving)?.quantity ?? null;

module.exports = { LEAVES, ARRIVES, BEFORE_LEAVING, SOLD, GATES, AT_HAND, EVER, name, step, scraps, destroys, things, processID, orderID, addsUp, lotNumbers, otherCompany, read, reaches, carrier, containerByName, underGoods, met, present, wasInside, amountAt, quantityAt, addUp, plus };
