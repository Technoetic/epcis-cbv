'use strict';

// Opt-in W3C PROV-JSON serialization for EPCIS validation receipts, judgment profiles,
// and reconciliation reports (v0.17.0, arXiv:2407.14290).
// Pure stdlib, zero external dependencies; default JSON outputs are unchanged.

const crypto = require('node:crypto');
const { check, instant } = require('./profile.cjs');
const { canonicalJson } = require('./dte.cjs');

const PROV_NS = 'http://www.w3.org/ns/prov#';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';
const EPCIS_NS = 'https://ref.gs1.org/epcis/';
const TOOL_NS = 'https://github.com/Technoetic/EPCIS-CBV/ns/prov#';

function digestOf(obj) {
  return 'sha256:' + crypto.createHash('sha256').update(canonicalJson(obj)).digest('hex');
}

function safeId(prefix, raw) {
  const clean = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return `${prefix}:${clean || 'item'}`;
}

// PROV-JSON takes a plain string for a text. A name has to say that it is one,
// or nobody finds the agent of type prov:SoftwareAgent.
const named = name => ({ $: name, type: 'xsd:QName' });

function cleanAttrs(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

// Readers of PROV skip the artifact below, so the record itself has to say
// why somebody has to look at the result.
const reasonsOf = alerts => {
  const reasons = [...new Set((Array.isArray(alerts) ? alerts : []).map(x => x?.reason).filter(Boolean))];
  return reasons.length ? { 'tool:alerts': reasons } : {};
};

function addDocumentInputs(rawList, { entity, used, wasDerivedFrom, actId, outEntityId }) {
  if (!Array.isArray(rawList)) return;
  rawList.forEach((doc, idx) => {
    const docId = `tool:input_doc_${idx}`;
    const attrs = { 'prov:type': named('epcis:EPCISDocument') };
    if (typeof doc === 'string') {
      attrs['tool:digest'] = doc;
    } else if (doc && typeof doc === 'object') {
      if (typeof doc.digest === 'string') attrs['tool:digest'] = doc.digest;
      if (typeof doc.events === 'number') attrs['tool:events'] = doc.events;
    }
    entity[docId] = attrs;
    used[`tool:used_doc_${idx}`] = { 'prov:activity': actId, 'prov:entity': docId };
    wasDerivedFrom[`tool:deriv_doc_${idx}`] = { 'prov:generatedEntity': outEntityId, 'prov:usedEntity': docId };
  });
}

/**
 * Serialize an EPCIS contract artifact (validationReceipt, judgmentProfile,
 * partnerReconcile, snapshotRevisit) as a W3C PROV-JSON document.
 *
 * Follows W3C PROV-JSON Submission structure:
 *   prefix, entity, activity, agent, wasGeneratedBy, used, wasDerivedFrom, wasAssociatedWith.
 * schema and artifact are not part of it. They hold the result as the command prints it.
 */
function toProvJson(artifact, options = {}) {
  check(artifact !== null && typeof artifact === 'object' && !Array.isArray(artifact),
    'artifact', 'expected a JSON object artifact to export as PROV-JSON', 'InvalidInput');

  const generatedAt = options.generatedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  instant(generatedAt, 'generatedAt');
  const kind = options.kind || artifact.schema || (artifact.receipt ? 'validationReceipt' : 'epcis-artifact');
  const artifactDigest = digestOf(artifact);
  const shortHash = artifactDigest.slice(7, 19);

  const entity = {};
  const activity = {};
  const agent = {};
  const wasGeneratedBy = {};
  const used = {};
  const wasDerivedFrom = {};
  const wasAssociatedWith = {};

  const toolAgentId = 'tool:epcis-cbv';
  agent[toolAgentId] = {
    'prov:type': named('prov:SoftwareAgent'),
    'prov:label': 'EPCIS & CBV offline CLI',
    'tool:offlineOnly': true,
  };

  const actId = `tool:activity_${shortHash}`;
  activity[actId] = {
    'prov:startTime': generatedAt,
    'prov:endTime': generatedAt,
    'prov:type': String(kind),
  };

  wasAssociatedWith[`tool:assoc_${shortHash}`] = {
    'prov:activity': actId,
    'prov:agent': toolAgentId,
    'prov:role': 'evaluator',
  };

  const outEntityId = `tool:artifact_${shortHash}`;
  const outAttrs = {
    'prov:type': String(kind),
    'tool:digest': artifactDigest,
  };

  const addSigner = proof => {
    if (!proof?.verificationMethod) return;
    const signerId = safeId('tool', 'signer_' + proof.verificationMethod);
    agent[signerId] = cleanAttrs({
      'prov:type': named('prov:Agent'),
      'tool:verificationMethod': proof.verificationMethod,
      'tool:cryptosuite': proof.cryptosuite,
    });
    wasAssociatedWith[`tool:sign_${shortHash}`] = {
      'prov:activity': actId,
      'prov:agent': signerId,
      'prov:role': 'signer',
    };
  };

  // Extract typed provenance links depending on artifact shape
  const receipt = artifact.receipt || (artifact.schema?.startsWith('epcis/validation-receipt') ? artifact : null);
  if (receipt) {
    const verdict = artifact.receipt ? artifact : receipt.verdict || {};
    // "valid" about no event at all is not a result. The command says so on stderr.
    const alerts = [...(verdict.events === 0 ? [{ reason: 'NO_EVENTS' }] : []), ...(receipt.masked?.alerts || [])];
    Object.assign(outAttrs, {
      'tool:profile': receipt.profile ?? artifact.profile,
      'tool:valid': Boolean(verdict.valid ?? receipt.verdict?.valid),
      'tool:events': verdict.events,
      'tool:errors': verdict.errors,
      'tool:warnings': verdict.warnings,
      ...(alerts.length ? { 'tool:reviewRequired': true } : {}),
      ...reasonsOf(alerts),
      'tool:rulesetDigest': receipt.ruleset?.digest,
    });
    addSigner(receipt.proof);
    // validationReceipt stores receipt.documents as an array of SHA-256 digest strings
    // (or document summary objects if supplied by a custom caller).
    addDocumentInputs(receipt.documents, { entity, used, wasDerivedFrom, actId, outEntityId });
  } else if (artifact.schema?.startsWith('epcis/judgment/') || artifact.schema?.startsWith('epcis/judgment-profile') || artifact.judgment) {
    const j = artifact.judgment || artifact;
    Object.assign(outAttrs, {
      'tool:root': j.root,
      'tool:profileName': j.profile?.name,
      'tool:profile': j.verdict?.profile,
      'tool:valid': j.verdict?.valid,
      'tool:errors': j.verdict?.errors,
      'tool:warnings': j.verdict?.warnings,
      'tool:reviewRequired': Boolean(artifact.reviewRequired ?? j.reviewRequired),
      ...reasonsOf(j.alerts),
    });
    addSigner(j.proof);
    // judge() stores j.inputs as an array of document SHA-256 digest strings (or j.inputs.documents)
    const inputs = Array.isArray(j.inputs) ? j.inputs : (Array.isArray(j.inputs?.documents) ? j.inputs.documents : []);
    addDocumentInputs(inputs, { entity, used, wasDerivedFrom, actId, outEntityId });
  } else if (artifact.schema === 'epcis/partner-reconcile/1.0' || artifact.schema === 'epcis/snapshot-revisit/1.0') {
    const counts = artifact.counts || {};
    Object.assign(outAttrs, {
      'tool:mode': artifact.mode,
      'tool:catalogRelationship': artifact.catalogRelationship,
      ...Object.fromEntries(Object.entries(counts).map(([k, v]) => ['tool:' + k, v])),
      'tool:needsConfirmation': Boolean(artifact.needsConfirmation),
      'tool:reviewRequired': Boolean(artifact.reviewRequired),
      ...reasonsOf(artifact.alerts),
    });
    const leftId = artifact.mode === 'revisit' ? 'tool:snapshot_before' : 'tool:partner_left';
    const rightId = artifact.mode === 'revisit' ? 'tool:snapshot_after' : 'tool:partner_right';
    entity[leftId] = cleanAttrs({
      'prov:type': named('tool:EPCISDocumentSet'),
      'tool:effectiveCount': counts.beforeEffective ?? counts.leftEffective,
    });
    entity[rightId] = cleanAttrs({
      'prov:type': named('tool:EPCISDocumentSet'),
      'tool:effectiveCount': counts.afterEffective ?? counts.rightEffective,
    });
    used['tool:used_left'] = { 'prov:activity': actId, 'prov:entity': leftId };
    used['tool:used_right'] = { 'prov:activity': actId, 'prov:entity': rightId };
    wasDerivedFrom['tool:deriv_left'] = { 'prov:generatedEntity': outEntityId, 'prov:usedEntity': leftId };
    wasDerivedFrom['tool:deriv_right'] = { 'prov:generatedEntity': outEntityId, 'prov:usedEntity': rightId };
  }

  entity[outEntityId] = cleanAttrs(outAttrs);
  wasGeneratedBy[`tool:gen_${shortHash}`] = {
    'prov:entity': outEntityId,
    'prov:activity': actId,
    'prov:time': generatedAt,
  };

  return {
    schema: 'epcis/prov-json/1.0',
    prefix: {
      prov: PROV_NS,
      xsd: XSD_NS,
      epcis: EPCIS_NS,
      tool: TOOL_NS,
    },
    entity,
    activity,
    agent,
    wasGeneratedBy,
    used,
    wasDerivedFrom,
    wasAssociatedWith,
    artifact,
  };
}

module.exports = {
  PROV_NS,
  EPCIS_NS,
  TOOL_NS,
  toProvJson,
};
