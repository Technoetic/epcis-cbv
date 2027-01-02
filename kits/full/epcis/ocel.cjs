'use strict';

// Opt-in OCEL 2.0 JSON Export & Ocelot-Style Object-Centric Log Health Linter
// (v0.21.0).
//
// References (reimplemented offline with zero external dependencies):
//  - OCEL 2.0 Specification (https://www.ocel-standard.org/, arXiv:2403.01975)
//  - rwth-pads/ocelot (MIT) & katsut/ocel-rs (MIT) structural health checks
//
// Converts EPCIS 2.0 event histories deterministically into standard OCEL 2.0
// JSON (objectTypes, eventTypes, objects, events, E2O & O2O relationships,
// chronological object attribute snapshots) and audits any OCEL 2.0 JSON log
// for duplicate IDs, undeclared types/attributes, orphan references, O2O
// self-references/cycles, invalid/non-monotonic timestamps, and empty links.

const { check, object, instant } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { foldState } = require('./fold.cjs');
const { describe } = require('./identity.cjs');
const { withID } = require('./eventid.cjs');
const { entry } = require('./signing.cjs');

const OCEL2_AUDIT_SCHEMA = 'epcis/ocel2-audit/1.0';
const STRUCTURAL_O2O_QUALIFIERS = new Set(['contains', 'transformed_into', 'associated_with']);

const OCEL2_LIMITS = Object.freeze([
  'OCEL 2.0 export projects local EPCIS 2.0 events deterministically into object-centric log tables; it does not infer unrecorded movements or certify process conformance.',
  'O2O relationships are derived solely from explicit AggregationEvent, AssociationEvent and TransformationEvent fields present in the supplied documents.',
  'OCEL 2.0 health linting checks structural log integrity (types, references, timestamps, cycles); it does not replace domain process mining or physical audit.',
]);

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function shortTerm(value) {
  if (typeof value !== 'string') return '';
  if (/^https?:\/\//.test(value)) {
    const tail = value.split('/').pop() || '';
    return tail.includes('-') ? tail.split('-').slice(1).join('-') : tail;
  }
  if (value.startsWith('urn:epcglobal:cbv:')) return value.split(':').pop() || value;
  return value;
}

function ocelTypeOfValue(value) {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'float';
  return 'string';
}

function inferObjectType(id, role) {
  if (role === 'read_point' || role === 'biz_location') return 'epcis:location';
  if (role === 'biz_transaction') return 'epcis:bizTransaction';
  if (role === 'sensor_device') return 'epcis:device';
  const info = describe(id);
  if (info.gs1 && info.scheme) return 'epcis:' + info.scheme;
  return 'epcis:object';
}

function isoUtc(ts) {
  return new Date(Number(instant(ts, 'eventTime') / 1000n)).toISOString();
}

/**
 * Deterministically project EPCIS 2.0 documents into standard OCEL 2.0 JSON.
 */
function exportOcel2(documents, options = {}) {
  check(Array.isArray(documents) && documents.length > 0, 'documents',
    'supply at least one EPCIS document', 'InvalidInput');
  const eventRaw = options.at ?? options.eventTime ?? null;
  const recordRaw = options.recordTime ?? options.asOfRecordTime ?? null;
  const h = (eventRaw !== null || recordRaw !== null)
    ? foldState(documents, {
        ...(eventRaw !== null ? { eventTime: eventRaw } : {}),
        ...(recordRaw !== null ? { recordTime: recordRaw } : {}),
      })
    : history(documents);

  const selected = options.includeRetracted === true
    ? h.raw.filter(e => !e.errorDeclaration)
    : h.effective;

  const objectTypesMap = new Map(); // typeName -> Map(attrName -> attrType)
  const eventTypesMap = new Map();  // typeName -> Map(attrName -> attrType)
  const objectsMap = new Map();     // objectId -> { id, type, attrs: [], o2o: Map(key -> { objectId, qualifier }) }
  const eventsOut = [];

  const registerTypeAttr = (map, typeName, attrName, attrType) => {
    if (!map.has(typeName)) map.set(typeName, new Map());
    const attrs = map.get(typeName);
    if (!attrs.has(attrName)) attrs.set(attrName, attrType);
    else if (attrs.get(attrName) !== attrType) attrs.set(attrName, 'string');
  };

  const ensureObject = (id, role) => {
    if (!objectsMap.has(id)) {
      const type = inferObjectType(id, role);
      if (!objectTypesMap.has(type)) objectTypesMap.set(type, new Map());
      objectsMap.set(id, { id, type, attrs: [], o2o: new Map() });
    }
    return objectsMap.get(id);
  };

  const addObjAttr = (id, role, name, value, time) => {
    if (value === undefined || value === null) return;
    const obj = ensureObject(id, role);
    const valStr = typeof value === 'string' ? value : String(value);
    registerTypeAttr(objectTypesMap, obj.type, name, ocelTypeOfValue(value));
    obj.attrs.push({ name, value: valStr, time });
  };

  const addO2O = (fromId, fromRole, toId, toRole, qualifier) => {
    if (fromId === toId) return;
    const from = ensureObject(fromId, fromRole);
    ensureObject(toId, toRole);
    const key = toId + '\u0000' + qualifier;
    if (!from.o2o.has(key)) from.o2o.set(key, { objectId: toId, qualifier });
  };

  for (const rawEv of selected) {
    const ev = withID(rawEv);
    const time = isoUtc(ev.eventTime);
    const step = ev.bizStep ? shortTerm(ev.bizStep) : '';
    const evType = step ? `${ev.type}:${step}` : ev.type;
    if (!eventTypesMap.has(evType)) eventTypesMap.set(evType, new Map());

    const evAttrs = [];
    const addEvAttr = (name, value) => {
      if (value === undefined || value === null) return;
      registerTypeAttr(eventTypesMap, evType, name, ocelTypeOfValue(value));
      evAttrs.push({ name, value: typeof value === 'string' ? value : String(value) });
    };

    if (ev.action) addEvAttr('action', ev.action);
    if (ev.bizStep) addEvAttr('bizStep', shortTerm(ev.bizStep));
    if (ev.disposition) addEvAttr('disposition', shortTerm(ev.disposition));
    if (ev.eventTimeZoneOffset) addEvAttr('eventTimeZoneOffset', ev.eventTimeZoneOffset);
    if (ev.transformationID) addEvAttr('transformationID', ev.transformationID);

    const e2o = new Map();
    const addE2O = (id, qualifier, role = qualifier) => {
      if (typeof id !== 'string' || !id) return;
      ensureObject(id, role);
      const key = id + '\u0000' + qualifier;
      if (!e2o.has(key)) e2o.set(key, { objectId: id, qualifier });
    };

    const primaryTargets = [];
    for (const epc of ev.epcList || []) { addE2O(epc, 'epc'); primaryTargets.push([epc, 'epc']); }
    if (ev.parentID) { addE2O(ev.parentID, 'parent'); }
    for (const c of ev.childEPCs || []) { addE2O(c, 'child'); primaryTargets.push([c, 'child']); }
    for (const inp of ev.inputEPCList || []) { addE2O(inp, 'input'); }
    for (const out of ev.outputEPCList || []) { addE2O(out, 'output'); primaryTargets.push([out, 'output']); }

    for (const [field, qual] of [
      ['quantityList', 'quantity'],
      ['childQuantityList', 'child_quantity'],
      ['inputQuantityList', 'input_quantity'],
      ['outputQuantityList', 'output_quantity'],
    ]) {
      for (const q of ev[field] || []) {
        addE2O(q.epcClass, qual);
        if (q.quantity !== undefined) addObjAttr(q.epcClass, qual, 'lastQuantity', q.quantity, time);
        if (q.uom !== undefined) addObjAttr(q.epcClass, qual, 'uom', q.uom, time);
        if (field !== 'inputQuantityList') primaryTargets.push([q.epcClass, qual]);
      }
    }

    if (ev.readPoint?.id) addE2O(ev.readPoint.id, 'read_point', 'read_point');
    if (ev.bizLocation?.id) addE2O(ev.bizLocation.id, 'biz_location', 'biz_location');
    for (const bt of ev.bizTransactionList || []) {
      if (bt.bizTransaction) addE2O(bt.bizTransaction, 'biz_transaction', 'biz_transaction');
    }
    for (const se of ev.sensorElementList || []) {
      if (se.sensorMetadata?.deviceID) addE2O(se.sensorMetadata.deviceID, 'sensor_device', 'sensor_device');
      for (const sr of se.sensorReport || []) {
        if (sr.deviceID) addE2O(sr.deviceID, 'sensor_device', 'sensor_device');
      }
    }

    // Object attribute snapshots (disposition, persistentDisposition, ilmd).
    const dispShort = ev.disposition ? shortTerm(ev.disposition) : null;
    const pSet = ev.persistentDisposition?.set?.map(shortTerm).sort(compareText).join(',') || null;
    for (const [id, role] of primaryTargets) {
      if (dispShort) addObjAttr(id, role, 'disposition', dispShort, time);
      if (pSet) addObjAttr(id, role, 'persistentDisposition', pSet, time);
      if (ev.readPoint?.id) addObjAttr(id, role, 'readPoint', ev.readPoint.id, time);
      if (ev.ilmd && typeof ev.ilmd === 'object') {
        for (const [k, v] of Object.entries(ev.ilmd).sort((a, b) => compareText(a[0], b[0]))) {
          if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
            addObjAttr(id, role, 'ilmd:' + k, v, time);
          }
        }
      }
    }

    // O2O relationships from AggregationEvent, AssociationEvent, TransformationEvent.
    if (ev.type === 'AggregationEvent' && ev.parentID) {
      const qual = ev.action === 'ADD' ? 'contains' : ev.action === 'DELETE' ? 'unpacked' : 'observed_with';
      for (const c of ev.childEPCs || []) addO2O(ev.parentID, 'parent', c, 'child', qual);
      for (const q of ev.childQuantityList || []) addO2O(ev.parentID, 'parent', q.epcClass, 'child_quantity', qual);
    } else if (ev.type === 'AssociationEvent' && ev.parentID) {
      const qual = ev.action === 'DELETE' ? 'disassociated_from' : 'associated_with';
      for (const c of ev.childEPCs || []) addO2O(ev.parentID, 'parent', c, 'child', qual);
      for (const q of ev.childQuantityList || []) addO2O(ev.parentID, 'parent', q.epcClass, 'child_quantity', qual);
    } else if (ev.type === 'TransformationEvent') {
      const inputs = [
        ...(ev.inputEPCList || []).map(x => [x, 'input']),
        ...(ev.inputQuantityList || []).map(q => [q.epcClass, 'input_quantity']),
      ];
      const outputs = [
        ...(ev.outputEPCList || []).map(x => [x, 'output']),
        ...(ev.outputQuantityList || []).map(q => [q.epcClass, 'output_quantity']),
      ];
      for (const [inId, inRole] of inputs) {
        for (const [outId, outRole] of outputs) {
          addO2O(inId, inRole, outId, outRole, 'transformed_into');
        }
      }
    }

    evAttrs.sort((a, b) => compareText(a.name, b.name));
    const relationships = [...e2o.values()].sort((a, b) => compareText(a.objectId, b.objectId) || compareText(a.qualifier, b.qualifier));
    eventsOut.push({ id: ev.eventID, type: evType, time, attributes: evAttrs, relationships });
  }

  eventsOut.sort((a, b) => compareText(a.time, b.time) || compareText(a.id, b.id));

  const formatTypes = map => [...map.entries()]
    .sort((a, b) => compareText(a[0], b[0]))
    .map(([name, attrs]) => ({
      name,
      attributes: [...attrs.entries()]
        .sort((a, b) => compareText(a[0], b[0]))
        .map(([aname, atype]) => ({ name: aname, type: atype })),
    }));

  const objectsOut = [...objectsMap.values()]
    .sort((a, b) => compareText(a.id, b.id))
    .map(obj => ({
      id: obj.id,
      type: obj.type,
      attributes: obj.attrs.sort((a, b) => compareText(a.time, b.time) || compareText(a.name, b.name)),
      relationships: [...obj.o2o.values()].sort((a, b) => compareText(a.objectId, b.objectId) || compareText(a.qualifier, b.qualifier)),
    }));

  return {
    objectTypes: formatTypes(objectTypesMap),
    eventTypes: formatTypes(eventTypesMap),
    objects: objectsOut,
    events: eventsOut,
  };
}

function validIsoTime(value) {
  if (typeof value !== 'string' || value.length < 10) return null;
  try {
    return instant(value, 'time');
  } catch {
    return null;
  }
}

/**
 * Ocelot-inspired offline structural & semantic health linter for OCEL 2.0 JSON.
 */
function auditOcel2(ocel) {
  object(ocel, 'ocel');
  for (const key of ['objectTypes', 'eventTypes', 'objects', 'events']) {
    check(Array.isArray(ocel[key]), 'ocel.' + key, `expected array ${key}`, 'InvalidInput');
  }

  const findings = [];
  const addFinding = (severity, code, path, detail) => findings.push({ severity, code, path, detail });

  // 1. Validate objectTypes & eventTypes declarations.
  const objTypeAttrs = new Map();
  for (let i = 0; i < ocel.objectTypes.length; i++) {
    const t = ocel.objectTypes[i];
    const p = `objectTypes[${i}]`;
    if (!t || typeof t.name !== 'string' || !t.name) {
      addFinding('error', 'INVALID_OBJECT_TYPE', p, 'objectType requires a non-empty string name');
      continue;
    }
    if (objTypeAttrs.has(t.name)) {
      addFinding('error', 'DUPLICATE_OBJECT_TYPE', p, `duplicate objectType "${t.name}"`);
      continue;
    }
    const attrs = new Set();
    for (const a of Array.isArray(t.attributes) ? t.attributes : []) {
      if (a && typeof a.name === 'string') attrs.add(a.name);
    }
    objTypeAttrs.set(t.name, attrs);
  }

  const evTypeAttrs = new Map();
  for (let i = 0; i < ocel.eventTypes.length; i++) {
    const t = ocel.eventTypes[i];
    const p = `eventTypes[${i}]`;
    if (!t || typeof t.name !== 'string' || !t.name) {
      addFinding('error', 'INVALID_EVENT_TYPE', p, 'eventType requires a non-empty string name');
      continue;
    }
    if (evTypeAttrs.has(t.name)) {
      addFinding('error', 'DUPLICATE_EVENT_TYPE', p, `duplicate eventType "${t.name}"`);
      continue;
    }
    const attrs = new Set();
    for (const a of Array.isArray(t.attributes) ? t.attributes : []) {
      if (a && typeof a.name === 'string') attrs.add(a.name);
    }
    evTypeAttrs.set(t.name, attrs);
  }

  // 2. Validate objects, attribute time monotonicity, and build O2O graph.
  const objectIds = new Set();
  const referencedObjects = new Set();
  const o2oGraph = new Map();
  let o2oLinks = 0;

  for (let i = 0; i < ocel.objects.length; i++) {
    const o = ocel.objects[i];
    const p = `objects[${i}]`;
    if (!o || typeof o.id !== 'string' || !o.id) {
      addFinding('error', 'INVALID_OBJECT_ID', p, 'object requires a non-empty string id');
      continue;
    }
    if (objectIds.has(o.id)) {
      addFinding('error', 'DUPLICATE_OBJECT_ID', p, `duplicate object id "${o.id}"`);
      continue;
    }
    objectIds.add(o.id);
    if (!objTypeAttrs.has(o.type)) {
      addFinding('error', 'UNDECLARED_OBJECT_TYPE', p + '.type', `objectType "${o.type}" is not declared`);
    }
    const declaredAttrs = objTypeAttrs.get(o.type);
    let prevAttrTime = null;
    for (let j = 0; j < (Array.isArray(o.attributes) ? o.attributes.length : 0); j++) {
      const a = o.attributes[j];
      const ap = `${p}.attributes[${j}]`;
      if (!a || typeof a.name !== 'string') {
        addFinding('error', 'INVALID_OBJECT_ATTRIBUTE', ap, 'object attribute requires name');
        continue;
      }
      if (declaredAttrs && !declaredAttrs.has(a.name)) {
        addFinding('warning', 'UNDECLARED_OBJECT_ATTRIBUTE', ap, `attribute "${a.name}" not declared on objectType "${o.type}"`);
      }
      const ts = validIsoTime(a.time);
      if (ts === null) {
        addFinding('error', 'INVALID_ATTRIBUTE_TIME', ap + '.time', `invalid ISO timestamp "${a.time}"`);
      } else {
        if (prevAttrTime !== null && ts < prevAttrTime) {
          addFinding('warning', 'NON_MONOTONIC_OBJECT_ATTRIBUTE_TIME', ap + '.time',
            `attribute timestamp ${a.time} precedes an earlier snapshot on object "${o.id}"`);
        }
        prevAttrTime = ts;
      }
    }
  }

  // Second pass over object O2O relationships now that objectIds is populated.
  for (let i = 0; i < ocel.objects.length; i++) {
    const o = ocel.objects[i];
    if (!o || typeof o.id !== 'string' || !o.id) continue;
    for (let j = 0; j < (Array.isArray(o.relationships) ? o.relationships.length : 0); j++) {
      const r = o.relationships[j];
      const rp = `objects[${i}].relationships[${j}]`;
      o2oLinks++;
      if (!r || typeof r.objectId !== 'string' || !objectIds.has(r.objectId)) {
        addFinding('error', 'ORPHAN_O2O_OBJECT', rp, `O2O target "${r?.objectId}" does not exist in objects`);
        continue;
      }
      referencedObjects.add(o.id);
      referencedObjects.add(r.objectId);
      if (r.objectId === o.id) {
        addFinding('error', 'SELF_O2O_REFERENCE', rp, `object "${o.id}" references itself`);
        continue;
      }
      if (STRUCTURAL_O2O_QUALIFIERS.has(r.qualifier)) {
        if (!o2oGraph.has(o.id)) o2oGraph.set(o.id, []);
        o2oGraph.get(o.id).push(r.objectId);
      }
    }
  }

  // 3. Detect directed structural O2O cycles (iterative 3-color DFS).
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const cycleNodes = new Set();
  for (const start of [...o2oGraph.keys()].sort(compareText)) {
    if (color.has(start)) continue;
    const stack = [[start, 0]];
    color.set(start, 1);
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const neighbors = o2oGraph.get(top[0]) || [];
      if (top[1] < neighbors.length) {
        const next = neighbors[top[1]++];
        const c = color.get(next) || 0;
        if (c === 1) cycleNodes.add(next);
        else if (c === 0) {
          color.set(next, 1);
          stack.push([next, 0]);
        }
      } else {
        color.set(top[0], 2);
        stack.pop();
      }
    }
  }
  for (const node of [...cycleNodes].sort(compareText)) {
    addFinding('error', 'O2O_CYCLE', 'objects', `structural O2O cycle involving object "${node}"`);
  }

  // 4. Validate events, timestamps, attributes, and E2O relationships.
  const eventIds = new Set();
  let e2oLinks = 0;
  for (let i = 0; i < ocel.events.length; i++) {
    const e = ocel.events[i];
    const p = `events[${i}]`;
    if (!e || typeof e.id !== 'string' || !e.id) {
      addFinding('error', 'INVALID_EVENT_ID', p, 'event requires a non-empty string id');
      continue;
    }
    if (eventIds.has(e.id)) {
      addFinding('error', 'DUPLICATE_EVENT_ID', p, `duplicate event id "${e.id}"`);
      continue;
    }
    eventIds.add(e.id);
    if (!evTypeAttrs.has(e.type)) {
      addFinding('error', 'UNDECLARED_EVENT_TYPE', p + '.type', `eventType "${e.type}" is not declared`);
    }
    if (validIsoTime(e.time) === null) {
      addFinding('error', 'INVALID_EVENT_TIME', p + '.time', `invalid ISO timestamp "${e.time}"`);
    }
    const declaredAttrs = evTypeAttrs.get(e.type);
    for (let j = 0; j < (Array.isArray(e.attributes) ? e.attributes.length : 0); j++) {
      const a = e.attributes[j];
      if (a && typeof a.name === 'string' && declaredAttrs && !declaredAttrs.has(a.name)) {
        addFinding('warning', 'UNDECLARED_EVENT_ATTRIBUTE', `${p}.attributes[${j}]`,
          `attribute "${a.name}" not declared on eventType "${e.type}"`);
      }
    }
    const rels = Array.isArray(e.relationships) ? e.relationships : [];
    if (rels.length === 0) {
      addFinding('warning', 'EMPTY_EVENT_RELATIONSHIPS', p + '.relationships',
        `event "${e.id}" has zero E2O object relationships`);
    }
    for (let j = 0; j < rels.length; j++) {
      const r = rels[j];
      e2oLinks++;
      if (!r || typeof r.objectId !== 'string' || !objectIds.has(r.objectId)) {
        addFinding('error', 'ORPHAN_E2O_OBJECT', `${p}.relationships[${j}]`,
          `E2O target "${r?.objectId}" does not exist in objects`);
      } else {
        referencedObjects.add(r.objectId);
      }
    }
  }

  // 5. Isolated objects (declared in objects[] but referenced nowhere).
  const isolated = [...objectIds].filter(id => !referencedObjects.has(id)).sort(compareText);
  const notices = [];
  if (isolated.length > 0) {
    notices.push(entry('ISOLATED_OBJECTS', 'objects declared in OCEL log without any E2O or O2O relationship',
      { count: isolated.length, examples: isolated.slice(0, 5) }));
  }

  const errorFindings = findings.filter(f => f.severity === 'error');
  const warningFindings = findings.filter(f => f.severity === 'warning');
  const alerts = [];
  const byCode = new Map();
  for (const f of findings) {
    if (!byCode.has(f.code)) byCode.set(f.code, []);
    byCode.get(f.code).push(f);
  }
  for (const [code, list] of byCode) {
    alerts.push(entry(code, list[0].detail, { count: list.length, examples: list.slice(0, 5).map(x => x.path) }));
  }

  return {
    schema: OCEL2_AUDIT_SCHEMA,
    valid: errorFindings.length === 0,
    reviewRequired: alerts.length > 0,
    summary: {
      objectTypes: ocel.objectTypes.length,
      eventTypes: ocel.eventTypes.length,
      objects: ocel.objects.length,
      events: ocel.events.length,
      e2oLinks,
      o2oLinks,
      isolatedObjects: isolated.length,
      o2oCycles: cycleNodes.size,
      errors: errorFindings.length,
      warnings: warningFindings.length,
    },
    findings,
    alerts,
    notices,
    limits: [...OCEL2_LIMITS],
  };
}

module.exports = {
  exportOcel2,
  auditOcel2,
  OCEL2_AUDIT_SCHEMA,
  OCEL2_LIMITS,
};
