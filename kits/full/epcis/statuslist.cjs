'use strict';

// Offline W3C Bitstring Status List v1.0 (W3C Recommendation, 2025-05-15)
// revocation & suspension verification with freshness TTL and Temporal Herd
// Privacy (THP) longitudinal anonymity diagnostics (v0.20.0).
//
// Zero external dependencies: uses Node.js built-in node:zlib and node:crypto.
// Never fetches any remote URL; all status lists are caller-supplied local files.
//
// Research & standards lineage (patterns only, no external calls):
// - W3C Bitstring Status List v1.0: https://www.w3.org/TR/vc-bitstring-status-list/
// - W3C VC Data Model v2.0: https://www.w3.org/TR/vc-data-model-2.0/
// - Temporal Herd Privacy (Ray, 2026): https://doi.org/10.21203/rs.3.rs-11293635/v1
// - Cross-provider Refusal / Web PKI Revocation (Swaminathan et al., 2026): https://arxiv.org/abs/2612.38116
// - AstroQ /freshness (age_hours freshness ceiling pattern)

const zlib = require('node:zlib');
const { check, ProfileError, uri } = require('./profile.cjs');

const BITSTRING_CONTEXT = 'https://www.w3.org/ns/credentials/v2';
const BITSTRING_CREDENTIAL_TYPE = 'BitstringStatusListCredential';
const BITSTRING_SUBJECT_TYPE = 'BitstringStatusList';
const BITSTRING_ENTRY_TYPE = 'BitstringStatusListEntry';
const MIN_RECOMMENDED_BITS = 131072; // 16 KiB per W3C Bitstring Status List v1.0 §2.2
const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024; // 2 MiB decompression-bomb ceiling
const VALID_PURPOSES = Object.freeze(['revocation', 'suspension', 'refresh', 'message']);
const VALID_STATUS_SIZES = Object.freeze([1, 2, 4, 8]);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const STATUS_LIST_LIMITS = Object.freeze([
  'Offline Bitstring Status List verification inspects caller-supplied local files only; it never fetches remote URLs and cannot detect revocations issued after the supplied list snapshot.',
  'Nominal bitstring length (such as 131,072 bits) bounds single-snapshot group size only; repeated observation across list updates can erode anonymity (Temporal Herd Privacy).',
  'A valid non-revoked bit proves only that the supplied snapshot had bit 0 at that index; freshness depends on --max-status-age-hours and out-of-band delivery of recent status lists.',
]);

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Encode a list of revoked/set indices (or a Map of index -> value) into a
 * W3C Bitstring Status List v1.0 multibase (`u` = base64url no-pad) GZIP string.
 * Bit ordering is MSB-first per W3C Bitstring Status List v1.0 §2.2.
 */
function encodeBitstring(indices = [], options = {}) {
  const statusSize = options.statusSize === undefined ? 1 : Number(options.statusSize);
  check(VALID_STATUS_SIZES.includes(statusSize), 'statusSize', 'expected 1, 2, 4 or 8 bits per status entry', 'InvalidInput');
  const size = options.size === undefined ? MIN_RECOMMENDED_BITS : Number(options.size);
  check(Number.isSafeInteger(size) && size >= 8 && size <= MAX_DECOMPRESSED_BYTES * (8 / statusSize),
    'size', `expected an integer between 8 and ${MAX_DECOMPRESSED_BYTES * (8 / statusSize)}`, 'InvalidInput');
  const byteLength = Math.ceil((size * statusSize) / 8);
  check(byteLength <= MAX_DECOMPRESSED_BYTES, 'size', 'bitstring exceeds maximum uncompressed size', 'TooLarge');
  const buf = Buffer.alloc(byteLength);
  const maxVal = (1 << statusSize) - 1;

  const setAt = (idx, val) => {
    check(Number.isSafeInteger(idx) && idx >= 0 && idx < size, 'index',
      `status index ${idx} out of range 0..${size - 1}`, 'InvalidInput');
    check(Number.isSafeInteger(val) && val >= 0 && val <= maxVal, 'value',
      `status value must be 0..${maxVal} for statusSize=${statusSize}`, 'InvalidInput');
    const bitPos = idx * statusSize;
    const byteIdx = bitPos >> 3;
    const shift = 8 - statusSize - (bitPos & 7);
    buf[byteIdx] = (buf[byteIdx] & ~(maxVal << shift)) | (val << shift);
  };

  if (indices instanceof Map) {
    for (const [idx, val] of indices.entries()) setAt(Number(idx), Number(val));
  } else {
    check(Array.isArray(indices), 'revokedIndices', 'expected an array of non-negative integer indices', 'InvalidInput');
    for (const item of indices) {
      if (isPlainObject(item)) setAt(Number(item.index), Number(item.value ?? 1));
      else setAt(Number(item), 1);
    }
  }
  const gz = zlib.gzipSync(buf, { level: 9 });
  return 'u' + gz.toString('base64url');
}

/**
 * Decode a W3C Bitstring Status List v1.0 multibase (`u` base64url + GZIP)
 * encodedList string with bounded decompression (2 MiB cap).
 */
function decodeBitstring(encodedList, statusSize = 1) {
  check(VALID_STATUS_SIZES.includes(statusSize), 'statusSize', 'expected 1, 2, 4 or 8', 'InvalidInput');
  check(typeof encodedList === 'string' && encodedList.length > 1 && encodedList[0] === 'u',
    'encodedList', 'expected multibase base64url-no-pad string prefixed with "u"', 'InvalidInput');
  const body = encodedList.slice(1);
  check(BASE64URL_RE.test(body), 'encodedList', 'encodedList body must be valid base64url without padding', 'InvalidInput');
  const compressed = Buffer.from(body, 'base64url');
  let raw;
  try {
    raw = zlib.gunzipSync(compressed, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (e) {
    const code = e?.code === 'ERR_BUFFER_TOO_LARGE' ? 'TooLarge' : 'InvalidInput';
    throw new ProfileError('encodedList', 'cannot gunzip encodedList: ' + (e.code || e.message), code);
  }
  check(raw.length > 0, 'encodedList', 'decompressed bitstring is empty', 'InvalidInput');
  const totalEntries = Math.floor((raw.length * 8) / statusSize);
  const mask = (1 << statusSize) - 1;
  const get = idx => {
    check(Number.isSafeInteger(idx) && idx >= 0 && idx < totalEntries, 'statusListIndex',
      `index ${idx} exceeds bitstring capacity (${totalEntries} entries)`, 'InvalidInput');
    const bitPos = idx * statusSize;
    const byteIdx = bitPos >> 3;
    const shift = 8 - statusSize - (bitPos & 7);
    return (raw[byteIdx] >> shift) & mask;
  };
  let setCount = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (get(i) !== 0) setCount++;
  }
  return { raw, byteLength: raw.length, statusSize, totalEntries, setCount, get };
}

/**
 * Compute Temporal Herd Privacy (THP, Ray 2026) snapshot diagnostics on a bitstring.
 * Separates nominal list capacity from non-zero entry density and flags small herds
 * or singleton event-conditional anonymity collapse.
 */
function herdDiagnostics(totalEntries, setCount, isSet) {
  const zeroCount = totalEntries - setCount;
  const p = totalEntries > 0 ? setCount / totalEntries : 0;
  const q = 1 - p;
  const entropyBits = (p > 0 && q > 0)
    ? Number((-(p * Math.log2(p) + q * Math.log2(q))).toFixed(6))
    : 0;
  const smallHerd = totalEntries < MIN_RECOMMENDED_BITS;
  const singletonRevoked = isSet && setCount === 1;
  const warnings = [];
  if (smallHerd) {
    warnings.push({
      reason: 'STATUS_LIST_SMALL_HERD',
      detail: `status list holds ${totalEntries} entries (< W3C minimum ${MIN_RECOMMENDED_BITS}); small herd size weakens group privacy across repeated verifications`,
    });
  }
  if (singletonRevoked) {
    warnings.push({
      reason: 'STATUS_LIST_SINGLETON_HERD',
      detail: 'only 1 entry is set in this status list; event-conditional Temporal Herd Privacy collapses to a singleton under repeated observation',
    });
  }
  return {
    nominalHerdSize: totalEntries,
    recommendedMinimum: MIN_RECOMMENDED_BITS,
    setEntriesCount: setCount,
    unsetEntriesCount: zeroCount,
    binaryEntropyBits: entropyBits,
    smallHerd,
    singletonRevoked,
    warnings,
  };
}

/**
 * Build a W3C BitstringStatusListCredential (optionally Ed25519 signed via eddsa-jcs-2022).
 */
function createBitstringStatusList(options = {}) {
  const { signDataIntegrity, moment } = require('./signing.cjs');
  const id = options.id;
  check(typeof id === 'string' && id.length > 0 && URL.canParse(id), 'id', 'expected an absolute URI for status list id', 'InvalidInput');
  uri(id, 'id');
  const issuer = options.issuer;
  check(typeof issuer === 'string' && /^did:[a-z0-9]+:.+/i.test(issuer), 'issuer', 'issuer must be a W3C DID', 'InvalidInput');
  uri(issuer, 'issuer');
  const statusPurpose = options.statusPurpose === undefined ? 'revocation' : options.statusPurpose;
  check(VALID_PURPOSES.includes(statusPurpose), 'statusPurpose',
    'expected one of ' + VALID_PURPOSES.join(', '), 'InvalidInput');
  const statusSize = options.statusSize === undefined ? 1 : Number(options.statusSize);
  const size = options.size === undefined ? MIN_RECOMMENDED_BITS : Number(options.size);
  const encodedList = encodeBitstring(options.revokedIndices ?? options.indices ?? [], { size, statusSize });

  const validFrom = options.validFrom === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.validFrom;
  const fromMicros = moment(validFrom, 'validFrom');
  let validUntil;
  if (options.validUntil !== undefined) {
    const untilMicros = moment(options.validUntil, 'validUntil');
    check(untilMicros >= fromMicros, 'validUntil', 'validUntil precedes validFrom', 'InvalidInput');
    validUntil = options.validUntil;
  }
  let ttl;
  if (options.ttl !== undefined) {
    ttl = Number(options.ttl);
    check(Number.isSafeInteger(ttl) && ttl > 0, 'ttl', 'ttl must be a positive integer (milliseconds)', 'InvalidInput');
  }

  const subject = {
    id: `${id}#list`,
    type: BITSTRING_SUBJECT_TYPE,
    statusPurpose,
    encodedList,
    ...(statusSize !== 1 ? { statusSize } : {}),
    ...(ttl !== undefined ? { ttl } : {}),
  };
  const credential = {
    '@context': [BITSTRING_CONTEXT],
    id,
    type: ['VerifiableCredential', BITSTRING_CREDENTIAL_TYPE],
    issuer: options.issuerName ? { id: issuer, name: String(options.issuerName).trim() } : issuer,
    validFrom,
    ...(validUntil !== undefined ? { validUntil } : {}),
    credentialSubject: subject,
  };
  if (options.signKey !== undefined || options.privateKey !== undefined) {
    return signDataIntegrity(credential, {
      privateKey: options.privateKey ?? options.signKey,
      verificationMethod: options.verificationMethod,
      created: options.created === undefined ? validFrom : options.created,
      proofPurpose: options.proofPurpose,
    });
  }
  return credential;
}

function normalizeStatusEntry(item) {
  if (!isPlainObject(item)) return { readable: false, reason: 'credentialStatus entry must be an object' };
  // W3C BitstringStatusListEntry
  if (item.type === BITSTRING_ENTRY_TYPE || item.statusListCredential !== undefined) {
    const address = typeof item.statusListCredential === 'string' && URL.canParse(item.statusListCredential) ? item.statusListCredential : null;
    const rawIdx = item.statusListIndex;
    const idx = typeof rawIdx === 'number' ? rawIdx
      : (typeof rawIdx === 'string' && /^(0|[1-9]\d*)$/.test(rawIdx) ? Number(rawIdx) : null);
    const purpose = typeof item.statusPurpose === 'string' ? item.statusPurpose : null;
    let statusSize = null;
    if (item.statusSize !== undefined) {
      if (typeof item.statusSize !== 'number' || !VALID_STATUS_SIZES.includes(item.statusSize)) {
        return { readable: false, reason: 'BitstringStatusListEntry statusSize must be 1, 2, 4 or 8' };
      }
      statusSize = item.statusSize;
    }
    if (!address || idx === null || !Number.isSafeInteger(idx) || idx < 0) {
      return { readable: false, reason: 'BitstringStatusListEntry requires absolute statusListCredential URL and non-negative integer statusListIndex' };
    }
    return { readable: true, kind: 'w3c-bitstring', address, index: idx, purpose, statusSize };
  }
  // IETF SD-JWT status.status_list normalized by sdjwt.cjs
  if (item.type === 'status_list' && typeof item.id === 'string' && URL.canParse(item.id) && item.statusListIndex !== undefined) {
    const idx = item.statusListIndex;
    if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0) {
      return { readable: false, reason: 'status_list.idx must be a non-negative integer' };
    }
    return { readable: true, kind: 'ietf-status-list', address: item.id, index: idx, purpose: null, statusSize: null };
  }
  return { readable: false, reason: `unsupported credentialStatus type: ${String(item.type ?? 'unknown').slice(0, 60)}` };
}

function issuerIdOf(doc) {
  if (!isPlainObject(doc)) return null;
  if (typeof doc.issuer === 'string') return doc.issuer;
  return typeof doc.issuer?.id === 'string' ? doc.issuer.id : null;
}

/**
 * Evaluate credentialStatus entries offline against caller-supplied local
 * BitstringStatusListCredential objects.
 *
 * Returns { checked, allActive, authenticated, results, errors, alerts, notices, limits }.
 */
function verifyStatusListEntries(statuses, statusLists, options = {}) {
  const { assessTrust, moment, entry } = require('./signing.cjs');
  check(Array.isArray(statusLists) && statusLists.length > 0, 'statusLists',
    'supply at least one BitstringStatusListCredential object', 'InvalidInput');
  const maxAgeHours = options.maxStatusAgeHours === undefined ? undefined : Number(options.maxStatusAgeHours);
  check(maxAgeHours === undefined || (Number.isFinite(maxAgeHours) && maxAgeHours > 0),
    'maxStatusAgeHours', 'expected a positive number of hours', 'InvalidInput');

  const checkedAt = options.at === undefined ? new Date().toISOString() : options.at;
  const nowMicros = moment(checkedAt, 'at');
  const listKey = options.statusListKey ?? options.verifyKey ?? options.publicKey;
  const credIssuer = options.credentialIssuer ?? null;
  const keyOwner = options.statusListKeyOwner ?? options.keyOwner;

  // Index supplied status lists by id; refuse conflicting duplicates with the same id
  const byId = new Map();
  for (let i = 0; i < statusLists.length; i++) {
    const sl = statusLists[i];
    if (isPlainObject(sl) && typeof sl.id === 'string') {
      check(!byId.has(sl.id), 'statusLists', `duplicate status list id supplied: ${sl.id}`, 'Conflict');
      byId.set(sl.id, sl);
    }
  }

  const errors = [];
  const alerts = [];
  const notices = [];
  const results = [];
  const fail = (code, detail) => errors.push({ code, detail });
  let allAuthenticated = true;

  for (let i = 0; i < statuses.length; i++) {
    const parsed = normalizeStatusEntry(statuses[i]);
    if (!parsed.readable) {
      fail('STATUS_ENTRY_INVALID', `credentialStatus[${i}]: ${parsed.reason}`);
      allAuthenticated = false;
      results.push({ index: i, status: 'invalid', detail: parsed.reason });
      continue;
    }

    const listDoc = byId.get(parsed.address);
    if (!listDoc) {
      fail('STATUS_LIST_NOT_SUPPLIED',
        `credentialStatus[${i}] references ${parsed.address}, which was not among the supplied --status-list files`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'missing' });
      continue;
    }

    // Validate BitstringStatusListCredential structure
    const types = [].concat(listDoc.type ?? []);
    const subj = isPlainObject(listDoc.credentialSubject) ? listDoc.credentialSubject : null;
    if (!types.includes(BITSTRING_CREDENTIAL_TYPE) || !subj || subj.type !== BITSTRING_SUBJECT_TYPE || typeof subj.encodedList !== 'string') {
      fail('STATUS_LIST_INVALID', `supplied status list ${parsed.address} is not a valid W3C BitstringStatusListCredential`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'invalid-list' });
      continue;
    }

    // Purpose agreement (when entry specifies a purpose)
    const listPurpose = typeof subj.statusPurpose === 'string' ? subj.statusPurpose : null;
    if (!listPurpose || !VALID_PURPOSES.includes(listPurpose)) {
      fail('STATUS_LIST_INVALID', `status list ${parsed.address} has invalid statusPurpose`);
      allAuthenticated = false;
      continue;
    }
    if (parsed.purpose && parsed.purpose !== listPurpose) {
      fail('STATUS_PURPOSE_MISMATCH',
        `credentialStatus purpose "${parsed.purpose}" does not match status list purpose "${listPurpose}"`);
      allAuthenticated = false;
    }

    // Verify status list signature & validity window
    const listIssuer = issuerIdOf(listDoc);
    if (credIssuer && listIssuer && listIssuer !== credIssuer && options.allowDifferentStatusIssuer !== true) {
      alerts.push(entry('STATUS_LIST_ISSUER_DIFFERS',
        `status list issuer (${listIssuer}) differs from credential issuer (${credIssuer}); verify delegation out-of-band`));
      allAuthenticated = false;
    }

    const trustOpts = { at: checkedAt };
    if (listKey !== undefined) {
      trustOpts.verifyKey = listKey;
      if (keyOwner !== undefined) trustOpts.keyOwner = keyOwner;
    }
    // Strip recursive status check when assessing the status list credential itself
    const listTrust = assessTrust({ ...listDoc, credentialStatus: undefined }, trustOpts);
    for (const e of listTrust.errors) {
      fail('STATUS_LIST_' + e.code, `status list ${parsed.address}: ${e.detail}`);
    }
    if (listTrust.signature === 'absent' || listTrust.signature === 'not-checked') {
      alerts.push(entry('STATUS_LIST_SIGNATURE_NOT_CHECKED',
        `status list ${parsed.address} signature is ${listTrust.signature}; supply a signed status list and --verify-key / --status-list-key`));
      allAuthenticated = false;
    } else if (!listTrust.authenticated) {
      allAuthenticated = false;
      for (const a of listTrust.alerts) {
        if (!listTrust.errors.some(e => e.code === a.reason)) {
          alerts.push(entry('STATUS_LIST_' + a.reason, `status list ${parsed.address}: ${a.detail}`));
        }
      }
    }

    // Freshness TTL / age_hours calculation (AstroQ /freshness + NR-2026.2006)
    const issuedStamp = listDoc.validFrom ?? listDoc.issuanceDate ?? listDoc.proof?.created ?? null;
    let ageHours = null;
    if (typeof issuedStamp === 'string') {
      try {
        const issuedMicros = moment(issuedStamp, 'statusList.validFrom');
        ageHours = Number((Number(nowMicros - issuedMicros) / 3.6e9).toFixed(4));
      } catch {
        ageHours = null;
      }
    }
    if (maxAgeHours !== undefined) {
      if (ageHours === null) {
        fail('STATUS_LIST_AGE_UNKNOWN',
          `status list ${parsed.address} carries no validFrom/created timestamp to verify --max-status-age-hours ${maxAgeHours}`);
        allAuthenticated = false;
      } else if (ageHours > maxAgeHours) {
        fail('STATUS_LIST_STALE',
          `status list ${parsed.address} age (${ageHours}h) exceeds --max-status-age-hours (${maxAgeHours}h)`);
        allAuthenticated = false;
      }
    }
    if (typeof subj.ttl === 'number' && Number.isFinite(subj.ttl) && subj.ttl > 0 && ageHours !== null) {
      const ttlHours = subj.ttl / 3600000;
      if (ageHours > ttlHours) {
        alerts.push(entry('STATUS_LIST_TTL_EXCEEDED',
          `status list ${parsed.address} age (${ageHours}h) exceeds its declared ttl (${Number(ttlHours.toFixed(4))}h)`));
        allAuthenticated = false;
      }
    }

    // Validate statusSize agreement between entry (W3C §2.2.2) and status list subject
    if (subj.statusSize !== undefined && (typeof subj.statusSize !== 'number' || !VALID_STATUS_SIZES.includes(subj.statusSize))) {
      fail('STATUS_LIST_INVALID', `status list ${parsed.address} has invalid statusSize`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'invalid-list' });
      continue;
    }
    if (parsed.statusSize !== null && subj.statusSize !== undefined && parsed.statusSize !== subj.statusSize) {
      fail('STATUS_SIZE_MISMATCH',
        `credentialStatus statusSize (${parsed.statusSize}) disagrees with status list statusSize (${subj.statusSize})`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'size-mismatch' });
      continue;
    }

    // Decode bitstring and inspect target index
    const listStatusSize = parsed.statusSize ?? subj.statusSize ?? 1;
    let decoded;
    try {
      decoded = decodeBitstring(subj.encodedList, listStatusSize);
    } catch (e) {
      fail('STATUS_LIST_DECODE_ERROR', `status list ${parsed.address}: ${e.reason || e.message}`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'decode-error' });
      continue;
    }

    let bitValue;
    try {
      bitValue = decoded.get(parsed.index);
    } catch (e) {
      fail('STATUS_INDEX_OUT_OF_RANGE', `status list ${parsed.address}: ${e.reason || e.message}`);
      allAuthenticated = false;
      results.push({ index: i, address: parsed.address, statusListIndex: parsed.index, status: 'out-of-range' });
      continue;
    }

    const isSet = bitValue !== 0;
    const state = !isSet ? 'active'
      : listPurpose === 'revocation' ? 'revoked'
      : listPurpose === 'suspension' ? 'suspended'
      : 'set';

    if (state === 'revoked') {
      fail('CREDENTIAL_REVOKED', `credential is revoked at index ${parsed.index} of ${parsed.address}`);
      allAuthenticated = false;
    } else if (state === 'suspended') {
      fail('CREDENTIAL_SUSPENDED', `credential is suspended at index ${parsed.index} of ${parsed.address}`);
      allAuthenticated = false;
    } else if (state === 'set') {
      notices.push(entry('CREDENTIAL_STATUS_SET', `status bit=${bitValue} (${listPurpose}) at index ${parsed.index} of ${parsed.address}`));
    }

    const herd = herdDiagnostics(decoded.totalEntries, decoded.setCount, isSet);
    for (const w of herd.warnings) notices.push(entry(w.reason, w.detail));

    results.push({
      index: i,
      address: parsed.address,
      statusListIndex: parsed.index,
      purpose: listPurpose,
      value: bitValue,
      status: state,
      signature: listTrust.signature,
      issuer: listIssuer,
      ageHours,
      freshnessLimitHours: maxAgeHours ?? null,
      privacy: {
        nominalHerdSize: herd.nominalHerdSize,
        setEntriesCount: herd.setEntriesCount,
        binaryEntropyBits: herd.binaryEntropyBits,
        smallHerd: herd.smallHerd,
        singletonRevoked: herd.singletonRevoked,
      },
    });
  }

  return {
    schema: 'epcis/status-list-check/1.0',
    checked: true,
    allActive: errors.length === 0 && results.every(r => r.status === 'active'),
    authenticated: errors.length === 0 && allAuthenticated,
    checkedAt,
    results,
    errors,
    alerts,
    notices,
    limits: [...STATUS_LIST_LIMITS],
  };
}

module.exports = {
  BITSTRING_CONTEXT,
  BITSTRING_CREDENTIAL_TYPE,
  BITSTRING_SUBJECT_TYPE,
  BITSTRING_ENTRY_TYPE,
  MIN_RECOMMENDED_BITS,
  MAX_DECOMPRESSED_BYTES,
  VALID_PURPOSES,
  STATUS_LIST_LIMITS,
  encodeBitstring,
  decodeBitstring,
  herdDiagnostics,
  createBitstringStatusList,
  verifyStatusListEntries,
};
