#!/usr/bin/env node
'use strict';

// Reproduce the same decisions every release without storing customer data or
// republishing GS1 documents. verify-standards.py verifies examples before use.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { review } = require('../kits/full/epcis/cbv/review.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { ProfileError } = require('../kits/full/epcis/profile.cjs');
const { readJSON, parseJSON } = require('../kits/full/epcis/input.cjs');

// What this tool says about the example documents of the GS1 EPCIS repository
// that are not simply accepted. Every other example is read by validate and
// passes both checks. verify-standards.py downloads them by digest.
const EXAMPLES = 47;
const COMBINED = 'WithFullCombinationOfFields/';
// The standard allows these two, this tool does not read them.
const NOT_READ = {
  'AssociationEvent/AssociationEvent-h.jsonld': /duplicate key "eventID"/,
  [COMBINED + 'transformation_event_all_possible_fields.jsonld']: /cbvmda is declared by the GS1 context/,
};
// [first error when sending, first error when receiving]
const NOT_VALID = {
  // A partner has to agree to a private business step.
  'Example-TransactionEvents-2020_07_03y.jsonld': ['PrivateTerm', null],
  // The GLN in the business transactions has a wrong check digit.
  'PersistentDisposition-example.jsonld': ['IdentifierSyntax', 'IdentifierSyntax'],
  // These two show every field at once: sensor times after the event, and a
  // microorganism together with a substance.
  [COMBINED + 'aggregation_event_all_possible_fields.jsonld']: ['SensorTimeAfterEvent', 'ExclusiveSensorSubjects'],
  // The same, with a component under a prefix that nobody declares.
  [COMBINED + 'association_event_all_possible_fields.jsonld']: ['UnboundPrefix', 'UnboundPrefix'],
  [COMBINED + 'object_event_all_possible_fields.jsonld']: ['UnboundPrefix', 'UnboundPrefix'],
  [COMBINED + 'transaction_event_all_possible_fields.jsonld']: ['UnboundPrefix', 'UnboundPrefix'],
  // A unit in a report that has no measured value.
  'WithSensorData/SensorDataExample8.jsonld': ['UnitWithoutQuantity', 'UnitWithoutQuantity'],
};

function scenarios() {
  const rows = [];
  const add = (name, example, patch, code, receives = false) => {
    const doc = readJSON(path.join(__dirname, '../kits/full/examples/cbv', example + '.json'));
    patch?.(...doc.epcisBody.eventList);
    rows.push({ name, doc, code, receives });
  };
  for (const key of ['base', 'route', 'check', 'temp', 'xyz', 'fix']) add(key, key);
  add('no-step', 'base', e => delete e.bizStep, 'MissingBizStep', true);
  add('no-disp', 'base', e => delete e.disposition);
  add('no-time', 'base', e => delete e.eventTimeZoneOffset, 'EPCISProfile');
  add('no-action', 'base', e => delete e.action, 'EPCISProfile');
  add('no-id', 'base', e => delete e.eventID);
  add('bad-id', 'base', e => { e.eventID = 'https://example.org/id/E1'; }, 'EventIDShape', true);
  add('fake', 'base', e => { e.disposition = 'urn:epcglobal:cbv:disp:quarantined'; }, 'ReservedNamespace');
  add('private', 'base', e => { e.disposition = 'https://example.org/vocab/quality-hold'; }, 'PrivateTerm', true);
  add('stepcapital', 'base', e => { e.bizStep = 'Shipping'; }, 'UnknownTerm');
  add('wrongkind', 'base', e => { e.bizStep = 'urn:epcglobal:cbv:disp:in_transit'; }, 'WrongVocabulary');
  add('stepurn', 'base', e => { e.bizStep = 'urn:epcglobal:cbv:bizstep:shipping'; }, 'LegacyUrn');
  add('stepurl', 'base', e => { e.bizStep = 'https://ref.gs1.org/cbv/BizStep-shipping'; });
  add('baddigit', 'base', e => { e.epcList[0] = 'https://id.gs1.org/00/123456789012345678'; }, 'EPCISProfile');
  add('wrongrole', 'base', e => { e.epcList[0] = 'urn:epc:id:pgln:0614141.00001'; }, 'IdentifierRole');
  add('didnot', 'fix', e => { e.errorDeclaration.reason = 'did_not_occur'; }, 'DidNotOccurWithCorrection', true);
  add('both', 'check', (_, e) => { e.persistentDisposition.unset = ['completeness_verified']; }, 'EPCISProfile');
  add('no-ttp', 'route', e => delete e.bizTransactionList[0].type);
  add('no-sdt', 'route', e => delete e.destinationList[0].type, 'EPCISProfile');
  const sensor = e => e.sensorElementList[0].sensorReport;
  add('badcomp', 'xyz', e => { sensor(e)[0].component = 'X'; }, 'UnknownTerm');
  add('othercomp', 'xyz', e => { sensor(e)[0].component = 'geocoordinate'; }, 'UnknownTerm');
  add('badunit', 'temp', e => { sensor(e)[0].uom = 'KGM'; }, 'UnitMismatch');
  add('barestep', 'base', e => { e.bizStep = 'https://example.org/vocab/inspection'; }, 'PrivateTerm', true);
  add('alert-only', 'temp', e => delete sensor(e)[1].type, 'EPCISProfile');
  add('caseuri', 'base', e => { e.bizStep = 'https://ref.gs1.org/cbv/BizStep-Shipping'; }, 'ReservedNamespace');
  add('gsabs', 'base', e => { e.disposition = 'https://ref.gs1.org/cbv/Disp-quarantined'; }, 'ReservedNamespace');
  add('stepfull', 'base', e => {
    e.bizStep = 'https://ref.gs1.org/cbv/BizStep-shipping';
    e.disposition = 'https://ref.gs1.org/cbv/Disp-in_transit';
  });
  add('noduration', 'base', e => { e.eventTimeZoneOffset = '+08:00'; });
  add('typo', 'base', e => { e.bizStep = 'shiping'; }, 'UnknownTerm');
  add('badcompuri', 'xyz', e => { sensor(e)[0].component = 'https://ref.gs1.org/cbv/comp-x'; }, 'ReservedNamespace');
  add('pair', 'route', e => { e.destinationList[0].type = 'possessing_party'; });
  add('orderless', 'base', e => { e.bizStep = 'packing'; });
  add('dup', 'route', e => e.destinationList.reverse());
  add('wrongform', 'base', e => { e.bizStep = 'in_transit'; }, 'WrongVocabulary');
  add('mismatch', 'base', e => { e.bizStep = 'receiving'; });
  add('gs1curie', 'temp', e => { sensor(e)[0].type = 'gs1:Temperature'; });
  add('gs1voc', 'temp', e => { sensor(e)[0].type = 'https://gs1.org/voc/Temperature'; });
  add('gs1unknown', 'temp', e => { sensor(e)[0].type = 'gs1:Mood'; }, 'ReservedNamespace');
  add('cbvcurie', 'base', e => { e.bizStep = 'cbv:BizStep-shipping'; });
  add('otherdigest', 'base', e => { e.eventID = 'ni:///sha-512;' + '0123456789abcdef'.repeat(8) + '?ver=CBV2.0'; });
  add('shortdigest', 'base', e => { e.eventID = 'ni:///sha-512;0123456789abcdef?ver=CBV2.0'; }, 'EventIDShape', true);
  add('graidigit', 'base', e => { e.epcList[0] = 'https://id.gs1.org/8003/09520123456794A1'; }, 'IdentifierSyntax');
  add('gsrndigit', 'route', e => { e.bizTransactionList[0].bizTransaction = 'https://id.gs1.org/8018/952012300000000016'; }, 'IdentifierSyntax');
  add('btgln', 'route', e => { e.bizTransactionList[0].bizTransaction = 'urn:epcglobal:cbv:bt:9520123456789:1'; }, 'IdentifierSyntax');
  add('longserial', 'base', e => { e.epcList[0] = 'https://id.gs1.org/01/09520123456795/21/' + '1'.repeat(21); }, 'IdentifierSyntax');
  assert.equal(rows.length, 50);
  return rows;
}

const firstError = report => report.findings.find(f => f.severity === 'error')?.code ?? null;

// texts: { name: text of the file }, as downloaded.
function verifyExamples(texts) {
  const names = Object.keys(texts);
  assert.equal(names.length, EXAMPLES);
  for (const name of [...Object.keys(NOT_READ), ...Object.keys(NOT_VALID)]) assert.ok(names.includes(name), name);
  const total = { read: 0, sending: 0, receiving: 0 };
  for (const name of names) {
    let doc;
    try {
      doc = parseJSON(Buffer.from(texts[name]));
      history([doc]);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      assert.equal(e.code, 'Unsupported', name + ': ' + e.message);
      assert.match(e.reason, NOT_READ[name] ?? /^$/, name);
      continue;
    }
    assert.ok(!Object.hasOwn(NOT_READ, name), name + ' is read now');
    const actual = ['compliant', 'compatible'].map(mode => firstError(review([doc], mode)));
    assert.deepEqual(actual, NOT_VALID[name] ?? [null, null], name);
    total.read++;
    if (!actual[0]) total.sending++;
    if (!actual[1]) total.receiving++;
  }
  return { examples: names.length, ...total };
}

function verify() {
  const results = scenarios().map(({ name, doc, code, receives }) => {
    const send = review([doc]), receive = review([doc], 'compatible');
    assert.equal(send.valid, !code, name + ' sending');
    assert.equal(receive.valid, !code || !!receives, name + ' receiving');
    for (const r of [send, receive]) {
      if (!r.valid) assert.equal(firstError(r), code, name);
    }
    return { name, compliant: send.valid, compatible: receive.valid, findings: send.findings.map(f => f.code) };
  });
  return { cases: results.length, compliant: results.filter(x => x.compliant).length,
    compatible: results.filter(x => x.compatible).length, results };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  assert.ok(!args.length || (args.length === 1 && args[0] === '--stdin-examples'));
  console.log(JSON.stringify(args.length ? verifyExamples(JSON.parse(fs.readFileSync(0, 'utf8'))) : verify(), null, 2));
}

module.exports = { scenarios, verify, verifyExamples };
