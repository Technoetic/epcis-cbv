'use strict';

// Opt-in Offline UNTP DPP / DCC Verifier, RFC 9264 Linkset / IDR Adapter &
// CBV 2.1 (Draft) Event Hash Comparator (v0.21.0).
//
// Standards & references implemented offline with zero network calls:
//  - UNTP Digital Product Passport (DPP) & Digital Conformity Credential (DCC)
//  - UNTP Identity Resolver (IDR) & RFC 9264 application/linkset+json
//  - GS1 Digital Link Resolver CE link-type hygiene & ISO/IEC 19987/19988:2024
//  - CBV 2.1 (draft) Event Hash canonicalization deltas per
//    openepcis/openepcis-event-hash-generator CbvBehavior.java
//
// Kept separate from hash.cjs so RULE_FILES (CBV 2.0 receipt binding) stays
// 100% untouched.

const { createHash } = require('node:crypto');
const { CBV, CANONICAL, check, ProfileError, object, uri, instant } = require('./profile.cjs');
const { VOC, lookup } = require('./cbv/catalog.cjs');
const { PRIMARY, numberOf, dlEncode, readLink, inspectIdentifier } = require('./digitallink.cjs');
const { describe, keyOf } = require('./identity.cjs');
const { validateEvent } = require('./validate.cjs');
const { history } = require('./history.cjs');
const { eventHash, preHash } = require('./hash.cjs');
const { CREDENTIAL_CONTEXT, extractEvents } = require('./dte.cjs');
const { assessTrust, alertsFrom, moment, entry, SIGNING_LIMITS } = require('./signing.cjs');

const UNTP_VERIFICATION_SCHEMA = 'epcis/untp-verification/1.0';
const LINKSET_AUDIT_SCHEMA = 'epcis/linkset-audit/1.0';
const HASH_COMPARE_SCHEMA = 'epcis/hash-cbv-compare/1.0';

const UNTP_CONTEXT_RE = /^https:\/\/(?:vocabulary\.uncefact\.org|test\.uncefact\.org\/vocabulary)\/untp\/[^/?#]+(?:\/[^?#]*)?$/;
const GRANULARITY_LEVELS = new Set(['item', 'batch', 'model']);
const KNOWN_LINK_REL_RE = /^(?:https:\/\/ref\.gs1\.org\/voc\/|https:\/\/vocabulary\.uncefact\.org\/untp\/|gs1:|untp:|describedby|canonical|alternate|related|item|collection|status)/;

const UNTP_ADAPTER_LIMITS = Object.freeze([
  'Offline structural and cryptographic verification only: no DID document, remote @context, Identity Resolver endpoint or external certificate authority is contacted.',
  'A structurally valid UNTP DPP or DCC verifies envelope integrity and optional Ed25519 signature/status-list checks; it does not certify legal product compliance or accredited conformity.',
  'CBV 2.1 Event Hash rules implemented here reflect the public GS1 draft behavior (openepcis-event-hash-generator CbvBehavior) and may change before final publication; CBV 2.0 remains the default.',
]);

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// 1. Offline UNTP Digital Product Passport (DPP) & Conformity Credential (DCC)
// ---------------------------------------------------------------------------

function checkUntpEnvelope(credential, err) {
  object(credential, 'credential');
  const ctx = credential['@context'];
  if (!Array.isArray(ctx) || ctx.length < 2) {
    err('CONTEXT', '@context', 'expected [@context: W3C VC v2, UNTP context, ...]');
  } else {
    if (ctx[0] !== CREDENTIAL_CONTEXT) {
      err('CONTEXT', '@context[0]', 'first context must be ' + CREDENTIAL_CONTEXT);
    }
    const hasUntp = ctx.slice(1).some(x => typeof x === 'string' && UNTP_CONTEXT_RE.test(x));
    if (!hasUntp) {
      err('CONTEXT', '@context', 'expected a pinned UNTP vocabulary context URL');
    }
  }
  try { uri(credential.id, 'id'); } catch (e) { err('ID', 'id', e.reason || e.message); }

  const issuer = credential.issuer;
  if (!issuer || typeof issuer !== 'object' || Array.isArray(issuer)) {
    err('ISSUER', 'issuer', 'issuer must be a CredentialIssuer object');
  } else {
    if (typeof issuer.id !== 'string' || !/^did:[a-z0-9]+:.+/i.test(issuer.id)) {
      err('ISSUER_ID', 'issuer.id', 'issuer.id must be a W3C DID');
    } else {
      try { uri(issuer.id, 'issuer.id'); }
      catch (e) { err('ISSUER_ID', 'issuer.id', e.reason || e.message); }
    }
    if (typeof issuer.name !== 'string' || !issuer.name.trim()) {
      err('ISSUER_NAME', 'issuer.name', 'issuer.name is required');
    }
  }

  let from = null, until = null;
  if (credential.validFrom !== undefined) {
    try { from = moment(credential.validFrom, 'validFrom'); } catch (e) { err('VALID_FROM', 'validFrom', e.reason || e.message); }
  }
  if (credential.validUntil !== undefined) {
    try { until = moment(credential.validUntil, 'validUntil'); } catch (e) { err('VALID_UNTIL', 'validUntil', e.reason || e.message); }
  }
  if (from !== null && until !== null && until < from) {
    err('VALIDITY_ORDER', 'validUntil', 'validUntil precedes validFrom');
  }
}

function collectDteIdsAndGoods(dteDocs) {
  const credentialIds = new Set();
  const epcisDocs = [];
  for (const doc of dteDocs || []) {
    if (doc?.id) credentialIds.add(doc.id);
    if (doc?.credentialSubject) {
      const evs = extractEvents(doc);
      const ctxArr = Array.isArray(doc['@context']) ? doc['@context'] : [];
      const extObj = ctxArr.find(item => item !== null && typeof item === 'object' && !Array.isArray(item));
      epcisDocs.push({
        '@context': extObj ? [CANONICAL, structuredClone(extObj)] : [CANONICAL],
        type: 'EPCISDocument',
        schemaVersion: '2.0',
        creationDate: '2026-01-01T00:00:00Z',
        epcisBody: { eventList: evs },
      });
    } else if (doc?.type === 'EPCISDocument' || doc?.type === 'EPCISQueryDocument') {
      epcisDocs.push(doc);
    }
  }
  const goodsKeys = new Set();
  if (epcisDocs.length > 0) {
    const h = history(epcisDocs);
    for (const ev of h.effective) {
      for (const f of ['epcList', 'childEPCs', 'inputEPCList', 'outputEPCList']) {
        for (const id of ev[f] || []) goodsKeys.add(keyOf(id));
      }
      if (ev.parentID) goodsKeys.add(keyOf(ev.parentID));
      for (const f of ['quantityList', 'childQuantityList', 'inputQuantityList', 'outputQuantityList']) {
        for (const q of ev[f] || []) if (q?.epcClass) goodsKeys.add(keyOf(q.epcClass));
      }
    }
  }
  return { credentialIds, goodsKeys };
}

function verifyDppSubject(subject, err, warn, options) {
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    err('SUBJECT', 'credentialSubject', 'DPP credentialSubject must be an object');
    return { productId: null, granularityLevel: null, crossCheck: null };
  }
  let productId = null;
  const product = subject.product;
  if (!product || typeof product !== 'object' || Array.isArray(product)) {
    err('PRODUCT', 'credentialSubject.product', 'DPP requires credentialSubject.product');
  } else {
    try {
      uri(product.id, 'credentialSubject.product.id');
      productId = product.id;
      const desc = describe(product.id);
      if (desc.problem) err('INVALID_PRODUCT_DIGITAL_LINK', 'credentialSubject.product.id', desc.problem);
    } catch (e) {
      err('PRODUCT_ID', 'credentialSubject.product.id', e.reason || e.message);
    }
    if (typeof product.name !== 'string' || !product.name.trim()) {
      err('PRODUCT_NAME', 'credentialSubject.product.name', 'product.name is required');
    }
  }

  let granularityLevel = null;
  if (subject.granularityLevel !== undefined) {
    if (!GRANULARITY_LEVELS.has(subject.granularityLevel)) {
      err('INVALID_GRANULARITY_LEVEL', 'credentialSubject.granularityLevel',
        'granularityLevel must be item, batch or model');
    } else {
      granularityLevel = subject.granularityLevel;
    }
  }

  if (subject.materialsProvenance !== undefined) {
    if (!Array.isArray(subject.materialsProvenance)) {
      err('MATERIALS', 'credentialSubject.materialsProvenance', 'expected an array');
    } else {
      let sum = 0;
      for (let i = 0; i < subject.materialsProvenance.length; i++) {
        const m = subject.materialsProvenance[i];
        const p = `credentialSubject.materialsProvenance[${i}]`;
        if (!m || typeof m !== 'object') { err('MATERIALS', p, 'expected object'); continue; }
        if (m.massFraction !== undefined) {
          const mf = m.massFraction;
          if (typeof mf !== 'number' || !Number.isFinite(mf) || mf < 0 || mf > 1) {
            err('INVALID_MASS_FRACTION', p + '.massFraction', 'massFraction must be a number in [0, 1]');
          } else {
            sum += mf;
          }
        }
      }
      if (sum > 1.0001) {
        err('MASS_FRACTION_SUM_EXCEEDS_ONE', 'credentialSubject.materialsProvenance',
          `sum of massFraction (${Number(sum.toFixed(6))}) exceeds 1.0`);
      }
    }
  }

  if (subject.conformityClaim !== undefined) {
    if (!Array.isArray(subject.conformityClaim)) {
      err('CONFORMITY_CLAIM', 'credentialSubject.conformityClaim', 'expected an array');
    } else {
      for (let i = 0; i < subject.conformityClaim.length; i++) {
        const c = subject.conformityClaim[i];
        const p = `credentialSubject.conformityClaim[${i}]`;
        if (!c || typeof c !== 'object') { err('CONFORMITY_CLAIM', p, 'expected object'); continue; }
        if (typeof c.conformityTopic !== 'string' || !c.conformityTopic) {
          err('CONFORMITY_TOPIC', p + '.conformityTopic', 'conformityTopic is required');
        }
        if (typeof c.conformance !== 'boolean') {
          err('CONFORMANCE_FLAG', p + '.conformance', 'conformance must be boolean');
        }
      }
    }
  }

  let crossCheck = null;
  if (options.dteDocuments !== undefined) {
    const { credentialIds, goodsKeys } = collectDteIdsAndGoods(options.dteDocuments);
    const refs = [];
    for (const ti of Array.isArray(subject.traceabilityInformation) ? subject.traceabilityInformation : []) {
      for (const link of Array.isArray(ti?.traceabilityEvent) ? ti.traceabilityEvent : []) {
        if (typeof link?.linkURL === 'string') refs.push(link.linkURL);
        else if (typeof link?.id === 'string') refs.push(link.id);
      }
    }
    const matchedRefs = refs.filter(r => credentialIds.has(r));
    const missingRefs = refs.filter(r => !credentialIds.has(r));
    const productMatched = productId !== null && goodsKeys.has(keyOf(productId));
    if (missingRefs.length > 0) {
      warn('DTE_LINK_UNMATCHED', 'credentialSubject.traceabilityInformation',
        `${missingRefs.length} traceability reference(s) not present among supplied DTE files`);
    }
    if (productId !== null && !productMatched) {
      err('DTE_PRODUCT_NOT_FOUND', 'credentialSubject.product.id',
        'DPP product.id was not observed in supplied DTE/EPCIS events');
    }
    crossCheck = { suppliedDtes: options.dteDocuments.length, productMatched, matchedRefs, missingRefs };
  }

  return { productId, granularityLevel, crossCheck };
}

function verifyDccSubject(subject, err, options) {
  if (!subject || typeof subject !== 'object' || Array.isArray(subject)) {
    err('SUBJECT', 'credentialSubject', 'DCC credentialSubject must be an object');
    return { productId: null, crossCheck: null };
  }
  const assessedProducts = [];
  if (!Array.isArray(subject.assessment) || subject.assessment.length === 0) {
    err('ASSESSMENT', 'credentialSubject.assessment', 'DCC requires a non-empty assessment array');
  } else {
    for (let i = 0; i < subject.assessment.length; i++) {
      const a = subject.assessment[i];
      const p = `credentialSubject.assessment[${i}]`;
      if (!a || typeof a !== 'object') { err('ASSESSMENT', p, 'expected object'); continue; }
      if (typeof a.conformityTopic !== 'string' || !a.conformityTopic) {
        err('CONFORMITY_TOPIC', p + '.conformityTopic', 'conformityTopic is required');
      }
      if (typeof a.conformance !== 'boolean') {
        err('CONFORMANCE_FLAG', p + '.conformance', 'conformance must be boolean');
      }
      if (Array.isArray(a.assessedProduct)) {
        for (let j = 0; j < a.assessedProduct.length; j++) {
          const prod = a.assessedProduct[j];
          const pid = typeof prod === 'string' ? prod : prod?.id;
          try { uri(pid, `${p}.assessedProduct[${j}]`); assessedProducts.push(pid); }
          catch (e) { err('ASSESSED_PRODUCT_ID', `${p}.assessedProduct[${j}]`, e.reason || e.message); }
        }
      }
    }
  }

  let crossCheck = null;
  if (options.dpp !== undefined) {
    const dppProductId = options.dpp?.credentialSubject?.product?.id ?? null;
    const assessedKeys = new Set(assessedProducts.map(keyOf));
    const matchesDpp = dppProductId !== null && assessedKeys.has(keyOf(dppProductId));
    if (!matchesDpp) {
      err('DCC_DPP_PRODUCT_MISMATCH', 'credentialSubject.assessment',
        'DCC assessedProduct list does not include the supplied DPP product.id');
    }
    crossCheck = { dppProductId, assessedProducts: [...new Set(assessedProducts)].sort(compareText), matchesDpp };
  }
  return { productId: assessedProducts[0] ?? null, crossCheck };
}

/**
 * Offline structural + cryptographic verification for UNTP DPP & DCC credentials.
 */
function verifyUntp(credential, options = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  const warn = (code, path, message) => warnings.push({ code, path, message });

  const trust = assessTrust(credential, options);
  const { signature, validity, signer, keyOwner, verification } = trust;

  let credentialKind = 'unknown';
  let productId = null;
  let granularityLevel = null;
  let crossCheck = null;

  try {
    checkUntpEnvelope(credential, err);
    const types = Array.isArray(credential.type) ? credential.type : [];
    if (!types.includes('VerifiableCredential')) {
      err('TYPE', 'type', 'type must include VerifiableCredential');
    }
    if (types.includes('DigitalProductPassport')) {
      credentialKind = 'DPP';
      ({ productId, granularityLevel, crossCheck } = verifyDppSubject(credential.credentialSubject, err, warn, options));
    } else if (types.includes('DigitalConformityCredential')) {
      credentialKind = 'DCC';
      ({ productId, crossCheck } = verifyDccSubject(credential.credentialSubject, err, options));
    } else {
      err('TYPE', 'type', 'expected DigitalProductPassport or DigitalConformityCredential type');
    }
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    err(e.code || 'INVALID_CREDENTIAL', e.path || 'credential', e.reason || e.message);
  }

  const proofErrors = trust.errors.filter(e => verification?.errors.includes(e));
  const alerts = [...trust.alerts];
  const notices = [...trust.notices];

  if (signature === 'absent') {
    if (verification) err('PROOF_MISSING', 'proof', 'verifyKey was supplied, but credential has no proof');
    else {
      warn('UNSIGNED_ENVELOPE', 'proof', 'credential has no proof; authenticity is not established');
      notices.push(entry('UNSIGNED_ENVELOPE', 'the credential carries no signature, so nothing shows who issued it'));
    }
  } else if (proofErrors.length) {
    err(signature === 'not-checked' ? 'PROOF_NOT_SUPPORTED' : 'PROOF_INVALID', 'proof',
      proofErrors.map(e => `${e.code}: ${e.detail}`).join('; '));
  } else if (signature === 'not-checked') {
    warn('PROOF_NOT_VERIFIED', 'proof', 'a signature is present and was not checked; supply --verify-key');
  }
  for (const w of warnings) {
    if (w.code === 'DTE_LINK_UNMATCHED') alerts.push(entry(w.code, w.message));
  }
  for (const e of trust.errors) {
    if (!proofErrors.includes(e)) err(e.code, e.code.startsWith('STATUS_') ? 'credentialStatus' : 'proof', e.detail);
  }

  const valid = errors.length === 0;
  const verified = signature === 'verified';
  const allAlerts = alertsFrom(errors, alerts);
  const proofPresent = credential !== null && typeof credential === 'object' && credential.proof !== undefined;

  return {
    schema: UNTP_VERIFICATION_SCHEMA,
    credentialKind,
    valid,
    ok: valid,
    authenticated: valid && trust.authenticated,
    reviewRequired: allAlerts.length > 0,
    signature,
    validity,
    signer,
    keyOwner,
    id: credential?.id ?? null,
    issuer: credential?.issuer ?? null,
    productId,
    ...(granularityLevel !== null ? { granularityLevel } : {}),
    ...(crossCheck !== null ? { crossCheck } : {}),
    errors,
    warnings,
    alerts: allAlerts,
    notices,
    proof: verification
      ? {
          present: proofPresent,
          verified,
          cryptosuite: verification.cryptosuite,
          verificationMethod: verification.verificationMethod,
          ...(verified ? { proofPurpose: verification.proofPurpose, created: verification.created } : { errors: verification.errors }),
        }
      : { present: proofPresent, verified: false },
    ...(trust.statusCheck ? { statusCheck: trust.statusCheck } : {}),
    ...(verification ? { keyTrustCaveat: SIGNING_LIMITS[0] } : {}),
    limits: [...UNTP_ADAPTER_LIMITS],
  };
}

// ---------------------------------------------------------------------------
// 2. RFC 9264 application/linkset+json & UNTP Identity Resolver (IDR) Adapter
// ---------------------------------------------------------------------------

function buildLinkset(entries) {
  check(Array.isArray(entries) && entries.length > 0 && entries.length <= 256,
    'entries', 'supply 1..256 linkset context objects', 'InvalidInput');
  const linkset = entries.map((item, i) => {
    object(item, `entries[${i}]`);
    uri(item.anchor, `entries[${i}].anchor`);
    check(!item.anchor.includes('#'), `entries[${i}].anchor`, 'anchor must not contain a URI fragment', 'InvalidInput');
    const out = { anchor: item.anchor };
    for (const [rel, targets] of Object.entries(item)) {
      if (rel === 'anchor') continue;
      check(Array.isArray(targets) && targets.length > 0, `entries[${i}].${rel}`,
        'relation targets must be a non-empty array', 'InvalidInput');
      out[rel] = targets.map((t, j) => {
        object(t, `entries[${i}].${rel}[${j}]`);
        uri(t.href, `entries[${i}].${rel}[${j}].href`);
        const clean = { href: t.href };
        if (t.type !== undefined) clean.type = String(t.type);
        if (t.title !== undefined) clean.title = String(t.title);
        if (t.hreflang !== undefined) clean.hreflang = Array.isArray(t.hreflang) ? [...t.hreflang] : [String(t.hreflang)];
        return clean;
      });
    }
    return out;
  });
  return { linkset };
}

function credentialSubjectKeys(cred) {
  const keys = new Set();
  let recognized = false;
  if (!cred || typeof cred !== 'object') return { recognized, keys };
  const types = [].concat(cred.type || []);
  const sub = cred.credentialSubject;
  if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
    if (sub.product !== undefined || types.includes('DigitalProductPassport')) {
      recognized = true;
      if (typeof sub.product?.id === 'string') keys.add(keyOf(sub.product.id));
    }
    if (Array.isArray(sub.assessment) || types.includes('DigitalConformityCredential')) {
      recognized = true;
      for (const a of Array.isArray(sub.assessment) ? sub.assessment : []) {
        for (const prod of Array.isArray(a?.assessedProduct) ? a.assessedProduct : []) {
          const pid = typeof prod === 'string' ? prod : prod?.id;
          if (typeof pid === 'string') keys.add(keyOf(pid));
        }
      }
    }
  } else if (types.includes('DigitalTraceabilityEvent') && Array.isArray(sub)) {
    recognized = true;
    try {
      const { goodsKeys } = collectDteIdsAndGoods([cred]);
      for (const k of goodsKeys) keys.add(k);
    } catch { /* recognized DTE with unreadable subject fails closed via empty keys */ }
  }
  return { recognized, keys };
}

function validAbsoluteUri(value, path) {
  try { uri(value, path); return true; } catch { return false; }
}

function auditLinkset(doc, options = {}) {
  object(doc, 'linkset');
  check(Array.isArray(doc.linkset), 'linkset', 'expected RFC 9264 { linkset: [...] } object', 'InvalidInput');
  const allowHttp = options.allowHttp === true;
  const credentials = Array.isArray(options.credentials) ? options.credentials : [];
  const credById = new Map();
  for (const c of credentials) {
    if (c?.id) credById.set(c.id, c);
  }

  const findings = [];
  const notices = [];
  const addFinding = (severity, code, path, detail) => findings.push({ severity, code, path, detail });

  let totalTargets = 0;
  let gs1Anchors = 0;
  let matchedCredentials = 0;

  if (doc.linkset.length === 0) {
    addFinding('error', 'EMPTY_LINKSET', 'linkset', 'linkset array must contain at least one context object');
  }

  for (let i = 0; i < doc.linkset.length; i++) {
    const ctxObj = doc.linkset[i];
    const p = `linkset[${i}]`;
    if (!ctxObj || typeof ctxObj !== 'object' || Array.isArray(ctxObj)) {
      addFinding('error', 'INVALID_CONTEXT_OBJECT', p, 'expected a JSON object');
      continue;
    }
    const anchorValid = typeof ctxObj.anchor === 'string' && validAbsoluteUri(ctxObj.anchor, p + '.anchor') &&
      /^(?:https?|urn|did):/i.test(ctxObj.anchor);
    if (!anchorValid) {
      addFinding('error', 'INVALID_ANCHOR', p + '.anchor', 'anchor must be a valid https/http/urn/did URI without whitespace or control characters');
    } else {
      if (ctxObj.anchor.includes('#')) {
        addFinding('error', 'FRAGMENT_IN_ANCHOR', p + '.anchor', 'RFC 9264 / GS1 anchor must not contain a fragment');
      }
      const desc = describe(ctxObj.anchor);
      if (desc.problem) {
        addFinding('error', 'INVALID_GS1_ANCHOR', p + '.anchor', desc.problem);
      } else if (desc.gs1) {
        gs1Anchors++;
        const insp = inspectIdentifier(ctxObj.anchor);
        if (!insp.ok) addFinding('error', 'INVALID_GS1_ANCHOR', p + '.anchor', insp.reason || 'invalid GS1 Digital Link');
      }
    }

    const relKeys = Object.keys(ctxObj).filter(k => k !== 'anchor');
    if (relKeys.length === 0) {
      addFinding('warning', 'ANCHOR_WITHOUT_LINKS', p, 'linkset context object defines no link relations');
    }

    for (const rel of relKeys) {
      const rp = `${p}.${rel}`;
      if (!KNOWN_LINK_REL_RE.test(rel)) {
        notices.push(entry('UNRECOGNIZED_LINK_TYPE', `relation "${rel}" is outside GS1/UNTP/standard link types`, { path: rp }));
      }
      const targets = ctxObj[rel];
      if (!Array.isArray(targets) || targets.length === 0) {
        addFinding('error', 'INVALID_TARGET_LIST', rp, 'relation value must be a non-empty array of target objects');
        continue;
      }
      const seenHrefs = new Set();
      for (let j = 0; j < targets.length; j++) {
        const t = targets[j];
        const tp = `${rp}[${j}]`;
        totalTargets++;
        if (!t || typeof t !== 'object' || Array.isArray(t)) {
          addFinding('error', 'INVALID_TARGET', tp, 'target must be an object with href');
          continue;
        }
        if (typeof t.href !== 'string' || !validAbsoluteUri(t.href, tp + '.href')) {
          addFinding('error', 'INVALID_HREF', tp + '.href', 'href must be a valid absolute URI without whitespace or control characters');
          continue;
        }
        if (!/^https?:\/\//i.test(t.href)) {
          addFinding('error', 'UNSUPPORTED_HREF_SCHEME', tp + '.href', 'target href must use https:// (or http:// with --allow-http)');
          continue;
        }
        if (/^http:\/\//i.test(t.href) && !allowHttp) {
          addFinding('warning', 'NON_HTTPS_TARGET', tp + '.href', 'target href uses unencrypted http://');
        }
        if (seenHrefs.has(t.href)) {
          addFinding('warning', 'DUPLICATE_HREF_FOR_REL', tp + '.href', `duplicate target href "${t.href}" under ${rel}`);
        }
        seenHrefs.add(t.href);

        if (credentials.length > 0 && credById.has(t.href)) {
          matchedCredentials++;
          const c = credById.get(t.href);
          const info = credentialSubjectKeys(c);
          if (anchorValid && info.recognized && !info.keys.has(keyOf(ctxObj.anchor))) {
            addFinding('error', 'LINKED_CREDENTIAL_ANCHOR_MISMATCH', tp + '.href',
              `linked credential subjects do not match linkset anchor (${ctxObj.anchor})`);
          }
        }
      }
    }
  }

  const errors = findings.filter(f => f.severity === 'error');
  const warnings = findings.filter(f => f.severity === 'warning');
  const byCode = new Map();
  for (const f of findings) {
    if (!byCode.has(f.code)) byCode.set(f.code, []);
    byCode.get(f.code).push(f);
  }
  const alerts = [...byCode].map(([code, list]) =>
    entry(code, list[0].detail, { count: list.length, examples: list.slice(0, 5).map(x => x.path) }));

  return {
    schema: LINKSET_AUDIT_SCHEMA,
    valid: errors.length === 0,
    reviewRequired: alerts.length > 0,
    summary: {
      anchors: doc.linkset.length,
      gs1Anchors,
      targets: totalTargets,
      ...(credentials.length ? { suppliedCredentials: credentials.length, matchedCredentials } : {}),
      errors: errors.length,
      warnings: warnings.length,
    },
    findings,
    alerts,
    notices,
    limits: [UNTP_ADAPTER_LIMITS[0], UNTP_ADAPTER_LIMITS[1]],
  };
}

// ---------------------------------------------------------------------------
// 3. Opt-in CBV 2.1 (Draft) Event Hash Comparator (per openepcis CbvBehavior)
// ---------------------------------------------------------------------------

const bytewise = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const ordered = items => items.sort(bytewise).join('');
const pair = (k, v) => (v === undefined || v === '' ? '' : k + '=' + v);

const QUANTITY = ['epcClass', 'quantity', 'uom'];
const METADATA = 'time startTime endTime deviceID deviceMetadata rawData dataProcessingMethod bizRules'.split(' ');
const REPORT = ('type exception deviceID deviceMetadata rawData dataProcessingMethod time microorganism chemicalSubstance ' +
  'value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom ' +
  'coordinateReferenceSystem').split(' ');
const LEFT_OUT = ['type', 'eventID', 'recordTime', 'errorDeclaration', 'certificationInfo'];
const VOCABULARY = { bizStep: 'BizStep', disposition: 'Disp', type: 'MeasurementType', exception: 'SensorAlertType', component: 'Comp' };
const PREFIXES = { gs1: VOC, cbv: CBV, epcis: 'https://ref.gs1.org/epcis/', cbvmda: 'urn:epcglobal:cbv:mda' };

const HIDDEN21 = /[\ufeff\u0085\u001c-\u001f]/, BLANK21 = /[\s\u0085\u001c-\u001f]/;
const KEY_SHAPE21 = /\/(?:00\/\d{18}|01\/(?:\d{8}|\d{12,14})|(?:253|255)\/\d{13}[^/]*|402\/\d{17}|41[47]\/\d{13}|8003\/\d{14}[^/]*|8006\/\d{18}|801[78]\/\d{18})(?:\/|$)/;
const LITERAL21 = /%(?:21|2[789ABC]|3[ABD])/;
const IRI_FIELDS21 = new Set([
  'id', 'epcClass', 'deviceID', 'deviceMetadata', 'rawData', 'dataProcessingMethod', 'bizRules',
  'microorganism', 'chemicalSubstance', 'uriValue', 'coordinateReferenceSystem',
]);

function namespaces21(ext) {
  const ns = new Map(Object.entries({ ...PREFIXES, ...ext }).filter(([, base]) => typeof base === 'string'));
  check(/^https:\/\/(?:ref\.)?gs1\.org\/voc\/$/.test(ns.get('gs1')), '@context.gs1',
    'gs1 always means the GS1 Web Vocabulary. Give your own namespace another prefix', 'Unsupported');
  return ns.set('gs1', VOC);
}

function trimmed21(value, path) {
  let from = 0, to = value.length;
  while (from < to && BLANK21.test(value[from])) from++;
  while (to > from && BLANK21.test(value[to - 1])) to--;
  const odd = HIDDEN21.exec(value.slice(0, from) + value.slice(to));
  check(!odd, path, 'invisible whitespace at text boundary is not agreed for event hashing', 'Unsupported');
  return value.slice(from, to);
}

function decimal21(text, path) {
  const plain = text.replace(/_/g, '');
  if (!/^[+-]?(?:\p{Nd}+(?:\.\p{Nd}*)?|\.\p{Nd}+)(?:e[+-]?\p{Nd}+)?$/iu.test(plain)) return text;
  check(plain === text && /^[+-]?[0-9.]+$/.test(text), path,
    'a number with an exponent, underscore or non-ASCII digits has no agreed spelling', 'Unsupported');
  let [whole, fraction = ''] = text.replace(/^[+-]/, '').split('.');
  whole = whole.replace(/^0+/, '');
  let end = fraction.length;
  while (fraction[end - 1] === '0') end--;
  fraction = fraction.slice(0, end);
  check(!fraction || (whole + fraction).replace(/^0+/, '').length <= 28, path,
    'a number with more than 28 significant fractional digits has no agreed spelling', 'Unsupported');
  const value = (whole || '0') + (fraction && '.' + fraction);
  check(text[0] !== '-' || value !== '0', path, 'negative zero has no agreed spelling', 'Unsupported');
  return (text[0] === '-' ? '-' : '') + value;
}

function identifier21(value, path) {
  const urn = /^urn:epc:/i.test(value);
  if (!urn && (!/^https?:\/\//i.test(value) || /\s/.test(value))) return value;
  if (!urn && !URL.canParse(value)) return value;
  const [, host, tail] = urn ? [] : /^(https?:\/\/[^/?#]*)([^?#]*)/i.exec(value);
  const link = urn ? null : readLink(value), parts = urn ? [] : tail.split('/').slice(1), first = parts[link?.at];
  const theirs = parts.map((x, i) => (i < parts.length - 1 ? numberOf(x) : x));
  const ours = first === undefined ? theirs : parts.map((x, i) => (i >= link.at && (i - link.at) % 2 === 0 ? numberOf(x) : x));
  const written = urn ? value.replace(/^urn:epc:[a-z]+:[a-z]+:/i, '').replace(/\.\*$/, '') : '/' + ours.join('/');
  const brief = !urn && /\/(?:401|8004|8010)\/\d{4}[^/]*(?:\/8011\/\d+)?$/.exec(written);
  let id = describe(value);
  const read = brief && !id.gs1 && !id.problem;
  if (read) id = describe('https://id.gs1.org' + brief[0]);
  if (read && !id.gs1) return value;
  check(!id.problem, path, 'looks like a GS1 identifier, but: ' + id.problem, 'Unsupported');
  check(urn || !written.endsWith('/') || !(id.gs1 || KEY_SHAPE21.test(written)), path,
    'a GS1 Digital Link must not end in a trailing slash', 'Unsupported');
  if (!id.gs1) {
    if (urn || !KEY_SHAPE21.test(written)) return value;
    check(false, path, 'looks like a GS1 Digital Link, but: ' + (link.near || link.problem).reason, 'Unsupported');
  }
  check(!/^urn:epc:id:(?:sgln|grai|gdti|sgcn):[^.]*\.[^.]*$/i.test(value), path,
    'EPC URN of this scheme requires its last component', 'Unsupported');
  check(!/^https?:[^?]*#/i.test(value), path, 'GS1 Digital Link with fragment has no canonical form', 'Unsupported');
  check(urn || !/\/254\/0(?:\/|$)/.test(written), path, 'omit /254/0 extension on canonical SGLN Digital Link', 'Unsupported');
  const at = read ? parts.length - brief[0].split('/').length + 1 : link?.at;
  check(urn || PRIMARY.map(k => theirs.slice(0, -1).indexOf(k)).find(i => i >= 0) === at || /^https:\/\/id\.gs1\.org$/i.test(host),
    path, 'path contains multiple GS1 key prefixes; write with https://id.gs1.org', 'Unsupported');
  const spelled = urn ? written : ours.slice(at).join('/');
  const escapes = spelled.match(/%../g) || [];
  check(escapes.every(x => /^%[0-9A-F]{2}$/.test(x) && dlEncode(decodeURIComponent(x)) === x && !LITERAL21.test(x)) && (urn || !/[^\w\-.~/%]/.test(spelled)),
    path, 'special character escaping in GS1 identifier is not canonical', 'Unsupported');
  return urn ? id.key.replace(new RegExp(LITERAL21, 'g'), decodeURIComponent) : id.key;
}

function ts21(value, path) {
  const m = typeof value === 'string' && /^([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(trimmed21(value, path));
  const second = m ? Date.parse(m[1] + m[3]) : NaN;
  check(!Number.isNaN(second), path, 'expected a date and time with an offset', 'Unsupported');
  const digits = (m[2] || '').padEnd(4, '0');
  return new Date(second + Number(digits.slice(0, 3)) + (digits[3] >= '5' ? 1 : 0)).toISOString();
}

function canon21(value, path, ns, expandCurie, notes) {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    check(Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER && !Object.is(value, -0),
      path, 'unsupported number for CBV 2.1 hash', 'Unsupported');
    const m = /^(-?)(\d)(?:\.(\d+))?e-(\d+)$/.exec(String(value));
    return m ? m[1] + '0.' + '0'.repeat(m[4] - 1) + m[2] + (m[3] || '') : String(value);
  }
  check(typeof value === 'string', path, 'expected text, number or boolean', 'Unsupported');
  let text = trimmed21(value, path);
  const prefix = text.split(':', 1)[0];
  if (prefix !== text && ns.has(prefix)) {
    const base = ns.get(prefix);
    if (/^https:\/\/(?:ref\.)?gs1\.org\//.test(base)) {
      text = base + text.slice(prefix.length + 1);
    } else if (expandCurie && /^https?:\/\//.test(base)) {
      text = base + text.slice(prefix.length + 1);
      notes.add('expanded_curie');
    }
  }
  if (/^urn:epcglobal:cbv:(?:bizstep|disp|btt|sdt|er|comp):/i.test(text)) {
    const web = lookup(text)?.entry.web;
    check(web, path, 'unknown CBV term', 'Unsupported');
    return web;
  }
  const plain = decimal21(text, path);
  return identifier21(plain, path);
}

function vocab21(group, value, path, ns, notes) {
  const text = canon21(value, path, ns, true, notes);
  const hit = lookup(text);
  if (hit) {
    check(hit.entry.group === group, path, 'term belongs to another CBV vocabulary', 'Unsupported');
    return /^https:/.test(text) ? text : hit.entry.web;
  }
  check(/^[a-z][a-z0-9+.-]*:./i.test(text), path, 'unknown CBV term or unbound prefix', 'Unsupported');
  return text;
}

function ext21(key, value, path, ns, notes, nested = false) {
  if (key === 'rdfs:comment') return [];
  const at = path + key;
  let name = key;
  if (!nested || !['id', 'type', '@id', '@type', '@value', '@language'].includes(key)) {
    const prefix = key.split(':', 1)[0], local = key.slice(prefix.length + 1);
    check(local && ns.has(prefix), at, 'extension requires a declared prefix in @context', 'Unsupported');
    name = '{' + ns.get(prefix) + '}' + local;
  } else if (key === '@id' || key === '@type') {
    name = key.slice(1);
    notes.add('normalised_jsonld_keyword');
  }
  return (Array.isArray(value) ? value : [value]).map((item, i) => {
    const here = Array.isArray(value) ? at + '[' + i + ']' : at;
    check(item !== null && !Array.isArray(item), here, 'null and nested arrays cannot be hashed', 'Unsupported');
    if (typeof item === 'object') {
      return name + ordered(Object.entries(item).flatMap(([k, v]) => ext21(k, v, here + '.', ns, notes, true)));
    }
    const text = canon21(item, here, ns, false, notes);
    return name + (text && '=' + text);
  });
}

function exts21(obj, known, path, ns, notes) {
  return Object.entries(obj).filter(([k]) => !known.includes(k)).flatMap(([k, v]) => ext21(k, v, path, ns, notes));
}

function fields21(name, obj, order, path, ns, notes, inlineExts = false) {
  let text = '';
  for (const k of order) {
    if (obj[k] === undefined) continue;
    const at = path + k;
    const val = /^(?:time|startTime|endTime)$/.test(k) ? ts21(obj[k], at)
      : name === 'sensorReport' && VOCABULARY[k] ? vocab21(VOCABULARY[k], obj[k], at, ns, notes)
      : canon21(obj[k], at, ns, IRI_FIELDS21.has(k), notes);
    text += pair(k, val);
  }
  if (inlineExts) {
    const extra = ordered(exts21(obj, order, path, ns, notes));
    if (extra) {
      notes.add('inline_user_extensions');
      text += extra;
    }
  }
  return text && name + text;
}

/**
 * Compute CBV 2.1 (draft) pre-hash string and Event Hash ID.
 */
function preHashCbv21(event, ext = {}, notes = new Set()) {
  const ns = namespaces21(ext);
  const seen = [...LEFT_OUT];
  const read = k => { seen.push(k); return event[k]; };
  const only = (obj, known, path) => check(Object.keys(obj).every(k => known.includes(k)),
    path, 'unexpected field inside standard structure', 'Unsupported');
  const one = (k, fn = (v, p) => canon21(v, p, ns, false, notes)) => {
    const v = read(k);
    return v === undefined ? '' : pair(k, fn(v, k));
  };
  const list = (k, render) => {
    const v = read(k);
    if (v === undefined) return '';
    check(Array.isArray(v), k, 'expected an array', 'Unsupported');
    const text = ordered(v.map((x, i) => render(x, k + '[' + i + ']')));
    return text && k + text;
  };
  const iriVal = (x, p) => canon21(x, p, ns, true, notes);
  const epcs = k => list(k, (x, p) => pair('epc', iriVal(x, p)));
  const quantities = k => list(k, (q, p) => {
    only(q, QUANTITY, p);
    return fields21('quantityElement', q, QUANTITY, p + '.', ns, notes, false);
  });
  const typed = (k, group) => list(k + 'List', (x, p) => {
    only(x, ['type', k], p);
    return (x.type === undefined ? '' : pair('type', vocab21(group, x.type, p + '.type', ns, notes))) +
      pair(k, iriVal(x[k], p + '.' + k));
  });

  let s = pair('eventType', event.type) + one('eventTime', ts21) + one('eventTimeZoneOffset') +
    epcs('epcList') + one('parentID', iriVal) + epcs('inputEPCList') + epcs('childEPCs') +
    quantities('quantityList') + quantities('childQuantityList') + quantities('inputQuantityList') +
    epcs('outputEPCList') + quantities('outputQuantityList') + one('action') + one('transformationID', iriVal) +
    one('bizStep', (v, p) => vocab21('BizStep', v, p, ns, notes)) +
    one('disposition', (v, p) => vocab21('Disp', v, p, ns, notes));

  const persistent = read('persistentDisposition');
  if (persistent) {
    only(persistent, ['set', 'unset'], 'persistentDisposition');
    const text = ['set', 'unset'].map(k => ordered((persistent[k] || []).map((x, i) =>
      pair(k, vocab21('Disp', x, `persistentDisposition.${k}[${i}]`, ns, notes))))).join('');
    s += text && 'persistentDisposition' + text;
  }

  // CBV 2.1 inlineUserExtensions: extensions inside readPoint / bizLocation sit inline.
  for (const key of ['readPoint', 'bizLocation']) {
    const place = read(key);
    if (!place) continue;
    s += fields21(key, place, ['id'], key + '.', ns, notes, true);
  }

  s += typed('bizTransaction', 'BTT') + typed('source', 'SDT') + typed('destination', 'SDT');

  // CBV 2.1 keepSensorElementList + inlineUserExtensions on sensor elements.
  const sensors = read('sensorElementList');
  if (Array.isArray(sensors) && sensors.length > 0) {
    notes.add('sensor_element_list_wrapper');
    const items = sensors.map((el, i) => {
      const p = `sensorElementList[${i}].`;
      const meta = el.sensorMetadata ? fields21('sensorMetadata', el.sensorMetadata, METADATA, p + 'sensorMetadata.', ns, notes, true) : '';
      const reps = ordered((el.sensorReport || []).map((r, j) =>
        fields21('sensorReport', r, REPORT, `${p}sensorReport[${j}].`, ns, notes, true)));
      const elExt = ordered(exts21(el, ['sensorMetadata', 'sensorReport'], p, ns, notes));
      if (elExt) notes.add('inline_user_extensions');
      const inner = meta + reps + elExt;
      return inner && 'sensorElement' + inner;
    });
    const body = ordered(items);
    if (body) s += 'sensorElementList' + body;
  }

  const ilmd = read('ilmd');
  if (ilmd) s += 'ilmd' + ordered(exts21(ilmd, [], 'ilmd.', ns, notes));

  return s + ordered(exts21(event, seen, '', ns, notes));
}

function eventHashCbv21(event, ext = {}) {
  check(!event?.errorDeclaration, 'errorDeclaration', 'reuse the original eventID for a declaration', 'Unsupported');
  validateEvent({ eventID: 'urn:example:pending', ...event }, ext);
  const notes = new Set();
  const s = preHashCbv21(event, ext, notes);
  const eventID = 'ni:///sha-256;' + createHash('sha256').update(s).digest('hex') + '?ver=CBV2.1';
  const comparable = /^ni:\/\/\/sha-256;.*\?ver=CBV2\.1$/i.test(event.eventID || '');
  return {
    cbvVersion: '2.1-draft',
    eventID,
    bytes: Buffer.byteLength(s),
    matches: comparable ? event.eventID.toLowerCase() === eventID.toLowerCase() : null,
    cbv21BehaviorsTriggered: [...notes].sort(compareText),
    draftCaveat: UNTP_ADAPTER_LIMITS[2],
  };
}

function compareHashVersions(event, ext = {}) {
  check(!event?.errorDeclaration, 'errorDeclaration', 'reuse the original eventID for a declaration', 'Unsupported');
  validateEvent({ eventID: 'urn:example:pending', ...event }, ext);
  const notes = new Set();
  const pre21 = preHashCbv21(event, ext, notes);
  const v21Id = 'ni:///sha-256;' + createHash('sha256').update(pre21).digest('hex') + '?ver=CBV2.1';
  let v20;
  let pre20 = null;
  try {
    v20 = eventHash(event, ext);
    pre20 = preHash(event, ext, new Set());
  } catch (e) {
    if (!(e instanceof ProfileError) || e.code !== 'Unsupported') throw e;
    v20 = { unsupported: true, code: e.code, path: e.path, reason: e.reason };
  }
  const identicalPreHash = pre20 !== null && pre20 === pre21;
  const diffs = [...notes];
  if (pre20 === null) diffs.unshift('cbv20_unsupported');
  else if (!identicalPreHash && diffs.length === 0) diffs.push('canonicalization_differs');
  const differences = identicalPreHash ? ['version_suffix_only'] : [...new Set(diffs)].sort(compareText);
  return {
    schema: HASH_COMPARE_SCHEMA,
    identicalPreHash,
    differences,
    cbv20: v20,
    cbv21: {
      cbvVersion: '2.1-draft',
      eventID: v21Id,
      bytes: Buffer.byteLength(pre21),
    },
    draftCaveat: UNTP_ADAPTER_LIMITS[2],
  };
}

module.exports = {
  verifyUntp,
  buildLinkset,
  auditLinkset,
  preHashCbv21,
  eventHashCbv21,
  compareHashVersions,
  UNTP_VERIFICATION_SCHEMA,
  LINKSET_AUDIT_SCHEMA,
  HASH_COMPARE_SCHEMA,
  UNTP_ADAPTER_LIMITS,
};
