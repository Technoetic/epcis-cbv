'use strict';

// v0.21.0 Bundle B1 + B2 regression tests:
//  - B1: exportOcel2 & auditOcel2 (deterministic OCEL 2.0 projection, E2O/O2O,
//        time-stamped attributes, Ocelot-style health linter catching orphans,
//        duplicates, undeclared types, cycles, non-monotonic timestamps)
//  - B2: verifyUntp (DPP & DCC offline structural/Ed25519/status-list/cross-link),
//        buildLinkset & auditLinkset (RFC 9264 + GS1 anchor hygiene),
//        CBV 2.1 (draft) Event Hash comparator & CLI hash --cbv-version

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { generateKeyPairSync } = require('node:crypto');

const { exportOcel2, auditOcel2, OCEL2_AUDIT_SCHEMA } = require('../kits/full/epcis/ocel.cjs');
const {
  verifyUntp, buildLinkset, auditLinkset, eventHashCbv21, compareHashVersions,
  UNTP_VERIFICATION_SCHEMA, LINKSET_AUDIT_SCHEMA, HASH_COMPARE_SCHEMA,
} = require('../kits/full/epcis/untp-adapter.cjs');
const { signDataIntegrity } = require('../kits/full/epcis/signing.cjs');
const { createBitstringStatusList } = require('../kits/full/epcis/statuslist.cjs');
const { wrapDte } = require('../kits/full/epcis/dte.cjs');
const { eventHash } = require('../kits/full/epcis/hash.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7_FILE = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const R7 = JSON.parse(fs.readFileSync(R7_FILE, 'utf8'));
const PROD_1001 = 'https://id.gs1.org/01/09520123456788/21/1001';

const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });

test('B1: exportOcel2 produces valid deterministic OCEL 2.0 JSON that passes auditOcel2 cleanly', () => {
  const ocel1 = exportOcel2([R7]);
  const ocel2 = exportOcel2([R7]);
  assert.deepEqual(ocel1, ocel2);
  assert.equal(ocel1.events.length, 8);
  assert.ok(ocel1.objectTypes.length >= 3);
  assert.ok(ocel1.eventTypes.length >= 4);
  assert.ok(ocel1.objects.some(o => o.id === PROD_1001));

  // Verify O2O contains & transformed_into edges exist.
  const allO2O = ocel1.objects.flatMap(o => o.relationships);
  assert.ok(allO2O.some(r => r.qualifier === 'transformed_into'));
  assert.ok(allO2O.some(r => r.qualifier === 'contains'));
  assert.ok(allO2O.some(r => r.qualifier === 'unpacked'));

  const audit = auditOcel2(ocel1);
  assert.equal(audit.schema, OCEL2_AUDIT_SCHEMA);
  assert.equal(audit.valid, true);
  assert.equal(audit.reviewRequired, false);
  assert.equal(audit.summary.events, 8);
  assert.equal(audit.summary.errors, 0);
  assert.equal(audit.summary.o2oCycles, 0);
});

test('B1: auditOcel2 detects duplicates, undeclared types, orphan E2O/O2O, self-ref, O2O cycles, empty links and non-monotonic timestamps', () => {
  const badOcel = {
    objectTypes: [
      { name: 'item', attributes: [{ name: 'status', type: 'string' }] },
      { name: 'item', attributes: [] },
    ],
    eventTypes: [
      { name: 'pack', attributes: [{ name: 'step', type: 'string' }] },
      { name: 'pack', attributes: [] },
    ],
    objects: [
      {
        id: 'obj-a',
        type: 'item',
        attributes: [
          { name: 'status', value: 'second', time: '2026-12-16T14:00:00Z' },
          { name: 'status', value: 'first', time: '2026-12-16T13:00:00Z' },
          { name: 'extraAttr', value: 'x', time: 'not-a-time' },
        ],
        relationships: [
          { objectId: 'obj-b', qualifier: 'contains' },
          { objectId: 'obj-a', qualifier: 'contains' },
          { objectId: 'missing-obj', qualifier: 'contains' },
        ],
      },
      {
        id: 'obj-b',
        type: 'undeclared_type',
        attributes: [],
        relationships: [{ objectId: 'obj-a', qualifier: 'contains' }],
      },
      { id: 'obj-b', type: 'item', attributes: [], relationships: [] },
      { id: 'obj-isolated', type: 'item', attributes: [], relationships: [] },
    ],
    events: [
      {
        id: 'ev-1',
        type: 'pack',
        time: '2026-12-16T13:00:00Z',
        attributes: [{ name: 'unknownEvAttr', value: '1' }],
        relationships: [{ objectId: 'missing-e2o', qualifier: 'epc' }],
      },
      { id: 'ev-1', type: 'unknown_ev_type', time: 'bad-time', attributes: [], relationships: [] },
      { id: 'ev-2', type: 'unknown_ev_type', time: 'bad-time', attributes: [], relationships: [] },
    ],
  };

  const report = auditOcel2(badOcel);
  assert.equal(report.valid, false);
  assert.equal(report.reviewRequired, true);
  const codes = new Set(report.findings.map(f => f.code));
  for (const expected of [
    'DUPLICATE_OBJECT_TYPE',
    'DUPLICATE_EVENT_TYPE',
    'DUPLICATE_OBJECT_ID',
    'DUPLICATE_EVENT_ID',
    'UNDECLARED_OBJECT_TYPE',
    'UNDECLARED_EVENT_TYPE',
    'UNDECLARED_OBJECT_ATTRIBUTE',
    'UNDECLARED_EVENT_ATTRIBUTE',
    'INVALID_ATTRIBUTE_TIME',
    'NON_MONOTONIC_OBJECT_ATTRIBUTE_TIME',
    'ORPHAN_O2O_OBJECT',
    'SELF_O2O_REFERENCE',
    'O2O_CYCLE',
    'ORPHAN_E2O_OBJECT',
    'INVALID_EVENT_TIME',
    'EMPTY_EVENT_RELATIONSHIPS',
  ]) {
    assert.ok(codes.has(expected), 'missing expected finding code: ' + expected);
  }
  assert.equal(report.summary.isolatedObjects, 1);
  assert.ok(report.summary.o2oCycles >= 1);

  // Deep acyclic O2O chain (15,000 nodes) must not stack-overflow iterative DFS
  const deepCount = 15000;
  const deepObjects = [];
  for (let i = 0; i < deepCount; i++) {
    deepObjects.push({
      id: 'n' + i,
      type: 'item',
      attributes: [],
      relationships: i + 1 < deepCount ? [{ objectId: 'n' + (i + 1), qualifier: 'contains' }] : [],
    });
  }
  const deepAudit = auditOcel2({
    objectTypes: [{ name: 'item', attributes: [] }],
    eventTypes: [],
    objects: deepObjects,
    events: [],
  });
  assert.equal(deepAudit.valid, true);
  assert.equal(deepAudit.summary.o2oCycles, 0);
});

test('B1: CLI exportOcel2 and auditOcel2 round-trip and exit codes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-ocel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const outFile = path.join(dir, 'r7.ocel.json');
  const exp = runCli('contracts', 'exportOcel2', '--file', R7_FILE);
  assert.equal(exp.status, 0, exp.stderr);
  fs.writeFileSync(outFile, exp.stdout);

  const aud = runCli('contracts', 'auditOcel2', '--file', outFile, '--fail-on-review');
  assert.equal(aud.status, 0, aud.stderr);
  assert.equal(JSON.parse(aud.stdout).valid, true);

  // Empty OCEL -> exit 3
  const emptyFile = path.join(dir, 'empty.ocel.json');
  fs.writeFileSync(emptyFile, JSON.stringify({ objectTypes: [], eventTypes: [], objects: [], events: [] }));
  assert.equal(runCli('contracts', 'auditOcel2', '--file', emptyFile).status, 3);
});

test('B2: verifyUntp validates signed DPP and DCC offline with Ed25519, status list, and DTE/DPP cross-checks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-untp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const dte = wrapDte([R7], {
    id: 'https://example.org/credentials/dte-r7',
    issuer: 'did:web:example.org',
    issuerName: 'Example Issuer',
  });

  const statusList = createBitstringStatusList({
    id: 'https://example.org/status/list-1',
    issuer: 'did:web:example.org',
    revokedIndices: [7],
    validFrom: '2027-01-02T09:00:00Z',
    signKey: privateKey,
    verificationMethod: 'did:web:example.org#key-1',
    created: '2027-01-02T09:00:00Z',
  });

  const rawDpp = {
    '@context': [
      'https://www.w3.org/ns/credentials/v2',
      'https://vocabulary.uncefact.org/untp/0.8.0/context/',
    ],
    type: ['DigitalProductPassport', 'VerifiableCredential'],
    id: 'https://example.org/credentials/dpp-1001',
    issuer: { type: ['CredentialIssuer'], id: 'did:web:example.org', name: 'Example Issuer' },
    validFrom: '2027-01-01T00:00:00Z',
    validUntil: '2028-01-01T00:00:00Z',
    credentialStatus: {
      id: 'https://example.org/status/list-1#3',
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: '3',
      statusListCredential: 'https://example.org/status/list-1',
    },
    credentialSubject: {
      granularityLevel: 'item',
      product: { id: PROD_1001, name: 'Demo Battery Module 1001' },
      materialsProvenance: [
        { name: 'Steel', massFraction: 0.6 },
        { name: 'Copper', massFraction: 0.4 },
      ],
      conformityClaim: [{ conformityTopic: 'environment.emissions', conformance: true }],
      traceabilityInformation: [
        { valueChainProcess: 'assembly', traceabilityEvent: [{ linkURL: dte.id }] },
      ],
    },
  };
  const signedDpp = signDataIntegrity(rawDpp, {
    privateKey,
    verificationMethod: 'did:web:example.org#key-1',
    created: '2027-01-02T09:30:00Z',
  });

  const dppRes = verifyUntp(signedDpp, {
    dteDocuments: [dte],
    verifyKey: publicKey,
    keyOwner: 'did:web:example.org',
    at: '2027-01-02T10:00:00Z',
    statusLists: [statusList],
  });
  assert.equal(dppRes.schema, UNTP_VERIFICATION_SCHEMA);
  assert.equal(dppRes.credentialKind, 'DPP');
  assert.equal(dppRes.valid, true);
  assert.equal(dppRes.authenticated, true);
  assert.equal(dppRes.granularityLevel, 'item');
  assert.equal(dppRes.crossCheck.productMatched, true);
  assert.deepEqual(dppRes.crossCheck.matchedRefs, [dte.id]);

  // Revoked bit index 7 fails verification cleanly.
  const revokedDpp = signDataIntegrity({
    ...rawDpp,
    credentialStatus: { ...rawDpp.credentialStatus, id: 'https://example.org/status/list-1#7', statusListIndex: '7' },
  }, { privateKey, verificationMethod: 'did:web:example.org#key-1', created: '2027-01-02T09:30:00Z' });
  const revRes = verifyUntp(revokedDpp, {
    verifyKey: publicKey,
    keyOwner: 'did:web:example.org',
    at: '2027-01-02T10:00:00Z',
    statusLists: [statusList],
  });
  assert.equal(revRes.valid, false);
  assert.ok(revRes.errors.some(e => e.code === 'CREDENTIAL_REVOKED'));

  // Mass fraction sum > 1.0 rejected, boolean massFraction & whitespace issuer DID rejected, and unsigned valid DPP has reviewRequired false
  const badMass = structuredClone(rawDpp);
  badMass.credentialSubject.materialsProvenance.push({ name: 'Extra', massFraction: 0.25 });
  const badMassRes = verifyUntp(badMass);
  assert.equal(badMassRes.valid, false);
  assert.ok(badMassRes.errors.some(e => e.code === 'MASS_FRACTION_SUM_EXCEEDS_ONE'));
  assert.ok(badMassRes.warnings.some(w => w.code === 'UNSIGNED_ENVELOPE'));

  const { credentialStatus: _cs, ...unsignedNoStatus } = rawDpp;
  void _cs;
  const cleanUnsigned = verifyUntp(unsignedNoStatus);
  assert.equal(cleanUnsigned.valid, true);
  assert.equal(cleanUnsigned.reviewRequired, false);

  const badTypeMass = structuredClone(rawDpp);
  badTypeMass.issuer.id = 'did:web:example.org evil space';
  badTypeMass.credentialSubject.materialsProvenance = [{ name: 'Bool', massFraction: true }];
  const badTypeRes = verifyUntp(badTypeMass);
  assert.equal(badTypeRes.valid, false);
  assert.ok(badTypeRes.errors.some(e => e.code === 'ISSUER_ID'));
  assert.ok(badTypeRes.errors.some(e => e.code === 'INVALID_MASS_FRACTION'));

  // Retracted DTE event must not count as productMatched
  const retractedDoc = {
    '@context': ['https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate: '2026-12-16T18:00:00Z',
    epcisBody: {
      eventList: [
        { type: 'ObjectEvent', eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab707777', eventTime: '2026-12-16T13:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', bizStep: 'shipping', epcList: [PROD_1001] },
        { type: 'ObjectEvent', eventID: 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab707777', eventTime: '2026-12-16T13:00:00Z', eventTimeZoneOffset: '+00:00', action: 'OBSERVE', bizStep: 'shipping', epcList: [PROD_1001], errorDeclaration: { declarationTime: '2026-12-16T14:00:00Z', reason: 'did_not_occur' } },
      ],
    },
  };
  const retDppRes = verifyUntp(rawDpp, { dteDocuments: [retractedDoc] });
  assert.equal(retDppRes.valid, false);
  assert.equal(retDppRes.crossCheck.productMatched, false);
  assert.ok(retDppRes.errors.some(e => e.code === 'DTE_PRODUCT_NOT_FOUND'));

  // Wrapped DTE with custom @context extension prefix still cross-checks cleanly against DPP & fails closed in auditLinkset when mismatched or retracted
  const r7Ext = structuredClone(R7);
  r7Ext['@context'] = [...r7Ext['@context'], { ext: 'https://example.org/ext/' }];
  r7Ext.epcisBody.eventList[0]['ext:batch'] = 'B-42';
  const dteWithExt = wrapDte([r7Ext], {
    id: 'https://example.org/credentials/dte-ext',
    issuer: 'did:web:example.org',
    issuerName: 'Example Issuer',
  });
  const dppExtRes = verifyUntp(unsignedNoStatus, { dteDocuments: [dteWithExt] });
  assert.equal(dppExtRes.valid, true);
  assert.equal(dppExtRes.crossCheck.productMatched, true);

  const lsWithDte = auditLinkset({
    linkset: [{
      anchor: 'https://id.gs1.org/01/09520123456788/21/7777',
      'https://ref.gs1.org/voc/traceability': [{ href: dteWithExt.id }],
    }],
  }, { credentials: [dteWithExt] });
  assert.equal(lsWithDte.valid, false);
  assert.ok(lsWithDte.findings.some(f => f.code === 'LINKED_CREDENTIAL_ANCHOR_MISMATCH'));

  const retractedDte = wrapDte([retractedDoc], {
    id: 'https://example.org/credentials/dte-retracted',
    issuer: 'did:web:example.org',
    issuerName: 'Example Issuer',
  });
  const lsRetractedDte = auditLinkset({
    linkset: [{
      anchor: PROD_1001,
      'https://ref.gs1.org/voc/traceability': [{ href: retractedDte.id }],
    }],
  }, { credentials: [retractedDte] });
  assert.equal(lsRetractedDte.valid, false);
  assert.ok(lsRetractedDte.findings.some(f => f.code === 'LINKED_CREDENTIAL_ANCHOR_MISMATCH'));

  // DCC cross-checked against DPP
  const rawDcc = {
    '@context': [
      'https://www.w3.org/ns/credentials/v2',
      'https://vocabulary.uncefact.org/untp/0.8.0/context/',
    ],
    type: ['DigitalConformityCredential', 'VerifiableCredential'],
    id: 'https://example.org/credentials/dcc-1001',
    issuer: { type: ['CredentialIssuer'], id: 'did:web:example.org', name: 'Example CAB' },
    credentialSubject: {
      assessmentLevel: 'accredited',
      assessment: [
        { conformityTopic: 'safety.electrical', conformance: true, assessedProduct: [{ id: PROD_1001 }] },
      ],
    },
  };
  const dccOk = verifyUntp(rawDcc, { dpp: signedDpp });
  assert.equal(dccOk.credentialKind, 'DCC');
  assert.equal(dccOk.valid, true);
  assert.equal(dccOk.crossCheck.matchesDpp, true);

  // Mismatched DCC assessedProduct fails cross-check
  const dccBad = structuredClone(rawDcc);
  dccBad.credentialSubject.assessment[0].assessedProduct = [{ id: 'https://id.gs1.org/01/09520123456788/21/9999' }];
  const dccFail = verifyUntp(dccBad, { dpp: signedDpp });
  assert.equal(dccFail.valid, false);
  assert.ok(dccFail.errors.some(e => e.code === 'DCC_DPP_PRODUCT_MISMATCH'));

  // CLI round-trip for verifyUntp
  const dppFile = path.join(dir, 'dpp.json');
  const dteFile = path.join(dir, 'dte.json');
  const pubFile = path.join(dir, 'pub.pem');
  const slFile = path.join(dir, 'sl.json');
  fs.writeFileSync(dppFile, JSON.stringify(signedDpp));
  fs.writeFileSync(dteFile, JSON.stringify(dte));
  fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }));
  fs.writeFileSync(slFile, JSON.stringify(statusList));

  const cliOk = runCli('contracts', 'verifyUntp', '--file', dppFile, '--dte', dteFile,
    '--verify-key', pubFile, '--key-owner', 'did:web:example.org',
    '--at', '2027-01-02T10:00:00Z', '--status-list', slFile, '--require-authenticated');
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(JSON.parse(cliOk.stdout).authenticated, true);
});

test('B2: buildLinkset and auditLinkset validate RFC 9264 linksets, GS1 anchors, HTTPS hygiene and credential cross-checks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-linkset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dppCred = {
    id: 'https://example.org/credentials/dpp-1001',
    credentialSubject: { product: { id: PROD_1001 } },
  };
  const linkset = buildLinkset([{
    anchor: PROD_1001,
    'https://vocabulary.uncefact.org/untp/link-types/dpp': [
      { href: 'https://example.org/credentials/dpp-1001', type: 'application/vc+json', title: 'Product Passport' },
    ],
    'https://ref.gs1.org/voc/traceability': [
      { href: 'https://example.org/credentials/dte-r7', type: 'application/vc+json' },
    ],
  }]);

  const clean = auditLinkset(linkset, { credentials: [dppCred] });
  assert.equal(clean.schema, LINKSET_AUDIT_SCHEMA);
  assert.equal(clean.valid, true);
  assert.equal(clean.reviewRequired, false);
  assert.equal(clean.summary.gs1Anchors, 1);
  assert.equal(clean.summary.matchedCredentials, 1);

  // Bad linkset: fragment in anchor, http:// target, duplicate href, javascript: scheme, whitespace URI, wrong DPP/DCC credential product
  const dccOther = {
    type: ['DigitalConformityCredential', 'VerifiableCredential'],
    id: 'https://example.org/credentials/dcc-other',
    credentialSubject: { assessment: [{ conformityTopic: 'safety', conformance: true, assessedProduct: [{ id: 'https://id.gs1.org/01/09520123456788/21/8888' }] }] },
  };
  const bad = {
    linkset: [{
      anchor: PROD_1001 + '#frag',
      'https://vocabulary.uncefact.org/untp/link-types/dpp': [
        { href: 'http://example.org/plain' },
        { href: 'http://example.org/plain' },
        { href: 'javascript:alert(1)' },
        { href: 'https://example.org/bad space' },
      ],
    }, {
      anchor: 'https://id.gs1.org/01/09520123456788/21/9999',
      'https://vocabulary.uncefact.org/untp/link-types/dpp': [
        { href: dppCred.id },
      ],
      'https://vocabulary.uncefact.org/untp/link-types/dcc': [
        { href: dccOther.id },
      ],
    }],
  };
  const badAudit = auditLinkset(bad, { credentials: [dppCred, dccOther] });
  assert.equal(badAudit.valid, false);
  const codes = new Set(badAudit.findings.map(f => f.code));
  assert.ok(codes.has('FRAGMENT_IN_ANCHOR'));
  assert.ok(codes.has('NON_HTTPS_TARGET'));
  assert.ok(codes.has('DUPLICATE_HREF_FOR_REL'));
  assert.ok(codes.has('UNSUPPORTED_HREF_SCHEME'));
  assert.ok(codes.has('INVALID_HREF'));
  assert.equal(badAudit.findings.filter(f => f.code === 'LINKED_CREDENTIAL_ANCHOR_MISMATCH').length, 2);

  // CLI round-trip
  const lsFile = path.join(dir, 'linkset.json');
  const credFile = path.join(dir, 'dpp.json');
  fs.writeFileSync(lsFile, JSON.stringify(linkset));
  fs.writeFileSync(credFile, JSON.stringify(dppCred));
  const res = runCli('contracts', 'auditLinkset', '--file', lsFile, '--credential', credFile, '--fail-on-review');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).valid, true);
});

test('B2: CBV 2.1 (draft) Event Hash comparison leaves CBV 2.0 untouched and detects sensor/inline-extension deltas', () => {
  // Plain R7 event (no sensors, no inline readPoint extensions) -> identical pre-hash, suffix-only delta.
  const ev5 = R7.epcisBody.eventList[5];
  const cmpPlain = compareHashVersions(ev5, {});
  assert.equal(cmpPlain.schema, HASH_COMPARE_SCHEMA);
  assert.equal(cmpPlain.identicalPreHash, true);
  assert.deepEqual(cmpPlain.differences, ['version_suffix_only']);
  assert.equal(cmpPlain.cbv20.eventID, eventHash(ev5, {}).eventID);
  assert.match(cmpPlain.cbv21.eventID, /\?ver=CBV2\.1$/);

  // Event with sensorElementList + readPoint inline extension -> CBV 2.1 differs from CBV 2.0
  const ext = { ext: 'https://example.org/ns/' };
  const sensorEv = {
    type: 'ObjectEvent',
    eventTime: '2026-12-16T13:00:00.000Z',
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    epcList: [PROD_1001],
    bizStep: 'shipping',
    readPoint: { id: 'https://id.gs1.org/414/9521234567899', 'ext:dock': 'D1' },
    sensorElementList: [{ sensorReport: [{ type: 'Temperature', value: 4.5, uom: 'CEL' }] }],
  };
  const cmpRich = compareHashVersions(sensorEv, ext);
  assert.equal(cmpRich.identicalPreHash, false);
  assert.ok(cmpRich.differences.includes('sensor_element_list_wrapper'));
  assert.ok(cmpRich.differences.includes('inline_user_extensions'));

  const h21 = eventHashCbv21(sensorEv, ext);
  assert.equal(h21.cbvVersion, '2.1-draft');
  assert.equal(h21.eventID, cmpRich.cbv21.eventID);
  assert.equal(h21.matches, null);
  assert.equal(eventHashCbv21({ ...sensorEv, eventID: h21.eventID }, ext).matches, true);
  assert.equal(eventHashCbv21({ ...sensorEv, eventID: 'ni:///sha-256;' + '0'.repeat(64) + '?ver=CBV2.1' }, ext).matches, false);

  // Rule 6 decimal normalization parity ("0100" == "100") & CBV 2.1 declared CURIE comparison without crashing
  const decEv = {
    type: 'ObjectEvent', eventTime: '2026-12-16T13:00:00.000Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', epcList: [PROD_1001], bizStep: 'shipping', 'ext:code': '0100',
  };
  assert.equal(compareHashVersions(decEv, ext).identicalPreHash, true);

  const curieEv = {
    type: 'ObjectEvent', eventTime: '2026-12-16T13:00:00.000Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', epcList: [PROD_1001], bizStep: 'ext:customStep',
  };
  const cmpCurie = compareHashVersions(curieEv, ext);
  assert.equal(cmpCurie.identicalPreHash, false);
  assert.equal(cmpCurie.cbv20.unsupported, true);
  assert.ok(cmpCurie.differences.includes('expanded_curie'));
  assert.ok(cmpCurie.differences.includes('cbv20_unsupported'));

  // quantityList[].epcClass CURIE also expands in CBV 2.1
  const qtyCurieEv = {
    type: 'ObjectEvent', eventTime: '2026-12-16T13:00:00.000Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', bizStep: 'shipping',
    quantityList: [{ epcClass: 'ext:lot-1', quantity: 5, uom: 'KGM' }],
  };
  const h21Qty = eventHashCbv21(qtyCurieEv, ext);
  assert.ok(h21Qty.cbv21BehaviorsTriggered.includes('expanded_curie'));

  // CLI hash default (2.0) vs --cbv-version 2.1 vs --cbv-version compare
  const hDefault = runCli('hash', '--file', R7_FILE, '--index', '5');
  const h20 = runCli('hash', '--file', R7_FILE, '--index', '5', '--cbv-version', '2.0');
  assert.equal(hDefault.status, 0);
  assert.equal(hDefault.stdout, h20.stdout);

  // Event 5 already carries a CBV 2.0 ni: hash ID -> foreign in 2.1 mode -> exit 3 (fail-closed)
  const h21Foreign = runCli('hash', '--file', R7_FILE, '--index', '5', '--cbv-version', '2.1');
  assert.equal(h21Foreign.status, 3);
  assert.equal(JSON.parse(h21Foreign.stdout).status, 'unsupported');
  assert.match(JSON.parse(h21Foreign.stdout).eventID, /\?ver=CBV2\.1$/);

  // Event 6 has a UUID eventID -> computes fresh CBV 2.1 draft hash with exit 0
  const h21Uuid = runCli('hash', '--file', R7_FILE, '--index', '6', '--cbv-version', '2.1');
  assert.equal(h21Uuid.status, 0, h21Uuid.stderr);
  assert.equal(JSON.parse(h21Uuid.stdout).status, 'no-hash-id');
  assert.match(JSON.parse(h21Uuid.stdout).eventID, /\?ver=CBV2\.1$/);

  const hCmpCli = runCli('hash', '--file', R7_FILE, '--index', '5', '--cbv-version', 'compare');
  assert.equal(hCmpCli.status, 0);
  assert.equal(JSON.parse(hCmpCli.stdout).identicalPreHash, true);
});
