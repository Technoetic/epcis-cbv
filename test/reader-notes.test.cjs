'use strict';

// What the reader of the documents notices has to reach the report that a
// person reads, once, and only where it can matter to the answer. Every rule is
// tested on both sides: the document that needs a word and the normal one
// beside it that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { history } = require('../kits/full/epcis/history.cjs');
const { foldState } = require('../kits/full/epcis/fold.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { blastRadius } = require('../kits/full/epcis/blast.cjs');
const { weightedBlastRadius, judge, checkJudgment } = require('../kits/full/epcis/lineage.cjs');
const { lotCooccurrence, sensorTraceAnomaly, identifierRetirementChain } = require('../kits/full/epcis/contracts.cjs');

const CONTEXT = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const REMOTE = 'https://example.org/partner.jsonld'; // an address that nobody reads
const item = n => 'https://id.gs1.org/01/' + ['09521234543213', '09521000000001', '09521000000018'][n];
const RAW = item(1) + '/10/RAW1', BOUGHT = item(2) + '/10/SCREW', UNIT = item(0) + '/21/1';
const PALLET = 'https://id.gs1.org/00/095212345678901235', OTHER_PALLET = 'https://id.gs1.org/00/095201234567891235';
const PLANT = 'https://id.gs1.org/414/9521234567899', SHOP = 'https://id.gs1.org/414/9520123456788';
const BROKEN_PLACE = 'urn:epc:id:sgln:9520123.4567.0'; // one digit is missing
const OWN_BROKEN_PLACE = 'https://example.com/414/9520123456789'; // the check digit is wrong
const PART = item(0) + '/10/P1';

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-16T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const some = (epcClass, quantity = 5) => ({ epcClass, quantity });
const make = (hour, input, outputs, more) => event('TransformationEvent', hour, { inputQuantityList: [some(input)], outputEPCList: outputs, bizStep: 'commissioning', ...more });
const pack = (hour, parentID, childEPCs, more) => event('AggregationEvent', hour, { action: 'ADD', parentID, childEPCs, bizStep: 'packing', ...more });
const scan = (hour, bizStep, epcList, more) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, epcList, ...more });
const amounts = (hour, bizStep, quantityList, more) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, quantityList, ...more });
const doc = (eventList, context = [CONTEXT, { ext: 'https://example.com/vocab/' }], body = {}) => ({ '@context': context, type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList, ...body } });
const without = (e, ...keys) => Object.fromEntries(Object.entries(e).filter(([k]) => !keys.includes(k)));
const swap = (list, at, change) => list.map((e, i) => (i === at ? change(e) : e));

// Made, packed, shipped, and another product beside it.
const chain = () => [make(1, RAW, [UNIT]), pack(2, PALLET, [UNIT]), scan(3, 'shipping', [PALLET]), amounts(4, 'inspecting', [some(BOUGHT)])];
const reports = (docs, root = RAW) => ({ trace: trace(history(docs), root), statusBasis: statusBasis(docs, { root }), leadTime: lineageLeadTime(history(docs), root),
  blast: blastRadius(docs, { root }), weighted: weightedBlastRadius(docs, { root }), judgment: judge(docs, { root }) });
const READER = ['CONTEXT_NOT_READ', 'NAME_WITHOUT_PREFIX', 'UNREADABLE_IDENTIFIER', 'IDENTIFIER_PREFIX_NOT_READ', 'UNDECLARED_PREFIX', 'UNKNOWN_SENSOR_TERM',
  'SENSOR_TIME_AFTER_EVENT', 'UNREAD_FIELD', 'NO_EVENTS', 'DERIVED_EVENT_ID', 'EVENT_ID_FROM_SAME_CONTENT', 'DUPLICATE_EVENT', 'REPEATED_MEMBER',
  'OWN_SENSOR_TERM', 'MASTER_DATA_NOT_READ', 'NAMESPACE_WITHOUT_ENDING', 'PREFIX_NOT_A_SCHEME_NAME', 'UNKNOWN_CBV_ATTRIBUTE', 'LOCATION_ATTRIBUTE_IN_ILMD',
  'GS1_NAME_NOT_COMPARED', 'SENSOR_FIELD_CONFLICT', 'SENSOR_FIELD_REPEATED', 'IDENTIFIER_NOT_ENCODED', 'CONTAINER_IN_ITSELF'];
const from = list => list.filter(x => READER.includes(x.reason)).map(x => x.reason + ' ' + x.count);
// { report: [reasons of the reader among the alerts, among the notices] }, reports without any left out.
function told(all) {
  const out = {};
  for (const [name, r] of Object.entries(all)) {
    assert.equal(r.reviewRequired, r.alerts.length > 0, name);
    const found = [from(r.alerts), from(r.notices)];
    if (found.flat().length) out[name] = found;
  }
  return out;
}
const everyReport = value => Object.fromEntries(['trace', 'statusBasis', 'leadTime', 'blast', 'weighted', 'judgment'].map(name => [name, value]));

test('a complete document leaves nothing to say about its reading', () => {
  const all = reports([doc(chain())]);
  assert.deepEqual(told(all), {});
  for (const [name, r] of Object.entries(all)) assert.deepEqual(r.alerts, [], name);
  // Master data, repeated numbers and own names change no answer about goods.
  const busy = { ...doc([...chain(), scan(5, 'inspecting', [UNIT], { 'ext:note': { inner: 1 } }), pack(6, OTHER_PALLET, [BOUGHT + '/21/1', BOUGHT + '/21/1'])]),
    epcisHeader: { epcisMasterData: { vocabularyList: [{ type: 'urn:epcglobal:epcis:vtype:Location', vocabularyElementList: [{ id: PLANT }] }] } } };
  assert.deepEqual(from(history([busy]).alerts), ['NAME_WITHOUT_PREFIX 1']);
  // The reader names the event by its ID, and by the place in the document.
  assert.deepEqual(history([busy]).alerts[0].examples, [{ path: 'eventList[4]', eventID: busy.epcisBody.eventList[4].eventID }]);
  assert.deepEqual(told(reports([busy])), {});
  const seven = history([doc(Array.from({ length: 7 }, (_, i) => scan(5, 'inspecting', [item(0) + '/21/' + i], { 'ext:note': { inner: 1 } })))]).alerts[0];
  assert.deepEqual([seven.count, seven.examples.length], [7, 5]);
});

test('an event without an ID is named where it is part of the answer', () => {
  const events = chain();
  // The one that made the product is on the way of every report.
  assert.deepEqual(told(reports([doc(swap(events, 0, e => without(e, 'eventID')))])), everyReport([[], ['DERIVED_EVENT_ID 1']]));
  // A lead time looks at processes only.
  const { leadTime, ...others } = everyReport([[], ['DERIVED_EVENT_ID 1']]);
  assert.deepEqual(told(reports([doc(swap(events, 1, e => without(e, 'eventID')))])), others);
  // Another product, or an event that the cutoff hides.
  const unrelated = doc(swap(events, 3, e => without(e, 'eventID')));
  assert.deepEqual(from(history([unrelated]).notices), ['DERIVED_EVENT_ID 1']);
  assert.deepEqual(told(reports([unrelated])), {});
  const late = [doc([...events, without(scan(9, 'receiving', [PALLET]), 'eventID')])], noon = '2026-12-16T06:00:00Z';
  assert.deepEqual(from(trace(history(late), RAW).notices), ['DERIVED_EVENT_ID 1']);
  assert.deepEqual(from(trace(history(late), RAW, noon).notices), []);
  assert.deepEqual(from(trace(foldState(late, { eventTime: noon }), RAW).notices), []);
  const { eventID } = trace(history([doc(swap(events, 0, e => without(e, 'eventID')))]), RAW).notices[0].examples[0];
  assert.match(eventID, /^urn:epcis-cbv:event-hash:sha-256:[0-9a-f]{64}$/);
});

test('an event that was reported twice is counted once, and the report says so', () => {
  const left = without(amounts(3, 'shipping', [some(RAW)]), 'eventID');
  const events = [amounts(1, 'receiving', [some(RAW, 9)]), left], once = trace(history([doc(events)]), RAW);
  assert.deepEqual(once.lots[0].shipped, [{ quantity: 5, uom: null }]);
  const again = trace(history([doc(events), doc([{ ...left, recordTime: '2026-12-17T00:00:00Z' }])]), RAW);
  assert.deepEqual(again.lots, once.lots);
  assert.deepEqual([from(once.notices), from(again.notices)], [['DERIVED_EVENT_ID 1'], ['DERIVED_EVENT_ID 2', 'DUPLICATE_EVENT 1']]);
  // Once with an ID and once without: it is the event with the ID.
  const named = trace(history([doc([events[0], { ...left, eventID: 'urn:example:e1' }]), doc([left])]), RAW);
  assert.deepEqual(named.lots, once.lots);
  assert.deepEqual(from(named.notices), ['EVENT_ID_FROM_SAME_CONTENT 1', 'DUPLICATE_EVENT 1']);
  assert.deepEqual(again.alerts, once.alerts);
});

test('a field that was not read is an alert in every report, without its name in a masked one', () => {
  const docs = [doc(chain(), undefined, { 'ext:moreEvents': [], 'ext:note': 'x' })], all = reports(docs);
  assert.deepEqual(told(all), everyReport([['UNREAD_FIELD 2'], []]));
  assert.deepEqual(all.trace.alerts[0].examples.map(x => x.path), ['epcisBody.ext:moreEvents', 'epcisBody.ext:note']);
  const masked = judge(docs, { root: RAW, profile: { name: 'masked', decisions: { ...all.judgment.profile.decisions, masking: 'identifiers' } }, maskOptions: { allowGuessable: true } });
  assert.ok(from(masked.alerts).includes('UNREAD_FIELD 2'));
  assert.ok(!JSON.stringify(masked).includes('moreEvents'));
});

test('a context that nobody read is a fact, and an identifier that may use it is an alert', () => {
  const remote = [CONTEXT, REMOTE], own = 'acme:drum:7';
  assert.deepEqual(told(reports([doc(chain(), remote)])), everyReport([[], ['CONTEXT_NOT_READ 1']]));
  // Nothing says which address acme: stands for in the partner's context.
  const drum = [make(1, RAW, [own]), scan(3, 'shipping', [own])];
  assert.deepEqual(told(reports([doc(drum, remote)])), everyReport([['IDENTIFIER_PREFIX_NOT_READ 2'], ['CONTEXT_NOT_READ 1']]));
  // Without such a context acme: is a scheme like any other. So is a whole address.
  assert.deepEqual(told(reports([doc(drum)])), {});
  for (const id of ['https://example.com/drum/7', 'urn:example:drum:7', 'did:example:7', 'acme://drum/7']) {
    assert.deepEqual(told(reports([doc([make(1, RAW, [id]), scan(3, 'shipping', [id])], remote)])), everyReport([[], ['CONTEXT_NOT_READ 1']]), id);
  }
  // It may be another name of the goods anywhere, but not in a certificate.
  const elsewhere = [...chain(), scan(5, 'inspecting', [own])], certified = [...chain(), scan(5, 'inspecting', [UNIT], { certificationInfo: own })];
  assert.deepEqual(told(reports([doc(elsewhere, remote)])), everyReport([['IDENTIFIER_PREFIX_NOT_READ 1'], ['CONTEXT_NOT_READ 1']]));
  assert.deepEqual(told(reports([doc(certified, remote)])), everyReport([[], ['CONTEXT_NOT_READ 1']]));
});

test('a disposition with an undeclared prefix is an alert where the report would have listed it', () => {
  const held = (at, more) => [doc(swap(chain(), at, e => ({ ...e, ...more })))];
  const both = { trace: [['UNDECLARED_PREFIX 1'], []], statusBasis: [['UNDECLARED_PREFIX 1'], []] };
  assert.deepEqual(told(reports(held(2, { disposition: 'acme:held' }))), both);
  assert.deepEqual(told(reports([doc([...chain(), scan(5, 'inspecting', [UNIT], { persistentDisposition: { set: ['acme:held'] } })])])), both);
  assert.deepEqual(told(reports(held(3, { disposition: 'acme:held' }))), {}); // another product
  assert.deepEqual(told(reports(held(2, { disposition: 'ext:held' }))), {});  // declared, so it is a name of the partners
  // A business step nobody knows has an alert of its own already.
  const step = trace(history([doc(swap(chain(), 2, e => ({ ...e, bizStep: 'acme:gone' })))]), RAW);
  assert.deepEqual(step.alerts.map(x => x.reason), ['UNKNOWN_BUSINESS_STEP']);
});

test('a number that cannot be read is reported once, in the words of the report', () => {
  const broken = 'urn:epc:id:sgtin:9521234.0543210.1', events = [make(1, RAW, [broken]), make(5, BOUGHT, [UNIT]), scan(6, 'shipping', [UNIT])];
  const all = reports([doc(events)]), count = (r, reason) => r.alerts.filter(x => x.reason === reason).length;
  assert.deepEqual(from(history([doc(events)]).alerts), ['UNREADABLE_IDENTIFIER 1']);
  for (const name of ['trace', 'statusBasis', 'leadTime']) assert.deepEqual([count(all[name], 'UNRESOLVED_EPC_SCHEME'), from(all[name].alerts)], [1, []], name);
  for (const name of ['blast', 'weighted', 'judgment']) assert.deepEqual([count(all[name], 'UNRESOLVED_EPC_SCHEME'), from(all[name].alerts)], [0, ['UNREADABLE_IDENTIFIER 1']], name);
  // A place is not one of the goods.
  assert.deepEqual(told(reports([doc(swap(chain(), 2, e => ({ ...e, readPoint: { id: BROKEN_PLACE } })))])), {});
});

test('a lead time says why it may be wrong', () => {
  const short = lineageLeadTime(history([doc(chain())]), RAW);
  assert.deepEqual([short.complete, short.reviewRequired, short.alerts, short.notices], [true, false, [], []]);
  const none = lineageLeadTime(history([doc(chain())]), BOUGHT);
  assert.deepEqual([none.leadTimeMinutes, none.reviewRequired, none.alerts], [null, true, [{ node: BOUGHT, reason: 'NO_TRANSFORMATION_PATH' }]]);
  // A crate went into a process, and nobody recorded what was in it.
  const crate = 'https://id.gs1.org/8003/09521234000037X9', used = event('TransformationEvent', 5, { inputEPCList: [crate], outputEPCList: [item(0) + '/21/9'] });
  const doubtful = lineageLeadTime(history([doc([make(1, RAW, [UNIT]), used])]), RAW);
  assert.deepEqual([doubtful.leadTimeMinutes, doubtful.alerts.map(x => x.reason)], [0, ['UNKNOWN_INPUT_CONTENTS']]);
  // Half of a process is named once, and what else is doubtful beside it.
  const half = event('TransformationEvent', 6, { inputEPCList: [UNIT], transformationID: 'https://example.com/run/7' });
  assert.deepEqual(lineageLeadTime(history([doc([make(1, RAW, [UNIT]), used, half])]), RAW).alerts.map(x => x.reason), ['PROCESS_WITHOUT_OUTPUT', 'UNKNOWN_INPUT_CONTENTS']);
  const origin = event('TransformationEvent', 6, { outputEPCList: [item(0) + '/21/8'], transformationID: 'https://example.com/run/8' });
  assert.deepEqual(lineageLeadTime(history([doc([make(1, RAW, [UNIT]), origin])]), RAW).alerts.map(x => x.reason), ['PROCESS_WITHOUT_INPUT']);
  // A pallet of unknown load that leaves is a question for a trace, not for a lead time.
  const events = [make(1, RAW, [UNIT]), scan(3, 'shipping', [OTHER_PALLET])];
  assert.deepEqual(trace(history([doc(events)]), RAW).alerts.map(x => x.reason), ['NO_KNOWN_CONTENTS']);
  assert.deepEqual(lineageLeadTime(history([doc(events)]), RAW).alerts, []);
  const arrived = [make(1, RAW, [UNIT], { readPoint: { id: PLANT } }), scan(3, 'receiving', [UNIT], { readPoint: { id: SHOP } })];
  assert.deepEqual([trace(history([doc(arrived)]), RAW).alerts.map(x => x.reason), lineageLeadTime(history([doc(arrived)]), RAW).alerts], [['ARRIVED_WITHOUT_LEAVING'], []]);
  // In a trace these findings stand among its own.
  assert.equal(Object.hasOwn(trace(history([doc(events)]), RAW, undefined, { leadTime: true }).leadTime, 'alerts'), false);
});

test('a place that cannot be read may be any place', () => {
  // All of the raw lot went into the unit, which left, arrived at the shop and
  // has not moved since. Then a pallet of unknown load leaves.
  const leaves = readPoint => {
    const out = trace(history([doc([amounts(0, 'receiving', [some(RAW)], { readPoint: { id: PLANT } }), make(1, RAW, [UNIT]),
      scan(2, 'shipping', [UNIT], { readPoint: { id: PLANT } }), scan(3, 'receiving', [UNIT], { readPoint: { id: SHOP } }),
      scan(5, 'shipping', [OTHER_PALLET], { readPoint: { id: readPoint } })])]), RAW);
    return [out.alerts, out.notices].map(list => list.filter(x => x.reason === 'NO_KNOWN_CONTENTS').length);
  };
  assert.deepEqual([leaves(SHOP), leaves(PLANT)], [[1, 0], [0, 1]]);
  for (const place of [BROKEN_PLACE, OWN_BROKEN_PLACE]) assert.deepEqual(leaves(place), [1, 0], place);
  assert.deepEqual(leaves('https://example.com/sites/3'), [0, 1]); // a name of their own, and not that of the shop
  // Own names below a location number: the number says which site it is.
  const hall = place => place.replace('id.gs1.org', 'example.com') + '/hall/3';
  assert.deepEqual([leaves(hall(SHOP)), leaves(hall(PLANT))], [[1, 0], [0, 1]]);
  // 100 made in the plant and 60 shipped. 30 more go into a process: out of the
  // rest, unless that is another place, which takes them from what was shipped.
  const rest = (used, made = PLANT) => trace(history([doc([event('TransformationEvent', 1, { inputQuantityList: [some(RAW)], outputQuantityList: [some(PART, 100)],
    bizStep: 'commissioning', readPoint: { id: made } }), amounts(2, 'shipping', [some(PART, 60)], { readPoint: { id: made } }),
  event('TransformationEvent', 5, { inputQuantityList: [some(PART, 30)], outputEPCList: [UNIT], bizStep: 'assembling', ...(used ? { readPoint: { id: used } } : {}) })])]), RAW)
    .lots.find(x => x.id === PART).notLeft.map(x => x.quantity);
  assert.deepEqual([rest(PLANT), rest(SHOP), rest(null)], [[10], [40], [10]]);
  assert.deepEqual([rest(hall(PLANT)), rest(hall(SHOP)), rest(BROKEN_PLACE), rest(OWN_BROKEN_PLACE)], [[10], [40], [10], [10]]);
  assert.deepEqual(rest(BROKEN_PLACE, BROKEN_PLACE), [10]); // written the same way each time
  // Goods that turn up somewhere have left, unless it is the place at which they were.
  const arrives = (made, there) => {
    const at = id => (id ? { readPoint: { id } } : {});
    const out = trace(history([doc([make(1, RAW, [UNIT], at(made)), scan(3, 'receiving', [UNIT], at(there))])]), RAW);
    return [out.alerts, out.notices].map(list => list.filter(x => x.reason === 'ARRIVED_WITHOUT_LEAVING').length);
  };
  assert.deepEqual([arrives(PLANT, SHOP), arrives(PLANT, PLANT), arrives(PLANT, null)], [[1, 0], [0, 1], [0, 1]]);
  assert.deepEqual([arrives(PLANT, BROKEN_PLACE), arrives(BROKEN_PLACE, BROKEN_PLACE), arrives(BROKEN_PLACE, SHOP)], [[1, 0], [0, 1], [1, 0]]);
});

test('an older judgment is reported as made by another calculation, not as edited', () => {
  const docs = [doc(chain())], now = judge(docs, { root: RAW });
  assert.deepEqual([now.lineage.calculation, checkJudgment(now, { documents: docs }).status], ['process-lineage/3', 'current']);
  const { digest, ...content } = { ...now, lineage: { ...now.lineage, calculation: 'process-lineage/2' } };
  const older = checkJudgment({ ...content, digest }, { documents: docs });
  assert.equal(older.checks.lineageCalculation, 'changed');
  assert.ok(!older.alerts.some(x => x.reason === 'JUDGMENT_CONTENTS_DIFFER'));
});

test('a report about one lot finds its events in every spelling', () => {
  const urn = { raw: 'urn:epc:class:lgtin:9521000.000000.RAW1', out: 'urn:epc:class:lgtin:9521000.000001.SCREW', site: 'urn:epc:id:sgln:9520123.45678.0' };
  const reading = { sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }, plain = { sensorElementList: [reading] };
  const measured = { sensorElementList: [{ sensorMetadata: { deviceID: 'https://example.com/devices/1' }, ...reading }] };
  const events = (raw, out, site, report = plain) => [event('TransformationEvent', 1, { inputQuantityList: [some(raw)], outputQuantityList: [some(out)], readPoint: { id: site }, ...report }),
    amounts(2, 'shipping', [some(out)], { readPoint: { id: site }, ...report }), amounts(3, 'inspecting', [some(item(0) + '/10/ELSE')], report)];
  for (const spelled of [[RAW, BOUGHT, SHOP], [urn.raw, urn.out, urn.site], [RAW, urn.out, SHOP]]) {
    for (const root of [RAW, urn.raw]) {
      const { stats, disclosure } = lotCooccurrence([doc(events(...spelled))], { root });
      assert.deepEqual([stats, disclosure.warnings], [{ events: 2, contexts: 2, resources: 2, pairs: 1 }, []]);
      assert.deepEqual(sensorTraceAnomaly([doc(events(...spelled, measured))], { root }).series.map(s => s.points.length), [2]);
    }
  }
  // Two spellings of one place are one place, shown as it was written first.
  const mixed = lotCooccurrence([doc([amounts(1, 'inspecting', [some(RAW)], { readPoint: { id: urn.site } }), amounts(2, 'inspecting', [some(RAW)], { bizLocation: { id: SHOP } })])], {});
  assert.deepEqual([mixed.stats.resources, mixed.stats.contexts], [1, 2]);
  const pair = lotCooccurrence([doc(events(RAW, BOUGHT, SHOP)), doc(events(urn.raw, urn.out, urn.site).map(e => ({ ...e, eventTime: '2026-12-17T01:00:00Z' })))], { resources: ['material', 'equipment'] });
  assert.deepEqual(pair.pairs.map(p => [p.a.id, p.b.id, p.lotCount]), [[SHOP, RAW, 2]]);
});

test('a co-occurrence says what it could not take into account', () => {
  const owner = type => ({ sourceList: [{ type, source: 'https://id.gs1.org/417/9520123456788' }] });
  const run = (events, options = {}, ...more) => lotCooccurrence([doc(events, ...more)], options);
  const codes = r => r.disclosure.warnings.map(x => x.code);
  assert.deepEqual(codes(run([make(1, RAW, [UNIT], owner('owning_party'))])), []);
  assert.deepEqual(codes(run([make(1, RAW, [UNIT], owner('ext:broker'))])), []);
  const hidden = run([make(1, RAW, [UNIT], owner('acme:owning_party'))]);
  assert.deepEqual([codes(hidden), hidden.stats.resources], [['UNDECLARED_PREFIX'], 1]);
  assert.deepEqual(codes(run(chain(), {}, undefined, { 'ext:more': 1 })), ['UNREAD_FIELD']);
  assert.deepEqual(codes(run(chain(), { root: BOUGHT + 'X' })), ['ROOT_NOT_OBSERVED']);
  // A step that nobody can read matters to a count of shipments, not to this.
  assert.deepEqual(codes(run(swap(chain(), 2, e => ({ ...e, bizStep: 'ext:gone' })), { root: RAW })), []);
  assert.deepEqual(run(swap(chain(), 0, e => without(e, 'eventID'))).notices.map(x => x.reason), ['DERIVED_EVENT_ID']);
  assert.equal(Object.hasOwn(run(chain()), 'notices'), false);
  // A supplier number that cannot be read is not matched with its other spellings.
  const party = id => run([make(1, RAW, [UNIT], { sourceList: [{ type: 'owning_party', source: id }] })]).anomalies.filter(x => x.reason === 'UNMAPPED_RESOURCE').length;
  assert.deepEqual(['https://id.gs1.org/417/9520123456788', 'urn:epc:id:pgln:9520123.45678', 'https://example.com/partners/7', 'urn:epc:id:pgln:9520123.4567'].map(party), [0, 0, 0, 1]);
});

test('a sensor report says what it could not take from the readings', () => {
  const DEVICE = 'https://id.gs1.org/8004/9521234PROBE1', ways = [DEVICE, 'urn:epc:id:giai:9521234.PROBE1', 'https://example.com/8004/9521234PROBE1?v=2'];
  // Twelve readings of one device, ten minutes apart, each time in another spelling.
  const series = (change = () => ({})) => Array.from({ length: 12 }, (_, i) => scan(0, 'storing', [PALLET], { eventTime: `2026-12-16T01:${String(i * 4).padStart(2, '0')}:00Z`,
    sensorElementList: [{ sensorMetadata: { deviceID: ways[i % 3] }, sensorReport: [{ type: 'Temperature', value: 4 + (i % 3) / 10, uom: 'CEL', ...change(i) }] }] }));
  const run = (events, options, ...more) => sensorTraceAnomaly([doc(events, ...more)], { limits: { min: 2, max: 8 }, ...options });
  const fine = run(series());
  assert.deepEqual([fine.series.map(s => [s.key.deviceID, s.points.length]), fine.limitCheck.verdict, fine.reviewRequired, fine.alerts], [[[DEVICE, 12]], 'within', false, []]);
  // Each finding of the reader stands beside those of the report.
  const first = more => run(series(i => (i ? {} : more)), { measurement: 'Temperature' });
  for (const [more, alerts, notices] of [[{ type: 'acme:Shock' }, ['UNKNOWN_SENSOR_TERM 1'], []], [{ type: 'ext:Shock' }, [], ['OWN_SENSOR_TERM 1']],
    [{ time: '2026-12-16T01:00:01Z' }, ['SENSOR_TIME_AFTER_EVENT 1'], []], [{ deviceID: 'urn:epc:id:giai:952123X.PROBE1' }, ['UNREADABLE_IDENTIFIER 1'], []]]) {
    const out = first(more);
    assert.deepEqual([from(out.alerts), from(out.notices)], [alerts, notices], JSON.stringify(more));
    assert.equal(out.reviewRequired, out.alerts.length > 0);
  }
  assert.deepEqual(from(run(series(i => (i ? {} : { deviceID: 'acme:probe:7' })), {}, [CONTEXT, REMOTE]).alerts), ['IDENTIFIER_PREFIX_NOT_READ 1']);
  // A number of the goods that cannot be read says nothing about a temperature.
  assert.deepEqual(from(run([...series(), scan(2, 'storing', ['urn:epc:id:sgtin:9521234.0543210.1'])]).alerts), []);
  // Readings of one lot: what the trace behind the selection is not sure about.
  const way = [make(0, RAW, [UNIT]), pack(1, PALLET, [UNIT], { eventTime: '2026-12-16T00:30:00Z' })], crate = 'https://id.gs1.org/8003/09521234000037X9';
  const into = event('TransformationEvent', 2, { inputEPCList: [crate], outputEPCList: [item(0) + '/21/9'] });
  assert.deepEqual(run([...way, ...series()], { root: RAW }).alerts, []);
  assert.deepEqual(run([...way, ...series(), into], { root: RAW }).alerts.map(x => x.reason), ['UNKNOWN_INPUT_CONTENTS']);
  assert.deepEqual(run([...way, ...series(), into]).alerts, []);
});

test('a chain of corrections says when part of the document was not read', () => {
  const [made, ...rest] = chain(), chainOf = (...more) => identifierRetirementChain({ eventID: made.eventID }, { documents: [doc([made, ...rest], ...more)] });
  assert.deepEqual([chainOf().reviewRequired, chainOf().alerts], [false, undefined]);
  const partial = chainOf(undefined, { 'ext:more': 1 });
  assert.deepEqual([partial.reviewRequired, partial.alerts.map(x => x.reason)], [true, ['UNREAD_FIELD']]);
  assert.equal(chainOf([CONTEXT, REMOTE]).reviewRequired, false);
});

test('the commands repeat it on stderr, in a disclosure and in the exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-reader-notes-'));
  try {
    const plain = path.join(dir, 'plain.json'), partial = path.join(dir, 'partial.json');
    fs.writeFileSync(plain, JSON.stringify(doc(chain())));
    fs.writeFileSync(partial, JSON.stringify(doc(chain(), undefined, { 'ext:more': 1 })));
    const run = (...args) => {
      const r = spawnSync(process.execPath, [path.join(__dirname, '../scripts/epcis.cjs'), ...args], { encoding: 'utf8', windowsHide: true });
      return [r.status, r.stderr.trim(), JSON.parse(r.stdout)];
    };
    const line = 'epcis: review required — 1 reason(s): UNREAD_FIELD';
    const lead = run('contracts', 'lineageLeadTime', '--root', RAW, '--file', partial, '--fail-on-review');
    assert.deepEqual([lead.slice(0, 2), lead[2].leadTimeMinutes], [[2, line], 0]);
    assert.deepEqual(run('contracts', 'lineageLeadTime', '--root', RAW, '--file', plain, '--fail-on-review').slice(0, 2), [0, '']);
    const query = run('query', '--file', partial, '--disclosure');
    assert.deepEqual([query.slice(0, 2), query[2].disclosure.warnings.map(x => x.code)], [[0, line], ['UNREAD_FIELD']]);
    const folded = run('fold', '--file', partial);
    assert.deepEqual([folded.slice(0, 2), folded[2].alerts.map(x => x.reason), folded[2].notices], [[0, line], ['UNREAD_FIELD'], []]);
    assert.deepEqual(run('contracts', 'lotCooccurrence', '--file', partial).slice(0, 2), [0, line]);
    // Limits decide the exit code of a sensor report, and its line is the same.
    const warm = path.join(__dirname, '../kits/full/examples/epcis/cold-chain-series.json');
    assert.deepEqual(run('contracts', 'sensorTraceAnomaly', '--file', warm, '--min', '2', '--max', '8').slice(0, 2), [2, 'epcis: review required — 1 reason(s): ANOMALIES_FOUND']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
