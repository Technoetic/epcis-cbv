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
const { statusBasis } = kit('basis.cjs'), { blastRadius } = kit('blast.cjs'), { weightedBlastRadius, judge, checkJudgment } = kit('lineage.cjs');
const { identifierRetirementChain, sensorTraceAnomaly } = kit('contracts.cjs'), { queryDocument } = kit('query.cjs'), { eventHash } = kit('hash.cjs'), { queryInFull } = kit('eventid.cjs');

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

// What a derived ID does not tell apart, by the field that the question names: a
// text that is read as a number, a certificate, a comment, and what a web address
// has beside the key of the goods.
const UNSEEN = {
  'ext:pallet': ['01', '1'].map(n => ({ 'ext:pallet': n })),
  'ext:boxes': ['01', '1'].map(n => ({ 'ext:boxes': [{ 'ext:n': 'A' }, { 'ext:n': n }] })),
  'ext:crate': ['left', 'right'].map(x => ({ 'ext:crate': { 'ext:n': 'A', 'rdfs:comment': { '@value': x, '@language': 'en' } } })),
  'ext:from': [LOT + '?17=271231', ' ' + LOT + '?17=280131'].map(x => ({ 'ext:from': x })),
  readPoint: ['07', '7'].map(n => ({ readPoint: { id: NS + 'dock', 'ext:door': n } })),
  certificationInfo: ['c2', 'c3'].map(x => ({ certificationInfo: [NS + 'c1', NS + x] })),
  'rdfs:comment': ['first load', 'second load'].map(x => ({ 'rdfs:comment': x })),
  quantityList: ['271231', '280131'].map(date => ({ quantityList: [some(LOT + '?17=' + date, 100)] })),
};
const apart = (...events) => events.map(e => doc([e], EXT)), pallet = (n, more) => ({ ...ship, 'ext:pallet': n, ...more });

test('two amounts that differ only in what a derived ID does not tell apart are a question in two documents, too', () => {
  for (const [field, two] of Object.entries(UNSEEN)) for (const [a, b] of [two, two.toReversed()].map(x => x.map(more => ({ ...ship, ...more })))) {
    const h = history(apart(a, b)), named = e => ({ eventID: id(1), ...e }), FROM = 'EVENT_ID_FROM_SAME_CONTENT';
    assert.deepEqual([h.raw.length, h.replayed, read(...apart(a, b)), read(doc([a, b], EXT))], [1, 1, EQUAL, EQUAL], field);
    assert.deepEqual(h.alerts[0].examples, [{ document: 1, eventID: h.raw[0].eventID, path: 'eventList[0]', field }]);
    for (const documents of [apart(named(a), b), apart(a, named(b))]) assert.deepEqual(read(...documents), [EQUAL[0], [FROM]], field);
    // One ID is one event, and one unit does one thing at a time.
    assert.deepEqual(read(...apart(named(a), named(b))), SPELLED, field);
    if (field !== 'quantityList') assert.deepEqual(read(...apart(...[a, b].map(e => ({ ...e, quantityList: [], epcList: [UNIT] })))), ONCE, field);
  }
});

test('a date and a remark go with the amount or the pallet that they stand beside', () => {
  const load = (...list) => ({ ...ship, quantityList: list.map(([date, n]) => some(LOT + '?17=' + date, n)) }), [DEC, JAN] = ['271231', '280131'];
  const wet = (...list) => ({ ...ship, 'ext:pallets': list.map(x => ({ 'ext:boxes': 10, 'rdfs:comment': x })) });
  for (const [name, a, b, field] of [
    ['60 and 40 are not 40 and 60', load([DEC, 60], [JAN, 40]), load([DEC, 40], [JAN, 60]), 'quantityList'],
    ['two full pallets of one date and one of the other', load([DEC, 100], [DEC, 100], [JAN, 100]), load([DEC, 100], [JAN, 100], [JAN, 100]), 'quantityList'],
    ['two wet pallets and a dry one', wet('wet', 'wet', 'dry'), wet('wet', 'dry', 'dry'), 'ext:pallets'],
  ]) for (const list of [[a, b], [b, a]]) {
    assert.deepEqual([read(...apart(...list))[0], history(apart(...list)).alerts[0].examples[0].field], [EQUAL[0], field], name);
  }
  for (const list of [[load([DEC, 60], [JAN, 40]), load([JAN, 40], [DEC, 60])], [wet('wet', 'dry'), wet('dry', 'wet')]]) assert.deepEqual(read(...apart(...list))[0], []);
});

test('a copy that lost something on its way, or has it in another spelling, is no question', () => {
  // The hash leaves these out, and a partner may pass the event on without them.
  for (const field of ['certificationInfo', 'rdfs:comment', 'quantityList']) for (const more of UNSEEN[field]) {
    for (const list of [[{ ...ship, ...more }, ship], [ship, { ...ship, ...more }]]) assert.deepEqual(read(...apart(...list)), ONCE, field);
  }
  // It covers a field of one's own. With and without it there are two events, and their amounts are asked about.
  assert.deepEqual(read(...apart(pallet('01'), ship)), [['POSSIBLE_COPY_OF_EVENT'], []]);
  const at = url => ({ quantityList: [some(url, 100)] }), born = { ...ship, action: 'ADD', ilmd: { 'cbvmda:countryOfOrigin': 'KR', 'ext:line': '01' } };
  for (const [name, a, b, map = EXT] of [
    ['nothing', {}, {}],
    ['goods as URN', {}, at('urn:epc:class:lgtin:9521000.000000.L1')],
    ['a lot with a bracket, which has no agreed hash', at(LOT + '%281%29'), at('urn:epc:class:lgtin:9521000.000000.L1(1)')],
    ['the domain of a company', at(LOT + '?17=271231&11=261201'), at('https://shop.example.com/01/09521000000001/10/L1?11=261201&17=271231')],
    ['one instant', {}, { eventTime: '2026-12-01T19:00:00.000+09:00' }],
    ['a term in full', {}, { bizStep: 'https://ref.gs1.org/cbv/BizStep-shipping' }],
    ['the order of a list', { 'ext:pallet': ['01', '2'] }, { 'ext:pallet': ['2', '01'] }],
    ['a number and its text', { 'ext:pallet': 1 }, { 'ext:pallet': '1' }],
    ['a list of one', { 'ext:pallet': '01' }, { 'ext:pallet': [' 01'] }],
    ['a space beside an address', { 'ext:from': LOT + '?17=271231' }, { 'ext:from': ' ' + LOT + '?17=271231' }],
    ['another prefix', { 'ext:pallet': '01' }, { 'exa:pallet': '01' }, { exa: NS }],
    ['the other address of GS1', born, born, { ...EXT, cbvmda: 'urn:epcglobal:cbv:mda:' }],
    ['certificates in another order', { certificationInfo: [NS + 'c1', NS + 'c2'] }, { certificationInfo: [NS + 'c2', NS + 'c1'] }],
    ['comments in another order', { 'rdfs:comment': ['a', 'b'] }, { 'rdfs:comment': ['b', 'a '] }],
    ['a comment that became null', { 'rdfs:comment': 'a' }, { 'rdfs:comment': null }],
    ['the line ends of another system', { 'rdfs:comment': 'a\r\nb' }, { 'rdfs:comment': 'a\nb' }],
    ['a comment with its language', { 'rdfs:comment': { '@value': 'a', '@language': 'en' } }, { 'rdfs:comment': 'a' }],
    ['letters that a Mac takes apart', { 'rdfs:comment': '습기' }, { 'rdfs:comment': '습기'.normalize('NFD') }],
    ['the time of recording', { recordTime: '2026-12-01T11:00:00Z' }, { recordTime: '2026-12-01T12:00:00Z' }],
  ]) {
    const [one, other] = [doc([{ ...ship, ...a }], EXT), doc([{ ...ship, ...b }], map)];
    for (const documents of [[one, other], [other, one]]) assert.deepEqual(read(...documents), ONCE, name);
  }
});

test('a copy that repeats one from another document brings up no new question', () => {
  const pallets = (...list) => read(...apart(...list.map(n => pallet(n))));
  for (const list of [['01', '1', '01'], ['01', '01', '1'], ['1', '01', '01']]) assert.deepEqual(pallets(...list), [EQUAL[0], ONCE[1]], list.join());
  assert.deepEqual([pallets('01', '1', '1.0'), pallets('1', '1', '1')], [[[EQUAL[0][0] + ' 2'], []], [[], ['DUPLICATE_EVENT 2']]]);
  // Two in one document are a question of their own.
  assert.deepEqual(read(...apart(pallet('01')), doc([pallet('1'), pallet('1')], EXT)), [[EQUAL[0][0], EQUAL[0][0]], []]);
  // A copy that lost its comment agrees with both of the others.
  const [first, second] = UNSEEN['rdfs:comment'].map(more => ({ ...ship, ...more }));
  for (const list of [[first, ship, second], [ship, first, second], [first, second, ship]]) assert.deepEqual(read(...apart(...list)), [EQUAL[0], ONCE[1]]);
  // An ID in two spellings is one event, and its copy without an ID is one of the two.
  const named = n => pallet(n, { eventID: id(1) }), JOINED = ['EVENT_ID_FROM_SAME_CONTENT', ...SPELLED[1]];
  assert.deepEqual(read(...apart(named('01'), named('1'), pallet('1'))), [[], [...JOINED, ...ONCE[1]]]);
  assert.deepEqual(read(...apart(named('01'), named('1'), pallet('1.0'))), [EQUAL[0], JOINED]);
  // What a declaration withdraws is found by its content as before.
  const wrong = n => pallet(n, { errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'did_not_occur' } });
  for (const n of ['01', '1']) assert.deepEqual([history(apart(pallet('01'), wrong(n))).effective, read(...apart(pallet('01'), wrong(n)))], [[], [[], []]], n);
});

// How each report passes a reason on: as an alert, as a notice, or not at all.
const reports = (reason, documents, root = LOT) => Object.fromEntries(Object.entries({ trace: trace(history(documents), root), leadTime: lineageLeadTime(history(documents), root),
  fold: trace(foldState(documents, { eventTime: '2026-12-02T00:00:00Z' }), root), basis: statusBasis(documents, { root }), blast: blastRadius(documents, { root }),
  weighted: weightedBlastRadius(documents, { root }), judgment: judge(documents, { root }) }).map(([name, r]) => {
  assert.equal(r.reviewRequired, r.alerts.length > 0);
  return [name, ['alerts', 'notices'].find(list => r[list]?.some(x => x.reason === reason)) ?? null];
}));
const all = (value, unlessAdded = value) => ({ trace: value, leadTime: unlessAdded, fold: value, basis: value, blast: unlessAdded, weighted: value, judgment: value });

test('every report that adds amounts up says that one may be missing, when it is about these goods', () => {
  const run = event(9, { type: 'TransformationEvent', inputQuantityList: [some(LOT, 5)], outputQuantityList: [some(PART, 5)] });
  const equal = events => reports('EQUAL_EVENTS_WITHOUT_ID', [doc(events)]);
  assert.deepEqual(equal([made, run, run]), all('alerts', 'notices'));
  assert.deepEqual(equal([made, run]), all(null));
  const other = event(9, { bizStep: 'shipping', quantityList: [some(LOT + 'X', 5)] });
  assert.deepEqual(equal([made, run, other, other]), all(null));
  // The same in two documents, when the two say something else.
  const twice = n => reports('EQUAL_EVENTS_WITHOUT_ID', [doc([made, { ...run, 'ext:batch': '01' }], EXT), doc([{ ...run, 'ext:batch': n }], EXT)]);
  assert.deepEqual([twice('1'), twice('01')], [all('alerts', 'notices'), all(null)]);
  // One of the two was declared wrong. The other one is gone from the answer as well.
  const gone = { ...ship, errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'did_not_occur' } };
  const asked = (events, at) => trace(history([doc(events)]), LOT, at).alerts.some(x => x.reason === 'EQUAL_EVENTS_WITHOUT_ID');
  assert.deepEqual([asked([made, ship, ship, gone]), asked([made, ship, gone]), asked([made, ship, ship, gone], '2026-12-01T09:00:00Z')], [true, false, false]);
  assert.deepEqual([[ship, ship, gone], [ship, gone]].map(x => equal([made, run, ...x]).blast), ['notices', null]);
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

// The Event Hash names a unit by its serial number alone and reads lot 01 as lot 1.
const ITEM = 'https://id.gs1.org/01/09521234543213', inLot = (lot, serial) => `${ITEM}/10/${lot}/21/${serial}`;
const birth = (serial, more) => event(8, { eventID: id(serial === 'A' ? 1 : 2), action: 'ADD', bizStep: 'commissioning', epcList: [ITEM + '/21/' + serial], ...more });
const FULL = birth('A', { epcList: [inLot('L1', 'A')] }), NUMBER = lot => birth('A', { ilmd: { 'cbvmda:lotNumber': lot } }), unnamed = ({ eventID, ...e }) => e;
const both = event(9, { eventID: id(3), bizStep: 'shipping', epcList: [UNIT, ITEM + '/21/B'] });

test('a unit keeps the lot that only one copy of an event names', () => {
  const neighbour = birth('B', { epcList: [inLot('L1', 'B')] }), LONG = birth('A', { ilmd: { 'urn:epcglobal:cbv:mda:lotNumber': 'L1' } });
  const answers = documents => [...[history, foldState].map(f => trace(f(documents), ITEM + '/10/L1')), statusBasis(documents, { root: ITEM + '/10/L1' })].map(r => [r.shipped || r.root, r.alerts])
    .concat([blastRadius, weightedBlastRadius].map(f => f(documents, { root: ITEM + '/10/L1' })).map(r => [r.affected.map(x => x.id), r.alerts]));
  const alone = answers([doc([FULL, neighbour, both])]);
  assert.deepEqual(alone[0], [[UNIT, ITEM + '/21/B'], []]);
  for (const [one, other] of [[birth('A'), FULL], [FULL, birth('A')], [LONG, NUMBER('L1')]]) {
    assert.deepEqual(answers([doc([one, neighbour, both]), doc([other])]), alone);
    assert.deepEqual(answers([doc([one, neighbour, both]), doc([unnamed(other)])]), alone);
    assert.deepEqual(answers([doc([unnamed(one), neighbour, both]), doc([unnamed(other)])]), alone);
  }
  // The event goes out with the lot as well, so the next reader finds it.
  assert.deepEqual(queryDocument([CONTEXT], history([doc([birth('A')]), doc([FULL])]).raw).epcisBody.queryResults.resultsBody.eventList, [FULL]);
  assert.deepEqual(history([doc([birth('B')]), doc([birth('B')])]).raw, [birth('B')]);
});

test('two copies of one event that name different lots are a conflict', () => {
  const refused = (...documents) => { const [code, where, reason] = conflict(...documents); return [code, where, /one copy names lot (\S+) and the other lot (\S+)\. If/.exec(reason).slice(1).map(x => x.replace(ITEM + '/10/', ''))]; };
  for (const [one, other, lots] of [[FULL, birth('A', { epcList: [inLot('L2', 'A')] }), ['L1', 'L2']], [NUMBER('01'), NUMBER('1'), ['01', '1']], [NUMBER('1'), NUMBER('01'), ['1', '01']]]) {
    assert.deepEqual(refused(doc([one]), doc([other])), ['Conflict', 'eventID', lots]);
    assert.deepEqual(refused(doc([one]), doc([birth('A')].filter(() => one === FULL)), doc([other])), ['Conflict', 'eventID', lots]);
    assert.deepEqual(refused(doc([unnamed(one), unnamed(other)])), ['Conflict', 'eventID', lots]);
  }
  // The same lot twice, another unit, and a lot in more than one field are fine.
  assert.deepEqual(read(doc([FULL]), doc([FULL])), [[], []]);
  assert.deepEqual(read(doc([FULL]), doc([birth('B', { epcList: [inLot('L2', 'B')] })])), [[], []]);
  const twice = name => birth('A', { ilmd: { [name]: '1', 'ext:lotNumber': '2' } });
  for (const names of [['cbvmda:lotNumber', 'urn:epcglobal:cbv:mda:lotNumber'], ['urn:epcglobal:cbv:mda:lotNumber', 'cbvmda:lotNumber']]) {
    assert.deepEqual(read(...names.map(name => doc([twice(name)], EXT))), SPELLED);
  }
});

test('an ID in capitals is the same ID, for a UUID and for a hash', () => {
  const uuid = 'urn:uuid:0abcdef0-0000-4000-8000-00000000abcd', hash = 'ni:///sha-256;' + 'ab'.repeat(32) + '?ver=CBV2.0', high = x => x.replace(/ab[^?]*/, y => y.toUpperCase());
  const shipped = (...documents) => { const t = trace(history(documents), LOT); return [t.lots[0].shipped.map(x => x.quantity), t.alerts, t.notices.map(x => x.reason).filter(x => x !== 'NOT_SEEN_LEAVING')]; };
  const all = { ...made, eventID: id(9) }, less = { ...ship, quantityList: [some(LOT, 40)] };
  for (const name of [uuid, hash]) {
    const one = { ...ship, eventID: name }, gone = { ...one, eventID: high(name), errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', reason: 'incorrect_data', correctiveEventIDs: ['urn:uuid:0ABCDEF0-0000-4000-8000-00000000ABCE'] } };
    assert.deepEqual(shipped(doc([all, one]), doc([{ ...one, eventID: high(name) }])), [[100], [], ['EVENT_IN_TWO_SPELLINGS']]);
    assert.deepEqual(shipped(doc([all, one]), doc([gone, { ...less, eventID: 'urn:uuid:0abcdef0-0000-4000-8000-00000000abce' }])), [[40], [], []]);
    const usual = { ...gone, eventID: name }, right = { ...less, eventID: 'urn:uuid:0abcdef0-0000-4000-8000-00000000abce' };
    for (const documents of [[doc([all, one, usual, right])], [doc([all, one]), doc([usual]), doc([right])]]) assert.deepEqual(shipped(...documents), [[40], [], []]);
    assert.deepEqual(conflict(doc([one]), doc([{ ...less, eventID: high(name) }])).slice(0, 2), ['Conflict', 'eventID']);
  }
  // Nobody knows that of another address.
  assert.deepEqual(shipped(doc([all, { ...ship, eventID: NS + 'a' }]), doc([{ ...ship, eventID: NS + 'A' }])), [[200], [], []]);
});

test('an event without an ID matches its copy when only the digits after the millisecond differ', () => {
  const at = (eventTime, more) => ({ ...ship, eventTime, ...more }), FROM = 'EVENT_ID_FROM_SAME_CONTENT';
  for (const fine of ['2026-12-01T10:00:00.123456Z', '2026-12-01T10:00:00.1225Z']) {
    assert.deepEqual(read(doc([at(fine, { eventID: id(1) })]), doc([at('2026-12-01T10:00:00.123Z')])), [[], [FROM, ...ONCE[1]]], fine);
  }
  assert.deepEqual(read(doc([at('2026-12-01T10:00:00.1235Z', { eventID: id(1) })]), doc([at('2026-12-01T10:00:00.123Z')])), [[], []]);
});

test('a question about two copies comes up when the second one was recorded', () => {
  const [early, cutoff, late] = ['01', '02', '03'].map(day => `2026-12-${day}T12:00:00Z`), asked = times => foldState([doc([made, ...times.map(recordTime => ({ ...ship, ...(recordTime && { recordTime }) }))])],
    { recordTime: cutoff }).alerts.map(x => [x.reason, x.count]);
  for (const times of [[early, late], [late, early], [late, late], [early]]) assert.deepEqual(asked(times), [], times.join());
  for (const times of [[early, early], [early, cutoff], [early, late, early], [late, early, early], [early, undefined], [undefined, early]]) assert.deepEqual(asked(times), [[EQUAL[0][0], 1]], times.join());
  // The same in documents of their own. The third copy repeats the first one, or says a third thing.
  const askedApart = (times, third = '01') => foldState(apart(...times.map((recordTime, i) => pallet(['01', '1', third][i], recordTime && { recordTime }))), { recordTime: cutoff }).alerts.map(x => [x.reason, x.count]);
  for (const times of [[early, late], [late, early], [late, late], [early], [early, late, early]]) assert.deepEqual(askedApart(times), [], times.join());
  for (const times of [[early, early], [early, cutoff], [late, early, early], [early, early, late], [early, undefined], [undefined, early]]) assert.deepEqual(askedApart(times), [[EQUAL[0][0], 1]], times.join());
  for (const times of [[early, early, late], [early, late, early], [late, early, early]]) assert.deepEqual(askedApart(times, '1.0'), [[EQUAL[0][0], 1]], times.join());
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

test('a judgment about a root with a prefix can be made and checked again', () => {
  const judgment = judge(SPELLINGS.short, { root: 'ext:steel' }), checks = documents => new Set(Object.values(checkJudgment(judgment, { documents }).checks));
  assert.deepEqual([judgment.lineage.counts.affected, judge(SPELLINGS.full, { root: 'ext:steel' }).lineage.counts], [1, judgment.lineage.counts]);
  assert.deepEqual([[...checks(SPELLINGS.short)], checks([doc(plant('ext:').slice(0, 1), EXT)]).has('changed')], [['match'], true]);
});

test('a prefix that only another document declares is read, and somebody is asked', () => {
  const [run, out] = plant('ext:'), FROM = 'IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT', desk = event(10, { eventID: id(8), epcList: ['ext:desk'] });
  const answers = documents => [trace(history(documents), 'ext:steel'), trace(foldState(documents), 'ext:steel'), statusBasis(documents, { root: 'ext:steel' }), blastRadius(documents, { root: 'ext:steel' })];
  for (const documents of [[doc([run], EXT), doc([out])], [doc([out]), doc([run], EXT)], [doc([desk], EXT), doc([run, out])]]) {
    const [t, f, ...more] = answers(documents);
    assert.deepEqual([t.shipped, f.shipped, more[1].affected.map(x => x.id)], [[NS + 'pump'], [NS + 'pump'], [NS + 'pump']]);
    for (const r of [t, f, ...more]) assert.deepEqual([r.alerts.map(x => x.reason), r.reviewRequired], [[FROM], true]);
  }
  const { alerts: [{ count, examples }] } = history([doc([run], EXT), doc([out])]);
  assert.deepEqual([count, examples], [2, ['epcList', 'readPoint'].map(field => ({ document: 1, eventID: id(2), path: 'eventList[0].' + field }))]);
  // A wrong address makes an event look far away from the goods, so each one in use counts.
  assert.deepEqual(answers([doc([run, out], EXT), doc([desk])]).flatMap(r => r.alerts.map(x => x.reason)), [FROM, FROM, FROM, FROM]);
  // Declared prefixes, and one text in all documents, are no question.
  assert.deepEqual(answers([doc([run], EXT), doc([out], EXT)]).flatMap(r => r.alerts), []);
  assert.deepEqual([trace(history([doc([run]), doc([out])]), 'ext:steel').shipped, read(doc([run]), doc([out]))], [['ext:pump'], [[], []]]);
  // Events that name an ID, and readings of a device, are asked about in the reports that go by them.
  const wrong = { ...out, eventID: 'ext:e1', errorDeclaration: { declarationTime: '2026-12-02T00:00:00Z', correctiveEventIDs: [id(8)] } };
  const chain = (eventID, event) => identifierRetirementChain({ eventID }, { documents: [doc([desk], EXT), doc([event])] }).alerts?.map(x => x.reason).filter(x => x === FROM) ?? [];
  assert.deepEqual([chain('ext:e1', wrong), chain(id(2), out)], [[FROM], []]);
  const warm = event(11, { eventID: id(7), bizStep: 'storing', epcList: [UNIT], sensorElementList: [{ sensorMetadata: { deviceID: 'ext:probe' }, sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }] });
  const asked = documents => sensorTraceAnomaly(documents, {}).alerts.some(x => x.reason === FROM);
  assert.deepEqual([asked([doc([desk], EXT), doc([warm])]), asked([doc([desk], EXT), doc([warm], EXT)])], [true, false]);
  assert.deepEqual(trace(history([doc([desk], EXT), doc([warm])]), UNIT).alerts, []);
});

test('what is wrong inside an event is told when its ID has a prefix, too', () => {
  const slip = eventID => trace(history([doc([made, event(9, { eventID, bizStep: 'shipping', epcList: [LOT] })], EXT)]), LOT).alerts.map(x => x.reason);
  for (const eventID of ['ext:e1', NS + 'e1', id(1)]) assert.deepEqual(slip(eventID), ['LOT_IN_LIST_OF_UNITS'], eventID);
  const { notices: [{ examples }] } = history([doc([{ ...seen, eventID: 'ext:e1' }], EXT)]);
  assert.deepEqual(examples, [{ eventID: NS + 'e1', path: 'eventList[0].eventID' }]);
});

test('the digest of a state is made of the events as they go out', () => {
  const { createHash } = require('node:crypto'), events = [{ ...plant('ext:')[0], eventID: 'ext:e1' }, plant('ext:')[1]];
  const { effective, bitemporal } = foldState([doc(events, EXT)]);
  assert.deepEqual([bitemporal.effectiveEventIDs, bitemporal.stateDigest], [['ext:e1', id(2)], 'sha256:' + createHash('sha256').update('ext:e1\n' + id(2)).digest('hex')]);
  assert.equal(effective[0].eventID, NS + 'e1');
  // Fixed since 0.15.0, for a text with a prefix and for one without.
  const digest = names => foldState([doc(plant(names), EXT)], { contentKeyOrder: true }).bitemporal.stateDigest.slice(0, 15);
  assert.deepEqual([digest('ext:'), digest(NS)], ['sha256:7776f474', 'sha256:9dd88f3f']);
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
