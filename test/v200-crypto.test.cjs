'use strict';

// Regression suite for EPCIS & CBV v0.20.0 Bundle A (cryptographic extensions):
// - A1: Offline W3C Bitstring Status List v1.0 (revocation, suspension, freshness TTL,
//       2 MiB decompression-bomb ceiling, issuer binding, Temporal Herd Privacy diagnostics)
// - A2: Transparency log multi-witness C2SP cosignatures, operator self-witness exclusion,
//       split-view equivocation detection, and relayed-log provenance notice
// - A3: RFC 9901 SD-JWT array-element selective disclosure ({"...": "<digest>"}),
//       holder key binding JWT (kb+jwt + cnf.jwk + sd_hash), and offline status-list check

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7_PATH = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const r7Doc = JSON.parse(fs.readFileSync(R7_PATH, 'utf8'));

const { createEd25519KeyPair, signDataIntegrity, verifyArtifact } = require('../kits/full/epcis/signing.cjs');
const { wrapDte, verifyDte } = require('../kits/full/epcis/dte.cjs');
const {
  MIN_RECOMMENDED_BITS, encodeBitstring, decodeBitstring, createBitstringStatusList,
} = require('../kits/full/epcis/statuslist.cjs');
const {
  createTransparencyLog, transparencyReceipt, transparencyConsistencyProof,
  verifyTransparencyReceipt, formatCheckpointNote, cosignCheckpoint,
  verifyWitnessQuorum, compareCheckpoints,
} = require('../kits/full/epcis/transparency.cjs');
const {
  SD_JWT_TYPE, VCT_UNTP_DTE, encodeArrayDisclosure, hashDisclosure, computeSdHash,
  issueSdJwt, presentSdJwt, sdVerifyDte,
} = require('../kits/full/epcis/sdjwt.cjs');

function runCli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v200-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, obj) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
    return file;
  };
  return { dir, write };
}

// ===========================================================================
// A1: W3C Bitstring Status List v1.0
// ===========================================================================

test('A1: bitstring MSB-first encoding, multi-bit statusSize, and 2 MiB decompression-bomb ceiling', () => {
  const encoded = encodeBitstring([0, 7, 8, 131071], { size: MIN_RECOMMENDED_BITS });
  assert.equal(encoded[0], 'u');
  const dec = decodeBitstring(encoded, 1);
  assert.equal(dec.totalEntries, MIN_RECOMMENDED_BITS);
  assert.equal(dec.setCount, 4);
  // MSB-first: index 0 -> 0x80, index 7 -> 0x01 => byte 0 = 0x81; index 8 -> byte 1 = 0x80
  assert.equal(dec.raw[0], 0x81);
  assert.equal(dec.raw[1], 0x80);
  assert.equal(dec.get(0), 1);
  assert.equal(dec.get(1), 0);
  assert.equal(dec.get(7), 1);
  assert.equal(dec.get(8), 1);
  assert.equal(dec.get(131071), 1);

  // 2-bit status values (0..3)
  const map = new Map([[0, 2], [1, 3], [5, 1]]);
  const enc2 = encodeBitstring(map, { size: 32, statusSize: 2 });
  const dec2 = decodeBitstring(enc2, 2);
  assert.equal(dec2.get(0), 2);
  assert.equal(dec2.get(1), 3);
  assert.equal(dec2.get(2), 0);
  assert.equal(dec2.get(5), 1);
  assert.equal(dec2.setCount, 3);

  // Decompression bomb: 3 MiB of zeros compresses to ~3 KiB but must fail closed (> 2 MiB cap)
  const bombGz = zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024), { level: 9 });
  assert.ok(bombGz.length < 16384, 'bomb must be small while compressed');
  assert.throws(() => decodeBitstring('u' + bombGz.toString('base64url'), 1),
    e => e.code === 'TooLarge' && /gunzip/.test(e.reason));
});

test('A1: offline DTE revocation, suspension, freshness TTL, issuer binding, and THP diagnostics', () => {
  const issuer = 'did:web:issuer.example.org';
  const issuerKeys = createEd25519KeyPair();
  const otherIssuer = 'did:web:other.example.org';
  const otherKeys = createEd25519KeyPair();
  const listUrl = 'https://issuer.example.org/status/rev-1';
  const suspUrl = 'https://issuer.example.org/status/susp-1';

  const statusEntryActive = {
    id: `${listUrl}#42`,
    type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation',
    statusListIndex: '42',
    statusListCredential: listUrl,
  };
  const statusEntryRevoked = {
    id: `${listUrl}#99`,
    type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation',
    statusListIndex: '99',
    statusListCredential: listUrl,
  };
  const statusEntrySuspended = {
    id: `${suspUrl}#7`,
    type: 'BitstringStatusListEntry',
    statusPurpose: 'suspension',
    statusListIndex: '7',
    statusListCredential: suspUrl,
  };

  const revList = createBitstringStatusList({
    id: listUrl,
    issuer,
    statusPurpose: 'revocation',
    revokedIndices: [99],
    validFrom: '2026-12-26T00:00:00Z',
    validUntil: '2027-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey,
    verificationMethod: `${issuer}#key-1`,
    created: '2026-12-26T00:00:00Z',
  });
  const suspListSmall = createBitstringStatusList({
    id: suspUrl,
    issuer,
    statusPurpose: 'suspension',
    size: 64,
    revokedIndices: [7],
    validFrom: '2026-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey,
    verificationMethod: `${issuer}#key-1`,
    created: '2026-12-26T00:00:00Z',
  });

  const makeCred = cs => wrapDte([r7Doc], {
    id: 'https://issuer.example.org/dte/1',
    issuer,
    issuerName: 'Issuer Org',
    validFrom: '2026-12-26T00:00:00Z',
    validUntil: '2027-12-26T00:00:00Z',
    credentialStatus: cs,
    signKey: issuerKeys.privateKey,
    verificationMethod: `${issuer}#key-1`,
    created: '2026-12-26T00:00:00Z',
  });

  // 1. Active credential verifies cleanly offline
  const activeRes = verifyDte(makeCred(statusEntryActive), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-26T06:00:00Z',
    statusLists: [revList],
    maxStatusAgeHours: 24,
  });
  assert.equal(activeRes.valid, true);
  assert.equal(activeRes.authenticated, true);
  assert.equal(activeRes.statusCheck.allActive, true);
  assert.equal(activeRes.statusCheck.results[0].status, 'active');
  assert.equal(activeRes.statusCheck.results[0].ageHours, 6);

  // 2. Revoked bit fails closed with CREDENTIAL_REVOKED + singleton THP diagnostic
  const revRes = verifyDte(makeCred(statusEntryRevoked), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-26T06:00:00Z',
    statusLists: [revList],
  });
  assert.equal(revRes.valid, false);
  assert.equal(revRes.authenticated, false);
  assert.ok(revRes.errors.some(e => e.code === 'CREDENTIAL_REVOKED'));
  assert.equal(revRes.statusCheck.results[0].privacy.singletonRevoked, true);
  assert.ok(revRes.notices.some(n => n.reason === 'STATUS_LIST_SINGLETON_HERD'));

  // 3. Suspended bit + small herd warning
  const suspRes = verifyDte(makeCred(statusEntrySuspended), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-26T06:00:00Z',
    statusLists: [suspListSmall],
  });
  assert.equal(suspRes.valid, false);
  assert.ok(suspRes.errors.some(e => e.code === 'CREDENTIAL_SUSPENDED'));
  assert.equal(suspRes.statusCheck.results[0].privacy.smallHerd, true);
  assert.ok(suspRes.notices.some(n => n.reason === 'STATUS_LIST_SMALL_HERD'));

  // 4. Stale status list exceeds --max-status-age-hours
  const staleRes = verifyDte(makeCred(statusEntryActive), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-28T00:00:00Z',
    statusLists: [revList],
    maxStatusAgeHours: 12,
  });
  assert.equal(staleRes.valid, false);
  assert.equal(staleRes.authenticated, false);
  assert.ok(staleRes.errors.some(e => e.code === 'STATUS_LIST_STALE'));

  // 5. Status list signed by a different issuer flags STATUS_LIST_ISSUER_DIFFERS (NR-2026.2006)
  const foreignList = createBitstringStatusList({
    id: listUrl,
    issuer: otherIssuer,
    revokedIndices: [],
    validFrom: '2026-12-26T00:00:00Z',
    signKey: otherKeys.privateKey,
    verificationMethod: `${otherIssuer}#key-1`,
    created: '2026-12-26T00:00:00Z',
  });
  const foreignRes = verifyDte(makeCred(statusEntryActive), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    statusListKey: otherKeys.publicKey,
    statusListKeyOwner: otherIssuer,
    at: '2026-12-26T06:00:00Z',
    statusLists: [foreignList],
  });
  assert.equal(foreignRes.authenticated, false);
  assert.ok(foreignRes.alerts.some(a => a.reason === 'STATUS_LIST_ISSUER_DIFFERS'));

  // 6. Conflict guard: statusLists + statusChecked rejected
  assert.throws(() => verifyDte(makeCred(statusEntryActive), {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    statusLists: [revList],
    statusChecked: true,
  }), /status-list|status-checked/);

  // 7. verifyArtifact also evaluates statusLists
  const signedArt = signDataIntegrity({ id: 'https://issuer.example.org/art/1', issuer, credentialStatus: statusEntryRevoked }, {
    signKey: issuerKeys.privateKey,
    verificationMethod: `${issuer}#key-1`,
    created: '2026-12-26T00:00:00Z',
  });
  const artRes = verifyArtifact(signedArt, {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-26T06:00:00Z',
    statusLists: [revList],
  });
  assert.equal(artRes.valid, false);
  assert.ok(artRes.errors.some(e => e.code === 'CREDENTIAL_REVOKED'));
});

test('A1: CLI createStatusList -> dte wrap --credential-status -> dte verify --status-list', t => {
  const { write } = makeTempDir(t);
  const issuer = 'did:web:cli-issuer.example.org';
  const keys = createEd25519KeyPair();
  const privFile = write('priv.pem', keys.privateKeyPem);
  const pubFile = write('pub.pem', keys.publicKeyPem);
  const listUrl = 'https://cli-issuer.example.org/status/1';

  const sl = runCli('contracts', 'createStatusList',
    '--id', listUrl, '--issuer', issuer, '--revoked', '10',
    '--valid-from', '2026-12-26T00:00:00Z',
    '--sign-key', privFile, '--verification-method', `${issuer}#k1`);
  assert.equal(sl.status, 0, sl.stderr);
  const listFile = write('list.json', sl.stdout);

  const activeEntryFile = write('cs-active.json', {
    id: `${listUrl}#11`, type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation', statusListIndex: '11', statusListCredential: listUrl,
  });
  const revEntryFile = write('cs-rev.json', {
    id: `${listUrl}#10`, type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation', statusListIndex: '10', statusListCredential: listUrl,
  });

  const wrappedActive = runCli('dte', 'wrap', '--file', R7_PATH,
    '--id', 'https://cli-issuer.example.org/dte/a', '--issuer', issuer, '--issuer-name', 'CLI Issuer',
    '--valid-from', '2026-12-26T00:00:00Z', '--valid-until', '2027-12-26T00:00:00Z',
    '--credential-status', activeEntryFile, '--sign-key', privFile, '--verification-method', `${issuer}#k1`,
    '--created', '2026-12-26T00:00:00Z');
  assert.equal(wrappedActive.status, 0, wrappedActive.stderr);
  const activeCredFile = write('dte-active.json', wrappedActive.stdout);

  const ok = runCli('dte', 'verify', '--file', activeCredFile,
    '--verify-key', pubFile, '--key-owner', issuer, '--at', '2026-12-26T02:00:00Z',
    '--status-list', listFile, '--max-status-age-hours', '24', '--require-authenticated');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).authenticated, true);

  const wrappedRev = runCli('dte', 'wrap', '--file', R7_PATH,
    '--id', 'https://cli-issuer.example.org/dte/b', '--issuer', issuer, '--issuer-name', 'CLI Issuer',
    '--valid-from', '2026-12-26T00:00:00Z', '--valid-until', '2027-12-26T00:00:00Z',
    '--credential-status', revEntryFile, '--sign-key', privFile, '--verification-method', `${issuer}#k1`,
    '--created', '2026-12-26T00:00:00Z');
  assert.equal(wrappedRev.status, 0, wrappedRev.stderr);
  const revCredFile = write('dte-rev.json', wrappedRev.stdout);

  const rev = runCli('dte', 'verify', '--file', revCredFile,
    '--verify-key', pubFile, '--key-owner', issuer, '--at', '2026-12-26T02:00:00Z',
    '--status-list', listFile, '--require-authenticated');
  assert.equal(rev.status, 2);
  assert.ok(JSON.parse(rev.stdout).errors.some(e => e.code === 'CREDENTIAL_REVOKED'));
});

// ===========================================================================
// A2: Multi-Witness C2SP Cosignatures & Split-View Equivocation
// ===========================================================================

test('A2: C2SP witness quorum, operator self-cosign exclusion, split-view detection, and relayed log', () => {
  const op = createEd25519KeyPair();
  const w1 = createEd25519KeyPair();
  const w2 = createEd25519KeyPair();
  const origin = 'example.org/epcis-log/v1';

  const art1 = { schema: 'epcis/demo/1.0', seq: 1 };
  const art2 = { schema: 'epcis/demo/1.0', seq: 2 };
  const alt2 = { schema: 'epcis/demo/1.0', seq: 2, tampered: true };

  const log1 = createTransparencyLog([art1], {
    timestamp: '2026-12-26T01:00:00Z',
    signKey: op.privateKey,
    verificationMethod: 'did:web:op.example.org#k1',
    relayedFrom: 'https://partner-origin.example/epcis',
  });
  assert.equal(log1.relayedFrom, 'https://partner-origin.example/epcis');
  assert.ok(log1.notices.some(n => n.reason === 'RELAYED_ORIGIN_UNPROVEN'));

  const log2 = createTransparencyLog([art2], {
    existingLog: log1,
    timestamp: '2026-12-26T02:00:00Z',
    signKey: op.privateKey,
    verificationMethod: 'did:web:op.example.org#k1',
  });
  const forkLog2 = createTransparencyLog([alt2], {
    existingLog: log1,
    timestamp: '2026-12-26T02:00:00Z',
    signKey: op.privateKey,
    verificationMethod: 'did:web:op.example.org#k1',
  });

  // Verify C2SP canonical note formatting
  const note = formatCheckpointNote(origin, log2.treeSize, log2.rootHash);
  assert.equal(note.split('\n').length, 4); // 3 lines + trailing newline
  assert.equal(note.split('\n')[0], origin);
  assert.equal(note.split('\n')[1], '2');

  // Witness 1 cosigns log1, then witnesses append-only transition to log2 with consistency proof
  const cp1 = cosignCheckpoint(log1, {
    origin, signKey: w1.privateKey, verificationMethod: 'did:web:w1.example.org#k1',
    witnessName: 'Witness One', timestamp: '2026-12-26T01:05:00Z',
  });
  const cons12 = transparencyConsistencyProof(log2, 1);
  let cp2 = cosignCheckpoint(log2, {
    origin, signKey: w1.privateKey, verificationMethod: 'did:web:w1.example.org#k1',
    witnessName: 'Witness One', timestamp: '2026-12-26T02:05:00Z',
    previousCheckpoint: cp1, consistencyProof: cons12,
  });
  // Witness 2 adds a second independent cosignature
  cp2 = cosignCheckpoint(cp2, {
    signKey: w2.privateKey, verificationMethod: 'did:web:w2.example.org#k1',
    witnessName: 'Witness Two', timestamp: '2026-12-26T02:06:00Z',
  });

  // Witness-only quorum (2-of-2) anchors inclusion receipt without --root or operator key
  const receipt2 = transparencyReceipt(log2, 1);
  const verified = verifyTransparencyReceipt(art2, receipt2, {
    checkpoint: cp2,
    witnessKeys: [w1.publicKey, w2.publicKey],
    quorum: 2,
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.inclusion, true);
  assert.equal(verified.trusted, true);
  assert.deepEqual(verified.anchors, ['witness-quorum']);
  assert.equal(verified.witness.verifiedIndependentCount, 2);

  // Operator cosigning its own log is excluded from independent quorum (WITNESS_EQUALS_OPERATOR)
  const selfCp = cosignCheckpoint(log2, {
    origin, signKey: op.privateKey, verificationMethod: 'did:web:op.example.org#k1',
    witnessName: 'Operator As Witness', timestamp: '2026-12-26T02:07:00Z',
  });
  assert.ok(selfCp.alerts.some(a => a.reason === 'WITNESS_EQUALS_OPERATOR'));
  const selfCheck = verifyWitnessQuorum(selfCp, {
    witnessKeys: [op.publicKey], quorum: 1, operatorKey: op.publicKey,
  });
  assert.equal(selfCheck.quorumMet, false);
  assert.equal(selfCheck.verifiedIndependentCount, 0);
  assert.ok(selfCheck.errors.some(e => e.code === 'WITNESS_QUORUM_NOT_MET'));

  // Split-view equivocation at same treeSize with different rootHash
  const forkCp2 = cosignCheckpoint(forkLog2, {
    origin, signKey: w2.privateKey, verificationMethod: 'did:web:w2.example.org#k1',
    timestamp: '2026-12-26T02:06:00Z',
  });
  const cmpSplit = compareCheckpoints(cp2, forkCp2);
  assert.equal(cmpSplit.valid, false);
  assert.equal(cmpSplit.equivocation, true);
  assert.ok(cmpSplit.errors.some(e => e.code === 'SPLIT_VIEW_EQUIVOCATION'));

  // Same split-view surfaces through verifyTransparencyReceipt --compare-checkpoint
  const splitVerify = verifyTransparencyReceipt(art2, receipt2, {
    checkpoint: cp2,
    witnessKeys: [w1.publicKey, w2.publicKey],
    quorum: 2,
    compareCheckpoint: forkCp2,
  });
  assert.equal(splitVerify.valid, false);
  assert.ok(splitVerify.errors.some(e => e.code === 'SPLIT_VIEW_EQUIVOCATION'));

  // Rollback protection: witness refuses smaller treeSize than previousCheckpoint
  assert.throws(() => cosignCheckpoint(log1, {
    origin, signKey: w1.privateKey, verificationMethod: 'did:web:w1.example.org#k1',
    previousCheckpoint: cp2,
  }), e => e.code === 'SPLIT_VIEW_EQUIVOCATION' || e.code === 'CONSISTENCY_PROOF_REQUIRED');
});

test('A2: CLI witnessCheckpoint and verifyTransparency --checkpoint --quorum --compare-checkpoint', t => {
  const { write } = makeTempDir(t);
  const op = createEd25519KeyPair();
  const w1 = createEd25519KeyPair();
  const w2 = createEd25519KeyPair();
  const opPriv = write('op.pem', op.privateKeyPem);
  const w1Priv = write('w1.pem', w1.privateKeyPem);
  const w1Pub = write('w1.pub.pem', w1.publicKeyPem);
  const w2Priv = write('w2.pem', w2.privateKeyPem);
  const w2Pub = write('w2.pub.pem', w2.publicKeyPem);
  const artFile = write('art.json', { schema: 'epcis/test/1.0', v: 1 });
  const altFile = write('alt.json', { schema: 'epcis/test/1.0', v: 2 });

  const logRun = runCli('contracts', 'transparencyLog', '--file', artFile,
    '--relayed-from', 'https://relay.example/src',
    '--sign-key', opPriv, '--verification-method', 'did:web:op.example.org#k1',
    '--timestamp', '2026-12-26T01:00:00Z');
  assert.equal(logRun.status, 0, logRun.stderr);
  const logFile = write('log.json', logRun.stdout);

  const recRun = runCli('contracts', 'transparencyReceipt', '--log', logFile, '--index', '0');
  assert.equal(recRun.status, 0, recRun.stderr);
  const recFile = write('rec.json', recRun.stdout);

  const cp1Run = runCli('contracts', 'witnessCheckpoint', '--log', logFile,
    '--origin', 'example.org/log', '--witness-key', w1Priv,
    '--verification-method', 'did:web:w1.example.org#k1', '--witness-name', 'W1');
  assert.equal(cp1Run.status, 0, cp1Run.stderr);
  const cp1File = write('cp1.json', cp1Run.stdout);

  const cp2Run = runCli('contracts', 'witnessCheckpoint', '--checkpoint', cp1File,
    '--witness-key', w2Priv, '--verification-method', 'did:web:w2.example.org#k1', '--witness-name', 'W2');
  assert.equal(cp2Run.status, 0, cp2Run.stderr);
  const cp2File = write('cp2.json', cp2Run.stdout);

  const ok = runCli('contracts', 'verifyTransparency', '--entry', artFile, '--receipt', recFile,
    '--checkpoint', cp2File, '--witness-key', w1Pub, '--witness-key', w2Pub, '--quorum', '2');
  assert.equal(ok.status, 0, ok.stderr);
  const okBody = JSON.parse(ok.stdout);
  assert.equal(okBody.valid, true);
  assert.equal(okBody.trusted, true);
  assert.ok(okBody.anchors.includes('witness-quorum'));

  // Forked log checkpoint triggers exit 2 SPLIT_VIEW_EQUIVOCATION
  const forkLogRun = runCli('contracts', 'transparencyLog', '--file', altFile,
    '--sign-key', opPriv, '--verification-method', 'did:web:op.example.org#k1',
    '--timestamp', '2026-12-26T01:00:00Z');
  const forkLogFile = write('fork-log.json', forkLogRun.stdout);
  const forkCpRun = runCli('contracts', 'witnessCheckpoint', '--log', forkLogFile,
    '--origin', 'example.org/log', '--witness-key', w2Priv,
    '--verification-method', 'did:web:w2.example.org#k1');
  const forkCpFile = write('fork-cp.json', forkCpRun.stdout);

  const split = runCli('contracts', 'verifyTransparency', '--entry', artFile, '--receipt', recFile,
    '--checkpoint', cp2File, '--witness-key', w1Pub, '--witness-key', w2Pub, '--quorum', '2',
    '--compare-checkpoint', forkCpFile);
  assert.equal(split.status, 2);
  assert.ok(JSON.parse(split.stdout).errors.some(e => e.code === 'SPLIT_VIEW_EQUIVOCATION'));
});

// ===========================================================================
// A3: RFC 9901 SD-JWT Array-Element Disclosures, Holder Key Binding (kb+jwt), Status List
// ===========================================================================

test('A3: SD-JWT array-element selective disclosure, holder kb+jwt binding, and offline status list', () => {
  const issuer = 'did:web:sd-issuer.example.org';
  const issuerKeys = createEd25519KeyPair();
  const holderKeys = createEd25519KeyPair();
  const rogueHolderKeys = createEd25519KeyPair();
  const listUrl = 'https://sd-issuer.example.org/status/sd-1';

  // Multi-EPC ObjectEvent document for array-element redaction
  const multiDoc = {
    '@context': ['https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld'],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate: '2026-12-26T00:00:00Z',
    epcisBody: {
      eventList: [
        {
          type: 'ObjectEvent',
          eventID: 'urn:uuid:11111111-1111-4111-8111-111111111111',
          eventTime: '2026-12-26T01:00:00Z',
          eventTimeZoneOffset: '+00:00',
          action: 'OBSERVE',
          epcList: [
            'https://id.gs1.org/01/09521321000018/21/S1',
            'https://id.gs1.org/01/09521321000018/21/S2',
            'https://id.gs1.org/01/09521321000018/21/S3',
          ],
          bizStep: 'shipping',
          readPoint: { id: 'https://example.org/loc/dock-1' },
        },
      ],
    },
  };

  const csEntry = {
    id: `${listUrl}#5`,
    type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation',
    statusListIndex: '5',
    statusListCredential: listUrl,
  };
  const activeList = createBitstringStatusList({
    id: listUrl, issuer, revokedIndices: [], validFrom: '2026-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });
  const revokedList = createBitstringStatusList({
    id: listUrl, issuer, revokedIndices: [5], validFrom: '2026-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });

  // 1. Issue SD-JWT with epcList array-element disclosures + holder cnf.jwk + credentialStatus
  const issued = issueSdJwt([multiDoc], {
    id: 'https://sd-issuer.example.org/sd/1',
    issuer,
    issuerName: 'SD Issuer',
    validFrom: '2026-12-26T00:00:00Z',
    validUntil: '2027-12-26T00:00:00Z',
    created: '2026-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey,
    verificationMethod: `${issuer}#k1`,
    holderPublicKey: holderKeys.publicKey,
    discloseArrayFields: ['epcList'],
    credentialStatus: csEntry,
  });
  assert.ok(issued.file.holderJwk);
  assert.equal(issued.file.disclosures.filter(d => d.isArrayElement).length, 3);

  // 2. Redact middle element epcList[1] and readPoint, attach holder kb+jwt
  const presented = presentSdJwt(issued.file, {
    hide: ['event[0].epcList[1]', 'readPoint'],
    kbSignKey: holderKeys.privateKey,
    nonce: 'challenge-2027-xyz',
    audience: 'https://buyer.example.org/verify',
    kbIat: '2026-12-26T03:00:00Z',
  });
  assert.equal(presented.file.format, 'rfc9901-compact+kb');
  assert.equal(presented.file.keyBinding.typ, 'kb+jwt');
  assert.equal(presented.file.keyBinding.sdHash, computeSdHash(presented.file.compact.slice(0, presented.file.compact.lastIndexOf('~') + 1)));

  // 3. Full verification with source documents, kb+jwt expectations, and active status list
  const verified = sdVerifyDte(presented.file, {
    verifyKey: issuerKeys.publicKey,
    keyOwner: issuer,
    at: '2026-12-26T04:00:00Z',
    documents: [multiDoc],
    expectedNonce: 'challenge-2027-xyz',
    expectedAudience: 'https://buyer.example.org/verify',
    requireKeyBinding: true,
    statusLists: [activeList],
  });
  assert.equal(verified.valid, true, JSON.stringify(verified.errors));
  assert.equal(verified.authenticated, true);
  assert.equal(verified.content, 'partial');
  assert.equal(verified.keyBinding.status, 'verified');
  assert.equal(verified.keyBinding.bindingChecked, true);
  assert.deepEqual(verified.reconstructed.credentialSubject[0].epcList, [
    'https://id.gs1.org/01/09521321000018/21/S1',
    'https://id.gs1.org/01/09521321000018/21/S3',
  ]);

  // 4. Wrong nonce or wrong audience fails closed
  const badNonce = sdVerifyDte(presented.file, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    expectedNonce: 'wrong-nonce', expectedAudience: 'https://buyer.example.org/verify',
    statusLists: [activeList],
  });
  assert.equal(badNonce.valid, false);
  assert.ok(badNonce.errors.some(e => e.code === 'KB_NONCE_MISMATCH'));

  const badAud = sdVerifyDte(presented.file, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    expectedNonce: 'challenge-2027-xyz', expectedAudience: 'https://other.example.org',
    statusLists: [activeList],
  });
  assert.equal(badAud.valid, false);
  assert.ok(badAud.errors.some(e => e.code === 'KB_AUDIENCE_MISMATCH'));

  // 5. Dropping a disclosure after kb+jwt signing breaks sd_hash binding!
  const parts = presented.file.compact.split('~');
  const droppedDisc = [parts[0], ...parts.slice(2)].join('~');
  const tamperedHash = sdVerifyDte(droppedDisc, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    expectedNonce: 'challenge-2027-xyz', expectedAudience: 'https://buyer.example.org/verify',
    statusLists: [activeList],
  });
  assert.equal(tamperedHash.valid, false);
  assert.ok(tamperedHash.errors.some(e => e.code === 'KB_SD_HASH_MISMATCH'));

  // 6. Wrong holder private key refused at presentation time
  assert.throws(() => presentSdJwt(issued.file, {
    hide: ['readPoint'],
    kbSignKey: rogueHolderKeys.privateKey,
    nonce: 'n1', audience: 'https://buyer.example.org',
  }), /cnf\.jwk/);

  // 7. Missing kb+jwt fails when requireKeyBinding is true
  const noKb = presentSdJwt(issued.file, { hide: ['readPoint'] });
  const missingKb = sdVerifyDte(noKb.file, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    requireKeyBinding: true, statusLists: [activeList],
  });
  assert.equal(missingKb.valid, false);
  assert.ok(missingKb.errors.some(e => e.code === 'MISSING_KB_JWT'));

  // 8. Revoked status list fails SD-JWT verification
  const revSd = sdVerifyDte(presented.file, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    expectedNonce: 'challenge-2027-xyz', expectedAudience: 'https://buyer.example.org/verify',
    statusLists: [revokedList],
  });
  assert.equal(revSd.valid, false);
  assert.equal(revSd.authenticated, false);
  assert.ok(revSd.errors.some(e => e.code === 'CREDENTIAL_REVOKED'));

  // 9. Hiding ALL elements of epcList works with withStandIns
  const allHidden = presentSdJwt(issued.file, { hide: ['epcList'] });
  const allHiddenRes = sdVerifyDte(allHidden.file, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T04:00:00Z',
    statusLists: [activeList], documents: [multiDoc],
  });
  assert.equal(allHiddenRes.valid, true, JSON.stringify(allHiddenRes.errors));
  assert.equal(allHiddenRes.authenticated, true);
  assert.deepEqual(allHiddenRes.reconstructed.credentialSubject[0].epcList, []);

  // 10. encodeArrayDisclosure format check (RFC 9901 §4.2.2 2-element array)
  const encElem = encodeArrayDisclosure('0123456789abcdef', 'urn:example:item:1');
  assert.deepEqual(JSON.parse(Buffer.from(encElem, 'base64url').toString('utf8')), ['0123456789abcdef', 'urn:example:item:1']);
  assert.equal(typeof hashDisclosure(encElem), 'string');
});

test('A3: CLI dte sd-sign / sd-disclose / sd-verify with array redaction, kb+jwt, and --status-list', t => {
  const { write } = makeTempDir(t);
  const issuer = 'did:web:sd-cli.example.org';
  const issuerKeys = createEd25519KeyPair();
  const holderKeys = createEd25519KeyPair();
  const iPriv = write('issuer.pem', issuerKeys.privateKeyPem);
  const iPub = write('issuer.pub.pem', issuerKeys.publicKeyPem);
  const hPriv = write('holder.pem', holderKeys.privateKeyPem);
  const hPub = write('holder.pub.pem', holderKeys.publicKeyPem);
  const listUrl = 'https://sd-cli.example.org/status/1';

  const sl = runCli('contracts', 'createStatusList', '--id', listUrl, '--issuer', issuer,
    '--valid-from', '2026-12-26T00:00:00Z', '--sign-key', iPriv, '--verification-method', `${issuer}#k1`);
  assert.equal(sl.status, 0, sl.stderr);
  const slFile = write('sl.json', sl.stdout);
  const csFile = write('cs.json', {
    id: `${listUrl}#3`, type: 'BitstringStatusListEntry',
    statusPurpose: 'revocation', statusListIndex: '3', statusListCredential: listUrl,
  });

  const signed = runCli('dte', 'sd-sign', '--file', R7_PATH,
    '--id', 'https://sd-cli.example.org/sd/1', '--issuer', issuer, '--issuer-name', 'SD CLI',
    '--valid-from', '2026-12-26T00:00:00Z', '--valid-until', '2027-12-26T00:00:00Z',
    '--created', '2026-12-26T00:00:00Z',
    '--sign-key', iPriv, '--verification-method', `${issuer}#k1`,
    '--holder-key', hPub, '--disclose-array-field', 'epcList', '--credential-status', csFile);
  assert.equal(signed.status, 0, signed.stderr);
  const issuedFile = write('sd-issued.json', signed.stdout);

  const disclosed = runCli('dte', 'sd-disclose', '--file', issuedFile,
    '--hide', 'readPoint', '--kb-sign-key', hPriv,
    '--nonce', 'cli-nonce-99', '--audience', 'https://aud.example.org');
  assert.equal(disclosed.status, 0, disclosed.stderr);
  const presentedFile = write('sd-presented.json', disclosed.stdout);

  const verified = runCli('dte', 'sd-verify', '--file', presentedFile, '--source', R7_PATH,
    '--verify-key', iPub, '--key-owner', issuer, '--at', '2027-06-01T00:00:00Z',
    '--expected-nonce', 'cli-nonce-99', '--expected-audience', 'https://aud.example.org',
    '--require-key-binding', '--status-list', slFile, '--require-authenticated');
  assert.equal(verified.status, 0, verified.stderr);
  const body = JSON.parse(verified.stdout);
  assert.equal(body.valid, true);
  assert.equal(body.authenticated, true);
  assert.equal(body.keyBinding.status, 'verified');
  assert.equal(body.statusCheck.allActive, true);
});

test('Audit regressions (Bundle A): B-1..B-3, B-5, M-6..M-8, m-1..m-4 fail closed', () => {
  const crypto = require('node:crypto');
  const { multikeyOf } = require('../kits/full/epcis/signing.cjs');
  const issuer = 'did:web:audit-a.example.org';
  const issuerKeys = createEd25519KeyPair();
  const holderKeys = createEd25519KeyPair();
  const listUrl = 'https://audit-a.example.org/status/1';

  const signToken = (payloadObj, hdr = {}) => {
    const h = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: SD_JWT_TYPE, kid: `${issuer}#k1`, ...hdr })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.sign(null, Buffer.from(`${h}.${p}`, 'ascii'), issuerKeys.privateKey).toString('base64url');
    return `${h}.${p}.${sig}`;
  };

  // B-1: Redacted array elements in bizTransactionList must NOT excuse missing epcList when 0 object _sd digests exist
  const d1 = encodeArrayDisclosure('0123456789abcdef', { type: 'po', bizTransaction: 'https://example.org/po/1' });
  const badEvent = {
    type: 'ObjectEvent',
    eventID: 'urn:uuid:aaaaaaaa-0000-4000-8000-000000000001',
    eventTime: '2026-12-26T01:00:00Z',
    eventTimeZoneOffset: '+00:00',
    action: 'ADD',
    bizTransactionList: [{ '...': hashDisclosure(d1) }],
  };
  const basePayload = (ev, extra = {}) => ({
    iss: issuer, jti: 'https://audit-a.example.org/sd/b1', vct: VCT_UNTP_DTE,
    iat: 1798243200, _sd_alg: 'sha-256', ...extra,
    dte: {
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://vocabulary.uncefact.org/untp/0.8.0/context/', 'https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld'],
      id: 'https://audit-a.example.org/sd/b1',
      type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
      issuer: { type: ['CredentialIssuer'], id: issuer, name: 'Audit A' },
      credentialSubject: [ev],
    },
  });
  const b1Res = sdVerifyDte(signToken(basePayload(badEvent)) + '~', {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z',
  });
  assert.equal(b1Res.valid, false);
  assert.equal(b1Res.authenticated, false);
  assert.ok(b1Res.errors.some(e => e.code === 'InvalidInput'));

  // B-2: status.status_list.idx null / "" / false must NOT coerce to 0 (while valid okEv passes cleanly)
  const okEv = { ...badEvent, action: 'OBSERVE', epcList: ['https://id.gs1.org/01/09520123456788/21/1001'], bizTransactionList: undefined };
  const baselineOk = sdVerifyDte(signToken(basePayload(okEv)) + '~', {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z',
  });
  assert.equal(baselineOk.valid, true, JSON.stringify(baselineOk.errors));
  assert.equal(baselineOk.authenticated, true);
  const sl = createBitstringStatusList({
    id: listUrl, issuer, revokedIndices: [5], validFrom: '2026-12-26T00:00:00Z',
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });
  for (const badIdx of [null, '', false, -1, 1.5]) {
    const tok = signToken(basePayload(okEv, { status: { status_list: { uri: listUrl, idx: badIdx } } })) + '~';
    const r = sdVerifyDte(tok, { verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z', statusLists: [sl] });
    assert.equal(r.valid, false, `badIdx=${JSON.stringify(badIdx)}`);
    assert.equal(r.authenticated, false);
    assert.ok(r.errors.some(e => e.code === 'STATUS_ENTRY_INVALID'), `badIdx=${JSON.stringify(badIdx)}`);
  }

  // B-3: W3C BitstringStatusListEntry.statusSize respected when subject omits statusSize, and mismatch rejected
  const sl2bit = createBitstringStatusList({
    id: listUrl, issuer, statusSize: 2, revokedIndices: [{ index: 2, value: 1 }],
    validFrom: '2026-12-26T00:00:00Z',
  });
  delete sl2bit.credentialSubject.statusSize; // valid W3C v1.0: statusSize lives on entry
  const signedSl2 = signDataIntegrity(sl2bit, {
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });
  const cred2bit = wrapDte([r7Doc], {
    id: 'https://audit-a.example.org/dte/2bit', issuer, issuerName: 'Audit A',
    credentialStatus: { id: `${listUrl}#2`, type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '2', statusSize: 2, statusListCredential: listUrl },
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });
  const b3Res = verifyDte(cred2bit, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z', statusLists: [signedSl2],
  });
  assert.equal(b3Res.valid, false);
  assert.ok(b3Res.errors.some(e => e.code === 'CREDENTIAL_REVOKED'));

  // Status size mismatch between entry (2) and subject (1) rejected
  const sl1bit = createBitstringStatusList({
    id: listUrl, issuer, statusSize: 1, revokedIndices: [], validFrom: '2026-12-26T00:00:00Z',
  });
  sl1bit.credentialSubject.statusSize = 1;
  const signedSl1 = signDataIntegrity(sl1bit, {
    signKey: issuerKeys.privateKey, verificationMethod: `${issuer}#k1`, created: '2026-12-26T00:00:00Z',
  });
  const b3Mismatch = verifyDte(cred2bit, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z', statusLists: [signedSl1],
  });
  assert.equal(b3Mismatch.valid, false);
  assert.ok(b3Mismatch.errors.some(e => e.code === 'STATUS_SIZE_MISMATCH'));

  // m-4: Duplicate statusList id fails closed with Conflict
  assert.throws(() => verifyDte(cred2bit, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z', statusLists: [signedSl1, signedSl1],
  }), e => e.code === 'Conflict');

  // m-3: --status-list + --status-checked conflict checked even when payload lacks dte
  assert.throws(() => sdVerifyDte(signToken({ iss: issuer }) + '~', {
    verifyKey: issuerKeys.publicKey, statusLists: [sl], statusChecked: true,
  }), /status-list|status-checked/);

  // m-2: Unused array disclosure message does not print "null"
  const unusedArrRes = sdVerifyDte(signToken(basePayload(okEv)) + '~' + d1 + '~', {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z',
  });
  assert.equal(unusedArrRes.valid, false);
  assert.ok(!unusedArrRes.errors.some(e => e.message.includes('"null"')));

  // M-6: kb+jwt carrying crit header rejected with UNSUPPORTED_CRIT
  const holderJwk = holderKeys.publicKey.export({ format: 'jwk' });
  const kbBase = signToken(basePayload(okEv, { cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', x: holderJwk.x } } })) + '~';
  const kbHdr = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'kb+jwt', crit: ['x'], x: 1 })).toString('base64url');
  const kbPay = Buffer.from(JSON.stringify({ iat: 1798243200, aud: 'https://v.example.org', nonce: 'n1', sd_hash: computeSdHash(kbBase) })).toString('base64url');
  const kbSig = crypto.sign(null, Buffer.from(`${kbHdr}.${kbPay}`, 'ascii'), holderKeys.privateKey).toString('base64url');
  const m6Res = sdVerifyDte(`${kbBase}${kbHdr}.${kbPay}.${kbSig}`, {
    verifyKey: issuerKeys.publicKey, keyOwner: issuer, at: '2026-12-26T02:00:00Z',
    expectedAudience: 'https://v.example.org', expectedNonce: 'n1',
  });
  assert.equal(m6Res.valid, false);
  assert.ok(m6Res.errors.some(e => e.code === 'UNSUPPORTED_CRIT'));

  // B-5, M-7, M-8, m-1: Transparency witness negative timestampSec, rollback exit code, did:key operator disguise, no duplicate alerts
  const op = createEd25519KeyPair();
  const opMk = multikeyOf(op.publicKey);
  const opDidKey = `did:key:${opMk}#${opMk}`;
  const log1 = createTransparencyLog([{ schema: 'epcis/t/1.0', a: 1 }], { timestamp: '2026-12-26T01:00:00Z', signKey: op.privateKey, verificationMethod: opDidKey });
  const log2 = createTransparencyLog([{ schema: 'epcis/t/1.0', a: 2 }], { existingLog: log1, timestamp: '2026-12-26T02:00:00Z', signKey: op.privateKey, verificationMethod: opDidKey });
  const cp2 = cosignCheckpoint(log2, { origin: 'example.org/audit', signKey: holderKeys.privateKey, verificationMethod: 'did:web:w.example.org#k1', timestamp: '2026-12-26T02:05:00Z' });

  // B-5: negative timestampSec returns structured failure instead of crashing
  const negCp = { ...cp2, cosignatures: [{ witnessName: 'Bad', verificationMethod: 'did:web:w.example.org#k1', timestampSec: -1, signature: 'A'.repeat(86) }] };
  const b5Res = verifyWitnessQuorum(negCp, { witnessKeys: [holderKeys.publicKey], quorum: 1 });
  assert.equal(b5Res.valid, false);
  assert.ok(b5Res.alerts.some(a => a.reason === 'INVALID_COSIGNATURE_FORMAT'));

  // M-7: rollback without consistencyProof immediately throws SPLIT_VIEW_EQUIVOCATION
  assert.throws(() => cosignCheckpoint(log1, {
    origin: 'example.org/audit', signKey: holderKeys.privateKey, verificationMethod: 'did:web:w.example.org#k1', previousCheckpoint: cp2,
  }), e => e.code === 'SPLIT_VIEW_EQUIVOCATION');

  // M-8: did:key operator disguising as witness under a different verificationMethod is excluded even without operatorKey
  const disguisedCp = cosignCheckpoint(log2, { origin: 'example.org/audit', signKey: op.privateKey, verificationMethod: 'did:web:fake-witness.example.org#k1', timestamp: '2026-12-26T02:05:00Z' });
  const m8Res = verifyWitnessQuorum(disguisedCp, { witnessKeys: [op.publicKey], quorum: 1 });
  assert.equal(m8Res.quorumMet, false);
  assert.ok(m8Res.alerts.some(a => a.reason === 'WITNESS_EQUALS_OPERATOR'));

  // m-1: verifyTransparencyReceipt must not duplicate WITNESS_QUORUM_NOT_MET alerts
  const rec2 = transparencyReceipt(log2, 1);
  const m1Res = verifyTransparencyReceipt({ schema: 'epcis/t/1.0', a: 2 }, rec2, {
    checkpoint: cp2, witnessKeys: [holderKeys.publicKey], quorum: 2,
  });
  assert.equal(m1Res.alerts.filter(a => a.reason === 'WITNESS_QUORUM_NOT_MET').length, 1);
});

