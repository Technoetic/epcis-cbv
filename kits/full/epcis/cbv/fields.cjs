'use strict';

const { check, classify } = require('../profile.cjs');
const { envelope, validateEvent } = require('../validate.cjs');

// Visit vocabulary fields only. Attributes like source, eventID, deviceID,
// uom, action, transaction IDs and extension values have different semantics.
function walk(event, path, visit) {
  function field(obj, key, group, base = path) {
    if (obj && typeof obj === 'object' && Object.hasOwn(obj, key)) {
      visit(obj, key, group, base + '.' + key);
    }
  }
  const each = (arr, fn) => { if (Array.isArray(arr)) arr.forEach(fn); };
  field(event, 'bizStep', 'BizStep');
  field(event, 'disposition', 'Disp');
  for (const op of ['set', 'unset']) {
    const values = event?.persistentDisposition?.[op];
    each(values, (_, i) => visit(values, i, 'Disp', path + '.persistentDisposition.' + op + '[' + i + ']'));
  }
  for (const key of ['bizTransactionList', 'sourceList', 'destinationList']) {
    each(event?.[key], (v, i) => field(v, 'type', key === 'bizTransactionList' ? 'BTT' : 'SDT', path + '.' + key + '[' + i + ']'));
  }
  field(event?.errorDeclaration, 'reason', 'ER', path + '.errorDeclaration');
  each(event?.sensorElementList, (element, i) => {
    each(element?.sensorReport, (r, j) => {
      const root = path + '.sensorElementList[' + i + '].sensorReport[' + j + ']';
      field(r, 'type', 'MeasurementType', root);
      field(r, 'exception', 'SensorAlertType', root);
      field(r, 'component', 'Comp', root);
    });
  });
}

// Explicit conversion is separate from validation. In particular the typed
// legacy URN can be looked up even where the EPCIS JSON binding rejects it.
function normalize(doc, to) {
  check(['compact', 'web'].includes(to), 'to', 'expected compact or web');
  const copy = structuredClone(doc);
  const { events, ext } = envelope(copy, true);
  events.forEach((event, i) => {
    const base = 'eventList[' + i + ']';
    walk(event, base, (obj, key, group, path) => {
      const { entry, form, error, expanded } = classify(group, obj[key], ext);
      check(!error, path, error || 'unrecognized term', error);
      // The event hash keeps an address below gs1.org as it is written. In
      // another spelling the event would get another ID.
      if (form === 'web' && obj[key] !== entry.web) return;
      if (entry) obj[key] = to === 'compact' ? entry.term : entry.web;
      else if (expanded && to === 'web') obj[key] = expanded;
    });
    validateEvent(event, ext, base);
  });
  return copy;
}

module.exports = { walk, classify, normalize };
