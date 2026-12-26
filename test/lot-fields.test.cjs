'use strict';

// The lot number that master data gives to the serials of an event: every name
// and form that JSON-LD allows, and what is said about one that was not read.
const test = require('node:test');
const assert = require('node:assert/strict');
const { read } = require('../kits/full/epcis/joins.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { blastRadius } = require('../kits/full/epcis/assurance.cjs');

const ITEM = 'https://id.gs1.org/01/09521234543213', unit = n => ITEM + '/21/' + n, lot = n => ITEM + '/10/' + n;
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1';
const event = (n, more) => ({ type: 'ObjectEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  eventTime: '2026-12-01T0' + n + ':00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', ...more });
const born = (more, n = 2) => event(n, { action: 'ADD', bizStep: 'commissioning', epcList: [unit(1)], ...more });
const context = ['https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
  { ext: 'https://example.com/ext/', voc: 'https://gs1.org/voc/', mda: 'urn:epcglobal:cbv:mda#' }];
const doc = events => ({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: events } });
const lots = ilmd => [...read([born({ ilmd })]).lots.keys()];

// 100 pieces of L7 by amount, one serial, and the serial leaves.
function traced(more) {
  const made = event(1, { type: 'TransformationEvent', action: undefined, bizStep: 'commissioning', inputQuantityList: [{ epcClass: RAW, quantity: 5, uom: 'KGM' }],
    outputQuantityList: [{ epcClass: lot('L7'), quantity: 100 }] });
  delete made.action;
  return trace(history([doc([made, born(more), event(3, { bizStep: 'shipping', epcList: [unit(1)] })])]), lot('L7'));
}
// The name of the field in the alert, null for an alert without one, and nothing without an alert.
const missing = more => traced(more).alerts.filter(a => a.reason === 'SERIAL_WITHOUT_LOT').map(a => a.lotField?.name ?? null);

test('a lot number is read under every name of the two lot fields', () => {
  for (const name of ['ext:lotNumber', 'cbvmda:lotNumber', 'mda:lotNumber', 'urn:epcglobal:cbv:mda:lotNumber', 'urn:epcglobal:cbv:mda#lotNumber', 'urn:epcglobal:cbv:mdalotNumber',
    'gs1:hasBatchLotNumber', 'voc:hasBatchLotNumber', 'https://gs1.org/voc/hasBatchLotNumber', 'https://ref.gs1.org/voc/hasBatchLotNumber', 'https://example.com/ext/lotNumber']) {
    assert.deepEqual(lots({ [name]: 'L7' }), [lot('L7')], name);
    assert.deepEqual([traced({ ilmd: { [name]: 'L7' } }).shipped, missing({ ilmd: { [name]: 'L7' } })], [[unit(1)], []], name);
  }
});

test('a lot number may be a typed value, a list or a whole number', () => {
  for (const [value, numbers] of [['L7', ['L7']], [' L7 ', ['L7']], [{ '@value': 'L7' }, ['L7']], [{ '@value': 'L7', '@type': 'xsd:string' }, ['L7']], [['L6', 'L7'], ['L6', 'L7']],
    [[{ '@value': 'L7' }], ['L7']], [4711, ['4711']], [0, ['0']], [{ '@value': 4711 }, ['4711']], ['0100', ['0100']]]) {
    assert.deepEqual(lots({ 'ext:lotNumber': value }), numbers.map(lot), JSON.stringify(value));
  }
  for (const value of ['', ' ', 7.5, -7, true, null, [], {}, { 'ext:is': 'L7' }, { '@id': 'https://example.com/L7' }]) {
    assert.deepEqual(lots({ 'ext:lotNumber': value }), [], JSON.stringify(value));
    assert.deepEqual(missing({ ilmd: { 'ext:lotNumber': value } }), ['ilmd.ext:lotNumber'], JSON.stringify(value));
  }
});

test('the identifier of a lot is as good as its number', () => {
  const urn = 'urn:epc:class:lgtin:9521234.054321.';
  for (const [value, numbers] of [[urn + 'L7', ['L7']], [lot('L7'), ['L7']], ['https://example.com/01/09521234543213/10/L7?x=1', ['L7']], [{ '@id': lot('L7') }, ['L7']],
    [lot('L7') + '/21/9', ['L7']], [[urn + 'L6', 'L7'], ['L6', 'L7']], [lot('A%2FB'), ['A%2FB']]]) {
    assert.deepEqual(lots({ 'ext:lotNumber': value }), numbers.map(lot), JSON.stringify(value));
  }
  assert.deepEqual([traced({ ilmd: { 'cbvmda:lotNumber': urn + 'L7' } }).shipped, missing({ ilmd: { 'cbvmda:lotNumber': urn + 'L7' } })], [[unit(1)], []]);
  // A lot of another item, an address that names no lot, and an element string say nothing about these serials.
  for (const value of ['https://id.gs1.org/01/09521000000001/10/L7', ITEM, 'https://example.com/lots/L7', 'urn:epc:class:lgtin:9521234.L7', '(01)09521234543213(10)L7']) {
    assert.deepEqual(lots({ 'ext:lotNumber': value }), [], value);
    assert.deepEqual(missing({ ilmd: { 'ext:lotNumber': value } }), ['ilmd.ext:lotNumber'], value);
  }
  assert.deepEqual(lots({ 'ext:lotNumber': ['https://id.gs1.org/01/09521000000001/10/L8', 'L7'] }), [lot('L7')]);
});

test('a word for an unknown lot is no lot number', () => {
  for (const value of ['n/a', 'N/A', 'none', 'NULL', 'unknown', 'Unknown', 'undefined', 'TBD', '-', '--', '?', '???', '\uC5C6\uC74C', '\uBBF8\uC0C1', ' - ']) {
    assert.deepEqual([lots({ 'ext:lotNumber': value }), missing({ ilmd: { 'ext:lotNumber': value } })], [[], ['ilmd.ext:lotNumber']], value);
  }
  for (const value of ['NA', 'NONE1', 'UNKNOWN-7', 'A-', '0', 'L-7', 'TBD2', 'urn7']) {
    assert.deepEqual([lots({ 'ext:lotNumber': value }), missing({ ilmd: { 'ext:lotNumber': value } })], [[lot(value)], []], value);
  }
});

test('the alert names a field that looks like a lot number', () => {
  for (const name of ['cbvmda:lotNo', 'ext:lot', 'ext:Lot', 'ext:batchNo', 'ext:batch', 'ext:batchLot', 'ext:LOT_NO', 'ext:lotID', 'ext:productLotNumber', 'ext:\uB85C\uD2B8\uBC88\uD638', 'https://example.com/ext/lot']) {
    assert.deepEqual(missing({ ilmd: { [name]: 'L7' } }), ['ilmd.' + name], name);
  }
  for (const name of ['ext:slot', 'ext:pilotNo', 'ext:lotSize', 'ext:batchQuantity', 'ext:batchDate', 'ext:colour', 'ext:allotment']) assert.deepEqual(missing({ ilmd: { [name]: 'L7' } }), [null], name);
  assert.deepEqual(missing({}), [null]);
  // In a field of your own, or beside ilmd, the lot was not meant for this reader.
  assert.deepEqual(missing({ ilmd: { 'ext:product': { 'ext:lotNumber': 'L7' } } }), ['ilmd.ext:product.ext:lotNumber']);
  assert.deepEqual(missing({ ilmd: { 'ext:product': [{ 'ext:lotNumber': 'L7' }] } }), ['ilmd.ext:product.ext:lotNumber']);
  assert.deepEqual(missing({ 'ext:lotNumber': 'L7' }), ['ext:lotNumber']);
  // One lot number that can be read is enough.
  assert.deepEqual(missing({ ilmd: { 'ext:lotNo': 'A', 'ext:lotNumber': 'L7' } }), []);
});

test('the alert says which event has the field, and a scan of a serial gives it no lot', () => {
  const out = traced({ ilmd: { 'cbvmda:lotNo': 'L7' } });
  assert.deepEqual([out.reviewRequired, out.alerts.find(a => a.reason === 'SERIAL_WITHOUT_LOT').lotField], [true, { eventID: born({}).eventID, name: 'ilmd.cbvmda:lotNo' }]);
  const at = n => ({ eventID: event(n).eventID, name: 'ext:lotNumber' }), scanned = (n, more) => event(n, { epcList: [unit(1)], 'ext:lotNumber': 'L7', ...more });
  // What a scan says is no more than a hint, and the event that made the serial has the first word.
  const scan = read([scanned(1), scanned(3)]);
  assert.deepEqual([scan.lots.size, [...scan.lotFields]], [0, [[unit(1), at(1)]]]);
  assert.deepEqual(read([scanned(1), born({ 'ext:lotNumber': 'L7' })]).lotFields.get(unit(1)), at(2));
  assert.deepEqual(read([born({ ilmd: { 'ext:lotNumber': 'L8' } }), scanned(3)]).lots.has(lot('L7')), false);
  // Beside what went in, the number belongs to what came out.
  const used = event(1, { type: 'TransformationEvent', inputEPCList: [unit(1)], outputEPCList: [unit(2)], ilmd: { 'ext:lotNo': 'L7' } });
  delete used.action;
  assert.deepEqual([...read([used]).lotFields.keys()], [unit(2)]);
});

test('the recall scope names a serial that may be of an affected lot, and what was made of it is not lost without a word', () => {
  const step = (n, input, output) => { const ev = event(n, { type: 'TransformationEvent', bizStep: 'assembling', ...input, ...output }); delete ev.action; return ev; };
  const amount = (id, quantity) => ({ epcClass: id, quantity }), next = 'https://id.gs1.org/01/09521000000001/21/P1';
  const made = (n = 1, id = lot('L7')) => step(n, { inputQuantityList: [amount(RAW, 5)] }, { outputQuantityList: [amount(id, 100)] }), used = step(5, { inputEPCList: [unit(1)] }, { outputEPCList: [next] });
  const asked = (events, root = lot('L7'), more = {}) => blastRadius([doc(events)], { root, ...more });
  const said = (...args) => asked(...args).alerts.map(({ reason, id, lot: of, lotField }) => [reason, id, of, lotField?.name]);
  const doubt = field => [['SERIAL_WITHOUT_LOT', unit(1), lot('L7'), field]];

  assert.deepEqual(said([made(), born({}), used]), doubt());
  assert.deepEqual(said([made(), born({}), used], RAW), doubt());
  assert.deepEqual(said([made(), born({ ilmd: { 'cbvmda:lotNo': 'L7' } }), used]), doubt('ilmd.cbvmda:lotNo'));
  // With its lot the serial and the product are on the list, and with another lot neither has to be.
  const known = asked([made(), born({ ilmd: { 'cbvmda:lotNumber': 'L7' } }), used]);
  assert.deepEqual([known.affected.map(x => x.id).sort(), known.reviewRequired], [[next, unit(1)].sort(), false]);
  assert.deepEqual(said([made(), born({ ilmd: { 'cbvmda:lotNumber': 'L8' } }), used]), []);
  // One that was made or put together of something on record, one that was gone before there was such a lot, and one of another item.
  assert.deepEqual(said([made(), step(2, { inputEPCList: [next] }, { outputEPCList: [unit(1)] })]), []);
  assert.deepEqual(said([made(), event(2, { type: 'AssociationEvent', action: 'ADD', bizStep: 'assembling', parentID: unit(1), childEPCs: [next] }), event(3, { epcList: [unit(1)] })]), []);
  assert.deepEqual([said([born({}, 1), made(2)]), said([born({}, 1), made(2), event(3, { epcList: [unit(1)] })])], [[], doubt()]);
  assert.deepEqual(said([made(), born({ epcList: [next] })]), []);
  // Another lot is no serial. The lot asked about may be known from its serials only.
  assert.deepEqual(said([made(), event(2, { quantityList: [amount(lot('L8'), 5)] })]), []);
  assert.deepEqual(said([born({ epcList: [unit(2)], ilmd: { 'ext:lotNumber': 'L7' } }), event(3, { epcList: [unit(1)] })]), doubt());
  // On one pallet with the lot it is on the list. Beside the pallet, and gone before the lot was packed, it does not matter.
  const pallet = 'https://id.gs1.org/00/095200000000000011', pack = childEPCs => event(4, { type: 'AggregationEvent', action: 'ADD', bizStep: 'packing', parentID: pallet, childEPCs, childQuantityList: [amount(lot('L7'), 9)] });
  assert.deepEqual([said([made(), born({}), pack([unit(1)])], pallet), said([made(), born({}), pack([])], pallet)], [[], []]);
  assert.deepEqual(said([made(), born({}), pack([]), event(5, { epcList: [unit(1)] })], pallet), doubt());
  assert.deepEqual(said([made(), born({}), used], lot('L7'), { exclude: [ITEM + '/21/'] }), []);
});
