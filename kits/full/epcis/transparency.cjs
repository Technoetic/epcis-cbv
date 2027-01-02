'use strict';

// Opt-in SCITT-inspired append-only Merkle transparency log & receipts (v0.14.0).
// Patterns adapted from IETF SCITT Architecture (RFC 9943), SCITT Receipts
// (RFC 9942), and RFC 6962 / RFC 9162 domain-separated SHA-256 Merkle trees.
// Zero external dependencies; completely offline (no transparency service call).

const crypto = require('node:crypto');
const { check, ProfileError, instant } = require('./profile.cjs');
const {
  jcsCanonicalize, jcsSha256Hex, signDataIntegrity, verifyDataIntegrity, loadPrivateKey, loadPublicKey, assessTrust, alertsFrom, entry: entryOf, multikeyOf,
} = require('./signing.cjs');

const LEAF_PREFIX = Buffer.from([0x00]);
const NODE_PREFIX = Buffer.from([0x01]);
const HEX64 = /^[0-9a-f]{64}$/;
const SHA256_PREFIXED = /^sha256:([0-9a-f]{64})$/;
// A tree of 2^64 entries needs 64 hashes.
const MAX_PATH_HASHES = 64;

const TRANSPARENCY_LIMITS = Object.freeze([
  'An offline transparency log receipt proves inclusion in the supplied log snapshot and append-only consistency against an earlier root; it does not contact an external SCITT transparency service.',
  'Without an independent witness or monitor comparing signed tree heads across observers, an offline log operator could present split views to different verifiers.',
  'The hashes cover each artifact, its order, its schema and recordedAt. The times are the log operator\'s own statements; they do not prove when something happened or that the recorded physical movement occurred.',
]);
const TRANSPARENCY_LIMITS_V1 = Object.freeze([
  ...TRANSPARENCY_LIMITS.slice(0, 2),
  'Log format 1.0 covers each artifact and its order, not recordedAt: the one protected time is the timestamp of a signed tree head. It does not prove that the recorded physical movement occurred.',
]);

function sha256Buf(parts) {
  const h = crypto.createHash('sha256');
  for (const part of parts) h.update(part);
  return h.digest();
}

function hashLeaf(statement) {
  const canonical = Buffer.from(jcsCanonicalize(statement), 'utf8');
  return sha256Buf([LEAF_PREFIX, canonical]);
}

function hashNode(left, right) {
  return sha256Buf([NODE_PREFIX, left, right]);
}

function parsePrefixedDigest(value, field) {
  check(typeof value === 'string', field, 'expected a sha256:<64-hex> digest', 'InvalidInput');
  const m = SHA256_PREFIXED.exec(value);
  check(m, field, 'expected a sha256:<64-hex> digest', 'InvalidInput');
  return Buffer.from(m[1], 'hex');
}

function formatDigest(buf) {
  return 'sha256:' + buf.toString('hex');
}

function largestPowerOfTwoLessThan(n) {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function merkleTreeHash(leafHashes) {
  const n = leafHashes.length;
  if (n === 0) return sha256Buf([Buffer.alloc(0)]);
  if (n === 1) return leafHashes[0];
  const k = largestPowerOfTwoLessThan(n);
  return hashNode(merkleTreeHash(leafHashes.slice(0, k)), merkleTreeHash(leafHashes.slice(k)));
}

function buildInclusionAuditPath(index, leafHashes) {
  const n = leafHashes.length;
  if (n === 1) return [];
  const k = largestPowerOfTwoLessThan(n);
  if (index < k) {
    return [
      ...buildInclusionAuditPath(index, leafHashes.slice(0, k)),
      merkleTreeHash(leafHashes.slice(k)),
    ];
  }
  return [
    ...buildInclusionAuditPath(index - k, leafHashes.slice(k)),
    merkleTreeHash(leafHashes.slice(0, k)),
  ];
}

function verifyInclusionPath(leafHashBuf, leafIndex, treeSize, rootHashBuf, auditPathBufs) {
  if (!Number.isSafeInteger(treeSize) || treeSize < 1) return false;
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= treeSize) return false;
  let fn = BigInt(leafIndex);
  let sn = BigInt(treeSize - 1);
  let r = leafHashBuf;
  for (const p of auditPathBufs) {
    if (sn === 0n) return false;
    if ((fn & 1n) === 1n || fn === sn) {
      r = hashNode(p, r);
      while ((fn & 1n) === 0n && fn !== 0n) {
        fn >>= 1n;
        sn >>= 1n;
      }
    } else {
      r = hashNode(r, p);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n && crypto.timingSafeEqual(r, rootHashBuf);
}

function consistencySubproof(m, leafHashes, completeSubtree) {
  const n = leafHashes.length;
  if (m === n) return completeSubtree ? [] : [merkleTreeHash(leafHashes)];
  const k = largestPowerOfTwoLessThan(n);
  if (m <= k) {
    return [
      ...consistencySubproof(m, leafHashes.slice(0, k), completeSubtree),
      merkleTreeHash(leafHashes.slice(k)),
    ];
  }
  return [
    ...consistencySubproof(m - k, leafHashes.slice(k), false),
    merkleTreeHash(leafHashes.slice(0, k)),
  ];
}

function buildConsistencyPath(oldSize, leafHashes) {
  const newSize = leafHashes.length;
  check(Number.isSafeInteger(oldSize) && oldSize >= 1 && oldSize <= newSize,
    'oldSize', `expected an integer 1..${newSize}`, 'InvalidInput');
  if (oldSize === newSize) return [];
  return consistencySubproof(oldSize, leafHashes, true);
}

function isPowerOfTwo(n) {
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  const b = BigInt(n);
  return (b & (b - 1n)) === 0n;
}

function verifyConsistencyPath(oldSize, oldRootBuf, newSize, newRootBuf, pathBufs) {
  if (!Number.isSafeInteger(oldSize) || !Number.isSafeInteger(newSize) ||
      oldSize < 1 || newSize < oldSize) return false;
  if (oldSize === newSize) {
    return pathBufs.length === 0 && crypto.timingSafeEqual(oldRootBuf, newRootBuf);
  }
  if (pathBufs.length === 0) return false;
  const proof = isPowerOfTwo(oldSize) ? [oldRootBuf, ...pathBufs] : [...pathBufs];
  let fn = BigInt(oldSize - 1);
  let sn = BigInt(newSize - 1);
  while ((fn & 1n) === 1n) {
    fn >>= 1n;
    sn >>= 1n;
  }
  let fr = proof[0];
  let sr = proof[0];
  for (let i = 1; i < proof.length; i++) {
    const c = proof[i];
    if (sn === 0n) return false;
    if ((fn & 1n) === 1n || fn === sn) {
      fr = hashNode(c, fr);
      sr = hashNode(c, sr);
      while ((fn & 1n) === 0n && fn !== 0n) {
        fn >>= 1n;
        sn >>= 1n;
      }
    } else {
      sr = hashNode(sr, c);
    }
    fn >>= 1n;
    sn >>= 1n;
  }
  return sn === 0n &&
    crypto.timingSafeEqual(fr, oldRootBuf) &&
    crypto.timingSafeEqual(sr, newRootBuf);
}

// ---------------------------------------------------------------------------
// High-level log, receipt and consistency proof contracts
// ---------------------------------------------------------------------------

function normalizeStatement(artifact) {
  check(artifact !== undefined && artifact !== null && typeof artifact === 'object',
    'artifact', 'expected a JSON object or array to append to the transparency log', 'InvalidInput');
  return structuredClone(artifact);
}

const artifactSchemaOf = statement => (typeof statement.schema === 'string' ? statement.schema
  : Array.isArray(statement.type) ? statement.type.join(',')
  : typeof statement.type === 'string' ? statement.type : null);
const artifactDigestOf = statement => 'sha256:' + jcsSha256Hex(statement);

// Version 1.0 hashed the statement alone, so the time next to it could be
// changed at will. Version 2.0 hashes what the log says about the statement.
// A log keeps the version it was started with: both leaves in one tree would
// break the proofs that were already handed out.
const LOG_V1 = 'epcis/transparency-log/1.0', LOG_V2 = 'epcis/transparency-log/2.0';
const RECEIPT_V1 = 'epcis/transparency-receipt/1.0', RECEIPT_V2 = 'epcis/transparency-receipt/2.0';
// The signed head names the version too. Otherwise an artifact in an old log
// that is written like a version 2.0 leaf could be shown with a made-up time.
const headSchemaOf = version => 'epcis/transparency-tree-head/' + (version === LOG_V1 || version === RECEIPT_V1 ? '1.0' : '2.0');

const LEAF = 'epcis/transparency-leaf/';
const leafOfEntry = (version, { recordedAt, artifactSchema }, statement) => hashLeaf(version === LOG_V1 ? statement
  : { schema: LEAF + '2.0', recordedAt,artifactSchema, artifactDigest: artifactDigestOf(statement) });

const limitsOf = version => [...(version === LOG_V1 || version === RECEIPT_V1 ? TRANSPARENCY_LIMITS_V1 : TRANSPARENCY_LIMITS)];

// The entries, their numbers and the hashes next to them have to fit together.
// Where they do not, the log was changed or damaged after it was written.
const fits = (ok, at, reason) => check(ok, at, reason, 'LOG_MISMATCH');
// No hash covers a field that this tool does not write, and the next signed
// log would carry it on as if its owner had said it.
const LOG_FIELDS = ['schema', 'hashAlgorithm', 'domainSeparation', 'treeSize', 'rootHash', 'entries', 'signedTreeHead', 'relayedFrom', 'reviewRequired', 'alerts', 'notices', 'limits'];
const ENTRY_FIELDS = ['index', 'recordedAt', 'artifactSchema', 'artifactDigest', 'leafHash', 'statement'];
function onlyKnown(value, known, at) {
  const other = Object.keys(value).find(k => !known.includes(k));
  fits(other === undefined, at + '.' + String(other).slice(0, 60), 'no hash covers this field: somebody wrote it into the log. Take it out, or go back to the log as it was issued');
}

function entryLeafHashes(log) {
  check(log && typeof log === 'object' && [LOG_V1, LOG_V2].includes(log.schema),
    'log', 'expected an ' + LOG_V2 + ' or ' + LOG_V1 + ' object', 'InvalidInput');
  check(log.hashAlgorithm === 'sha256', 'log.hashAlgorithm', 'only sha256 transparency logs are supported', 'InvalidInput');
  check(Array.isArray(log.entries), 'log.entries', 'expected an array of log entries', 'InvalidInput');
  onlyKnown(log, LOG_FIELDS, 'log');
  fits(log.treeSize === log.entries.length, 'log.treeSize', 'log treeSize does not match entries.length');
  const hashes = [];
  for (let i = 0; i < log.entries.length; i++) {
    const entry = log.entries[i], at = `log.entries[${i}]`;
    check(entry && typeof entry === 'object', at, 'expected an object', 'InvalidInput');
    onlyKnown(entry, ENTRY_FIELDS, at);
    fits(entry.index === i, at + '.index', 'log entries must be densely indexed starting at 0');
    const statement = normalizeStatement(entry.statement);
    if (log.schema === LOG_V2) instant(entry.recordedAt, at + '.recordedAt');
    fits(entry.artifactSchema === artifactSchemaOf(statement), at + '.artifactSchema', 'entry artifactSchema does not match its statement');
    const computed = leafOfEntry(log.schema, entry, statement);
    fits(entry.leafHash === formatDigest(computed), at + '.leafHash', log.schema === LOG_V1
      ? 'entry leafHash does not match canonical statement' : 'entry leafHash does not match its statement, recordedAt and artifactSchema');
    fits(entry.artifactDigest === artifactDigestOf(statement), at + '.artifactDigest', 'entry artifactDigest does not match canonical statement');
    hashes.push(computed);
  }
  const computedRoot = formatDigest(merkleTreeHash(hashes));
  fits(log.rootHash === computedRoot, 'log.rootHash', 'log rootHash does not match Merkle root of entries');
  checkTreeHead(log, computedRoot);
  return hashes;
}

// Anybody who can write the file can recompute the hashes of a changed log,
// but not the signature. So a log that differs from its signed tree head was
// changed after it was signed, and nothing may be made from it.
const LOG_REFUSALS = Object.freeze(['LOG_MISMATCH', 'TREE_HEAD_MISMATCH', 'INVALID_TREE_HEAD_SIGNATURE', 'MISSING_SIGNED_TREE_HEAD', 'SPLIT_VIEW_EQUIVOCATION']);
function checkTreeHead({ schema, entries, signedTreeHead: head }, rootHash) {
  if (head === undefined) return;
  check(head !== null && typeof head === 'object' && head.schema === headSchemaOf(schema), 'log.signedTreeHead',
    'expected an ' + headSchemaOf(schema) + ' object for a log of this format', 'TREE_HEAD_MISMATCH');
  check(head.treeSize === entries.length && head.rootHash === rootHash, 'log.signedTreeHead',
    `the signature covers ${head.treeSize} entries with root ${head.rootHash}, the log holds ${entries.length} with root ${rootHash}. ` +
    'The log was changed after it was signed; go back to the copy that was signed', 'TREE_HEAD_MISMATCH');
}

// verifyKey is for a log that was signed with another key than the one that
// signs now. Without either key only the fit above is checked.
function checkOldSignature({ signedTreeHead: head }, { verifyKey, signKey, privateKey }) {
  if (verifyKey === undefined && (head === undefined || (privateKey ?? signKey) === undefined)) return;
  check(head !== undefined, 'log.signedTreeHead', '--verify-key was supplied, but the existing log has no signed tree head', 'MISSING_SIGNED_TREE_HEAD');
  const report = verifyDataIntegrity(head, { publicKey: verifyKey ?? crypto.createPublicKey(loadPrivateKey(privateKey ?? signKey)) });
  check(report.verified, 'log.signedTreeHead', 'the signature of the existing log does not verify with ' +
    (verifyKey === undefined ? 'the key that signs now; if the log was signed with another key, supply its public key with --verify-key' : 'the supplied public key') +
    ' (' + report.errors.map(e => e.code).join(', ') + ')', 'INVALID_TREE_HEAD_SIGNATURE');
}

// Files are read down to 48 levels, and a log adds three around each statement.
const DEEPEST = 45;
const levels = x => (x && typeof x === 'object' ? 1 + Object.values(x).reduce((n, y) => Math.max(n, levels(y)), 0) : 0);

function createTransparencyLog(artifacts = [], options = {}) {
  check(Array.isArray(artifacts), 'artifacts', 'expected an array of artifacts', 'InvalidInput');
  let baseEntries = [], version = LOG_V2;
  if (options.existingLog !== undefined) {
    entryLeafHashes(options.existingLog);
    checkOldSignature(options.existingLog, options);
    baseEntries = options.existingLog.entries.map(e => structuredClone(e));
    version = options.existingLog.schema;
  } else check(options.verifyKey === undefined, 'verify-key', 'checks the signature of an existing log; supply it with --existing-log', 'InvalidInput');
  const timestamp = options.timestamp === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.timestamp;
  const now = instant(timestamp, 'timestamp');
  const last = baseEntries.at(-1)?.recordedAt;
  check(last === undefined || instant(last, 'log.entries.recordedAt') <= now, 'timestamp',
    `the last entry was recorded at ${last}; a log is only added to, so the time cannot go back`, 'InvalidInput');

  const entries = [...baseEntries];
  for (const artifact of artifacts) {
    const statement = normalizeStatement(artifact);
    check(!String(statement.schema).startsWith(LEAF), 'artifact.schema',
      'this is written like a leaf of a log. In an older log it could pass for another file with a made-up time, so it is not added', 'InvalidInput');
    check(levels(statement) <= DEEPEST, 'artifact', 'nested more than ' + DEEPEST + ' levels deep; a log with it could not be read again', 'InvalidInput');
    const said = { recordedAt: timestamp, artifactSchema: artifactSchemaOf(statement) };
    entries.push({
      index: entries.length,
      ...said,
      artifactDigest: artifactDigestOf(statement),
      leafHash: formatDigest(leafOfEntry(version, said, statement)),
      statement,
    });
  }
  const leafHashes = entries.map(e => parsePrefixedDigest(e.leafHash, 'leafHash'));
  const rootHash = formatDigest(merkleTreeHash(leafHashes));
  const treeHead = {
    schema: headSchemaOf(version),
    treeSize: entries.length,
    rootHash,
    timestamp,
  };
  let signedTreeHead = null;
  if (options.signKey !== undefined || options.privateKey !== undefined) {
    signedTreeHead = signDataIntegrity(treeHead, {
      privateKey: options.privateKey ?? options.signKey,
      verificationMethod: options.verificationMethod,
      created: options.created === undefined ? timestamp : options.created,
      proofPurpose: options.proofPurpose,
    });
  }
  const wasSigned = options.existingLog?.signedTreeHead !== undefined, alerts = [], notices = [];
  if (!signedTreeHead && wasSigned) {
    alerts.push(entryOf('TREE_HEAD_NOT_SIGNED', 'the log had a signed tree head and the new one is not signed; add --sign-key, or its receipts have no trust anchor'));
  }
  if (signedTreeHead && !wasSigned && baseEntries.length) {
    alerts.push(entryOf('EXISTING_LOG_NOT_SIGNED', 'the existing log has no signed tree head, so nothing shows whether its entries were changed or its signature was taken out; ' +
      'compare its rootHash with one you noted, because your signature now covers these entries', { count: baseEntries.length, rootHash: options.existingLog.rootHash }));
  }
  const relayedFrom = options.relayedFrom !== undefined ? options.relayedFrom
    : (options.relayed === true ? 'unspecified-origin' : options.existingLog?.relayedFrom);
  if (relayedFrom !== undefined) {
    check(typeof relayedFrom === 'string' && relayedFrom.trim().length > 0 && relayedFrom.length <= 300,
      'relayedFrom', 'expected a non-empty origin label or URI', 'InvalidInput');
    notices.push(entryOf('RELAYED_ORIGIN_UNPROVEN',
      `this log relays records from ${relayedFrom}; recordedAt reflects relay ingestion time, not first-capture time at the originating repository`,
      { relayedFrom }));
  }
  return {
    schema: version,
    hashAlgorithm: 'sha256',
    domainSeparation: { leaf: '0x00', node: '0x01' },
    treeSize: entries.length,
    rootHash,
    entries,
    ...(signedTreeHead ? { signedTreeHead } : {}),
    ...(relayedFrom !== undefined ? { relayedFrom } : {}),
    ...(alerts.length ? { reviewRequired: true, alerts } : {}),
    ...(notices.length ? { notices } : {}),
    limits: limitsOf(version),
  };
}

function transparencyReceipt(log, index) {
  const leafHashes = entryLeafHashes(log);
  check(leafHashes.length > 0, 'log', 'cannot issue an inclusion receipt for an empty log', 'InvalidInput');
  check(Number.isSafeInteger(index) && index >= 0 && index < leafHashes.length,
    'index', `expected an integer 0..${leafHashes.length - 1}`, 'InvalidInput');
  const auditPath = buildInclusionAuditPath(index, leafHashes).map(b => b.toString('hex'));
  const entry = log.entries[index], v2 = log.schema === LOG_V2;
  return {
    schema: v2 ? RECEIPT_V2 : RECEIPT_V1,
    hashAlgorithm: 'sha256',
    leafIndex: index,
    treeSize: leafHashes.length,
    ...(v2 ? { recordedAt: entry.recordedAt, artifactSchema: entry.artifactSchema } : {}),
    leafHash: entry.leafHash,
    artifactDigest: entry.artifactDigest,
    rootHash: log.rootHash,
    auditPath,
    ...(log.signedTreeHead ? { signedTreeHead: structuredClone(log.signedTreeHead) } : {}),
    limits: limitsOf(log.schema),
  };
}

function readHashPath(value, name, code, fail) {
  const buffers = [];
  if (!Array.isArray(value)) fail(code, `${name} must be an array of 64-char hex hashes`);
  else if (value.length > MAX_PATH_HASHES) fail(code, `${name} holds ${value.length} hashes, at most ${MAX_PATH_HASHES} are possible`);
  else {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] !== 'string' || !HEX64.test(value[i])) {
        fail(code, `${name}[${i}] must be a 64-character lowercase hex string`);
        break;
      }
      buffers.push(Buffer.from(value[i], 'hex'));
    }
  }
  return buffers;
}

const TREE_HEAD_FIELDS = 'signature, validity, signer, keyOwner and authenticated describe the signed tree head of the log. A signature or period of validity that the entry itself carries was not checked.';

const checkerOf = part => {
  if ([].concat(part.type).some(x => ['DigitalTraceabilityEvent', 'VerifiableCredential'].includes(x))) return 'dte verify --file';
  if (String(part.schema).startsWith('epcis/validation-receipt/')) return 'contracts verifyReceipt --receipt';
  if (String(part.schema).startsWith('epcis/judgment/')) return 'contracts judgmentStaleness --judgment';
  return 'contracts verifyArtifact --file';
};

// A log takes any file, also a forged or an expired one. So an entry that makes
// claims of its own gets a note that they are another question. The receipt
// inside the output of validationReceipt counts too.
function entryClaims(artifact, options) {
  for (const part of [artifact, artifact?.receipt]) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) continue;
    const { signature, validity } = assessTrust(part, options.at === undefined ? {} : { at: options.at });
    if (signature === 'absent' && validity.status === 'not-stated') continue;
    const claims = [signature === 'absent' ? null : 'a signature', validity.status === 'not-stated' ? null : `a period of validity (${validity.status})`].filter(Boolean);
    return [entryOf('ENTRY_NOT_CHECKED', `the entry itself carries ${claims.join(' and ')}. This answer is about the log, which also takes forged and expired files; check the entry with ${checkerOf(part)}`,
      { command: checkerOf(part) })];
  }
  return [];
}

/**
 * Two questions. inclusion: is this artifact in the tree that has this root?
 * trusted: does the root come from somewhere the caller trusts, either a tree
 * head that verifies with the caller's key, or a root the caller supplies?
 * Anybody can build a tree around a made-up entry, so valid needs both.
 * authenticated and the fields around it are about the signed tree head.
 *
 * options: rootHash and treeSize from an independent source; verifyKey,
 * keyOwner and at as explained at assessTrust in signing.cjs.
 */
function verifyTransparencyReceipt(artifact, receipt, options = {}) {
  const errors = [], alerts = [], notices = [];
  const fail = (code, detail) => errors.push({ code, detail });
  const withKey = options.verifyKey !== undefined || options.publicKey !== undefined;
  const { rootHash, treeSize } = options;
  check(treeSize === undefined || rootHash !== undefined, 'treeSize', 'a tree size is only an anchor together with a root (--root)', 'InvalidInput');
  check(treeSize === undefined || (Number.isSafeInteger(treeSize) && treeSize >= 1), 'treeSize', 'expected a positive integer', 'InvalidInput');
  if (rootHash !== undefined) parsePrefixedDigest(rootHash, 'root');
  const readable = receipt && typeof receipt === 'object' && [RECEIPT_V1, RECEIPT_V2].includes(receipt.schema);
  const head = readable ? receipt.signedTreeHead : undefined;
  // No tree head is an absent signature, not a broken one.
  const trust = assessTrust(head === undefined ? {} : head, options);
  const done = (inclusion, trusted, anchors) => {
    const allAlerts = alertsFrom(errors, alerts), valid = errors.length === 0;
    const text = value => (typeof value === 'string' ? value : null);
    return {
      schema: 'epcis/transparency-verification/2.0',
      valid, inclusion, trusted, anchors,
      authenticated: valid && trust.authenticated,
      reviewRequired: allAlerts.length > 0,
      signatureOf: 'tree-head',
      signature: trust.signature, validity: trust.validity, signer: trust.signer, keyOwner: trust.keyOwner,
      leafIndex: receipt?.leafIndex ?? null,
      treeSize: receipt?.treeSize ?? null,
      rootHash: receipt?.rootHash ?? null,
      recordedAt: receipt?.schema === RECEIPT_V2 ? text(receipt.recordedAt) : null,
      treeHeadTimestamp: text(head?.timestamp),
      errors, alerts: allAlerts, notices,
      limits: [...limitsOf(receipt?.schema), TREE_HEAD_FIELDS],
    };
  };
  notices.push(...entryClaims(artifact, options));
  if (!readable) {
    fail('INVALID_RECEIPT', 'expected an ' + RECEIPT_V2 + ' or ' + RECEIPT_V1 + ' object');
    return done(false, false, []);
  }
  const v2 = receipt.schema === RECEIPT_V2;
  if (receipt.hashAlgorithm !== 'sha256') fail('UNSUPPORTED_HASH_ALGORITHM', 'receipt.hashAlgorithm must be sha256');
  let leafHashBuf = null, claimedLeafBuf = null, rootHashBuf = null;
  try {
    const statement = normalizeStatement(artifact);
    if (receipt.artifactDigest !== artifactDigestOf(statement)) {
      fail('ARTIFACT_DIGEST_MISMATCH', 'supplied artifact digest does not match receipt.artifactDigest');
    }
    if (v2) {
      instant(receipt.recordedAt, 'receipt.recordedAt');
      if (receipt.artifactSchema !== artifactSchemaOf(statement)) fail('ARTIFACT_SCHEMA_MISMATCH', 'supplied artifact is of another kind than receipt.artifactSchema');
    }
    leafHashBuf = leafOfEntry(v2 ? LOG_V2 : LOG_V1, receipt, statement);
  } catch (e) {
    if (e.path === 'receipt.recordedAt') fail('INVALID_RECORDED_AT', e.reason);
    else fail('INVALID_ARTIFACT', e.reason || e.message);
  }
  try { claimedLeafBuf = parsePrefixedDigest(receipt.leafHash, 'receipt.leafHash'); }
  catch (e) { fail('INVALID_LEAF_HASH', e.reason || e.message); }
  try { rootHashBuf = parsePrefixedDigest(receipt.rootHash, 'receipt.rootHash'); }
  catch (e) { fail('INVALID_ROOT_HASH', e.reason || e.message); }
  if (leafHashBuf && claimedLeafBuf && !crypto.timingSafeEqual(leafHashBuf, claimedLeafBuf)) {
    fail('LEAF_HASH_MISMATCH', v2 ? 'supplied artifact, recordedAt and artifactSchema do not give receipt.leafHash'
      : 'supplied artifact does not match receipt.leafHash');
  }
  const pathBufs = readHashPath(receipt.auditPath, 'auditPath', 'INVALID_AUDIT_PATH', fail);
  let inclusion = false;
  if (errors.length === 0 && leafHashBuf && rootHashBuf) {
    inclusion = verifyInclusionPath(leafHashBuf, receipt.leafIndex, receipt.treeSize, rootHashBuf, pathBufs);
    if (!inclusion) fail('INCLUSION_PROOF_INVALID', 'Merkle inclusion proof does not reproduce receipt.rootHash');
  }

  const anchors = [];
  const before = errors.length;
  if (rootHash !== undefined) {
    if (receipt.rootHash !== rootHash) fail('ROOT_MISMATCH', 'receipt.rootHash is not the root you supplied');
    else if (treeSize !== undefined && receipt.treeSize !== treeSize) fail('TREE_SIZE_MISMATCH', 'receipt.treeSize is not the tree size you supplied');
    else anchors.push('caller-root');
    if (treeSize === undefined) {
      notices.push(entryOf('TREE_SIZE_NOT_STATED', 'the root covers the entry; its index and the tree size are the receipt\'s own statements unless you supply --tree-size'));
    }
  }
  if (head !== undefined) {
    // The head has to be about this tree, whether or not its signature is checked.
    if (head === null || typeof head !== 'object' || head.schema !== headSchemaOf(receipt.schema) ||
        head.rootHash !== receipt.rootHash || head.treeSize !== receipt.treeSize) {
      fail('TREE_HEAD_MISMATCH', 'signedTreeHead version, rootHash or treeSize disagrees with receipt');
    }
  } else if (withKey) fail('MISSING_SIGNED_TREE_HEAD', 'verifyKey was supplied, but receipt has no signedTreeHead');
  if (withKey && head !== undefined) {
    if (trust.signature === 'invalid') {
      fail('INVALID_TREE_HEAD_SIGNATURE', trust.verification.errors.map(e => e.code).join(', '));
    }
    errors.push(...trust.errors.filter(e => trust.signature !== 'invalid' || !trust.verification.errors.includes(e)));
    if (trust.signature === 'verified' && errors.length === before) anchors.push('signed-tree-head');
  }
  if (head !== undefined) {
    // These speak of "the file", which here is the tree head and not the entry.
    const about = x => ({ ...x, about: 'tree-head' });
    alerts.push(...trust.alerts.map(about));
    notices.push(...trust.notices.map(about));
  }
  // A signed head names the format of its log. A root does not, and in format
  // 1.0 an entry written like a leaf of 2.0 gives the same root.
  if (v2 && anchors.length && !anchors.includes('signed-tree-head')) {
    notices.push(entryOf('RECORDED_TIME_RESTS_ON_ROOT', 'a root does not say in which format its log is written, so recordedAt is only as good as the source that gave you the root; a signed tree head checked with --verify-key settles it'));
  }
  if (!v2) {
    notices.push(entryOf('RECORDED_TIME_NOT_PROTECTED', 'this log format does not cover the recorded time of an entry; only the timestamp of a signed tree head is protected'));
  }
  // Opt-in v0.20.0 multi-witness quorum & split-view checkpoint verification
  let witnessVerification = null;
  if (options.checkpoint !== undefined || options.compareCheckpoint !== undefined ||
      (Array.isArray(options.witnessKeys) && options.witnessKeys.length > 0) || options.quorum !== undefined) {
    check(options.checkpoint !== undefined, 'checkpoint',
      'supply --checkpoint <checkpoint.json> when verifying witness cosignatures or comparing checkpoints', 'InvalidInput');
    const cp = options.checkpoint;
    if (!cp || typeof cp !== 'object' || cp.schema !== CHECKPOINT_SCHEMA) {
      fail('INVALID_CHECKPOINT', 'expected an ' + CHECKPOINT_SCHEMA + ' object');
    } else {
      if (cp.treeSize !== receipt?.treeSize || cp.rootHash !== receipt?.rootHash) {
        fail('CHECKPOINT_MISMATCH', 'supplied witness checkpoint treeSize or rootHash disagrees with receipt');
      }
      if (Array.isArray(options.witnessKeys) && options.witnessKeys.length > 0) {
        witnessVerification = verifyWitnessQuorum(cp, {
          witnessKeys: options.witnessKeys,
          quorum: options.quorum ?? 1,
          operatorKey: options.verifyKey ?? options.publicKey,
          operatorVerificationMethod: head?.proof?.verificationMethod,
        });
        for (const e of witnessVerification.errors) fail(e.code, e.detail);
        const wErrCodes = new Set(witnessVerification.errors.map(e => e.code));
        alerts.push(...witnessVerification.alerts.filter(a => !wErrCodes.has(a.reason)));
        notices.push(...witnessVerification.notices);
        if (witnessVerification.quorumMet && errors.length === before) anchors.push('witness-quorum');
      } else if (options.quorum !== undefined) {
        fail('MISSING_WITNESS_KEYS', '--quorum requires at least one --witness-key');
      }
      if (options.compareCheckpoint !== undefined) {
        const cmp = compareCheckpoints(cp, options.compareCheckpoint, {
          consistencyProof: options.compareConsistency,
        });
        witnessVerification = { ...(witnessVerification || {}), comparison: cmp };
        for (const e of cmp.errors) fail(e.code, e.detail);
        const cErrCodes = new Set(cmp.errors.map(e => e.code));
        alerts.push(...cmp.alerts.filter(a => !cErrCodes.has(a.reason)));
        notices.push(...cmp.notices);
      }
    }
  }
  const finalTrusted = anchors.length > 0 && errors.length === before;
  if (inclusion && !anchors.length && errors.length === before) {
    fail('UNANCHORED_ROOT', 'the entry is in the tree of this receipt, but nothing says that the tree is the log you trust; ' +
      'supply --verify-key for a signed tree head, --checkpoint with --witness-key, or --root <hash> --tree-size <n> from the log operator');
  }
  const out = done(inclusion, finalTrusted, anchors);
  return witnessVerification ? { ...out, witness: witnessVerification } : out;
}

// ---------------------------------------------------------------------------
// Opt-in C2SP-inspired Witness Checkpoints, Cosignatures & Split-View Audit (v0.20.0)
// Patterns from c2sp.org/tlog-checkpoint, c2sp.org/tlog-witness,
// transparency-dev/witness, transparency-dev/tessera, and NextRxiv /reproductions.
// ---------------------------------------------------------------------------

const CHECKPOINT_SCHEMA = 'epcis/transparency-checkpoint/1.0';
const WITNESS_LIMITS = Object.freeze([
  'Offline witness cosignatures verify Ed25519 signatures over C2SP-formatted checkpoint notes and append-only consistency proofs against caller-supplied public keys.',
  'An operator key that re-signs its own log as a witness is excluded from independent quorum counts (WITNESS_EQUALS_OPERATOR).',
  'Split-view equivocation is proven whenever two checkpoints for the same origin diverge at the same treeSize or fail consistency across sizes; absence of a conflicting checkpoint does not prove none exists elsewhere.',
]);

function formatCheckpointNote(origin, treeSize, rootHash) {
  check(typeof origin === 'string' && origin.trim().length > 0 && !/[\r\n]/.test(origin) && origin.length <= 256,
    'origin', 'expected a single-line non-empty origin string (1..256 chars)', 'InvalidInput');
  check(Number.isSafeInteger(treeSize) && treeSize >= 0, 'treeSize', 'expected a non-negative integer', 'InvalidInput');
  const rootBuf = parsePrefixedDigest(rootHash, 'rootHash');
  return `${origin.trim()}\n${treeSize}\n${rootBuf.toString('base64')}\n`;
}

function witnessCosignatureMessage(timestampSec, checkpointNote) {
  check(Number.isSafeInteger(timestampSec) && timestampSec >= 0, 'timestampSec', 'expected a non-negative integer unix timestamp', 'InvalidInput');
  return `cosignature/v1\ntime ${timestampSec}\n${checkpointNote}`;
}

function cosignCheckpoint(logOrCheckpoint, options = {}) {
  const privKey = loadPrivateKey(options.privateKey ?? options.signKey);
  const pubKey = crypto.createPublicKey(privKey);
  const witnessMultikey = multikeyOf(pubKey);
  const witnessName = options.witnessName ?? options.verificationMethod;
  check(typeof witnessName === 'string' && witnessName.trim().length > 0 && witnessName.length <= 200,
    'witnessName', 'supply --witness-name or --verification-method', 'InvalidInput');
  const verificationMethod = options.verificationMethod ?? witnessName;

  let origin, treeSize, rootHash, operatorTreeHead = null, existingCosignatures = [], relayedFrom;
  if (logOrCheckpoint && typeof logOrCheckpoint === 'object' && logOrCheckpoint.schema === CHECKPOINT_SCHEMA) {
    origin = options.origin ?? logOrCheckpoint.origin;
    treeSize = logOrCheckpoint.treeSize;
    rootHash = logOrCheckpoint.rootHash;
    operatorTreeHead = logOrCheckpoint.signedTreeHead ?? null;
    relayedFrom = logOrCheckpoint.relayedFrom;
    const expectedNote = formatCheckpointNote(origin, treeSize, rootHash);
    check(logOrCheckpoint.note === expectedNote, 'checkpoint.note', 'checkpoint note does not match origin, treeSize and rootHash', 'LOG_MISMATCH');
    existingCosignatures = Array.isArray(logOrCheckpoint.cosignatures) ? logOrCheckpoint.cosignatures.map(c => structuredClone(c)) : [];
  } else {
    entryLeafHashes(logOrCheckpoint);
    origin = options.origin;
    check(typeof origin === 'string' && origin.trim().length > 0, 'origin', 'supply --origin <URI or log name> when creating a checkpoint from a log', 'InvalidInput');
    treeSize = logOrCheckpoint.treeSize;
    rootHash = logOrCheckpoint.rootHash;
    operatorTreeHead = logOrCheckpoint.signedTreeHead ? structuredClone(logOrCheckpoint.signedTreeHead) : null;
    relayedFrom = logOrCheckpoint.relayedFrom;
  }

  // Enforce append-only monotonicity against a witness's prior checkpoint (split-view prevention)
  if (options.previousCheckpoint !== undefined) {
    if (options.previousCheckpoint && typeof options.previousCheckpoint === 'object' &&
        Number.isSafeInteger(options.previousCheckpoint.treeSize) && treeSize < options.previousCheckpoint.treeSize) {
      throw new ProfileError('previousCheckpoint',
        `rollback detected: new treeSize (${treeSize}) is smaller than witnessed treeSize (${options.previousCheckpoint.treeSize})`,
        'SPLIT_VIEW_EQUIVOCATION');
    }
    const cmp = compareCheckpoints(options.previousCheckpoint, {
      schema: CHECKPOINT_SCHEMA,
      origin: origin.trim(),
      treeSize,
      rootHash,
      note: formatCheckpointNote(origin, treeSize, rootHash),
    }, { consistencyProof: options.consistencyProof });
    if (!cmp.consistent) {
      const code = cmp.equivocation ? 'SPLIT_VIEW_EQUIVOCATION' : (cmp.errors[0]?.code || 'CONSISTENCY_PROOF_INVALID');
      throw new ProfileError('previousCheckpoint', cmp.errors.map(e => e.detail).join('; '), code);
    }
  }

  const timestamp = options.timestamp === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.timestamp;
  const timestampSec = Math.floor(Number(instant(timestamp, 'timestamp')) / 1e6);
  const note = formatCheckpointNote(origin, treeSize, rootHash);
  const payload = witnessCosignatureMessage(timestampSec, note);
  const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), privKey).toString('base64url');

  const alerts = [];
  if (operatorTreeHead?.proof?.verificationMethod && operatorTreeHead.proof.verificationMethod === verificationMethod) {
    alerts.push(entryOf('WITNESS_EQUALS_OPERATOR',
      'witness verificationMethod matches the log operator signedTreeHead; an operator cosigning its own log is not an independent witness'));
  }

  // Replace any previous signature by the same witness key, preserving distinct witnesses
  const filtered = existingCosignatures.filter(c => c.keyFingerprint !== witnessMultikey && c.verificationMethod !== verificationMethod);
  filtered.push({
    witnessName: witnessName.trim(),
    verificationMethod,
    keyFingerprint: witnessMultikey,
    timestamp,
    timestampSec,
    algorithm: 'Ed25519',
    signature,
  });

  return {
    schema: CHECKPOINT_SCHEMA,
    origin: origin.trim(),
    treeSize,
    rootHash,
    note,
    ...(operatorTreeHead ? { signedTreeHead: operatorTreeHead } : {}),
    ...(relayedFrom !== undefined ? { relayedFrom } : {}),
    cosignatures: filtered,
    ...(alerts.length ? { reviewRequired: true, alerts } : {}),
    limits: [...WITNESS_LIMITS],
  };
}

function verifyWitnessQuorum(checkpoint, options = {}) {
  const errors = [], alerts = [], notices = [];
  const fail = (code, detail) => errors.push({ code, detail });
  const quorum = options.quorum === undefined ? 1 : Number(options.quorum);
  check(Number.isSafeInteger(quorum) && quorum >= 1, 'quorum', 'expected a positive integer', 'InvalidInput');
  const rawKeys = Array.isArray(options.witnessKeys) ? options.witnessKeys : [];
  check(rawKeys.length > 0, 'witnessKeys', 'supply at least one witness public key', 'InvalidInput');

  const trustedKeys = new Map();
  for (const k of rawKeys) {
    const pub = loadPublicKey(k);
    trustedKeys.set(multikeyOf(pub), pub);
  }
  const operatorVm = options.operatorVerificationMethod ?? checkpoint?.signedTreeHead?.proof?.verificationMethod ?? null;
  let operatorFp = options.operatorKey !== undefined ? multikeyOf(loadPublicKey(options.operatorKey)) : null;
  if (operatorFp === null && typeof operatorVm === 'string' && operatorVm.startsWith('did:key:')) {
    operatorFp = operatorVm.slice('did:key:'.length).split('#', 1)[0] || null;
  }

  if (!checkpoint || typeof checkpoint !== 'object' || checkpoint.schema !== CHECKPOINT_SCHEMA) {
    fail('INVALID_CHECKPOINT', 'expected an ' + CHECKPOINT_SCHEMA + ' object');
    return { valid: false, quorumMet: false, quorumRequired: quorum, verifiedIndependentCount: 0, verifiedWitnesses: [], errors, alerts: alertsFrom(errors), notices, limits: [...WITNESS_LIMITS] };
  }

  let expectedNote = null;
  try {
    expectedNote = formatCheckpointNote(checkpoint.origin, checkpoint.treeSize, checkpoint.rootHash);
    if (checkpoint.note !== expectedNote) {
      fail('CHECKPOINT_NOTE_MISMATCH', 'checkpoint.note does not match origin, treeSize and rootHash');
    }
  } catch (e) {
    fail('INVALID_CHECKPOINT', e.reason || e.message);
  }

  const cosigs = Array.isArray(checkpoint.cosignatures) ? checkpoint.cosignatures : [];
  const verifiedWitnesses = [];
  const seenKeys = new Set();

  if (expectedNote && errors.length === 0) {
    for (let i = 0; i < cosigs.length; i++) {
      const c = cosigs[i];
      if (!c || typeof c !== 'object' || typeof c.signature !== 'string' || !/^[A-Za-z0-9_-]+$/.test(c.signature) ||
          !Number.isSafeInteger(c.timestampSec) || c.timestampSec < 0) {
        alerts.push(entryOf('INVALID_COSIGNATURE_FORMAT', `cosignatures[${i}] is malformed`));
        continue;
      }
      const msgBuf = Buffer.from(witnessCosignatureMessage(c.timestampSec, expectedNote), 'utf8');
      let sigBuf;
      try {
        sigBuf = Buffer.from(c.signature, 'base64url');
        if (sigBuf.length !== 64) continue;
      } catch {
        continue;
      }
      let matchedFp = null;
      for (const [fp, pub] of trustedKeys.entries()) {
        if (crypto.verify(null, msgBuf, pub, sigBuf)) {
          matchedFp = fp;
          break;
        }
      }
      if (!matchedFp) continue;
      if (seenKeys.has(matchedFp)) continue;
      seenKeys.add(matchedFp);
      // Exclude operator self-cosignature from independent quorum count (NextRxiv /reproductions principle)
      const isOperator = (operatorFp && matchedFp === operatorFp) || (operatorVm && c.verificationMethod === operatorVm);
      if (isOperator) {
        alerts.push(entryOf('WITNESS_EQUALS_OPERATOR',
          `cosignature by ${c.witnessName || c.verificationMethod} uses the log operator's own key and is excluded from independent quorum`));
        continue;
      }
      verifiedWitnesses.push({
        witnessName: c.witnessName ?? null,
        verificationMethod: c.verificationMethod ?? null,
        keyFingerprint: matchedFp,
        timestamp: c.timestamp ?? null,
        timestampSec: c.timestampSec,
      });
    }
  }

  const quorumMet = errors.length === 0 && verifiedWitnesses.length >= quorum;
  if (errors.length === 0 && !quorumMet) {
    fail('WITNESS_QUORUM_NOT_MET',
      `verified ${verifiedWitnesses.length} independent witness(es), but quorum requires ${quorum}`);
  }
  if (checkpoint.relayedFrom) {
    notices.push(entryOf('RELAYED_ORIGIN_UNPROVEN',
      `checkpoint originates from relayed log (${checkpoint.relayedFrom}); witness cosignatures bind relay state, not origin first-capture time`));
  }
  return {
    valid: errors.length === 0,
    quorumMet,
    quorumRequired: quorum,
    verifiedIndependentCount: verifiedWitnesses.length,
    verifiedWitnesses,
    errors,
    alerts: alertsFrom(errors, alerts),
    notices,
    limits: [...WITNESS_LIMITS],
  };
}

function compareCheckpoints(cpA, cpB, options = {}) {
  const errors = [], alerts = [], notices = [];
  const fail = (code, detail) => errors.push({ code, detail });
  const readCp = (cp, label) => {
    if (!cp || typeof cp !== 'object') { fail('INVALID_CHECKPOINT', `${label} must be an object`); return null; }
    const origin = typeof cp.origin === 'string' ? cp.origin.trim() : null;
    const size = cp.treeSize;
    const root = cp.rootHash;
    if (!Number.isSafeInteger(size) || size < 0 || typeof root !== 'string') {
      fail('INVALID_CHECKPOINT', `${label} requires integer treeSize and sha256 rootHash`);
      return null;
    }
    try { parsePrefixedDigest(root, `${label}.rootHash`); } catch (e) { fail('INVALID_CHECKPOINT', e.reason); return null; }
    return { origin, treeSize: size, rootHash: root };
  };
  const a = readCp(cpA, 'checkpointA');
  const b = readCp(cpB, 'checkpointB');
  let consistent = false, equivocation = false;
  if (a && b) {
    if (a.origin && b.origin && a.origin !== b.origin) {
      fail('CHECKPOINT_ORIGIN_MISMATCH', `checkpoint origins differ: "${a.origin}" vs "${b.origin}"`);
    } else if (a.treeSize === b.treeSize) {
      if (a.rootHash === b.rootHash) {
        consistent = true;
      } else {
        equivocation = true;
        fail('SPLIT_VIEW_EQUIVOCATION',
          `split-view detected at treeSize=${a.treeSize}: rootHash "${a.rootHash}" conflicts with "${b.rootHash}"`);
      }
    } else {
      const older = a.treeSize < b.treeSize ? a : b;
      const newer = a.treeSize < b.treeSize ? b : a;
      if (options.consistencyProof) {
        const res = verifyTransparencyConsistency(older.treeSize, older.rootHash, newer.treeSize, newer.rootHash, options.consistencyProof);
        if (res.valid && res.consistent) {
          consistent = true;
        } else {
          equivocation = true;
          fail('SPLIT_VIEW_EQUIVOCATION',
            `consistency proof from treeSize=${older.treeSize} to ${newer.treeSize} failed (${res.errors.map(e => e.code).join(', ')})`);
        }
      } else {
        fail('CONSISTENCY_PROOF_REQUIRED',
          `checkpoints have different treeSize (${older.treeSize} vs ${newer.treeSize}); supply a consistency proof to rule out split-view`);
      }
    }
  }
  return {
    schema: 'epcis/checkpoint-comparison/1.0',
    valid: errors.length === 0,
    consistent,
    equivocation,
    errors,
    alerts: alertsFrom(errors, alerts),
    notices,
    limits: [...WITNESS_LIMITS],
  };
}

function transparencyConsistencyProof(log, oldSize) {
  const leafHashes = entryLeafHashes(log);
  const path = buildConsistencyPath(oldSize, leafHashes).map(b => b.toString('hex'));
  const oldRoot = formatDigest(merkleTreeHash(leafHashes.slice(0, oldSize)));
  return {
    schema: 'epcis/transparency-consistency/1.0',
    hashAlgorithm: 'sha256',
    oldSize,
    oldRoot,
    newSize: leafHashes.length,
    newRoot: log.rootHash,
    consistencyPath: path,
    limits: limitsOf(log.schema),
  };
}

// Both checkpoints come from the caller, so they are the trust anchor.
function verifyTransparencyConsistency(oldSize, oldRoot, newSize, newRoot, proof) {
  const errors = [];
  const fail = (code, detail) => errors.push({ code, detail });
  const done = consistent => {
    const alerts = alertsFrom(errors);
    return { schema: 'epcis/transparency-consistency-verification/1.1', valid: errors.length === 0, consistent,
      reviewRequired: alerts.length > 0, oldSize, newSize, oldRoot, newRoot, errors, alerts,
      notices: [entryOf('ROOTS_FROM_CALLER', 'both roots were taken from the command line and trusted as they are')],
      limits: [...TRANSPARENCY_LIMITS] };
  };
  if (!proof || typeof proof !== 'object' || proof.schema !== 'epcis/transparency-consistency/1.0') {
    fail('INVALID_CONSISTENCY_PROOF', 'expected an epcis/transparency-consistency/1.0 object');
    return done(false);
  }
  if (proof.hashAlgorithm !== 'sha256') {
    fail('UNSUPPORTED_HASH_ALGORITHM', 'consistency proof hashAlgorithm must be sha256');
  }
  let oldBuf = null, newBuf = null;
  try { oldBuf = parsePrefixedDigest(oldRoot, 'oldRoot'); } catch (e) { fail('INVALID_OLD_ROOT', e.reason || e.message); }
  try { newBuf = parsePrefixedDigest(newRoot, 'newRoot'); } catch (e) { fail('INVALID_NEW_ROOT', e.reason || e.message); }
  if (proof.oldSize !== oldSize || proof.newSize !== newSize) {
    fail('SIZE_MISMATCH', 'consistency proof sizes disagree with caller checkpoint sizes');
  }
  if (proof.oldRoot !== oldRoot || proof.newRoot !== newRoot) {
    fail('ROOT_MISMATCH', 'consistency proof roots disagree with caller checkpoint roots');
  }
  const pathBufs = readHashPath(proof.consistencyPath, 'consistencyPath', 'INVALID_CONSISTENCY_PATH', fail);
  let consistent = false;
  if (errors.length === 0 && oldBuf && newBuf) {
    consistent = verifyConsistencyPath(oldSize, oldBuf, newSize, newBuf, pathBufs);
    if (!consistent) fail('CONSISTENCY_PROOF_INVALID', 'Merkle consistency proof fails append-only prefix check');
  }
  return done(consistent);
}

module.exports = {
  hashLeaf,
  hashNode,
  merkleTreeHash,
  buildInclusionAuditPath,
  verifyInclusionPath,
  buildConsistencyPath,
  verifyConsistencyPath,
  LOG_REFUSALS,
  CHECKPOINT_SCHEMA,
  WITNESS_LIMITS,
  formatCheckpointNote,
  witnessCosignatureMessage,
  cosignCheckpoint,
  verifyWitnessQuorum,
  compareCheckpoints,
  createTransparencyLog,
  transparencyReceipt,
  verifyTransparencyReceipt,
  transparencyConsistencyProof,
  verifyTransparencyConsistency,
  TRANSPARENCY_LIMITS,
};
