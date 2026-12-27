'use strict';

// Containers with a number of the company's own, and things that ended and are
// seen again. The expected answers were written down before the code: a word is
// a word of the everyday language of a warehouse, and the events follow the
// definitions of the business steps in CBV 2.0 section 7.1.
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
  '팰릿/1', '%ED%8C%8C%EB%A0%88%ED%8A%B8/1', '플라스틱상자/3', '박스/3', '출하대차/12', '용기/12', '컨테이너/1', '토트/1', '트럭/1', '차량번호/1', '화물차/1', '대차/2'.normalize('NFD')].map(own)
  .concat('urn:acme:pallet:55', 'https://user@example.com:8443/pallet/55');
const GOODS = ['gearbox/12', 'showcase/12', 'cabin/12', 'vanilla/12', 'cartridge/12', 'bracket/12', 'suitcase/12', 'binder/12', 'boxer/12', 'cartoon/12', 'palladium/12',
  'advance/12', 'human/12', 'trackpad/12', 'units/17', 'SN-0012', 'p/55', 'hu/termekek/17', '제품/17', '용기면/17', '박스테이프/17', '차량부품/17', '사용기록/17', 'SKIDDER-2'].map(own)
  .concat('urn:uuid:5d2c0a10-1111-4a70-8e21-0000000000b0', 'https://pallet.example.com/units/17', 'https://box.example/17', unit(1), SSCC, 'urn:epc:id:giai:9521234.pallet55');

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
  // Inside a pallet whose load is on record, a carton of the company says enough.
  assert.deepEqual(reasons(run([born(1, own('carton/3')), made, pack(3, 'ADD', SSCC, [own('carton/3')]), see(5, 'shipping', [SSCC])])), []);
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
