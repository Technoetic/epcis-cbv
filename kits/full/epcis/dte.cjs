'use strict';

// Lightweight offline UNTP Digital Traceability Event (DTE) / W3C VC adapter.
// Wraps unmodified EPCIS 2.0 events in a VC-shaped envelope and provides
// deterministic structural verification, masking with keyed hashes for
// connectivity proofs, salted SHA-256 field commitments, and opt-in offline
// eddsa-jcs-2022 signing/verification against a caller-supplied Ed25519 key.
// No URL, context, DID document or remote key is fetched; without verifyKey a
// signature is reported as present and not checked.
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const {
  GS1_CONTEXT, PREDECLARED, CONTEXT, TYPES, check, ProfileError, object, uri, context, sameContent,
} = require('./profile.cjs');
const { validateDocument, validateEvent } = require('./validate.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { signDataIntegrity, assessTrust, alertsFrom, moment, entry, SIGNING_LIMITS } = require('./signing.cjs');
const {
  HASH_PREFIX, HASH_TAG, KEYED_PREFIX, hashUri, createMasker, maskEvent, hiddenValues, secretIdOf,
} = require('./masking.cjs');

const CREDENTIAL_CONTEXT = 'https://www.w3.org/ns/credentials/v2';
const UNTP_CONTEXT = 'https://vocabulary.uncefact.org/untp/0.8.0/context/';
const UNTP_CONTEXT_PATTERN = /^https:\/\/vocabulary\.uncefact\.org\/untp\/[^/?#]+\/context\/$/;
const MASK_SCHEMA = 'epcis/dte-mask/2.0';
const LEGACY_MASK_SCHEMA = 'epcis/dte-mask/1.0';

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

const BUDGET_THRESHOLDS = [50, 75, 90, 95];

// Report-only milestone metadata at 50/75/90/95 percent of an existing limit.
function budgetBlock(limit, used) {
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used) || used < 0) return null;
  const pct = (used * 100) / limit;
  const crossed = BUDGET_THRESHOLDS.filter(t => pct >= t);
  const next = BUDGET_THRESHOLDS.find(t => pct < t) ?? null;
  return { limit, used, ratio: Number((used / limit).toFixed(6)), crossed, next };
}

function envelopeWanted(options) {
  return options && (options.envelope === true || options.envelope === 'source-advisory');
}

function uriCheck(value, path) {
  check(typeof value === 'string' && value.length > 0 && URL.canParse(value), path,
    'expected an absolute URI', 'InvalidInput');
  uri(value, path);
}

function issuerObject(issuer, issuerName) {
  if (typeof issuer === 'string') {
    check(typeof issuerName === 'string' && issuerName.trim().length > 0, 'issuerName',
      'supply issuer name with issuer DID', 'InvalidInput');
    const id = issuer;
    uriCheck(id, 'issuer');
    check(/^did:[a-z0-9]+:.+/i.test(id), 'issuer', 'issuer id must be a W3C DID', 'InvalidInput');
    return { type: ['CredentialIssuer'], id, name: issuerName.trim() };
  }
  const obj = object(issuer, 'issuer');
  check(typeof obj.id === 'string' && /^did:[a-z0-9]+:.+/i.test(obj.id), 'issuer.id',
    'issuer id must be a W3C DID', 'InvalidInput');
  uriCheck(obj.id, 'issuer.id');
  check(typeof obj.name === 'string' && obj.name.trim().length > 0, 'issuer.name',
    'issuer needs a name', 'InvalidInput');
  const copy = structuredClone(obj);
  copy.type = [].concat(copy.type ?? 'CredentialIssuer');
  return copy;
}

// An EPCIS document without an event follows the standard and says nothing.
// Commands that take any file have to tell it from the others. Some of them do
// not check the file, so one without any list counts too, and so do the
// envelopes and masked files that are made of events.
function isEmpty(doc) {
  const none = list => !Array.isArray(list) || !list.length, types = [].concat(doc?.type);
  if (types.includes('EPCISDocument') || types.includes('EPCISQueryDocument')) {
    return none(doc.epcisBody?.eventList ?? doc.epcisBody?.queryResults?.resultsBody?.eventList);
  }
  if (/^epcis\/dte-mask\//.test(doc?.schema)) return none((doc.advisory ?? doc).events);
  // The model of credentials also allows one subject without a list.
  return types.includes('DigitalTraceabilityEvent') && ![].concat(doc.credentialSubject ?? []).length;
}

// The reader of documents takes the GS1 context under every address where GS1
// published it, so an envelope may name it by any of them.
const isGS1Context = item => typeof item === 'string' && GS1_CONTEXT.test(item);

// An envelope names no address that this tool has not read. What only such an
// address can explain would lose its meaning on the way.
const explainedElsewhere = (reason, detail) => ['UNDECLARED_PREFIX', 'IDENTIFIER_PREFIX_NOT_READ', 'NAME_WITHOUT_PREFIX'].includes(reason) ||
  (reason === 'UNKNOWN_SENSOR_TERM' && detail.includes('UnboundPrefix'));

// All that a context says about names of one's own, as [name, meaning]: the
// prefixes, the types of fields, and single names. Inside a field of one's own
// the last ones occur too.
function declarations(ext) {
  const { types = {}, single = {} } = ext[CONTEXT] || {};
  // A type may repeat the name that it is about. Without more it says nothing.
  const bare = Object.entries(types).map(([key, { '@id': own, ...type }]) => [key, type]).filter(([, type]) => Object.keys(type).length);
  return [...Object.entries(ext), ...bare, ...Object.entries(single)];
}

function wrapDte(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  const events = [];
  const declared = new Map();
  const epcisContexts = new Set();
  for (const doc of documents) {
    const unread = [];
    const list = validateDocument(doc, true, (kind, reason, detail, { path }) => { if (explainedElsewhere(reason, detail)) unread.push(path); });
    const ext = context(doc['@context']), { remote } = ext[CONTEXT];
    check(!remote.length || !unread.length, unread[0], 'a name that the document does not declare. Its meaning may stand under the other context address, ' +
      'which this tool does not fetch and an envelope does not carry. Declare the prefix in the document itself, such as { "ext": "https://example.com/vocab/" }', 'Unsupported');
    // Of two addresses the later one counts, so both go in, in this order.
    epcisContexts.add([...new Set([].concat(doc['@context']).filter(isGS1Context))].join(' '));
    for (const [k, v] of declarations(ext)) {
      check(!declared.has(k) || sameContent(declared.get(k), v), '@context',
        'conflicting extension prefix' + (typeof v === 'string' ? '' : ' or value type'), 'Conflict');
      declared.set(k, v);
    }
    events.push(...list);
  }
  check(events.length > 0, 'eventList', 'there is no event in the input. dte verify refuses an envelope without events, so none was made', 'InvalidInput');
  check(epcisContexts.size === 1, '@context',
    'use one EPCIS context URL across the wrapped documents', 'Conflict');
  check(events.length <= 1000, 'credentialSubject', 'profile event limit exceeded', 'TooLarge');
  const id = options.id;
  uriCheck(id, 'id');
  const issuer = issuerObject(options.issuer, options.issuerName);
  const untpContext = options.untpContext || UNTP_CONTEXT;
  check(typeof untpContext === 'string' && UNTP_CONTEXT_PATTERN.test(untpContext), 'untpContext',
    'expected a pinned UNTP context URL', 'InvalidInput');
  const contexts = [CREDENTIAL_CONTEXT, untpContext, ...[...epcisContexts][0].split(' ')];
  if (declared.size) contexts.push(Object.fromEntries(declared));
  const credential = {
    '@context': contexts,
    type: ['DigitalTraceabilityEvent', 'VerifiableCredential'],
    id,
    issuer,
    credentialSubject: events.map(e => structuredClone(e)),
  };
  if (options.name !== undefined) {
    check(typeof options.name === 'string' && options.name.length > 0, 'name',
      'expected a non-empty credential name', 'InvalidInput');
    credential.name = options.name;
  }
  let from = null, until = null;
  if (options.validFrom !== undefined) {
    const t = moment(options.validFrom, 'validFrom'); from = t;
    credential.validFrom = options.validFrom;
  }
  if (options.validUntil !== undefined) {
    const t = moment(options.validUntil, 'validUntil'); until = t;
    check(from === null || until >= from, 'validUntil', 'validUntil precedes validFrom', 'InvalidInput');
    credential.validUntil = options.validUntil;
  }
  if (options.credentialStatus !== undefined) {
    const items = Array.isArray(options.credentialStatus) ? options.credentialStatus : [options.credentialStatus];
    check(items.length > 0 && items.every(x => x !== null && typeof x === 'object' && !Array.isArray(x)),
      'credentialStatus', 'expected a credentialStatus object or non-empty array of objects', 'InvalidInput');
    credential.credentialStatus = structuredClone(options.credentialStatus);
  }
  if (options.proof !== undefined) {
    check(options.proof !== null && typeof options.proof === 'object' && !Array.isArray(options.proof),
      'proof', 'expected a proof object', 'InvalidInput');
    credential.proof = structuredClone(options.proof);
  }
  if (options.budgetMilestones === true) {
    const budget = budgetBlock(1000, events.length);
    if (budget) credential.budget = budget;
  }
  // Never hand out what dte verify refuses. It asks the same two functions.
  const refused = [], err = (code, path, message) => refused.push({ path, message });
  readEnvelope(credential, err);
  if (!refused.length) compareSource(credential, documents, err);
  if (refused.length) throw new ProfileError(refused[0].path, refused[0].message + '. dte verify refuses such an envelope, so none was made');
  if (options.signKey !== undefined || options.privateKey !== undefined) {
    check(options.proof === undefined, 'proof', 'supply either proof or signKey, not both', 'Conflict');
    return signDataIntegrity(credential, {
      privateKey: options.privateKey ?? options.signKey,
      verificationMethod: options.verificationMethod,
      created: options.created,
      proofPurpose: options.proofPurpose,
    });
  }
  return credential;
}

function credentialContext(credential) {
  const ctx = credential['@context'];
  check(Array.isArray(ctx) && ctx.length >= 3, '@context',
    'expected [W3C VC v2, UNTP context, GS1 EPCIS context]', 'InvalidInput');
  check(ctx[0] === CREDENTIAL_CONTEXT, '@context[0]',
    'first credential context must be the W3C VC v2 context', 'InvalidInput');
  check(typeof ctx[1] === 'string' && UNTP_CONTEXT_PATTERN.test(ctx[1]), '@context[1]',
    'second credential context must be a UNTP context URL', 'InvalidInput');
  const idx = ctx.findIndex((x, i) => i >= 2 && isGS1Context(x));
  check(idx >= 2, '@context', 'a GS1 context of EPCIS 2.0 is required', 'InvalidInput');
  const extras = ctx.slice(2);
  let ext = {};
  for (let i = 0; i < extras.length; i++) {
    const item = extras[i];
    if (typeof item === 'string') {
      check(isGS1Context(item), '@context',
        'unexpected extra context URL', 'InvalidInput');
    } else {
      check(item !== null && typeof item === 'object' && !Array.isArray(item), '@context',
        'expected an extension context object', 'InvalidInput');
      check(i === extras.length - 1, '@context', 'extension context must be last', 'InvalidInput');
      const normalized = context([extras[0], item]);
      ext = normalized;
    }
  }
  if (!Object.keys(ext).length) context([ctx[idx]]);
  return { epcisContext: ctx[idx], ext };
}

// The shape of the envelope and its events. Nothing here says who signed it or
// whether it is still valid.
function readEnvelope(credential, err) {
  const events = [];
  try {
    object(credential, 'credential');
    if (!Array.isArray(credential.type) || !credential.type.includes('DigitalTraceabilityEvent') ||
        !credential.type.includes('VerifiableCredential')) {
      err('TYPE', 'type', 'expected DigitalTraceabilityEvent and VerifiableCredential types');
    }
    try { uriCheck(credential.id, 'id'); }
    catch (e) { err('ID', 'id', e.reason || e.message); }
    let ctxInfo = null;
    try { ctxInfo = credentialContext(credential); }
    catch (e) { err('CONTEXT', e.path || '@context', e.reason || e.message); }
    const issuer = credential.issuer;
    if (!issuer || typeof issuer !== 'object' || Array.isArray(issuer)) {
      err('ISSUER', 'issuer', 'issuer must be a CredentialIssuer object');
    } else {
      if (typeof issuer.id !== 'string' || !/^did:[a-z0-9]+:.+/i.test(issuer.id)) {
        err('ISSUER_ID', 'issuer.id', 'issuer.id must be a W3C DID');
      } else {
        try { uriCheck(issuer.id, 'issuer.id'); }
        catch (e) { err('ISSUER_ID', 'issuer.id', e.reason || e.message); }
      }
      if (typeof issuer.name !== 'string' || !issuer.name.trim()) {
        err('ISSUER_NAME', 'issuer.name', 'issuer.name is required');
      }
      if (issuer.type !== undefined &&
          (!Array.isArray(issuer.type) || !issuer.type.includes('CredentialIssuer'))) {
        err('ISSUER_TYPE', 'issuer.type', 'issuer.type must include CredentialIssuer');
      }
    }
    let from = null, until = null;
    if (credential.validFrom !== undefined) {
      try { from = moment(credential.validFrom, 'validFrom'); }
      catch (e) { err('VALID_FROM', 'validFrom', e.reason || e.message); }
    }
    if (credential.validUntil !== undefined) {
      try { until = moment(credential.validUntil, 'validUntil'); }
      catch (e) { err('VALID_UNTIL', 'validUntil', e.reason || e.message); }
    }
    if (from !== null && until !== null && until < from) {
      err('VALIDITY_ORDER', 'validUntil', 'validUntil precedes validFrom');
    }
    if (!Array.isArray(credential.credentialSubject) || credential.credentialSubject.length === 0) {
      err('SUBJECT', 'credentialSubject', 'credentialSubject must be a non-empty event array');
    } else if (credential.credentialSubject.length > 1000) {
      err('SUBJECT', 'credentialSubject', 'profile event limit exceeded');
    } else if (ctxInfo) {
      credential.credentialSubject.forEach((event, i) => {
        try {
          validateEvent(event, ctxInfo.ext, 'credentialSubject[' + i + ']');
          events.push(event);
        } catch (e) {
          err(e.code || 'EPCIS_PROFILE', e.path || 'credentialSubject[' + i + ']', e.reason || e.message);
        }
      });
    }
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    err(e.code || 'INVALID_CREDENTIAL', e.path || 'credential', e.reason || e.message);
  }
  return events;
}

// What the names in an event stand for: the prefixes in extension names and in
// compact addresses, the types of fields, and single names. ext:grade is another
// field when ext is another namespace, and another value when its type changes. A
// colon in free text means nothing, and a prefix of GS1 has one meaning.
function namesIn(event, declared) {
  const used = {};
  const note = text => {
    const prefix = /^([^\s:/?#]+):(?!\/\/)/.exec(text)?.[1];
    if (prefix && Object.hasOwn(declared, prefix) && !Object.hasOwn(PREDECLARED, prefix)) used[prefix] = declared[prefix];
  };
  // Text in a field of one's own is free text, the names in it are not. Nor is
  // an address, which JSON-LD knows by its key or by the type of the field.
  const named = key => ['@id', '@type'].includes(key) || (Object.hasOwn(declared, key) && ['@id', '@vocab'].includes(declared[key]['@type']));
  const walk = (value, own) => {
    if (typeof value === 'string') { if (!own) note(value); }
    else if (Array.isArray(value)) value.forEach(x => walk(x, own));
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        note(key);
        if (Object.hasOwn(declared, key)) used[key] = declared[key];
        if (key !== 'stringValue') walk(inner, !named(key) && (own || key.includes(':')));
      }
    }
  };
  walk(event, false);
  return used;
}

function compareSource(credential, sources, err) {
  try {
    // An event and its later error declaration share one event ID.
    const byID = new Map();
    let sourceCount = 0;
    for (const doc of sources) {
      const list = validateDocument(doc, true), declared = Object.fromEntries(declarations(context(doc['@context'])));
      sourceCount += list.length;
      for (const event of list) byID.set(event.eventID, [...(byID.get(event.eventID) || []), { event, declared }]);
    }
    let own = {};
    try { own = Object.fromEntries(declarations(credentialContext(credential).ext)); } catch { /* reported with the shape of the envelope */ }
    const renamed = new Set(), said = value => (value === undefined ? 'nothing' : typeof value === 'string' ? value : JSON.stringify(value).slice(0, 200));
    let matched = 0, modified = 0, extra = 0;
    for (const event of (Array.isArray(credential?.credentialSubject) ? credential.credentialSubject : [])) {
      const names = namesIn(event, own);
      const candidates = byID.get(event?.eventID) || [];
      const equal = candidates.filter(src => sameContent(src.event, event));
      const hit = equal.find(src => sameContent(namesIn(src.event, src.declared), names));
      if (hit) { matched++; candidates.splice(candidates.indexOf(hit), 1); }
      else if (equal.length) {
        modified++;
        const before = namesIn(equal[0].event, equal[0].declared);
        for (const name of Object.keys({ ...before, ...names })) {
          const [then, now] = [before[name], names[name]];
          if (!sameContent([then], [now])) renamed.add(`${typeof (then ?? now) === 'string' ? 'the prefix' : 'the name'} ${name} stands for ${said(then)} in the source and for ${said(now)} in the envelope`);
        }
      } else if (candidates.length) {
        modified++; err('EVENT_MODIFIED', 'credentialSubject', 'subject event differs from the source event');
      } else { extra++; err('EVENT_EXTRA', 'credentialSubject', 'subject event is absent from the source documents'); }
    }
    for (const text of renamed) err('SOURCE_MISMATCH', '@context', text);
    if (modified || extra) err('SOURCE_MISMATCH', 'credentialSubject', 'credential events do not match the original EPCIS events');
    return { matched, modified, extra, omitted: sourceCount - matched, sourceCount };
  } catch (e) {
    err(e.code || 'SOURCE', e.path || 'documents', e.reason || e.message);
    return null;
  }
}

/**
 * options: documents (the source events), verifyKey, keyOwner, at,
 * statusChecked, expectedProofPurpose, expectedVerificationMethod. The answers
 * signature, validity, signer and authenticated are explained at assessTrust
 * in signing.cjs. content says whether the events are those of the documents.
 */
function verifyDte(credential, options = {}) {
  const errors = [], warnings = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  const warn = (code, path, message) => warnings.push({ code, path, message });
  const trust = assessTrust(credential, options);
  const { signature, validity, signer, keyOwner, verification } = trust;
  // A context added after signing is not the signer's. Read the events with
  // the contexts that were signed.
  const signed = signature === 'verified' && verification.unsignedContexts
    ? { ...credential, '@context': [].concat(credential['@context']).slice(0, -verification.unsignedContexts) } : credential;
  const events = readEnvelope(signed, err);
  const sources = options.documents ?? options.sourceDocuments;
  const comparison = sources === undefined ? undefined : compareSource(signed, sources, err);
  const content = comparison === undefined ? 'not-checked' : comparison === null || comparison.modified || comparison.extra ? 'differs'
    : comparison.omitted ? 'partial' : 'matches';
  const alerts = [...trust.alerts], notices = [...trust.notices];
  if (content === 'partial') {
    warn('SOURCE_SUBSET', 'credentialSubject', 'some source events are not included in the credential');
    alerts.push(entry('SOURCE_SUBSET', 'source events that are not included in the credential', { count: comparison.omitted }));
  }

  const proofErrors = trust.errors.filter(e => verification?.errors.includes(e));
  if (signature === 'absent') {
    if (verification) err('PROOF_MISSING', 'proof', 'verifyKey was supplied, but credential has no proof');
    else {
      warn('UNSIGNED_ENVELOPE', 'credentialSubject', 'credential has no proof; authenticity is not established');
      notices.push(entry('UNSIGNED_ENVELOPE', 'the envelope carries no signature, so nothing shows who made it'));
    }
  } else if (proofErrors.length) {
    err(signature === 'not-checked' ? 'PROOF_NOT_SUPPORTED' : 'PROOF_INVALID', 'proof', proofErrors.map(e => `${e.code}: ${e.detail}`).join('; '));
  } else if (signature === 'not-checked') {
    warn('PROOF_NOT_VERIFIED', 'proof', 'a signature is present and was not checked; check it with --verify-key');
  }
  const places = { EXPIRED: 'validUntil', NOT_YET_VALID: 'validFrom', SIGNER_NOT_ISSUER: 'issuer.id',
    CREDENTIAL_REVOKED: 'credentialStatus', CREDENTIAL_SUSPENDED: 'credentialStatus' };
  for (const e of trust.errors) {
    if (!proofErrors.includes(e)) {
      const at = places[e.code] || (e.code.startsWith('STATUS_') ? 'credentialStatus' : 'proof');
      err(e.code, at, e.detail);
    }
  }

  const valid = errors.length === 0;
  const verified = signature === 'verified';
  const allAlerts = alertsFrom(errors, alerts);
  const proofPresent = credential !== null && typeof credential === 'object' && credential.proof !== undefined;
  const proofSummary = verification
    ? {
        present: proofPresent, verified,
        cryptosuite: verification.cryptosuite,
        verificationMethod: verification.verificationMethod,
        ...(verified
          ? { proofPurpose: verification.proofPurpose, created: verification.created }
          : { errors: verification.errors }),
      }
    : { present: proofPresent, verified: false };
  const report = {
    profile: 'epcis/dte/0.9-offline', valid, ok: valid,
    // A failed check of any kind leaves nothing to rely on.
    authenticated: valid && trust.authenticated,
    reviewRequired: allAlerts.length > 0,
    signature, validity, signer, keyOwner, content,
    errors, warnings, alerts: allAlerts, notices,
    events: valid ? events.map(e => structuredClone(e)) : [],
    subjectCount: Array.isArray(credential?.credentialSubject) ? credential.credentialSubject.length : 0,
    issuer: credential?.issuer ?? null,
    id: credential?.id ?? null,
    proof: proofSummary,
    ...(trust.statusCheck ? { statusCheck: trust.statusCheck } : {}),
    ...(verification ? { keyTrustCaveat: SIGNING_LIMITS[0] } : {}),
    ...(comparison ? { sourceComparison: comparison } : {}),
  };
  if (options.budgetMilestones === true) {
    const budget = budgetBlock(1000, report.subjectCount);
    if (budget) report.budget = budget;
  }
  if (envelopeWanted(options)) {
    const { profile, ok, ...rest } = report;
    const refs = (Array.isArray(credential?.credentialSubject) ? credential.credentialSubject : [])
      .map(ev => ({ eventID: ev && typeof ev === 'object' ? ev.eventID ?? null : null,
        eventTime: ev && typeof ev === 'object' ? ev.eventTime ?? null : null }));
    return {
      schema: 'epcis/dte-verify/3.0-source-advisory',
      source: { count: refs.length, eventRefs: refs },
      advisory: { kind: 'verification-result', profile, ok, ...rest },
      summary: { valid: report.valid, errors: report.errors.length, warnings: report.warnings.length,
        events: report.events.length, digest: 'sha256:' + sha256Hex(canonicalJson(report)) },
    };
  }
  return report;
}

// The events of an envelope whose shape is right. An expired one still holds
// its events, so time and signature are not asked for here.
function extractEvents(credential) {
  const errors = [];
  const events = readEnvelope(credential, (code, path, message) => errors.push(message));
  check(errors.length === 0, 'credential', errors[0] || 'invalid DigitalTraceabilityEvent credential', 'InvalidInput');
  return events.map(e => structuredClone(e));
}

// ---------------------------------------------------------------------------
// Hash URI masking (GS1 VC white paper style connectivity projection)
// ---------------------------------------------------------------------------

// What was read, and which parts of the wrapping are not in the result.
function readInputs(input) {
  const events = [], removed = [];
  const left = (path, value, kept, known) => {
    for (const key of Object.keys(value)) {
      if (!kept.includes(key)) removed.push(path + '.' + (known.includes(key) ? key : key.includes(':') ? '<extension>' : '<unknown>'));
    }
  };
  (Array.isArray(input) ? input : [input]).forEach((item, i) => {
    if (item?.type === 'EPCISDocument' || item?.type === 'EPCISQueryDocument') {
      events.push(...validateDocument(item, true));
      left('document', item, ['type', 'epcisBody'],
        ['@context', 'schemaVersion', 'creationDate', 'id', 'sender', 'receiver', 'instanceIdentifier', 'epcisHeader']);
      if (item.epcisBody.queryResults) left('document.queryResults', item.epcisBody.queryResults, ['resultsBody'], ['queryName', 'subscriptionID']);
    } else if (item?.credentialSubject) {
      events.push(...extractEvents(item));
      left('envelope', item, ['credentialSubject'], ['@context', 'type', 'id', 'issuer', 'name', 'validFrom', 'validUntil', 'proof', 'budget']);
    } else {
      check(TYPES.includes(item?.type), 'input[' + i + ']',
        'expected an EPCISDocument, an EPCISQueryDocument, a DigitalTraceabilityEvent envelope or one EPCIS event', 'InvalidInput');
      events.push(item);
    }
  });
  return { events, removed };
}

function partyLookup(partyMap) {
  if (partyMap === undefined) return () => undefined;
  const byKey = new Map(Object.entries(object(partyMap, 'partyMap')).map(([id, did]) => [keyOf(id), uri(did, 'partyMap')]));
  return value => (Object.hasOwn(partyMap, value) ? partyMap[value] : byKey.get(keyOf(value)));
}

/**
 * Events with every identifier replaced by a hash and everything unknown
 * removed (masking.cjs says what may stay). options: secret, or
 * allowGuessable for the unkeyed hash of earlier versions; partyMap from an
 * identifier to the DID that may be shown instead.
 */
function maskEvents(input, options = {}) {
  const masker = createMasker(options);
  const { events, removed } = readInputs(input);
  const party = partyLookup(options.partyMap);
  const masking = { kept: {}, hashed: {}, mapped: {}, removed: {} };
  const count = (kind, path) => { masking[kind][path] = (masking[kind][path] || 0) + 1; };
  for (const path of removed) count('removed', path);
  const unmapped = {};
  const sink = { count, hide(value, path, isParty) {
    const shown = isParty ? party(value) : undefined;
    if (shown !== undefined) {
      count('mapped', path);
      return shown;
    }
    if (isParty) unmapped[path] = (unmapped[path] || 0) + 1;
    count('hashed', path);
    return masker.hash(value);
  } };
  const masked = events.map(ev => maskEvent(ev, sink));
  const total = counts => Object.values(counts).reduce((a, b) => a + b, 0);
  const summary = { events: masked.length, hashedValues: total(masking.hashed), mappedParties: total(masking.mapped),
    unmappedParties: total(unmapped), removedFields: total(masking.removed) };
  const alerts = [...masker.alerts], notices = [];
  if (!events.length) alerts.unshift(entry('NO_EVENTS', 'there is no event in the input, so the masked file holds none'));
  if (summary.unmappedParties) {
    notices.push({ reason: 'UNMAPPED_PARTY', detail: 'places and parties without an entry in the party map were hashed',
      count: summary.unmappedParties, examples: Object.keys(unmapped) });
  }
  const head = { scheme: masker.scheme, hashTag: masker.tag, ...(masker.secretId ? { secretId: masker.secretId } : {}) };
  const result = {
    schema: MASK_SCHEMA, ...head, reviewRequired: alerts.length > 0, alerts, notices,
    events: masked, masking, summary,
  };
  if (options.budgetMilestones === true) {
    const budget = budgetBlock(1000, masked.length);
    if (budget) result.budget = budget;
  }
  if (envelopeWanted(options)) {
    const { schema, summary: totals, ...rest } = result;
    void schema;
    return {
      schema: 'epcis/dte-mask/3.0-source-advisory',
      // The masked event IDs: an event ID can be a hash of the hidden content.
      source: { count: masked.length, eventRefs: masked.map(ev => ({ eventID: ev.eventID ?? null, eventTime: ev.eventTime ?? null })) },
      advisory: { kind: 'masked-projection', ...rest },
      summary: { ...totals, digest: 'sha256:' + sha256Hex(canonicalJson(result)) },
    };
  }
  return result;
}

// The fields that version 1.0 of the masked file replaced.
const LEGACY_FIELDS = /^(?:epcList|childEPCs|inputEPCList|outputEPCList)\[\]$|^parentID$|QuantityList\[\]\.epcClass$|^quantityList\[\]\.epcClass$|^(?:readPoint|bizLocation)\.id$|^(?:source|destination|bizTransaction)List\[\]\.(?:source|destination|bizTransaction)$|\.deviceID$/;

// Every value that masking hashes: identifiers, event IDs, links and private
// vocabulary.
function collectIdentifiers(input, { legacy = false } = {}) {
  const found = readInputs(input).events.flatMap(hiddenValues).filter(x => !legacy || LEGACY_FIELDS.test(x.path));
  return [...new Set(found.map(x => x.value))].sort();
}

function collectHashOccurrences(events) {
  const found = new Map();
  const walk = (value, path, eventID) => {
    if (typeof value === 'string') {
      if (value.startsWith(HASH_PREFIX) || value.startsWith(KEYED_PREFIX)) {
        if (!found.has(value)) found.set(value, { eventIDs: new Set(), fields: new Set() });
        const slot = found.get(value);
        if (eventID) slot.eventIDs.add(eventID);
        slot.fields.add(path);
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach((v, i) => walk(v, path + '[' + i + ']', eventID)); return; }
    if (value && typeof value === 'object') {
      const id = typeof value.eventID === 'string' ? value.eventID : eventID;
      for (const [k, v] of Object.entries(value)) walk(v, path ? path + '.' + k : k, id);
    }
  };
  events.forEach((ev, i) => walk(ev, 'events[' + i + ']', ev?.eventID));
  return found;
}

// Where a masked file names goods or an event. Places, parties, devices and
// orders are named elsewhere, and two unrelated deliveries can share them.
const GOODS_OR_EVENT = /\.(?:epcList|childEPCs|inputEPCList|outputEPCList|correctiveEventIDs)\[\d+\]$|\.(?:parentID|epcClass|eventID|transformationID)$/;
// A room can be the parent of the devices in it, and a product number without a
// lot or a serial number stands on every delivery of that product.
function namesGoodsOrEvent({ uri: value, fields: at }) {
  const { scheme, level } = describe(value);
  return at.some(f => GOODS_OR_EVENT.test(f)) && !at.some(f => /\.(?:readPoint|bizLocation)\.id$/.test(f)) &&
    level !== 'class' && !['sgln', 'pgln', 'gsrn', 'gsrnp'].includes(scheme);
}

/**
 * Which of the candidates (URIs, or the documents that hold them) occur in a
 * masked file. A file that was masked with a secret can only be compared by
 * somebody who has it, and a wrong secret is an error, not "not linked".
 * goodsOrEventMatched says whether a match names goods (an item, a lot or a
 * container) or an event. A whole document that only shares its places or its
 * product numbers with the file needs a look.
 */
function verifyConnectivity(maskedInput, candidates, options = {}) {
  const holder = maskedInput?.advisory ?? maskedInput;
  const events = Array.isArray(holder?.events) ? holder.events
    : Array.isArray(maskedInput) ? maskedInput : readInputs(maskedInput).events;
  const found = collectHashOccurrences(events);
  const keyed = [...found.keys()].some(h => h.startsWith(KEYED_PREFIX));
  check(found.size > 0, 'masked', 'the file holds no masked values', 'InvalidInput');
  check(!keyed || ![...found.keys()].some(h => h.startsWith(HASH_PREFIX)), 'masked', 'the file mixes keyed and unkeyed hashes', 'InvalidInput');
  check(!keyed || options.secret !== undefined, 'secret', 'the file was masked with a secret; supply it with --secret-file', 'InvalidInput');
  check(keyed || options.secret === undefined, 'secret', 'the file was masked without a secret; leave --secret-file out', 'InvalidInput');
  check(!keyed || holder?.secretId === undefined || holder.secretId === secretIdOf(options.secret), 'secret',
    'this is not the secret that the file was masked with', 'InvalidInput');
  const masker = createMasker({ tag: options.tag || holder?.hashTag, ...(keyed ? { secret: options.secret } : { allowGuessable: true }) });
  const single = Array.isArray(candidates) && candidates.every(c => typeof c === 'string');
  const list = single ? candidates : collectIdentifiers(candidates, { legacy: holder?.schema === LEGACY_MASK_SCHEMA });
  const matches = [], unmatched = [];
  for (const candidate of [...new Set(list)]) {
    const slot = found.get(masker.hash(candidate)) || found.get(masker.before(candidate));
    if (slot) matches.push({ uri: candidate, eventIDs: [...slot.eventIDs].sort(), fields: [...slot.fields].sort() });
    else unmatched.push(candidate);
  }
  const goodsOrEventMatched = matches.some(namesGoodsOrEvent);
  const alerts = [].concat(candidates).every(isEmpty) ? [entry('NO_EVENTS', 'there is no event in the documents, so nothing was compared with the masked file')]
    : single || goodsOrEventMatched || !matches.length ? []
    : [entry('NO_GOODS_OR_EVENT_MATCHED', 'the document and the masked file share only places, parties, product numbers without a lot or serial number or the like, and no goods and no event. That does not show that they are about the same delivery',
      { count: matches.length, fields: [...new Set(matches.flatMap(m => m.fields.map(f => f.replace(/^events\[\d+\]\./, '').replace(/\[\d+\]/g, '[]'))))].slice(0, 5) })];
  return { schema: 'epcis/dte-connectivity/1.1', scheme: masker.scheme, linked: matches.length > 0, ok: matches.length > 0, goodsOrEventMatched,
    reviewRequired: alerts.length > 0, alerts,
    candidates: new Set(list).size, matches, unmatched };
}

// ---------------------------------------------------------------------------
// Salted SHA-256 field commitment helper (selective disclosure groundwork)
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function commitValue(value, options = {}) {
  const tag = options.tag || 'epcis-commit-v1';
  const salt = options.salt === undefined ? randomBytes(16).toString('hex') : options.salt;
  check(typeof salt === 'string' && salt.length >= 8, 'salt', 'salt must be at least 8 characters', 'InvalidInput');
  const digest = sha256Hex(tag + '\n' + salt + '\n' + canonicalJson(value));
  return { schema: 'epcis/commitment/1', algorithm: 'sha256', tag, salt, digest };
}

function verifyCommitment(value, commitment) {
  if (!commitment || typeof commitment !== 'object' || commitment.algorithm !== 'sha256' ||
      typeof commitment.tag !== 'string' || typeof commitment.salt !== 'string' ||
      !/^[0-9a-f]{64}$/.test(commitment.digest)) return false;
  const expected = sha256Hex(commitment.tag + '\n' + commitment.salt + '\n' + canonicalJson(value));
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(commitment.digest, 'hex'));
}

module.exports = {
  CREDENTIAL_CONTEXT, UNTP_CONTEXT, HASH_PREFIX, HASH_TAG, KEYED_PREFIX, MASK_SCHEMA,
  wrapDte, verifyDte, extractEvents, credentialContext,
  hashUri, maskEvents, collectIdentifiers, verifyConnectivity, isEmpty,
  canonicalJson, commitValue, verifyCommitment, budgetBlock, BUDGET_THRESHOLDS,
};
