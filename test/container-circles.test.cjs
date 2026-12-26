'use strict';

// One box on record in two containers, and two boxes on record in each other:
// somebody forgot a removal or mixed up parent and child. When one process
// used both, the reports followed the containers without end, or until the
// stack was full. They run in a process of their own here, so that a report
// that never ends fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const KIT = path.join(__dirname, '..', 'kits', 'full', 'epcis');
const ITEM = 'https://id.gs1.org/01/09521234543213', PART = ITEM + '/21/1', PRODUCT = ITEM + '/21/9';
const RAW = 'https://id.gs1.org/01/09521000000001/10/RAW1';
const PALLET = 'https://id.gs1.org/00/095212345678901235', crate = n => 'https://id.gs1.org/8003/09521234000037X' + n;

function doc(packs, used) {
  let n = 0;
  const event = (type, more) => ({ type, eventID: 'urn:uuid:00000000-0000-4000-8000-' + String(++n).padStart(12, '0'),
    eventTime: '2026-12-01T' + String(n).padStart(2, '0') + ':00:00Z', eventTimeZoneOffset: '+00:00', ...more });
  return { '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld', type: 'EPCISDocument', schemaVersion: '2.0',
    creationDate: '2026-12-10T00:00:00Z', epcisBody: { eventList: [
      event('TransformationEvent', { inputQuantityList: [{ epcClass: RAW, quantity: 5, uom: 'KGM' }], outputEPCList: [PART], bizStep: 'commissioning' }),
      ...packs.map(([parentID, child]) => event('AggregationEvent', { action: 'ADD', parentID, childEPCs: [child], bizStep: 'packing' })),
      event('TransformationEvent', { inputEPCList: used, outputEPCList: [PRODUCT], bizStep: 'commissioning' }),
      event('ObjectEvent', { action: 'OBSERVE', epcList: [PRODUCT], bizStep: 'shipping' }),
    ] } };
}

const REPORTS = `
  const path = require('node:path'), kit = name => require(path.join(process.argv[1], name));
  const { doc, root } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const out = kit('trace.cjs').trace(kit('history.cjs').history([doc]), root);
  const blast = kit('blast.cjs').blastRadius([doc], { root }), basis = kit('basis.cjs').statusBasis([doc], { root });
  const weighted = kit('lineage.cjs').weightedBlastRadius([doc], { root });
  console.log(JSON.stringify({ shipped: out.shipped, alerts: out.alerts.map(a => a.reason),
    affected: blast.affected.map(x => x.id).sort(),
    share: weighted.affected.find(x => x.id === process.argv[2]).fraction, review: [out, blast, basis].map(x => x.reviewRequired) }));`;

function answers(packs, used) {
  const r = spawnSync(process.execPath, ['--max-old-space-size=512', '-e', REPORTS, KIT, PRODUCT],
    { input: JSON.stringify({ doc: doc(packs, used), root: RAW }), encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(r.error, undefined, 'a report did not end');
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const CASES = {
  'two crates on record in each other': [[[crate(1), PART], [PALLET, crate(1)], [crate(2), crate(1)], [crate(1), crate(2)]], [PALLET, crate(2)]],
  'one crate on record in two containers': [[[crate(1), PART], [PALLET, crate(1)], [crate(2), crate(1)]], [PALLET, crate(2)]],
  'crates packed once, as they should be': [[[crate(1), PART], [crate(2), crate(1)], [PALLET, crate(2)]], [PALLET]],
};

for (const [name, [packs, used]] of Object.entries(CASES)) {
  test('a process that used ' + name + ' gets an answer', () => {
    assert.deepEqual(answers(packs, used), { shipped: [PRODUCT], alerts: [], share: 1,
      affected: [...new Set([PART, PRODUCT, ...packs.map(x => x[0])])].sort(), review: [false, false, false] });
  });
}
