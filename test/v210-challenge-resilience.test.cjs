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

  // 12. PG report failing profiles is detected
  const pgSpec = createChallenge({
    id: 'https://example.org/challenges/pg-fail',
    profile: 'compatible',
    requiredVerifiers: ['node-native', 'postgres-17'],
    quorum: 2,
  });
  const rPgFail = verifyChallenge(pgSpec, {
    documents: [R7],
    verifierReports: [{ ok: false, profiles: [{ profile: 'full', ok: false, failed: ['full.01'] }] }],
  });
  assert.equal(rPgFail.valid, false);
  assert.ok(rPgFail.errors.some(e => e.code === 'EXTERNAL_VERIFIER_FAILED'));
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

  // With --at + --verify-leak-free via CLI and --fail-on-review -> exit 2 due to SPOFs
  const cliRes = runCli('contracts', 'resilienceAudit', '--file', R7_FILE, '--root', R7_LOT,
    '--at', '2026-12-16T15:00:00+09:00', '--verify-leak-free', '--fail-on-review');
  assert.equal(cliRes.status, 2, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.futureInvariance.leakFree, true);
  assert.ok(parsed.bottlenecks.length > 0);
});
