'use strict';

const { check, expand, ProfileError } = require('../profile.cjs');
const { envelope, validateEvent } = require('../validate.cjs');
const { history } = require('../history.cjs');
const { lookup } = require('./catalog.cjs');
const { walk, classify } = require('./fields.cjs');
const { describe, flaw } = require('../identity.cjs');

const UUID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[14][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^ni:\/\/\/sha-256;[0-9a-f]{64}\?ver=CBV2\.0$/;
// CBV 2.0 section 8.9.2 rule 22 allows every name in the IANA registry of
// Named Information hash algorithms. The numbers are bits of the digest.
const DIGESTS = { 'sha-256': 256, 'sha-256-128': 128, 'sha-256-120': 120, 'sha-256-96': 96, 'sha-256-64': 64, 'sha-256-32': 32,
  'sha-384': 384, 'sha-512': 512, 'sha3-224': 224, 'sha3-256': 256, 'sha3-384': 384, 'sha3-512': 512,
  'blake2s-256': 256, 'blake2b-256': 256, 'blake2b-512': 512, 'k12-256': 256, 'k12-512': 512 };
function otherHash(id) {
  const m = /^ni:\/\/\/([a-z0-9-]+);([0-9a-f]+)\?ver=CBV2\.0(?:\.\d+)?$/.exec(id);
  return !!m && Object.hasOwn(DIGESTS, m[1]) && m[2].length * 4 === DIGESTS[m[1]];
}
const code = value => lookup(value)?.entry.term;
const { unitDecision, unitStatus, retiredUnit, reviewedUnits, version: unitVersion } = require('./units.cjs');
const AMOUNTS = ['quantityList', 'inputQuantityList', 'outputQuantityList', 'childQuantityList'];
// Whoever writes KG means kilograms. For the other codes nothing here says what was meant.
const MEANT = new Map([['KG', 'KGM']]);

function modeName(mode) {
  check(mode === 'compliant' || mode === 'compatible', 'cbv', 'expected compliant or compatible');
  return mode;
}

// Prefix allocations and issuer authority cannot be inferred from an
// identifier. Lengths, characters and check digits can.
function identityRole(id) {
  if (/^urn:epc:id:pgln:/i.test(id)) return 'party';
  if (/^urn:epc:id:sgln:/i.test(id) || /^geo:/i.test(id)) return 'place';
  if (/^urn:epc:(?:tag|raw):/i.test(id)) return 'tag';
  if (/^urn:epc:(?:class|idpat):/i.test(id)) return 'class';
  if (/^urn:epc:id:/i.test(id)) return 'object';
  // CBV 2.0 section 6.2 keeps these two for what sections 8.5.3 and 8.8.3 name.
  if (/^urn:epcglobal:cbv:bt:/i.test(id)) return 'transaction';
  if (/^urn:epcglobal:cbv:xform:/i.test(id)) return 'transformation';
  const { gs1, scheme, level } = describe(id);
  if (!gs1) return;
  if (scheme === 'pgln') return 'party';
  if (scheme === 'sgln') return 'place';
  return level === 'instance' ? 'object' : 'class';
}

// Fields of a sensor element that hold an identifier or an address. The rules
// below check a microorganism and a substance.
const LINKS = ['deviceID', 'deviceMetadata', 'rawData', 'dataProcessingMethod', 'bizRules', 'uriValue', 'coordinateReferenceSystem'];
function roles(event, ext, at, issue, strict) {
  const full = value => expand(value, ext);
  function readable(value, path) {
    const wrong = !/^urn:epc:(?:tag|raw):/i.test(full(value)) && flaw(full(value));
    if (!wrong) return true;
    if (wrong.sure) issue('IdentifierSyntax', path, 'Not a valid GS1 identifier: ' + wrong.reason + '.', !!wrong.reserved && !strict);
    else issue('DigitalLinkNotRead', path, 'Looks like a GS1 Digital Link on another domain and is read as a private address: ' + wrong.reason + '.', true);
    return !wrong.sure;
  }
  // open: this place or party may be named by an EPC URI of any scheme.
  function expect(value, expected, path, open) {
    if (!readable(value, path)) return;
    const id = full(value), actual = identityRole(id);
    if (!actual || actual === expected) return;
    if (rawTag(id, path)) return;
    if (expected === 'party' && actual === 'place' && describe(id).gs1) {
      // CBV 2.0 sections 7.4 and 8.7.1 leave a location number for a party to
      // the time of the change to party numbers, in every spelling.
      issue('LegacyPartySGLN', path, 'Review the legacy party assignment. Never infer ownership from a place.', true);
    } else if (open && /^urn:epc:id:/i.test(id)) {
      // Sections 8.4.1 and 8.7.1 advise against this in an EPC URI. Sections
      // 8.4.2 and 8.7.2 forbid it in a GS1 Digital Link.
      if (expected === 'place') issue('PlaceInOtherScheme', path, 'CBV 2.0 allows this identifier for a place and advises against it. Use the location number (SGLN).', true);
      else issue('PartyInOtherScheme', path, 'CBV 2.0 allows this identifier for a party and advises against it. Use the party number (PGLN).', true);
    } else {
      issue('IdentifierRole', path, 'Expected ' + expected + ' identifier, received ' + actual + '.');
    }
  }
  // Section 8.1.1 allows what a tag holds where nobody can read an EPC from it.
  // Sections 8.2.1, 8.4.1, 8.5.1 and 8.7.1 do not repeat that. Nobody can see it here.
  function rawTag(id, path) {
    if (!/^urn:epc:raw:/i.test(id)) return false;
    issue('RawTag', path, 'This is what a tag holds and no identifier of a thing. CBV 2.0 allows it only when no EPC can be read from the tag.', true);
    return true;
  }
  // An order or a process. Of the GS1 numbers only those of papers name one. An
  // order has two of them, and section 8.5.1 advises against an EPC URI of
  // another scheme. Sections 8.5.2 and 8.8.2 forbid the others as a web address.
  function paper(value, expected, path, schemes) {
    if (!readable(value, path)) return;
    const id = full(value), actual = identityRole(id);
    if (!actual || actual === expected || rawTag(id, path)) return;
    if (/^urn:epc:id:/i.test(id)) {
      if (expected === 'transaction' && !schemes.includes(describe(id).scheme)) {
        issue('TransactionInOtherScheme', path, 'CBV 2.0 allows this identifier for a business transaction and advises against it. Use a document number (GDTI), a service relation number (GSRN) or an address of your own.', true);
      }
    } else if (/^urn:/i.test(id) || !schemes.includes(describe(id).scheme)) issue('IdentifierRole', path, 'Expected ' + expected + ' identifier, received ' + actual + '.');
  }
  for (const k of ['epcList', 'inputEPCList', 'outputEPCList', 'childEPCs']) {
    event[k]?.forEach((v, i) => expect(v, 'object', at(k) + '[' + i + ']'));
  }
  for (const k of AMOUNTS) event[k]?.forEach((v, i) => expect(v.epcClass, 'class', at(k) + '[' + i + '].epcClass'));
  if (event.parentID) {
    // An AssociationEvent may explicitly associate a child with a location.
    if (!(event.type === 'AssociationEvent' && identityRole(full(event.parentID)) === 'place')) {
      expect(event.parentID, 'object', at('parentID'));
    }
  }
  for (const k of ['readPoint', 'bizLocation']) if (event[k]) expect(event[k].id, 'place', at(k + '.id'), true);
  for (const k of ['source', 'destination']) {
    event[k + 'List']?.forEach((row, i) => {
      const role = code(row.type), path = at(k + 'List') + '[' + i + '].' + k;
      if (role) expect(row[k], role === 'location' ? 'place' : 'party', path, true);
      else readable(row[k], path);
    });
  }
  event.bizTransactionList?.forEach((row, i) => paper(row.bizTransaction, 'transaction', at('bizTransactionList') + '[' + i + '].bizTransaction', ['gdti', 'gsrn']));
  if (event.transformationID) paper(event.transformationID, 'transformation', at('transformationID'), ['gdti']);
  event.sensorElementList?.forEach((element, i) => {
    const base = at('sensorElementList') + '[' + i + '].';
    [['sensorMetadata', element.sensorMetadata || {}], ...element.sensorReport.map((r, j) => ['sensorReport[' + j + ']', r])]
      .forEach(([name, part]) => { for (const k of LINKS) if (part[k]) readable(part[k], base + name + '.' + k); });
  });
  if (event.certificationInfo) [].concat(event.certificationInfo).forEach((v, i) => readable(v, at('certificationInfo') + '[' + i + ']'));
}

// The unit of an amount. A code that Rec 20 gave up is named. One that the table
// does not know can be right, so it is only counted.
function amountUnits(event, at, issue, unlisted) {
  for (const k of AMOUNTS) {
    event[k]?.forEach(({ uom }, i) => {
      if (uom === undefined) return;
      const retired = retiredUnit(uom), meant = MEANT.has(uom) ? 'Write ' + MEANT.get(uom) : 'Look up the code that is meant';
      if (retired) issue('DeprecatedUnit', at(k) + '[' + i + '].uom', 'The ' + retired + '. ' + meant + '.', true);
      if (unitStatus(uom).status === 'unreviewed') unlisted?.(uom);
    });
  }
}

function physicalMeaning(event, at, issue, strict, unitChecks) {
  const step = code(event.bizStep);
  if (code(event.errorDeclaration?.reason) === 'did_not_occur' && event.errorDeclaration.correctiveEventIDs?.length) {
    issue('DidNotOccurWithCorrection', at('errorDeclaration.correctiveEventIDs'),
      'A did_not_occur declaration cannot name replacements in the sending profile.', !strict);
  }
  if (step === 'receiving' && code(event.disposition) === 'in_transit') {
    issue('ReceivingInTransit', at('disposition'), 'Confirm the post-receipt state with the trading partner.', true);
  }
  const disposition = code(event.disposition);
  if (disposition === 'completeness_inferred' || (disposition === 'completeness_verified' &&
    !(event.type === 'AggregationEvent' && event.action === 'DELETE' && step === 'unpacking'))) {
    issue('CompletenessUse', at('disposition'), 'Use verified on unpacking DELETE or set persistent completeness on the appropriate observation.', !strict);
  }
  event.persistentDisposition?.set?.forEach((value, i) => {
    const d = code(value);
    const path = at('persistentDisposition.set') + '[' + i + ']';
    if (d === 'completeness_verified' && !(event.type === 'ObjectEvent' && step === 'inspecting')) {
      issue('VerifyByInspection', path, 'Verify the presence of every child during inspection.', !strict);
    }
    if (d === 'completeness_inferred' && !(event.type === 'ObjectEvent' && event.action === 'OBSERVE')) {
      issue('InferByObservation', path, 'This profile records an inferred parent via ObjectEvent OBSERVE.', !strict);
    }
  });
  event.sensorElementList?.forEach((element, i) => {
    element.sensorReport.forEach((r, j) => {
      const base = at('sensorElementList') + '[' + i + '].sensorReport[' + j + ']';
      const measurement = lookup(r.type)?.entry;
      // EPCIS 2.0.1 section 7.3.7.1.2. Check field presence, not truthiness.
      if ('component' in r && (!('value' in r) || !('uom' in r))) {
        issue('ComponentFields', base + '.component', 'A component requires a numeric value and unit.');
      }
      if ('sDev' in r && !('meanValue' in r)) {
        issue('MeanRequired', base + '.sDev', 'Include meanValue with the standard deviation.');
      }
      if (('percRank' in r) !== ('percValue' in r)) {
        issue('PercentilePair', base, 'Supply percRank and percValue together.');
      }
      if ('uom' in r && !['value', 'minValue', 'maxValue', 'meanValue', 'percValue'].some(k => k in r)) {
        issue('UnitWithoutQuantity', base + '.uom', 'Omit the unit when there is no measured quantity.');
      }
      if ('microorganism' in r && 'chemicalSubstance' in r) {
        issue('ExclusiveSensorSubjects', base, 'Use separate reports for a microorganism and a substance.');
      }
      if (r.uom && measurement?.group === 'MeasurementType') {
        const decision = unitDecision(measurement.term, r.uom);
        if (unitChecks) {
          unitChecks.checked++;
          unitChecks[decision]++;
        }
        if (decision !== 'matched') {
          const conflict = decision === 'conflicts';
          issue(conflict ? 'UnitMismatch' : 'UnitNotChecked', base + '.uom',
            conflict ? 'Unit has an incompatible dimension.' : 'Pair outside the reviewed unit table.', !conflict);
        }
      }
      if (r.chemicalSubstance && !/^https:\/\/identifiers\.org\/inchikey:[A-Z]{14}-[A-Z]{10}-[A-Z]$/.test(r.chemicalSubstance)) {
        issue('SubstanceIdentifier', base + '.chemicalSubstance', 'Check the InChIKey URI against CBV 8.10.', !strict);
      }
      if (r.microorganism && !/^https:\/\/www\.ncbi\.nlm\.nih\.gov\/taxonomy\/[1-9]\d*$/.test(r.microorganism)) {
        issue('TaxonomyIdentifier', base + '.microorganism', 'Check the taxonomy URI against CBV 8.11.', !strict);
      }
      if ('exception' in r && (('booleanValue' in r) === ('uriValue' in r))) {
        issue('AlertValue', base + '.exception', 'Provide one booleanValue or uriValue for the alert.', !strict);
      }
    });
  });
}


const advice = {
  InvalidTerm: 'A vocabulary term must be a non-empty string.',
  RemovedTerm: 'transforming is absent from CBV 2.0. Choose the actual business step.',
  WrongVocabulary: 'This term belongs to a different vocabulary.',
  LegacyUrn: 'Use cbv normalize for an explicit conversion to the EPCIS JSON binding.',
  ReservedNamespace: 'GS1 defines no such term. Check the spelling, or put a term of your own under a prefix of your own.',
  UnknownTerm: 'Check spelling, case and field. No automatic substitution was made.',
  UnboundPrefix: 'Declare the prefix in @context.',
  MeasurementURI: 'Use a web URI or a declared prefix for a measurement of your own.',
};

// What the plain check says and the rules below do not repeat, with the modes
// in which it is an error.
const BOTH = ['compliant', 'compatible'];
const NOTED = {
  NAME_WITHOUT_PREFIX: { code: 'NameWithoutPrefix' },
  SENSOR_TIME_AFTER_EVENT: { code: 'SensorTimeAfterEvent', wrong: ['compliant'] },
  CONTEXT_NOT_READ: { code: 'ContextNotRead' },
  UNREAD_FIELD: { code: 'UnreadField' },
  UNKNOWN_CBV_ATTRIBUTE: { code: 'UnknownCbvAttribute', wrong: BOTH },
  LOCATION_ATTRIBUTE_IN_ILMD: { code: 'LocationAttributeInIlmd', wrong: ['compliant'] },
  SENSOR_FIELD_CONFLICT: { code: 'SensorFieldTwice', wrong: ['compliant'] },
  SENSOR_FIELD_REPEATED: { code: 'SensorFieldTwice', wrong: ['compliant'] },
  CONTAINER_IN_ITSELF: { code: 'ContainerInItself', wrong: BOTH },
  IDENTIFIER_NOT_ENCODED: { code: 'IdentifierNotEncoded' },
};
const noted = (issue, mode, root = '') => (kind, reason, detail, { path }) => {
  if (!Object.hasOwn(NOTED, reason)) return;
  const { code: id, wrong = [] } = NOTED[reason];
  issue(id, root + path, detail[0].toUpperCase() + detail.slice(1) + '.', !wrong.includes(mode));
};

function inspect(event, ext, path, mode, issue, seen, unitChecks, unlisted) {
  const strict = mode === 'compliant';
  const at = k => path + '.' + k;
  const blocked = new Set();
  walk(event, path, (obj, key, group, where) => {
    const { entry, form, error, expanded } = classify(group, obj[key], ext);
    if (error || form === 'urn') {
      const id = error || 'LegacyUrn';
      blocked.add(where);
      issue(id, where, group + '. ' + advice[id]);
    } else if (expanded && !/^[a-z][a-z0-9+.-]*:/i.test(obj[key]) && group !== 'MeasurementType') {
      blocked.add(where);
      issue('CurieRequiresWeb', where, 'Use cbv normalize --to web for this prefix before capture.');
    } else if (!entry) {
      issue('PrivateTerm', where, group + '. Confirm the definition and authority with the partner.',
        !strict || group === 'MeasurementType');
    } else {
      seen?.(entry, form);
      if (entry.deprecated) issue('DeprecatedTerm', where, 'Retained for older messages. Review before reuse.', true);
    }
  });
  // CBV 2.0 p.44 describes inferred aggregation observations. EPCIS
  // 2.0.1 p.63 supplies no persistent-state target for an AggregationEvent.
  if (event?.type === 'AggregationEvent' && Object.hasOwn(event, 'persistentDisposition')) {
    issue('AggregationStateTarget', at('persistentDisposition'),
      'No unambiguous state target in EPCIS 2.0.1. Keep the evidence and agree on a target with the partner.');
    return;
  }
  try {
    validateEvent(event, ext, path, noted(issue, mode));
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    if (!blocked.has(e.path)) issue('EPCISProfile', e.path, e.reason);
    return;
  }
  if (!event.bizStep && strict) issue('MissingBizStep', at('bizStep'), 'Supply the business step for each outgoing event.');
  if (event.eventID === undefined) {
    // CBV 2.0 section 8.9: an event is not required to include an identifier.
    if (strict) issue('NoEventID', at('eventID'), 'eventID is optional in EPCIS, but without one nobody can correct this event later.', true);
  } else if (otherHash(event.eventID) && !HASH.test(event.eventID)) {
    issue('EventHashNotRecomputed', at('eventID'), 'The digest name is allowed. Only sha-256 with ver=CBV2.0 can be recomputed here, so nobody has checked this ID.', true);
  } else if (!UUID.test(event.eventID) && !HASH.test(event.eventID)) {
    issue('EventIDShape', at('eventID'), 'Use a UUID v1 or v4 URN or a CBV 2.0 Event Hash ID.', !strict);
  }
  roles(event, ext, at, issue, strict);
  amountUnits(event, at, issue, unlisted);
  physicalMeaning(event, at, issue, strict, unitChecks);
}

function enforce(event, ext, path, mode) {
  inspect(event, ext, path, modeName(mode), (id, where, message, warning) => {
    if (!warning) throw new ProfileError(where, id + ' — ' + message, id);
  });
}

// The codes that the table does not know, the most frequent first.
function unreviewedUnits(unlisted) {
  const codes = Object.entries(unlisted).sort().map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count);
  return codes.length ? { unreviewedUnits: { amounts: codes.reduce((sum, x) => sum + x.count, 0), codes: codes.slice(0, 20), omittedCodes: codes.slice(20).length,
    detail: 'The unit codes of these amounts are not among the ' + reviewedUnits + ' that this tool knows, so nobody checked them. ' +
      'Look them up in UN/CEFACT Recommendation 20. contracts auditUnit lists every place' } } : {};
}

// Keep counts exact but bound diagnostic output. Never echo identifiers, raw
// extension values, messages from third parties or complete events.
function review(documents, mode = 'compliant') {
  modeName(mode);
  check(Array.isArray(documents) && documents.length > 0, 'documents', 'supply at least one document');
  const findings = [], usage = new Map(), places = new Map();
  const unitChecks = { version: unitVersion, checked: 0, matched: 0, conflicts: 0, unverified: 0 };
  const unlisted = {};
  let events = 0, errors = 0, warnings = 0;
  function report(code, path, message, warning = false) {
    if (warning) warnings++;
    else errors++;
    // An error takes the place of the last warning when the list is full.
    const full = findings.length === 200, last = full && !warning ? findings.findLastIndex(x => x.severity === 'warning') : -1;
    if (last >= 0) findings.splice(last, 1);
    if (!full || last >= 0) findings.push({ severity: warning ? 'warning' : 'error', code, path, message });
  }
  function count(entry, form) {
    if (!usage.has(entry.term)) usage.set(entry.term, { group: entry.group, term: entry.term, compact: 0, web: 0 });
    const row = usage.get(entry.term);
    row[form] = (row[form] || 0) + 1;
  }
  documents.forEach((doc, i) => {
    const root = 'documents[' + i + '].';
    let data;
    try {
      data = envelope(doc, true, noted(report, mode, root));
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      report('EPCISProfile', root + e.path, e.reason);
      return;
    }
    if (!data.events.length) report('NoEvents', root + 'eventList', 'There is no event here, so nothing was checked.', true);
    events += data.events.length;
    data.events.forEach((event, j) => {
      const place = root + 'eventList[' + j + ']';
      places.set(String(event?.eventID), place);
      inspect(event, data.ext, place, mode, report, count, unitChecks, uom => { unlisted[uom] = (unlisted[uom] ?? 0) + 1; });
    });
  });
  let historySummary = null;
  if (!errors) {
    try {
      const h = history(documents);
      historySummary = { effective: h.effective.length, replayed: h.replayed,
        absentOriginals: h.absentOriginals.length, unresolvedCorrections: h.unresolved.length };
      if (h.absentOriginals.length) report('AbsentOriginal', 'errorDeclaration', 'Include originals for a complete audit.', true);
      if (h.unresolved.length) report('UnresolvedCorrection', 'correctiveEventIDs', 'Load missing replacements before tracing.', true);
    } catch (e) {
      if (!(e instanceof ProfileError)) throw e;
      // A conflict may name its event. A report says where that one is.
      const longest = [...places].sort((a, b) => b[0].length - a[0].length);
      report(e.code, e.path, longest.reduce((reason, [id, place]) => reason.replaceAll(id, () => place), e.reason));
    }
  }
  return { profile: 'epcis/cbv/2.0/' + mode, scope: 'local checks only', valid: !errors,
    documents: documents.length, events, errors, warnings, findings,
    ...(unitChecks.checked ? { unitChecks } : {}), ...unreviewedUnits(unlisted),
    omittedFindings: errors + warnings - findings.length, usage: [...usage.values()], history: historySummary };
}

module.exports = { modeName, enforce, review };
