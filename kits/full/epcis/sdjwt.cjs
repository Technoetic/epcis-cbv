'use strict';

// Offline RFC 9901 SD-JWT selective disclosure for UNTP DTE / EPCIS 2.0 events.
// Node's own node:crypto (Ed25519 EdDSA, SHA-256, base64url), no npm dependency.
//
// Scope & honest boundaries:
// - The issuer signs a salted SHA-256 digest of each field that may be hidden
//   later, so whoever passes the file on can leave fields out and the signature
//   still holds.
// - The credential inside is the one that dte wrap makes, and dte verify judges
//   its form, its events, its period and its status. So the two pairs of
//   commands cannot disagree.
// - No DID document, remote context, or revocation list is fetched.
// - W3C Data Integrity BBS Cryptosuites (vc-di-bbs / unlinkable multi-show proofs)
//   are out of scope: two presentations derived from the same SD-JWT share the same
//   issuer JWS signature and are therefore linkable by a verifier holding both.

const crypto = require('node:crypto');
const { check, ProfileError, uri, expand } = require('./profile.cjs');
const { describe } = require('./identity.cjs');
const { validateDocument, validateEvent, SCHEMES } = require('./validate.cjs');
const { parseJSON, MAX_RECEIPT_BYTES } = require('./input.cjs');
const { wrapDte, verifyDte, credentialContext, canonicalJson } = require('./dte.cjs');
const { loadPrivateKey, loadPublicKey, moment, entry, alertsFrom, multikeyOf } = require('./signing.cjs');

const SD_JWT_TYPE = 'epcis-dte+sd-jwt';
const SD_JWT_SCHEMA = 'epcis/sd-jwt/1.0';
const SD_JWT_VERIFY_SCHEMA = 'epcis/sd-jwt-verification/1.0';
const VCT_UNTP_DTE = 'https://vocabulary.uncefact.org/untp/DigitalTraceabilityEvent';
const CLOCK_SKEW_SECONDS = 300;
// What sd-sign writes, the other two commands have to read. The file of sd-sign
// has at most MAX_RECEIPT_BYTES, and the token is a part of it.
const MAX_COMPACT_BYTES = MAX_RECEIPT_BYTES;
const MAX_DISCLOSURES = 100000;
// The last second that a JavaScript date can hold.
const LAST_SECOND = 8.64e12;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_CLAIM_NAMES = new Set(['_sd', '...', '__proto__', 'constructor', 'prototype']);
// The names that sd-verify reads in its own way or refuses, at any depth.
const RESERVED_KEY = /"(_sd|_sd_alg|\.\.\.|__proto__|constructor|prototype)":/;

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
// structurally identifiable even when sensitive fields are redacted. An event
// without its error declaration would say the opposite: that it holds.
const STRUCTURAL_EVENT_FIELDS = new Set([
  'type', 'eventID', 'eventTime', 'eventTimeZoneOffset', 'action', 'errorDeclaration',
]);
const ALWAYS_SHOWN = [...STRUCTURAL_EVENT_FIELDS].join(', ');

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

function encodeArrayDisclosure(salt, claimValue) {
  check(typeof salt === 'string' && salt.length >= 16, 'salt', 'disclosure salt must be at least 16 characters', 'InvalidInput');
  check(claimValue !== undefined, 'claimValue', 'disclosable array element value cannot be undefined', 'InvalidInput');
  return toBase64Url(JSON.stringify([salt, claimValue]));
}

function computeSdHash(compactWithoutKb) {
  check(typeof compactWithoutKb === 'string' && compactWithoutKb.endsWith('~'),
    'sdJwt', 'SD-JWT input for sd_hash must end with "~" (RFC 9901 §4.3.1)', 'InvalidInput');
  return crypto.createHash('sha256').update(compactWithoutKb, 'ascii').digest('base64url');
}

function publicKeyToEd25519Jwk(key) {
  const pub = loadPublicKey(key);
  const jwk = pub.export({ format: 'jwk' });
  check(jwk && jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && typeof jwk.x === 'string',
    'holderKey', 'expected an Ed25519 public key for cnf.jwk', 'InvalidInput');
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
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
  if (Array.isArray(parsed) && parsed.length === 2) {
    const [salt, claimValue] = parsed;
    if (typeof salt !== 'string' || salt.length === 0) {
      return { error: 'array disclosure salt must be a non-empty string' };
    }
    return { isArrayElement: true, salt, claimName: null, claimValue, digest: hashDisclosure(encoded), encoded };
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) {
    return { error: 'RFC 9901 disclosure must be a 3-element object array [salt, claim_name, claim_value] or 2-element array element [salt, value]' };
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
  return { isArrayElement: false, salt, claimName, claimValue, digest: hashDisclosure(encoded), encoded };
}

function checkAbsoluteUri(value, field) {
  check(typeof value === 'string' && value.length > 0 && URL.canParse(value),
    field, 'expected an absolute URI', 'InvalidInput');
  uri(value, field);
}

function partyOf(id) {
  return id.split(id.startsWith('did:') ? /[/?#]/ : '#', 1)[0];
}

// For messages. A value in the file of somebody else can be anything, and an
// object with a toString of its own cannot be made into text.
const said = value => String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 100);
const idOf = ev => (typeof ev?.eventID === 'string' ? ev.eventID : null);

function instantToEpochSeconds(isoString, field, { ceil = false } = {}) {
  const micros = moment(isoString, field);
  if (ceil) {
    return Number((micros + 999999n) / 1000000n);
  }
  return Number(micros / 1000000n);
}

// * is every field, and *ext every field of one's own. Those have a colon in
// their name, whatever the prefix.
const namesField = (name, field) => name === field || name === '*' || (name === '*ext' && field.includes(':'));

/**
 * Sign EPCIS documents as an RFC 9901 SD-JWT (`epcis-dte+sd-jwt`) using Ed25519.
 * Every selected event field (plus every extension field by default) becomes
 * an RFC 9901 salted SHA-256 disclosure whose digest is placed in that event's `_sd`.
 *
 * Returns { file, alerts, reviewRequired }. The alerts are for the signer and do
 * not go into the file.
 */
function issueSdJwt(documents, options = {}) {
  const privateKey = loadPrivateKey(options.privateKey ?? options.signKey);
  const verificationMethod = options.verificationMethod;
  checkAbsoluteUri(verificationMethod, 'verificationMethod');

  const asked = options.discloseFields ?? [];
  check(Array.isArray(asked), 'discloseFields', 'expected a list of field names', 'InvalidInput');
  for (const f of asked) {
    check(typeof f === 'string' && f.length > 0 && !FORBIDDEN_CLAIM_NAMES.has(f),
      'discloseFields', 'expected valid non-forbidden field names', 'InvalidInput');
    check(!STRUCTURAL_EVENT_FIELDS.has(f), 'discloseFields', f + ' can never be hidden, so it cannot be made so. These fields are always signed in the clear: ' + ALWAYS_SHOWN, 'InvalidInput');
  }
  const askedArrays = options.discloseArrayFields ?? [];
  check(Array.isArray(askedArrays), 'discloseArrayFields', 'expected a list of array field names', 'InvalidInput');
  for (const f of askedArrays) {
    check(typeof f === 'string' && f.length > 0 && !FORBIDDEN_CLAIM_NAMES.has(f) && f !== '*' && f !== '*ext',
      'discloseArrayFields', 'expected concrete array field names (such as epcList or quantityList)', 'InvalidInput');
    check(!STRUCTURAL_EVENT_FIELDS.has(f), 'discloseArrayFields', f + ' can never be hidden', 'InvalidInput');
    check(!asked.includes(f), 'discloseArrayFields', `${f} cannot be named in both --disclose-field and --disclose-array-field`, 'Conflict');
  }
  const arraySet = new Set(askedArrays);
  const names = options.discloseAll === true ? ['*'] : asked.length ? asked : [...DEFAULT_DISCLOSABLE_EVENT_FIELDS, '*ext'];
  const canBeHidden = key => !STRUCTURAL_EVENT_FIELDS.has(key) && !arraySet.has(key) && names.some(name => namesField(name, key));
  const holderJwk = options.holderPublicKey !== undefined ? publicKeyToEd25519Jwk(options.holderPublicKey) : undefined;

  const decoysPerEvent = options.decoys === undefined ? 0 : Number(options.decoys);
  check(Number.isSafeInteger(decoysPerEvent) && decoysPerEvent >= 0 && decoysPerEvent <= 16,
    'decoys', 'expected an integer between 0 and 16', 'InvalidInput');

  const { credentialSubject: events, ...credential } = wrapDte(documents, {
    id: options.id, issuer: options.issuer, issuerName: options.issuerName, name: options.name,
    validFrom: options.validFrom, validUntil: options.validUntil, untpContext: options.untpContext,
    ...(options.credentialStatus !== undefined ? { credentialStatus: options.credentialStatus } : {}),
  });
  events.forEach((ev, i) => {
    const name = RESERVED_KEY.exec(JSON.stringify(ev))?.[1];
    check(name === undefined, `credentialSubject[${i}]`, 'a name inside a field of your own is ' + name + ', and an SD-JWT cannot hold it, because the format or this tool keeps it for itself. Rename it', 'Unsupported');
  });

  const created = options.created === undefined
    ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    : options.created;
  const iat = instantToEpochSeconds(created, 'created');
  const nbf = options.validFrom === undefined ? undefined : instantToEpochSeconds(options.validFrom, 'validFrom');
  const exp = options.validUntil === undefined ? undefined : instantToEpochSeconds(options.validUntil, 'validUntil', { ceil: true });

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
      if (arraySet.has(key) && Array.isArray(val)) {
        const elems = val.map((elem, arrayIndex) => {
          const encoded = encodeArrayDisclosure(nextSalt(), elem);
          const digest = hashDisclosure(encoded);
          disclosures.push({ eventIndex, eventID: ev.eventID ?? null, claim: `${key}[${arrayIndex}]`, arrayField: key, arrayIndex, isArrayElement: true, digest, encoded });
          return { '...': digest };
        });
        setSafeProp(out, key, elems);
      } else if (canBeHidden(key)) {
        const encoded = encodeDisclosure(nextSalt(), key, val);
        const digest = hashDisclosure(encoded);
        sdDigests.push(digest);
        disclosures.push({ eventIndex, eventID: ev.eventID ?? null, claim: key, digest, encoded });
      } else {
        setSafeProp(out, key, val);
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
  check(disclosures.length <= MAX_DISCLOSURES, 'discloseFields', disclosures.length + ' fields that can be hidden, sd-verify reads up to ' + MAX_DISCLOSURES +
    '. Name fewer of them with --disclose-field, or use fewer documents at a time', 'TooLarge');

  const header = {
    alg: 'EdDSA',
    typ: SD_JWT_TYPE,
    kid: verificationMethod,
  };
  const payload = {
    iss: credential.issuer.id,
    jti: credential.id,
    vct: VCT_UNTP_DTE,
    iat,
    ...(nbf !== undefined ? { nbf } : {}),
    ...(exp !== undefined ? { exp } : {}),
    ...(holderJwk !== undefined ? { cnf: { jwk: holderJwk } } : {}),
    _sd_alg: 'sha-256',
    dte: { ...credential, credentialSubject: subjectWithSd },
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signingInput = encodedHeader + '.' + encodedPayload;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'ascii'), privateKey);
  const jws = signingInput + '.' + sig.toString('base64url');
  const compact = [jws, ...disclosures.map(d => d.encoded), ''].join('~');

  // Never hand out what sd-verify refuses. A period that has run out can be
  // meant that way, so the signer is told, as with dte wrap. One that starts
  // later needs no word.
  const { errors } = sdVerifyDte(compact, { publicKey: crypto.createPublicKey(privateKey), documents, ...(options.credentialStatus !== undefined ? { statusChecked: true } : {}) });
  const refused = errors.find(e => !['EXPIRED', 'NOT_YET_VALID', 'PROOF_FROM_FUTURE'].includes(e.code));
  if (refused) throw new ProfileError(refused.path, refused.message + '. sd-verify refuses such an SD-JWT, so none was made');
  const alerts = alertsFrom(errors.filter(e => e.code !== 'NOT_YET_VALID'));
  const idle = [...new Set(asked)].filter(name => !events.some(ev => Object.keys(ev).some(key => namesField(name, key))));
  const idleArrays = [...new Set(askedArrays)].filter(name => !events.some(ev => Array.isArray(ev[name]) && ev[name].length > 0));
  if (idle.length || idleArrays.length) {
    alerts.push(entry('FIELD_IN_NO_EVENT', 'no event has these fields, so there is nothing of them to hide later. Check the spelling and the case',
      { count: idle.length + idleArrays.length, examples: [...idle, ...idleArrays].slice(0, 5) }));
  }

  const file = {
    schema: SD_JWT_SCHEMA,
    format: 'rfc9901-compact',
    typ: SD_JWT_TYPE,
    alg: 'EdDSA',
    sdAlg: 'sha-256',
    kid: verificationMethod,
    id: credential.id,
    issuer: credential.issuer,
    created,
    ...(holderJwk !== undefined ? { holderJwk } : {}),
    ...(options.validFrom !== undefined ? { validFrom: options.validFrom } : {}),
    ...(options.validUntil !== undefined ? { validUntil: options.validUntil } : {}),
    compact,
    disclosures,
    summary: {
      events: events.length,
      disclosableClaims: disclosures.length,
      decoys: totalDecoys,
    },
    limits: [...SD_JWT_LIMITS],
  };
  return { file, alerts, reviewRequired: alerts.length > 0 };
}

/** The file of issueSdJwt alone. */
const sdSignDte = (documents, options) => issueSdJwt(documents, options).file;

function extractCompact(input) {
  if (typeof input === 'string') return input.trim();
  if (isPlainObject(input) && typeof input.compact === 'string') return input.compact.trim();
  throw new ProfileError('sdJwt', 'expected an RFC 9901 compact SD-JWT string or an epcis/sd-jwt/1.0 object', 'InvalidInput');
}

function splitCompact(compact) {
  check(compact.length > 0, 'sdJwt', 'SD-JWT compact string is empty', 'InvalidInput');
  check(compact.length <= MAX_COMPACT_BYTES, 'sdJwt', 'SD-JWT compact string exceeds size limit', 'TooLarge');
  const parts = compact.split('~');
  check(parts.length >= 2, 'sdJwt', 'SD-JWT must contain at least one "~" separator (RFC 9901 §4)', 'InvalidInput');
  const jws = parts[0];
  const kbJwt = parts[parts.length - 1];
  const rawDisclosures = parts.slice(1, -1);
  check(rawDisclosures.length <= MAX_DISCLOSURES, 'sdJwt', 'disclosure count exceeds limit', 'TooLarge');
  return { jws, rawDisclosures, kbJwt };
}

// Puts every disclosed field or array element where its digest stands, as RFC 9901 section 7.1
// describes. places has one entry for each digest: the object/array it stands in, the
// number of the event around it, and the disclosure that it lies inside of.
function restore(payload, byDigest, err) {
  const places = new Map();
  const visit = (node, path, event, inside, depth) => {
    if (depth > 48) {
      err('DEPTH_EXCEEDED', path || 'payload', 'SD-JWT JSON nesting depth exceeded');
      return null;
    }
    if (Array.isArray(node)) {
      const outArr = [];
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        const elemPath = `${path}[${i}]`;
        if (isPlainObject(item) && Object.hasOwn(item, '...')) {
          const keys = Object.keys(item);
          const digest = item['...'];
          if (keys.length !== 1 || typeof digest !== 'string' || !BASE64URL_RE.test(digest)) {
            err('INVALID_ARRAY_DISCLOSURE', elemPath, 'array element placeholder must be {"...": "<base64url-digest>"} with no sibling keys (RFC 9901 §4.2.4)');
            continue;
          }
          if (places.has(digest)) {
            err('DUPLICATE_SD_DIGEST', elemPath, 'the same digest stands in the payload more than once');
            continue;
          }
          const found = byDigest.get(digest);
          const fieldName = path.split('.').at(-1) || '';
          places.set(digest, { path, arrayField: fieldName, arrayIndex: i, event, inside, isArrayElement: true, disclosed: found !== undefined });
          if (!found) continue;
          if (!found.isArrayElement) {
            err('INVALID_ARRAY_DISCLOSURE', elemPath, 'array placeholder "..." cannot reference a 3-element object disclosure (RFC 9901 §7.1)');
            continue;
          }
          outArr.push(visit(structuredClone(found.claimValue), elemPath, path === 'dte.credentialSubject' ? i : event, digest, depth + 1));
        } else {
          outArr.push(visit(item, elemPath, path === 'dte.credentialSubject' ? i : event, inside, depth + 1));
        }
      }
      return outArr;
    }
    if (!isPlainObject(node)) return node;
    const at = key => (path ? `${path}.${key}` : key);
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '_sd' || (key === '_sd_alg' && !path)) continue;
      if (key === '...') {
        err('INVALID_ARRAY_DISCLOSURE', path, '"..." is only valid inside a JSON array element placeholder (RFC 9901 §4.2.4)');
      } else if (key === '_sd_alg' || PROTO_KEYS.has(key)) {
        err('FORBIDDEN_CLAIM_KEY', at(key), `forbidden key "${key}" in SD-JWT object`);
      } else {
        setSafeProp(out, key, visit(value, at(key), event, inside, depth + 1));
      }
    }
    if (node._sd === undefined) return out;
    if (!Array.isArray(node._sd)) {
      err('INVALID_SD_ARRAY', at('_sd'), '_sd must be an array of digest strings');
      return out;
    }
    node._sd.forEach((digest, i) => {
      const where = `${at('_sd')}[${i}]`;
      if (typeof digest !== 'string' || !BASE64URL_RE.test(digest)) {
        err('INVALID_SD_DIGEST', where, 'each _sd entry must be a base64url digest string');
        return;
      }
      if (places.has(digest)) {
        err('DUPLICATE_SD_DIGEST', where, 'the same digest stands in the payload more than once');
        return;
      }
      const found = byDigest.get(digest);
      places.set(digest, { path, event, inside, isArrayElement: false, disclosed: found !== undefined });
      if (!found) return;
      if (found.isArrayElement) {
        err('INVALID_DISCLOSURE', where, 'object _sd array cannot reference a 2-element array disclosure (RFC 9901 §7.1)');
        return;
      }
      if (Object.hasOwn(out, found.claimName)) {
        err('CLAIM_COLLISION', at(found.claimName),
          `disclosed claim "${found.claimName}" collides with an existing claim (RFC 9901 §7.1)`);
        return;
      }
      setSafeProp(out, found.claimName, visit(structuredClone(found.claimValue), at(found.claimName), event, digest, depth + 1));
    });
    return out;
  };
  return { claims: visit(payload, '', undefined, undefined, 0), places };
}

// What names a thing or a place, also with a prefix of the document. Terms are in
// every file: those of GS1, and those of one's own in a field that holds a term.
const TERM_FIELDS = ['bizStep', 'disposition', 'persistentDisposition'];
const VOCABULARY = /^(?:https?:\/\/(?:ref\.gs1\.org\/(?:cbv|voc)|(?:www\.)?gs1\.org\/voc)\/|urn:epcglobal:cbv:(?:bizstep|disp|btt|sdt|er|comp):)/i;
const identifiersIn = (claim, value, prefixes) => (TERM_FIELDS.includes(claim) ? [] : [...JSON.stringify(value).matchAll(/(?<!"(?:@?type|exception|component)":)"(([^"\s:]+):[^"\s]+)"(?!:)/g)]
  .filter(m => SCHEMES.test(m[2]) || Object.hasOwn(prefixes, m[2])).map(m => expand(m[1], prefixes)).filter(id => !VOCABULARY.test(id)).map(id => describe(id)));

// The Event Hash ID of CBV 2.0 covers every field but these.
const EVENT_HASH = /^ni:\/\/\/sha-256;/i, NOT_HASHED = ['recordTime', 'certificationInfo', 'rdfs:comment'];

/**
 * Derive a selectively redacted SD-JWT presentation from an issued SD-JWT
 * without touching the issuer JWS signature or needing any private key.
 *
 * Options:
 *   reveal: array of claim selectors (e.g. ['readPoint', 'event[0].ilmd', '*'])
 *   hide:   array of claim selectors to redact (mutually exclusive with reveal)
 *
 * Returns { file, hidden, shown, declared, alerts, reviewRequired }. Only file is
 * for the partner: the names and the number of the hidden fields are what decoys
 * are there to hide. shown has the names of the fields that the partner can read,
 * and declared those of the hidden ones that @context names all the same.
 */
function presentSdJwt(sdJwtInput, options = {}) {
  const { jws, rawDisclosures, kbJwt: existingKbJwt } = splitCompact(extractCompact(sdJwtInput));
  check(existingKbJwt === '', 'sdJwt', 'key-binding JWT presentations cannot be re-redacted', 'InvalidInput');
  const jwsParts = jws.split('.');
  check(jwsParts.length === 3, 'sdJwt', 'malformed issuer JWS in SD-JWT', 'InvalidInput');
  const header = decodeStrictJsonSegment(jwsParts[0], 'header');
  check(isPlainObject(header), 'header', 'JWS header must be a JSON object', 'InvalidInput');
  check(header.alg === 'EdDSA', 'header.alg', `expected EdDSA, got ${said(header.alg)}`, 'InvalidInput');
  check(header.typ === SD_JWT_TYPE, 'header.typ', `expected ${SD_JWT_TYPE}, got ${said(header.typ)}`, 'InvalidInput');
  const payload = decodeStrictJsonSegment(jwsParts[1], 'payload');
  check(isPlainObject(payload), 'payload', 'JWS payload must be a JSON object', 'InvalidInput');
  const sigBytes = fromBase64Url(jwsParts[2], 'signature');
  check(sigBytes.length === 64, 'signature', 'expected a 64-byte Ed25519 signature in JWS', 'InvalidInput');

  const hasReveal = Array.isArray(options.reveal);
  const hasHide = Array.isArray(options.hide);
  check(!(hasReveal && hasHide), 'reveal', 'supply either reveal or hide, not both', 'InvalidInput');
  check(hasReveal || hasHide, 'reveal', 'supply reveal (claims to keep) or hide (claims to redact)', 'InvalidInput');
  const selectors = [...new Set((hasReveal ? options.reveal : options.hide).map(s => String(s)))];

  const decoded = rawDisclosures.map(raw => {
    const disclosure = decodeDisclosure(raw);
    check(!disclosure.error, 'disclosure', disclosure.error, 'InvalidInput');
    return disclosure;
  });
  const byDigest = new Map(decoded.map(d => [d.digest, d]));
  check(byDigest.size === decoded.length, 'disclosure', 'one disclosure is in the file twice, and sd-verify refuses that', 'InvalidInput');
  const { places } = restore(payload, byDigest, (code, path, message) => { throw new ProfileError(path, message); });
  const events = Array.isArray(payload.dte?.credentialSubject) ? payload.dte.credentialSubject : [];
  for (const d of decoded) {
    check(places.has(d.digest), 'disclosure', `the disclosure of "${d.claimName ?? 'array element'}" belongs to no signed digest, and sd-verify refuses that`, 'InvalidInput');
    const place = places.get(d.digest);
    const { event, inside } = place;
    const claimLabel = d.isArrayElement ? `${place.arrayField}[${place.arrayIndex}]` : d.claimName;
    Object.assign(d, {
      eventIndex: event ?? null,
      eventID: idOf(events[event]),
      claim: claimLabel,
      ...(d.isArrayElement ? { arrayField: place.arrayField, arrayIndex: place.arrayIndex } : {}),
      parent: byDigest.get(inside),
    });
  }

  const matches = (selector, { eventIndex, eventID, claim, arrayField }) => {
    const matchName = sel => namesField(sel, claim) || (arrayField !== undefined && (sel === arrayField || sel === `${arrayField}[*]`));
    const after = start => selector.startsWith(start) && matchName(selector.slice(start.length));
    return matchName(selector) || after(`event[${eventIndex}].`) || (!!eventID && after(eventID + '#'));
  };
  // A disclosure that lies inside of another one goes with it.
  const around = d => (d ? [d, ...around(d.parent)] : []);
  const matched = decoded.filter(d => around(d).some(x => selectors.some(selector => matches(selector, x))));
  const chosen = new Set(hasReveal ? matched.flatMap(around) : matched);
  // Version 0.17.0 made an error declaration hideable too.
  const stays = d => chosen.has(d) === hasReveal || (STRUCTURAL_EVENT_FIELDS.has(d.claim) && places.get(d.digest).path === `dte.credentialSubject[${d.eventIndex}]`);
  const kept = decoded.filter(stays), hidden = decoded.filter(d => !stays(d));

  const isDisclosableArray = value => Array.isArray(value) && value.length > 0 && value.every(x => isPlainObject(x) && Object.hasOwn(x, '...'));
  // A selector that finds nothing is a typing error or a wrong belief about
  // the file. With --hide the value would leave in the clear.
  const idle = [];
  for (const selector of selectors) {
    const clear = events.flatMap((ev, i) => (!isPlainObject(ev) ? [] : Object.keys(ev)
      .filter(key => key !== '_sd' && !isDisclosableArray(ev[key]) && matches(selector, { eventIndex: i, eventID: idOf(ev), claim: key })).map(claim => ({ i, claim }))));
    const named = decoded.filter(d => matches(selector, d)), all = /(?:^|[.#])\*$/.test(selector);
    if (hasReveal) {
      if (!named.length && !clear.length) idle.push(selector);
      continue;
    }
    const found = named.some(d => !stays(d)), open = clear.find(x => !STRUCTURAL_EVENT_FIELDS.has(x.claim));
    check(found || open || !(clear.length + named.length), 'hide', selector + ' cannot be hidden. Everybody can always read these fields: ' + ALWAYS_SHOWN + '. No file was made', 'InvalidInput');
    check((found && all) || !open, 'hide', selector + (found ? ' can be hidden in some events only: ' : ' hides nothing: ') + open?.claim + ' is signed in the clear in event[' + open?.i + ']' +
      (clear.length > 1 ? ' and ' + (clear.length - 1) + ' more' : '') + '. It can only be hidden by signing the documents again with --disclose-field ' + open?.claim + '. No file was made', 'InvalidInput');
    check(found, 'hide', selector + ' hides nothing: no event shows such a field. Check the spelling, the case and the number of the event, which starts at 0' +
      ([...places.values()].some(x => !x.disclosed) ? '. It may also have been hidden before' : '') + '. No file was made', 'InvalidInput');
  }

  const alerts = [];
  if (idle.length) {
    alerts.push(entry('NOTHING_TO_REVEAL', 'no event shows these fields, so nothing was revealed for them. Check the spelling, the case and the number of the event, which starts at 0', { count: idle.length, examples: idle.slice(0, 5) }));
  }
  const at = d => (d.eventIndex === null ? d.claim : `event[${d.eventIndex}].${d.claim}`);
  const prefixes = Object.fromEntries([].concat(payload.dte?.['@context'] ?? []).filter(isPlainObject).flatMap(c => Object.entries(c))
    .map(([name, x]) => [name, [x?.['@id'], x].find(address => typeof address === 'string')]));
  // The place of an event often stands in two fields, also in two spellings. And
  // the number of a door has that of the building in it, a serial that of the item.
  const readable = new Map(), read = (d, value) => {
    for (const { key, lot, gs1 } of identifiersIn(d.claim, value, prefixes)) {
      for (const part of [key, lot, gs1 && key.split('/', 5).join('/')]) if (part && !readable.has(part)) readable.set(part, at(d));
    }
  };
  events.forEach((ev, eventIndex) => {
    for (const [claim, value] of Object.entries(isPlainObject(ev) ? ev : {})) if (claim !== '_sd') read({ eventIndex, claim }, value);
  });
  for (const d of kept) read(d, d.claimValue);
  const elsewhere = hidden.map(d => [d, identifiersIn(d.claim, d.claimValue, prefixes).find(id => readable.has(id.key))?.key]).filter(x => x[1] !== undefined);
  if (elsewhere.length) {
    alerts.push(entry('HIDDEN_VALUE_STILL_SHOWN', 'an identifier in these hidden fields also stands in a field that the receiver can read. Where it has to stay secret, hide that field too',
      { count: elsewhere.length, examples: elsewhere.slice(0, 5).map(([d, id]) => at(d) + ' is in ' + readable.get(id)) }));
  }
  const guessable = hidden.filter(d => EVENT_HASH.test(d.eventID ?? '') && !NOT_HASHED.includes(d.claim));
  if (guessable.length) {
    alerts.push(entry('HIDDEN_VALUE_GUESSABLE', 'the eventID of these events is a hash of all their fields, the hidden ones too. Whoever guesses a hidden value can check the guess, which is easy for a place or a short number. ' +
      'Where that matters, sign the events with a UUID as eventID', { count: guessable.length, examples: guessable.slice(0, 5).map(at) }));
  }

  const item = ({ eventIndex, eventID, claim, digest }) => ({ eventIndex, eventID, claim, digest });
  const compactBase = [jws, ...kept.map(d => d.encoded), ''].join('~');

  // Optional RFC 9901 §4.3 Holder Key Binding JWT (kb+jwt)
  let kbJwt = '';
  let keyBinding = null;
  const wantsKb = options.kbSignKey !== undefined || options.holderKey !== undefined || options.nonce !== undefined || options.audience !== undefined;
  if (wantsKb) {
    const kbPriv = loadPrivateKey(options.kbSignKey ?? options.holderKey);
    check(typeof options.nonce === 'string' && options.nonce.length > 0 && options.nonce.length <= 256,
      'nonce', 'supply a non-empty --nonce string for kb+jwt key binding', 'InvalidInput');
    check(typeof options.audience === 'string' && options.audience.length > 0 && options.audience.length <= 512,
      'audience', 'supply a non-empty --audience string/URI for kb+jwt key binding', 'InvalidInput');
    const holderPubJwk = publicKeyToEd25519Jwk(crypto.createPublicKey(kbPriv));
    check(isPlainObject(payload.cnf?.jwk) && payload.cnf.jwk.kty === 'OKP' && payload.cnf.jwk.crv === 'Ed25519' &&
      payload.cnf.jwk.x === holderPubJwk.x,
      'kbSignKey', 'holder key does not match payload cnf.jwk signed by the issuer', 'InvalidInput');
    const kbIatIso = options.kbIat === undefined ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : options.kbIat;
    const kbIatSec = instantToEpochSeconds(kbIatIso, 'kbIat');
    const sdHash = computeSdHash(compactBase);
    const kbHeader = { alg: 'EdDSA', typ: 'kb+jwt' };
    const kbPayload = { iat: kbIatSec, aud: options.audience, nonce: options.nonce, sd_hash: sdHash };
    const kbInput = toBase64Url(JSON.stringify(kbHeader)) + '.' + toBase64Url(JSON.stringify(kbPayload));
    const kbSig = crypto.sign(null, Buffer.from(kbInput, 'ascii'), kbPriv).toString('base64url');
    kbJwt = kbInput + '.' + kbSig;
    keyBinding = { typ: 'kb+jwt', alg: 'EdDSA', aud: options.audience, nonce: options.nonce, iat: kbIatSec, sdHash };
  }

  const file = {
    schema: SD_JWT_SCHEMA,
    format: kbJwt ? 'rfc9901-compact+kb' : 'rfc9901-compact',
    typ: header.typ,
    alg: header.alg,
    sdAlg: payload._sd_alg || 'sha-256',
    kid: typeof header.kid === 'string' ? header.kid : null,
    id: payload.jti ?? payload.dte?.id ?? null,
    issuer: payload.dte?.issuer ?? null,
    compact: compactBase + kbJwt,
    ...(keyBinding ? { keyBinding } : {}),
    disclosedClaims: kept.map(item),
    summary: { retainedCount: kept.length },
    limits: [...SD_JWT_LIMITS],
  };
  const shown = new Set([...events.flatMap(ev => Object.keys(isPlainObject(ev) ? ev : {})), ...kept.map(d => d.claim)]);
  shown.delete('_sd');
  return { file, hidden: hidden.map(item), shown: [...shown], declared: [...new Set(hidden.map(d => d.claim))].filter(claim => Object.hasOwn(prefixes, claim)), alerts, reviewRequired: alerts.length > 0 };
}

/** The file of presentSdJwt alone, which is all that a partner may get. */
const sdDisclose = (sdJwtInput, options) => presentSdJwt(sdJwtInput, options).file;

// Some rules ask an event for one of several fields, such as the goods or the
// parent. When that field may be hidden, these stand in for it, so that the rest
// of the event is checked all the same. No rule needs more than two of them.
const ONE = 'urn:hidden:1', OTHER = 'urn:hidden:2', SOME = [{ epcClass: ONE }];
const CONTAINER = { parentID: OTHER, childEPCs: [ONE], childQuantityList: SOME };
const STAND_INS = {
  ObjectEvent: { epcList: [ONE], quantityList: SOME, sensorElementList: [{ sensorReport: [{ type: 'Temperature' }] }], readPoint: { id: ONE } },
  AggregationEvent: CONTAINER,
  AssociationEvent: CONTAINER,
  TransactionEvent: { bizTransactionList: [{ bizTransaction: ONE }], epcList: [ONE], quantityList: SOME },
  TransformationEvent: { inputEPCList: [ONE], inputQuantityList: SOME, outputEPCList: [OTHER], outputQuantityList: [{ epcClass: OTHER }], transformationID: ONE },
};

/**
 * What the rules can be asked about an event of which only a part is shown.
 * digests is the number of its digests without a field. Returns the event to
 * check, and as missing what the rules ask for and nobody can see.
 */
function withStandIns(event, digests, ext, redactedArrays) {
  const refusal = ev => {
    try { validateEvent(ev, ext); return null; } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      return e.reason;
    }
  };
  const arrTotal = redactedArrays ? [...redactedArrays.values()].reduce((a, b) => a + b, 0) : 0;
  const missing = (digests || arrTotal) ? refusal(event) : null;
  if (missing === null || !isPlainObject(event) || !Object.hasOwn(STAND_INS, event.type)) return { event };
  // Array stand-ins may only fill fields that actually carried redacted array elements
  const arrStandIns = Object.entries(STAND_INS[event.type]).filter(([key]) =>
    Array.isArray(event[key]) && event[key].length === 0 && (redactedArrays?.get(key) || 0) > 0);
  const withArrays = arrStandIns.length ? { ...event, ...Object.fromEntries(arrStandIns) } : event;
  if (arrStandIns.length && refusal(withArrays) === null) return { event: withArrays, missing };
  // Object stand-ins may only fill absent top-level fields when object _sd digests exist
  if (!digests) return { event: withArrays };
  const spare = Object.entries(STAND_INS[event.type]).filter(([key]) => !Object.hasOwn(event, key));
  const add = fields => ({ ...withArrays, ...Object.fromEntries(fields) });
  // One object _sd digest is one absent field at most, so one stand-in has to be enough for it.
  const whole = (digests === 1 ? spare.map(x => add([x])) : [add(spare)]).find(ev => refusal(ev) === null);
  if (whole) return { event: whole, missing };
  // With all of them in place, dte verify names what is really wrong.
  return { event: refusal(add(spare)) === null ? withArrays : add(spare) };
}

function isOrderedSubsequence(sub, full) {
  let j = 0;
  for (let i = 0; i < sub.length; i++) {
    const needle = canonicalJson(sub[i]);
    while (j < full.length && canonicalJson(full[j]) !== needle) j++;
    if (j >= full.length) return false;
    j++;
  }
  return true;
}

/**
 * Finds the source of each event. A hidden field leaves its digest behind, so an
 * event can lack as many fields of its source as it has digests without a field.
 * More than that was never signed. The fields that are always shown have to agree.
 */
function compareDisclosedAgainstSources(dte, digests, arrayDigests, sources, err) {
  let list;
  try {
    check(Array.isArray(sources), 'documents', 'expected a list of documents', 'InvalidInput');
    list = sources.flatMap((doc, document) => validateDocument(doc, true).map(event => ({ event, document })));
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    err(e.code, e.path, e.reason);
    return null;
  }
  const events = Array.isArray(dte.credentialSubject) ? dte.credentialSubject : [];
  const texts = ev => new Map(Object.entries(isPlainObject(ev) ? ev : {}).map(([k, v]) => [k, canonicalJson(v)]));
  const shown = events.map(texts), whole = list.map(x => texts(x.event));
  const head = fields => JSON.stringify([...STRUCTURAL_EVENT_FIELDS].map(k => fields.get(k) ?? null));
  const alike = Map.groupBy(list.keys(), j => head(whole[j]));
  const fieldFits = (i, j, k, text) => {
    if (whole[j].get(k) === text) return true;
    const arrHidden = arrayDigests[i]?.get(k) || 0;
    if (!arrHidden) return false;
    const sub = events[i]?.[k], full = list[j].event?.[k];
    return Array.isArray(sub) && Array.isArray(full) &&
      full.length >= sub.length && (full.length - sub.length) <= arrHidden &&
      isOrderedSubsequence(sub, full);
  };
  const fits = shown.map((fields, i) => {
    const said = [...fields];
    return (alike.get(head(fields)) || []).filter(j => whole[j].size - fields.size <= digests[i] && said.every(([k, text]) => fieldFits(i, j, k, text)))
      .sort((a, b) => whole[a].size - whole[b].size);
  });
  // Events without an ID can look the same once a field is hidden. The first
  // one may take what only the second one fits, and then has to move.
  const taken = new Map();
  const assign = (i, tried) => {
    const j = fits[i].find(x => !taken.has(x)) ?? fits[i].find(x => !tried.has(x) && tried.add(x) && assign(taken.get(x), tried));
    if (j === undefined) return false;
    taken.set(j, i);
    return true;
  };
  const found = events.map((_, i) => assign(i, new Set()));
  const pairs = [...taken].sort((a, b) => a[1] - b[1]).map(([j, i]) => {
    const missingFields = [...whole[j].keys()].filter(k => !shown[i].has(k)).sort();
    let redactedArrElems = 0;
    const redactedArrLabels = [];
    for (const [k, arrHidden] of (arrayDigests[i] || new Map()).entries()) {
      const sub = events[i]?.[k], full = list[j].event?.[k];
      if (Array.isArray(sub) && Array.isArray(full) && full.length > sub.length) {
        const diff = full.length - sub.length;
        redactedArrElems += diff;
        redactedArrLabels.push(`${k}[${diff} redacted]`);
      }
    }
    const arrDigestTotal = [...(arrayDigests[i] || new Map()).values()].reduce((a, b) => a + b, 0);
    return {
      i, ...list[j],
      missing: [...missingFields, ...redactedArrLabels],
      missingTotal: missingFields.length + redactedArrElems,
      digestTotal: digests[i] + arrDigestTotal,
    };
  });

  const left = new Set(list.filter((_, j) => !taken.has(j)).map(x => x.event.eventID));
  let mismatchedEvents = 0, extraEvents = 0;
  events.forEach((ev, i) => {
    if (found[i]) return;
    const at = `dte.credentialSubject[${i}]`, eventID = ev?.eventID ?? null;
    if (left.has(ev?.eventID)) { mismatchedEvents++; err('EVENT_MODIFIED', at, 'disclosed fields of the event differ from the source event', { eventID }); }
    else { extraEvents++; err('EVENT_EXTRA', at, 'the event is absent from the source documents', { eventID }); }
  });

  // The same text means something else when a prefix has another address. dte
  // verify knows what a name stands for, so it gets the sources that were found.
  // An ID for the events without one spares it the search.
  let matchedEvents = pairs.length;
  if (pairs.length) {
    const named = pairs.map(({ event, document, i }) => ({ document, event: Object.hasOwn(event, 'eventID') ? event : { ...event, eventID: 'urn:hidden:' + i } }));
    const again = verifyDte({ ...dte, credentialSubject: named.map(x => x.event) }, { documents: sources.map((doc, document) => ({
      '@context': doc['@context'], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-01-01T00:00:00Z',
      epcisBody: { eventList: named.filter(x => x.document === document).map(x => x.event) } })) });
    if (!again.sourceComparison) {
      for (const e of again.errors) err(e.code, e.path, e.message);
      return null;
    }
    const renamed = again.sourceComparison.modified;
    matchedEvents -= renamed;
    mismatchedEvents += renamed;
    for (const e of again.errors) if (e.code === 'SOURCE_MISMATCH' && e.path === '@context') err(e.code, 'dte.@context', e.message);
  }
  return {
    sourceCount: list.length,
    matchedEvents,
    mismatchedEvents,
    extraEvents,
    omittedEvents: list.length - pairs.length,
    redactedFieldCount: pairs.reduce((n, x) => n + x.missingTotal, 0),
    digestsBeyondSource: pairs.reduce((n, x) => n + x.digestTotal - x.missingTotal, 0),
    redactedByEvent: pairs.filter(x => x.missing.length).map(x => ({ eventIndex: x.i, eventID: x.event.eventID ?? null, redactedFields: x.missing })),
  };
}

// The claims that are read here. Others are named, because somebody signed them.
const READ_CLAIMS = ['iss', 'jti', 'vct', 'iat', 'nbf', 'exp', 'cnf', 'status', 'dte'];

// Verify RFC 9901 §4.3 Holder Key Binding JWT (kb+jwt) offline against claims.cnf.jwk
function verifyKbJwt(kbJwt, compactWithoutKb, claims, now, options, err, alerts) {
  const segs = kbJwt.split('.');
  if (segs.length !== 3) {
    err('INVALID_KB_JWT', 'kbJwt', 'kb+jwt must have exactly 3 dot-separated base64url segments');
    return { status: 'invalid', nonce: null, aud: null, iat: null };
  }
  let kbHeader, kbPayload, kbSig;
  try {
    kbHeader = decodeStrictJsonSegment(segs[0], 'kbJwt.header');
    check(isPlainObject(kbHeader), 'kbJwt.header', 'kb+jwt header must be a JSON object');
    kbPayload = decodeStrictJsonSegment(segs[1], 'kbJwt.payload');
    check(isPlainObject(kbPayload), 'kbJwt.payload', 'kb+jwt payload must be a JSON object');
    kbSig = fromBase64Url(segs[2], 'kbJwt.signature');
    check(kbSig.length === 64, 'kbJwt.signature', 'expected a 64-byte Ed25519 signature in kb+jwt');
  } catch (e) {
    err('INVALID_KB_JWT', 'kbJwt', e.reason || e.message);
    return { status: 'invalid', nonce: null, aud: null, iat: null };
  }

  let ok = true;
  if (kbHeader.alg !== 'EdDSA') { err('INVALID_KB_JWT', 'kbJwt.header.alg', `expected EdDSA, got ${said(kbHeader.alg)}`); ok = false; }
  if (kbHeader.typ !== 'kb+jwt') { err('INVALID_KB_JWT', 'kbJwt.header.typ', `expected kb+jwt, got ${said(kbHeader.typ)}`); ok = false; }
  if (kbHeader.crit !== undefined) { err('UNSUPPORTED_CRIT', 'kbJwt.header.crit', 'critical JWS header extensions (crit) in kb+jwt are not supported offline'); ok = false; }

  // Verify holder confirmation key cnf.jwk
  const cnfJwk = claims?.cnf?.jwk;
  let holderKey = null;
  if (!isPlainObject(cnfJwk) || cnfJwk.kty !== 'OKP' || cnfJwk.crv !== 'Ed25519' || typeof cnfJwk.x !== 'string') {
    err('MISSING_HOLDER_CNF', 'cnf.jwk', 'kb+jwt requires a valid Ed25519 OKP public key in payload.cnf.jwk');
    ok = false;
  } else {
    try {
      holderKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: cnfJwk.x }, format: 'jwk' });
    } catch (e) {
      err('INVALID_HOLDER_CNF', 'cnf.jwk', 'cannot import Ed25519 key from cnf.jwk: ' + e.message);
      ok = false;
    }
  }

  if (holderKey) {
    const signingInput = segs[0] + '.' + segs[1];
    if (!crypto.verify(null, Buffer.from(signingInput, 'ascii'), holderKey, kbSig)) {
      err('INVALID_KB_JWT_SIGNATURE', 'kbJwt.signature', 'kb+jwt Ed25519 signature does not match cnf.jwk');
      ok = false;
    }
  }

  // Verify sd_hash (RFC 9901 §4.3.1)
  const expectedSdHash = computeSdHash(compactWithoutKb);
  if (typeof kbPayload.sd_hash !== 'string' || !BASE64URL_RE.test(kbPayload.sd_hash) ||
      kbPayload.sd_hash.length !== expectedSdHash.length ||
      !crypto.timingSafeEqual(Buffer.from(kbPayload.sd_hash, 'ascii'), Buffer.from(expectedSdHash, 'ascii'))) {
    err('KB_SD_HASH_MISMATCH', 'kbJwt.payload.sd_hash', 'kb+jwt sd_hash does not match the presented SD-JWT and disclosures');
    ok = false;
  }

  // Verify iat, nonce, aud
  if (typeof kbPayload.iat !== 'number' || !Number.isFinite(kbPayload.iat) || Math.abs(kbPayload.iat) > LAST_SECOND) {
    err('INVALID_KB_IAT', 'kbJwt.payload.iat', 'kb+jwt requires a numeric iat claim');
    ok = false;
  } else if (kbPayload.iat > now + CLOCK_SKEW_SECONDS) {
    err('KB_FROM_FUTURE', 'kbJwt.payload.iat', `kb+jwt iat is more than ${CLOCK_SKEW_SECONDS}s in the future`);
    ok = false;
  }
  if (typeof kbPayload.nonce !== 'string' || !kbPayload.nonce.length) {
    err('INVALID_KB_NONCE', 'kbJwt.payload.nonce', 'kb+jwt requires a non-empty nonce');
    ok = false;
  } else if (options.expectedNonce !== undefined && kbPayload.nonce !== options.expectedNonce) {
    err('KB_NONCE_MISMATCH', 'kbJwt.payload.nonce', 'kb+jwt nonce does not match --expected-nonce');
    ok = false;
  }
  if (typeof kbPayload.aud !== 'string' || !kbPayload.aud.length) {
    err('INVALID_KB_AUD', 'kbJwt.payload.aud', 'kb+jwt requires a non-empty aud');
    ok = false;
  } else if (options.expectedAudience !== undefined && kbPayload.aud !== options.expectedAudience) {
    err('KB_AUDIENCE_MISMATCH', 'kbJwt.payload.aud', 'kb+jwt aud does not match --expected-audience');
    ok = false;
  }

  const bindingChecked = options.expectedNonce !== undefined || options.expectedAudience !== undefined;
  if (ok && !bindingChecked) {
    alerts.push(entry('KB_BINDING_NOT_CHECKED',
      'kb+jwt signature and sd_hash verified, but neither --expected-nonce nor --expected-audience was checked against a fresh verifier challenge'));
  }
  return {
    status: ok ? 'verified' : 'invalid',
    bindingChecked,
    nonce: typeof kbPayload.nonce === 'string' ? kbPayload.nonce : null,
    aud: typeof kbPayload.aud === 'string' ? kbPayload.aud : null,
    iat: typeof kbPayload.iat === 'number' ? kbPayload.iat : null,
  };
}

// SD-JWT VC names its status list in another way than a W3C credential.
const statusClaim = status => (isPlainObject(status?.status_list)
  ? { type: 'status_list', id: status.status_list.uri, statusListIndex: status.status_list.idx } : status);

/**
 * Offline fail-closed RFC 9901 SD-JWT verification for EPCIS DTE credentials.
 * The answers mean the same as those of dte verify (see assessTrust in
 * signing.cjs). content is matches when the events show every field of the
 * documents, and partial when fields are hidden or events are missing. The events
 * can still hide a field that the documents lack, see DIGESTS_BEYOND_SOURCE.
 */
function sdVerifyDte(sdJwtInput, options = {}) {
  const withKey = options.publicKey !== undefined || options.verifyKey !== undefined;
  const pubKey = withKey ? loadPublicKey(options.publicKey ?? options.verifyKey) : null;
  const { keyOwner } = options;
  check(withKey || keyOwner === undefined, 'keyOwner',
    'the owner of a key can only be stated together with the key (--verify-key)', 'InvalidInput');
  if (keyOwner !== undefined) checkAbsoluteUri(keyOwner, 'keyOwner');
  const hasStatusLists = Array.isArray(options.statusLists) && options.statusLists.length > 0;
  check(!(hasStatusLists && options.statusChecked === true), 'statusList',
    'supply either --status-list or --status-checked, not both', 'InvalidInput');

  const checkedAt = options.at === undefined ? new Date().toISOString() : options.at;
  const now = Number(moment(checkedAt, 'at')) / 1e6;

  const errors = [];
  const warnings = [];
  const alerts = [];
  const notices = [];
  const err = (code, path, message, more) => errors.push({ code, path, message, ...more });
  const warn = (code, path, message) => warnings.push({ code, path, message });
  // Runs a step, and turns its refusal into an error of the report.
  const attempt = (code, path, step) => {
    try { return step(); } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      err(code ?? e.code, path, e.reason);
      return null;
    }
  };
  const done = answers => {
    const allAlerts = alertsFrom(errors, alerts), valid = errors.length === 0;
    return {
      schema: SD_JWT_VERIFY_SCHEMA,
      valid,
      ok: valid,
      authenticated: false,
      reviewRequired: allAlerts.length > 0,
      signature: 'invalid',
      validity: { status: 'not-understood', checkedAt },
      signer: 'not-established',
      keyOwner: keyOwner ?? null,
      content: 'not-checked',
      kid: null,
      issuer: null,
      id: null,
      disclosedCount: 0,
      redactedCount: 0,
      reconstructed: null,
      ...answers,
      errors,
      warnings,
      alerts: allAlerts,
      notices,
      limits: [...SD_JWT_LIMITS],
    };
  };

  const parts = attempt(null, 'sdJwt', () => splitCompact(extractCompact(sdJwtInput)));
  if (!parts) return done();
  const compactWithoutKb = [parts.jws, ...parts.rawDisclosures, ''].join('~');
  const wantsKbCheck = options.requireKeyBinding === true || options.expectedNonce !== undefined || options.expectedAudience !== undefined;
  if (parts.kbJwt === '' && wantsKbCheck) {
    err('MISSING_KB_JWT', 'kbJwt', 'verifier requested key-binding verification, but SD-JWT carries no kb+jwt');
  }

  const jwsParts = parts.jws.split('.');
  let header = null;
  let payload = null;
  let sigBytes = null;
  if (jwsParts.length !== 3) {
    err('INVALID_JWS', 'jws', 'issuer JWS must have exactly 3 dot-separated base64url segments');
  } else {
    const read = (segment, name) => attempt('INVALID_' + name.toUpperCase(), name, () => {
      const value = decodeStrictJsonSegment(segment, name);
      check(isPlainObject(value), name, `JWS ${name} must be a JSON object`);
      return value;
    });
    header = read(jwsParts[0], 'header');
    payload = read(jwsParts[1], 'payload');
    sigBytes = attempt('INVALID_SIGNATURE', 'signature', () => {
      const bytes = fromBase64Url(jwsParts[2], 'signature');
      check(bytes.length === 64, 'signature', 'expected a 64-byte Ed25519 signature');
      return bytes;
    });
  }

  const kid = typeof header?.kid === 'string' ? header.kid : null;
  if (header) {
    if (header.alg !== 'EdDSA') {
      err('UNSUPPORTED_ALG', 'header.alg', `expected EdDSA, got ${said(header.alg)}`);
    }
    if (header.typ !== SD_JWT_TYPE) {
      err('INVALID_TYP', 'header.typ', `expected ${SD_JWT_TYPE}, got ${said(header.typ)}`);
    }
    if (header.crit !== undefined) {
      err('UNSUPPORTED_CRIT', 'header.crit', 'critical JWS header extensions (crit) are not supported offline');
    }
    try { checkAbsoluteUri(header.kid, 'header.kid'); }
    catch { err('INVALID_VERIFICATION_METHOD', 'header.kid', 'header.kid must be an absolute URI'); }
    if (pubKey && kid?.startsWith('did:key:')) {
      const mk = multikeyOf(pubKey);
      if (!['did:key:' + mk, 'did:key:' + mk + '#' + mk].includes(kid)) {
        err('VERIFICATION_METHOD_KEY_MISMATCH', 'header.kid', 'header.kid is the did:key of another key than the one supplied');
      }
    }
    if (options.expectedVerificationMethod !== undefined && header.kid !== options.expectedVerificationMethod) {
      err('VERIFICATION_METHOD_MISMATCH', 'header.kid', `expected verificationMethod ${options.expectedVerificationMethod}`);
    }
  }

  // Verify JWS signature
  let signature = 'not-checked';
  if (withKey) {
    if (sigBytes && header?.alg === 'EdDSA') {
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

  const byDigest = new Map();
  parts.rawDisclosures.forEach((raw, i) => {
    const decoded = decodeDisclosure(raw);
    if (decoded.error) err(decoded.code || 'INVALID_DISCLOSURE', `disclosures[${i}]`, decoded.error);
    else if (byDigest.has(decoded.digest)) err('DUPLICATE_DISCLOSURE', `disclosures[${i}]`, 'duplicate disclosure entry in SD-JWT');
    else byDigest.set(decoded.digest, decoded);
  });

  // Reconstruct payload and reject unused disclosures (fail-closed). From here on
  // only claims counts: a date can also stand in a disclosure.
  const { claims, places } = payload ? restore(payload, byDigest, err) : { claims: {}, places: new Map() };
  if (payload) {
    for (const [digest, disc] of byDigest) {
      if (!places.has(digest)) {
        const label = disc.isArrayElement ? 'array element' : `claim "${disc.claimName}"`;
        err('UNUSED_DISCLOSURE', 'disclosures', `disclosure for ${label} does not match any _sd digest in the signed payload`);
      }
    }
    if (claims.vct !== VCT_UNTP_DTE) {
      err('INVALID_VCT', 'vct', `expected vct ${VCT_UNTP_DTE}, got ${said(claims.vct)}`);
    }
    if (payload._sd_alg !== undefined && payload._sd_alg !== 'sha-256') {
      err('UNSUPPORTED_SD_ALG', '_sd_alg', `only sha-256 is supported, got ${said(payload._sd_alg)}`);
    }
  }
  const hidden = [...places.values()].filter(x => !x.disclosed);
  const outside = hidden.filter(x => x.event === undefined).length;
  const digestsIn = new Map();
  const arrayDigestsByEvent = [];
  for (const h of hidden) {
    if (h.isArrayElement && h.event !== undefined) {
      if (!arrayDigestsByEvent[h.event]) arrayDigestsByEvent[h.event] = new Map();
      const m = arrayDigestsByEvent[h.event];
      m.set(h.arrayField, (m.get(h.arrayField) || 0) + 1);
    } else {
      digestsIn.set(h.path, (digestsIn.get(h.path) || 0) + 1);
    }
  }

  // Optional RFC 9901 §4.3 kb+jwt verification
  let keyBinding = null;
  if (parts.kbJwt !== '') {
    keyBinding = verifyKbJwt(parts.kbJwt, compactWithoutKb, claims, now, options, err, alerts);
  }

  // The dates of the token itself. The credential states its own, and the
  // stricter one counts.
  const iso = seconds => new Date(seconds * 1000).toISOString();
  const [nbf, exp, iat] = ['nbf', 'exp', 'iat'].map(name => {
    const value = claims[name];
    if (value === undefined) return undefined;
    if (typeof value === 'number' && Math.abs(value) <= LAST_SECOND) return value;
    err('INVALID_' + name.toUpperCase(), name, name + ' must be a date in seconds since 1970');
    return null;
  });
  const early = typeof nbf === 'number' && now < nbf, late = typeof exp === 'number' && now >= exp;
  if (early) err('NOT_YET_VALID', 'nbf', `token not valid before ${iso(nbf)}`);
  if (late) err('EXPIRED', 'exp', `token expired at ${iso(exp)}`);
  if (typeof iat === 'number' && iat > now + CLOCK_SKEW_SECONDS) {
    err('PROOF_FROM_FUTURE', 'iat', `token issued at ${iso(iat)}, more than ${CLOCK_SKEW_SECONDS}s after ${checkedAt}`);
  }

  // The credential as dte verify sees it: form, events, period and status.
  const dte = isPlainObject(claims?.dte) ? claims.dte : null;
  const events = Array.isArray(dte?.credentialSubject) ? dte.credentialSubject : [];
  const digests = events.map((_, i) => digestsIn.get(`dte.credentialSubject[${i}]`) || 0);
  let validity = { status: 'not-stated', validFrom: null, validUntil: null, checkedAt };
  const statuses = [].concat(dte?.credentialStatus ?? [], claims?.status === undefined ? [] : statusClaim(claims.status)).filter(x => x !== null);
  if (!dte) {
    err('INVALID_DTE', 'dte', 'SD-JWT payload must contain a dte object');
  } else {
    const issClaim = claims.iss;
    const dteIss = dte.issuer?.id;
    if (typeof issClaim !== 'string' || typeof dteIss !== 'string' || issClaim !== dteIss) {
      err('ISSUER_MISMATCH', 'iss', 'JWT iss claim must match dte.issuer.id');
    }
    if (claims.jti !== undefined && claims.jti !== dte.id) err('ID_MISMATCH', 'jti', 'JWT jti claim must match dte.id');
    const { proof, ...credential } = dte, unchecked = [];
    let ext = null;
    try { ext = credentialContext(dte).ext; } catch (e) { if (!(e instanceof ProfileError)) throw e; /* dte verify says it below */ }
    if (events.length) {
      credential.credentialSubject = events.map((ev, i) => {
        const { event, missing } = ext ? withStandIns(ev, digests[i], ext, arrayDigestsByEvent[i]) : { event: ev };
        if (missing) unchecked.push({ path: `dte.credentialSubject[${i}]`, rule: missing });
        return event;
      });
    }
    if (statuses.length) credential.credentialStatus = statuses;
    const seen = verifyDte(credential, { at: checkedAt, ...(options.statusChecked === true || hasStatusLists ? { statusChecked: true } : {}) });
    validity = seen.validity;
    for (const { code, path, message } of seen.errors) err(code, path.startsWith('dte.') ? path : 'dte.' + path, message);
    alerts.push(...seen.alerts.filter(a => !seen.errors.some(e => e.code === a.reason)));
    // It takes the credential for an unsigned one, because the signature is here.
    notices.push(...seen.notices.filter(n => !['UNSIGNED_ENVELOPE', 'FIELDS_NOT_EVALUATED', ...(hasStatusLists ? ['CREDENTIAL_STATUS_STATED_BY_CALLER'] : [])].includes(n.reason)));
    const { count = 0, fields = [] } = seen.notices.find(n => n.reason === 'FIELDS_NOT_EVALUATED') || {};
    const own = [...Object.keys(claims).filter(k => !READ_CLAIMS.includes(k)).map(k => k.slice(0, 60)), ...(proof === undefined ? [] : ['dte.proof'])];
    if (own.length + count) {
      notices.push(entry('FIELDS_NOT_EVALUATED', 'the SD-JWT also holds these fields; this tool did not read what they say',
        { count: own.length + count, fields: [...own, ...fields.map(k => 'dte.' + k)].slice(0, 10) }));
    }
    if (unchecked.length) {
      notices.push(entry('RULES_NOT_CHECKED', 'EPCIS asks these events for more than they show. It may be hidden, so these rules could not be checked', { count: unchecked.length, examples: unchecked.slice(0, 5) }));
    }
  }
  const dated = [nbf, exp].filter(x => x !== undefined);
  validity = {
    ...validity,
    status: late || validity.status === 'expired' ? 'expired' : early || validity.status === 'not-yet-valid' ? 'not-yet-valid'
      : dated.includes(null) ? 'not-understood' : dated.length && validity.status === 'not-stated' ? 'current' : validity.status,
    validFrom: validity.validFrom ?? (typeof nbf === 'number' ? iso(nbf) : null),
    validUntil: validity.validUntil ?? (typeof exp === 'number' ? iso(exp) : null),
  };

  // Signer binding (matching signing.cjs assessTrust)
  let signer = 'not-stated-by-caller';
  if (keyOwner !== undefined) {
    const issuerId = claims?.iss ?? dte?.issuer?.id ?? null;
    const belongs = kid !== null && (partyOf(kid) === partyOf(keyOwner) ||
      (kid.startsWith('did:key:') && !keyOwner.startsWith('did:key:')));
    if (issuerId !== keyOwner) {
      signer = 'differs-from-issuer';
      err('SIGNER_NOT_ISSUER', 'iss', `the key belongs to ${keyOwner}, the issuer is ${typeof issuerId === 'string' ? issuerId : 'missing'}`);
    } else if (!belongs) {
      signer = 'differs-from-issuer';
      err('SIGNER_NOT_ISSUER', 'header.kid', `the JWS kid names a key of ${kid ? partyOf(kid) : 'unknown'}, not of ${keyOwner}`);
    } else {
      signer = signature === 'verified' ? 'matches-issuer' : 'not-established';
    }
  } else if (signature === 'verified') {
    alerts.push(entry('KEY_OWNER_NOT_STATED', 'the SD-JWT signature matches the supplied key, but nobody has said whose key it is; state it with --key-owner <issuer id>'));
  }

  if (signature === 'verified' && validity.status === 'not-stated') {
    notices.push(entry('VALIDITY_NOT_STATED', 'the SD-JWT states no period of validity, so its age was not judged'));
  }
  if (outside) {
    alerts.push(entry('HIDDEN_OUTSIDE_EVENTS', 'digests outside the events have no field. An end of the validity or the address of a revocation list may be hidden there, so nobody is authenticated. dte sd-sign hides nothing there; ask the sender for these fields', { count: outside }));
  }
  if (hidden.length > outside) {
    notices.push(entry('FIELDS_REDACTED', `${hidden.length - outside} signed digest(s) were not disclosed (including any decoys). What they stand for was not checked. dte sd-sign lets nobody hide ${ALWAYS_SHOWN}; version 0.17.0 and other issuers may have hidden an errorDeclaration, which withdraws the event`,
      { count: hidden.length - outside }));
  }

  // Offline W3C Bitstring Status List v1.0 evaluation (when --status-list is supplied)
  let statusCheck = null;
  if (statuses.length > 0 && hasStatusLists) {
    const { verifyStatusListEntries } = require('./statuslist.cjs');
    statusCheck = verifyStatusListEntries(statuses, options.statusLists, {
      at: checkedAt,
      verifyKey: options.statusListKey ?? options.verifyKey ?? options.publicKey,
      keyOwner: options.statusListKeyOwner ?? keyOwner,
      credentialIssuer: claims?.iss ?? dte?.issuer?.id ?? null,
      maxStatusAgeHours: options.maxStatusAgeHours,
      allowDifferentStatusIssuer: options.allowDifferentStatusIssuer,
    });
    for (const e of statusCheck.errors) err(e.code, 'credentialStatus', e.detail);
    alerts.push(...statusCheck.alerts);
    notices.push(...statusCheck.notices);
  } else if (hasStatusLists && !statuses.length) {
    notices.push(entry('STATUS_LIST_UNUSED', 'a status list was supplied, but this SD-JWT declares no credentialStatus or status claim'));
  }

  // Optional source document comparison
  const sources = options.documents ?? options.sourceDocuments;
  let comparison;
  if (sources !== undefined && dte) {
    comparison = compareDisclosedAgainstSources(dte, digests, arrayDigestsByEvent, sources, err);
  }
  const content = comparison === undefined ? 'not-checked'
    : (comparison === null || comparison.mismatchedEvents || comparison.extraEvents) ? 'differs'
    : (comparison.omittedEvents || comparison.redactedFieldCount) ? 'partial'
    : 'matches';
  if (comparison?.redactedFieldCount) {
    notices.push(entry('SELECTIVE_SUBSET', 'fields of the source documents that the events do not show. They have as many digests, so the fields are hidden, unless the issuer left them out and put decoys in their place',
      { redactedFieldCount: comparison.redactedFieldCount }));
  }
  if (comparison?.digestsBeyondSource) {
    notices.push(entry('DIGESTS_BEYOND_SOURCE', 'hidden digests that stand for no field of the source documents. They are decoys, or fields that the signed events have and the documents do not', { count: comparison.digestsBeyondSource }));
  }
  if (content === 'partial' && comparison.omittedEvents) {
    warn('SOURCE_SUBSET', 'dte.credentialSubject', 'some source events are not included in the credential');
    alerts.push(entry('SOURCE_SUBSET', 'source events that are not included in the credential', { count: comparison.omittedEvents }));
  }

  const statusAuthenticated = !statuses.length || options.statusChecked === true || (statusCheck !== null && statusCheck.authenticated === true);
  const kbAuthenticated = keyBinding === null || (keyBinding.status === 'verified' && keyBinding.bindingChecked === true);
  const valid = errors.length === 0;
  return done({
    authenticated: valid && signature === 'verified' && !outside && statusAuthenticated && kbAuthenticated &&
      ['current', 'not-stated'].includes(validity.status) &&
      signer === 'matches-issuer',
    signature,
    validity,
    signer,
    content,
    kid: header?.kid ?? null,
    issuer: dte?.issuer ?? null,
    id: dte?.id ?? claims?.jti ?? null,
    disclosedCount: places.size - hidden.length,
    redactedCount: hidden.length,
    reconstructed: valid ? dte : null,
    ...(keyBinding ? { keyBinding } : {}),
    ...(statusCheck ? { statusCheck } : {}),
    ...(comparison ? { sourceComparison: comparison } : {}),
  });
}

module.exports = {
  SD_JWT_TYPE,
  SD_JWT_SCHEMA,
  SD_JWT_VERIFY_SCHEMA,
  VCT_UNTP_DTE,
  DEFAULT_DISCLOSABLE_EVENT_FIELDS,
  SD_JWT_LIMITS,
  encodeDisclosure,
  encodeArrayDisclosure,
  computeSdHash,
  hashDisclosure,
  decodeDisclosure,
  issueSdJwt,
  sdSignDte,
  presentSdJwt,
  sdDisclose,
  sdVerifyDte,
};
