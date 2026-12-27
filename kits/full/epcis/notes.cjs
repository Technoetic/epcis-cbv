'use strict';

// What a reader has to know about input that was accepted.
//
// alert   something relevant was not read, or looks wrong, so that an answer
//         may be wrong or incomplete. reviewRequired follows from alerts only.
// notice  a normal fact.
//
// Equal entries are merged: count is exact, examples are the first five.
function merged(found) {
  const list = kind => {
    const entries = new Map();
    for (const { reason, detail, example } of found.filter(x => x.kind === kind)) {
      const key = reason + '\n' + detail;
      let entry = entries.get(key);
      if (!entry) entries.set(key, entry = { reason, detail, count: 0, examples: [] });
      entry.count++;
      if (example !== undefined && entry.examples.length < 5) entry.examples.push(example);
    }
    return [...entries.values()];
  };
  return { alerts: list('alert'), notices: list('notice') };
}

// The single findings behind the merged lists of a history or a fold. They stay
// in memory: a report about some of the events counts again (see passOn).
const findings = new WeakMap();

function notes() {
  const found = [];
  // event goes along where the finding still counts after the event was
  // withdrawn. It stays in memory and is not shown. since is the record time
  // from which there was something to find.
  const note = (kind, reason, detail, example, event, since) => { found.push({ kind, reason, detail, example, event, since }); };
  // Gives a history or a fold its alerts and notices. What is wrong with an
  // event that a cutoff hides cannot make the state before it wrong.
  note.addTo = (state, visible = () => true) => {
    const kept = found.filter(({ kind, example, since }) => kind === 'notice' || example?.eventID === undefined || visible(example.eventID, since));
    findings.set(state, kept);
    return Object.assign(state, merged(kept));
  };
  return note;
}

const ignore = () => {};

// What a report about goods passes on. Everything else cannot change such an
// answer (own names, sensor values), or the report finds it by itself: a number
// that cannot be read, an unknown business step, input without these goods.
// near is true for an event that names something of the answer, false for any
// other event in use, and undefined for one that is hidden or was withdrawn.
const named = near => near && 'notice', asked = near => near && 'alert', asSaid = (near, path, { kind }) => near && kind;
// A name that may have been read wrong can hide any event that uses it. Not in
// a field that these reports do not go by: the number of an order counts only
// where the event is about the order.
const shortForm = (near, path, { type }) => near !== undefined && !/\.(?:sensorElementList|certificationInfo|sourceList|destinationList)\b/.test(path) &&
  (!/\.bizTransactionList\b/.test(path) || type() === 'TransactionEvent') && 'alert';
const GOODS = {
  UNREAD_FIELD: () => 'alert',
  // Names that such a context may define are refused or have an alert of their
  // own where they occur, so the address alone is a normal fact.
  CONTEXT_NOT_READ: () => 'notice',
  IDENTIFIER_PREFIX_NOT_READ: shortForm, IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT: shortForm, IDENTIFIER_LOOKS_THE_SAME: shortForm,
  // Two names that somebody may have typed for one thing. Both are told where they stand.
  IDENTIFIER_ALMOST_THE_SAME: asked,
  LOT_IN_LIST_OF_UNITS: asked, CONTAINER_WITHOUT_SERIAL: asked, UNIT_IN_LIST_OF_AMOUNTS: asSaid,
  DERIVED_EVENT_ID: named, EVENT_ID_FROM_SAME_CONTENT: named, DUPLICATE_EVENT: named, EVENT_IN_TWO_SPELLINGS: named, IDENTIFIER_PREFIX_EXPANDED: named,
  // An amount that is counted once and may have been there twice, or the other way round.
  EQUAL_EVENTS_WITHOUT_ID: asked, POSSIBLE_COPY_OF_EVENT: asSaid,
};
// A container, a process or the lot in master data is about all goods of its event.
const aboutGoods = (reason, path) => reason === 'IDENTIFIER_ALMOST_THE_SAME' && /(?:\]|\.epcClass)$/.test(path);
// Such events reach the same things, whether they are one or two. For a report
// that adds no amounts up that is a normal fact.
const NOTHING_ADDED_UP = { EQUAL_EVENTS_WITHOUT_ID: named, POSSIBLE_COPY_OF_EVENT: named };

// Reports have one entry per reason. Where the details differ, each example has its own.
const perReason = list => Object.values(Object.groupBy(list, x => x.reason)).map(all => (all.length === 1 ? all[0]
  : { reason: all[0].reason, count: all.reduce((n, x) => n + x.count, 0),
    examples: all.flatMap(({ detail, examples }) => examples.map(x => ({ detail, ...x }))).slice(0, 5) }));

/**
 * The findings of the reader that can matter to one report: { alerts, notices }.
 * near  (eventID, event, id) -> true, false or undefined, as above. event is there
 *       for a finding that counts although its event was withdrawn. id is there
 *       for one that is about these goods alone: others on the truck are no news
 * more  rules of this report: { REASON: (near, path, { kind, type }) => 'alert', 'notice' or nothing }
 *       kind is what the reader said, and type() is the type of the event
 */
function passOn(state, near, more = {}) {
  const rules = { ...GOODS, ...more };
  // A copy of a history has the merged lists only: past the examples nobody can
  // tell which events are meant, so they count as other events in use.
  const all = findings.get(state) || ['alert', 'notice'].flatMap(kind => (state[kind + 's'] || [])
    .flatMap(({ reason, detail, count = 1, examples = [] }) => Array.from({ length: count }, (_, i) => ({ kind, reason, detail, example: examples[i] }))));
  let types;
  const typeOf = eventID => (types ||= new Map((state.raw || state.effective || []).map(ev => [ev.eventID, ev.type]))).get(eventID);
  const { alerts, notices } = merged(all.map(({ kind, reason, detail, example, event }) => {
    const { eventID, path, id } = example || {}, close = eventID !== undefined ? near(eventID, event, aboutGoods(reason, path) ? id : undefined) : example ? undefined : false;
    return { reason, detail, example, kind: Object.hasOwn(rules, reason) && rules[reason](close, path, { kind, type: () => typeOf(eventID) }) };
  }));
  return { alerts: perReason(alerts), notices: perReason(notices) };
}

module.exports = { notes, ignore, passOn, NOTHING_ADDED_UP };
