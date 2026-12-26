'use strict';

// When two records are one event, what the answer says about it, and that an
// identifier with a prefix is the same thing as its full address. Every rule
// has a pair: the record that needs a word, and the healthy one beside it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const kit = name => require(path.join(__dirname, '..', 'kits', 'full', 'epcis', name));
const { history } = kit('history.cjs'), { foldState } = kit('fold.cjs'), { trace, lineageLeadTime } = kit('trace.cjs');
const { statusBasis } = kit('basis.cjs'), { blastRadius } = kit('blast.cjs'), { weightedBlastRadius, judge } = kit('lineage.cjs');
const { identifierRetirementChain } = kit('contracts.cjs'), { queryDocument } = kit('query.cjs'), { eventHash } = kit('hash.cjs'), { queryInFull } = kit('eventid.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', NS = 'https://example.com/vocab/', EXT = { ext: NS };
const LOT = 'https://id.gs1.org/01/09521000000001/10/L1', PART = 'https://id.gs1.org/01/09521000000025/10/F1';
const UNIT = 'https://id.gs1.org/01/09521234543213/21/A', PALLET = 'https://id.gs1.org/00/095201234567891235';
const id = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const doc = (eventList, ...maps) => ({ '@context': [CONTEXT, ...maps], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-26T00:00:00Z', epcisBody: { eventList } });
const event = (hour, more) => ({ type: 'ObjectEvent', eventTime: `2026-12-01T${String(hour).padStart(2, '0')}:00:00Z`, eventTimeZoneOffset: '+00:00',
  ...(more.type === 'TransformationEvent' ? {} : { action: 'OBSERVE' }), ...more });
const some = (epcClass, quantity) => ({ epcClass, quantity });
const reasons = list => list.map(x => x.reason + (x.count > 1 ? ' ' + x.count : ''));
const said = h => [reasons(h.alerts), reasons(h.notices).filter(x => !x.startsWith('DERIVED_EVENT_ID'))];
// What both readers say. They have to agree.
function read(...documents) {
  const h = history(documents);
  assert.deepEqual(said(foldState(documents)), said(h));
  return said(h);
}
const conflict = (...documents) => {
  const found = [history, foldState].map(f => { try { f(documents); return null; } catch (e) { return [e.code, e.path, e.reason]; } });
  assert.deepEqual(found[0], found[1]);
  return found[0];
};
const EQUAL = [['EQUAL_EVENTS_WITHOUT_ID'], []], ONCE = [[], ['DUPLICATE_EVENT']], SPELLED = [[], ['EVENT_IN_TWO_SPELLINGS']];

const made = event(8, { bizStep: 'receiving', quantityList: [some(LOT, 200)] });
const ship = event(10, { bizStep: 'shipping', quantityList: [some(LOT, 100)] });

test('two equal events without an ID in one document are a question when they carry an amount', () => {
  const twice = more => { const e = event(10, more); return read(doc([e, e])); };
  for (const more of [{ quantityList: [some(LOT, 100)] }, { quantityList: [{ epcClass: LOT }] },
    { type: 'AggregationEvent', action: 'ADD', parentID: PALLET, childQuantityList: [some(LOT, 5)] },
    { type: 'TransformationEvent', inputQuantityList: [some(LOT, 5)], outputEPCList: [UNIT] },
    { type: 'TransformationEvent', inputEPCList: [UNIT], outputQuantityList: [some(PART, 5)] }]) assert.deepEqual(twice(more), EQUAL, JSON.stringify(more));
  // A lot among single units has an alert of its own as well.
  for (const more of [{ epcList: [LOT] }, { type: 'AggregationEvent', parentID: PALLET, childEPCs: [LOT] },
    { type: 'TransformationEvent', inputEPCList: [LOT], outputEPCList: [UNIT] }, { type: 'TransformationEvent', inputEPCList: [UNIT], outputEPCList: [PART] }]) {
    assert.deepEqual(twice(more), [['LOT_IN_LIST_OF_UNITS 2', ...EQUAL[0]], []], JSON.stringify(more));
  }
  // One unit does one thing at a time.
  for (const more of [{ epcList: [UNIT] }, { epcList: [UNIT], quantityList: [] }, { type: 'AggregationEvent', parentID: PALLET, childEPCs: [UNIT] },
    { type: 'TransformationEvent', inputEPCList: [UNIT], outputEPCList: [UNIT + '2'] }]) assert.deepEqual(twice(more), ONCE, JSON.stringify(more));
  // The same event from two partners, or one that differs, is no question.
  assert.deepEqual(read(doc([made, ship]), doc([ship])), ONCE);
  assert.deepEqual(read(doc([ship, ship]), doc([ship])), [EQUAL[0], ONCE[1]]);
  assert.deepEqual(read(doc([ship, { ...ship, eventTime: '2026-12-01T10:00:01Z' }])), [[], []]);
  assert.deepEqual(read(doc([ship, ship].map((e, i) => ({ ...e, eventID: id(i) })))), [[], []]);
  // When it was recorded, and which certificate it names, does not tell two events apart.
  for (const [k, a, b] of [['recordTime', '2026-12-01T11:00:00Z', '2026-12-01T12:00:00Z'], ['certificationInfo', NS + 1, NS + 2]]) {
    assert.deepEqual(read(doc([{ ...ship, [k]: a }, { ...ship, [k]: b }])), EQUAL, k);
  }
  const [{ detail }] = history([doc([ship]), doc([{ ...ship, certificationInfo: NS + 1 }])]).notices.filter(x => x.reason === 'DUPLICATE_EVENT');
  assert.match(detail, /leaves out certificationInfo and comments/);
});

test('an event without an ID beside its copies that have one', () => {
  const named = n => ({ ...ship, eventID: id(n) }), FROM = 'EVENT_ID_FROM_SAME_CONTENT';
  assert.deepEqual(read(doc([named(1), ship])), [EQUAL[0], [FROM]]);
  assert.deepEqual(read(doc([named(1)]), doc([ship])), [[], [FROM, ...ONCE[1]]]);
  // It may be either of two, so it is counted beside them.
  const h = history([doc([named(1), named(2)]), doc([ship])]);
  assert.deepEqual([h.effective.length, said(h)], [3, EQUAL]);
  const units = event(10, { epcList: [UNIT] });
  assert.deepEqual(read(doc([{ ...units, eventID: id(1) }, { ...units, eventID: id(2) }]), doc([units])), [[], []]);
});

test('every report says that an amount may be missing, when it is about these goods', () => {
  const run = event(9, { type: 'TransformationEvent', inputQuantityList: [some(LOT, 5)], outputQuantityList: [some(PART, 5)] });
  const reports = (events, root = LOT) => { const d = [doc(events)]; return Object.fromEntries(Object.entries({ trace: trace(history(d), root), leadTime: lineageLeadTime(history(d), root),
    fold: trace(foldState(d, { eventTime: '2026-12-02T00:00:00Z' }), root), basis: statusBasis(d, { root }), blast: blastRadius(d, { root }), weighted: weightedBlastRadius(d, { root }), judgment: judge(d, { root }) })
    .map(([name, r]) => { assert.equal(r.reviewRequired, r.alerts.length > 0); return [name, r.alerts.some(x => x.reason === 'EQUAL_EVENTS_WITHOUT_ID')]; })); };
  const all = value => ({ trace: value, leadTime: value, fold: value, basis: value, blast: value, weighted: value, judgment: value });
  assert.deepEqual(reports([made, run, run]), all(true));
  assert.deepEqual(reports([made, run]), all(false));
  const other = event(9, { bizStep: 'shipping', quantityList: [some(LOT + 'X', 5)] });
  assert.deepEqual(reports([made, run, other, other]), all(false));
  // One of the two was declared wrong. The other one is gone from the answer as well.
  const gone = { ...ship, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'did_not_occur' } };
  const asked = (events, at) => trace(history([doc(events)]), LOT, at).alerts.some(x => x.reason === 'EQUAL_EVENTS_WITHOUT_ID');
  assert.deepEqual([asked([made, ship, ship, gone]), asked([made, ship, gone]), asked([made, ship, ship, gone], '2026-12-01T09:00:00Z')], [true, false, false]);
  assert.deepEqual([[ship, ship, gone], [ship, gone]].map(x => blastRadius([doc([made, run, ...x])], { root: LOT }).alerts.length), [1, 0]);
  assert.deepEqual(read(doc([ship, gone, gone])), ONCE);
});

const seen = event(10, { eventID: id(1), bizStep: 'shipping', disposition: 'in_transit', epcList: [UNIT, UNIT + '2'] });
const copies = (more, mapB = [], base = seen, mapA = []) => [doc([base], ...mapA), doc([{ ...base, ...more }], ...mapB)];

test('one eventID in two spellings is one event, and a different event is named with its field', () => {
  assert.deepEqual(read(...copies({})), [[], []]);
  for (const [field, more] of Object.entries({ eventTime: { eventTime: '2026-12-01T19:00:00.000+09:00' }, bizStep: { bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping' },
    epcList: { epcList: [UNIT + '2', 'urn:epc:id:sgtin:9521234.054321.A'] }, certificationInfo: { bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping', certificationInfo: NS + 1 }, sourceList: { sourceList: [] } })) {
    const h = history(copies(more));
    assert.deepEqual([h.raw.length, h.replayed, read(...copies(more))], [1, 1, SPELLED], field);
    assert.deepEqual(h.notices[0].examples, [{ document: 1, eventID: id(1), path: 'eventList[0]', field }]);
  }
  for (const [field, more] of Object.entries({ eventTime: { eventTime: '2026-12-01T10:00:00.001Z' }, bizStep: { bizStep: 'departing' }, epcList: { epcList: [UNIT] },
    disposition: { disposition: undefined }, readPoint: { readPoint: { id: NS + 'dock' } }, eventTimeZoneOffset: { eventTimeZoneOffset: '+09:00' } })) {
    const documents = JSON.parse(JSON.stringify(copies(more)));
    assert.deepEqual(conflict(...documents), ['Conflict', 'eventID', 'different content for the same ID ' + id(1) + ': ' + field +
      ' is not the same. If these are two events, give one of them another eventID'], field);
  }
});

test('the spelling of own names does not matter either, also in an event that cannot be hashed', () => {
  const own = { exa: NS };
  for (const name of ['shift', 'stepList']) { // no hash is agreed for a name that ends in List
    const [a, b, c] = [{ ['ext:' + name]: ['01'] }, { ['exa:' + name]: ['01'] }, { ['exa:' + name]: ['02'] }].map(more => ({ ...seen, ...more }));
    assert.deepEqual(read(doc([a], EXT), doc([b], own)), SPELLED, name);
    assert.deepEqual(read(doc([a], EXT), doc([{ ...b, eventTime: '2026-12-01T19:00:00+09:00' }], own)), SPELLED, name);
    assert.match(conflict(doc([a], EXT), doc([c], own))[2], new RegExp('ext:' + name + ' is not the same'));
    const without = ({ eventID, ...e }) => e;
    assert.deepEqual(read(doc([without(a)], EXT), doc([without(b)], own)), ONCE, name);
    assert.deepEqual(read(doc([without(a)], EXT), doc([without(c)], own)), [[], []], name);
    assert.deepEqual(read(doc([a], EXT), doc([{ ...a, 'rdfs:comment': 'seen twice' }], EXT)), SPELLED, name);
  }
  const term = more => ({ ...seen, bizStep: more });
  assert.deepEqual(read(doc([term('ext:handover')], EXT), doc([term(NS + 'handover')])), SPELLED);
  assert.equal(conflict(doc([term('ext:handover')], EXT), doc([term(NS + 'handing')]))[0], 'Conflict');
  // GS1 itself writes the address of its master data in two ways.
  const lot = { ...seen, action: 'ADD', ilmd: { 'cbvmda:lotNumber': 'L1' } };
  assert.deepEqual(read(doc([lot]), doc([lot], { cbvmda: 'urn:epcglobal:cbv:mda:' }), doc([{ ...lot, ilmd: { 'urn:epcglobal:cbv:mda:lotNumber': 'L1' } }])), SPELLED);
});

test('a declaration is the same when its time, its reason and its replacements are', () => {
  const wrong = more => ({ ...seen, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'incorrect_data', correctiveEventIDs: [id(2), id(3)], ...more } });
  const others = [2, 3].map(n => ({ ...seen, eventID: id(n) })), both = more => [doc([seen, ...others, wrong()]), doc([wrong(more)])];
  assert.deepEqual(read(...both()), [[], []]);
  for (const more of [{ declarationTime: '2026-12-02T09:00:00+09:00' }, { reason: 'https://ref.gs1.org/cbv/ER-incorrect_data' }, { correctiveEventIDs: [id(3), id(2)] },
    { correctiveEventIDs: [id(3), id(2), id(3)] }]) assert.deepEqual(read(...both(more)).at(1).filter(x => x !== 'REPEATED_MEMBER'), SPELLED[1], JSON.stringify(more));
  for (const more of [{ declarationTime: '2026-12-02T00:00:01Z' }, { reason: 'did_not_occur' }, { correctiveEventIDs: [id(3)] }, { correctiveEventIDs: undefined }]) {
    const [code, where, reason] = conflict(...JSON.parse(JSON.stringify(both(more))));
    assert.deepEqual([code, where, /^cannot replace a declaration\. Two of them for urn:uuid:0{8}-/.test(reason)], ['Conflict', 'errorDeclaration', true], JSON.stringify(more));
  }
});

test('copies of one event are known since the first of them was recorded', () => {
  const [early, late, cutoff] = ['01', '03', '02'].map(day => `2026-12-${day}T12:00:00Z`);
  const effective = events => foldState(events.map(e => doc([e])), { recordTime: cutoff }).effective.length;
  const copy = recordTime => ({ ...seen, ...(recordTime && { recordTime }) });
  for (const [times, known] of [[[early, late], 1], [[late, early], 1], [[late, late], 0], [[undefined, early], 1], [[early, undefined], 1], [[undefined, late], 0], [[undefined, undefined], 0]]) {
    assert.equal(effective(times.map(copy)), known, times.join(' '));
  }
  const wrong = recordTime => ({ ...copy(recordTime), errorDeclaration: { declarationTime: early, reason: 'did_not_occur' } });
  for (const [times, left] of [[[early, late], 0], [[late, early], 0], [[late, late], 1]]) assert.equal(effective([copy(early), ...times.map(wrong)]), left, times.join(' '));
});

// The same plant with short names, with full ones, and in two documents with another prefix each.
const plant = (...names) => [event(8, { type: 'TransformationEvent', eventID: id(1), inputEPCList: [names[0] + 'steel'], outputEPCList: [names[0] + 'pump'], transformationID: names[0] + 'run' }),
  event(9, { eventID: id(2), bizStep: 'shipping', epcList: [names.at(-1) + 'pump'], readPoint: { id: names.at(-1) + 'dock' } })];
const SPELLINGS = { short: [doc(plant('ext:'), EXT)], full: [doc(plant(NS), EXT)], mixed: (([a, b]) => [doc([a], EXT), doc([b], { exa: NS })])(plant('ext:', 'exa:')) };

test('an identifier with a prefix is its full address in every report', () => {
  const answers = (documents, root) => {
    const t = trace(history(documents), root), lead = lineageLeadTime(history(documents), root), basis = statusBasis(documents, { root });
    return [t.root, t.shipped, t.alerts, t.shipments[0].readPoint, lead.criticalPath, basis.root, basis.alerts,
      ...[blastRadius, weightedBlastRadius].map(f => f(documents, { root })).map(r => [r.root, r.affected.map(x => x.id), r.alerts])];
  };
  const full = answers(SPELLINGS.full, NS + 'steel');
  assert.deepEqual([full[1], full[2]], [[NS + 'pump'], []]);
  for (const [name, documents] of Object.entries(SPELLINGS)) for (const root of ['ext:steel', NS + 'steel']) assert.deepEqual(answers(documents, root), full, name + ' ' + root);
  // The answer says which address it took the root for, and the reader that it read one.
  assert.deepEqual(trace(history(SPELLINGS.full), 'ext:steel').aliases, [{ from: 'ext:steel', to: NS + 'steel' }]);
  assert.deepEqual(trace(history(SPELLINGS.full), 'acme:steel').alerts.map(x => x.reason), ['ROOT_NOT_OBSERVED']);
  assert.deepEqual(['short', 'mixed', 'full'].map(k => history(SPELLINGS[k]).notices.map(x => [x.reason, x.count])), [[['IDENTIFIER_PREFIX_EXPANDED', 5]], [['IDENTIFIER_PREFIX_EXPANDED', 5]], []]);
  // A prefix to leave out, in either spelling.
  for (const exclude of ['ext:pu', NS + 'pu']) assert.deepEqual(blastRadius(SPELLINGS.short, { root: 'ext:steel', exclude: [exclude] }).affected, []);
  assert.throws(() => blastRadius(SPELLINGS.short, { root: NS + 'steel', exclude: ['ext:st'] }), /excluded from the census/);
});

test('an event goes out as its author wrote it', () => {
  for (const documents of Object.values(SPELLINGS)) {
    const h = history(documents);
    assert.deepEqual(queryDocument(h.context, h.raw).epcisBody.queryResults.resultsBody.eventList, documents.flatMap(d => d.epcisBody.eventList));
  }
  // The hash covers the text of the author. The reference implementation prints the same two IDs.
  const [, short] = plant('ext:'), [, full] = plant(NS);
  assert.notEqual(eventHash(short, EXT).eventID, eventHash(full, EXT).eventID);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-same-event-'));
  try {
    const save = (name, value) => { const file = path.join(dir, name + '.json'); fs.writeFileSync(file, JSON.stringify(value)); return file; };
    const run = (...args) => { const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...args], { encoding: 'utf8', windowsHide: true }); return JSON.parse(r.stdout); };
    const { eventID, ...unnamed } = short, files = ['--file', save('a', SPELLINGS.short[0]), '--file', save('b', doc([{ ...unnamed, eventTime: '2026-12-01T12:00:00Z' }], EXT))];
    // A query finds the short and the full spelling, whichever it asks for.
    for (const pump of ['ext:pump', NS + 'pump']) {
      for (const [k, more] of [['q', []], ['d', ['--disclosure']]]) {
        const found = run('query', ...files, '--where', save(k, { MATCH_epc: [pump] }), ...more).epcisBody.queryResults.resultsBody.eventList;
        assert.deepEqual(found, [short, { ...unnamed, eventTime: '2026-12-01T12:00:00Z' }]);
      }
    }
    assert.deepEqual(run('query', ...files, '--where', save('none', { MATCH_epc: ['ext:other'] })).epcisBody.queryResults.resultsBody.eventList, []);
    const folded = run('fold', ...files).effective;
    assert.deepEqual([folded[1], folded[2].epcList, /^urn:epcis-cbv:event-hash:/.test(folded[2].eventID)], [short, ['ext:pump'], true]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a query that is none reaches the check of the query as it is', () => {
  const { context } = history(SPELLINGS.short), query = { MATCH_epc: ['ext:pump'], EQ_bizStep: ['ext:pump'], GE_eventTime: 'ext:pump' };
  for (const none of [null, ['ext:pump'], 'ext:pump', 1]) assert.equal(queryInFull(none, { context }), none);
  assert.deepEqual(queryInFull(query, { context }), { ...query, MATCH_epc: [NS + 'pump'] });
  assert.equal(queryInFull(query, history(SPELLINGS.full.map(d => ({ ...d, '@context': [CONTEXT] })))), query);
});

test('an eventID with a prefix is followed through its corrections', () => {
  const [, right] = plant(NS), wrong = { ...right, eventID: 'ext:e1', errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', correctiveEventIDs: ['ext:e2'] } };
  const documents = [doc([{ ...right, eventID: 'ext:e1' }, wrong], EXT), doc([{ ...right, eventID: NS + 'e2' }])];
  const h = history(documents);
  assert.deepEqual([h.effective.map(e => e.eventID), h.unresolved, foldState(documents).unresolved], [[NS + 'e2'], [], []]);
  for (const eventID of ['ext:e1', NS + 'e1']) assert.equal(identifierRetirementChain({ eventID }, { documents }).terminal.value, NS + 'e2');
});
