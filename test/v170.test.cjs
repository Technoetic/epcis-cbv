'use strict';

// Comprehensive regression & adversarial tests for v0.17.0 (P0–P3):
// P0: Offline RFC 9901 SD-JWT selective disclosure (dte sd-sign / sd-disclose / sd-verify)
// P1: Periodic defrost separation (L1 + GLS + Baluev FAP + phase-folded cycle-median),
//     PDRS O(N) linear burst segmentation, multi-deviceID cross-sensor coherence/drift,
//     and clean-room VUS-ROC / VUS-PR range metrics
// P2: lotCooccurrence --null-control (pairReadiness, seeded permutation null, FAERS LLR)
// P3: partnerReconcile, snapshotRevisit, and W3C PROV-JSON (--format prov-json)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createEd25519KeyPair } = require('../kits/full/epcis/signing.cjs');
const {
  sdSignDte, sdDisclose, presentSdJwt, sdVerifyDte, encodeDisclosure, hashDisclosure, SD_JWT_TYPE,
} = require('../kits/full/epcis/sdjwt.cjs');
const {
  baluevFap, multiInstrumentGlsPower, analyzePeriodicDefrost, pdrsLinearDetect,
  crossSensorCoherenceAudit, computeVus,
} = require('../kits/full/epcis/sensor-periodic.cjs');
const { computeLLR } = require('../kits/full/epcis/cooccurrence-stats.cjs');
const { partnerReconcile, snapshotRevisit } = require('../kits/full/epcis/reconcile.cjs');
const { toProvJson } = require('../kits/full/epcis/prov.cjs');
const { lotCooccurrence, sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { readJSON } = require('../kits/full/epcis/input.cjs');
const bench = require('../scripts/benchmark-sensor.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7 = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const R7_CORR = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7-correction.json');
const COLD = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'cold-chain.json');
const r7Doc = readJSON(R7);
const r7CorrDoc = readJSON(R7_CORR);
const coldDoc = readJSON(COLD);

const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });

// ===========================================================================
// P0: Offline RFC 9901 SD-JWT Selective Disclosure
// ===========================================================================

test('P0: SD-JWT signs, selectively discloses without private key, and verifies offline', () => {
  const keys = createEd25519KeyPair();
  const issuer = 'did:web:issuer.example.org';
  const vm = issuer + '#key-1';
  const issued = sdSignDte([r7Doc], {
    id: 'https://issuer.example.org/dte/sd-r7',
    issuer,
    issuerName: 'Issuer Corp',
    validFrom: '2026-01-01T00:00:00Z',
    validUntil: '2030-01-01T00:00:00Z',
    created: '2026-12-26T00:00:00Z',
    signKey: keys.privateKey,
    verificationMethod: vm,
    decoys: 2,
  });

  assert.equal(issued.schema, 'epcis/sd-jwt/1.0');
  assert.equal(issued.typ, SD_JWT_TYPE);
  assert.equal(issued.alg, 'EdDSA');
  assert.equal(issued.sdAlg, 'sha-256');
  assert.ok(issued.compact.endsWith('~'));
  assert.ok(issued.disclosures.length > 0);
  assert.equal(issued.summary.decoys, r7Doc.epcisBody.eventList.length * 2);

  // Full presentation verifies cleanly against keyOwner & source documents
  const fullVerify = sdVerifyDte(issued, {
    verifyKey: keys.publicKey,
    keyOwner: issuer,
    at: '2026-12-27T00:00:00Z',
    documents: [r7Doc],
  });
  assert.equal(fullVerify.valid, true);
  assert.equal(fullVerify.authenticated, true);
  assert.equal(fullVerify.signature, 'verified');
  assert.equal(fullVerify.signer, 'matches-issuer');
  assert.equal(fullVerify.content, 'matches');
  assert.equal(fullVerify.disclosedCount, issued.disclosures.length);
  // Decoys remain undisclosed in redactedCount
  assert.equal(fullVerify.redactedCount, issued.summary.decoys);

  // Intermediary redacts bizLocation & bizTransactionList WITHOUT private key.
  // What is hidden is said to the caller, not in the file for the partner.
  const { file: redacted, hidden } = presentSdJwt(issued, { hide: ['bizLocation', 'bizTransactionList'] });
  assert.ok(hidden.length > 0);
  assert.equal(redacted.summary.retainedCount + hidden.length, issued.disclosures.length);
  // Issuer JWS is byte-for-byte identical
  assert.equal(redacted.compact.split('~')[0], issued.compact.split('~')[0]);

  const partialVerify = sdVerifyDte(redacted, {
    verifyKey: keys.publicKey,
    keyOwner: issuer,
    at: '2026-12-27T00:00:00Z',
    documents: [r7Doc],
  });
  assert.equal(partialVerify.valid, true);
  assert.equal(partialVerify.authenticated, true);
  assert.equal(partialVerify.signature, 'verified');
  assert.equal(partialVerify.content, 'partial');
  assert.ok(partialVerify.sourceComparison.redactedFieldCount > 0);
  for (const ev of partialVerify.reconstructed.credentialSubject) {
    assert.equal(Object.hasOwn(ev, 'bizLocation'), false);
    assert.equal(Object.hasOwn(ev, 'bizTransactionList'), false);
  }

  // Reveal-only selector keeps only readPoint
  const readPointOnly = sdDisclose(issued, { reveal: ['readPoint'] });
  assert.ok(readPointOnly.disclosedClaims.every(d => d.claim === 'readPoint'));
  const rpVerify = sdVerifyDte(readPointOnly, {
    verifyKey: keys.publicKey,
    keyOwner: issuer,
    at: '2026-12-27T00:00:00Z',
  });
  assert.equal(rpVerify.valid, true);
  assert.equal(rpVerify.authenticated, true);
});

test('P0: SD-JWT verification fails closed on tampering, collisions, duplicates, expiry, and wrong owner', () => {
  const keys = createEd25519KeyPair();
  const otherKeys = createEd25519KeyPair();
  const issuer = 'did:web:issuer.example.org';
  const issued = sdSignDte([r7Doc], {
    id: 'https://issuer.example.org/dte/sd-adv',
    issuer,
    issuerName: 'Issuer Corp',
    validFrom: '2026-06-01T00:00:00Z',
    validUntil: '2026-12-31T00:00:00Z',
    created: '2026-06-01T00:00:00Z',
    signKey: keys.privateKey,
    verificationMethod: issuer + '#key-1',
  });

  // 1. Wrong public key -> INVALID_SIGNATURE
  const wrongKey = sdVerifyDte(issued, { verifyKey: otherKeys.publicKey, keyOwner: issuer, at: '2026-07-01T00:00:00Z' });
  assert.equal(wrongKey.valid, false);
  assert.equal(wrongKey.authenticated, false);
  assert.ok(wrongKey.errors.some(e => e.code === 'INVALID_SIGNATURE'));

  // 2. Tampered disclosure value -> UNUSED_DISCLOSURE (digest mismatch)
  const parts = issued.compact.split('~');
  const forged = encodeDisclosure('salt_1234567890abcdef', 'readPoint', { id: 'https://evil.example/loc' });
  const tamperedCompact = [parts[0], forged, ...parts.slice(2)].join('~');
  const tampered = sdVerifyDte(tamperedCompact, { verifyKey: keys.publicKey, keyOwner: issuer, at: '2026-07-01T00:00:00Z' });
  assert.equal(tampered.valid, false);
  assert.ok(tampered.errors.some(e => e.code === 'UNUSED_DISCLOSURE'));

  // 3. Duplicate disclosure -> DUPLICATE_DISCLOSURE
  const dupCompact = [parts[0], parts[1], parts[1], ...parts.slice(2)].join('~');
  const dup = sdVerifyDte(dupCompact, { verifyKey: keys.publicKey, keyOwner: issuer, at: '2026-07-01T00:00:00Z' });
  assert.equal(dup.valid, false);
  assert.ok(dup.errors.some(e => e.code === 'DUPLICATE_DISCLOSURE'));

  // 4. Forged alg: "none" header -> rejected
  const jwsSegs = parts[0].split('.');
  const noneHdr = Buffer.from(JSON.stringify({ alg: 'none', typ: SD_JWT_TYPE, kid: issuer + '#key-1' })).toString('base64url');
  const algNoneCompact = [[noneHdr, jwsSegs[1], jwsSegs[2]].join('.'), ...parts.slice(1)].join('~');
  const algNone = sdVerifyDte(algNoneCompact, { verifyKey: keys.publicKey, at: '2026-07-01T00:00:00Z' });
  assert.equal(algNone.valid, false);
  assert.ok(algNone.errors.some(e => e.code === 'UNSUPPORTED_ALG'));

  // 5. Expired & not-yet-valid checks
  const expired = sdVerifyDte(issued, { verifyKey: keys.publicKey, keyOwner: issuer, at: '2027-01-01T00:00:00Z' });
  assert.equal(expired.valid, false);
  assert.equal(expired.validity.status, 'expired');
  const early = sdVerifyDte(issued, { verifyKey: keys.publicKey, keyOwner: issuer, at: '2026-01-01T00:00:00Z' });
  assert.equal(early.valid, false);
  assert.equal(early.validity.status, 'not-yet-valid');

  // 6. Wrong keyOwner & missing keyOwner
  const wrongOwner = sdVerifyDte(issued, { verifyKey: keys.publicKey, keyOwner: 'did:web:other.example.org', at: '2026-07-01T00:00:00Z' });
  assert.equal(wrongOwner.valid, false);
  assert.ok(wrongOwner.errors.some(e => e.code === 'SIGNER_NOT_ISSUER'));

  const noOwner = sdVerifyDte(issued, { verifyKey: keys.publicKey, at: '2026-07-01T00:00:00Z' });
  assert.equal(noOwner.valid, true);
  assert.equal(noOwner.authenticated, false);
  assert.ok(noOwner.alerts.some(a => a.reason === 'KEY_OWNER_NOT_STATED'));

  // 7. Forbidden claim name '_sd' in disclosure
  const badDisc = Buffer.from(JSON.stringify(['salt_1234567890abcdef', '_sd', 'evil'])).toString('base64url');
  const badDiscCompact = [parts[0], badDisc, ''].join('~');
  const badDiscRes = sdVerifyDte(badDiscCompact, { verifyKey: keys.publicKey, at: '2026-07-01T00:00:00Z' });
  assert.equal(badDiscRes.valid, false);
  assert.ok(badDiscRes.errors.some(e => e.code === 'INVALID_DISCLOSURE'));

  // 8. Malformed or unbound KB-JWT slot rejected offline (fails closed)
  const kbCompact = issued.compact + 'eyJhbGciOiJFZERTQSJ9.e30.sig';
  const kbRes = sdVerifyDte(kbCompact, { verifyKey: keys.publicKey, at: '2026-07-01T00:00:00Z' });
  assert.equal(kbRes.valid, false);
  assert.equal(kbRes.authenticated, false);
  assert.ok(kbRes.errors.some(e => ['INVALID_KB_JWT', 'MISSING_HOLDER_CNF', 'KB_SD_HASH_MISMATCH'].includes(e.code)));

  // 9. Source modification detection on disclosed fields
  const alteredDoc = structuredClone(r7Doc);
  alteredDoc.epcisBody.eventList[0].readPoint.id = 'https://id.gs1.org/414/9999999999994';
  const srcDiff = sdVerifyDte(issued, { verifyKey: keys.publicKey, keyOwner: issuer, at: '2026-07-01T00:00:00Z', documents: [alteredDoc] });
  assert.equal(srcDiff.valid, false);
  assert.equal(srcDiff.content, 'differs');
  assert.ok(srcDiff.errors.some(e => e.code === 'EVENT_MODIFIED'));
});

test('P0: CLI dte sd-sign / sd-disclose / sd-verify end-to-end with --require-authenticated', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-sdjwt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = createEd25519KeyPair();
  const privFile = path.join(dir, 'priv.pem');
  const pubFile = path.join(dir, 'pub.pem');
  const fullFile = path.join(dir, 'issued.json');
  const redFile = path.join(dir, 'redacted.json');
  fs.writeFileSync(privFile, keys.privateKeyPem);
  fs.writeFileSync(pubFile, keys.publicKeyPem);

  const signed = runCli('dte', 'sd-sign', '--file', R7,
    '--id', 'https://example.org/dte/cli-1',
    '--issuer', 'did:web:example.org',
    '--issuer-name', 'Example Org',
    '--valid-from', '2026-01-01T00:00:00Z',
    '--valid-until', '2030-01-01T00:00:00Z',
    '--created', '2026-12-26T00:00:00Z',
    '--sign-key', privFile,
    '--verification-method', 'did:web:example.org#k1',
    '--decoys', '1');
  assert.equal(signed.status, 0, signed.stderr);
  fs.writeFileSync(fullFile, signed.stdout);

  const disclosed = runCli('dte', 'sd-disclose', '--file', fullFile, '--hide', 'bizLocation');
  assert.equal(disclosed.status, 0, disclosed.stderr);
  fs.writeFileSync(redFile, disclosed.stdout);

  const okVerify = runCli('dte', 'sd-verify', '--file', redFile, '--source', R7,
    '--verify-key', pubFile, '--key-owner', 'did:web:example.org',
    '--at', '2026-12-27T00:00:00Z', '--require-authenticated');
  assert.equal(okVerify.status, 0, okVerify.stderr);
  const parsed = JSON.parse(okVerify.stdout);
  assert.equal(parsed.authenticated, true);
  assert.equal(parsed.content, 'partial');

  // Without --key-owner, --require-authenticated exits 2
  const unauth = runCli('dte', 'sd-verify', '--file', redFile,
    '--verify-key', pubFile, '--at', '2026-12-27T00:00:00Z', '--require-authenticated');
  assert.equal(unauth.status, 2);
});

// ===========================================================================
// P1: Periodic Defrost, PDRS O(N), Multi-deviceID Drift, Clean-Room VUS
// ===========================================================================

test('P1: periodic defrost removes repeating defrost cycles while preserving composite real excursions', () => {
  const defrost = bench.synthetic('defrost', 34);
  const excursion = bench.synthetic('excursion', 32);
  const normal = bench.synthetic('normal', 33);

  const rDefrost = analyzePeriodicDefrost(defrost.points);
  assert.equal(rDefrost.detected, true);
  assert.ok(rDefrost.baluevFap < 0.01);
  assert.ok(rDefrost.l1Reduction > 0.5);
  assert.ok(rDefrost.periodMinutes >= 110 && rDefrost.periodMinutes <= 130);

  const rExc = analyzePeriodicDefrost(excursion.points);
  assert.equal(rExc.detected, false);

  const rNorm = analyzePeriodicDefrost(normal.points);
  assert.equal(rNorm.detected, false);

  // Composite series: 5 repeating defrost cycles (+2.3C every 120 min) PLUS 1 genuine real excursion (+5.0C)
  const compositePts = [];
  for (let i = 0; i < 60; i++) {
    const t = (i + 1) * 10;
    const defrostPulse = i % 12 >= 7 && i % 12 <= 9 ? 2.3 : 0;
    const realExcursion = i >= 15 && i <= 18 ? 5.0 : 0;
    compositePts.push({ t, value: Number((4.0 + 0.12 * Math.sin(i) + defrostPulse + realExcursion).toFixed(4)) });
  }
  const compDoc = bench.toDocument(compositePts);
  const resDefrostOnly = sensorTraceAnomaly([bench.toDocument(defrost.points)], {
    method: 'focus-online', threshold: 10, periodicDefrost: true,
  });
  assert.equal(resDefrostOnly.anomalies.filter(a => a.reason === 'FOCUS_CHANGEPOINT').length, 0);
  // Must honestly disclose non-prefix-monotonic when periodicDefrost is active
  assert.equal(resDefrostOnly.prefixMonotonic, false);

  const resComposite = sensorTraceAnomaly([compDoc], {
    method: 'focus-online', threshold: 10, periodicDefrost: true,
  });
  assert.equal(resComposite.series[0].periodicDefrost.detected, true);
  const changepoints = resComposite.anomalies.filter(a => a.reason === 'FOCUS_CHANGEPOINT');
  assert.ok(changepoints.length >= 1, 'real excursion must still be detected after defrost removal');

  // 4-cycle composite with explicit defrostFap: 0.05 also separates defrost cleanly
  const comp48 = compositePts.slice(0, 48);
  const resComp48 = sensorTraceAnomaly([bench.toDocument(comp48)], {
    method: 'focus-online', threshold: 10, periodicDefrost: true, defrostFap: 0.05,
  });
  assert.equal(resComp48.series[0].periodicDefrost.detected, true);
  assert.ok(resComp48.anomalies.some(a => a.reason === 'FOCUS_CHANGEPOINT'));

  // Verify mathematical properties of Baluev FAP & Multi-Instrument GLS
  assert.equal(baluevFap(0, 36, 0.025, 350), 1);
  assert.ok(baluevFap(0.6, 36, 0.025, 350) < 0.001);
  const ts = Array.from({ length: 36 }, (_, i) => i * 10);
  const ys = ts.map((t, i) => (i < 18 ? 2 : 10) + 2.0 * Math.cos((2 * Math.PI * t) / 120));
  const groups = ts.map((_, i) => (i < 18 ? 0 : 1));
  const glsMulti = multiInstrumentGlsPower(ts, ys, groups, (2 * Math.PI) / 120);
  assert.ok(glsMulti.power > 0.99, 'multi-instrument GLS projects out inter-device offset cleanly');
});

test('P1: pdrs-linear detects bursts in O(N), respects TIME_GAP, and rejects incompatible options', () => {
  const exc = bench.synthetic('excursion', 32);
  const miss = bench.synthetic('missing', 35);
  const res = sensorTraceAnomaly([bench.toDocument(exc.points)], { method: 'pdrs-linear', threshold: 3.0 });
  assert.equal(res.series[0].complexity, 'O(N)');
  assert.ok(res.anomalies.some(a => a.reason === 'PDRS_SEGMENT'));

  const resGap = sensorTraceAnomaly([bench.toDocument(miss.points)], { method: 'pdrs-linear', threshold: 3.5 });
  assert.ok(resGap.anomalies.some(a => a.reason === 'TIME_GAP'));

  assert.throws(() => sensorTraceAnomaly([bench.toDocument(exc.points)], { method: 'pdrs-linear', scoreAxes: true }), /knn/);
  assert.throws(() => sensorTraceAnomaly([bench.toDocument(exc.points)], { method: 'pdrs-linear', warmup: 5 }), /focus-online/);
  assert.equal(pdrsLinearDetect(exc.points.slice(0, 3), { minPoints: 6 }).scored, false);
});

test('P1: cross-sensor drift separates corroborated shipment excursions from single-device drift', () => {
  const epoch = Date.UTC(2026, 0, 1);
  const iso = m => new Date(epoch + m * 60_000).toISOString();
  const baseEv = coldDoc.epcisBody.eventList[0];

  function twoSensorDoc(valsA, valsB) {
    const events = [];
    for (let i = 0; i < valsA.length; i++) {
      const t = iso(i * 10);
      events.push({
        ...baseEv,
        eventID: `urn:uuid:11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`,
        eventTime: t, eventTimeZoneOffset: '+00:00',
        sensorElementList: [
          { sensorMetadata: { deviceID: 'https://id.gs1.org/8004/4012345SENSORA', time: t },
            sensorReport: [{ type: 'Temperature', value: valsA[i], uom: 'CEL' }] },
          { sensorMetadata: { deviceID: 'https://id.gs1.org/8004/4012345SENSORB', time: t },
            sensorReport: [{ type: 'Temperature', value: valsB[i], uom: 'CEL' }] },
        ],
      });
    }
    return { ...coldDoc, epcisBody: { eventList: events } };
  }

  // Case A: both sensors shift together (+4C) -> corroborated excursion
  const sharedA = [4.0, 4.1, 3.9, 4.0, 4.1, 4.0, 8.1, 8.3, 8.2, 8.0, 4.1, 4.0];
  const sharedB = [4.1, 4.0, 4.0, 4.1, 4.0, 4.1, 8.2, 8.1, 8.3, 8.1, 4.0, 4.1];
  const corrob = sensorTraceAnomaly([twoSensorDoc(sharedA, sharedB)], { crossSensorDrift: true });
  assert.equal(corrob.crossSensorAudit.multiDeviceGroups, 1);
  assert.equal(corrob.crossSensorAudit.corroboratedExcursionCount, 1);
  assert.equal(corrob.crossSensorAudit.singleDeviceDriftCount, 0);
  assert.equal(corrob.crossSensorAudit.reviewRequired, false);

  // Case B: sensor A drifts up to 8.5C while sensor B stays stable at 4.0C -> single_device_drift
  const driftA = [4.0, 4.1, 4.2, 4.5, 5.1, 5.8, 6.5, 7.2, 7.8, 8.4, 8.5, 8.6];
  const flatB = [4.0, 4.1, 3.9, 4.0, 4.1, 4.0, 4.0, 4.1, 3.9, 4.0, 4.1, 4.0];
  const drifted = sensorTraceAnomaly([twoSensorDoc(driftA, flatB)], { crossSensorDrift: true });
  assert.equal(drifted.crossSensorAudit.singleDeviceDriftCount, 1);
  assert.equal(drifted.crossSensorAudit.reviewRequired, true);
  assert.equal(drifted.reviewRequired, true);
  assert.ok(drifted.disclosure.warnings.some(w => w.code === 'SINGLE_DEVICE_DRIFT'));
  assert.equal(crossSensorCoherenceAudit([]).multiDeviceGroups, 0);
});

test('P1: clean-room VUS-ROC / VUS-PR and benchmark-sensor v0.17.0 preserve existing 6 methods', () => {
  const labels = [0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0];
  const perfect = [0.1, 0.1, 0.1, 0.2, 9.0, 9.5, 9.2, 0.2, 0.1, 0.1, 0.1, 0.1];
  const inverted = perfect.map(v => 10 - v);
  const vPerf = computeVus(perfect, labels, 2);
  const vInv = computeVus(inverted, labels, 2);
  assert.ok(vPerf.vusRoc > 0.95 && vPerf.vusRoc <= 1);
  assert.ok(vPerf.vusPr > 0.95 && vPerf.vusPr <= 1);
  assert.ok(vPerf.vusRoc > vInv.vusRoc);

  const b = bench.benchmark();
  assert.equal(b.methods['focus-periodic-defrost'].syntheticHoldout.intervalRecall, 1);
  assert.equal(b.methods['focus-periodic-defrost'].syntheticHoldout.falseAlerts, 0);
  assert.equal(b.methods['focus-periodic-defrost'].syntheticHoldout.alertOverlapPrecision, 1);
  assert.equal(b.methods['pdrs-linear'].syntheticHoldout.intervalRecall, 1);
  assert.equal(b.vusMetrics.schema, 'epcis/sensor-vus-metrics/1.0');
  assert.ok(b.vusMetrics.byMethod['focus-periodic-defrost'].meanVusRoc > 0.7);
});

// ===========================================================================
// P2: lotCooccurrence --null-control (pairReadiness, permutation null, LLR)
// ===========================================================================

test('P2: lotCooccurrence --null-control classifies pairReadiness, runs seeded permutation null and LLR', () => {
  // Default call stays untouched (no nullControl property)
  const plain = lotCooccurrence([r7Doc]);
  assert.equal(Object.hasOwn(plain, 'nullControl'), false);

  // Build synthetic multi-context document with:
  // - 1 single-context pair (mat-single + eq-single) -> no_claim
  // - 1 strong pair (mat-hot + eq-hot) repeated in 4 of 12 transformations -> corroborated + LLR > 0
  // - 8 background contexts with distinct materials & equipment
  const events = [];
  const makeTransform = (idx, mat, eq) => ({
    type: 'TransformationEvent',
    eventID: `urn:uuid:22222222-2222-4222-8222-${String(idx).padStart(12, '0')}`,
    eventTime: `2026-12-${String(10 + idx).padStart(2, '0')}T10:00:00Z`,
    eventTimeZoneOffset: '+00:00',
    transformationID: `urn:uuid:33333333-3333-4333-8333-${String(idx).padStart(12, '0')}`,
    inputQuantityList: [{ epcClass: `https://id.gs1.org/01/09520123456795/10/${mat}`, quantity: 1, uom: 'KGM' }],
    outputEPCList: [`https://id.gs1.org/01/09520123456788/21/P${idx}`],
    readPoint: { id: `https://plant.example.org/eq/${eq}` },
  });
  for (let i = 1; i <= 4; i++) events.push(makeTransform(i, 'HOT', 1001));
  events.push(makeTransform(5, 'SINGLE', 1002));
  for (let i = 6; i <= 12; i++) events.push(makeTransform(i, `BG${i}`, 2000 + i));

  const doc = {
    '@context': r7Doc['@context'],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate: '2026-12-26T00:00:00Z',
    epcisBody: { eventList: events },
  };

  const resA = lotCooccurrence([doc], { nullControl: true, seed: 123, permutations: 200, minIndependentRuns: 3 });
  const resB = lotCooccurrence([doc], { nullControl: true, seed: 123, permutations: 200, minIndependentRuns: 3 });
  assert.deepEqual(resA.nullControl, resB.nullControl, 'same seed must be deterministic');
  assert.equal(resA.nullControl.schema, 'epcis/cooccurrence-null-control/1.0');

  const hotEntry = resA.nullControl.pairs.find(p => p.b.id.endsWith('/HOT'));
  const singleEntry = resA.nullControl.pairs.find(p => p.b.id.endsWith('/SINGLE'));
  assert.ok(hotEntry && singleEntry);
  assert.equal(singleEntry.pairReadiness, 'no_claim');
  assert.equal(singleEntry.disproportionalitySignal, false);
  assert.equal(hotEntry.pairReadiness, 'corroborated');
  // Exact closed-form FAERS LLR for obs=4, dA=4, dB=4, N=12: 4*ln(3) + 8*ln(8 / (12 - 4/3)) = 2.092993
  const expectedLlr = 4 * Math.log(4 / (16 / 12)) + 8 * Math.log(8 / (12 - 16 / 12));
  assert.ok(Math.abs(hotEntry.llr - expectedLlr) < 1e-5, `expected exact LLR ${expectedLlr}, got ${hotEntry.llr}`);
  assert.ok(hotEntry.empiricalPValue <= 0.05);
  assert.equal(hotEntry.disproportionalitySignal, true);
  assert.equal(computeLLR(1, 5, 5, 10), 0, 'obs <= expected gives LLR 0');

  // Guard: --seed without --null-control rejected by CLI
  const badCli = runCli('contracts', 'lotCooccurrence', '--file', R7, '--seed', '7');
  assert.equal(badCli.status, 1);
});

// ===========================================================================
// P3: partnerReconcile, snapshotRevisit, and W3C PROV-JSON export
// ===========================================================================

test('P3: partnerReconcile explains URN/DL, clock skew, unit conversion, and flags true conflicts', () => {
  // 1. Exact identity -> equal, 0 unexplained
  const exact = partnerReconcile([r7Doc], [r7Doc]);
  assert.equal(exact.schema, 'epcis/partner-reconcile/1.0');
  assert.equal(exact.catalogRelationship, 'equal');
  assert.equal(exact.counts.nUnexplained, 0);
  assert.equal(exact.needsConfirmation, false);
  assert.ok(exact.checked.length >= 5);

  // 2. URN vs Digital Link + 30s clock skew + GRM vs KGM unit conversion -> ALL explained!
  const partnerDoc = structuredClone(r7Doc);
  // Convert event 0 inputQuantityList 2 KGM -> 2000 GRM and add +20s clock skew
  partnerDoc.epcisBody.eventList[0].inputQuantityList[0].quantity = 2000;
  partnerDoc.epcisBody.eventList[0].inputQuantityList[0].uom = 'GRM';
  partnerDoc.epcisBody.eventList[0].eventTime = '2026-12-16T13:00:20+09:00';
  // Convert event 2 childEPCs to EPC URN equivalents (SGTIN 09520123456788 -> urn:epc:id:sgtin:9520123.045678.*)
  partnerDoc.epcisBody.eventList[2].childEPCs = [
    'urn:epc:id:sgtin:9520123.045678.1001',
    'urn:epc:id:sgtin:9520123.045678.1002',
  ];

  const reconciled = partnerReconcile([r7Doc], [partnerDoc], { clockSkewSec: 60, unitTolerance: 0.001 });
  assert.equal(reconciled.counts.nUnexplained, 0);
  assert.equal(reconciled.needsConfirmation, false);
  const reasons = reconciled.explainedDifferences.flatMap(d => d.reasons);
  assert.ok(reasons.includes('UNIT_CONVERSION_EQUIVALENT'));
  assert.ok(reasons.includes('CLOCK_SKEW_WITHIN_TOLERANCE'));
  assert.ok(reasons.includes('IDENTIFIER_FORMAT_EQUIVALENT'));

  // 3. Exceeding clock skew or quantity tolerance -> unexplained conflict + needsConfirmation
  const conflictDoc = structuredClone(r7Doc);
  conflictDoc.epcisBody.eventList[0].inputQuantityList[0].quantity = 3.5; // was 2 KGM
  conflictDoc.epcisBody.eventList[1].eventTime = '2026-12-16T14:30:00+09:00'; // > 60s skew
  const conflicted = partnerReconcile([r7Doc], [conflictDoc], { clockSkewSec: 60, unitTolerance: 0.001 });
  assert.equal(conflicted.counts.nUnexplained, 2);
  assert.equal(conflicted.needsConfirmation, true);
  assert.equal(conflicted.reviewRequired, true);
  const codes = conflicted.unexplainedConflicts.map(c => c.code);
  assert.ok(codes.includes('QUANTITY_OR_SENSOR_DISAGREEMENT'));
  assert.ok(codes.includes('CLOCK_SKEW_EXCEEDED'));
});

test('P3: snapshotRevisit explains errorDeclaration retractions and catches unexplained disappearances', () => {
  // With r7-correction applied in after snapshot, retracted event is explained (not unexplained conflict)
  const retracted = snapshotRevisit([r7Doc], [r7Doc, r7CorrDoc]);
  assert.equal(retracted.schema, 'epcis/snapshot-revisit/1.0');
  assert.equal(retracted.counts.nUnexplained, 0);
  assert.ok(retracted.explainedDifferences.some(d => d.reasons.includes('RETRACTED_BY_ERROR_DECLARATION')));

  // Silently deleting an event without errorDeclaration -> UNEXPLAINED_VANISHED
  const truncatedAfter = structuredClone(r7Doc);
  truncatedAfter.epcisBody.eventList = truncatedAfter.epcisBody.eventList.slice(0, -1);
  const vanished = snapshotRevisit([r7Doc], [truncatedAfter]);
  assert.equal(vanished.counts.nUnexplained, 1);
  assert.equal(vanished.needsConfirmation, true);
  assert.ok(vanished.unexplainedConflicts.some(c => c.code === 'UNEXPLAINED_VANISHED'));
});

test('P3: PROV-JSON export works via API and CLI on validationReceipt, judgmentProfile, and reconcile', () => {
  // The result is the value of the entity that the command made. PROV-JSON has
  // no other place for it.
  const resultIn = prov => JSON.parse(Object.entries(prov.entity).find(([id]) => id.startsWith('tool:artifact_'))[1]['prov:value']);
  const documentIn = prov => Object.entries(prov.entity).find(([id]) => id.startsWith('tool:document_'))[1];

  const vr = runCli('contracts', 'validationReceipt', '--file', R7, '--format', 'prov-json');
  assert.equal(vr.status, 0, vr.stderr);
  const vrProv = JSON.parse(vr.stdout);
  assert.equal(Object.hasOwn(vrProv, 'schema') || Object.hasOwn(vrProv, 'artifact'), false);
  assert.equal(vrProv.prefix.prov, 'http://www.w3.org/ns/prov#');
  assert.ok(Object.keys(vrProv.entity).length >= 2);
  assert.ok(Object.keys(vrProv.activity).length === 1);
  assert.ok(Object.keys(vrProv.wasGeneratedBy).length === 1);
  assert.ok(Object.keys(vrProv.wasDerivedFrom).length >= 1);

  const jp = runCli('contracts', 'judgmentProfile', '--file', R7,
    '--root', 'https://id.gs1.org/01/09520123456795/10/R7', '--format', 'prov-json');
  assert.equal(jp.status, 0, jp.stderr);
  const jpProv = JSON.parse(jp.stdout);
  assert.equal(resultIn(jpProv).schema, 'epcis/judgment/2.0');

  const pr = runCli('contracts', 'partnerReconcile', '--left', R7, '--right', R7, '--format', 'prov-json');
  assert.equal(pr.status, 0, pr.stderr);
  const prProv = JSON.parse(pr.stdout);
  assert.equal(resultIn(prProv).catalogRelationship, 'equal');

  const sr = runCli('contracts', 'snapshotRevisit', '--before', R7, '--after', R7, '--after', R7_CORR, '--format', 'prov-json');
  assert.equal(sr.status, 0, sr.stderr);
  const srProv = JSON.parse(sr.stdout);
  assert.equal(resultIn(srProv).counts.nUnexplained, 0);

  // Direct API export test
  const direct = toProvJson(partnerReconcile([r7Doc], [r7Doc]), { generatedAt: '2026-12-27T00:00:00Z' });
  assert.equal(resultIn(direct).catalogRelationship, 'equal');

  // Audit regressions (BLOCKING #5): document entities carry real sha256 digests and judgmentProfile populates used/wasDerivedFrom
  assert.match(documentIn(vrProv)['tool:digest'], /^sha256:[0-9a-f]{64}$/);
  assert.ok(Object.keys(jpProv.used).length >= 1, 'judgmentProfile PROV-JSON must populate used');
  assert.ok(Object.keys(jpProv.wasDerivedFrom).length >= 1, 'judgmentProfile PROV-JSON must populate wasDerivedFrom');
  assert.deepEqual(documentIn(jpProv), documentIn(vrProv));
});

test('Audit regressions: SD-JWT prototype pollution, duplicate JSON keys, evil context/vct, bounded CLI reads', () => {
  const keys = createEd25519KeyPair();
  const issuer = 'did:web:issuer.example.org';
  const crypto = require('node:crypto');
  const signRaw = (hdrText, payObj, discs = []) => {
    const h = Buffer.from(hdrText, 'utf8').toString('base64url');
    const p = Buffer.from(JSON.stringify(payObj), 'utf8').toString('base64url');
    const sig = crypto.sign(null, Buffer.from(`${h}.${p}`, 'ascii'), keys.privateKey).toString('base64url');
    return [`${h}.${p}.${sig}`, ...discs, ''].join('~');
  };

  // 1. __proto__, constructor, prototype disclosure injection rejected
  for (const badKey of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => encodeDisclosure('salt_1234567890abcdef', badKey, { evil: true }), /forbidden|prototype/);
    const rawDisc = Buffer.from(JSON.stringify(['salt_1234567890abcdef', badKey, { evil: true }])).toString('base64url');
    const dHash = hashDisclosure(rawDisc);
    const tok = signRaw(JSON.stringify({ alg: 'EdDSA', typ: SD_JWT_TYPE, kid: issuer + '#k1' }), {
      iss: issuer, jti: 'https://issuer.example.org/dte/p', vct: 'https://vocabulary.uncefact.org/untp/DigitalTraceabilityEvent',
      _sd_alg: 'sha-256',
      dte: {
        '@context': ['https://www.w3.org/ns/credentials/v2', 'https://vocabulary.uncefact.org/untp/0.8.0/context/', 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
        type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
        id: 'https://issuer.example.org/dte/p',
        issuer: { type: ['CredentialIssuer'], id: issuer, name: 'Issuer' },
        credentialSubject: [{ ...r7Doc.epcisBody.eventList[0], _sd: [dHash] }],
      },
    }, [rawDisc]);
    const res = sdVerifyDte(tok, { verifyKey: keys.publicKey, keyOwner: issuer });
    assert.equal(res.valid, false, `must reject ${badKey} disclosure`);
    assert.equal(res.authenticated, false);
  }

  // 2. Duplicate key in JWS header ({"alg":"none","alg":"EdDSA"}) rejected
  const dupTok = signRaw(`{"alg":"none","alg":"EdDSA","typ":"${SD_JWT_TYPE}","kid":"${issuer}#k1"}`, {
    iss: issuer, jti: 'https://issuer.example.org/dte/dup', vct: 'https://vocabulary.uncefact.org/untp/DigitalTraceabilityEvent',
    _sd_alg: 'sha-256',
    dte: {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://vocabulary.uncefact.org/untp/0.8.0/context/', 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld'],
      type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
      id: 'https://issuer.example.org/dte/dup',
      issuer: { type: ['CredentialIssuer'], id: issuer, name: 'Issuer' },
      credentialSubject: [r7Doc.epcisBody.eventList[0]],
    },
  });
  const dupRes = sdVerifyDte(dupTok, { verifyKey: keys.publicKey, keyOwner: issuer });
  assert.equal(dupRes.valid, false);
  assert.ok(dupRes.errors.some(e => e.code === 'INVALID_HEADER'));

  // 3. Evil @context & wrong vct fail closed
  const evilTok = signRaw(JSON.stringify({ alg: 'EdDSA', typ: SD_JWT_TYPE, kid: issuer + '#k1' }), {
    iss: issuer, jti: 'https://issuer.example.org/dte/evil', vct: 'https://evil.example/NotDTE',
    _sd_alg: 'sha-256',
    dte: {
      '@context': ['https://evil.example/ctx'],
      type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
      id: 'https://issuer.example.org/dte/evil',
      issuer: { type: ['CredentialIssuer'], id: issuer, name: 'Issuer' },
      credentialSubject: [{ type: 'FakeEvent', eventID: 'urn:uuid:00000000-0000-4000-8000-000000000001' }],
    },
  });
  const evilRes = sdVerifyDte(evilTok, { verifyKey: keys.publicKey, keyOwner: issuer });
  assert.equal(evilRes.valid, false);
  assert.ok(evilRes.errors.some(e => e.code === 'INVALID_VCT'));
  assert.ok(evilRes.errors.some(e => e.code === 'CONTEXT'));

  // 4. sdDisclose rejects malformed JWS with ProfileError (not raw SyntaxError/TypeError)
  assert.throws(() => sdDisclose('bm90LWpzb24.bnVsbA.AAAA~', { reveal: ['*'] }), e => e.code === 'InvalidInput');

  // 5. CLI rejects directory passed to --file cleanly with ProfileError (not raw EISDIR)
  const dirVerify = runCli('dte', 'sd-verify', '--file', path.join(ROOT, 'test'));
  assert.equal(dirVerify.status, 1);
  assert.match(dirVerify.stderr, /regular SD-JWT file/);
});

test('Audit regressions: VUS constant-score PR, PDRS multi-burst, sub-minute cross-sensor, reconcile sensor/dup-qty/resurrection', () => {
  // 1. VUS constant-score PR equals base rate (~0.01), NOT >= 0.5, and rejects NaN
  const labels100 = new Array(100).fill(0);
  labels100[50] = 1;
  const vConst = computeVus(new Array(100).fill(0), labels100, 2);
  assert.equal(vConst.vusRoc, 0.5);
  assert.ok(vConst.vusPr < 0.05, `constant-score VUS-PR should be near baseRate, got ${vConst.vusPr}`);
  assert.throws(() => computeVus([0, NaN, 1], [0, 1, 0], 1), /finite number/);

  // 2. PDRS separates two bursts without peakZ leakage from burst 2 into burst 1
  const pts2 = Array.from({ length: 50 }, (_, i) => {
    let val = 4.0;
    if (i >= 15 && i <= 17) val = 6.0; // burst 1: z = 8
    if (i >= 24 && i <= 25) val = 7.5; // burst 2: z = 14
    return { t: i * 10, value: val };
  });
  const p2 = pdrsLinearDetect(pts2, { threshold: 5, scaleFloor: 0.25 });
  assert.equal(p2.intervals.length, 2, 'both distinct bursts must be emitted');
  assert.ok(p2.intervals[0].peakZ <= 8.1, `burst 1 peakZ must not leak burst 2 (got ${p2.intervals[0].peakZ})`);
  assert.ok(p2.intervals[1].peakZ >= 13.5);

  // 3. Sub-minute exact cross-sensor alignment keeps all 7 points & offset+excursion flags drift
  const subTimes = [0, 10, 20, 30, 230, 240, 250].map(sec => BigInt(sec) * 1_000_000n);
  const csSub = crossSensorCoherenceAudit([
    { type: 'Temperature', component: null, uom: 'CEL', deviceID: 'devA', points: subTimes.map(t => ({ t, value: 4.0 })) },
    { type: 'Temperature', component: null, uom: 'CEL', deviceID: 'devB', points: subTimes.map(t => ({ t, value: 4.0 })) },
  ]);
  assert.equal(csSub.groups[0].pairs[0].alignedPoints, 7);

  const offsetPts = [4, 4, 4, 4, 9, 9, 9, 9];
  const csOffset = crossSensorCoherenceAudit([
    { type: 'Temperature', component: null, uom: 'CEL', deviceID: 'devA', points: offsetPts.map((v, i) => ({ t: i * 10, value: v })) },
    { type: 'Temperature', component: null, uom: 'CEL', deviceID: 'devB', points: offsetPts.map((v, i) => ({ t: i * 10, value: v + 10 })) },
  ]);
  assert.equal(csOffset.singleDeviceDriftCount, 1);
  assert.equal(csOffset.reviewRequired, true);

  // 4. Reconcile catches sensorMetadata/maxValue tampering, duplicate epcClass tampering, CBV URI Temp conversion, and resurrection
  const leftSensor = structuredClone(coldDoc);
  const rightSensor = structuredClone(coldDoc);
  rightSensor.epcisBody.eventList[0].sensorElementList[0].sensorMetadata.deviceID = 'https://id.gs1.org/8004/4012345EVIL999';
  rightSensor.epcisBody.eventList[0].sensorElementList[0].sensorReport[0].maxValue = 999;
  const sensConflict = partnerReconcile([leftSensor], [rightSensor]);
  assert.equal(sensConflict.counts.nUnexplained, 1);
  assert.equal(sensConflict.needsConfirmation, true);

  // Full GS1 CBV Temperature URI converts CEL <-> FAH cleanly
  const celDoc = structuredClone(coldDoc);
  const fahDoc = structuredClone(coldDoc);
  celDoc.epcisBody.eventList[0].sensorElementList[0].sensorReport = [{ type: 'https://ref.gs1.org/voc/Temperature', value: 20, uom: 'CEL' }];
  fahDoc.epcisBody.eventList[0].sensorElementList[0].sensorReport = [{ type: 'https://ref.gs1.org/voc/Temperature', value: 68, uom: 'FAH' }];
  const celFah = partnerReconcile([celDoc], [fahDoc]);
  assert.equal(celFah.counts.nUnexplained, 0);
  assert.ok(celFah.explainedDifferences[0].reasons.includes('UNIT_CONVERSION_EQUIVALENT'));

  // Duplicate epcClass rows are NOT overwritten
  const dupQtyL = structuredClone(r7Doc);
  const dupQtyR = structuredClone(r7Doc);
  dupQtyL.epcisBody.eventList[0].inputQuantityList = [
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 1, uom: 'KGM' },
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 5, uom: 'KGM' },
  ];
  dupQtyR.epcisBody.eventList[0].inputQuantityList = [
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 999, uom: 'KGM' },
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 5, uom: 'KGM' },
  ];
  const dupQtyRes = partnerReconcile([dupQtyL], [dupQtyR]);
  assert.equal(dupQtyRes.counts.nUnexplained, 1);

  // snapshotRevisit flags resurrected retracted event as UNEXPLAINED_RESURRECTION & checked[] marks conflict
  const resurrected = snapshotRevisit([r7Doc, r7CorrDoc], [r7Doc]);
  assert.ok(resurrected.unexplainedConflicts.some(c => c.code === 'UNEXPLAINED_RESURRECTION'));
  assert.equal(resurrected.needsConfirmation, true);
  assert.equal(resurrected.checked.find(c => c.check === 'event_id_alignment').status, 'conflict');
  assert.equal(resurrected.checked.find(c => c.check === 'error_declaration_lineage').status, 'conflict');

  // Same-unit quantity and sensor differences within unitTolerance, and reordered quantityList are explained cleanly
  const qtyTolR = structuredClone(r7Doc);
  qtyTolR.epcisBody.eventList[0].inputQuantityList[0].quantity = 2.0005;
  const qtyTolRes = partnerReconcile([r7Doc], [qtyTolR], { unitTolerance: 0.001 });
  assert.equal(qtyTolRes.counts.nUnexplained, 0);
  assert.ok(qtyTolRes.explainedDifferences[0].reasons.includes('MEASUREMENT_WITHIN_TOLERANCE'));

  const sensTolL = structuredClone(coldDoc);
  const sensTolR = structuredClone(coldDoc);
  sensTolL.epcisBody.eventList[0].sensorElementList[0].sensorReport = [{ type: 'Temperature', value: 4.0, uom: 'CEL' }];
  sensTolR.epcisBody.eventList[0].sensorElementList[0].sensorReport = [{ type: 'Temperature', value: 4.0005, uom: 'CEL' }];
  const sensTolRes = partnerReconcile([sensTolL], [sensTolR], { unitTolerance: 0.001 });
  assert.equal(sensTolRes.counts.nUnexplained, 0);
  assert.ok(sensTolRes.explainedDifferences[0].reasons.includes('MEASUREMENT_WITHIN_TOLERANCE'));

  const reordL = structuredClone(r7Doc);
  const reordR = structuredClone(r7Doc);
  reordL.epcisBody.eventList[0].inputQuantityList = [
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 2, uom: 'KGM' },
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R8', quantity: 3, uom: 'KGM' },
  ];
  reordR.epcisBody.eventList[0].inputQuantityList = [
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R8', quantity: 3, uom: 'KGM' },
    { epcClass: 'https://id.gs1.org/01/09520123456795/10/R7', quantity: 2, uom: 'KGM' },
  ];
  const reordRes = partnerReconcile([reordL], [reordR]);
  assert.equal(reordRes.counts.nUnexplained, 0);
  assert.ok(reordRes.explainedDifferences[0].reasons.includes('LIST_ORDER_EQUIVALENT'));

  // lotCooccurrence JS API rejects seed without nullControl
  assert.throws(() => lotCooccurrence([r7Doc], { seed: 7 }), /nullControl/);
});
