'use strict';

// Every option of dl, fold, dte and contracts, in one place. The parser and the help both read this table, so
// the help cannot leave an option out or name one that does not exist.
//
// An option is [name, value, text, marks]. A value of null means a switch. Marks: 'required', 'repeat'.

const DOCS = ['file', 'document.json', 'EPCIS document, up to 16', 'required repeat'];
const SOME_DOCS = ['file', 'document.json', 'EPCIS document, up to 16', 'repeat'];
const ROOT = ['root', 'URI', 'the lot, item or container to start from: a Digital Link or an EPC URN', 'required'];
const SCOPE = ['root', 'URI', 'only events connected with this lot, item or container'];
const AT = ['at', 'instant', 'as if it were this moment: later events are left out'];
const KNOWN_AT = ['as-of-record-time', 'instant', 'only what the repository had recorded by this moment'];
const REVIEW = ['fail-on-review', null, 'exit 2 when a person has to look at the answer'];
const SIGN = [
  ['sign-key', 'key.pem', 'sign the result with this Ed25519 private key (PEM or JWK)'],
  ['verification-method', 'URI', 'which key signs, for example did:web:example.org#key-1; needed with --sign-key'],
  ['created', 'instant', 'signing time to write down (default: now)'],
  ['proof-purpose', 'name', 'purpose to write down (default: assertionMethod)'],
];
const CHECK_SIGNATURE = [
  ['verify-key', 'key.pub.pem', 'check the signature with this Ed25519 public key (PEM or JWK)'],
  ['key-owner', 'URI', 'whose key that is; without it nobody is authenticated'],
  ['at', 'instant', 'check as of this moment (default: now)'],
  ['verification-method', 'URI', 'accept only a signature that names this key'],
  ['proof-purpose', 'name', 'accept only this purpose'],
  ['require-authenticated', null, 'exit 2 unless the signer is authenticated'],
];
const STATUS = ['status-checked', null, 'say that you looked up the credentialStatus of the file and it is not revoked'];
const STATUS_LIST = [
  ['status-list', 'list.json', 'offline W3C BitstringStatusListCredential file to verify credentialStatus against', 'repeat'],
  ['status-list-key', 'key.pub.pem', 'Ed25519 public key for --status-list if different from --verify-key'],
  ['max-status-age-hours', 'N', 'maximum permitted age in hours for supplied --status-list snapshots'],
];
const SECRET = [
  ['secret-file', 'secret.txt', 'the masking secret, a file made with: epcis dte secret'],
  ['allow-guessable', null, 'mask without a secret, as versions before 0.15 did; short serial numbers can be guessed'],
];
const ENVELOPE = ['envelope', null, 'put the result into schema, source, advisory and summary'];
const MILESTONES = ['budget-milestones', null, 'say at which share of each limit the result stands'];
const CONTENT_ORDER = ['content-key-order', null, 'order events of the same time by content instead of eventID'];
const PREFIX = [
  ['gcp-length', 'N', 'length of the GS1 company prefix; no URN can be made without it'],
  ['gcp-prefix', 'P=N', 'companies whose numbers start with P have a prefix of length N', 'repeat'],
  ['gcp-table', 'table.json', 'the same as a file'],
];
const WINDOW = [
  ['ge-event-time', 'instant', 'only events at or after this time'],
  ['lt-event-time', 'instant', 'only events before this time'],
];

const commands = {
  contracts: {
    // recall
    blastRadius: { does: 'Everything that one lot, item or container may have affected.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['budget', 'N', 'stop after N results (default 1000); a cut result is marked'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      REVIEW,
    ] },
    weightedBlastRadius: { does: 'The same, with the share of the root in every product and a mass balance.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['budget', 'N', 'stop after N results (default 1000); a cut result is marked'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      ['convert-units', null, 'convert units of the same kind before adding up'],
      ['tolerance', 'fraction', 'accepted difference between input and output of a process'],
      ['max-depth', 'N', 'follow at most N processes back'],
      REVIEW,
    ] },
    statusBasis: { does: 'Whether each product was seen leaving or arriving, or only inferred from packing.', guide: 'docs/epcis.md#contracts', options: [
      ROOT, DOCS, AT, KNOWN_AT,
      ['input-amount', 'extra|total', 'what your records mean by an amount beside a container that went into a process: more of the lot than is in there, or all that was used'],
      ['packing-amount', 'extra|total', 'how to read a quantity beside serial containers in the same packing event'],
      ['packing-rules', 'file', 'local agreements for specific packing event IDs, instead of --packing-amount'],
      ['handover', null, 'compare departure and receipt quantities on one transaction, lot and unit'],
      ['allow-split-handover', null, 'with --handover: sum distinct non-duplicate split deliveries or receipts on one transaction'],
      ['clock-skew-ms', 'N', 'check unpacking order near a departure within a measured 1..86400000 ms difference'],
      ['no-retracted', null, 'leave out things whose only evidence was declared wrong'],
      ['completeness-census', null, 'add basis-share distribution, operational direct/inferred breakdown and entity-kind rollup'],
      REVIEW,
    ] },
    lineageLeadTime: { does: 'Time from the root to each product, along the recorded processes.', guide: 'docs/epcis.md#v080', options: [
      ROOT, DOCS, AT, KNOWN_AT, CONTENT_ORDER, REVIEW,
    ] },

    // keeping a verdict
    validationReceipt: { does: 'Write down which rules judged which documents, with hashes of both.', guide: 'docs/cbv.md#receipt', options: [
      DOCS,
      ['profile', 'compliant|compatible', 'which CBV check to run (default: compliant)'],
      ['mask', null, 'add the events with identifiers hidden; needs --secret-file'],
      ['format', 'json|prov-json', 'export format (default: json)'],
      ...SECRET, ...SIGN,
    ] },
    verifyReceipt: { does: 'Check a receipt against the documents and against the rules of today.', guide: 'docs/cbv.md#receipt', options: [
      ['receipt', 'receipt.json', 'the receipt to check', 'required'],
      SOME_DOCS,
      ['allow-legacy', null, 'accept a receipt of v0.10.0 without hashes, or masked events of v0.14.1 and earlier'],
      ...CHECK_SIGNATURE, SECRET[0],
    ] },
    withdrawalImpact: { does: 'Find receipts that rest on a rule found wrong since.', guide: 'docs/cbv.md#withdrawals', options: [
      ['receipt', 'receipt.json', 'receipt to look at, up to 1000', 'required repeat'],
      ['withdrawals', 'withdrawals.json', 'your own list of withdrawn rules, added to the built-in one', 'repeat'],
      ...CHECK_SIGNATURE.slice(0, -1),
    ] },
    judgmentProfile: { does: 'Judge the affected things by a stated profile and keep profile, input and result together.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ROOT, DOCS,
      ['profile', 'baseline|strict|recall', 'built-in profile (default: baseline)'],
      ['profile-file', 'profile.json', 'your own profile instead'],
      ['budget', 'N', 'stop after N results'],
      ['exclude', 'URI', 'leave this identifier out', 'repeat'],
      ['format', 'json|prov-json', 'export format (default: json)'],
      ...SECRET, ...SIGN, REVIEW,
    ] },
    judgmentStaleness: { does: 'Whether documents or calculation have changed since a judgment was made.', guide: 'docs/cbv.md#weighted-lineage', options: [
      ['judgment', 'judgment.json', 'the judgment to check', 'required'],
      SOME_DOCS,
      ...CHECK_SIGNATURE, SECRET[0],
    ] },

    // signatures and logs
    signArtifact: { does: 'Put an Ed25519 signature on a JSON file.', guide: 'docs/signing.md#sign', options: [
      ['file', 'any.json', 'the file to sign', 'required'],
      ...SIGN,
    ] },
    verifyArtifact: { does: 'Check the signature of a JSON file.', guide: 'docs/signing.md#verify', options: [
      ['file', 'signed.json', 'the signed file', 'required'],
      ...CHECK_SIGNATURE, STATUS, ...STATUS_LIST,
    ] },
    createStatusList: { does: 'Create an offline W3C Bitstring Status List v1.0 credential for revocation or suspension.', guide: 'docs/signing.md#status-list', options: [
      ['id', 'URI', 'absolute URI identifier of the status list credential', 'required'],
      ['issuer', 'DID', 'issuer DID, for example did:web:example.org', 'required'],
      ['issuer-name', 'text', 'optional issuer name'],
      ['purpose', 'revocation|suspension|refresh|message', 'statusPurpose (default: revocation)'],
      ['size', 'N', 'number of entries in the bitstring (default: 131072)'],
      ['status-size', '1|2|4|8', 'bits per status entry (default: 1)'],
      ['revoked', 'N', 'bit index to mark set or revoked; repeat for multiple indices', 'repeat'],
      ['valid-from', 'instant', 'issuance / validFrom timestamp (default: now)'],
      ['valid-until', 'instant', 'optional validUntil expiry timestamp'],
      ['ttl', 'ms', 'optional freshness TTL in milliseconds'],
      ...SIGN,
    ] },
    transparencyLog: { does: 'Start a log in which later changes show, or add to one.', guide: 'docs/signing.md#log', options: [
      ['file', 'any.json', 'file to add, up to 256', 'repeat'],
      ['existing-log', 'log.json', 'continue this log'],
      ['timestamp', 'instant', 'time to write down (default: now)'],
      ['verify-key', 'key.pub.pem', 'public key that signed --existing-log, when --sign-key is another key'],
      ['relayed-from', 'origin', 'mark this log as relayed from another origin; records relay ingestion provenance'],
      ...SIGN,
    ] },
    witnessCheckpoint: { does: 'Cosign a transparency log or checkpoint as an independent witness in C2SP format.', guide: 'docs/signing.md#log', options: [
      ['log', 'log.json', 'transparency log to create and cosign a checkpoint from'],
      ['checkpoint', 'checkpoint.json', 'existing checkpoint to add another witness cosignature to'],
      ['origin', 'URI', 'single-line log origin identifier (required with --log)'],
      ['witness-key', 'key.pem', 'witness Ed25519 private key (PEM or JWK)', 'required'],
      ['verification-method', 'URI', 'witness key identifier URI', 'required'],
      ['witness-name', 'name', 'human-readable witness label (default: --verification-method)'],
      ['timestamp', 'instant', 'cosignature timestamp (default: now)'],
      ['previous-checkpoint', 'prev.json', 'prior checkpoint this witness signed; enforces append-only progression'],
      ['consistency', 'consistency.json', 'consistency proof from --previous-checkpoint to current treeSize'],
    ] },
    transparencyReceipt: { does: 'Prove that one entry is in a log.', guide: 'docs/signing.md#log', options: [
      ['log', 'log.json', 'the log', 'required'],
      ['index', 'N', 'number of the entry, from 0', 'required'],
    ] },
    transparencyConsistency: { does: 'Prove that an older log is the beginning of this one.', guide: 'docs/signing.md#log', options: [
      ['log', 'log.json', 'the log', 'required'],
      ['old-size', 'N', 'number of entries the older log had', 'required'],
    ] },
    verifyTransparency: { does: 'Check such a proof: --entry with --receipt, or --consistency with the two sizes and roots.', guide: 'docs/signing.md#log', options: [
      ['entry', 'any.json', 'the file that should be in the log'],
      ['receipt', 'inclusion.json', 'the proof made by transparencyReceipt'],
      ['root', 'hash', 'root hash of the log, received another way'],
      ['tree-size', 'N', 'number of entries that go with --root'],
      ['checkpoint', 'checkpoint.json', 'witness-cosigned checkpoint to verify alongside the inclusion receipt'],
      ['witness-key', 'key.pub.pem', 'trusted witness Ed25519 public key (repeat for quorum)', 'repeat'],
      ['quorum', 'N', 'minimum independent witness cosignatures required (default: 1 with --witness-key)'],
      ['compare-checkpoint', 'other.json', 'second checkpoint to audit for split-view equivocation'],
      ['compare-consistency', 'consistency.json', 'consistency proof between --checkpoint and --compare-checkpoint when sizes differ'],
      ...CHECK_SIGNATURE,
      ['consistency', 'consistency.json', 'the proof made by transparencyConsistency'],
      ['old-size', 'N', 'entries of the older log'],
      ['old-root', 'hash', 'root hash of the older log, noted at the time'],
      ['new-size', 'N', 'entries of the newer log'],
      ['new-root', 'hash', 'root hash of the newer log'],
    ] },

    // units
    convertUnit: { does: 'Convert a value between two unit codes of the same kind.', guide: 'docs/cbv.md#unit-table', options: [
      ['value', 'N', 'the number', 'required'],
      ['from', 'code', 'UN/CEFACT Rec 20 code, for example GRM', 'required'],
      ['to', 'code', 'UN/CEFACT Rec 20 code, for example KGM', 'required'],
      ['measurement', 'type', 'CBV measurement type both units have to fit, for example Temperature'],
      ['no-affine', null, 'refuse temperatures, whose zero points differ'],
    ] },
    auditUnit: { does: 'Find unit codes that were withdrawn or are about to be.', guide: 'docs/cbv.md#unit-table', options: [
      ['code', 'code', 'unit code to look up', 'repeat'],
      ['file', 'document.json', 'or a document to search, up to 16', 'repeat'],
    ] },

    // identifiers and queries
    identifierRetirementChain: { does: 'Suggest the present form of an old identifier, term or corrected event.', guide: 'docs/epcis.md#contracts', options: [
      ['identifier', 'URN', 'an old EPC URN'],
      ['term-group', 'group', 'with --term: BizStep, Disposition, BTT, SDT, ER or Comp'],
      ['term', 'name', 'an old CBV term'],
      ['event-id', 'URI', 'an event that was declared wrong; needs --file'],
      SOME_DOCS, ENVELOPE,
    ] },
    queryWindowDisclosure: { does: 'Run a query and say which limits and time windows it applied.', guide: 'docs/epcis.md#query', options: [
      DOCS,
      ['where', 'query.json', 'the query (default: everything)'],
      ['effective', null, 'leave out events that were declared wrong'],
      AT, KNOWN_AT, ENVELOPE, MILESTONES,
    ] },

    // analysis
    lotCooccurrence: { does: 'Materials, machines and suppliers that occur together. This is no evidence of a cause.', guide: 'docs/epcis.md#contracts', options: [
      DOCS, SCOPE, ...WINDOW,
      ['resources', 'material,equipment,supplier', 'which kinds to compare (default: all three)'],
      ['min-count', 'N', 'leave out pairs seen fewer times (default 1)'],
      ['rare-threshold', 'N', 'mark things seen at most this often as rare (default 1)'],
      ['adjust', null, 'correct for things that occur everywhere'],
      ['adjust-max-neighbors', 'N', 'with --adjust: neighbours to compare with'],
      ['adjust-max-ways', 'N', 'with --adjust: largest group to split up'],
      ['adjust-max-rank-drop', 'N', 'with --adjust: places a pair may fall'],
      ['adjust-score-drop-ratio', 'fraction', 'with --adjust: share of its score a pair may lose'],
      ['adjust-vote-weight', 'fraction', 'with --adjust: weight of the neighbours'],
      ['null-control', null, 'say for each pair in how many independent runs it occurs, and whether that is more than chance explains'],
      ['seed', 'N', 'with --null-control: start of the random numbers; the same seed gives the same answer (default 42)'],
      ['permutations', 'N', 'with --null-control: how often to shuffle, 20..2000 (default 200)'],
      ['min-independent-runs', 'N', 'with --null-control: runs a pair needs to count as corroborated, 2..100 (default 3)'],
      AT, KNOWN_AT, CONTENT_ORDER, ENVELOPE, MILESTONES,
    ] },
    sensorTraceAnomaly: { does: 'Readings outside stated limits, and stretches of a sensor series that do not look like the rest.', guide: 'docs/sensor-benchmark.md', options: [
      DOCS, SCOPE, ...WINDOW,
      ['min', 'N', 'lowest value the product may have; with a reading outside the limits the command ends with 2'],
      ['max', 'N', 'highest value the product may have; with a report that could not be compared, or an alarm or error of the sensor, it ends with 3'],
      ['measurement', 'type', 'what the limits or the target are for, when there is more than one, for example Temperature'],
      ['component', 'name', 'which component of a vector they are for, for example x (default: limits are for all of them)'],
      ['uom', 'code', 'which unit they are in, for example CEL; readings in another unit are not compared (default: the unit of the record)'],
      ['method', 'knn|focus-online|pdrs-linear', 'compare with similar stretches, watch for a lasting shift, or look for a stretch far from the median (default: knn)'],
      ['threshold', 'N', 'alarm above this score (default: 2.5, for focus-online 10, for pdrs-linear 3.5)'],
      ['time-gap-factor', 'N', 'a pause this many times longer than usual cuts the series (default 3)'],
      ['window-size', 'N', 'knn: values in one stretch (default 4)'],
      ['step', 'N', 'knn: distance between stretches (default 1)'],
      ['k', 'N', 'knn: number of similar stretches (default 2)'],
      ['distance', 'euclidean|dtw', 'knn: how to compare (default: euclidean)'],
      ['normalize', 'zscore|none', 'knn: scale before comparing (default: zscore)'],
      ['min-points', 'N', 'knn and pdrs-linear: fewer values than this are not scored'],
      ['classify', null, 'say whether each finding is a gap in the data or a deviation'],
      ['score-axes', null, 'knn: add a length-corrected score'],
      ['score-band-high', 'N', 'with --score-axes: from here on high'],
      ['score-band-medium', 'N', 'with --score-axes: from here on medium'],
      ['calibration', 'samples.json', 'with --score-axes: earlier scores to compare with'],
      ['target', 'N', 'focus-online: the normal level, instead of the first values'],
      ['baseline-from', 'document.json', 'focus-online: a run known to be good that sets the normal level, up to 16', 'repeat'],
      ['warmup', 'N', 'focus-online: values that set the normal level (default 6)'],
      ['min-shift', 'N', 'focus-online: smallest shift that counts, in standard deviations (default 1.5)'],
      ['scale-floor', 'N', 'focus-online/pdrs-linear: smallest standard deviation assumed (default 0.25)'],
      ['interval-weighted', null, 'add averages weighted by the time between values'],
      ['periodic-defrost', null, 'take out a cycle that repeats, such as a defrost, before looking for changes; limits still go by the readings as recorded'],
      ['defrost-fap', 'fraction', 'with --periodic-defrost: highest chance that noise alone makes such a cycle (default 0.01)'],
      ['cross-sensor-drift', null, 'compare devices that measured at the same time, with the same goods or at the same place'],
      ['drift-threshold', 'N', 'with --cross-sensor-drift or --device-switch-audit: difference that two good sensors do not reach, in the unit of the record (default 1.5 for Celsius, 2.7 for Fahrenheit; anything but a temperature needs one)'],
      ['mkt', null, 'compute Haynes / USP <1079.2> Arrhenius Mean Kinetic Temperature and cumulative excursion budget'],
      ['ea-kj', 'N', 'with --mkt: activation energy in kJ/mol (default 83.144)'],
      ['mkt-max', 'N', 'with --mkt: maximum permitted MKT in the temperature unit of the record'],
      ['max-excursion-minutes', 'N', 'with --mkt and --min/--max: maximum cumulative minutes outside limits'],
      ['device-switch-audit', null, 'audit deviceID handoffs for step discontinuities and overlapping drift divergence'],
      ['dq-gate', null, 'audit auxiliary sensorReport.exception and calibration metadata quality flags'],
      ['objective', 'alert|segment|score', 'decision-theoretic changepoint objective preset (applied only when --threshold is omitted)'],
      ['evidence-attribution', null, 'attach per-rule structured attribution (rule, value, threshold, baseline, events) to every anomaly'],
      ['known-anomalies', 'known.json', 'cross-check detected anomalies against a list of previously reviewed anomalies'],
      ['format', 'json|prov-json', 'export format (default: json; prov-json includes sensor instrument and calibration provenance)'],
      AT, KNOWN_AT, CONTENT_ORDER, ENVELOPE, REVIEW,
    ] },
    massBalanceAudit: { does: 'Check deterministic input-output mass conservation on TransformationEvents without auto-repair.', guide: 'docs/epcis.md#mass-balance', options: [
      DOCS,
      ['tolerance', 'fraction', 'allowed systematic output excess fraction in [0, 0.5] (default 0)'],
      ['min-yield', 'fraction', 'optional minimum output/input yield ratio in (0, 1]'],
      ['convert-units', null, 'convert compatible physical units via QUDT table before summing'],
      AT, KNOWN_AT, REVIEW,
    ] },

    expectedEventCoverage: { does: 'Compare explicitly declared expected counts with attributed local EPCIS records.', guide: 'docs/expected-event-coverage.md', options: [
      ['manifest', 'coverage.json', 'declared sources, scopes and counts', 'required'], SOME_DOCS,
      ['completeness-census', null, 'add status-share census and per-plant / per-bizStep rollups'],
      ['prior-report', 'prev.json', 'compare against a prior expectedEventCoverage report to compute incremental delta'],
    ] },
    partnerReconcile: { does: 'Compare the EPCIS documents of two partners, separating explained differences from conflicts. Exit 3 if one side holds no event.', guide: 'docs/epcis.md#reconcile', options: [
      ['left', 'document.json', 'left-hand partner EPCIS document, up to 16', 'required repeat'],
      ['right', 'document.json', 'right-hand partner EPCIS document, up to 16', 'required repeat'],
      ['clock-skew-sec', 'N', 'accepted time difference in seconds, unless it changes the order of events or readings about one thing (default 60)'],
      ['unit-tolerance', 'fraction', 'accepted share of an amount or sensor value, from 0 to below 1; counts have to be equal (default 0.001)'],
      ['audit-resolution', null, 'add self-verifying conservation, identifier cardinality and 4-way evidence audit'],
      ['format', 'json|prov-json', 'export format (default: json)'],
      REVIEW,
    ] },
    snapshotRevisit: { does: 'Compare an earlier EPCIS snapshot with a later one, flagging unexplained disappearances. Exit 3 if one side holds no event.', guide: 'docs/epcis.md#reconcile', options: [
      ['before', 'document.json', 'earlier snapshot EPCIS document, up to 16', 'required repeat'],
      ['after', 'document.json', 'later snapshot EPCIS document, up to 16', 'required repeat'],
      ['clock-skew-sec', 'N', 'accepted time difference in seconds, unless it changes the order of events or readings about one thing (default 60)'],
      ['unit-tolerance', 'fraction', 'accepted share of an amount or sensor value, from 0 to below 1; counts have to be equal (default 0.001)'],
      ['audit-resolution', null, 'add self-verifying conservation, identifier cardinality and 4-way evidence audit'],
      ['format', 'json|prov-json', 'export format (default: json)'],
      REVIEW,
    ] },

    // challenge, resilience, OCEL 2.0, UNTP & partition cutover (v0.21.0)
    createChallenge: { does: 'Pin the current ruleset, rule files, assumption allowlist and verifier quorum into a sealed challenge spec.', guide: 'docs/epcis.md#challenge', options: [
      ['id', 'URI', 'absolute URI identifier of the challenge spec', 'required'],
      ['profile', 'compliant|compatible', 'CBV profile required by the challenge (default: compliant)'],
      ['created', 'instant', 'creation timestamp (default: now)'],
      ['packing-rules', 'rules.json', 'pin SHA-256 of this packing-rules JSON file'],
      ['shacl-shapes', 'shapes.ttl', 'pin SHA-256 of this SHACL shapes file'],
      ['context-allowlist', 'contexts.json', 'pin JSON array of permitted external @context URLs'],
      ['permit-assumption', 'name', 'allow a named relaxation (allowLegacy, allowGuessable, allowSplitHandover, allowExtraContexts, allowUnsignedReceipt)', 'repeat'],
      ['max-clock-skew-ms', 'N', 'maximum permitted clock-skew-ms assumption'],
      ['max-unit-tolerance', 'fraction', 'maximum permitted unit-tolerance assumption'],
      ['max-mass-tolerance', 'fraction', 'maximum permitted mass-tolerance assumption'],
      ['require-verifier', 'name', 'independent verifier required in the cross-check matrix (default: node-native)', 'repeat'],
      ['quorum', 'N', 'minimum passing required verifiers (default: all required verifiers)'],
    ] },
    verifyChallenge: { does: 'Verify an untrusted partner submission against a verifier-pinned challenge spec and multi-verifier matrix.', guide: 'docs/epcis.md#challenge', options: [
      ['challenge', 'challenge.json', 'verifier-pinned challenge spec created by createChallenge', 'required'],
      ['receipt', 'receipt.json', 'submitted validation receipt'],
      SOME_DOCS,
      ['packing-rules', 'rules.json', 'submitted packing-rules JSON file when pinned by the challenge'],
      ['shacl-shapes', 'shapes.ttl', 'submitted SHACL shapes file when pinned by the challenge'],
      ['assumptions', 'assumptions.json', 'JSON declaring relaxations and tolerance caps used by the submission'],
      ['verifier-report', 'report.json', 'offline independent verifier report (e.g. Python SHACL or PostgreSQL replay JSON)', 'repeat'],
      ...CHECK_SIGNATURE.slice(0, -1),
      REVIEW,
    ] },
    resilienceAudit: { does: 'Audit single-event deletion bottlenecks on a trace and optionally verify bitemporal future-perturbation invariance.', guide: 'docs/epcis.md#resilience', options: [
      ROOT, DOCS, AT, KNOWN_AT,
      ['verify-leak-free', null, 'also inject synthetic post-cutoff events and prove foldState digest invariance'],
      ['top-k', 'N', 'number of highest-impact bottleneck events to list (default 10)'],
      REVIEW,
    ] },
    exportOcel2: { does: 'Export local EPCIS 2.0 histories deterministically into standard OCEL 2.0 JSON.', guide: 'docs/epcis.md#ocel2', options: [
      DOCS, AT, KNOWN_AT,
      ['include-retracted', null, 'include original events later retracted by ErrorDeclaration'],
    ] },
    auditOcel2: { does: 'Lint an OCEL 2.0 JSON log offline for orphan links, undeclared types, timestamp order and O2O cycles.', guide: 'docs/epcis.md#ocel2', options: [
      ['file', 'log.ocel.json', 'OCEL 2.0 JSON file to audit', 'required'],
      REVIEW,
    ] },
    verifyUntp: { does: 'Verify an offline UNTP DigitalProductPassport (DPP) or DigitalConformityCredential (DCC) envelope and cross-links.', guide: 'docs/signing.md#untp-dpp-dcc', options: [
      ['file', 'credential.json', 'UNTP DPP or DCC JSON-LD credential file', 'required'],
      ['dte', 'dte.json', 'offline DTE or EPCIS document to cross-check against a DPP', 'repeat'],
      ['dpp', 'dpp.json', 'offline DPP credential to cross-check against a DCC'],
      ...CHECK_SIGNATURE, STATUS, ...STATUS_LIST,
      REVIEW,
    ] },
    auditLinkset: { does: 'Audit an RFC 9264 application/linkset+json / UNTP Identity Resolver document offline.', guide: 'docs/signing.md#untp-dpp-dcc', options: [
      ['file', 'linkset.json', 'RFC 9264 linkset JSON file', 'required'],
      ['credential', 'cred.json', 'offline DPP/DTE/DCC credential to cross-check against linkset hrefs and anchors', 'repeat'],
      ['allow-http', null, 'do not warn on unencrypted http:// target hrefs'],
      REVIEW,
    ] },
    partitionCutoverAudit: { does: 'Verify PostgreSQL 17 partition range tiling, empty DEFAULT spillover and row-count/checksum parity before cutover.', guide: 'docs/epcis.md#partition-cutover', options: [
      ['manifest', 'partitions.json', 'partition inventory JSON manifest (epcis/partition-inventory/1.0)', 'required'],
      REVIEW,
    ] },

    // the tool itself
    conformanceSuite: { does: 'Run the built-in cases that break one rule each.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
    evidenceCoverage: { does: 'What the tests of this tool were compared with.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
    tableReport: { does: 'Check that the vocabulary and unit tables agree with each other.', guide: 'docs/cbv.md#evidence-tiers', options: [] },
  },

  dte: {
    wrap: { does: 'Put EPCIS events into the credential format of the UN Transparency Protocol.', guide: 'docs/signing.md#sign', options: [
      DOCS,
      ['id', 'URI', 'identifier of the new credential', 'required'],
      ['issuer', 'DID', 'who issues it, for example did:web:example.org', 'required'],
      ['issuer-name', 'text', 'name of the issuer', 'required'],
      ['name', 'text', 'name of the credential'],
      ['valid-from', 'instant', 'valid from this moment'],
      ['valid-until', 'instant', 'valid until this moment'],
      ['untp-context', 'URL', 'another version of the UNTP context'],
      ['credential-status', 'status.json', 'JSON file with W3C BitstringStatusListEntry object or array to embed'],
      ...SIGN, MILESTONES,
    ] },
    verify: { does: 'Check a credential: its form, period and signature, and whether it holds your events.', guide: 'docs/signing.md#verify', options: [
      ['file', 'credential.json', 'the credential', 'required'],
      ['source', 'document.json', 'EPCIS document it should come from, up to 16', 'repeat'],
      ...CHECK_SIGNATURE, STATUS, ...STATUS_LIST, ENVELOPE, MILESTONES,
    ] },
    secret: { does: 'Make a new secret for masking. Keep it apart from the masked file.', guide: 'docs/signing.md#mask', options: [
      ['out', 'secret.txt', 'new file for the secret', 'required'],
    ] },
    mask: { does: 'Replace every identifier by a keyed hash and leave out what is not known to be harmless.', guide: 'docs/signing.md#mask', options: [
      ['file', 'document.json', 'EPCIS document or credential, up to 16', 'required repeat'],
      ...SECRET,
      ['party-map', 'map.json', 'identifiers that may be shown as a DID instead'],
      ENVELOPE, MILESTONES,
    ] },
    prove: { does: 'Which of your identifiers occur in a masked file.', guide: 'docs/signing.md#mask', options: [
      ['masked', 'masked.json', 'the masked file', 'required'],
      ['uri', 'URI', 'identifier to look for', 'repeat'],
      ['original', 'document.json', 'or the documents that hold them, up to 16', 'repeat'],
      SECRET[0],
    ] },
    'sd-sign': { does: 'Sign EPCIS events as an offline RFC 9901 SD-JWT for selective field disclosure.', guide: 'docs/signing.md#sd-jwt', options: [
      DOCS,
      ['id', 'URI', 'identifier of the new credential', 'required'],
      ['issuer', 'DID', 'who issues it, for example did:web:example.org', 'required'],
      ['issuer-name', 'text', 'name of the issuer', 'required'],
      ['name', 'text', 'name of the credential'],
      ['valid-from', 'instant', 'valid from this moment'],
      ['valid-until', 'instant', 'valid until this moment'],
      ['untp-context', 'URL', 'another version of the UNTP context'],
      ['credential-status', 'status.json', 'JSON file with W3C BitstringStatusListEntry object or array to embed'],
      ['holder-key', 'pub.pem', 'holder Ed25519 public key (PEM or JWK) to bind in cnf.jwk for kb+jwt'],
      ['sign-key', 'key.pem', 'sign with this Ed25519 private key (PEM or JWK)', 'required'],
      ['verification-method', 'URI', 'key identifier (kid), for example did:web:example.org#key-1', 'required'],
      ['created', 'instant', 'issuance time to write down (default: now)'],
      ['disclose-field', 'name', 'make this event field hideable, and only the fields named so (default: places, parties, business documents, sensor data, certificates, ilmd and every field with a prefix)', 'repeat'],
      ['disclose-array-field', 'name', 'make individual elements of this event array field hideable (e.g. epcList)', 'repeat'],
      ['disclose-all', null, 'make every event field hideable except type, eventID, eventTime, eventTimeZoneOffset, action and errorDeclaration'],
      ['decoys', 'N', 'number of decoy _sd digests to add per event (0..16, default 0)'],
    ] },
    'sd-disclose': { does: 'Derive a redacted SD-JWT keeping only chosen claims without breaking the issuer signature.', guide: 'docs/signing.md#sd-jwt', options: [
      ['file', 'sdjwt.json', 'issued SD-JWT file (JSON artifact or compact text)', 'required'],
      ['reveal', 'claim', 'claim name or event[i].claim to reveal, i from 0 (* for all, *ext for those with a prefix); the rest is hidden', 'repeat'],
      ['hide', 'claim', 'claim name or event[i].claim to redact (mutually exclusive with --reveal); refused when it hides nothing or was signed in the clear', 'repeat'],
      ['kb-sign-key', 'holder.pem', 'holder Ed25519 private key (PEM or JWK) to append an RFC 9901 kb+jwt proof'],
      ['nonce', 'text', 'verifier challenge nonce for kb+jwt (requires --kb-sign-key)'],
      ['audience', 'URI', 'intended verifier audience for kb+jwt (requires --kb-sign-key)'],
    ] },
    'sd-verify': { does: 'Verify an offline RFC 9901 SD-JWT signature, validity window, disclosures and optional source match.', guide: 'docs/signing.md#sd-jwt', options: [
      ['file', 'sdjwt.json', 'SD-JWT file (JSON artifact or compact text)', 'required'],
      ['source', 'document.json', 'EPCIS document the disclosed subset should match, up to 16', 'repeat'],
      ['verify-key', 'key.pub.pem', 'check the Ed25519 signature with this public key (PEM or JWK)'],
      ['key-owner', 'URI', 'whose key that is; without it nobody is authenticated'],
      ['at', 'instant', 'check as of this moment (default: now)'],
      ['verification-method', 'URI', 'accept only a header kid matching this URI'],
      ['expected-nonce', 'text', 'expected verifier nonce in holder kb+jwt'],
      ['expected-audience', 'URI', 'expected verifier audience in holder kb+jwt'],
      ['require-key-binding', null, 'fail verification unless a valid holder kb+jwt proof is present'],
      ['require-authenticated', null, 'exit 2 unless the signer is authenticated'],
      STATUS, ...STATUS_LIST,
    ] },
  },

  dl: {
    translate: { does: 'Turn an EPC URN into a GS1 Digital Link, or back.', guide: 'docs/epcis.md#dl', options: [
      ['value', 'identifier', 'the identifier; it can also stand right after translate', 'required'],
      ['to', 'dl|urn', 'wanted form', 'required'],
      ...PREFIX,
    ] },
    validate: { does: 'Check one identifier: form, length and check digit.', guide: 'docs/epcis.md#dl', options: [
      ['value', 'identifier', 'the identifier; it can also stand right after validate', 'required'],
      ...PREFIX,
    ] },
    schemes: { does: 'Which kinds of identifier can be translated.', guide: 'docs/epcis.md#dl', options: [] },
  },

  fold: {
    '': { does: 'The events that hold after every correction and withdrawal, as of a moment.', guide: 'docs/epcis.md#fold', options: [
      DOCS, AT, KNOWN_AT, CONTENT_ORDER,
      ['verify-leak-free', null, 'inject synthetic post-cutoff perturbations and prove byte-invariance of stateDigest'],
    ] },
  },
};

const find = (command, name) => commands[command] && Object.hasOwn(commands[command], name) ? commands[command][name] : null;

// What the parser accepts. --json changes nothing: the output is always JSON.
function accepted(command, name) {
  const { options } = find(command, name);
  const names = test => options.filter(test).map(o => o[0]);
  return {
    values: names(o => o[1] !== null),
    bools: ['json', ...names(o => o[1] === null)],
    repeat: names(o => /\brepeat\b/.test(o[3] || '')),
  };
}

const title = (command, name) => ['epcis', command, name].filter(Boolean).join(' ');

function overview(command) {
  const list = Object.entries(commands[command]), width = Math.max(...list.map(([name]) => name.length));
  return [`epcis ${command} <name> [options]`, '',
    ...list.map(([name, { does }]) => `  ${name.padEnd(width)}  ${does}`), '',
    `Options of one: epcis ${command} <name> --help`].join('\n');
}

function details(command, name) {
  const { does, guide, options } = find(command, name);
  const left = options.map(([key, value]) => '--' + key + (value === null ? '' : ' ' + value));
  const width = Math.min(34, Math.max(0, ...left.map(x => x.length)));
  const lines = options.map(([, , text, marks], i) => {
    const note = marks ? ` (${marks.replace(' ', ', ')})` : '';
    const head = '  ' + left[i].padEnd(width) + '  ';
    return left[i].length > width ? '  ' + left[i] + '\n' + ' '.repeat(width + 4) + text + note : head + text + note;
  });
  return [`${title(command, name)}${options.length ? ' [options]' : ''}`, '  ' + does, '', ...lines, ...(lines.length ? [''] : []), 'Guide: ' + guide].join('\n');
}

// The answer to --help, or null when this is not a call for help.
function help(command, args) {
  if (!args.includes('--help') && !args.includes('-h')) return null;
  if (find(command, '')) return details(command, '');
  return args[0] && find(command, args[0]) ? details(command, args[0]) : overview(command);
}

module.exports = { commands, accepted, help };
