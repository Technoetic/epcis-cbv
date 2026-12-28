'use strict';

// Containers with a number of the company's own, and things that ended and are
// seen again. The expected answers were written down before the code: a word is
// a word of the everyday language of a warehouse, and the events follow the
// definitions of the business steps in CBV 2.0 section 7.1.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');
const { containerByName } = require('../kits/full/epcis/joins.cjs');
const { keyOf } = require('../kits/full/epcis/identity.cjs');

const own = x => 'https://example.com/' + x, unit = n => 'https://id.gs1.org/01/09521234543213/21/' + n;
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1', SSCC = 'https://id.gs1.org/00/095201234567891235';

const CONTAINERS = ['pallet/55', 'pallets/55', 'Pallet/55', 'palette/55', 'PLT-0055', 'PLT0055', 'PAL-7', 'skid/3', 'carton/12', 'ctn_12', 'wms/box/9', 'boxes/9',
  'crate/7', 'cases/81', 'totes/7', 'bin/4', 'container/88', 'CNTR.88', 'cage/2', 'trolley/5', 'cart/5', 'rack/6', 'basket/6', 'lpn/900012', 'hu/900012', 'HU900012',
  'truck/12', 'trailer/12', 'lorry/3', 'van/3', 'vehicle/3', 'wagon/3', 'item?type=pallet&id=55', 'item#pallet=55', 'a%2Fpallet%2F55', '팔레트/55', '파렛트-55', '빠레트55',
  '팰릿/1', '%ED%8C%8C%EB%A0%88%ED%8A%B8/1', '플라스틱상자/3', '박스/3', '출하대차/12', '용기/12', '컨테이너/1', '토트/1', '트럭/1', '차량번호/1', '화물차/1', '대차/2'.normalize('NFD'),
  'palletId/55', 'item?palletNo=55', 'PalletNumber.55', 'boxno/12', 'huId/7', 'PLT0055A', 'BOX12B', '팔레트No55', '트럭12가3456', '팔렛트55호', '카트/5', '바구니/5'].map(own)
  .concat('urn:acme:pallet:55', 'https://user@example.com:8443/pallet/55', 'urn:epc:id:giai:9521234.pallet55', 'https://id.gs1.org/8004/9521234TRAILER7');
const GOODS = ['gearbox/12', 'showcase/12', 'cabin/12', 'vanilla/12', 'cartridge/12', 'bracket/12', 'suitcase/12', 'binder/12', 'boxer/12', 'cartoon/12', 'palladium/12',
  'advance/12', 'human/12', 'trackpad/12', 'units/17', 'SN-0012', 'p/55', 'hu/termekek/17', '제품/17', '용기면/17', '박스테이프/17', '차량부품/17', '사용기록/17', 'SKIDDER-2',
    'europallet/5', '카트리지/5', '바구니손잡이/5', 'casenote/5', 'palletizer/5'].map(own)
  .concat('urn:uuid:5d2c0a10-1111-4a70-8e21-0000000000b0', 'https://pallet.example.com/units/17', 'https://box.example/17', unit(1), SSCC, 'urn:epc:id:giai:9521234.casein7', 'https://id.gs1.org/8004/952123455');

test('a word for a container in a number of the company, and goods that only sound like one', () => {
  const like = containerByName({ parents: [], goods: [unit(1), RAW], made: () => false });
  for (const id of CONTAINERS) assert.equal(like(keyOf(id)), true, id);
  for (const id of GOODS) assert.equal(like(keyOf(id)), false, id);
});

test('the documents say it too: by what they pack into, and by how the goods are named', () => {
  const ask = (id, { parents = [], goods = [], made = [] }) => containerByName({ parents, goods, made: x => made.includes(x) })(id);
  const [P1, P55, S1] = ['p/1', 'p/55', 'p/s-1'].map(own);
  assert.equal(ask(P55, { parents: [P1] }), true);
  assert.equal(ask(P55, { parents: [P1], goods: [own('p/2')] }), false); // goods are named like that
  assert.equal(ask(P55, { parents: [P1], made: [P1] }), false); // a product with accessories is no pallet
  assert.equal(ask(S1, { parents: [P1] }), false);
  assert.equal(ask(P55, { parents: [SSCC] }), false);
  assert.equal(ask(own('box/17'), { goods: [own('box/2026-1')] }), false);
  assert.equal(ask(own('things/PLT-17'), { goods: [own('things/SN-1')] }), true);
  assert.equal(ask(own('vehicle/17'), { made: [own('vehicle/17')] }), false);
  // The scheme of a shipping container says what it is without its name.
  assert.equal(ask('urn:epc:id:bic:CSQU3054383', { parents: ['urn:epc:id:bic:CSQU3054384'] }), false);
  // Right behind the host the letters tell the kinds apart.
  assert.deepEqual([own('P0055'), own('M0055')].map(id => ask(id, { parents: [own('P0001')], goods: [own('S0012')] })), [true, false]);
  assert.equal(ask('urn:uuid:5d2c0a10-1111-4a70-8e21-000000000002', { parents: ['urn:uuid:5d2c0a10-1111-4a70-8e21-000000000001'] }), false);
  // A trailer and a machine both have a GIAI.
  const asset = x => keyOf('urn:epc:id:giai:9521234.' + x);
  assert.deepEqual(['TR7', 'MX7'].map(x => ask(asset(x), { parents: [asset('TR1')] })), [true, false]);
});

test('goods whose name has a word for a container in it', () => {
  const like = (goods, id) => containerByName({ parents: [], goods: [own(goods)], made: () => false })(own(id));
  // Something else than the goods.
  for (const [goods, id] of [['box-labels/1', 'box/55'], ['pallet-goods/1', 'pallet/55'], ['container/3/units/1', 'container/3'], ['pallet/5/box/1', 'pallet/6'], ['wms/item/1', 'wms/pallet/2'], ['1001', 'PLT0055'], ['things/1', 'things/PLT0017'], ['box/1', 'pallet/55']]) assert.equal(like(goods, id), true, id + ' next to ' + goods);
  // The company names its goods like that.
  for (const [goods, id] of [['case/1', 'case/5'], ['box/SN-1', 'box/17'], ['box-4f7a', 'box-9b2c'], ['cart/large/1', 'cart/large/2'], ['BOX0001', 'BOX0017'], ['box/1', 'Box/2'], ['item?box=1', 'item?box=2'], ['container/3/units/1', 'container/3/units/2']]) assert.equal(like(goods, id), false, id + ' next to ' + goods);
});

let count = 0;
const event = (type, hour, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
const KILOS = [{ epcClass: RAW, quantity: 5, uom: 'KGM' }];
const make = (hour, outputEPCList, input = { inputQuantityList: KILOS }) => event('TransformationEvent', hour, { ...input, outputEPCList, bizStep: 'commissioning' });
const pack = (hour, action, parentID, childEPCs) => event('AggregationEvent', hour, { action, parentID, childEPCs, bizStep: action === 'DELETE' ? 'unpacking' : 'packing' });
const see = (hour, bizStep, epcList, more = {}) => event('ObjectEvent', hour, { action: 'OBSERVE', bizStep, epcList, ...more });
const born = (hour, id) => see(hour, 'commissioning', [id], { action: 'ADD' });
const doc = events => ({ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const run = (events, root = RAW) => trace(history([doc(events)]), root);
const reasons = out => out.alerts.map(x => x.reason);

test('a pallet with a number of the company is asked about, also when it was scanned before', () => {
  const [PALLET, OPEN] = [own('pallet/55'), own('p/55')], made = make(2, [unit(1), unit(2)]);
  const leaves = id => reasons(run([born(1, id), made, see(5, 'shipping', [id])]));
  for (const id of [PALLET, own('출하대차/12'), SSCC]) assert.deepEqual(leaves(id), ['NO_KNOWN_CONTENTS'], id);
  // Such a number says nothing. That is written down in docs/results.md.
  for (const id of [OPEN, own('units/17'), own('gearbox/17')]) assert.deepEqual(leaves(id), [], id);
  assert.deepEqual(reasons(run([born(1, PALLET), made, see(5, 'loading', [PALLET])])), ['NO_KNOWN_CONTENTS']);
  assert.deepEqual(reasons(run([born(1, OPEN), made, pack(3, 'ADD', own('p/7'), [own('x/1')]), see(5, 'shipping', [OPEN])])), ['NO_KNOWN_CONTENTS']);
  // Complete records.
  assert.deepEqual(reasons(run([born(1, PALLET), made, pack(3, 'ADD', PALLET, [unit(1), unit(2)]), see(5, 'shipping', [PALLET])])), []);
  const bought = see(0, 'receiving', undefined, { quantityList: KILOS }), empty = run([bought, born(1, PALLET), made, see(3, 'shipping', [unit(1), unit(2)]), see(5, 'shipping', [PALLET])]);
  assert.deepEqual([reasons(empty), empty.notices.some(x => x.reason === 'NO_KNOWN_CONTENTS')], [[], true]);
  assert.deepEqual(reasons(run([born(1, own('box/17')), make(2, [own('box/1')]), see(5, 'shipping', [own('box/17')])])), []);
});

const SECOND = 'https://id.gs1.org/00/095201234567891242', GRAI = 'urn:epc:id:grai:9521234.50001.51', TRUCK = own('truck/9'), LOGGER = own('logger/1');
const attach = (hour, action, parentID, childEPCs) => event('AssociationEvent', hour, { action, parentID, childEPCs, bizStep: 'assembling' });
const bought = () => see(0, 'receiving', undefined, { quantityList: KILOS }), gone = () => see(3, 'shipping', [unit(1), unit(2)]);

test('a logger on a pallet is not its load', () => {
  const made = make(2, [unit(1), unit(2)]), PALLET = own('pallet/55'), blast = (events, root) => reasons(blastRadius([doc(events)], { root }));
  for (const id of [PALLET, GRAI]) for (const off of [[], [attach(1, 'DELETE', id, [LOGGER])]]) {
    assert.deepEqual(reasons(run([attach(0, 'ADD', id, [LOGGER]), ...off, made, see(5, 'shipping', [id])])), ['NO_KNOWN_CONTENTS'], id);
  }
  for (const id of [own('trolley/5'), GRAI, SSCC]) {
    const used = [attach(1, 'ADD', id, [LOGGER]), made, make(5, [unit(9)], { inputEPCList: [id] })];
    assert.deepEqual([reasons(run(used)), blast(used, RAW)], [['UNKNOWN_INPUT_CONTENTS'], ['UNKNOWN_INPUT_CONTENTS']], id);
    assert.deepEqual(blast([attach(1, 'ADD', id, [LOGGER]), see(5, 'shipping', [id])], id), ['NO_KNOWN_CONTENTS'], id);
  }
  // A trolley that carries an empty looking box, and one with goods next to a box.
  const carried = beside => [born(1, own('box/5')), made, pack(3, 'ADD', own('trolley/5'), [own('box/5'), ...beside]), make(5, [unit(9)], { inputEPCList: [own('trolley/5')] })];
  assert.deepEqual([[], [unit(1)]].map(x => blast(carried(x), RAW)), [['UNKNOWN_INPUT_CONTENTS'], []]);
  // Asked for a product, a case with a logger can be one of its parts.
  const part = run([attach(1, 'ADD', own('case/5'), [LOGGER]), make(2, [unit(1)], { inputEPCList: [own('case/5')] }), see(3, 'shipping', [unit(1)])], unit(1));
  assert.deepEqual([reasons(part), part.notices.some(x => x.reason === 'UNKNOWN_INPUT_CONTENTS')], [[], true]);
  // Its load is on record, everything had left, and an engine with its parts.
  assert.deepEqual(reasons(run([attach(0, 'ADD', PALLET, [LOGGER]), made, pack(3, 'ADD', PALLET, [unit(1), unit(2)]), see(5, 'shipping', [PALLET])])), []);
  assert.deepEqual(reasons(run([bought(), attach(1, 'ADD', PALLET, [LOGGER]), made, gone(), see(5, 'shipping', [PALLET])])), []);
  assert.deepEqual(blast([attach(1, 'ADD', own('engine/5'), [LOGGER]), see(5, 'shipping', [own('engine/5')])], own('engine/5')), []);
  assert.deepEqual(blast([attach(1, 'ADD', SSCC, [LOGGER]), pack(2, 'ADD', SSCC, [unit(1)]), see(5, 'shipping', [SSCC])], SSCC), []);
});

test('a pallet with unknown contents that leaves on a truck, and one that goods stand on', () => {
  const made = make(2, [unit(1), unit(2)]), blast = (events, root) => reasons(blastRadius([doc(events)], { root }));
  for (const id of [own('pallet/55'), GRAI, SECOND]) for (const holder of [TRUCK, SSCC]) {
    const load = [born(1, id), made, pack(3, 'ADD', holder, [id]), see(5, 'departing', [holder])];
    assert.deepEqual([reasons(run(load)), blast(load, holder)], [['NO_KNOWN_CONTENTS'], ['NO_KNOWN_CONTENTS']], id + ' in ' + holder);
    // The goods were packed together with it, or before it, in the same place.
    const under = [born(1, id), made, pack(3, 'ADD', holder, [unit(1), id]), see(5, 'departing', [holder])];
    if (id !== SECOND) assert.deepEqual(reasons(run(under)), [], id + ' under goods');
    if (id === own('pallet/55')) assert.deepEqual(blast(under, holder), [], id + ' under goods');
    assert.deepEqual(reasons(run([born(1, id), made, pack(3, 'ADD', id, [unit(1)]), pack(4, 'ADD', holder, [id]), see(5, 'departing', [holder])])), [], id + ' with its load');
    assert.deepEqual(reasons(run([bought(), born(1, id), made, gone(), pack(3, 'ADD', holder, [id]), see(5, 'departing', [holder])])), [], id + ' when all had left');
  }
  // Only loaded so far. A logger on the truck and goods of an earlier trip are not on the pallet.
  const id = own('pallet/55'), truck = (...first) => reasons(run([born(1, id), made, ...first, pack(5, 'ADD', TRUCK, [id]), see(6, 'loading', [TRUCK])]));
  assert.deepEqual(reasons(run([born(1, id), made, pack(3, 'ADD', SSCC, [unit(1), id]), see(5, 'loading', [SSCC])])).includes('NO_KNOWN_CONTENTS'), false);
  assert.deepEqual([truck(), truck(attach(1, 'ADD', TRUCK, [LOGGER])), truck(pack(3, 'ADD', TRUCK, [unit(1)]), pack(4, 'DELETE', TRUCK, [unit(1)]))].map(x => x.includes('NO_KNOWN_CONTENTS')), [true, true, true]);
  // One logistic unit: full cartons and the pallet that they stand on. Not on a truck, and not for one of the same kind.
  const PALLET = own('pallet/55'), TOTE = 'urn:epc:id:grai:9521234.50002.7';
  for (const [holder, full, asked, want] of [[SSCC, SECOND, GRAI, false], [SSCC, own('carton/1'), PALLET, false], [SSCC, TOTE, GRAI, false], [TRUCK, SECOND, GRAI, true], [TRUCK, own('pallet/56'), PALLET, true],
    [SSCC, own('carton/1'), own('carton/2'), true], [SSCC, 'urn:epc:id:grai:9521234.50001.52', GRAI, true]]) {
    const out = run([made, pack(2, 'ADD', full, [unit(1)]), pack(3, 'ADD', holder, [full, asked]), see(5, 'departing', [holder])]);
    assert.deepEqual(reasons(out), want ? ['NO_KNOWN_CONTENTS'] : [], [holder, full, asked].join(' '));
  }
  // A big truck: the load is looked up once, not again for every box in it.
  const many = Array.from({ length: 4000 }, (_, i) => own('box/' + i)), started = Date.now();
  assert.equal(run([made, pack(3, 'ADD', TRUCK, many), see(5, 'departing', [TRUCK])]).alerts[0].count, 4000);
  assert.ok(Date.now() - started < 15000, 'took ' + (Date.now() - started) + ' ms');
  // Two empty looking boxes side by side: neither explains the other.
  assert.deepEqual(run([made, pack(3, 'ADD', TRUCK, [own('pallet/55'), own('pallet/56')]), see(5, 'departing', [TRUCK])]).alerts.map(x => [x.reason, x.count]), [['NO_KNOWN_CONTENTS', 2]]);
});

test('crates go round: washed, brought back, and loaded again', () => {
  const made = make(2, [unit(1), unit(2)]), wash = (id, more = []) => make(1, [id], { inputEPCList: [id, ...more] });
  for (const id of [own('crate/7'), GRAI]) {
    for (const before of [wash(id), see(1, 'receiving', [id]), see(1, 'shipping', [id])]) {
      for (const bizStep of ['shipping', 'loading', 'transporting', 'entering_exiting']) assert.deepEqual(reasons(run([before, made, see(5, bizStep, [id])])), ['NO_KNOWN_CONTENTS'], bizStep);
      assert.deepEqual(reasons(run([bought(), before, made, gone(), see(5, 'loading', [id])])), []);
    }
  }
  // An SSCC is used once, so that its arrival answers. A door is a way out for it too.
  assert.deepEqual(reasons(run([made, see(4, 'entering_exiting', [SSCC])])), ['NO_KNOWN_CONTENTS']);
  // It went through a process with goods in it. The company makes no crates.
  const through = [pack(3, 'ADD', own('crate/8'), [unit(1)]), make(4, [own('crate/8'), unit(9)], { inputEPCList: [own('crate/8')] })];
  for (const report of [out => trace(history([doc(out)]), RAW), out => blastRadius([doc(out)], { root: RAW })]) {
    assert.ok(reasons(report([born(1, own('crate/7')), made, ...through, make(5, [unit(8)], { inputEPCList: [own('crate/7')] })])).includes('UNKNOWN_INPUT_CONTENTS'));
  }
  // Made here from something else, it is a product of the company.
  const built = make(1, [own('crate/7')], { inputEPCList: [own('board/1')] });
  assert.deepEqual(reasons(run([built, made, see(5, 'shipping', [own('crate/7')])])), []);
  assert.deepEqual(reasons(blastRadius([doc([wash(own('trolley/5')), made, make(5, [unit(9)], { inputEPCList: [own('trolley/5')] })])], { root: RAW })), ['UNKNOWN_INPUT_CONTENTS']);
});

test('a trolley that a process used, and a pallet that somebody asks about', () => {
  const made = make(2, [unit(1), unit(2)]), used = id => [born(1, id), made, make(5, [unit(9)], { inputEPCList: [id] })];
  const blast = (events, root = RAW) => reasons(blastRadius([doc(events)], { root }));
  assert.deepEqual([reasons(run(used(own('trolley/5')))), blast(used(own('trolley/5')))], [['UNKNOWN_INPUT_CONTENTS'], ['UNKNOWN_INPUT_CONTENTS']]);
  assert.deepEqual([reasons(run(used(own('board/5')))), blast(used(own('board/5')))], [[], []]);
  // Asked for a product, a case can be one of its parts.
  const parts = run([born(1, own('case/5')), make(2, [unit(1)], { inputEPCList: [own('case/5'), own('board/5')] }), see(3, 'shipping', [unit(1)])], unit(1));
  assert.deepEqual([reasons(parts), parts.notices.some(x => x.reason === 'UNKNOWN_INPUT_CONTENTS')], [[], true]);
  // It was emptied and nobody knows of what: that is a container for certain.
  const emptied = event('AggregationEvent', 1, { action: 'DELETE', parentID: own('case/5'), bizStep: 'unpacking' });
  assert.ok(reasons(run([emptied, make(2, [unit(1)], { inputEPCList: [own('case/5')] }), see(3, 'shipping', [unit(1)])], unit(1))).includes('UNKNOWN_INPUT_CONTENTS'));
  // Used before the goods were there, and packaging that is used by amount.
  assert.deepEqual(blast([make(1, [unit(9)], { inputEPCList: [own('trolley/5')] }), made]), []);
  assert.deepEqual(blast([made, make(5, [unit(9)], { inputEPCList: [own('board/5')], inputQuantityList: [{ epcClass: own('carton/small'), quantity: 2 }] })]), []);
  const moved = id => [born(1, id), see(5, 'shipping', [id])];
  assert.deepEqual(['pallet/55', 'units/17', 'p/55'].map(own).map(id => blast(moved(id), id)), [['NO_KNOWN_CONTENTS'], [], []]);
  assert.deepEqual(blast([born(1, own('pallet/55')), pack(2, 'ADD', own('pallet/55'), [unit(1)])], own('pallet/55')), []);
});

test('a thing that ended for good and is at hand again', () => {
  const made = make(2, [unit(1), unit(2)]), ended = (bizStep = 'destroying') => see(3, bizStep, [unit(1)], { action: 'DELETE' });
  const later = { scan: see(5, 'inspecting', [unit(1)]), count: see(5, 'cycle_counting', [unit(1)]), packed: pack(5, 'ADD', SSCC, [unit(1)]),
    'seen in a box': pack(5, 'OBSERVE', SSCC, [unit(1)]), used: make(5, [unit(9)], { inputEPCList: [unit(1)] }), again: born(5, unit(1)) };
  for (const [name, ev] of Object.entries(later)) for (const how of [ended(), ended('decommissioning')]) {
    assert.deepEqual(run([made, how, ev]).alerts, [{ eventID: ev.eventID, id: unit(1), ended: how.eventID, reason: 'GONE_BEFORE_SCAN' }], name);
  }
  assert.deepEqual(reasons(run([born(1, unit(1)), ended(), later.scan], unit(1))), ['GONE_BEFORE_SCAN']);
  // Nothing contradicts the end of it.
  const quiet = { 'nothing later': [ended()], 'the end itself': [ended('decommissioning'), see(5, 'destroying', [unit(1)])],
    'disposed of': [ended('decommissioning'), see(5, 'inspecting', [unit(1)], { disposition: 'disposed' })],
    'ended twice': [ended('decommissioning'), see(5, 'destroying', [unit(1)], { action: 'DELETE' })], 'one instant': [ended(), see(3, 'inspecting', [unit(1)])],
    'taken out on paper': [pack(2, 'ADD', SSCC, [unit(1)]), ended(), pack(5, 'DELETE', SSCC, [unit(1)])], 'its box': [pack(2, 'ADD', SSCC, [unit(1), unit(2)]), ended(), see(5, 'storing', [SSCC])],
    'an order': [ended(), event('TransactionEvent', 5, { action: 'ADD', epcList: [unit(1)], bizTransactionList: [{ type: 'po', bizTransaction: own('po/1') }] })],
    'made again': [ended(), make(4, [unit(1)]), later.scan], 'made again at that instant': [ended(), make(5, [unit(1)]), later.scan],
    'the shipment was called off': [ended(), see(5, 'shipping', [unit(1)]), see(6, 'void_shipping', [unit(1)])], sold: [ended('retail_selling'), later.scan],
    'used, not ended': [make(3, [unit(9)], { inputEPCList: [unit(1)] }), later.scan] };
  for (const [name, events] of Object.entries(quiet)) assert.deepEqual(reasons(run([made, ...events])), [], name);
  // Reworked with the root although it had ended. What happened before that does not concern the root.
  const rework = make(6, [unit(1)], { inputEPCList: [unit(1)], inputQuantityList: KILOS });
  assert.deepEqual(run([born(1, unit(1)), ended(), see(4, 'inspecting', [unit(1)]), rework]).alerts.map(x => [x.reason, x.eventID]), [['GONE_BEFORE_SCAN', rework.eventID]]);
});

test('an amount of a lot that ended and is at hand again, and goods that were sold', () => {
  const LOT = 'https://id.gs1.org/01/09521234543213/10/L1', KG = { inputQuantityList: KILOS }, amount = quantity => [{ epcClass: LOT, quantity }];
  const made = event('TransformationEvent', 2, { ...KG, outputQuantityList: amount(10), bizStep: 'commissioning' });
  const of = (hour, bizStep, quantity, action = 'OBSERVE') => see(hour, bizStep, undefined, { action, quantityList: amount(quantity) }), end = (hour, quantity, bizStep = 'destroying') => of(hour, bizStep, quantity, 'DELETE');
  const packed = (hour, quantity) => event('AggregationEvent', hour, { action: 'ADD', parentID: SSCC, childQuantityList: amount(quantity), bizStep: 'packing' });
  const used = quantity => event('TransformationEvent', 5, { inputQuantityList: amount(quantity), outputEPCList: [unit(9)], bizStep: 'commissioning' });
  for (const later of [of(5, 'shipping', 6), of(5, 'inspecting', 5), used(5), packed(5, 5)]) {
    const ended = end(3, 6);
    assert.deepEqual(run([made, ended, later]).alerts, [{ eventID: later.eventID, id: LOT, ended: ended.eventID, reason: 'GONE_BEFORE_SCAN' }]);
  }
  assert.deepEqual(run([made, packed(3, 10), end(4, 6), see(5, 'shipping', [SSCC])]).alerts.map(x => [x.reason, x.container]), [['GONE_BEFORE_SCAN', SSCC]]);
  const quiet = { 'the rest leaves': [end(3, 6), of(5, 'shipping', 4)], 'the rest is counted and used': [end(3, 6), of(4, 'cycle_counting', 4), used(4)],
    'taken off its number, then destroyed': [end(3, 6, 'decommissioning'), end(4, 6), of(5, 'shipping', 4)], 'ended after it left': [of(3, 'shipping', 10), end(5, 10)],
    'came back and was destroyed': [of(3, 'shipping', 10), of(4, 'receiving', 10), end(5, 10)], 'one instant': [end(5, 10), of(5, 'inspecting', 10)], 'said to be disposed of': [end(3, 6), see(5, 'storing', undefined, { quantityList: amount(6), disposition: 'disposed' })],
    'another unit': [event('ObjectEvent', 3, { action: 'DELETE', bizStep: 'destroying', quantityList: [{ epcClass: LOT, quantity: 6, uom: 'KGM' }] }), of(5, 'inspecting', 10)] };
  for (const [name, events] of Object.entries(quiet)) assert.ok(!reasons(run([made, ...events])).includes('GONE_BEFORE_SCAN'), name);
  // Sold is not destroyed: the customer brings it back, and it is sold again.
  const sold = hour => see(hour, 'retail_selling', [unit(1)], { action: 'DELETE' }), back = see(4, 'receiving', [unit(1)], { disposition: 'returned' }), units = make(2, [unit(1), unit(2)]);
  assert.deepEqual(reasons(run([units, sold(3), back, sold(6)])), []);
  assert.deepEqual(reasons(run([units, see(3, 'destroying', [unit(1)], { action: 'DELETE' }), back])), ['GONE_BEFORE_SCAN']);
});

test('a truck that is scanned again and again needs memory for its scans, not for each pallet of each scan', async () => {
  const many = (n, of) => Array.from({ length: n }, (_, i) => of(i)), units = many(300, i => unit(i + 1));
  const events = [make(1, units), pack(2, 'ADD', TRUCK, [...units, ...many(300, i => own('pallet/' + i))]), ...many(300, () => see(3, 'staging_outbound', [TRUCK]))];
  const code = "const { workerData: { kit, document, root }, parentPort } = require('node:worker_threads');" +
    "const { history } = require(kit + 'history.cjs'), { trace } = require(kit + 'trace.cjs'); parentPort.postMessage(trace(history([document]), root).notLeft.things);";
  const things = await new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 200 }, workerData: { kit: path.join(__dirname, '../kits/full/epcis/'), document: doc(events), root: RAW } });
    worker.on('message', resolve);
    worker.on('error', reject); // 300 times 300 times 300 names were more than a gigabyte
  });
  assert.equal(things, 300);
});

test('an amount that was taken off its number at one step and destroyed at another can be one end, written down twice', () => {
  const LOT = 'https://id.gs1.org/01/09521234543213/10/L1', amount = quantity => ({ quantityList: [{ epcClass: LOT, quantity }] });
  const made = event('TransformationEvent', 1, { inputQuantityList: KILOS, outputQuantityList: amount(10).quantityList, bizStep: 'commissioning' });
  const off = (hour, quantity) => see(hour, 'decommissioning', undefined, { action: 'DELETE', ...amount(quantity) }), destroyed = (hour, quantity) => see(hour, 'destroying', undefined, { action: 'DELETE', ...amount(quantity) });
  const rest = events => { const out = run([made, ...events]); return [out.lots.find(x => x.id === LOT).notLeft?.map(x => x.quantity) ?? null, reasons(out)]; };
  const asks = [null, ['LOT_MAY_BE_COUNTED_TWICE']], shipped = quantity => see(9, 'shipping', undefined, amount(quantity));
  for (const events of [[off(2, 4), destroyed(3, 4)], [destroyed(2, 4), off(3, 4)], [destroyed(2, 4), off(2, 4)], [off(2, 2), off(3, 2), destroyed(4, 4)], [off(2, 4), off(3, 1), destroyed(4, 4)], [off(2, 4), destroyed(3, 4), shipped(2)]]) {
    assert.deepEqual(rest(events), asks);
  }
  // Two steps with different amounts, one step twice, one end only.
  assert.deepEqual([[off(2, 3), destroyed(3, 4)], [destroyed(2, 4), destroyed(3, 4)], [destroyed(2, 4)]].map(rest), [[[3], []], [[2], []], [[6], []]]);
  // Not enough was made for both: the same goods, so they count once.
  assert.deepEqual([[off(2, 4), destroyed(3, 4), shipped(6)], [off(2, 4), destroyed(3, 4), shipped(4)], [off(2, 6), destroyed(3, 6)]].map(rest), [[[], []], [[2], []], [[4], []]]);
});
