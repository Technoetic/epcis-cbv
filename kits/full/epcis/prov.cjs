'use strict';

// Opt-in W3C PROV-JSON serialization for EPCIS validation receipts, judgment profiles,
// and reconciliation reports (v0.17.0, arXiv:2407.14290).
// Pure stdlib, zero external dependencies; default JSON outputs are unchanged.

const crypto = require('node:crypto');
const { check } = require('./profile.cjs');
const { canonicalJson } = require('./dte.cjs');

const PROV_NS = 'http://www.w3.org/ns/prov#';
const EPCIS_NS = 'https://ref.gs1.org/epcis/';
const TOOL_NS = 'https://github.com/Technoetic/EPCIS-CBV/ns/prov#';

function digestOf(obj) {
  return 'sha256:' + crypto.createHash('sha256').update(canonicalJson(obj)).digest('hex');
}

function safeId(prefix, raw) {
  const clean = String(raw || '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return `${prefix}:${clean || 'item'}`;
}

function cleanAttrs(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function addDocumentInputs(rawList, { entity, used, wasDerivedFrom, actId, outEntityId }) {
  if (!Array.isArray(rawList)) return;
  rawList.forEach((doc, idx) => {
    const docId = `tool:input_doc_${idx}`;
    const attrs = { 'prov:type': 'epcis:EPCISDocument' };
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
 */
function toProvJson(artifact, options = {}) {
  check(artifact !== null && typeof artifact === 'object' && !Array.isArray(artifact),
    'artifact', 'expected a JSON object artifact to export as PROV-JSON', 'InvalidInput');

  const generatedAt = options.generatedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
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
    'prov:type': 'prov:SoftwareAgent',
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

  // Extract typed provenance links depending on artifact shape
  const receipt = artifact.receipt || (artifact.schema?.startsWith('epcis/validation-receipt') ? artifact : null);
  if (receipt) {
    const profileVal = receipt.profile ?? artifact.profile;
    if (profileVal !== undefined && profileVal !== null) outAttrs['tool:profile'] = profileVal;
    outAttrs['tool:valid'] = Boolean(artifact.valid ?? receipt.verdict?.valid);
    if (receipt.ruleset?.digest) outAttrs['tool:rulesetDigest'] = receipt.ruleset.digest;
    if (receipt.proof?.verificationMethod) {
      const signerId = safeId('tool', 'signer_' + receipt.proof.verificationMethod);
      agent[signerId] = cleanAttrs({
        'prov:type': 'prov:Agent',
        'tool:verificationMethod': receipt.proof.verificationMethod,
        'tool:cryptosuite': receipt.proof.cryptosuite,
      });
      wasAssociatedWith[`tool:sign_${shortHash}`] = {
        'prov:activity': actId,
        'prov:agent': signerId,
        'prov:role': 'signer',
      };
    }
    // validationReceipt stores receipt.documents as an array of SHA-256 digest strings
    // (or document summary objects if supplied by a custom caller).
    addDocumentInputs(receipt.documents, { entity, used, wasDerivedFrom, actId, outEntityId });
  } else if (artifact.schema?.startsWith('epcis/judgment/') || artifact.schema?.startsWith('epcis/judgment-profile') || artifact.judgment) {
    const j = artifact.judgment || artifact;
    if (j.root !== undefined && j.root !== null) outAttrs['tool:root'] = j.root;
    if (j.profile?.name !== undefined && j.profile?.name !== null) outAttrs['tool:profileName'] = j.profile.name;
    outAttrs['tool:reviewRequired'] = Boolean(artifact.reviewRequired ?? j.reviewRequired);
    if (j.proof?.verificationMethod) {
      const signerId = safeId('tool', 'signer_' + j.proof.verificationMethod);
      agent[signerId] = cleanAttrs({
        'prov:type': 'prov:Agent',
        'tool:verificationMethod': j.proof.verificationMethod,
        'tool:cryptosuite': j.proof.cryptosuite,
      });
      wasAssociatedWith[`tool:sign_${shortHash}`] = {
        'prov:activity': actId,
        'prov:agent': signerId,
        'prov:role': 'signer',
      };
    }
    // judge() stores j.inputs as an array of document SHA-256 digest strings (or j.inputs.documents)
    const inputs = Array.isArray(j.inputs) ? j.inputs : (Array.isArray(j.inputs?.documents) ? j.inputs.documents : []);
    addDocumentInputs(inputs, { entity, used, wasDerivedFrom, actId, outEntityId });
  } else if (artifact.schema === 'epcis/partner-reconcile/1.0' || artifact.schema === 'epcis/snapshot-revisit/1.0') {
    outAttrs['tool:mode'] = artifact.mode;
    outAttrs['tool:catalogRelationship'] = artifact.catalogRelationship;
    outAttrs['tool:nUnexplained'] = artifact.counts?.nUnexplained ?? 0;
    outAttrs['tool:needsConfirmation'] = Boolean(artifact.needsConfirmation);
    const leftId = artifact.mode === 'revisit' ? 'tool:snapshot_before' : 'tool:partner_left';
    const rightId = artifact.mode === 'revisit' ? 'tool:snapshot_after' : 'tool:partner_right';
    entity[leftId] = {
      'prov:type': 'tool:EPCISDocumentSet',
      'tool:effectiveCount': artifact.counts?.beforeEffective ?? artifact.counts?.leftEffective ?? 0,
    };
    entity[rightId] = {
      'prov:type': 'tool:EPCISDocumentSet',
      'tool:effectiveCount': artifact.counts?.afterEffective ?? artifact.counts?.rightEffective ?? 0,
    };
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
