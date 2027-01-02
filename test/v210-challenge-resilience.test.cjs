'use strict';

// v0.21.0 Bundle A regression tests:
//  - A1: createChallenge & verifyChallenge (spec identity, pinned files,
//        permittedAssumptions allowlist, caps, multi-verifier cross-check
//        matrix, semanticBoundary)
//  - A2: fold --verify-leak-free (bitemporal future-perturbation invariance)
//        & contracts resilienceAudit (targeted single-event deletion SPOFs)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { generateKeyPairSync } = require('node:crypto');

const { createChallenge, verifyChallenge, CHALLENGE_SCHEMA, CHALLENGE_RESULT_SCHEMA } = require('../kits/full/epcis/challenge.cjs');
const { verifyFutureInvariance, resilienceAudit, FUTURE_INVARIANCE_SCHEMA, RESILIENCE_AUDIT_SCHEMA } = require('../kits/full/epcis/resilience.cjs');
const { validationReceipt } = require('../kits/full/epcis/assurance.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7_FILE = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const R7_REVIEW_FILE = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7-review.json');
const R7 = JSON.parse(fs.readFileSync(R7_FILE, 'utf8'));
const R7_REVIEW = JSON.parse(fs.readFileSync(R7_REVIEW_FILE, 'utf8'));
const R7_LOT = 'https://id.gs1.org/01/09520123456795/10/R7';

const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });

test('A1: createChallenge and verifyChallenge validate matching receipt, pinned files and multi-verifier quorum', () => {
  const packingRules = { schema: 'epcis/packing-rules/1', rules: {} };
  const shaclText = '@prefix sh: <http://www.w3.org/ns/shacl#> .\n';
  const spec = createChallenge({
    id: 'https://example.org/challenges/r7-audit-1',
    profile: 'compatible',
    created: '2027-01-02T10:00:00Z',
    pinnedFiles: { packingRules, shaclShapes: shaclText },
    permittedAssumptions: ['allowSplitHandover'],
    assumptionCaps: { maxClockSkewMs: 5000, maxUnitTolerance: 0.01 },
    requiredVerifiers: ['node-native', 'python-shacl', 'postgres-17'],
    quorum: 3,
  });

  assert.equal(spec.schema, CHALLENGE_SCHEMA);
  assert.match(spec.specDigest, /^sha256:[0-9a-f]{64}$/);
  assert.ok(spec.semanticBoundary.notAnswered.includes('physical_goods_movement'));
  assert.ok(spec.semanticBoundary.notAnswered.includes('regulatory_or_gs1_certification'));

  const { receipt } = validationReceipt([R7], 'compatible');
  const shaclReport = { schema: 'epcis/shacl-diagnostic/1.0', conforms: true, violations: 0, shapeErrors: 0, loadErrors: 0 };
  const pgReport = { ok: true, profiles: [{ profile: 'full', ok: true, failed: [] }] };

  const res = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules, shaclShapes: shaclText },
    declaredAssumptions: { relaxations: ['allowSplitHandover'], clockSkewMs: 3000, unitTolerance: 0.005 },
    verifierReports: [shaclReport, pgReport],
  });

  assert.equal(res.schema, CHALLENGE_RESULT_SCHEMA);
  assert.equal(res.valid, true);
  assert.equal(res.complete, true);
  assert.equal(res.quorumMet, true);
  assert.equal(res.reviewRequired, false);
  assert.equal(res.specIdentity.sealMatch, true);
  assert.equal(res.specIdentity.rulesetMatch, true);
  assert.equal(res.specIdentity.fileChecks.packingRules.status, 'match');
  assert.equal(res.specIdentity.fileChecks.shaclShapes.status, 'match');
  assert.equal(res.matrix.agreed, true);
  assert.deepEqual(res.matrix.passed, ['node-native', 'postgres-17', 'python-shacl']);
});

test('A1: verifyChallenge rejects tampered seal, drifted ruleset, missing/mismatched pins, unpermitted assumptions and verifier disagreement', () => {
  const packingRules = { schema: 'epcis/packing-rules/1', rules: { e1: 'extra' } };
  const spec = createChallenge({
    id: 'https://example.org/challenges/strict-1',
    profile: 'compatible',
    pinnedFiles: { packingRules, contextAllowlist: ['https://example.org/allowed-ctx.jsonld'] },
    permittedAssumptions: [],
    assumptionCaps: { maxClockSkewMs: 1000, maxMassTolerance: 0.02 },
    requiredVerifiers: ['node-native', 'python-shacl'],
    quorum: 2,
  });
  const { receipt } = validationReceipt([R7], 'compatible');

  // 1. Tampered challenge seal
  const tamperedSpec = structuredClone(spec);
  tamperedSpec.profile = 'compliant';
  const rSeal = verifyChallenge(tamperedSpec, { receipt, documents: [R7], submittedFiles: { packingRules } });
  assert.equal(rSeal.valid, false);
  assert.ok(rSeal.errors.some(e => e.code === 'CHALLENGE_SEAL_MISMATCH'));

  // 2. Drifted pinned ruleset
  const driftedSpec = createChallenge({
    id: 'https://example.org/challenges/drifted',
    profile: 'compatible',
    rulesetOverrides: { validator: 'epcis-assurance/0.0.0-old' },
  });
  const rDrift = verifyChallenge(driftedSpec, { documents: [R7] });
  assert.equal(rDrift.valid, false);
  assert.ok(rDrift.errors.some(e => e.code === 'RULESET_DRIFT'));

  // 3. Missing pinned file & mismatched pinned file
  const rMissing = verifyChallenge(spec, { receipt, documents: [R7] });
  assert.equal(rMissing.valid, false);
  assert.ok(rMissing.errors.some(e => e.code === 'PINNED_FILE_MISSING'));

  const rMismatch = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules: { schema: 'epcis/packing-rules/1', rules: { e1: 'total' } } },
  });
  assert.equal(rMismatch.valid, false);
  assert.ok(rMismatch.errors.some(e => e.code === 'PINNED_FILE_MISMATCH'));

  // 4. Unpermitted assumption relaxation & cap exceeded
  const rAssump = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules },
    declaredAssumptions: { relaxations: ['allowLegacy'], clockSkewMs: 2500, massTolerance: 0.05 },
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rAssump.valid, false);
  assert.ok(rAssump.errors.some(e => e.code === 'UNPERMITTED_ASSUMPTION'));
  assert.ok(rAssump.errors.some(e => e.code === 'ASSUMPTION_CAP_EXCEEDED'));
  assert.equal(rAssump.specIdentity.unpermittedAssumptions.length, 1);
  assert.equal(rAssump.specIdentity.capViolations.length, 2);

  // 5. Unpermitted external @context URL
  const docWithForeignCtx = structuredClone(R7);
  docWithForeignCtx['@context'] = [...docWithForeignCtx['@context'], 'https://example.org/unlisted-ctx.jsonld'];
  const rCtx = verifyChallenge(spec, {
    documents: [docWithForeignCtx],
    submittedFiles: { packingRules },
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rCtx.valid, false);
  assert.ok(rCtx.errors.some(e => e.code === 'UNPERMITTED_CONTEXT'));

  // 6. Verifier disagreement (node-native passes, python-shacl fails)
  const rDisagree = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules },
    verifierReports: [{ schema: 'epcis/shacl-diagnostic/1.0', conforms: false, violations: 2, shapeErrors: 0, loadErrors: 0 }],
  });
  assert.equal(rDisagree.valid, false);
  assert.equal(rDisagree.matrix.agreed, false);
  assert.ok(rDisagree.errors.some(e => e.code === 'VERIFIER_DISAGREEMENT'));
  assert.ok(rDisagree.errors.some(e => e.code === 'EXTERNAL_VERIFIER_FAILED'));

  // 7. Missing required verifier report -> valid true (no contradictions) but incomplete (quorumMet false)
  const rIncomplete = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules },
  });
  assert.equal(rIncomplete.valid, true);
  assert.equal(rIncomplete.complete, false);
  assert.equal(rIncomplete.quorumMet, false);
  assert.deepEqual(rIncomplete.matrix.missing, ['python-shacl']);

  // 8. Duplicate external verifier report rejected
  const rDup = verifyChallenge(spec, {
    receipt,
    documents: [R7],
    submittedFiles: { packingRules },
    verifierReports: [{ verifier: 'python-shacl', passed: true }, { verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rDup.valid, false);
  assert.ok(rDup.errors.some(e => e.code === 'DUPLICATE_VERIFIER_REPORT'));

  // 9. Unsigned receipt without original documents refused unless permitted
  const simpleSpec = createChallenge({ id: 'https://example.org/challenges/simple', profile: 'compatible' });
  const rUnsigned = verifyChallenge(simpleSpec, { receipt });
  assert.equal(rUnsigned.valid, false);
  assert.ok(rUnsigned.errors.some(e => e.code === 'UNSIGNED_RECEIPT_UNCONFIRMED'));

  // 10. Signed receipt verified with key + keyOwner
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const signed = validationReceipt([R7], 'compatible', {
    signKey: privateKey,
    verificationMethod: 'did:web:example.org#key-1',
    created: '2027-01-02T10:00:00Z',
  });
  const rSigned = verifyChallenge(simpleSpec, {
    receipt: signed.receipt,
    verifyKey: publicKey,
    keyOwner: 'did:web:example.org',
    at: '2027-01-02T10:05:00Z',
  });
  assert.equal(rSigned.valid, true);
  assert.equal(rSigned.complete, true);

  // 11. External verifier report lacking boolean passed/valid/ok/verdict is rejected
  assert.throws(() => verifyChallenge(simpleSpec, {
    documents: [R7],
    verifierReports: [{ verifier: 'custom-v', passed: 'yes' }],
  }), /boolean passed\/valid\/ok or verdict/);

  // 12. PG report failing profiles is detected (including fail-closed edge cases)
  const pgSpec = createChallenge({
    id: 'https://example.org/challenges/pg-fail',
    profile: 'compatible',
    requiredVerifiers: ['node-native', 'postgres-17'],
    quorum: 2,
  });
  for (const badPg of [
    { ok: false, profiles: [{ profile: 'full', ok: false, failed: ['full.01'] }] },
    { ok: false, profiles: [] },
    { ok: true, profiles: [{ profile: 'full', ok: false, failed: ['T01'] }] },
    { ok: false, profiles: [{ profile: 'full', ok: false, failed: [] }] },
  ]) {
    const rPgFail = verifyChallenge(pgSpec, { documents: [R7], verifierReports: [badPg] });
    assert.equal(rPgFail.valid, false, JSON.stringify(badPg));
    assert.ok(rPgFail.errors.some(e => e.code === 'EXTERNAL_VERIFIER_FAILED'));
  }
  assert.throws(() => verifyChallenge(pgSpec, { documents: [R7], verifierReports: [{ profiles: [null] }] }), /expected an object/);

  // 13. Forged receipt with dummy unverified proof is rejected without documents, and verificationMethod/proofPurpose are enforced
  const forged = structuredClone(receipt);
  forged.proof = { type: 'DataIntegrityProof', cryptosuite: 'eddsa-jcs-2022', verificationMethod: 'did:web:example.org#key-1', proofPurpose: 'assertionMethod', proofValue: 'zFAKE' };
  const rForged = verifyChallenge(simpleSpec, { receipt: forged });
  assert.equal(rForged.valid, false);
  assert.ok(rForged.errors.some(e => e.code === 'RECEIPT_SIGNATURE_UNVERIFIED'));

  // Missing keyOwner propagates reviewRequired
  const rNoOwner = verifyChallenge(simpleSpec, { receipt: signed.receipt, verifyKey: publicKey, at: '2027-01-02T10:05:00Z' });
  assert.equal(rNoOwner.valid, true);
  assert.equal(rNoOwner.reviewRequired, true);
  assert.ok(rNoOwner.alerts.some(a => a.reason === 'KEY_OWNER_NOT_STATED'));

  // Mismatched verificationMethod & proofPurpose rejected
  const rBadVm = verifyChallenge(simpleSpec, {
    receipt: signed.receipt, verifyKey: publicKey, keyOwner: 'did:web:example.org',
    at: '2027-01-02T10:05:00Z', expectedVerificationMethod: 'did:web:example.org#wrong',
  });
  assert.equal(rBadVm.valid, false);
  const rBadPurpose = verifyChallenge(simpleSpec, {
    receipt: signed.receipt, verifyKey: publicKey, keyOwner: 'did:web:example.org',
    at: '2027-01-02T10:05:00Z', expectedProofPurpose: 'authentication',
  });
  assert.equal(rBadPurpose.valid, false);

  // 14. contextAllowlist catches declared.extraContexts, receipt-only omission, and unpinned gs1.org URLs
  const rDeclCtx = verifyChallenge(spec, {
    receipt, documents: [R7], submittedFiles: { packingRules },
    declaredAssumptions: { extraContexts: ['https://example.org/sneaky.jsonld'] },
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rDeclCtx.valid, false);
  assert.ok(rDeclCtx.errors.some(e => e.code === 'UNPERMITTED_CONTEXT'));

  const rNoDocsCtx = verifyChallenge(spec, {
    receipt: signed.receipt, submittedFiles: { packingRules },
    verifyKey: publicKey, keyOwner: 'did:web:example.org', at: '2027-01-02T10:05:00Z',
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rNoDocsCtx.valid, false);
  assert.equal(rNoDocsCtx.specIdentity.fileChecks.contextAllowlist.status, 'missing');

  const evilGs1 = structuredClone(R7);
  evilGs1['@context'] = [...evilGs1['@context'], 'https://ref.gs1.org/standards/epcis/evil-unpinned.jsonld'];
  const rEvilGs1 = verifyChallenge(spec, {
    documents: [evilGs1], submittedFiles: { packingRules },
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rEvilGs1.valid, false);
  assert.ok(rEvilGs1.errors.some(e => e.code === 'UNPERMITTED_CONTEXT'));

  // 15. Empty-document compatible receipt rejected with NO_EVENTS
  const emptyDoc = { ...structuredClone(R7), epcisBody: { eventList: [] } };
  const emptyRc = validationReceipt([emptyDoc], 'compatible');
  const rEmptyRc = verifyChallenge(simpleSpec, { receipt: emptyRc.receipt, documents: [emptyDoc] });
  assert.equal(rEmptyRc.valid, false);
  assert.ok(rEmptyRc.errors.some(e => e.code === 'NO_EVENTS'));

  // 16. Quorum < requiredVerifiers.length passes with complete: true when quorum is met
  const qSpec = createChallenge({
    id: 'https://example.org/challenges/quorum-2-of-3',
    profile: 'compatible',
    requiredVerifiers: ['node-native', 'python-shacl', 'postgres-17'],
    quorum: 2,
  });
  const rQ2 = verifyChallenge(qSpec, {
    documents: [R7],
    verifierReports: [{ verifier: 'python-shacl', passed: true }],
  });
  assert.equal(rQ2.valid, true);
  assert.equal(rQ2.quorumMet, true);
  assert.equal(rQ2.complete, true);
  assert.deepEqual(rQ2.matrix.missing, ['postgres-17']);

  // 17. Boolean coercion refused in createChallenge/resilienceAudit
  assert.throws(() => createChallenge({ id: 'https://example.org/challenges/bad-q', quorum: true }), /quorum/);
  assert.throws(() => createChallenge({ id: 'https://example.org/challenges/bad-cap', assumptionCaps: { maxClockSkewMs: true } }), /maxClockSkewMs/);
  assert.throws(() => resilienceAudit([R7], { root: R7_LOT, topK: true }), /topK/);
});

test('A1: CLI createChallenge and verifyChallenge round-trip and exit codes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-challenge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const chFile = path.join(dir, 'challenge.json');
  const rcFile = path.join(dir, 'receipt.json');
  const shaclFile = path.join(dir, 'shacl-report.json');
  const badAssumpFile = path.join(dir, 'bad-assumptions.json');

  const mk = runCli('contracts', 'createChallenge', '--id', 'https://example.org/challenges/cli-1',
    '--profile', 'compatible', '--require-verifier', 'node-native', '--require-verifier', 'python-shacl', '--quorum', '2');
  assert.equal(mk.status, 0, mk.stderr);
  fs.writeFileSync(chFile, mk.stdout);

  const rc = runCli('contracts', 'validationReceipt', '--file', R7_FILE, '--profile', 'compatible');
  assert.equal(rc.status, 0, rc.stderr);
  fs.writeFileSync(rcFile, rc.stdout);

  // Missing python-shacl -> exit 3 (incomplete)
  const miss = runCli('contracts', 'verifyChallenge', '--challenge', chFile, '--receipt', rcFile, '--file', R7_FILE);
  assert.equal(miss.status, 3, miss.stderr);
  assert.equal(JSON.parse(miss.stdout).complete, false);

  // Supply passing python-shacl -> exit 0
  fs.writeFileSync(shaclFile, JSON.stringify({ schema: 'epcis/shacl-diagnostic/1.0', conforms: true, violations: 0, shapeErrors: 0, loadErrors: 0 }));
  const ok = runCli('contracts', 'verifyChallenge', '--challenge', chFile, '--receipt', rcFile,
    '--file', R7_FILE, '--verifier-report', shaclFile);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).quorumMet, true);

  // Supply unpermitted assumption -> exit 2
  fs.writeFileSync(badAssumpFile, JSON.stringify({ relaxations: ['allowLegacy'] }));
  const bad = runCli('contracts', 'verifyChallenge', '--challenge', chFile, '--receipt', rcFile,
    '--file', R7_FILE, '--verifier-report', shaclFile, '--assumptions', badAssumpFile);
  assert.equal(bad.status, 2, bad.stderr);
  assert.equal(JSON.parse(bad.stdout).valid, false);
});

test('A2: verifyFutureInvariance proves zero lookahead leakage on eventTime and recordTime cutoffs', () => {
  const byEvent = verifyFutureInvariance([R7], { eventTime: '2026-12-16T13:10:00+09:00' });
  assert.equal(byEvent.schema, FUTURE_INVARIANCE_SCHEMA);
  assert.equal(byEvent.leakFree, true);
  assert.equal(byEvent.casesTested, 3);
  assert.equal(byEvent.casesPassed, 3);
  assert.equal(byEvent.reviewRequired, false);

  const byRecord = verifyFutureInvariance([R7_REVIEW], { recordTime: '2026-12-16T06:00:00Z' });
  assert.equal(byRecord.leakFree, true);
  assert.equal(byRecord.casesTested, 4);
  assert.ok(byRecord.results.some(r => r.case === 'future-error-declaration' && r.invariant === true));

  // Works cleanly even when baseline.effective[0] already has a post-cutoff ErrorDeclaration AND custom @context prefix!
  const withExtAndPostDecl = structuredClone(R7_REVIEW);
  withExtAndPostDecl['@context'] = [...withExtAndPostDecl['@context'], { ext: 'https://example.org/ext/' }];
  withExtAndPostDecl.epcisBody.eventList[0]['ext:line'] = 'L1';
  const ev0 = withExtAndPostDecl.epcisBody.eventList[0];
  withExtAndPostDecl.epcisBody.eventList.push({
    ...structuredClone(ev0),
    recordTime: '2026-12-16T09:00:00Z',
    errorDeclaration: { declarationTime: '2026-12-16T09:00:00Z', reason: 'did_not_occur' },
  });
  const invExt = verifyFutureInvariance([withExtAndPostDecl], { recordTime: '2026-12-16T06:00:00Z' });
  assert.equal(invExt.leakFree, true);
  assert.equal(invExt.reviewRequired, false);

  // Fails closed if neither cutoff is supplied
  assert.throws(() => verifyFutureInvariance([R7], {}), /--at or --as-of-record-time/);
});

test('A2: fold default output is byte-identical without --verify-leak-free, and adds futureInvariance with it', () => {
  const plain = runCli('fold', '--file', R7_FILE, '--at', '2026-12-16T13:10:00+09:00');
  assert.equal(plain.status, 0, plain.stderr);
  const plainObj = JSON.parse(plain.stdout);
  assert.equal(Object.hasOwn(plainObj, 'futureInvariance'), false);

  const checked = runCli('fold', '--file', R7_FILE, '--at', '2026-12-16T13:10:00+09:00', '--verify-leak-free');
  assert.equal(checked.status, 0, checked.stderr);
  const checkedObj = JSON.parse(checked.stdout);
  assert.equal(checkedObj.stateDigest, plainObj.stateDigest);
  assert.equal(checkedObj.futureInvariance.leakFree, true);
  assert.equal(checkedObj.futureInvariance.baselineDigest, plainObj.stateDigest);
});

test('A2: resilienceAudit identifies single-point-of-failure events on R7 trace and integrates futureInvariance', () => {
  const report = resilienceAudit([R7], { root: R7_LOT, topK: 10 });
  assert.equal(report.schema, RESILIENCE_AUDIT_SCHEMA);
  assert.equal(report.baseline.observed, true);
  assert.equal(report.baseline.produced, 2);
  assert.equal(report.baseline.shipped, 1);
  assert.equal(report.summary.evaluatedEvents, 8);
  assert.ok(report.summary.singlePointsOfFailure >= 3);
  assert.equal(report.reviewRequired, true);
  assert.ok(report.alerts.some(a => a.reason === 'SINGLE_POINT_OF_FAILURE'));

  // TransformationEvent (commissioning) must be a critical SPOF (omitting it drops produced/shipped).
  const txSpof = report.bottlenecks.find(b => b.role === 'transformation');
  assert.ok(txSpof, 'expected transformation bottleneck');
  assert.equal(txSpof.isSinglePointOfFailure, true);
  assert.ok(txSpof.producedLost >= 2);

  // Shipping event must also be flagged as SPOF (omitting it loses shipped product).
  const shipSpof = report.bottlenecks.find(b => b.role === 'shipment');
  assert.ok(shipSpof, 'expected shipment bottleneck');
  assert.equal(shipSpof.shippedLost, 1);

  // Non-SPOF event (e.g. inspection) must report isSinglePointOfFailure === false
  const insp = report.allImpacts.find(b => b.role === 'inspection');
  assert.ok(insp, 'expected inspection event in allImpacts');
  assert.equal(insp.isSinglePointOfFailure, false);

  // Receiving event (receivedLost === 1) must be flagged as SPOF
  const recvSpof = report.bottlenecks.find(b => b.role === 'receipt');
  assert.ok(recvSpof, 'expected receipt bottleneck');
  assert.equal(recvSpof.receivedLost, 1);
  assert.equal(recvSpof.isSinglePointOfFailure, true);

  // Events without explicit eventID still have their deletion tested accurately (no false-zero SPOFs!)
  const noIdDoc = structuredClone(R7);
  for (const ev of noIdDoc.epcisBody.eventList) delete ev.eventID;
  const noIdReport = resilienceAudit([noIdDoc], { root: R7_LOT });
  assert.ok(noIdReport.summary.singlePointsOfFailure >= 3);
  assert.ok(noIdReport.bottlenecks.some(b => b.role === 'transformation'));

  // Omitting an unrelated corrective event (including uppercase NI: spelling in correctiveEventIDs) does not falsely crash trace
  const withUnrelatedCorr = structuredClone(R7);
  const badId = 'urn:uuid:1324bc58-04d9-4a70-8e21-b198ab709901';
  const fixId = 'ni:///sha-256;' + 'a'.repeat(64) + '?ver=CBV2.0';
  const fixIdUpper = 'NI:///SHA-256;' + 'A'.repeat(64) + '?ver=CBV2.0';
  const unrelatedEv = {
    type: 'ObjectEvent', eventID: badId, eventTime: '2026-12-16T12:00:00+09:00', eventTimeZoneOffset: '+09:00',
    action: 'OBSERVE', bizStep: 'inspecting', epcList: ['https://id.gs1.org/01/09520123456788/21/OTHER1'],
  };
  withUnrelatedCorr.epcisBody.eventList.push(
    unrelatedEv,
    { ...unrelatedEv, errorDeclaration: { declarationTime: '2026-12-16T12:05:00+09:00', reason: 'incorrect_data', correctiveEventIDs: [fixIdUpper] } },
    { ...unrelatedEv, eventID: fixId, eventTime: '2026-12-16T12:06:00+09:00' },
  );
  const corrReport = resilienceAudit([withUnrelatedCorr], { root: R7_LOT, topK: 20 });
  const fixImpact = corrReport.allImpacts.find(x => x.eventID.toLowerCase() === fixId.toLowerCase());
  assert.ok(fixImpact);
  assert.equal(fixImpact.isSinglePointOfFailure, false);
  assert.equal(fixImpact.degradationRatio, 0);

  // With --at + --verify-leak-free via CLI and --fail-on-review -> exit 2 due to SPOFs
  const cliRes = runCli('contracts', 'resilienceAudit', '--file', R7_FILE, '--root', R7_LOT,
    '--at', '2026-12-16T15:00:00+09:00', '--verify-leak-free', '--fail-on-review');
  assert.equal(cliRes.status, 2, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.futureInvariance.leakFree, true);
  assert.ok(parsed.bottlenecks.length > 0);
});
