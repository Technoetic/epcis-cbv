'use strict';

// The result of a command as a provenance record in PROV-JSON, the JSON form of
// W3C PROV (https://www.w3.org/submissions/prov-json/). That form was submitted
// to W3C in 2013 and is no Recommendation. Its schema allows no other key at the
// top level, so the result itself is the prov:value of the entity it made.
//
// A store of PROV records joins what has one name. What is the same in two
// records has one name here, a document by its digest, and nothing else has.

const { check, instant } = require('./profile.cjs');
const { digestOf } = require('./assurance.cjs');

const PREFIX = {
  prov: 'http://www.w3.org/ns/prov#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  tool: 'https://github.com/Technoetic/EPCIS-CBV/ns/prov#',
};
const COMPARISONS = ['epcis/partner-reconcile/1.0', 'epcis/snapshot-revisit/1.0'];

// The start of a digest, as the part of a name.
const part = digest => (/^(?:hmac-)?sha256:([0-9a-f]{64})$/.exec(digest)?.[1] ?? digestOf(digest).slice(7)).slice(0, 16);

// PROV-JSON has no null.
const stated = attributes => Object.fromEntries(Object.entries(attributes).filter(([, x]) => x !== undefined && x !== null));

// A store that keeps only what PROV knows does not read the result, so the
// record itself has to say why somebody has to look at it.
const reasonsOf = alerts => {
  const reasons = [...new Set((Array.isArray(alerts) ? alerts : []).map(x => x?.reason).filter(Boolean))];
  return reasons.length ? { 'tool:alerts': reasons } : {};
};

// What the record says about the result, the digests of the documents behind it
// as the result itself has them, and its signature.
function summary(artifact) {
  const schema = String(artifact.schema ?? '');
  const receipt = artifact.receipt || (schema.startsWith('epcis/validation-receipt') ? artifact : null);
  if (receipt) {
    const verdict = artifact.receipt ? artifact : receipt.verdict || {};
    // "valid" about no event at all is not a result. The command says so on stderr.
    const alerts = [...(verdict.events === 0 ? [{ reason: 'NO_EVENTS' }] : []), ...(receipt.masked?.alerts || [])];
    return { digests: receipt.documents, proof: receipt.proof, says: {
      'tool:profile': receipt.profile ?? artifact.profile,
      'tool:valid': Boolean(verdict.valid ?? receipt.verdict?.valid),
      'tool:events': verdict.events,
      'tool:errors': verdict.errors,
      'tool:warnings': verdict.warnings,
      ...(alerts.length ? { 'tool:reviewRequired': true } : {}),
      ...reasonsOf(alerts),
      'tool:rulesetDigest': receipt.ruleset?.digest,
    } };
  }
  if (schema.startsWith('epcis/judgment/')) {
    return { digests: artifact.inputs, proof: artifact.proof, says: {
      'tool:root': artifact.root,
      'tool:profileName': artifact.profile?.name,
      'tool:profile': artifact.verdict?.profile,
      'tool:valid': artifact.verdict?.valid,
      'tool:errors': artifact.verdict?.errors,
      'tool:warnings': artifact.verdict?.warnings,
      'tool:reviewRequired': Boolean(artifact.reviewRequired),
      ...reasonsOf(artifact.alerts),
    } };
  }
  if (COMPARISONS.includes(schema)) {
    return { says: {
      'tool:mode': artifact.mode,
      'tool:catalogRelationship': artifact.catalogRelationship,
      ...Object.fromEntries(Object.entries(artifact.counts || {}).map(([k, v]) => ['tool:' + k, v])),
      'tool:needsConfirmation': Boolean(artifact.needsConfirmation),
      'tool:reviewRequired': Boolean(artifact.reviewRequired),
      ...reasonsOf(artifact.alerts),
    } };
  }
  if (schema === 'epcis/sensor-trace-anomaly/1.0' || schema === 'epcis/sensor-trace-anomaly/2.0-source-advisory') {
    const body = artifact.advisory || artifact;
    return { says: {
      'tool:method': body.parameters?.method,
      'tool:seriesCount': Array.isArray(body.series) ? body.series.length : 0,
      'tool:anomalyCount': Array.isArray(body.anomalies) ? body.anomalies.length : 0,
      'tool:limitVerdict': body.limitCheck?.verdict,
      'tool:thermalVerdict': body.thermalAudit?.verdict,
      'tool:reviewRequired': Boolean(body.reviewRequired),
      ...reasonsOf(body.alerts),
    } };
  }
  return { says: {} };
}

function collectSensorInstruments(documents) {
  const instruments = new Map();
  for (const doc of documents || []) {
    const list = doc?.epcisBody?.eventList ?? doc?.epcisBody?.queryResults?.resultsBody?.eventList ?? [];
    for (const ev of list) {
      for (const se of ev?.sensorElementList || []) {
        const meta = se?.sensorMetadata || {};
        const add = (deviceID, rec) => {
          if (!deviceID) return;
          const prev = instruments.get(deviceID) || { deviceID };
          instruments.set(deviceID, {
            deviceID,
            deviceMetadata: rec.deviceMetadata ?? prev.deviceMetadata ?? null,
            dataProcessingMethod: rec.dataProcessingMethod ?? prev.dataProcessingMethod ?? null,
            bizRules: rec.bizRules ?? prev.bizRules ?? null,
          });
        };
        if (meta.deviceID) add(meta.deviceID, meta);
        for (const sr of se?.sensorReport || []) {
          const did = sr.deviceID || meta.deviceID;
          if (did) {
            add(did, {
              deviceMetadata: sr.deviceMetadata ?? meta.deviceMetadata,
              dataProcessingMethod: sr.dataProcessingMethod ?? meta.dataProcessingMethod,
              bizRules: sr.bizRules ?? meta.bizRules,
            });
          }
        }
      }
    }
  }
  return [...instruments.values()].sort((a, b) => (a.deviceID < b.deviceID ? -1 : a.deviceID > b.deviceID ? 1 : 0));
}

/**
 * The record of a validationReceipt, judgmentProfile, partnerReconcile or
 * snapshotRevisit. options.kind names the command and options.generatedAt the
 * time. A comparison does not say what it compared, so options.documents holds
 * its documents by their part in it: { left, right } or { before, after }.
 */
function toProvJson(artifact, options = {}) {
  check(artifact !== null && typeof artifact === 'object' && !Array.isArray(artifact),
    'artifact', 'expected a JSON object artifact to export as PROV-JSON', 'InvalidInput');
  const generatedAt = options.generatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  instant(generatedAt, 'generatedAt');
  const kind = String(options.kind || artifact.schema || (artifact.receipt ? 'validationReceipt' : 'epcis-artifact'));
  const { digests = [], proof, says } = summary(artifact);

  // An entity is made once. The same result of another run is another entity
  // with the same digest.
  const digest = digestOf(artifact), run = part(digestOf([digest, generatedAt]));
  const activity = 'tool:activity_' + run, result = 'tool:artifact_' + run;
  const record = {
    prefix: { ...PREFIX },
    entity: {},
    activity: { [activity]: { 'prov:startTime': generatedAt, 'prov:endTime': generatedAt, 'prov:type': kind } },
    // A plain string is a text. A name has to say that it is one.
    agent: { 'tool:epcis-cbv': { 'prov:type': { $: 'prov:SoftwareAgent', type: 'xsd:QName' }, 'prov:label': 'EPCIS & CBV offline CLI' } },
    wasGeneratedBy: { '_:generated': { 'prov:entity': result, 'prov:activity': activity, 'prov:time': generatedAt } },
    used: {},
    wasDerivedFrom: {},
    wasAssociatedWith: { '_:evaluated': { 'prov:activity': activity, 'prov:agent': 'tool:epcis-cbv', 'prov:role': 'evaluator' } },
  };

  const use = (list, role) => list.forEach((of, index) => {
    check(typeof of === 'string', 'documents', 'expected the digest of each document', 'InvalidInput');
    const name = 'tool:document_' + part(of);
    record.entity[name] = { 'prov:label': 'EPCIS document', 'tool:digest': of };
    record.used['_:used_' + (role ? role + '_' : '') + index] = { 'prov:activity': activity, 'prov:entity': name, ...(role ? { 'prov:role': role } : {}), 'tool:index': index };
    record.wasDerivedFrom['_:from_' + part(of)] = { 'prov:generatedEntity': result, 'prov:usedEntity': name, 'prov:activity': activity };
  });
  use(digests);
  for (const [role, documents] of Object.entries(options.documents || {})) use(documents.map(digestOf), role);

  if (proof?.verificationMethod) {
    const signer = 'tool:signer_' + part(digestOf(proof.verificationMethod));
    record.agent[signer] = { 'tool:verificationMethod': proof.verificationMethod };
    record.wasAssociatedWith['_:signed'] = stated({ 'prov:activity': activity, 'prov:agent': signer, 'prov:role': 'signer', 'tool:cryptosuite': proof.cryptosuite });
  }

  if (options.includeInstrumentProvenance === true || Array.isArray(options.sensorDocuments)) {
    const srcDocs = Array.isArray(options.sensorDocuments)
      ? options.sensorDocuments
      : Object.values(options.documents || {}).flat();
    const instruments = collectSensorInstruments(srcDocs);
    instruments.forEach((inst, idx) => {
      const idKey = 'tool:instrument_' + part(digestOf(inst.deviceID));
      record.agent[idKey] = stated({
        'prov:type': { $: 'prov:Agent', type: 'xsd:QName' },
        'tool:deviceID': inst.deviceID,
        'tool:deviceMetadata': inst.deviceMetadata,
        'tool:dataProcessingMethod': inst.dataProcessingMethod,
        'tool:bizRules': inst.bizRules,
      });
      record.wasAssociatedWith['_:instrument_' + idx] = {
        'prov:activity': activity,
        'prov:agent': idKey,
        'prov:role': 'sensor-instrument',
      };
      if (inst.deviceMetadata) {
        const calKey = 'tool:calibration_' + part(digestOf(inst.deviceMetadata));
        record.entity[calKey] = { 'prov:label': 'Sensor calibration or device metadata', 'tool:uri': inst.deviceMetadata };
        record.used['_:cal_' + idx] = { 'prov:activity': activity, 'prov:entity': calKey, 'prov:role': 'calibration-metadata' };
      }
    });
  }

  record.entity[result] = stated({ 'prov:type': kind, 'tool:schema': artifact.schema, 'tool:digest': digest, ...says, 'prov:value': JSON.stringify(artifact) });
  return record;
}

module.exports = { toProvJson };
