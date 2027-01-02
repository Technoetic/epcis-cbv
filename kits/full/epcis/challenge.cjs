'use strict';

// Opt-in Untrusted-Export Challenge-vs-Submission Spec-Identity &
// Multi-Verifier Cross-Check Matrix (v0.21.0).
//
// Pattern adapted from the public proof-audit discipline in Andrew V.
// Sutherland's Arithmetic Tensor Curve verification procedure and BioQ's
// multi-source reliability provenance:
//  1. Verifier-pinned challenge spec: pins the exact ruleset commitment,
//     RULE_FILES digests, optional packing-rules/SHACL/context allowlist
//     digests, and an explicit permittedAssumptions allowlist before an
//     untrusted partner submission is accepted.
//  2. Spec-identity audit: rejects unlisted --allow-* relaxations, enlarged
//     tolerances, undeclared extra contexts, or drifted ruleset/file hashes.
//  3. Multi-verifier cross-check matrix: aggregates the local Node native
//     verdict with optional offline independent verifier reports (e.g.
//     Python SHACL diagnostic, PostgreSQL 17 replay report) and checks
//     quorum + cross-verifier agreement.
//  4. Mandatory semanticBoundary / notAnswered separation: formal passage
//     never proves real-world movement or regulatory/GS1 certification.

const { createHash } = require('node:crypto');
const { GS1_CONTEXT, check, ProfileError, object, uri, instant } = require('./profile.cjs');
const { review } = require('./cbv/review.cjs');
const { rulesetCommitment, verifyReceipt, digestOf, RULE_FILES } = require('./assurance.cjs');
const { canonicalJson } = require('./dte.cjs');
const { entry, alertsFrom } = require('./signing.cjs');

const CHALLENGE_SCHEMA = 'epcis/challenge-spec/1.0';
const CHALLENGE_RESULT_SCHEMA = 'epcis/challenge-verification/1.0';

const SEMANTIC_BOUNDARY = Object.freeze({
  answers: Object.freeze([
    'spec_identity_against_pinned_ruleset',
    'pinned_file_digest_parity',
    'assumption_allowlist_compliance',
    'multi_verifier_agreement',
  ]),
  notAnswered: Object.freeze([
    'physical_goods_movement',
    'regulatory_or_gs1_certification',
    'sensor_calibration_authenticity',
    'off_ledger_omissions',
  ]),
});

const CHALLENGE_LIMITS = Object.freeze([
  'Passing a challenge verifies specification identity against the pinned ruleset, files, assumption allowlist and supplied verifier reports; it does not prove that recorded physical movements occurred.',
  'External verifier reports are read offline as supplied JSON artifacts. This tool does not run remote verifiers or authenticate unsigned external reports.',
  'A verifier-pinned challenge spec must be obtained from the verifier, not from the untrusted partner submitting the export.',
]);

const KNOWN_ASSUMPTIONS = Object.freeze([
  'allowLegacy',
  'allowGuessable',
  'allowSplitHandover',
  'allowExtraContexts',
  'allowUnsignedReceipt',
]);

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function hashArtifact(value) {
  if (typeof value === 'string') {
    return 'sha256:' + createHash('sha256').update(value.replace(/\r\n/g, '\n')).digest('hex');
  }
  return digestOf(value);
}

function sealChallenge(content) {
  const { specDigest, ...body } = content;
  void specDigest;
  return digestOf(body);
}

function boundedName(value, path) {
  check(typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value),
    path, 'expected a bounded identifier', 'InvalidInput');
  return value;
}

function normalizeCaps(caps) {
  if (caps === undefined) return {};
  object(caps, 'assumptionCaps');
  const out = {};
  for (const [k, maxVal] of [['maxClockSkewMs', 86400000], ['maxUnitTolerance', 0.999999], ['maxMassTolerance', 0.5]]) {
    if (caps[k] === undefined) continue;
    const n = caps[k];
    check(typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= maxVal, 'assumptionCaps.' + k,
      `expected a finite number in [0, ${maxVal}]`, 'InvalidInput');
    out[k] = n;
  }
  for (const k of Object.keys(caps)) {
    check(['maxClockSkewMs', 'maxUnitTolerance', 'maxMassTolerance'].includes(k),
      'assumptionCaps.' + k, 'unknown assumption cap', 'InvalidInput');
  }
  return out;
}

/**
 * Build a deterministic verifier-pinned challenge specification.
 */
function createChallenge(options = {}) {
  object(options, 'options');
  check(typeof options.id === 'string' && options.id.length > 0, 'id', 'supply a challenge --id URI', 'InvalidInput');
  uri(options.id, 'id');
  const profile = options.profile || 'compliant';
  check(['compliant', 'compatible'].includes(profile), 'profile', 'expected compliant or compatible', 'InvalidInput');
  const created = options.created ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  instant(created, 'created');

  const permittedAssumptions = [];
  if (options.permittedAssumptions !== undefined) {
    check(Array.isArray(options.permittedAssumptions), 'permittedAssumptions', 'expected an array', 'InvalidInput');
    for (const item of options.permittedAssumptions) {
      check(typeof item === 'string' && KNOWN_ASSUMPTIONS.includes(item), 'permittedAssumptions',
        'unknown assumption: ' + item + ' (allowed: ' + KNOWN_ASSUMPTIONS.join(', ') + ')', 'InvalidInput');
      if (!permittedAssumptions.includes(item)) permittedAssumptions.push(item);
    }
    permittedAssumptions.sort(compareText);
  }
  const assumptionCaps = normalizeCaps(options.assumptionCaps);

  const requiredVerifiers = [];
  const rawVerifiers = options.requiredVerifiers?.length ? options.requiredVerifiers : ['node-native'];
  check(Array.isArray(rawVerifiers) && rawVerifiers.length >= 1 && rawVerifiers.length <= 16,
    'requiredVerifiers', 'expected 1..16 verifier names', 'InvalidInput');
  for (let i = 0; i < rawVerifiers.length; i++) {
    const v = boundedName(rawVerifiers[i], 'requiredVerifiers[' + i + ']');
    if (!requiredVerifiers.includes(v)) requiredVerifiers.push(v);
  }
  requiredVerifiers.sort(compareText);

  const quorum = options.quorum === undefined ? requiredVerifiers.length : options.quorum;
  check(typeof quorum === 'number' && Number.isSafeInteger(quorum) && quorum >= 1 && quorum <= requiredVerifiers.length,
    'quorum', `expected an integer in 1..${requiredVerifiers.length}`, 'InvalidInput');

  const pinnedFiles = {};
  if (options.pinnedFiles !== undefined) {
    object(options.pinnedFiles, 'pinnedFiles');
    for (const key of ['packingRules', 'shaclShapes', 'contextAllowlist']) {
      if (options.pinnedFiles[key] === undefined) continue;
      const val = options.pinnedFiles[key];
      if (key === 'contextAllowlist') {
        check(Array.isArray(val) && val.every(x => typeof x === 'string' && x.length > 0),
          'pinnedFiles.contextAllowlist', 'expected an array of context URLs', 'InvalidInput');
        const sorted = [...new Set(val)].sort(compareText);
        pinnedFiles[key] = { digest: digestOf(sorted), urls: sorted };
      } else {
        pinnedFiles[key] = { digest: hashArtifact(val) };
      }
    }
    for (const k of Object.keys(options.pinnedFiles)) {
      check(['packingRules', 'shaclShapes', 'contextAllowlist'].includes(k),
        'pinnedFiles.' + k, 'unsupported pinned file slot', 'InvalidInput');
    }
  }

  const ruleset = rulesetCommitment(options.rulesetOverrides);
  const keyRules = {
    terms: ruleset.components.terms,
    unitTable: ruleset.components.unitTable,
    unitConversions: ruleset.components.unitConversions,
    ruleFileCount: RULE_FILES.length,
    conformanceCaseCount: ruleset.components.conformanceCases.length,
  };

  const spec = {
    schema: CHALLENGE_SCHEMA,
    id: options.id,
    created,
    profile,
    pinnedRuleset: {
      schema: ruleset.schema,
      digest: ruleset.digest,
      validator: ruleset.components.validator,
      code: { ...ruleset.components.code },
    },
    keyRules,
    pinnedFiles,
    permittedAssumptions,
    assumptionCaps,
    requiredVerifiers,
    quorum,
    semanticBoundary: {
      answers: [...SEMANTIC_BOUNDARY.answers],
      notAnswered: [...SEMANTIC_BOUNDARY.notAnswered],
    },
    limits: [...CHALLENGE_LIMITS],
  };
  spec.specDigest = sealChallenge(spec);
  return spec;
}

function normalizeExternalReport(raw, index) {
  object(raw, 'verifierReports[' + index + ']');
  let verifier = raw.verifier;
  let passed = null;
  let errors = [];
  let rulesetDigest = raw.rulesetDigest ?? null;

  if (!verifier && typeof raw.schema === 'string' && raw.schema.startsWith('epcis/shacl-diagnostic')) {
    verifier = 'python-shacl';
    const violations = Number(raw.violations ?? raw.summary?.violations ?? 0);
    const shapeErrors = Number(raw.shapeErrors ?? raw.summary?.shapeErrors ?? 0);
    const loadErrors = Number(raw.loadErrors ?? raw.summary?.loadErrors ?? 0);
    const conforms = raw.conforms === true && violations === 0 && shapeErrors === 0 && loadErrors === 0;
    passed = conforms;
    if (!conforms) errors.push(`SHACL diagnostic did not conform (violations=${violations}, shapeErrors=${shapeErrors}, loadErrors=${loadErrors})`);
  } else if (!verifier && Array.isArray(raw.profiles)) {
    verifier = 'postgres-17';
    if (raw.profiles.length === 0) {
      passed = false;
      errors.push('PostgreSQL replay report has zero profiles');
    } else {
      for (let pi = 0; pi < raw.profiles.length; pi++) {
        object(raw.profiles[pi], `verifierReports[${index}].profiles[${pi}]`);
      }
      const profilesPass = raw.profiles.every(p => p.ok === true && (!Array.isArray(p.failed) || p.failed.length === 0));
      passed = raw.ok !== false && profilesPass;
      if (!passed) errors.push('PostgreSQL replay report indicates failure');
    }
  } else {
    check(typeof verifier === 'string' && verifier.length > 0, `verifierReports[${index}].verifier`,
      'supply a verifier name on custom external reports', 'InvalidInput');
    verifier = boundedName(verifier, `verifierReports[${index}].verifier`);
    if (typeof raw.passed === 'boolean') passed = raw.passed;
    else if (typeof raw.valid === 'boolean') passed = raw.valid;
    else if (typeof raw.ok === 'boolean') passed = raw.ok;
    else if (typeof raw.verdict === 'string') passed = raw.verdict === 'pass' || raw.verdict === 'valid';
    check(typeof passed === 'boolean', `verifierReports[${index}]`,
      'external verifier report must state boolean passed/valid/ok or verdict', 'InvalidInput');
    if (Array.isArray(raw.errors)) errors = raw.errors.map(e => typeof e === 'string' ? e : (e?.detail || e?.message || JSON.stringify(e)));
  }

  return { verifier, ran: true, source: 'external-report', passed, rulesetDigest, errors };
}

function collectExtraContexts(documents) {
  const extras = new Set();
  for (const doc of documents || []) {
    for (const item of [].concat(doc?.['@context'] || [])) {
      if (typeof item === 'string' && !GS1_CONTEXT.test(item)) {
        extras.add(item);
      }
    }
  }
  return [...extras].sort(compareText);
}

/**
 * Verify an untrusted partner submission against a verifier-pinned challenge spec.
 */
function verifyChallenge(challengeSpec, options = {}) {
  object(challengeSpec, 'challenge');
  check(challengeSpec.schema === CHALLENGE_SCHEMA, 'challenge.schema',
    'unsupported challenge spec version', 'InvalidInput');
  object(options, 'options');

  const errors = [];
  const notices = [];
  const fail = (code, detail, extra) => errors.push({ code, detail, ...(extra ? { extra } : {}) });

  // 1. Challenge spec seal check (fail closed if tampered).
  const expectedSeal = sealChallenge(challengeSpec);
  const sealMatch = typeof challengeSpec.specDigest === 'string' && challengeSpec.specDigest === expectedSeal;
  if (!sealMatch) fail('CHALLENGE_SEAL_MISMATCH', 'challenge specDigest does not match its content');

  // 2. Local ruleset vs pinned ruleset identity check.
  const current = rulesetCommitment();
  const pinnedDigest = challengeSpec.pinnedRuleset?.digest;
  const rulesetMatch = pinnedDigest === current.digest;
  const driftedFiles = [];
  if (!rulesetMatch) {
    const pinnedCode = challengeSpec.pinnedRuleset?.code || {};
    for (const rel of new Set([...Object.keys(pinnedCode), ...Object.keys(current.components.code)])) {
      if (pinnedCode[rel] !== current.components.code[rel]) driftedFiles.push(rel);
    }
    driftedFiles.sort(compareText);
    fail('RULESET_DRIFT', 'current verifier ruleset differs from challenge pinnedRuleset',
      { expected: pinnedDigest, actual: current.digest, driftedFiles });
  }

  // 3. Pinned files check (packingRules, shaclShapes, contextAllowlist).
  const pinnedFiles = challengeSpec.pinnedFiles || {};
  if (options.submittedFiles !== undefined) object(options.submittedFiles, 'submittedFiles');
  if (options.declaredAssumptions !== undefined) object(options.declaredAssumptions, 'declaredAssumptions');
  const submittedFiles = options.submittedFiles || {};
  const declared = options.declaredAssumptions || {};
  const fileChecks = {};
  for (const [slot, pin] of Object.entries(pinnedFiles)) {
    if (slot === 'contextAllowlist') {
      if (options.documents === undefined) {
        fileChecks[slot] = { status: 'missing', disallowed: [] };
        fail('PINNED_FILE_MISSING', 'challenge pins contextAllowlist, so original --file documents are required to verify @context URLs');
        continue;
      }
      const allowed = new Set(pin.urls || []);
      const observed = [...new Set([
        ...collectExtraContexts(options.documents),
        ...(Array.isArray(declared.extraContexts) ? declared.extraContexts : []),
      ])].sort(compareText);
      const disallowed = observed.filter(u => !allowed.has(u));
      fileChecks[slot] = { status: disallowed.length ? 'mismatch' : 'match', disallowed };
      if (disallowed.length) {
        fail('UNPERMITTED_CONTEXT', 'submission uses @context URL outside pinned contextAllowlist', { disallowed });
      }
      continue;
    }
    if (submittedFiles[slot] === undefined) {
      fileChecks[slot] = { status: 'missing', expectedDigest: pin.digest };
      fail('PINNED_FILE_MISSING', `challenge pins ${slot}, but submission omitted it`);
    } else {
      const actualDigest = hashArtifact(submittedFiles[slot]);
      const match = actualDigest === pin.digest;
      fileChecks[slot] = { status: match ? 'match' : 'mismatch', expectedDigest: pin.digest, actualDigest };
      if (!match) fail('PINNED_FILE_MISMATCH', `submitted ${slot} digest differs from challenge pin`);
    }
  }

  // 4. Permitted assumptions & caps check.
  const permitted = new Set(challengeSpec.permittedAssumptions || []);
  const caps = challengeSpec.assumptionCaps || {};
  const unpermittedAssumptions = [];
  const capViolations = [];

  if (declared.relaxations !== undefined) {
    check(Array.isArray(declared.relaxations), 'assumptions.relaxations', 'expected an array', 'InvalidInput');
    for (const r of declared.relaxations) {
      if (!permitted.has(r)) {
        unpermittedAssumptions.push(r);
        fail('UNPERMITTED_ASSUMPTION', `assumption "${r}" is not listed in challenge permittedAssumptions`);
      }
    }
  }
  for (const [declKey, capKey] of [['clockSkewMs', 'maxClockSkewMs'], ['unitTolerance', 'maxUnitTolerance'], ['massTolerance', 'maxMassTolerance']]) {
    if (declared[declKey] === undefined) continue;
    const val = declared[declKey];
    check(typeof val === 'number' && Number.isFinite(val) && val >= 0, 'assumptions.' + declKey,
      'expected a non-negative finite number', 'InvalidInput');
    const limit = caps[capKey] ?? 0;
    if (val > limit) {
      capViolations.push({ assumption: declKey, value: val, cap: limit });
      fail('ASSUMPTION_CAP_EXCEEDED', `${declKey}=${val} exceeds challenge cap ${capKey}=${limit}`);
    }
  }
  if (!pinnedFiles.contextAllowlist && !permitted.has('allowExtraContexts')) {
    const extraContexts = [
      ...collectExtraContexts(options.documents || []),
      ...(Array.isArray(declared.extraContexts) ? declared.extraContexts : []),
    ];
    if (extraContexts.length) {
      const unique = [...new Set(extraContexts)].sort(compareText);
      fail('UNPERMITTED_CONTEXT', 'submission uses external @context URLs without allowExtraContexts or pinned contextAllowlist',
        { extraContexts: unique });
    }
  }

  // 5. Multi-verifier cross-check matrix.
  const verifiers = [];
  const seenVerifiers = new Set();

  // 5a. Local node-native verifier.
  let nativePassed = false;
  let nativeRan = false;
  const nativeErrors = [];
  let receiptResult = null;

  const extraAlerts = [];
  if (options.receipt !== undefined) {
    nativeRan = true;
    try {
      receiptResult = verifyReceipt(options.receipt, {}, {
        ...(options.documents ? { documents: options.documents } : {}),
        ...(permitted.has('allowLegacy') ? { allowLegacy: true } : {}),
        ...(options.verifyKey !== undefined ? { verifyKey: options.verifyKey } : {}),
        ...(options.keyOwner !== undefined ? { keyOwner: options.keyOwner } : {}),
        ...(options.at !== undefined ? { at: options.at } : {}),
        ...(options.expectedVerificationMethod !== undefined ? { expectedVerificationMethod: options.expectedVerificationMethod } : {}),
        ...(options.expectedProofPurpose !== undefined ? { expectedProofPurpose: options.expectedProofPurpose } : {}),
      });
      const expectedProfile = 'epcis/cbv/2.0/' + challengeSpec.profile;
      const profileMatch = receiptResult.verdict?.profile === expectedProfile;
      if (!profileMatch) {
        nativeErrors.push(`receipt profile ${receiptResult.verdict?.profile} differs from challenge profile ${expectedProfile}`);
        fail('PROFILE_MISMATCH', `expected ${expectedProfile}, got ${receiptResult.verdict?.profile}`);
      }
      if (!receiptResult.valid) {
        nativeErrors.push('receipt verification failed: ' + receiptResult.mismatches.join(', '));
        fail('RECEIPT_INVALID', 'submitted receipt failed verification: ' + receiptResult.mismatches.join(', '));
      }
      if (receiptResult.verdict?.valid !== true || receiptResult.verdict?.errors !== 0) {
        nativeErrors.push(`receipt records failed document verdict (errors=${receiptResult.verdict?.errors})`);
        fail('DOCUMENT_VERDICT_FAILED', 'submitted receipt records a failing document validation');
      }
      if (receiptResult.verdict?.events === 0) {
        nativeErrors.push('submitted receipt records zero events');
        fail('NO_EVENTS', 'submitted receipt records zero events');
      }
      if (options.documents === undefined) {
        if (receiptResult.signature === 'absent') {
          if (!permitted.has('allowUnsignedReceipt')) {
            nativeErrors.push('unsigned receipt without original documents is not permitted');
            fail('UNSIGNED_RECEIPT_UNCONFIRMED', 'supply original --file documents, a signed receipt with --verify-key, or permit allowUnsignedReceipt');
          }
        } else if (receiptResult.signature !== 'verified') {
          nativeErrors.push('receipt signature was not verified without original documents');
          fail('RECEIPT_SIGNATURE_UNVERIFIED', 'supply --verify-key to verify the receipt signature, or supply original --file documents');
        }
      }
      for (const a of receiptResult.alerts || []) {
        if (!['RECEIPT_MISMATCH', 'RECORDED_VERDICT_FAILED', 'RECORDED_VERDICT_EMPTY'].includes(a.reason)) {
          if (a.reason === 'RECEIPT_NOT_CONFIRMED' && permitted.has('allowUnsignedReceipt') && receiptResult.signature === 'absent') continue;
          extraAlerts.push(a);
        }
      }
      nativePassed = nativeErrors.length === 0;
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      nativeErrors.push(e.message);
      fail('RECEIPT_ERROR', e.message);
      nativePassed = false;
    }
  } else if (options.documents !== undefined) {
    nativeRan = true;
    const rev = review(options.documents, challengeSpec.profile);
    if (!rev.valid || rev.errors > 0) {
      nativeErrors.push(`CBV ${challengeSpec.profile} review reported ${rev.errors} error(s)`);
      fail('NATIVE_REVIEW_FAILED', `CBV ${challengeSpec.profile} review reported ${rev.errors} error(s)`);
    } else if (rev.events === 0) {
      nativeErrors.push('supplied documents contain zero events');
      fail('NO_EVENTS', 'supplied documents contain zero events');
    }
    nativePassed = nativeErrors.length === 0;
  }

  if (nativeRan) {
    seenVerifiers.add('node-native');
    verifiers.push({
      verifier: 'node-native',
      ran: true,
      source: 'local-execution',
      passed: nativePassed,
      rulesetDigest: current.digest,
      errors: nativeErrors,
      ...(receiptResult ? { receiptChecks: receiptResult.checks, authenticated: receiptResult.authenticated } : {}),
    });
  }

  // 5b. External offline verifier reports.
  for (let i = 0; i < (options.verifierReports || []).length; i++) {
    const rep = normalizeExternalReport(options.verifierReports[i], i);
    if (seenVerifiers.has(rep.verifier)) {
      fail('DUPLICATE_VERIFIER_REPORT', `duplicate verifier report for "${rep.verifier}"`);
      continue;
    }
    seenVerifiers.add(rep.verifier);
    if (rep.rulesetDigest && rep.rulesetDigest !== pinnedDigest) {
      fail('VERIFIER_RULESET_MISMATCH', `verifier "${rep.verifier}" rulesetDigest differs from challenge pin`);
      rep.passed = false;
      rep.errors.push('rulesetDigest differs from challenge pin');
    }
    verifiers.push(rep);
  }
  verifiers.sort((a, b) => compareText(a.verifier, b.verifier));

  // 5c. Matrix evaluation: required verifiers, quorum, agreement.
  const required = [...(challengeSpec.requiredVerifiers || ['node-native'])].sort(compareText);
  const present = verifiers.map(v => v.verifier);
  const passedVerifiers = verifiers.filter(v => v.passed).map(v => v.verifier);
  const failedVerifiers = verifiers.filter(v => !v.passed).map(v => v.verifier);
  const missingVerifiers = required.filter(name => !seenVerifiers.has(name));
  const agreed = verifiers.length > 0 && (passedVerifiers.length === verifiers.length || failedVerifiers.length === verifiers.length);

  if (failedVerifiers.length > 0 && passedVerifiers.length > 0) {
    fail('VERIFIER_DISAGREEMENT', `verifiers disagreed: passed=[${passedVerifiers.join(', ')}], failed=[${failedVerifiers.join(', ')}]`);
  }
  for (const name of failedVerifiers) {
    if (name !== 'node-native') {
      fail('EXTERNAL_VERIFIER_FAILED', `independent verifier "${name}" reported failure`);
    }
  }

  const quorum = challengeSpec.quorum ?? required.length;
  const requiredPassedCount = required.filter(name => passedVerifiers.includes(name)).length;
  const quorumMet = requiredPassedCount >= quorum && failedVerifiers.length === 0;
  const incomplete = !quorumMet;

  if (missingVerifiers.length > 0 && !quorumMet) {
    extraAlerts.push(entry('VERIFIER_MISSING', 'required verifier report(s) not supplied: ' + missingVerifiers.join(', '),
      { missing: missingVerifiers }));
  } else if (missingVerifiers.length > 0 && quorumMet) {
    notices.push(entry('VERIFIER_OMITTED_WITH_QUORUM', 'quorum met without optional omitted verifier report(s): ' + missingVerifiers.join(', '),
      { missing: missingVerifiers, quorum, passed: requiredPassedCount }));
  }
  if (!quorumMet && errors.length === 0) {
    notices.push(entry('QUORUM_NOT_MET', `passed ${requiredPassedCount} of ${quorum} required verifiers`,
      { passed: requiredPassedCount, quorum }));
  }

  const valid = errors.length === 0;
  const allAlerts = alertsFrom(errors, extraAlerts);

  return {
    schema: CHALLENGE_RESULT_SCHEMA,
    challengeId: challengeSpec.id,
    valid,
    complete: !incomplete,
    quorumMet,
    reviewRequired: allAlerts.length > 0 || incomplete,
    specIdentity: {
      sealMatch,
      rulesetMatch,
      driftedFiles,
      fileChecks,
      unpermittedAssumptions,
      capViolations,
    },
    verifiers,
    matrix: {
      required,
      present,
      passed: passedVerifiers,
      failed: failedVerifiers,
      missing: missingVerifiers,
      quorum,
      agreed,
    },
    errors,
    alerts: allAlerts,
    notices,
    semanticBoundary: {
      answers: [...SEMANTIC_BOUNDARY.answers],
      notAnswered: [...SEMANTIC_BOUNDARY.notAnswered],
    },
    limits: [...CHALLENGE_LIMITS],
  };
}

module.exports = {
  createChallenge,
  verifyChallenge,
  CHALLENGE_SCHEMA,
  CHALLENGE_RESULT_SCHEMA,
  SEMANTIC_BOUNDARY,
  CHALLENGE_LIMITS,
  KNOWN_ASSUMPTIONS,
};
