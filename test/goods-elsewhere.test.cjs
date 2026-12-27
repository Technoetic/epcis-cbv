'use strict';

// Goods without a departure that the documents show at another company. The
// expected answers were written down before the code. A location number (GLN)
// starts with the prefix of its company, which has six digits or more.
// Synthetic documents only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace, lineageLeadTime } = require('../kits/full/epcis/trace.cjs');
const { otherCompany } = require('../kits/full/epcis/joins.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');

const W = 'https://id.gs1.org/', digit = n => (10 - [...n].reduce((sum, x, i) => sum + Number(x) * (i % 2 ? 3 : 1), 0) % 10) % 10;
const gln = n => W + '414/' + n + digit(n); // from twelve digits
const PLANT = gln('952123400001'), STORE = gln('952123400002'), MAKER = gln('952444400001'), CUSTOMER = gln('952999900001'), LAB = gln('952555500001');
const RAW = W + '01/09521000000001/10/RAW1', UNIT = W + '01/09521234543213', LOT = UNIT + '/10/L1', PALLET = W + '00/095201234567891235';
const S = n => UNIT + '/21/' + n, Z = n => W + '01/09521000000001/21/Z' + n, OF_LOT = n => LOT + '/21/' + n, PART = n => W + '01/09521234000013/21/P' + n;
const CASES = W + '01/19521234543210/10/L1', BOX = W + '00/095201234567891242', BOTH = { readPoint: { id: PLANT }, bizLocation: { id: CUSTOMER } };
let count = 0;
const event = (type, hour, place, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++count).padStart(12, '0'),
  eventTime: '2026-12-01T' + String(hour).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00',
  ...(typeof place === 'object' ? place : place && { readPoint: { id: place }, bizLocation: { id: place } }), ...more });
const kg = quantity => [{ epcClass: RAW, quantity, uom: 'KGM' }], pieces = quantity => ({ quantityList: [{ epcClass: LOT, quantity }] });
const make = (hour, place, out = [S(1)], more = {}) => event('TransformationEvent', hour, place, { bizStep: 'commissioning', inputQuantityList: kg(5), outputEPCList: out, ...more });
const lot = (hour, place, quantity = 40) => event('TransformationEvent', hour, place, { bizStep: 'commissioning', inputQuantityList: kg(5), outputQuantityList: [{ epcClass: LOT, quantity }] });
const scan = (hour, bizStep, place, what = [S(1)], more = {}) => event('ObjectEvent', hour, place, { action: 'OBSERVE', ...(bizStep && { bizStep }), ...(Array.isArray(what) ? { epcList: what } : what), ...more });
const pack = (hour, place, parentID, childEPCs, action = 'ADD') => event('AggregationEvent', hour, place, { action, parentID, ...(childEPCs && { childEPCs }), bizStep: action === 'DELETE' ? 'unpacking' : 'packing' });
const raw = (hour, bizStep, place, quantity = 5, action = 'OBSERVE') => scan(hour, bizStep, place, { quantityList: kg(quantity) }, { action });
const build = (hour, place, inputEPCList, out = [S(1)], more = {}) => make(hour, place, out, { inputQuantityList: undefined, inputEPCList, ...more });
const doc = eventList => ({ '@context': ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld', { ext: 'https://example.com/ns/' }], type: 'EPCISDocument',
  schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList } });
const home = 'https://mes.acme.example/hall/1', shed = 'https://wms.acme.example/bay/2', away = 'https://wms.other.example/bay/9';

// name: [events, who is named and where, or null for no such alert, the other alerts, root]
const cases = {
  // The documents show it at another company.
  ...Object.fromEntries(['storing', 'stocking', 'inspecting', 'installing', 'unloading', 'holding', 'packing', 'cycle_counting']
    .map(step => [step, () => [[make(1, PLANT), scan(5, step, CUSTOMER)], [S(1), CUSTOMER]]])),
  'a reading of a sensor': () => [[make(1, PLANT), scan(5, 'sensor_reporting', CUSTOMER, undefined, { sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4, uom: 'CEL' }] }] })], [S(1), CUSTOMER]],
  'a step of their own': () => [[make(1, PLANT), scan(5, 'https://example.com/steps/shelf', CUSTOMER)], [S(1), CUSTOMER], ['UNKNOWN_BUSINESS_STEP']],
  'no step at all': () => [[make(1, PLANT), scan(5, null, CUSTOMER)], [S(1), CUSTOMER], ['OBSERVED_WITHOUT_STEP']],
  'packed there': () => [[make(1, PLANT), pack(5, CUSTOMER, PALLET, [S(1)])], [S(1), CUSTOMER]],
  'on a pallet that is scanned there': () => [[make(1, PLANT), pack(2, PLANT, PALLET, [S(1)]), scan(5, 'storing', CUSTOMER, [PALLET])], [S(1), CUSTOMER]],
  'on a pallet to which they add something': () => [[make(1, PLANT), pack(2, PLANT, PALLET, [S(1)]), pack(5, CUSTOMER, PALLET, [Z(9)])], [S(1), CUSTOMER]],
  'on a pallet from which they take something': () => [[make(1, PLANT, [S(1), S(2)]), pack(2, PLANT, PALLET, [S(1), S(2)]), pack(5, CUSTOMER, PALLET, [S(2)], 'DELETE')], [S(1), CUSTOMER, 2]],
  'built in there': () => [[make(1, PLANT), event('AssociationEvent', 5, CUSTOMER, { action: 'ADD', parentID: 'https://example.com/machine/7', childEPCs: [S(1)], bizStep: 'installing' })], [S(1), CUSTOMER]],
  'used there': () => [[make(1, PLANT), make(5, CUSTOMER, [Z(1)], { inputQuantityList: undefined, inputEPCList: [S(1)] })], [S(1), CUSTOMER]],
  'stored and used there, asked for itself': () => [[make(1, PLANT), scan(4, 'storing', CUSTOMER), make(5, CUSTOMER, [Z(1)], { inputQuantityList: undefined, inputEPCList: [S(1)] })], [S(1), CUSTOMER], [], S(1)],
  'arrived and used there': () => [[make(1, PLANT), scan(4, 'receiving', CUSTOMER), make(5, CUSTOMER, [Z(1)], { inputQuantityList: undefined, inputEPCList: [S(1)] }), scan(6, 'shipping', CUSTOMER, [Z(1)])], [S(1), CUSTOMER]],
  'reworked there, asked for itself': () => [[make(1, PLANT), make(5, CUSTOMER, [S(1)], { bizStep: 'repairing', inputQuantityList: undefined, inputEPCList: [S(1), Z(3)] })], [S(1), CUSTOMER], [], S(1)],
  'a lot by amount': () => [[lot(1, PLANT), scan(3, 'storing', PLANT, pieces(40)), scan(5, 'storing', CUSTOMER, pieces(15))], [LOT, CUSTOMER]],
  'a part of a lot there, the rest counted at home': () => [[lot(1, PLANT), scan(5, 'storing', CUSTOMER, pieces(15)), scan(6, 'cycle_counting', PLANT, pieces(25))], [LOT, CUSTOMER]],
  'a lot in a shop that sold some': () => [[lot(1, PLANT), scan(5, 'stocking', CUSTOMER, pieces(40)), scan(6, 'retail_selling', CUSTOMER, pieces(10))], [LOT, CUSTOMER]],
  'a lot that was used there': () => [[lot(1, PLANT), make(5, CUSTOMER, [Z(1)], { inputQuantityList: [{ epcClass: LOT, quantity: 40 }] })], [LOT, CUSTOMER]],
  'asked for the product': () => [[make(1, PLANT), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER], [], S(1)],
  'asked for the lot': () => [[lot(1, PLANT), scan(5, 'storing', CUSTOMER, pieces(40))], [LOT, CUSTOMER], [], LOT],
  'asked for the pallet': () => [[pack(2, PLANT, PALLET, [Z(1)]), scan(5, 'storing', CUSTOMER, [PALLET])], [PALLET, CUSTOMER], [], PALLET],
  'bought material that is stored at a third company': () => [[raw(1, 'receiving', PLANT, 50), make(2, PLANT, [S(1)]), scan(3, 'shipping', PLANT), raw(5, 'storing', CUSTOMER, 45)], [RAW, CUSTOMER]],
  'material of a maker, used here, the rest at a third company': () => [[raw(1, 'commissioning', MAKER, 50, 'ADD'), make(2, PLANT), scan(3, 'shipping', PLANT), raw(5, 'storing', CUSTOMER, 45)], [RAW, CUSTOMER]],
  'material of a maker that is stored here and not used': () => [[raw(1, 'commissioning', MAKER, 5, 'ADD'), raw(3, 'storing', PLANT)], [RAW, PLANT]],
  'two domains': () => [[make(1, home), scan(5, 'storing', away)], [S(1), away]],
  'a hall with an address and the number of its site': () => [[{ ...make(1, PLANT), bizLocation: { id: home } }, scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  'to a laboratory and on to a customer': () => [[make(1, PLANT), scan(3, 'inspecting', LAB), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  // A record that names the places of two companies does not make them one site.
  'somebody else was scanned at the door of one company and in the hall of another': () => [[make(1, PLANT), scan(3, 'storing', BOTH, [Z(9)]), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  'another unit was shipped with the customer as its bizLocation': () => [[make(1, PLANT, [S(1), S(2)]), scan(3, 'shipping', BOTH, [S(2)]), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  // What a process takes with a container is there as well.
  'used there inside a pallet': () => [[make(1, PLANT), pack(2, PLANT, PALLET, [S(1)]), build(5, CUSTOMER, [PALLET], [Z(1)])], [S(1), CUSTOMER]],
  'a lot used there in a box on a pallet': () => [[lot(1, PLANT), event('AggregationEvent', 2, PLANT, { action: 'ADD', parentID: BOX, childQuantityList: pieces(40).quantityList, bizStep: 'packing' }),
    pack(3, PLANT, PALLET, [BOX]), build(5, CUSTOMER, [PALLET], [Z(1)])], [LOT, CUSTOMER]],
  // A lot and its serials.
  'a lot made by amount, one of its serials there': () => [[lot(1, PLANT), scan(5, 'storing', CUSTOMER, [OF_LOT(1)])], [S(1), CUSTOMER]],
  'the same, the lot was only commissioned': () => [[scan(1, 'commissioning', PLANT, pieces(40), { action: 'ADD' }), scan(5, 'storing', CUSTOMER, [OF_LOT(1)])], [S(1), CUSTOMER], [], LOT],
  'more of a lot there than had left': () => [[lot(1, PLANT), scan(3, 'shipping', PLANT, pieces(15)), scan(4, 'receiving', CUSTOMER, pieces(15)), scan(5, 'storing', LAB, pieces(25))], [LOT, LAB]],
  'one serial shipped, the whole lot there': () => [[lot(1, PLANT), scan(3, 'shipping', PLANT, [OF_LOT(1)]), scan(5, 'storing', CUSTOMER, pieces(40))], [LOT, CUSTOMER]],
  'a weight that is more than another scale explains': () => [[raw(1, 'receiving', PLANT, 1000), raw(2, 'shipping', PLANT, 500), raw(5, 'storing', CUSTOMER, 560)], [RAW, CUSTOMER]],
  'more units there than went into the cases that left': () => [[lot(1, PLANT), make(2, PLANT, undefined, { bizStep: 'packing', inputQuantityList: pieces(20).quantityList, outputEPCList: undefined, outputQuantityList: [{ epcClass: CASES, quantity: 2 }] }),
    scan(3, 'shipping', PLANT, { quantityList: [{ epcClass: CASES, quantity: 2 }] }), scan(5, 'stocking', CUSTOMER, pieces(30))], [LOT, CUSTOMER]],
  // A part in a product.
  'a part seen there, its product not seen leaving': () => [[make(1, PLANT, [PART(1)]), build(2, PLANT, [PART(1)]), scan(5, 'inspecting', CUSTOMER, [PART(1)])], [PART(1), CUSTOMER]],
  'a part taken out of the product there, then at a third company': () => [[make(1, PLANT, [PART(1)]), build(2, PLANT, [PART(1)]), scan(3, 'shipping', PLANT), build(5, CUSTOMER, [S(1)], [PART(1), Z(3)], { bizStep: 'disassembling' }), scan(6, 'storing', LAB, [PART(1)])], [PART(1), LAB]],
  // Other ways out.
  'collected, and stored there without an arrival': () => [[make(1, PLANT), scan(3, 'collecting', PLANT), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  'sold, brought back, and then at another company': () => [[make(1, PLANT), scan(2, 'retail_selling', PLANT), scan(3, 'receiving', PLANT, undefined, { disposition: 'returned' }), scan(5, 'storing', CUSTOMER)], [S(1), CUSTOMER]],
  // The making was written down in the evening.
  'stored there before it was booked as made': () => [[scan(3, 'storing', CUSTOMER), make(6, PLANT)], [S(1), CUSTOMER]],
  'the same, asked for itself': () => [[scan(3, 'storing', CUSTOMER), make(6, PLANT)], [S(1), CUSTOMER], [], S(1)],
  // Complete, or nobody can tell.
  'a contract maker whose records name the door of the owner': () => [[make(1, BOTH), scan(3, 'storing', CUSTOMER)], null],
  'material on a pallet of its maker, stored and used here': () => [[raw(0, 'commissioning', MAKER, 5, 'ADD'), event('AggregationEvent', 1, MAKER, { action: 'ADD', parentID: PALLET, childQuantityList: kg(5), bizStep: 'packing' }), scan(2, 'storing', PLANT, [PALLET]), build(3, PLANT, [PALLET])], null],
  'a lot shipped by amount, one of its serials seen here and there': () => [[lot(1, PLANT), scan(2, 'inspecting', PLANT, [OF_LOT(1)]), scan(3, 'shipping', PLANT, pieces(40)), scan(5, 'storing', CUSTOMER, [OF_LOT(1)])], null],
  'serials shipped, the customer counts them as an amount': () => [[lot(1, PLANT), scan(3, 'shipping', PLANT, [OF_LOT(1), OF_LOT(2)]), scan(5, 'cycle_counting', CUSTOMER, pieces(2))], null],
  'a weight that another scale reads': () => [[raw(1, 'receiving', PLANT, 1000), raw(2, 'shipping', PLANT, 500), raw(5, 'storing', CUSTOMER, 503.5)], null],
  'units that a process put into cases, and the customer opens them': () => [[lot(1, PLANT), make(2, PLANT, undefined, { bizStep: 'packing', inputQuantityList: pieces(40).quantityList, outputEPCList: undefined, outputQuantityList: [{ epcClass: CASES, quantity: 4 }] }),
    scan(3, 'shipping', PLANT, { quantityList: [{ epcClass: CASES, quantity: 4 }] }), scan(5, 'stocking', CUSTOMER, pieces(40))], null],
  'one lot number made at two companies': () => [[lot(1, PLANT), lot(2, MAKER), scan(3, 'storing', MAKER, pieces(40))], null],
  ...Object.fromEntries([['', RAW], [', asked for itself', PART(1)]].map(([more, root]) => ['a part in a product that was shipped' + more, () => [[make(1, PLANT, [PART(1)]), build(2, more ? undefined : PLANT, [PART(1)], [S(2)]), build(3, PLANT, [S(2)]),
    scan(4, 'shipping', PLANT), scan(5, 'inspecting', CUSTOMER, [PART(1)])], null, [], root]])),
  'sold, then at a service': () => [[make(1, PLANT), scan(2, 'retail_selling', PLANT), scan(5, 'inspecting', LAB)], null],
  'sold and brought back to another company': () => [[make(1, PLANT), scan(2, 'retail_selling', PLANT), scan(4, 'receiving', LAB, undefined, { disposition: 'returned' }), scan(5, 'storing', LAB)], null],
  'collected at a customer and received by a recycler': () => [[scan(1, 'collecting', CUSTOMER), scan(2, 'receiving', LAB), scan(3, 'storing', LAB)], null, [], S(1)],
  'the number was printed by another company, asked for itself': () => [[scan(0, 'encoding', LAB, undefined, { action: 'ADD' }), make(1, PLANT), scan(3, 'storing', PLANT)], null, [], S(1)],
  'a box that was there on a pallet and is back': () => [[make(1, PLANT), pack(2, PLANT, BOX, [S(1)]), pack(3, PLANT, PALLET, [BOX]), pack(5, CUSTOMER, PALLET, [Z(9)]), pack(7, PLANT, BOX, [Z(8)])], null],
  'only made': () => [[make(1, PLANT)], null],
  'halls of one site': () => [[make(1, PLANT + '/254/line-1'), scan(5, 'storing', PLANT + '/254/store')], null],
  'two sites under one company prefix': () => [[make(1, PLANT), scan(5, 'storing', STORE)], null],
  'lines of one host': () => [[make(1, home), scan(5, 'storing', 'https://mes.acme.example/hall/2')], null],
  'two systems of one domain': () => [[make(1, home), scan(5, 'storing', shed)], null],
  'a number and an address': () => [[make(1, PLANT), scan(5, 'storing', away)], null],
  'no places': () => [[make(1), scan(5, 'storing')], null],
  'a place on one side only': () => [[make(1), scan(5, 'storing', CUSTOMER)], null],
  'shipped before': () => [[make(1, PLANT), scan(3, 'shipping', PLANT), scan(5, 'storing', CUSTOMER)], null],
  'shipped later': () => [[make(1, PLANT), scan(3, 'storing', CUSTOMER), scan(5, 'shipping', CUSTOMER)], null],
  'a part of a lot shipped': () => [[lot(1, PLANT), scan(3, 'shipping', PLANT, pieces(15)), scan(5, 'storing', CUSTOMER, pieces(15))], null],
  'sold in a shop': () => [[make(1, PLANT), scan(3, 'stocking', CUSTOMER), scan(5, 'retail_selling', CUSTOMER)], null],
  'a lot of which a shop only sold some': () => [[lot(1, PLANT), scan(5, 'retail_selling', CUSTOMER, pieces(10))], null],
  'destroyed at a recycler': () => [[make(1, PLANT), scan(4, 'inspecting', CUSTOMER), scan(5, 'destroying', CUSTOMER, undefined, { action: 'DELETE' })], null],
  'destroyed at a recycler, only observed': () => [[make(1, PLANT), scan(5, 'destroying', CUSTOMER, undefined, { disposition: 'destroyed' })], null],
  'destroyed in a process at a recycler': () => [[make(1, PLANT), event('TransformationEvent', 5, CUSTOMER, { bizStep: 'destroying', transformationID: 'https://example.com/run/1', inputEPCList: [S(1)] })], null],
  'a part of a lot destroyed at a recycler': () => [[lot(1, PLANT), scan(5, 'destroying', CUSTOMER, pieces(5), { action: 'DELETE' })], null],
  'in a laboratory and back': () => [[make(1, PLANT), scan(3, 'inspecting', LAB), scan(5, 'storing', PLANT)], null],
  'on a pallet in a laboratory and back, then packed on': () => [[make(1, PLANT), pack(2, PLANT, PALLET, [S(1)]), scan(3, 'inspecting', LAB, [PALLET]), pack(5, PLANT, PALLET, [Z(9)])], null],
  'an order written at the customer': () => [[make(1, PLANT), event('TransactionEvent', 5, CUSTOMER, { action: 'ADD', epcList: [S(1)], bizStep: 'inspecting', bizTransactionList: [{ type: 'po', bizTransaction: 'https://example.com/po/7' }] })], null],
  'arrived without a departure': () => [[make(1, PLANT), scan(5, 'receiving', CUSTOMER)], null, ['ARRIVED_WITHOUT_LEAVING']],
  'material that was shipped and received': () => [[raw(1, 'commissioning', MAKER, 5, 'ADD'), raw(2, 'shipping', MAKER), raw(3, 'receiving', PLANT), make(4, PLANT), scan(5, 'shipping', PLANT)], null],
  'material that its maker commissioned and this plant used': () => [[raw(1, 'commissioning', MAKER, 5, 'ADD'), make(4, PLANT), scan(5, 'shipping', PLANT)], null],
  'a part that its maker commissioned and this plant used': () => [[scan(1, 'commissioning', MAKER, [Z(1)], { action: 'ADD' }), make(4, PLANT, [S(1)], { inputQuantityList: undefined, inputEPCList: [Z(1)] }), scan(5, 'shipping', PLANT)], null, [], Z(1)],
  ...Object.fromEntries(['receiving', 'storing'].flatMap(step => [
    [step + ' and using material of which its maker recorded only the making', () => [[raw(1, 'commissioning', MAKER, 5, 'ADD'), raw(3, step, PLANT), make(4, PLANT), scan(5, 'shipping', PLANT)], null]],
    [step + ' and using such a part', () => [[scan(1, 'commissioning', MAKER, [Z(1)], { action: 'ADD' }), scan(3, step, PLANT, [Z(1)]),
      make(4, PLANT, [S(1)], { inputQuantityList: undefined, inputEPCList: [Z(1)] }), scan(5, 'shipping', PLANT)], null, [], Z(1)]]])),
  'material delivered to two companies': () => [[raw(1, 'receiving', PLANT, 50), raw(2, 'receiving', CUSTOMER, 50), raw(3, 'storing', CUSTOMER, 50), make(4, PLANT), scan(5, 'shipping', PLANT)], null],
  'goods of somebody else there': () => [[make(1, PLANT), scan(5, 'storing', CUSTOMER, [S(77)])], null],
};

for (const [name, build] of Object.entries(cases)) {
  test('goods elsewhere: ' + name, () => {
    const [events, expected, others = [], root = RAW] = build(), out = trace(history([doc(events)]), root);
    const said = out.alerts.filter(a => a.reason === 'ELSEWHERE_WITHOUT_LEAVING');
    assert.deepEqual(said.map(a => [a.examples[0].id, a.examples[0].place, ...(a.count > 1 ? [a.count] : [])]), expected ? [expected] : []);
    if (expected) assert.equal(events.some(e => e.eventID === said[0].examples[0].eventID), true);
    assert.deepEqual(out.alerts.map(a => a.reason).filter(r => r !== 'ELSEWHERE_WITHOUT_LEAVING'), others);
    assert.equal(out.reviewRequired, out.alerts.length > 0);
  });
}

test('two sites belong to two companies only when nobody can doubt it', () => {
  const at = host => 'https://' + host + '/place/1', G = PLANT;
  const pairs = [
    // Location numbers: the first six digits.
    [G, CUSTOMER, true], [G, LAB, true], [G, gln('952123900001'), false], [G, gln('952124400001'), true],
    [G, G, false], [G, STORE, false], [G, CUSTOMER.replace('/414/', '/417/'), false],
    // A number, an address and a URN cannot be compared.
    [G, at('other.example'), false], [G, 'urn:example:place:7', false], ['urn:example:place:7', 'urn:example:place:8', false], [at('acme.example'), 'geo:37.5,127.0', false],
    // Addresses: the domain.
    [at('acme.example'), at('other.example'), true], [at('mes.acme.example'), at('wms.other.example'), true], [at('acme.co.kr'), at('other.co.kr'), true],
    [at('mes.acme.co.kr'), at('mes.other.co.kr'), true], [at('acme.com.au'), at('other.com.au'), true], [at('acme.or.jp'), at('other.or.jp'), true], [at('acme.co.kr'), at('acme.or.kr'), true],
    [at('acme.example'), 'http://acme.example/b', false], [at('acme.example'), 'https://acme.example:8443/b', false], [at('acme.example'), at('mes.acme.example'), false],
    [at('mes.acme.example'), at('wms.acme.example'), false], [at('mes.acme.co.kr'), at('wms.acme.co.kr'), false], [at('acme.co.kr'), at('mes.acme.co.kr'), false],
    [at('a.mes.acme.example'), at('wms.acme.example'), false], [at('acme.example'), at('notacme.example'), true], [at('co.kr'), at('co.kr') + '/b', false],
    // Hosts that say nothing about a company.
    [at('mes'), at('wms'), false], [at('mes'), at('wms.other.example'), false], [at('10.0.0.7'), at('10.0.0.8'), false], [at('192.168.0.7'), at('acme.example'), false],
    [at('mes.local'), at('wms.local'), false], [at('plant.internal'), at('store.lan'), false], [at('localhost'), at('acme.example'), false],
    [W + 'place/1', at('acme.example'), false], [at('user@mes.acme.example'), at('wms.acme.example'), false],
  ];
  assert.ok(pairs.length >= 30);
  for (const [a, b, expected] of pairs) assert.deepEqual([otherCompany(a, b), otherCompany(b, a)], [expected, expected], a + ' and ' + b);
});

test('goods that were not seen leaving say where they were last seen', () => {
  const ask = (events, root = RAW) => { const out = trace(history([doc(events)]), root); return [out.notices.find(n => n.reason === 'NOT_SEEN_LEAVING'), out]; };
  const units = [1, 2, 3, 4].map(S);
  // Two sites that may be of one company, an address, and one without a place since it was made.
  const [some, out] = ask([make(1, PLANT, units), scan(3, 'storing', STORE, units.slice(0, 2)), scan(4, 'storing', away, [S(3)])]);
  assert.deepEqual(some, { reason: 'NOT_SEEN_LEAVING', count: 4, examples: units, lastSeen: [{ place: STORE, count: 2 }, { place: PLANT, count: 1 }, { place: away, count: 1 }] });
  assert.deepEqual(out.alerts, []);
  // A scan without a place leaves the last known one; without any place there is no field.
  assert.deepEqual(ask([make(1, PLANT), scan(3, 'storing')])[0].lastSeen, [{ place: PLANT, count: 1 }]);
  assert.deepEqual(ask([make(1), scan(3, 'storing')])[0], { reason: 'NOT_SEEN_LEAVING', count: 1, examples: [S(1)] });
  assert.deepEqual(ask([make(1, undefined, [S(1), S(2)]), scan(3, 'storing', PLANT, [S(2)])])[0].lastSeen, [{ place: PLANT, count: 1 }]);
  // A place that cannot be read is none.
  assert.equal(ask([make(1, 'https://acme.example/414/9521234000012')])[0].lastSeen, undefined);
  // At most five places, the most goods first.
  const many = Array.from({ length: 9 }, (_, i) => S(i + 1)), sites = ['952999900001', '952555500001', '952444400001', '952123400002', '952123900001', '952124400001'].map(gln);
  const spread = ask([make(1, PLANT, many), ...many.map((id, i) => scan(3 + i, 'storing', sites[Math.max(0, i - 3)], [id]))])[0].lastSeen;
  assert.deepEqual([spread.length, spread[0]], [5, { place: sites[0], count: 4 }]);
  // Of a lot that has left in part, the rest is where it had been, not at the customer.
  const part = [lot(1, PLANT), scan(2, 'storing', STORE, pieces(40)), scan(3, 'shipping', STORE, pieces(15)), scan(4, 'receiving', CUSTOMER, pieces(15)), scan(5, 'storing', CUSTOMER, pieces(15))];
  assert.deepEqual([ask(part)[0].lastSeen, ask(part)[1].alerts], [[{ place: STORE, count: 1 }], []]);
  // A lot can be in several places: back from the last record, until the amounts are all of it.
  const spots = events => ask(events)[0].lastSeen.map(x => [x.place, x.count]);
  assert.deepEqual(spots([lot(1, PLANT), scan(3, 'storing', away, pieces(15)), scan(5, 'cycle_counting', PLANT, pieces(25))]), [[PLANT, 1], [away, 1]]);
  assert.deepEqual(spots([lot(1, PLANT), scan(3, 'storing', away, pieces(15))]), [[PLANT, 1], [away, 1]]);
  assert.deepEqual(spots([lot(1, PLANT), scan(3, 'storing', STORE, pieces(40)), scan(5, 'storing', away, pieces(40))]), [[away, 1]]);
  assert.deepEqual(spots([lot(1, PLANT), scan(2, 'shipping', PLANT, pieces(15)), scan(3, 'storing', away, pieces(25))]), [[away, 1]]);
  // After the record the goods are in the hall, not at the door.
  assert.deepEqual(spots([make(1, PLANT), scan(3, 'storing', BOTH)]), [[CUSTOMER, 1]]);
  // More than five places are counted.
  const wide = place => ask([make(1, PLANT, many), ...many.slice(0, place).map((id, i) => scan(3 + i, 'storing', gln('95212340010' + i), [id]))])[0];
  assert.deepEqual([wide(4).lastSeen.length, wide(4).morePlaces, wide(7).lastSeen.length, wide(7).morePlaces], [5, undefined, 5, 3]);
  // As of an earlier moment.
  const both = history([doc([make(1, PLANT), scan(5, 'storing', CUSTOMER)])]);
  assert.deepEqual([trace(both, RAW, '2026-12-01T04:00:00Z').alerts, trace(both, RAW, '2026-12-01T04:00:00Z').notices[0].lastSeen], [[], [{ place: PLANT, count: 1 }]]);
});

test('the alert gives an exact count and five examples, in statusBasis too, and does not question the lead time', () => {
  const units = Array.from({ length: 7 }, (_, i) => S(i + 1)), seen = scan(5, 'storing', CUSTOMER, units), documents = [doc([make(1, PLANT, units), seen])];
  const { alerts } = trace(history(documents), RAW);
  assert.deepEqual(alerts, [{ reason: 'ELSEWHERE_WITHOUT_LEAVING', count: 7, examples: units.slice(0, 5).map(id => ({ id, place: CUSTOMER, eventID: seen.eventID })) }]);
  const basis = statusBasis(documents, { root: RAW });
  assert.deepEqual([basis.alerts, basis.reviewRequired, basis.notices[0].lastSeen], [alerts, true, [{ place: CUSTOMER, count: 7 }]]);
  assert.deepEqual(lineageLeadTime(documents, RAW).alerts, []);
});
