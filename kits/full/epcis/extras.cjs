'use strict';

const fs = require('node:fs');
const { clockSkew } = require('./packing.cjs');
const path = require('node:path');
const { check, ProfileError } = require('./profile.cjs');
const { MAX_BYTES, MAX_RECEIPT_BYTES, readJSON, readReceipt, readSdJwtInput, receiptText, reviewLine } = require('./input.cjs');
const { history } = require('./history.cjs');
const { queryInFull, withID } = require('./eventid.cjs');
const { foldState } = require('./fold.cjs');
const { compile, queryDocument } = require('./query.cjs');
const {
  toDigitalLink, toUrn, translate, inspectIdentifier, schemes,
} = require('./digitallink.cjs');
const { wrapDte, verifyDte, maskEvents, verifyConnectivity, isEmpty } = require('./dte.cjs');
const { issueSdJwt, presentSdJwt, sdVerifyDte } = require('./sdjwt.cjs');
const { partnerReconcile, snapshotRevisit } = require('./reconcile.cjs');
const { toProvJson } = require('./prov.cjs');
const { readSecretFile, writeSecretFile } = require('./masking.cjs');
const {
  asWarnings, disclosureForLocalQuery,
  lotCooccurrence, identifierRetirementChain, sensorTraceAnomaly, lineageLeadTime,
} = require('./contracts.cjs');
const { runConformance, verifyReceipt, openReceipt, blastRadius } = require('./assurance.cjs');
const { withdrawalImpact } = require('./withdrawal.cjs');
const { evidenceCoverage, tableReport } = require('./evidence.cjs');
const { weightedBlastRadius, judge, checkJudgment } = require('./lineage.cjs');
const { readKeyFile, signDataIntegrity, assessTrust, verifyArtifact, trustExitCode } = require('./signing.cjs');
const { createBitstringStatusList } = require('./statuslist.cjs');
const {
  LOG_REFUSALS, createTransparencyLog, transparencyReceipt, verifyTransparencyReceipt,
  transparencyConsistencyProof, verifyTransparencyConsistency, cosignCheckpoint,
} = require('./transparency.cjs');
const { massBalanceAudit } = require('./mass-balance.cjs');
const { createChallenge, verifyChallenge } = require('./challenge.cjs');
const { verifyFutureInvariance, resilienceAudit } = require('./resilience.cjs');
const { exportOcel2, auditOcel2 } = require('./ocel.cjs');
const { verifyUntp, auditLinkset } = require('./untp-adapter.cjs');
const { partitionCutoverAudit } = require('./partition-audit.cjs');
const { auditUnitCodes, auditDocumentUnits, convertUnit } = require('./cbv/unit-convert.cjs');
const { validate, reviewEmpty, documentsOf } = require('./cbv/cli.cjs');
const { statusBasis } = require('./basis.cjs');
const { commands, accepted } = require('./options.cjs');

const names = command => 'use ' + command + ' ' + Object.keys(commands[command]).join('|');

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

// A file that somebody has to read back with this tool later.
function outputFile(value, what) {
  console.log(receiptText(value, what, 'use fewer documents at a time'));
}

// A report that can miss something: one line on stderr, and exit 2 if asked.
function outputReview(report, opts, format = x => x) {
  output(format(report));
  reviewLine(report);
  if (report.reviewRequired && opts['fail-on-review']) process.exitCode = 2;
}

// The same content as a provenance record. The verdict and what is said on
// stderr do not depend on it.
function formatOf(opts, kind) {
  check(opts.format === undefined || ['json', 'prov-json'].includes(opts.format), 'format', 'expected json or prov-json', 'InvalidInput');
  return (report, documents) => (opts.format === 'prov-json' ? toProvJson(report, { kind, documents }) : report);
}

// The same for a report that keeps its warnings in a disclosure.
function outputDisclosed(report) {
  output(report);
  const { warnings } = report.disclosure.advisory || report.disclosure;
  reviewLine({ alerts: warnings.map(x => ({ reason: x.code })), reviewRequired: warnings.length > 0 });
}

// What was made from a log, or why nothing was. A log that does not fit itself or
// its signature is a negative verdict on that log, not a mistake on the command line.
function outputLog(make) {
  let report;
  try { report = make(); } catch (e) {
    if (!(e instanceof ProfileError) || !LOG_REFUSALS.includes(e.code)) throw e;
    report = { ok: false, code: e.code, path: e.path, reason: e.reason, reviewRequired: true, alerts: [{ reason: e.code, detail: e.path + ' — ' + e.reason }] };
    process.exitCode = 2;
  }
  // No proof could be made from a log that is too large to be read again.
  console.log(receiptText(report, 'log', 'and a log holds every file in full. No log was made. ' + NEXT_LOG));
  reviewLine(report);
}

const NEXT_LOG = 'Keep the last log that can be read as it is and start a new one without --existing-log, with fewer files if there are many';
function readLog(file) {
  try { return readReceipt(file); }
  catch (e) {
    if (e.code !== 'TooLarge') throw e;
    throw new ProfileError(e.path, path.basename(file) + ' is larger than ' + MAX_RECEIPT_BYTES / 1024 / 1024 + ' MiB, so this tool cannot read this log. ' + NEXT_LOG, 'TooLarge');
  }
}

function readBoundedText(file) {
  check(typeof file === 'string' && file.length > 0, 'file', 'supply a local file path', 'InvalidInput');
  let stat;
  try { stat = fs.lstatSync(file); } catch {
    throw new ProfileError(file, 'file not found', 'InvalidInput');
  }
  check(stat.isFile(), 'file', 'expected a regular file', 'InvalidInput');
  check(stat.size <= MAX_BYTES, 'file',
    path.basename(file) + ' exceeds ' + (MAX_BYTES / 1024 / 1024) + ' MiB limit', 'TooLarge');
  const bytes = fs.readFileSync(file);
  check(bytes.length <= MAX_BYTES, 'file', 'file exceeds size limit', 'TooLarge');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ProfileError('file', 'invalid UTF-8', 'InvalidInput'); }
}

function readFiles(files, min = 1, max = 16, read = readJSON) {
  check(!Array.isArray(files) || max === 1 || files.length <= max, 'file', files?.length + ' documents, this tool reads up to ' + max +
    ' at once. Merge small ones (up to 1,000 events each) or leave out what is outside the time window or the lot in question', 'TooLarge');
  check(Array.isArray(files) && files.length >= min && files.length <= max, 'file',
    min === max ? `supply exactly ${min} document` : `supply ${min}..${max} documents`, 'InvalidInput');
  return files.map(file => ({ file, doc: read(file) }));
}

// dte wrap repeats its documents with more around them, so an envelope can be
// larger than a document may be.
function readDocumentOrEnvelope(file) {
  try { return readJSON(file); }
  catch (e) {
    if (e.code !== 'TooLarge') throw e;
    let doc = null;
    try { doc = readReceipt(file); } catch { /* the first answer is the right one */ }
    if (doc?.credentialSubject === undefined) throw e;
    return doc;
  }
}

function parseArgs(args, { values = [], bools = [], repeat = [] } = {}) {
  const opts = Object.create(null);
  const reps = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    check(arg.startsWith('--'), 'option', 'unexpected argument: ' + arg, 'InvalidInput');
    const key = arg.slice(2);
    check([...values, ...bools].includes(key), 'option', 'unknown option: ' + arg + ' (--help lists them)', 'InvalidInput');
    if (bools.includes(key)) {
      check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
      opts[key] = true;
    } else {
      const value = args[++i];
      check(value !== undefined && !value.startsWith('--'), key, 'value required', 'InvalidInput');
      if (repeat.includes(key)) {
        if (!reps[key]) reps[key] = [];
        reps[key].push(value);
      } else {
        check(!(key in opts), 'option', 'repeated option: ' + arg, 'InvalidInput');
        opts[key] = value;
      }
    }
  }
  return { opts, reps };
}

function gcpOptions(opts, reps) {
  const options = {};
  if (opts['gcp-length'] !== undefined) {
    const n = Number(opts['gcp-length']);
    check(Number.isSafeInteger(n), 'gcp-length', 'expected an integer', 'InvalidInput');
    options.gcpLength = n;
  }
  if (opts['gcp-table'] !== undefined) options.gcpTable = readJSON(opts['gcp-table']);
  if (reps['gcp-prefix'] && reps['gcp-prefix'].length) {
    const table = { ...(options.gcpTable || {}) };
    for (const item of reps['gcp-prefix']) {
      const m = /^(\d{6,12})=(\d{1,2})$/.exec(item);
      check(m, 'gcp-prefix', 'use <6..12-digit prefix>=<GCP length>', 'InvalidInput');
      table[m[1]] = Number(m[2]);
    }
    options.gcpTable = table;
  }
  return options;
}

function runDl(args) {
  check(args.length > 0, 'dl', names('dl'), 'InvalidInput');
  const sub = args[0];
  if (sub === 'schemes') {
    output({ profile: 'epcis/digital-link/1.0', count: schemes().length, schemes: schemes() });
    return;
  }
  check(['translate', 'validate'].includes(sub), 'dl', names('dl'), 'InvalidInput');
  const rest = args.slice(1);
  let positional = null;
  const filtered = [];
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--') && positional === null && i === 0) {
      positional = rest[i]; continue;
    }
    filtered.push(rest[i]);
  }
  const { opts, reps } = parseArgs(filtered, accepted('dl', sub));
  const value = positional ?? opts.value;
  check(typeof value === 'string' && value.length > 0, 'value', 'supply --value or a positional identifier', 'InvalidInput');
  const gcp = gcpOptions(opts, reps);
  if (sub === 'translate') {
    check(['dl', 'urn'].includes(opts.to), 'to', 'supply --to dl or --to urn', 'InvalidInput');
    try {
      const result = translate(value, { to: opts.to, ...gcp });
      output(result);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      output({ ok: false, code: e.code || 'InvalidInput', reason: e.reason || e.message });
      process.exitCode = 2;
    }
    return;
  }
  const result = inspectIdentifier(value, gcp);
  output(result);
  if (!result.ok) process.exitCode = 2;
}

function runFold(args) {
  const { opts, reps } = parseArgs(args, accepted('fold', ''));
  const files = reps.file || [];
  const docs = documentsOf(readFiles(files));
  const folded = foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'],
    ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) });
  const alerts = [['UNRESOLVED_CORRECTIONS', folded.unresolved], ['MISSING_ORIGINALS', folded.absentOriginals],
    ['UNKNOWN_RECORD_TIME', folded.bitemporal.unknownRecordTime.map(x => x.eventID)]]
    .filter(([, ids]) => ids.length).map(([reason, ids]) => ({ reason, count: ids.length, examples: ids.slice(0, 5) })).concat(folded.alerts);
  const report = {
    profile: 'epcis/fold-state/1.0',
    asOf: folded.asOf,
    counts: folded.bitemporal.counts,
    stateDigest: folded.bitemporal.stateDigest,
    effectiveEventIDs: folded.bitemporal.effectiveEventIDs,
    reviewRequired: alerts.length > 0,
    alerts, notices: folded.notices,
    effective: folded.effective.map(withID),
    declarations: folded.raw.filter(e => e.errorDeclaration).map(withID),
    absentOriginals: folded.absentOriginals,
    unresolvedCorrections: folded.unresolved,
    ignored: folded.bitemporal.ignored,
    unknownRecordTime: folded.bitemporal.unknownRecordTime,
    unresolvedDetails: folded.bitemporal.unresolvedDetails,
    absentOriginalDetails: folded.bitemporal.absentOriginalDetails,
  };
  if (opts['verify-leak-free']) {
    const invariance = verifyFutureInvariance(docs, {
      eventTime: opts.at,
      recordTime: opts['as-of-record-time'],
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
    });
    report.futureInvariance = invariance;
    if (!invariance.leakFree) {
      report.reviewRequired = true;
      report.alerts.push(...invariance.alerts);
      process.exitCode = 2;
    }
  }
  output(report);
  reviewLine(report);
  if (folded.unresolved.length || folded.absentOriginals.length) process.exitCode = 2;
}

function signingOptions(opts) {
  if (opts['sign-key'] === undefined) {
    check(opts['verification-method'] === undefined && opts.created === undefined && opts['proof-purpose'] === undefined,
      'sign-key', '--verification-method, --created and --proof-purpose require --sign-key', 'InvalidInput');
    return {};
  }
  check(opts['verification-method'], 'verification-method', 'supply --verification-method <URI> with --sign-key', 'InvalidInput');
  return {
    signKey: readKeyFile(opts['sign-key'], 'private'),
    verificationMethod: opts['verification-method'],
    ...(opts.created !== undefined ? { created: opts.created } : {}),
    ...(opts['proof-purpose'] !== undefined ? { proofPurpose: opts['proof-purpose'] } : {}),
  };
}

function verifyKeyOptions(opts) {
  const time = opts.at !== undefined ? { at: opts.at } : {};
  if (opts['verify-key'] === undefined) {
    check(opts['verification-method'] === undefined && opts['proof-purpose'] === undefined && opts['key-owner'] === undefined,
      'verify-key', '--key-owner, --verification-method and --proof-purpose require --verify-key', 'InvalidInput');
    return time;
  }
  return {
    ...time,
    verifyKey: readKeyFile(opts['verify-key'], 'public'),
    ...(opts['key-owner'] !== undefined ? { keyOwner: opts['key-owner'] } : {}),
    ...(opts['proof-purpose'] !== undefined ? { expectedProofPurpose: opts['proof-purpose'] } : {}),
    ...(opts['verification-method'] !== undefined ? { expectedVerificationMethod: opts['verification-method'] } : {}),
  };
}

// The file is for others, so this line has to name what the alerts are about.
const reviewNamed = ({ alerts, reviewRequired }) => reviewLine({ reviewRequired, alerts: alerts.map(({ reason, examples }) => ({ reason: reason + (examples ? ' (' + examples.join(', ') + ')' : '') })) });

function maskOptions(opts) {
  return {
    ...(opts['secret-file'] !== undefined ? { secret: readSecretFile(opts['secret-file']) } : {}),
    ...(opts['allow-guessable'] ? { allowGuessable: true } : {}),
  };
}

function buildStatusListOptions(listFiles, listKeyFile, maxAgeRaw) {
  const hasLists = Array.isArray(listFiles) && listFiles.length > 0;
  if (!hasLists) {
    check(listKeyFile === undefined && maxAgeRaw === undefined, 'status-list',
      '--status-list-key and --max-status-age-hours require --status-list', 'InvalidInput');
    return {};
  }
  const maxStatusAgeHours = maxAgeRaw === undefined ? undefined : Number(maxAgeRaw);
  check(maxStatusAgeHours === undefined || (Number.isFinite(maxStatusAgeHours) && maxStatusAgeHours > 0),
    'max-status-age-hours', 'expected a positive number of hours', 'InvalidInput');
  return {
    statusLists: listFiles.map(readReceipt),
    ...(listKeyFile !== undefined ? { statusListKey: readKeyFile(listKeyFile, 'public') } : {}),
    ...(maxStatusAgeHours !== undefined ? { maxStatusAgeHours } : {}),
  };
}

function runDte(args) {
  check(args.length > 0, 'dte', names('dte'), 'InvalidInput');
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'wrap') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(reps.file && reps.file.length, 'file', 'supply 1..16 EPCIS documents', 'InvalidInput');
    check(opts.id, 'id', 'supply --id <credential URI>', 'InvalidInput');
    check(opts.issuer, 'issuer', 'supply --issuer <DID>', 'InvalidInput');
    check(opts['issuer-name'], 'issuer-name', 'supply --issuer-name <name>', 'InvalidInput');
    const files = readFiles(reps.file);
    const credential = wrapDte(files.map(x => x.doc), {
      id: opts.id, issuer: opts.issuer, issuerName: opts['issuer-name'],
      name: opts.name, validFrom: opts['valid-from'], validUntil: opts['valid-until'],
      untpContext: opts['untp-context'],
      ...(opts['credential-status'] !== undefined ? { credentialStatus: readJSON(opts['credential-status']) } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...signingOptions(opts),
    });
    outputFile(credential, 'envelope');
    reviewEmpty(files);
    // dte verify refuses an envelope that has run out or was signed in the
    // future. One that starts later was meant that way.
    const alerts = assessTrust(credential).errors.filter(e => e.code !== 'NOT_YET_VALID').map(e => ({ reason: e.code }));
    reviewLine({ alerts, reviewRequired: alerts.length > 0 });
    return;
  }
  if (sub === 'verify') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(opts.file, 'file', 'supply --file <credential.json>', 'InvalidInput');
    const credential = readReceipt(opts.file);
    const sourceDocs = reps.source && reps.source.length ? documentsOf(readFiles(reps.source)) : undefined;
    const report = verifyDte(credential, { ...(sourceDocs ? { documents: sourceDocs } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...(opts['status-checked'] ? { statusChecked: true } : {}),
      ...buildStatusListOptions(reps['status-list'], opts['status-list-key'], opts['max-status-age-hours']),
      ...verifyKeyOptions(opts) });
    output(report);
    reviewLine(report.advisory || report);
    process.exitCode = trustExitCode(report.advisory || report, opts['require-authenticated']);
    return;
  }
  if (sub === 'secret') {
    const { opts } = parseArgs(rest, accepted('dte', sub));
    check(opts.out, 'out', 'supply --out <new file>', 'InvalidInput');
    writeSecretFile(opts.out);
    output({ schema: 'epcis/masking-secret/1.0', path: path.resolve(opts.out), bytes: 32, encoding: 'hex',
      use: 'Keep this file and do not send it with the masked file. Whoever has it can test any identifier; without it nobody can check or link the masked file again.' });
    return;
  }
  if (sub === 'mask') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    const docs = documentsOf(readFiles(reps.file || [], 1, 16, readDocumentOrEnvelope));
    const partyMap = opts['party-map'] ? readJSON(opts['party-map']) : {};
    check(partyMap && typeof partyMap === 'object' && !Array.isArray(partyMap), 'party-map',
      'expected a JSON object mapping identifier URI to DID', 'InvalidInput');
    const masked = maskEvents(docs, { partyMap, ...maskOptions(opts),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    outputFile(masked, 'masked file');
    reviewLine(masked.advisory || masked);
    return;
  }
  if (sub === 'prove') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(opts.masked, 'masked', 'supply --masked <masked.json>', 'InvalidInput');
    const masked = readReceipt(opts.masked);
    const candidates = reps.uri && reps.uri.length
      ? reps.uri
      : documentsOf(readFiles(reps.original || [], 1, 16, readDocumentOrEnvelope));
    const result = verifyConnectivity(masked, candidates, maskOptions(opts));
    output(result);
    reviewLine(result);
    if (!result.linked) process.exitCode = result.alerts.some(x => x.reason === 'NO_EVENTS') ? 3 : 2;
    return;
  }
  if (sub === 'sd-sign') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(reps.file && reps.file.length, 'file', 'supply 1..16 EPCIS documents', 'InvalidInput');
    check(opts.id, 'id', 'supply --id <credential URI>', 'InvalidInput');
    check(opts.issuer, 'issuer', 'supply --issuer <DID>', 'InvalidInput');
    check(opts['issuer-name'], 'issuer-name', 'supply --issuer-name <name>', 'InvalidInput');
    check(opts['sign-key'], 'sign-key', 'supply --sign-key <key.pem|jwk>', 'InvalidInput');
    check(opts['verification-method'], 'verification-method', 'supply --verification-method <URI>', 'InvalidInput');
    const files = readFiles(reps.file);
    const decoys = numberOpt(opts, 'decoys');
    const report = issueSdJwt(files.map(x => x.doc), {
      id: opts.id,
      issuer: opts.issuer,
      issuerName: opts['issuer-name'],
      name: opts.name,
      validFrom: opts['valid-from'],
      validUntil: opts['valid-until'],
      untpContext: opts['untp-context'],
      ...(opts['credential-status'] !== undefined ? { credentialStatus: readJSON(opts['credential-status']) } : {}),
      ...(opts['holder-key'] !== undefined ? { holderPublicKey: readKeyFile(opts['holder-key'], 'public') } : {}),
      signKey: readKeyFile(opts['sign-key'], 'private'),
      verificationMethod: opts['verification-method'],
      ...(opts.created !== undefined ? { created: opts.created } : {}),
      ...(reps['disclose-field'] && reps['disclose-field'].length ? { discloseFields: reps['disclose-field'] } : {}),
      ...(reps['disclose-array-field'] && reps['disclose-array-field'].length ? { discloseArrayFields: reps['disclose-array-field'] } : {}),
      ...(opts['disclose-all'] ? { discloseAll: true } : {}),
      ...(decoys !== undefined ? { decoys } : {}),
    });
    outputFile(report.file, 'sd-jwt');
    reviewEmpty(files);
    reviewNamed(report);
    return;
  }
  if (sub === 'sd-disclose') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(opts.file, 'file', 'supply --file <sdjwt.json>', 'InvalidInput');
    const input = readSdJwtInput(opts.file);
    const report = presentSdJwt(input, {
      ...(reps.reveal && reps.reveal.length ? { reveal: reps.reveal } : {}),
      ...(reps.hide && reps.hide.length ? { hide: reps.hide } : {}),
      ...(opts['kb-sign-key'] !== undefined ? { kbSignKey: readKeyFile(opts['kb-sign-key'], 'private') } : {}),
      ...(opts.nonce !== undefined ? { nonce: opts.nonce } : {}),
      ...(opts.audience !== undefined ? { audience: opts.audience } : {}),
    });
    outputFile(report.file, 'sd-jwt');
    // The file is for the partner, so what is hidden is said here only. A name
    // from the file of somebody else must not move the cursor.
    const count = new Map(), plain = name => name.replace(/[^\x21-\x7e\xa1-\uffff]/g, '?');
    for (const { claim } of report.hidden) count.set(claim, (count.get(claim) || 0) + 1);
    console.error('epcis: hidden — ' + ([...count].map(([claim, n]) => plain(claim) + ' (' + n + ')').join(', ') || 'nothing') + '. The receiver can read ' + report.shown.map(plain).join(', ') +
      (report.declared.length ? '. Of the hidden fields @context still has the names ' + report.declared.map(plain).join(', ') : ''));
    reviewNamed(report);
    return;
  }
  if (sub === 'sd-verify') {
    const { opts, reps } = parseArgs(rest, accepted('dte', sub));
    check(opts.file, 'file', 'supply --file <sdjwt.json>', 'InvalidInput');
    const input = readSdJwtInput(opts.file);
    const sourceDocs = reps.source && reps.source.length ? documentsOf(readFiles(reps.source)) : undefined;
    check(opts['verify-key'] !== undefined || (opts['key-owner'] === undefined && opts['verification-method'] === undefined),
      'verify-key', '--key-owner and --verification-method require --verify-key', 'InvalidInput');
    const report = sdVerifyDte(input, {
      ...(sourceDocs ? { documents: sourceDocs } : {}),
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['verify-key'] !== undefined ? { verifyKey: readKeyFile(opts['verify-key'], 'public') } : {}),
      ...(opts['key-owner'] !== undefined ? { keyOwner: opts['key-owner'] } : {}),
      ...(opts['verification-method'] !== undefined ? { expectedVerificationMethod: opts['verification-method'] } : {}),
      ...(opts['expected-nonce'] !== undefined ? { expectedNonce: opts['expected-nonce'] } : {}),
      ...(opts['expected-audience'] !== undefined ? { expectedAudience: opts['expected-audience'] } : {}),
      ...(opts['require-key-binding'] ? { requireKeyBinding: true } : {}),
      ...(opts['status-checked'] ? { statusChecked: true } : {}),
      ...buildStatusListOptions(reps['status-list'], opts['status-list-key'], opts['max-status-age-hours']),
    });
    output(report);
    reviewLine(report);
    process.exitCode = trustExitCode(report, opts['require-authenticated']);
    return;
  }
  throw new ProfileError('dte', names('dte'), 'InvalidInput');
}

function numberOpt(opts, key) {
  if (opts[key] === undefined) return undefined;
  check(typeof opts[key] === 'string' && opts[key].trim().length > 0, key, 'expected a number', 'InvalidInput');
  const n = Number(opts[key]);
  check(Number.isFinite(n), key, 'expected a number', 'InvalidInput');
  return n;
}

function runContracts(args) {
  check(args.length > 0, 'contracts', names('contracts'), 'InvalidInput');
  const name = args[0], rest = args.slice(1);
  if (name === 'expectedEventCoverage') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const manifest = readJSON(opts.manifest);
    // Preserve document slots: a missing or refused input is not an empty
    // export and must not shift subsequent source attribution.
    const files = readFiles(reps.file || [], 0, 16, file => {
      try { return readJSON(file); }
      catch (error) {
        if (error instanceof ProfileError || ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error.code)) return null;
        throw error;
      }
    });
    const report = require('./coverage.cjs').expectedEventCoverage(manifest, files.map(x => x.doc), {
      ...(opts['completeness-census'] ? { completenessCensus: true } : {}),
      ...(opts['prior-report'] !== undefined ? { priorReport: readReceipt(opts['prior-report']) } : {}),
    });
    output(report);
    reviewEmpty(files);
    if (report.findings.length) process.exitCode = 2;
    else if (report.incompleteReasons.length) process.exitCode = 3;
    return;
  }
  if (name === 'conformanceSuite') {
    parseArgs(rest, accepted('contracts', name));
    const result = runConformance();
    output(result);
    if (!result.baseValid || result.passed !== result.cases) process.exitCode = 2;
    return;
  }
  if (name === 'evidenceCoverage') {
    parseArgs(rest, accepted('contracts', name));
    output(evidenceCoverage());
    return;
  }
  if (name === 'tableReport') {
    parseArgs(rest, accepted('contracts', name));
    const result = tableReport();
    output(result);
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (name === 'validationReceipt') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.mask || (opts['secret-file'] === undefined && !opts['allow-guessable']), 'mask',
      '--secret-file and --allow-guessable require --mask', 'InvalidInput');
    const format = formatOf(opts, 'validationReceipt');
    const docs = documentsOf(readFiles(reps.file || []));
    return validate(docs, opts.profile || 'compliant',
      { receipt: true, format, ...(opts.mask ? { mask: true, maskOptions: maskOptions(opts) } : {}), ...signingOptions(opts) });
  }
  if (name === 'verifyReceipt') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.receipt, 'receipt', 'supply --receipt <receipt.json>', 'InvalidInput');
    const documents = reps.file ? documentsOf(readFiles(reps.file)) : undefined;
    const result = verifyReceipt(readReceipt(opts.receipt), {},
      { ...(documents ? { documents } : {}), ...(opts['allow-legacy'] ? { allowLegacy: true } : {}),
        ...(opts['secret-file'] !== undefined ? { maskOptions: maskOptions(opts) } : {}), ...verifyKeyOptions(opts) });
    output(result);
    reviewLine(result);
    process.exitCode = trustExitCode(result, opts['require-authenticated']);
    return;
  }
  if (name === 'signArtifact') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    check(opts.file, 'file', 'supply --file <artifact.json>', 'InvalidInput');
    check(opts['sign-key'], 'sign-key', 'supply --sign-key <key.pem|jwk>', 'InvalidInput');
    const artifact = readReceipt(opts.file);
    outputFile(signDataIntegrity(artifact, signingOptions(opts)), 'signed file');
    reviewEmpty([{ file: opts.file, doc: artifact }]);
    return;
  }
  if (name === 'verifyArtifact') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.file, 'file', 'supply --file <signed.json>', 'InvalidInput');
    check(opts['verify-key'], 'verify-key', 'supply --verify-key <pub.pem|jwk>', 'InvalidInput');
    const artifact = readReceipt(opts.file);
    const result = verifyArtifact(artifact, {
      ...verifyKeyOptions(opts),
      ...(opts['status-checked'] ? { statusChecked: true } : {}),
      ...buildStatusListOptions(reps['status-list'], opts['status-list-key'], opts['max-status-age-hours']),
    });
    output(result);
    reviewLine(result);
    process.exitCode = trustExitCode(result, opts['require-authenticated']);
    return;
  }
  if (name === 'createStatusList') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.id, 'id', 'supply --id <URI>', 'InvalidInput');
    check(opts.issuer, 'issuer', 'supply --issuer <DID>', 'InvalidInput');
    const size = numberOpt(opts, 'size');
    const statusSize = numberOpt(opts, 'status-size');
    const ttl = numberOpt(opts, 'ttl');
    const revokedIndices = (reps.revoked || []).map(v => {
      check(/^(0|[1-9]\d*)$/.test(v), 'revoked', 'expected a non-negative integer bit index', 'InvalidInput');
      return Number(v);
    });
    const listDoc = createBitstringStatusList({
      id: opts.id,
      issuer: opts.issuer,
      ...(opts['issuer-name'] !== undefined ? { issuerName: opts['issuer-name'] } : {}),
      ...(opts.purpose !== undefined ? { statusPurpose: opts.purpose } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(statusSize !== undefined ? { statusSize } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
      revokedIndices,
      ...(opts['valid-from'] !== undefined ? { validFrom: opts['valid-from'] } : {}),
      ...(opts['valid-until'] !== undefined ? { validUntil: opts['valid-until'] } : {}),
      ...signingOptions(opts),
    });
    outputFile(listDoc, 'status list');
    return;
  }
  if (name === 'transparencyLog') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const files = reps.file || [];
    check(files.length > 0 || opts['existing-log'] !== undefined, 'file', 'supply at least one --file or --existing-log', 'InvalidInput');
    check(files.length <= 256, 'file', 'supply at most 256 artifacts per call', 'InvalidInput');
    const artifacts = files.map(readReceipt);
    const existingLog = opts['existing-log'] !== undefined ? readLog(opts['existing-log']) : undefined;
    const empty = artifacts.flatMap((doc, i) => (isEmpty(doc) ? [i] : []));
    outputLog(() => {
      const log = createTransparencyLog(artifacts, {
        ...(existingLog !== undefined ? { existingLog } : {}),
        ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
        ...(opts['verify-key'] !== undefined ? { verifyKey: readKeyFile(opts['verify-key'], 'public') } : {}),
        ...(opts['relayed-from'] !== undefined ? { relayedFrom: opts['relayed-from'] } : {}),
        ...signingOptions(opts),
      });
      return !empty.length ? log : { ...log, reviewRequired: true, alerts: [...(log.alerts || []),
        { reason: 'NO_EVENTS', detail: 'these entries are EPCIS documents without an event; the log holds them, and they say nothing', count: empty.length,
          examples: empty.slice(0, 5).map(i => ({ index: log.treeSize - artifacts.length + i })) }] };
    });
    return;
  }
  if (name === 'witnessCheckpoint') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    const hasLog = opts.log !== undefined;
    const hasCp = opts.checkpoint !== undefined;
    check(hasLog !== hasCp, 'witnessCheckpoint', 'supply either --log or --checkpoint, not both', 'InvalidInput');
    check(opts['witness-key'], 'witness-key', 'supply --witness-key <key.pem|jwk>', 'InvalidInput');
    check(opts['verification-method'], 'verification-method', 'supply --verification-method <URI>', 'InvalidInput');
    const inputDoc = hasLog ? readLog(opts.log) : readReceipt(opts.checkpoint);
    outputLog(() => cosignCheckpoint(inputDoc, {
      signKey: readKeyFile(opts['witness-key'], 'private'),
      verificationMethod: opts['verification-method'],
      ...(opts['witness-name'] !== undefined ? { witnessName: opts['witness-name'] } : {}),
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
      ...(opts['previous-checkpoint'] !== undefined ? { previousCheckpoint: readReceipt(opts['previous-checkpoint']) } : {}),
      ...(opts.consistency !== undefined ? { consistencyProof: readReceipt(opts.consistency) } : {}),
    }));
    return;
  }
  if (name === 'transparencyReceipt') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    check(opts.log, 'log', 'supply --log <log.json>', 'InvalidInput');
    const index = numberOpt(opts, 'index');
    check(index !== undefined, 'index', 'supply --index <N>', 'InvalidInput');
    outputLog(() => transparencyReceipt(readLog(opts.log), index));
    return;
  }
  if (name === 'transparencyConsistency') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    check(opts.log, 'log', 'supply --log <log.json>', 'InvalidInput');
    const oldSize = numberOpt(opts, 'old-size');
    check(oldSize !== undefined, 'old-size', 'supply --old-size <M>', 'InvalidInput');
    outputLog(() => transparencyConsistencyProof(readLog(opts.log), oldSize));
    return;
  }
  if (name === 'verifyTransparency') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const inclusionMode = opts.entry !== undefined || opts.receipt !== undefined;
    const consistencyMode = opts.consistency !== undefined;
    check(inclusionMode !== consistencyMode, 'verifyTransparency',
      'use either --entry + --receipt or --consistency + --old-size/--old-root/--new-size/--new-root', 'InvalidInput');
    if (inclusionMode) {
      check(opts['old-size'] === undefined && opts['old-root'] === undefined &&
        opts['new-size'] === undefined && opts['new-root'] === undefined,
        'verifyTransparency', '--old-size/--old-root/--new-size/--new-root require --consistency', 'InvalidInput');
      check(opts.entry && opts.receipt, 'verifyTransparency', 'supply both --entry and --receipt', 'InvalidInput');
      const treeSize = numberOpt(opts, 'tree-size');
      const quorum = numberOpt(opts, 'quorum');
      const witnessKeys = reps['witness-key'] ? reps['witness-key'].map(k => readKeyFile(k, 'public')) : undefined;
      const result = verifyTransparencyReceipt(readReceipt(opts.entry), readReceipt(opts.receipt),
        { ...(opts.root !== undefined ? { rootHash: opts.root } : {}), ...(treeSize !== undefined ? { treeSize } : {}),
          ...(opts.checkpoint !== undefined ? { checkpoint: readReceipt(opts.checkpoint) } : {}),
          ...(witnessKeys ? { witnessKeys } : {}),
          ...(quorum !== undefined ? { quorum } : {}),
          ...(opts['compare-checkpoint'] !== undefined ? { compareCheckpoint: readReceipt(opts['compare-checkpoint']) } : {}),
          ...(opts['compare-consistency'] !== undefined ? { compareConsistency: readReceipt(opts['compare-consistency']) } : {}),
          ...verifyKeyOptions(opts) });
      output(result);
      reviewLine(result);
      process.exitCode = trustExitCode(result, opts['require-authenticated']);
      return;
    }
    check(['verify-key', 'key-owner', 'at', 'verification-method', 'proof-purpose', 'root', 'tree-size', 'require-authenticated',
      'checkpoint', 'quorum', 'compare-checkpoint', 'compare-consistency'].every(k => opts[k] === undefined) && !(reps['witness-key']?.length),
      'verifyTransparency', '--root, --tree-size, --checkpoint, --witness-key, --require-authenticated and the options for a signature are only valid with --entry + --receipt', 'InvalidInput');
    const oldSize = numberOpt(opts, 'old-size');
    const newSize = numberOpt(opts, 'new-size');
    check(oldSize !== undefined && newSize !== undefined && opts['old-root'] && opts['new-root'],
      'verifyTransparency', 'supply --consistency, --old-size, --old-root, --new-size and --new-root', 'InvalidInput');
    const result = verifyTransparencyConsistency(oldSize, opts['old-root'], newSize, opts['new-root'],
      readReceipt(opts.consistency));
    output(result);
    reviewLine(result);
    if (!result.valid) process.exitCode = 2;
    return;
  }
  if (name === 'convertUnit') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    const value = numberOpt(opts, 'value');
    check(value !== undefined && opts.from && opts.to, 'convertUnit',
      'supply --value, --from and --to', 'InvalidInput');
    try {
      // JavaScript reads 1e-400 as 0. The digits say that the amount is not 0.
      check(value !== 0 || !/[1-9]/.test(opts.value.split(/e/i)[0]), 'value', opts.value.trim() + ' is too small to convert: it would be read as 0', 'OUT_OF_RANGE');
      output(convertUnit(value, opts.from, opts.to, {
        ...(opts.measurement !== undefined ? { measurement: opts.measurement } : {}),
        ...(opts['no-affine'] ? { allowAffine: false } : {}),
      }));
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      if (['DEPRECATED_UNIT', 'UNKNOWN_UNIT', 'INCOMPATIBLE_DIMENSION',
        'INCOMPATIBLE_MEASUREMENT', 'AFFINE_RATIO_DISALLOWED', 'BELOW_ABSOLUTE_ZERO', 'OUT_OF_RANGE'].includes(e.code)) {
        output({ ok: false, code: e.code, reason: e.reason || e.message });
        process.exitCode = 2;
        return;
      }
      throw e;
    }
    return;
  }
  if (name === 'auditUnit') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const hasCodes = reps.code && reps.code.length > 0;
    const hasFiles = reps.file && reps.file.length > 0;
    check(hasCodes !== hasFiles, 'auditUnit', 'supply either --code or --file, not both', 'InvalidInput');
    if (hasCodes) {
      const result = auditUnitCodes(reps.code);
      output(result);
      if (!result.ok) process.exitCode = 2;
      return;
    }
    const result = auditDocumentUnits(documentsOf(readFiles(reps.file)));
    output(result);
    if (result.alerts) reviewLine(result);
    if (!result.ok) process.exitCode = result.alerts ? 3 : 2;
    return;
  }
  if (name === 'statusBasis') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = documentsOf(readFiles(reps.file || []));
    outputReview(statusBasis(docs, {
      root: opts.root,
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['as-of-record-time'] !== undefined ? { recordTime: opts['as-of-record-time'] } : {}),
      ...(opts['input-amount'] !== undefined ? { inputAmount: opts['input-amount'] } : {}),
      packingAmount: opts['packing-amount'],
      packingRules: opts['packing-rules'] === undefined ? undefined : readJSON(opts['packing-rules']),
      handover: opts.handover === true, allowSplitHandover: opts['allow-split-handover'] === true, clockSkewMs: clockSkew(opts['clock-skew-ms']),
      ...(opts['no-retracted'] ? { includeRetracted: false } : {}),
      ...(opts['completeness-census'] ? { completenessCensus: true } : {}),
    }), opts);
    return;
  }
  if (name === 'withdrawalImpact') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(reps.receipt, 'receipt', 'supply --receipt <receipt.json>', 'InvalidInput');
    const files = reps.receipt;
    check(files.length <= 1000, 'receipt', 'supply 1..1000 receipts', 'InvalidInput');
    const receipts = files.map(file => {
      try {
        const receipt = readReceipt(file);
        openReceipt(receipt);
        return receipt;
      } catch (e) {
        // One bad file among many has to be findable.
        throw new ProfileError(file, e instanceof ProfileError ? e.message : e.code || 'unreadable', e.code);
      }
    });
    const ledgers = reps.withdrawals ? readFiles(reps.withdrawals).map(x => x.doc) : [];
    const result = withdrawalImpact(receipts, { withdrawals: ledgers, ...verifyKeyOptions(opts) });
    result.results = result.results.map(({ index, ...r }) => ({ file: files[index], ...r }));
    output(result);
    reviewLine(result);
    if (result.counts.clear !== result.counts.receipts || result.doubtful) process.exitCode = 2;
    return;
  }
  if (name === 'blastRadius') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = documentsOf(readFiles(reps.file || []));
    const budget = numberOpt(opts, 'budget');
    outputReview(blastRadius(docs, { root: opts.root,
      ...(budget !== undefined ? { budget } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}) }), opts);
    return;
  }
  if (name === 'weightedBlastRadius') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = documentsOf(readFiles(reps.file || []));
    const budget = numberOpt(opts, 'budget');
    const tolerance = numberOpt(opts, 'tolerance');
    const maxDepth = numberOpt(opts, 'max-depth');
    outputReview(weightedBlastRadius(docs, { root: opts.root,
      ...(budget !== undefined ? { budget } : {}),
      ...(tolerance !== undefined ? { tolerance } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
      ...(opts['convert-units'] ? { convertUnits: true } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}) }), opts);
    return;
  }
  if (name === 'judgmentProfile') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    check(!(opts.profile && opts['profile-file']), 'profile',
      'supply --profile or --profile-file, not both', 'InvalidInput');
    const format = formatOf(opts, 'judgmentProfile');
    const docs = documentsOf(readFiles(reps.file || []));
    const budget = numberOpt(opts, 'budget');
    const report = judge(docs, { root: opts.root,
      profile: opts['profile-file'] ? readJSON(opts['profile-file']) : opts.profile || 'baseline',
      ...(budget !== undefined ? { budget } : {}),
      ...(reps.exclude?.length ? { exclude: reps.exclude } : {}),
      maskOptions: maskOptions(opts),
      ...signingOptions(opts) });
    outputReview(report, opts, format);
    return;
  }
  if (name === 'judgmentStaleness') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.judgment, 'judgment', 'supply --judgment <judgment.json>', 'InvalidInput');
    const documents = reps.file ? documentsOf(readFiles(reps.file)) : undefined;
    const result = checkJudgment(readReceipt(opts.judgment),
      { ...(documents ? { documents } : {}), maskOptions: maskOptions(opts), ...verifyKeyOptions(opts) });
    output(result);
    reviewLine(result);
    if (result.status !== 'current' || (opts['require-authenticated'] && !result.authenticated)) process.exitCode = 2;
    return;
  }
  if (name === 'lineageLeadTime' || name === 'criticalPathLeadTime') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', 'lineageLeadTime'));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = documentsOf(readFiles(reps.file || []));
    const folded = (opts.at !== undefined || opts['as-of-record-time'] !== undefined)
      ? foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'],
        ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) })
      : history(docs);
    outputReview(lineageLeadTime(folded, opts.root, {
      ...(opts.at !== undefined && opts['as-of-record-time'] === undefined ? { at: opts.at } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
    }), opts);
    return;
  }
  if (name === 'lotCooccurrence') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const docs = documentsOf(readFiles(reps.file || []));
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const resources = opts.resources ? opts.resources.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const minCount = numberOpt(opts, 'min-count');
    const rareThreshold = numberOpt(opts, 'rare-threshold');
    let adjust;
    if (opts.adjust) {
      adjust = { enabled: true };
      for (const [flag, key] of [['adjust-max-neighbors', 'maxNeighbors'], ['adjust-max-ways', 'maxWays'],
        ['adjust-max-rank-drop', 'maxRankDrop'], ['adjust-score-drop-ratio', 'maxScoreDropRatio'],
        ['adjust-vote-weight', 'voteWeight']]) {
        const v = numberOpt(opts, flag);
        if (v !== undefined) adjust[key] = v;
      }
    }
    const seed = numberOpt(opts, 'seed');
    const permutations = numberOpt(opts, 'permutations');
    const minIndependentRuns = numberOpt(opts, 'min-independent-runs');
    check(opts['null-control'] || (seed === undefined && permutations === undefined && minIndependentRuns === undefined),
      'null-control', '--seed, --permutations and --min-independent-runs require --null-control', 'InvalidInput');
    const result = lotCooccurrence(docs, {
      root: opts.root, window, resources,
      ...(minCount !== undefined ? { minCount } : {}),
      ...(rareThreshold !== undefined ? { rareThreshold } : {}),
      ...(adjust !== undefined ? { adjust } : {}),
      ...(opts['null-control'] ? { nullControl: true } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(permutations !== undefined ? { permutations } : {}),
      ...(minIndependentRuns !== undefined ? { minIndependentRuns } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'],
          ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) } } : {}),
    });
    outputDisclosed(result);
    return;
  }
  if (name === 'identifierRetirementChain') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const input = {};
    if (opts.identifier !== undefined) input.identifier = opts.identifier;
    if (opts.term !== undefined) input.term = { group: opts['term-group'], value: opts.term };
    if (opts['event-id'] !== undefined) input.eventID = opts['event-id'];
    check(Object.keys(input).length > 0, 'contracts',
      'supply --identifier, --term or --event-id', 'InvalidInput');
    const files = reps.file && reps.file.length ? readFiles(reps.file) : [];
    const result = identifierRetirementChain(input, { documents: files.map(x => x.doc),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}) });
    output(result);
    const { alerts = [] } = result.advisory || result;
    reviewLine({ alerts, reviewRequired: alerts.length > 0 });
    // Only an event ID is looked for in the documents, so only then the answer says that there is no event at all.
    if (input.eventID === undefined || !files.every(x => isEmpty(x.doc))) reviewEmpty(files);
    return;
  }
  if (name === 'queryWindowDisclosure') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const docs = documentsOf(readFiles(reps.file || []));
    const where = opts.where ? readJSON(opts.where) : {};
    const h = (opts.at !== undefined || opts['as-of-record-time'] !== undefined)
      ? foldState(docs, { eventTime: opts.at, recordTime: opts['as-of-record-time'] })
      : history(docs);
    if (opts.effective) check(!h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view', 'InvalidInput');
    const events = opts.effective ? h.effective : h.raw, asked = queryInFull(where, h);
    const resultEvents = compile(asked)(events);
    const doc = queryDocument(h.context, resultEvents);
    doc.disclosure = disclosureForLocalQuery(asked, events, resultEvents, { effective: !!opts.effective, warnings: asWarnings(h.alerts),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    output(doc);
    reviewLine({ alerts: h.alerts, reviewRequired: h.alerts.length > 0 });
    return;
  }
  if (name === 'sensorTraceAnomaly') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const format = formatOf(opts, 'sensorTraceAnomaly');
    const docs = documentsOf(readFiles(reps.file || []));
    const window = (opts['ge-event-time'] || opts['lt-event-time'])
      ? { ge: opts['ge-event-time'], lt: opts['lt-event-time'] } : undefined;
    const numeric = {};
    for (const key of ['window-size', 'step', 'k', 'min-points', 'threshold', 'time-gap-factor',
      'warmup', 'min-shift', 'scale-floor', 'target', 'defrost-fap', 'drift-threshold',
      'ea-kj', 'mkt-max', 'max-excursion-minutes']) {
      const v = numberOpt(opts, key);
      if (v !== undefined) numeric[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    }
    let scoreBands;
    if (opts['score-band-high'] !== undefined || opts['score-band-medium'] !== undefined) {
      scoreBands = { high: numberOpt(opts, 'score-band-high'), medium: numberOpt(opts, 'score-band-medium') };
    }
    const calibration = opts.calibration ? readJSON(opts.calibration) : undefined;
    const knownAnomalies = opts['known-anomalies'] ? readJSON(opts['known-anomalies']) : undefined;
    const limits = { min: numberOpt(opts, 'min'), max: numberOpt(opts, 'max') };
    const result = sensorTraceAnomaly(docs, {
      root: opts.root, window,
      distance: opts.distance, normalize: opts.normalize,
      ...(opts.method !== undefined ? { method: opts.method } : {}),
      ...(opts.objective !== undefined ? { objective: opts.objective } : {}),
      ...(opts['evidence-attribution'] ? { evidenceAttribution: true } : {}),
      ...(knownAnomalies !== undefined ? { knownAnomalies } : {}),
      ...numeric, limits, measurement: opts.measurement, component: opts.component, uom: opts.uom,
      ...(reps['baseline-from'] ? { baselineFrom: documentsOf(readFiles(reps['baseline-from'])) } : {}),
      ...(opts.classify ? { classify: true } : {}),
      ...(opts['score-axes'] ? { scoreAxes: true } : {}),
      ...(opts['interval-weighted'] ? { intervalWeighted: true } : {}),
      ...(opts['periodic-defrost'] ? { periodicDefrost: true } : {}),
      ...(opts['cross-sensor-drift'] ? { crossSensorDrift: true } : {}),
      ...(opts.mkt ? { mkt: true } : {}),
      ...(opts['device-switch-audit'] ? { deviceSwitchAudit: true } : {}),
      ...(opts['dq-gate'] ? { dqGate: true } : {}),
      ...(scoreBands !== undefined ? { scoreBands } : {}),
      ...(calibration !== undefined ? { calibration } : {}),
      ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}),
      ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
      ...((opts.at !== undefined || opts['as-of-record-time'] !== undefined)
        ? { fold: { eventTime: opts.at, recordTime: opts['as-of-record-time'],
          ...(opts['content-key-order'] ? { contentKeyOrder: true } : {}) } } : {}),
    });
    output(opts.format === 'prov-json'
      ? toProvJson(result, { kind: 'sensorTraceAnomaly', documents: { input: docs }, includeInstrumentProvenance: true, sensorDocuments: docs })
      : format(result));
    const { limitCheck, thermalAudit, reviewRequired } = result.advisory || result;
    reviewLine(result.advisory || result);
    // Stated limits give a verdict; the statistical signals alone do not.
    if (limitCheck) process.exitCode = { within: 0, exceeded: 2 }[limitCheck.verdict] ?? 3;
    if (thermalAudit && (opts['mkt-max'] !== undefined || opts['max-excursion-minutes'] !== undefined)) {
      if (thermalAudit.verdict === 'exceeded') process.exitCode = 2;
      else if (thermalAudit.verdict === 'incomplete' && !process.exitCode) process.exitCode = 3;
    }
    // 2 and 3 of a verdict say already that somebody has to look.
    if (reviewRequired && opts['fail-on-review'] && !process.exitCode) process.exitCode = 2;
    return;
  }
  if (name === 'massBalanceAudit') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const docs = documentsOf(readFiles(reps.file || []));
    const tolerance = numberOpt(opts, 'tolerance');
    const minYield = numberOpt(opts, 'min-yield');
    const report = massBalanceAudit(docs, {
      ...(tolerance !== undefined ? { tolerance } : {}),
      ...(minYield !== undefined ? { minYield } : {}),
      ...(opts['convert-units'] ? { convertUnits: true } : {}),
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['as-of-record-time'] !== undefined ? { recordTime: opts['as-of-record-time'] } : {}),
    });
    outputReview(report, opts);
    return;
  }
  if (name === 'partnerReconcile') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const format = formatOf(opts, 'partnerReconcile');
    const leftDocs = documentsOf(readFiles(reps.left || []));
    const rightDocs = documentsOf(readFiles(reps.right || []));
    const clockSkewSec = numberOpt(opts, 'clock-skew-sec');
    const unitTolerance = numberOpt(opts, 'unit-tolerance');
    const report = partnerReconcile(leftDocs, rightDocs, {
      ...(clockSkewSec !== undefined ? { clockSkewSec } : {}),
      ...(unitTolerance !== undefined ? { unitTolerance } : {}),
      ...(opts['audit-resolution'] ? { auditResolution: true } : {}),
    });
    outputReview(report, opts, x => format(x, { left: leftDocs, right: rightDocs }));
    // Without an event on both sides there was nothing to compare.
    if (report.alerts.some(x => x.reason === 'NO_EVENTS')) process.exitCode = 3;
    return;
  }
  if (name === 'snapshotRevisit') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const format = formatOf(opts, 'snapshotRevisit');
    const beforeDocs = documentsOf(readFiles(reps.before || []));
    const afterDocs = documentsOf(readFiles(reps.after || []));
    const clockSkewSec = numberOpt(opts, 'clock-skew-sec');
    const unitTolerance = numberOpt(opts, 'unit-tolerance');
    const report = snapshotRevisit(beforeDocs, afterDocs, {
      ...(clockSkewSec !== undefined ? { clockSkewSec } : {}),
      ...(unitTolerance !== undefined ? { unitTolerance } : {}),
      ...(opts['audit-resolution'] ? { auditResolution: true } : {}),
    });
    outputReview(report, opts, x => format(x, { before: beforeDocs, after: afterDocs }));
    if (report.alerts.some(x => x.reason === 'NO_EVENTS')) process.exitCode = 3;
    return;
  }
  if (name === 'createChallenge') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.id, 'id', 'supply --id <URI>', 'InvalidInput');
    const pinnedFiles = {};
    if (opts['packing-rules'] !== undefined) pinnedFiles.packingRules = readJSON(opts['packing-rules']);
    if (opts['shacl-shapes'] !== undefined) pinnedFiles.shaclShapes = readBoundedText(opts['shacl-shapes']);
    if (opts['context-allowlist'] !== undefined) pinnedFiles.contextAllowlist = readJSON(opts['context-allowlist']);
    const assumptionCaps = {};
    for (const [flag, key] of [['max-clock-skew-ms', 'maxClockSkewMs'], ['max-unit-tolerance', 'maxUnitTolerance'], ['max-mass-tolerance', 'maxMassTolerance']]) {
      const v = numberOpt(opts, flag);
      if (v !== undefined) assumptionCaps[key] = v;
    }
    const quorum = numberOpt(opts, 'quorum');
    const spec = createChallenge({
      id: opts.id,
      ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
      ...(opts.created !== undefined ? { created: opts.created } : {}),
      ...(Object.keys(pinnedFiles).length ? { pinnedFiles } : {}),
      ...(reps['permit-assumption'] ? { permittedAssumptions: reps['permit-assumption'] } : {}),
      ...(Object.keys(assumptionCaps).length ? { assumptionCaps } : {}),
      ...(reps['require-verifier'] ? { requiredVerifiers: reps['require-verifier'] } : {}),
      ...(quorum !== undefined ? { quorum } : {}),
    });
    outputFile(spec, 'challenge spec');
    return;
  }
  if (name === 'verifyChallenge') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.challenge, 'challenge', 'supply --challenge <challenge.json>', 'InvalidInput');
    const spec = readReceipt(opts.challenge);
    const submittedFiles = {};
    if (opts['packing-rules'] !== undefined) submittedFiles.packingRules = readJSON(opts['packing-rules']);
    if (opts['shacl-shapes'] !== undefined) submittedFiles.shaclShapes = readBoundedText(opts['shacl-shapes']);
    const documents = reps.file ? documentsOf(readFiles(reps.file)) : undefined;
    const verifierReports = reps['verifier-report'] ? reps['verifier-report'].map(readReceipt) : [];
    const result = verifyChallenge(spec, {
      ...(opts.receipt !== undefined ? { receipt: readReceipt(opts.receipt) } : {}),
      ...(documents !== undefined ? { documents } : {}),
      ...(Object.keys(submittedFiles).length ? { submittedFiles } : {}),
      ...(opts.assumptions !== undefined ? { declaredAssumptions: readJSON(opts.assumptions) } : {}),
      verifierReports,
      ...verifyKeyOptions(opts),
    });
    outputReview(result, opts);
    if (!result.valid) process.exitCode = 2;
    else if (!result.complete) process.exitCode = 3;
    return;
  }
  if (name === 'resilienceAudit') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.root, 'root', 'supply --root <URI>', 'InvalidInput');
    const docs = documentsOf(readFiles(reps.file || []));
    const topK = numberOpt(opts, 'top-k');
    const report = resilienceAudit(docs, {
      root: opts.root,
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['as-of-record-time'] !== undefined ? { recordTime: opts['as-of-record-time'] } : {}),
      ...(opts['verify-leak-free'] ? { verifyLeakFree: true } : {}),
      ...(topK !== undefined ? { topK } : {}),
    });
    outputReview(report, opts);
    if (report.futureInvariance && !report.futureInvariance.leakFree) process.exitCode = 2;
    return;
  }
  if (name === 'exportOcel2') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    const files = readFiles(reps.file || []);
    const ocel = exportOcel2(files.map(x => x.doc), {
      ...(opts.at !== undefined ? { at: opts.at } : {}),
      ...(opts['as-of-record-time'] !== undefined ? { recordTime: opts['as-of-record-time'] } : {}),
      ...(opts['include-retracted'] ? { includeRetracted: true } : {}),
    });
    output(ocel);
    reviewEmpty(files);
    return;
  }
  if (name === 'auditOcel2') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    check(opts.file, 'file', 'supply --file <log.ocel.json>', 'InvalidInput');
    const report = auditOcel2(readReceipt(opts.file));
    outputReview(report, opts);
    if (!report.valid) process.exitCode = 2;
    else if (report.summary.events === 0) process.exitCode = 3;
    return;
  }
  if (name === 'verifyUntp') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.file, 'file', 'supply --file <credential.json>', 'InvalidInput');
    const cred = readReceipt(opts.file);
    const dteDocuments = reps.dte && reps.dte.length ? reps.dte.map(readDocumentOrEnvelope) : undefined;
    const dpp = opts.dpp !== undefined ? readReceipt(opts.dpp) : undefined;
    const report = verifyUntp(cred, {
      ...(dteDocuments !== undefined ? { dteDocuments } : {}),
      ...(dpp !== undefined ? { dpp } : {}),
      ...(opts['status-checked'] ? { statusChecked: true } : {}),
      ...buildStatusListOptions(reps['status-list'], opts['status-list-key'], opts['max-status-age-hours']),
      ...verifyKeyOptions(opts),
    });
    outputReview(report, opts);
    const trustCode = trustExitCode(report, opts['require-authenticated']);
    if (trustCode) process.exitCode = trustCode;
    return;
  }
  if (name === 'auditLinkset') {
    const { opts, reps } = parseArgs(rest, accepted('contracts', name));
    check(opts.file, 'file', 'supply --file <linkset.json>', 'InvalidInput');
    const credentials = reps.credential && reps.credential.length ? reps.credential.map(readReceipt) : [];
    const report = auditLinkset(readReceipt(opts.file), {
      credentials,
      ...(opts['allow-http'] ? { allowHttp: true } : {}),
    });
    outputReview(report, opts);
    if (!report.valid) process.exitCode = 2;
    return;
  }
  if (name === 'partitionCutoverAudit') {
    const { opts } = parseArgs(rest, accepted('contracts', name));
    check(opts.manifest, 'manifest', 'supply --manifest <partitions.json>', 'InvalidInput');
    const report = partitionCutoverAudit(readJSON(opts.manifest));
    outputReview(report, opts);
    if (!report.flipOk) process.exitCode = 2;
    return;
  }
  throw new ProfileError('contracts', 'unknown contract: ' + name + ' (see: epcis contracts --help)', 'InvalidInput');
}

function runExtra(command, args) {
  if (command === 'dl') return runDl(args);
  if (command === 'fold') return runFold(args);
  if (command === 'dte') return runDte(args);
  if (command === 'contracts') return runContracts(args);
  throw new ProfileError('epcis', 'unknown command', 'InvalidInput');
}

module.exports = { runExtra, runDl, runFold, runDte, runContracts };
