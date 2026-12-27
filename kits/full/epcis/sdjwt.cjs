'use strict';

// Offline RFC 9901 SD-JWT selective disclosure for UNTP DTE / EPCIS 2.0 events (v0.17.0).
// Pure Node.js >=22.16 node:crypto (Ed25519 EdDSA + SHA-256 + base64url), zero npm deps.
//
// Scope & honest boundaries:
// - Issuer signs salted SHA-256 claim digests inside an Ed25519 JWS so a holder or
//   intermediary can redact chosen fields and disclose only selected claims without
//   breaking the issuer's offline signature.
// - No DID document, remote context, or revocation list is fetched.
// - W3C Data Integrity BBS Cryptosuites (vc-di-bbs / unlinkable multi-show proofs)
//   are out of scope: two presentations derived from the same SD-JWT share the same
//   issuer JWS signature and are therefore linkable by a verifier holding both.

const crypto = require('node:crypto');
const { check, ProfileError, uri, sameContent } = require('./profile.cjs');
const { validateDocument, validateEvent } = require('./validate.cjs');
const { parseJSON } = require('./input.cjs');
const { CREDENTIAL_CONTEXT, UNTP_CONTEXT, credentialContext } = require('./dte.cjs');
const { loadPrivateKey, loadPublicKey, moment, entry, alertsFrom, multikeyOf } = require('./signing.cjs');

const SD_JWT_TYPE = 'epcis-dte+sd-jwt';
const SD_JWT_SCHEMA = 'epcis/sd-jwt/1.0';
const SD_JWT_VERIFY_SCHEMA = 'epcis/sd-jwt-verification/1.0';
const VCT_UNTP_DTE = 'https://vocabulary.uncefact.org/untp/DigitalTraceabilityEvent';
const UNTP_CONTEXT_PATTERN = /^https:\/\/vocabulary\.uncefact\.org\/untp\/[^/?#]+\/context\/$/;
const CLOCK_SKEW_SECONDS = 300;
const MAX_COMPACT_BYTES = 8 * 1024 * 1024;
const MAX_DISCLOSURES = 10000;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_CLAIM_NAMES = new Set(['_sd', '...', '__proto__', 'constructor', 'prototype']);

const DEFAULT_DISCLOSABLE_EVENT_FIELDS = Object.freeze([
  'readPoint',
  'bizLocation',
  'sourceList',
  'destinationList',
  'bizTransactionList',
  'ilmd',
  'sensorElementList',
  'certificationInfo',
]);

// Core event skeleton fields always remain visible so each event stays
// structurally identifiable even when sensitive fields are redacted.
const STRUCTURAL_EVENT_FIELDS = new Set([
  'type', 'eventID', 'eventTime', 'eventTimeZoneOffset', 'action',
]);

const SD_JWT_LIMITS = Object.freeze([
  'Offline RFC 9901 SD-JWT verification checks the Ed25519 issuer JWS and SHA-256 disclosure digests against a caller-supplied public key; it does not resolve DID documents or revocation lists.',
  'Presentations derived from the same signed SD-JWT carry the same issuer JWS signature and are linkable across verifiers; unlinkable multi-show proofs (such as W3C vc-di-bbs) are outside this tool.',
  'Redacting a field hides its value from the verifier; a valid signature proves the disclosed subset came unmodified from the signed payload, not that undisclosed fields satisfy unstated rules.',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setSafeProp(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
}

function fromBase64Url(text, field) {
  check(typeof text === 'string' && text.length > 0 && BASE64URL_RE.test(text),
    field, 'expected a valid base64url string', 'InvalidInput');
  return Buffer.from(text, 'base64url');
}

function decodeStrictJsonSegment(b64, field) {
  const bytes = fromBase64Url(b64, field);
  return parseJSON(bytes, MAX_COMPACT_BYTES);
}

function encodeDisclosure(salt, claimName, claimValue) {
  check(typeof salt === 'string' && salt.length >= 16, 'salt', 'disclosure salt must be at least 16 characters', 'InvalidInput');
  check(typeof claimName === 'string' && claimName.length > 0 && !FORBIDDEN_CLAIM_NAMES.has(claimName),
    'claimName', 'disclosable claim name cannot be empty, _sd, ..., or a prototype key', 'InvalidInput');
  check(claimValue !== undefined, 'claimValue', 'disclosable claim value cannot be undefined', 'InvalidInput');
  return toBase64Url(JSON.stringify([salt, claimName, claimValue]));
}

function hashDisclosure(encoded) {
  check(typeof encoded === 'string' && encoded.length > 0 && BASE64URL_RE.test(encoded),
    'disclosure', 'expected a base64url-encoded disclosure', 'InvalidInput');
  return crypto.createHash('sha256').update(encoded, 'ascii').digest('base64url');
}

function decodeDisclosure(encoded) {
  if (typeof encoded !== 'string' || !encoded.length || !BASE64URL_RE.test(encoded)) {
    return { error: 'disclosure is not valid base64url' };
  }
  let parsed;
  try {
    parsed = parseJSON(Buffer.from(encoded, 'base64url'), MAX_COMPACT_BYTES);
  } catch (e) {
    return { error: e instanceof ProfileError ? e.reason : 'disclosure is not valid strict UTF-8 JSON' };
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) {
    return { error: 'RFC 9901 object disclosure must be a 3-element array [salt, claim_name, claim_value]' };
  }
  const [salt, claimName, claimValue] = parsed;
  if (typeof salt !== 'string' || salt.length === 0) {
    return { error: 'disclosure salt must be a non-empty string' };
  }
  if (typeof claimName !== 'string' || claimName.length === 0) {
    return { error: 'disclosure claim name must be a non-empty string' };
  }
  if (FORBIDDEN_CLAIM_NAMES.has(claimName)) {
    return { error: `disclosure claim name "${claimName}" is forbidden` };
  }
  return { salt, claimName, claimValue, digest: hashDisclosure(encoded), encoded };
}

function checkAbsoluteUri(value, field) {
  check(typeof value === 'string' && value.length > 0 && URL.canParse(value),
    field, 'expected an absolute URI', 'InvalidInput');
  uri(value, field);
}

function partyOf(id) {
  return id.split(id.startsWith('did:') ? /[/?#]/ : '#', 1)[0];
}

function parseIssuer(issuer, issuerName) {
  if (typeof issuer === 'string') {
    check(typeof issuerName === 'string' && issuerName.trim().length > 0,
      'issuerName', 'supply issuer name with issuer DID', 'InvalidInput');
    checkAbsoluteUri(issuer, 'issuer');
    check(/^did:[a-z0-9]+:.+/i.test(issuer), 'issuer', 'issuer id must be a W3C DID', 'InvalidInput');
    return { type: ['CredentialIssuer'], id: issuer, name: issuerName.trim() };
  }
  check(isPlainObject(issuer), 'issuer', 'issuer must be a DID string or CredentialIssuer object', 'InvalidInput');
  check(typeof issuer.id === 'string' && /^did:[a-z0-9]+:.+/i.test(issuer.id),
    'issuer.id', 'issuer id must be a W3C DID', 'InvalidInput');
  checkAbsoluteUri(issuer.id, 'issuer.id');
  check(typeof issuer.name === 'string' && issuer.name.trim().length > 0,
    'issuer.name', 'issuer needs a name', 'InvalidInput');
  const copy = structuredClone(issuer);
  if (!Array.isArray(copy.type)) copy.type = ['CredentialIssuer'];
  return copy;
}

function instantToEpochSeconds(isoString, field, { ceil = false } = {}) {
  const micros = moment(isoString, field);
  if (ceil) {
    return Number((micros + 999999n) / 1000000n);
  }
  return Number(micros / 1000000n);
}

function shouldMakeDisclosable(key, fieldFilter, discloseAll) {
  if (STRUCTURAL_EVENT_FIELDS.has(key)) return false;
  if (FORBIDDEN_CLAIM_NAMES.has(key)) return false;
  if (discloseAll) return true;
  if (fieldFilter.has(key)) return true;
  if (fieldFilter.has('*ext') && /^(ext|x_[a-zA-Z0-9_]{1,30}):/.test(key)) return true;
  return false;
}

/**
 * Sign EPCIS documents as an RFC 9901 SD-JWT (`epcis-dte+sd-jwt`) using Ed25519.
 * Every selected event field (plus any `ext:`/`x_*:` extension by default) becomes
 * an RFC 9901 salted SHA-256 disclosure whose digest is placed in that event's `_sd`.
 */
function sdSignDte(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  const privateKey = loadPrivateKey(options.privateKey ?? options.signKey);
  const verificationMethod = options.verificationMethod;
  checkAbsoluteUri(verificationMethod, 'verificationMethod');
  checkAbsoluteUri(options.id, 'id');
  const issuer = parseIssuer(options.issuer, options.issuerName);
  const untpContext = options.untpContext || UNTP_CONTEXT;
  check(typeof untpContext === 'string' && UNTP_CONTEXT_PATTERN.test(untpContext),
    'untpContext', 'expected a pinned UNTP context URL', 'InvalidInput');

  const events = [];
  const prefixes = new Map();
  const epcisContexts = new Set();
  const { context } = require('./profile.cjs');
  for (const doc of documents) {
    const list = validateDocument(doc, true);
    const ctx = Array.isArray(doc['@context']) ? doc['@context'] : [doc['@context']];
    epcisContexts.add(ctx[0]);
    for (const [k, v] of Object.entries(context(doc['@context']))) {
      check(!prefixes.has(k) || prefixes.get(k) === v, '@context', 'conflicting extension prefix', 'Conflict');
      prefixes.set(k, v);
    }
    events.push(...list);
  }
  check(epcisContexts.size === 1, '@context', 'use one EPCIS context URL across wrapped documents', 'Conflict');
  check(events.length <= 1000, 'credentialSubject', 'profile event limit exceeded', 'TooLarge');

  const created = options.created === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.created;
  const iat = instantToEpochSeconds(created, 'created');
  let nbf;
  let exp;
  let fromMicros = null;
  if (options.validFrom !== undefined) {
    fromMicros = moment(options.validFrom, 'validFrom');
    nbf = instantToEpochSeconds(options.validFrom, 'validFrom');
  }
  if (options.validUntil !== undefined) {
    const untilMicros = moment(options.validUntil, 'validUntil');
    check(fromMicros === null || untilMicros >= fromMicros, 'validUntil', 'validUntil precedes validFrom', 'InvalidInput');
    exp = instantToEpochSeconds(options.validUntil, 'validUntil', { ceil: true });
  }

  const decoysPerEvent = options.decoys === undefined ? 0 : Number(options.decoys);
  check(Number.isSafeInteger(decoysPerEvent) && decoysPerEvent >= 0 && decoysPerEvent <= 16,
    'decoys', 'expected an integer between 0 and 16', 'InvalidInput');

  const discloseAll = options.discloseAll === true;
  const customFields = Array.isArray(options.discloseFields) && options.discloseFields.length > 0
    ? options.discloseFields
    : [...DEFAULT_DISCLOSABLE_EVENT_FIELDS, '*ext'];
  for (const f of customFields) {
    check(typeof f === 'string' && f.length > 0 && !FORBIDDEN_CLAIM_NAMES.has(f),
      'discloseFields', 'expected valid non-forbidden field names', 'InvalidInput');
  }
  const fieldFilter = new Set(customFields);

  let saltIndex = 0;
  const suppliedSalts = Array.isArray(options.salts) ? options.salts : null;
  const nextSalt = () => {
    if (suppliedSalts && saltIndex < suppliedSalts.length) {
      return suppliedSalts[saltIndex++];
    }
    return crypto.randomBytes(16).toString('base64url');
  };

  const disclosures = [];
  let totalDecoys = 0;
  const subjectWithSd = events.map((ev, eventIndex) => {
    const out = {};
    const sdDigests = [];
    for (const [key, val] of Object.entries(ev)) {
      if (shouldMakeDisclosable(key, fieldFilter, discloseAll)) {
        const salt = nextSalt();
        const encoded = encodeDisclosure(salt, key, structuredClone(val));
        const digest = hashDisclosure(encoded);
        sdDigests.push(digest);
        disclosures.push({
          eventIndex,
          eventID: ev.eventID ?? null,
          claim: key,
          digest,
          encoded,
        });
      } else {
        setSafeProp(out, key, structuredClone(val));
      }
    }
    for (let d = 0; d < decoysPerEvent; d++) {
      const decoyBytes = crypto.randomBytes(32);
      sdDigests.push(crypto.createHash('sha256').update(decoyBytes).digest('base64url'));
      totalDecoys++;
    }
    if (sdDigests.length > 0) {
      sdDigests.sort();
      out._sd = sdDigests;
    }
    return out;
  });

  const contexts = [CREDENTIAL_CONTEXT, untpContext, [...epcisContexts][0]];
  if (prefixes.size) contexts.push(Object.fromEntries(prefixes));

  const dte = {
    '@context': contexts,
    type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
    id: options.id,
    issuer,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.validFrom !== undefined ? { validFrom: options.validFrom } : {}),
    ...(options.validUntil !== undefined ? { validUntil: options.validUntil } : {}),
    credentialSubject: subjectWithSd,
  };

  const header = {
    alg: 'EdDSA',
    typ: SD_JWT_TYPE,
    kid: verificationMethod,
  };
  const payload = {
    iss: issuer.id,
    jti: options.id,
    vct: VCT_UNTP_DTE,
    iat,
    ...(nbf !== undefined ? { nbf } : {}),
    ...(exp !== undefined ? { exp } : {}),
    _sd_alg: 'sha-256',
    dte,
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = encodedHeader + '.' + encodedPayload;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'ascii'), privateKey);
  const jws = signingInput + '.' + sig.toString('base64url');
  const compact = [jws, ...disclosures.map(d => d.encoded), ''].join('~');

  return {
    schema: SD_JWT_SCHEMA,
    format: 'rfc9901-compact',
    typ: SD_JWT_TYPE,
    alg: 'EdDSA',
    sdAlg: 'sha-256',
    kid: verificationMethod,
    id: options.id,
    issuer,
    created,
    ...(options.validFrom !== undefined ? { validFrom: options.validFrom } : {}),
    ...(options.validUntil !== undefined ? { validUntil: options.validUntil } : {}),
    compact,
    disclosures: disclosures.map(({ eventIndex, eventID, claim, digest, encoded }) => ({
      eventIndex, eventID, claim, digest, encoded,
    })),
    summary: {
      events: events.length,
      disclosableClaims: disclosures.length,
      decoys: totalDecoys,
    },
    limits: [...SD_JWT_LIMITS],
  };
}

function extractCompact(input) {
  if (typeof input === 'string') return input.trim();
  if (isPlainObject(input) && typeof input.compact === 'string') return input.compact.trim();
  throw new ProfileError('sdJwt', 'expected an RFC 9901 compact SD-JWT string or an epcis/sd-jwt/1.0 object', 'InvalidInput');
}

function splitCompact(compact) {
  check(typeof compact === 'string' && compact.length > 0 && compact.length <= MAX_COMPACT_BYTES,
    'sdJwt', 'SD-JWT compact string is empty or exceeds size limit', 'InvalidInput');
  const parts = compact.split('~');
  check(parts.length >= 2, 'sdJwt', 'SD-JWT must contain at least one "~" separator (RFC 9901 §4)', 'InvalidInput');
  const jws = parts[0];
  const kbJwt = parts[parts.length - 1];
  const rawDisclosures = parts.slice(1, -1);
  check(rawDisclosures.length <= MAX_DISCLOSURES, 'sdJwt', 'disclosure count exceeds limit', 'TooLarge');
  return { jws, rawDisclosures, kbJwt };
}

function mapDigestsToEvents(payload) {
  const byDigest = new Map();
  const subject = payload?.dte?.credentialSubject;
  if (Array.isArray(subject)) {
    subject.forEach((ev, idx) => {
      if (isPlainObject(ev) && Array.isArray(ev._sd)) {
        for (const d of ev._sd) {
          if (typeof d === 'string') byDigest.set(d, { eventIndex: idx, eventID: ev.eventID ?? null });
        }
      }
    });
  }
  return byDigest;
}

/**
 * Derive a selectively redacted SD-JWT presentation from an issued SD-JWT
 * without touching the issuer JWS signature or needing any private key.
 *
 * Options:
 *   reveal: array of claim selectors (e.g. ['readPoint', 'event[0].ilmd', '*'])
 *   hide:   array of claim selectors to redact (mutually exclusive with reveal)
 */
function sdDisclose(sdJwtInput, options = {}) {
  const compactIn = extractCompact(sdJwtInput);
  const { jws, rawDisclosures, kbJwt } = splitCompact(compactIn);
  check(kbJwt === '', 'sdJwt', 'key-binding JWT presentations cannot be re-redacted', 'InvalidInput');
  const jwsParts = jws.split('.');
  check(jwsParts.length === 3, 'sdJwt', 'malformed issuer JWS in SD-JWT', 'InvalidInput');
  const header = decodeStrictJsonSegment(jwsParts[0], 'header');
  check(isPlainObject(header), 'header', 'JWS header must be a JSON object', 'InvalidInput');
  check(header.alg === 'EdDSA', 'header.alg', `expected EdDSA, got ${String(header.alg)}`, 'InvalidInput');
  check(header.typ === SD_JWT_TYPE, 'header.typ', `expected ${SD_JWT_TYPE}, got ${String(header.typ)}`, 'InvalidInput');
  const payload = decodeStrictJsonSegment(jwsParts[1], 'payload');
  check(isPlainObject(payload), 'payload', 'JWS payload must be a JSON object', 'InvalidInput');
  const sigBytes = fromBase64Url(jwsParts[2], 'signature');
  check(sigBytes.length === 64, 'signature', 'expected a 64-byte Ed25519 signature in JWS', 'InvalidInput');

  const digestIndex = mapDigestsToEvents(payload);

  const hasReveal = Array.isArray(options.reveal);
  const hasHide = Array.isArray(options.hide);
  check(!(hasReveal && hasHide), 'reveal', 'supply either reveal or hide, not both', 'InvalidInput');
  check(hasReveal || hasHide, 'reveal', 'supply reveal (claims to keep) or hide (claims to redact)', 'InvalidInput');

  const selectors = new Set((hasReveal ? options.reveal : options.hide).map(s => String(s)));
  const matchesSelector = (claim, eventIndex, eventID) => {
    if (selectors.has('*')) return true;
    if (selectors.has(claim)) return true;
    if (selectors.has(`event[${eventIndex}].${claim}`)) return true;
    if (eventID && selectors.has(`${eventID}#${claim}`)) return true;
    if (selectors.has('*ext') && /^(ext|x_[a-zA-Z0-9_]{1,30}):/.test(claim)) return true;
    return false;
  };

  const kept = [];
  const disclosedClaims = [];
  const redactedClaims = [];
  for (const raw of rawDisclosures) {
    const decoded = decodeDisclosure(raw);
    check(!decoded.error, 'disclosure', decoded.error || 'invalid disclosure', 'InvalidInput');
    const loc = digestIndex.get(decoded.digest) || { eventIndex: null, eventID: null };
    const matched = matchesSelector(decoded.claimName, loc.eventIndex, loc.eventID);
    const keep = hasReveal ? matched : !matched;
    const item = { eventIndex: loc.eventIndex, eventID: loc.eventID, claim: decoded.claimName, digest: decoded.digest };
    if (keep) {
      kept.push(raw);
      disclosedClaims.push(item);
    } else {
      redactedClaims.push(item);
    }
  }

  const compactOut = [jws, ...kept, ''].join('~');
  return {
    schema: SD_JWT_SCHEMA,
    format: 'rfc9901-compact',
    typ: header.typ,
    alg: header.alg,
    sdAlg: payload._sd_alg || 'sha-256',
    kid: typeof header.kid === 'string' ? header.kid : null,
    id: payload.jti ?? payload.dte?.id ?? null,
    issuer: payload.dte?.issuer ?? null,
    compact: compactOut,
    disclosedClaims,
    redactedClaims,
    summary: {
      inputDisclosures: rawDisclosures.length,
      retainedCount: kept.length,
      redactedCount: redactedClaims.length,
    },
    limits: [...SD_JWT_LIMITS],
  };
}

function reconstructNode(node, byDigest, usedDigests, stats, path, err, depth = 0) {
  if (depth > 48) {
    err('DEPTH_EXCEEDED', path || 'payload', 'SD-JWT JSON nesting depth exceeded');
    return null;
  }
  if (Array.isArray(node)) {
    return node.map((item, idx) => reconstructNode(item, byDigest, usedDigests, stats, `${path}[${idx}]`, err, depth + 1));
  }
  if (!isPlainObject(node)) return node;
  const out = {};
  const sdList = node._sd;
  for (const k of Object.keys(node)) {
    if (PROTO_KEYS.has(k)) {
      err('FORBIDDEN_CLAIM_KEY', path ? `${path}.${k}` : k, `forbidden key "${k}" in SD-JWT object`);
      continue;
    }
    if (k === '_sd' || k === '_sd_alg') continue;
    setSafeProp(out, k, reconstructNode(node[k], byDigest, usedDigests, stats, path ? `${path}.${k}` : k, err, depth + 1));
  }
  if (sdList !== undefined) {
    if (!Array.isArray(sdList)) {
      err('INVALID_SD_ARRAY', `${path}._sd`, '_sd must be an array of digest strings');
      return out;
    }
    const seenLocal = new Set();
    for (let i = 0; i < sdList.length; i++) {
      const digest = sdList[i];
      if (typeof digest !== 'string' || !BASE64URL_RE.test(digest)) {
        err('INVALID_SD_DIGEST', `${path}._sd[${i}]`, 'each _sd entry must be a base64url digest string');
        continue;
      }
      if (seenLocal.has(digest)) {
        err('DUPLICATE_SD_DIGEST', `${path}._sd[${i}]`, 'duplicate digest inside _sd array');
        continue;
      }
      seenLocal.add(digest);
      const disc = byDigest.get(digest);
      if (disc) {
        if (usedDigests.has(digest)) {
          err('DUPLICATE_SD_DIGEST', `${path}._sd[${i}]`, 'same digest referenced multiple times in payload');
          continue;
        }
        usedDigests.add(digest);
        if (FORBIDDEN_CLAIM_NAMES.has(disc.claimName)) {
          err('FORBIDDEN_CLAIM_KEY', `${path}.${disc.claimName}`, `forbidden disclosed claim "${disc.claimName}"`);
          continue;
        }
        if (Object.hasOwn(out, disc.claimName)) {
          err('CLAIM_COLLISION', `${path}.${disc.claimName}`,
            `disclosed claim "${disc.claimName}" collides with an existing claim (RFC 9901 §7.1)`);
          continue;
        }
        setSafeProp(
          out,
          disc.claimName,
          reconstructNode(structuredClone(disc.claimValue), byDigest, usedDigests, stats, `${path}.${disc.claimName}`, err, depth + 1),
        );
        stats.disclosedCount++;
      } else {
        stats.redactedCount++;
      }
    }
  }
  return out;
}

function compareDisclosedAgainstSources(reconstructedDte, sources, err) {
  try {
    const byID = new Map();
    let sourceCount = 0;
    for (const doc of sources) {
      const list = validateDocument(doc, true);
      sourceCount += list.length;
      for (const ev of list) {
        if (!byID.has(ev.eventID)) byID.set(ev.eventID, []);
        byID.get(ev.eventID).push(ev);
      }
    }
    const events = Array.isArray(reconstructedDte?.credentialSubject) ? reconstructedDte.credentialSubject : [];
    let matchedEvents = 0;
    let mismatchedEvents = 0;
    let extraEvents = 0;
    let redactedFieldCount = 0;
    const redactedByEvent = [];

    for (const ev of events) {
      const candidates = byID.get(ev?.eventID) || [];
      if (!candidates.length) {
        extraEvents++;
        err('EVENT_EXTRA', 'credentialSubject', `event ${ev?.eventID ?? '(unnamed)'} is absent from source documents`);
        continue;
      }
      let matchIdx = -1;
      for (let ci = 0; ci < candidates.length; ci++) {
        const src = candidates[ci];
        const allDisclosedMatch = Object.entries(ev).every(([k, v]) => Object.hasOwn(src, k) && sameContent(src[k], v));
        if (allDisclosedMatch) {
          matchIdx = ci;
          break;
        }
      }
      if (matchIdx < 0) {
        mismatchedEvents++;
        err('EVENT_MODIFIED', 'credentialSubject', `disclosed fields of event ${ev?.eventID ?? '(unnamed)'} differ from source`);
      } else {
        const matched = candidates[matchIdx];
        candidates.splice(matchIdx, 1); // Consume matched source event so duplicates cannot double-match
        matchedEvents++;
        const missing = Object.keys(matched).filter(k => !Object.hasOwn(ev, k)).sort();
        if (missing.length) {
          redactedFieldCount += missing.length;
          redactedByEvent.push({ eventID: ev.eventID, redactedFields: missing });
        }
      }
    }
    return {
      sourceCount,
      matchedEvents,
      mismatchedEvents,
      extraEvents,
      omittedEvents: Math.max(0, sourceCount - matchedEvents),
      redactedFieldCount,
      redactedByEvent,
    };
  } catch (e) {
    err(e.code || 'SOURCE', e.path || 'documents', e.reason || e.message);
    return null;
  }
}

/**
 * Offline fail-closed RFC 9901 SD-JWT verification for EPCIS DTE credentials.
 */
function sdVerifyDte(sdJwtInput, options = {}) {
  const withKey = options.publicKey !== undefined || options.verifyKey !== undefined;
  const pubKey = withKey ? loadPublicKey(options.publicKey ?? options.verifyKey) : null;
  const { keyOwner } = options;
  check(withKey || keyOwner === undefined, 'keyOwner',
    'the owner of a key can only be stated together with the key (--verify-key)', 'InvalidInput');
  if (keyOwner !== undefined) checkAbsoluteUri(keyOwner, 'keyOwner');

  const checkedAt = options.at === undefined ? new Date().toISOString() : options.at;
  const nowMicros = moment(checkedAt, 'at');
  const nowSec = Number(nowMicros / 1000000n);

  const errors = [];
  const warnings = [];
  const alerts = [];
  const notices = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  const warn = (code, path, message) => warnings.push({ code, path, message });

  let compact;
  try {
    compact = extractCompact(sdJwtInput);
  } catch (e) {
    err(e.code || 'INVALID_SD_JWT', 'sdJwt', e.reason || e.message);
    const allAlerts = alertsFrom(errors, alerts);
    return {
      schema: SD_JWT_VERIFY_SCHEMA,
      valid: false, ok: false, authenticated: false, reviewRequired: true,
      signature: 'invalid', validity: { status: 'not-understood', checkedAt },
      signer: 'not-established', keyOwner: keyOwner ?? null, content: 'not-checked',
      disclosedCount: 0, redactedCount: 0, reconstructed: null,
      errors, warnings, alerts: allAlerts, notices, limits: [...SD_JWT_LIMITS],
    };
  }

  let parts;
  try {
    parts = splitCompact(compact);
  } catch (e) {
    err(e.code || 'INVALID_SD_JWT', 'sdJwt', e.reason || e.message);
    const allAlerts = alertsFrom(errors, alerts);
    return {
      schema: SD_JWT_VERIFY_SCHEMA,
      valid: false, ok: false, authenticated: false, reviewRequired: true,
      signature: 'invalid', validity: { status: 'not-understood', checkedAt },
      signer: 'not-established', keyOwner: keyOwner ?? null, content: 'not-checked',
      disclosedCount: 0, redactedCount: 0, reconstructed: null,
      errors, warnings, alerts: allAlerts, notices, limits: [...SD_JWT_LIMITS],
    };
  }

  if (parts.kbJwt !== '') {
    err('UNSUPPORTED_KB_JWT', 'sdJwt', 'key-binding JWT (kb+jwt) verification is not supported offline');
  }

  const jwsParts = parts.jws.split('.');
  let header = null;
  let payload = null;
  let sigBytes = null;
  if (jwsParts.length !== 3) {
    err('INVALID_JWS', 'jws', 'issuer JWS must have exactly 3 dot-separated base64url segments');
  } else {
    try {
      header = decodeStrictJsonSegment(jwsParts[0], 'header');
      if (!isPlainObject(header)) err('INVALID_HEADER', 'header', 'JWS header must be a JSON object');
    } catch (e) {
      err('INVALID_HEADER', 'header', e.reason || e.message);
    }
    try {
      payload = decodeStrictJsonSegment(jwsParts[1], 'payload');
      if (!isPlainObject(payload)) err('INVALID_PAYLOAD', 'payload', 'JWS payload must be a JSON object');
    } catch (e) {
      err('INVALID_PAYLOAD', 'payload', e.reason || e.message);
    }
    try {
      sigBytes = fromBase64Url(jwsParts[2], 'signature');
      if (sigBytes.length !== 64) {
        err('INVALID_SIGNATURE', 'signature', 'expected a 64-byte Ed25519 signature');
        sigBytes = null;
      }
    } catch (e) {
      err('INVALID_SIGNATURE', 'signature', e.reason || e.message);
    }
  }

  if (header) {
    if (header.alg !== 'EdDSA') {
      err('UNSUPPORTED_ALG', 'header.alg', `expected EdDSA, got ${String(header.alg)}`);
    }
    if (header.typ !== SD_JWT_TYPE) {
      err('INVALID_TYP', 'header.typ', `expected ${SD_JWT_TYPE}, got ${String(header.typ)}`);
    }
    if (header.crit !== undefined) {
      err('UNSUPPORTED_CRIT', 'header.crit', 'critical JWS header extensions (crit) are not supported offline');
    }
    if (typeof header.kid !== 'string' || !header.kid || !URL.canParse(header.kid)) {
      err('INVALID_VERIFICATION_METHOD', 'header.kid', 'header.kid must be an absolute URI');
    } else {
      try { uri(header.kid, 'header.kid'); }
      catch { err('INVALID_VERIFICATION_METHOD', 'header.kid', 'header.kid must be an absolute URI'); }
      if (pubKey && header.kid.startsWith('did:key:')) {
        const mk = multikeyOf(pubKey);
        if (!['did:key:' + mk, 'did:key:' + mk + '#' + mk].includes(header.kid)) {
          err('VERIFICATION_METHOD_KEY_MISMATCH', 'header.kid', 'header.kid names a different did:key than supplied verifyKey');
        }
      }
    }
    if (options.expectedVerificationMethod !== undefined && header.kid !== options.expectedVerificationMethod) {
      err('VERIFICATION_METHOD_MISMATCH', 'header.kid', `expected verificationMethod ${options.expectedVerificationMethod}`);
    }
  }

  // Verify JWS signature
  let signature = 'not-checked';
  if (withKey) {
    if (sigBytes && header?.alg === 'EdDSA' && jwsParts.length === 3) {
      const signingInput = jwsParts[0] + '.' + jwsParts[1];
      const okSig = crypto.verify(null, Buffer.from(signingInput, 'ascii'), pubKey, sigBytes);
      if (okSig) signature = 'verified';
      else {
        signature = 'invalid';
        err('INVALID_SIGNATURE', 'signature', 'Ed25519 signature does not match header and payload');
      }
    } else {
      signature = 'invalid';
    }
  } else {
    warn('PROOF_NOT_VERIFIED', 'signature', 'SD-JWT signature was not checked; supply --verify-key');
    alerts.push(entry('SIGNATURE_NOT_CHECKED', 'SD-JWT signature is present and was not checked; check it with --verify-key'));
  }

  // Enforce vct and _sd_alg
  if (payload) {
    if (payload.vct !== VCT_UNTP_DTE) {
      err('INVALID_VCT', 'vct', `expected vct ${VCT_UNTP_DTE}, got ${String(payload.vct)}`);
    }
    if (payload._sd_alg !== undefined && payload._sd_alg !== 'sha-256') {
      err('UNSUPPORTED_SD_ALG', '_sd_alg', `only sha-256 is supported, got ${String(payload._sd_alg)}`);
    }
  }

  const byDigest = new Map();
  const seenRaw = new Set();
  for (let i = 0; i < parts.rawDisclosures.length; i++) {
    const raw = parts.rawDisclosures[i];
    if (seenRaw.has(raw)) {
      err('DUPLICATE_DISCLOSURE', `disclosures[${i}]`, 'duplicate disclosure entry in SD-JWT');
      continue;
    }
    seenRaw.add(raw);
    const decoded = decodeDisclosure(raw);
    if (decoded.error) {
      err('INVALID_DISCLOSURE', `disclosures[${i}]`, decoded.error);
      continue;
    }
    if (byDigest.has(decoded.digest)) {
      err('DUPLICATE_DISCLOSURE', `disclosures[${i}]`, 'duplicate disclosure digest');
      continue;
    }
    byDigest.set(decoded.digest, decoded);
  }

  // Reconstruct payload and reject unused disclosures (fail-closed)
  const usedDigests = new Set();
  const stats = { disclosedCount: 0, redactedCount: 0 };
  let reconstructed = null;
  if (payload) {
    reconstructed = reconstructNode(payload, byDigest, usedDigests, stats, '', err);
    for (const [digest, disc] of byDigest) {
      if (!usedDigests.has(digest)) {
        err('UNUSED_DISCLOSURE', 'disclosures', `disclosure for claim "${disc.claimName}" does not match any _sd digest in the signed payload`);
      }
    }
  }

  // Validity window check (both JWT nbf/exp/iat and DTE validFrom/validUntil)
  let validityStatus = 'not-stated';
  const dte = reconstructed?.dte;
  const validFrom = dte?.validFrom ?? null;
  const validUntil = dte?.validUntil ?? null;
  const checks = [];
  if (payload?.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) {
      validityStatus = 'not-understood';
      err('INVALID_NBF', 'nbf', 'nbf must be a finite epoch number');
    } else {
      checks.push('nbf');
      if (nowSec < payload.nbf) {
        validityStatus = 'not-yet-valid';
        err('NOT_YET_VALID', 'nbf', `token not valid before ${new Date(payload.nbf * 1000).toISOString()}`);
      }
    }
  }
  if (payload?.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      validityStatus = 'not-understood';
      err('INVALID_EXP', 'exp', 'exp must be a finite epoch number');
    } else {
      checks.push('exp');
      if (nowSec >= payload.exp) {
        validityStatus = 'expired';
        err('EXPIRED', 'exp', `token expired at ${new Date(payload.exp * 1000).toISOString()}`);
      }
    }
  }
  if (payload?.iat !== undefined) {
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) {
      err('INVALID_IAT', 'iat', 'iat must be a finite epoch number');
    } else if (payload.iat > nowSec + CLOCK_SKEW_SECONDS) {
      err('PROOF_FROM_FUTURE', 'iat', `token issued at ${new Date(payload.iat * 1000).toISOString()}, more than ${CLOCK_SKEW_SECONDS}s after ${checkedAt}`);
    }
  }
  if (validFrom !== null) {
    try {
      const m = moment(validFrom, 'dte.validFrom');
      checks.push('validFrom');
      if (nowMicros < m) {
        validityStatus = 'not-yet-valid';
        err('NOT_YET_VALID', 'dte.validFrom', `valid from ${validFrom}, checked at ${checkedAt}`);
      }
    } catch {
      validityStatus = 'not-understood';
      err('VALID_FROM', 'dte.validFrom', 'invalid validFrom timestamp');
    }
  }
  if (validUntil !== null) {
    try {
      const m = moment(validUntil, 'dte.validUntil');
      checks.push('validUntil');
      if (nowMicros >= m) {
        validityStatus = 'expired';
        err('EXPIRED', 'dte.validUntil', `valid until ${validUntil}, checked at ${checkedAt}`);
      }
    } catch {
      validityStatus = 'not-understood';
      err('VALID_UNTIL', 'dte.validUntil', 'invalid validUntil timestamp');
    }
  }
  if (validityStatus === 'not-stated' && checks.length > 0) validityStatus = 'current';
  const validity = { status: validityStatus, validFrom, validUntil, checkedAt };

  // Strictly validate reconstructed DTE structure & pinned @context (fail-closed!)
  let statusOpen = false;
  if (!isPlainObject(dte)) {
    err('INVALID_DTE', 'dte', 'SD-JWT payload must contain a dte object');
  } else {
    if (!Array.isArray(dte.type) || !dte.type.includes('DigitalTraceabilityEvent') || !dte.type.includes('VerifiableCredential')) {
      err('TYPE', 'dte.type', 'expected DigitalTraceabilityEvent and VerifiableCredential types');
    }
    const issClaim = payload?.iss;
    const dteIss = dte.issuer?.id;
    if (typeof issClaim !== 'string' || typeof dteIss !== 'string' || issClaim !== dteIss) {
      err('ISSUER_MISMATCH', 'iss', 'JWT iss claim must match dte.issuer.id');
    }
    let ctxInfo = null;
    try {
      ctxInfo = credentialContext(dte);
    } catch (e) {
      err('CONTEXT', e.path ? `dte.${e.path}` : 'dte.@context', e.reason || e.message);
    }
    if (dte.credentialStatus !== undefined && dte.credentialStatus !== null) {
      statusOpen = true;
      alerts.push(entry('CREDENTIAL_STATUS_NOT_CHECKED',
        'the issuer can revoke or suspend this credential at dte.credentialStatus, and this offline tool does not fetch revocation lists'));
    }
    if (!Array.isArray(dte.credentialSubject) || dte.credentialSubject.length === 0) {
      err('SUBJECT', 'dte.credentialSubject', 'dte.credentialSubject must be a non-empty event array');
    } else if (ctxInfo) {
      // If no claims are redacted, validate every event fully; if claims are redacted,
      // still verify every event carries valid core structural event fields.
      dte.credentialSubject.forEach((ev, idx) => {
        if (stats.redactedCount === 0) {
          try {
            validateEvent(ev, ctxInfo.ext, `dte.credentialSubject[${idx}]`);
          } catch (e) {
            err(e.code || 'EPCIS_PROFILE', e.path || `dte.credentialSubject[${idx}]`, e.reason || e.message);
          }
        } else if (!isPlainObject(ev) || typeof ev.type !== 'string' || typeof ev.eventID !== 'string') {
          err('EPCIS_PROFILE', `dte.credentialSubject[${idx}]`, 'reconstructed event must carry valid type and eventID');
        }
      });
    }
  }

  // Signer binding (matching signing.cjs assessTrust)
  let signer = 'not-stated-by-caller';
  if (keyOwner !== undefined) {
    const issuerId = payload?.iss ?? dte?.issuer?.id ?? null;
    const kid = header?.kid ?? null;
    const belongs = kid !== null && (partyOf(kid) === partyOf(keyOwner) ||
      (kid.startsWith('did:key:') && !keyOwner.startsWith('did:key:')));
    if (issuerId !== keyOwner) {
      signer = 'differs-from-issuer';
      err('SIGNER_NOT_ISSUER', 'iss', `the key belongs to ${keyOwner}, the issuer is ${issuerId ?? 'missing'}`);
    } else if (!belongs) {
      signer = 'differs-from-issuer';
      err('SIGNER_NOT_ISSUER', 'header.kid', `the JWS kid names a key of ${kid ? partyOf(kid) : 'unknown'}, not of ${keyOwner}`);
    } else {
      signer = signature === 'verified' ? 'matches-issuer' : 'not-established';
    }
  } else if (signature === 'verified') {
    alerts.push(entry('KEY_OWNER_NOT_STATED', 'the SD-JWT signature matches the supplied key, but nobody has said whose key it is; state it with --key-owner <issuer id>'));
  }

  if (signature === 'verified' && validityStatus === 'not-stated') {
    notices.push(entry('VALIDITY_NOT_STATED', 'the SD-JWT states no period of validity, so its age was not judged'));
  }
  if (stats.redactedCount > 0) {
    notices.push(entry('FIELDS_REDACTED', `${stats.redactedCount} signed digest(s) were not disclosed (including any decoys)`, { count: stats.redactedCount }));
  }

  // Optional source document comparison
  const sources = options.documents ?? options.sourceDocuments;
  let comparison;
  if (sources !== undefined && dte) {
    comparison = compareDisclosedAgainstSources(dte, sources, err);
  }
  const content = comparison === undefined ? 'not-checked'
    : (comparison === null || comparison.mismatchedEvents || comparison.extraEvents) ? 'differs'
    : (comparison.omittedEvents || comparison.redactedFieldCount) ? 'partial'
    : 'matches';
  if (content === 'partial' && comparison) {
    notices.push(entry('SELECTIVE_SUBSET', 'verified disclosed subset matches source documents with redacted fields or omitted events',
      { redactedFieldCount: comparison.redactedFieldCount, omittedEvents: comparison.omittedEvents }));
  }

  const valid = errors.length === 0;
  const authenticated = valid && signature === 'verified' && !statusOpen &&
    ['current', 'not-stated'].includes(validityStatus) &&
    signer === 'matches-issuer';
  const allAlerts = alertsFrom(errors, alerts);

  return {
    schema: SD_JWT_VERIFY_SCHEMA,
    valid,
    ok: valid,
    authenticated,
    reviewRequired: allAlerts.length > 0,
    signature,
    validity,
    signer,
    keyOwner: keyOwner ?? null,
    content,
    kid: header?.kid ?? null,
    issuer: dte?.issuer ?? null,
    id: dte?.id ?? payload?.jti ?? null,
    disclosedCount: stats.disclosedCount,
    redactedCount: stats.redactedCount,
    reconstructed: valid ? dte : null,
    ...(comparison ? { sourceComparison: comparison } : {}),
    errors,
    warnings,
    alerts: allAlerts,
    notices,
    limits: [...SD_JWT_LIMITS],
  };
}

module.exports = {
  SD_JWT_TYPE,
  SD_JWT_SCHEMA,
  SD_JWT_VERIFY_SCHEMA,
  VCT_UNTP_DTE,
  DEFAULT_DISCLOSABLE_EVENT_FIELDS,
  SD_JWT_LIMITS,
  encodeDisclosure,
  hashDisclosure,
  decodeDisclosure,
  sdSignDte,
  sdDisclose,
  sdVerifyDte,
};
