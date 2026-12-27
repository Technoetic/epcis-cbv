'use strict';

// Locally reviewed CBV 2.0 pairs and QUDT dimension vectors. See
// docs/cbv.md and scripts/verify-unit-table.py for the pinned inputs.
// A shared dimension is necessary but insufficient (e.g. energy/torque).
const { version, measurements } = require('./unit-table.json');
const { units, deprecatedCodes } = require('./unit-conversions.json');
const dimensions = new Map();
for (const { dimension, codes } of Object.values(measurements)) {
  for (const code of codes) {
    if (!dimensions.has(code)) dimensions.set(code, new Set());
    dimensions.get(code).add(dimension);
  }
}

function unitDecision(type, code) {
  const entry = Object.hasOwn(measurements, type) && measurements[type];
  if (!entry) return 'unverified';
  if (entry.codes.includes(code)) return 'matched';
  const known = dimensions.get(code);
  if (known && !known.has(entry.dimension)) return 'conflicts';
  return 'unverified';
}

// What is known about a code by itself. The unit audit, the conversions and the
// review of amounts all ask here, so that they cannot say different things.
const RETIRED = {
  D: { status: 'deprecated', words: 'deprecated' },
  X: { status: 'marked-for-deletion', words: 'marked for deletion' },
};
const retired = new Map(['D', 'X'].flatMap(key => deprecatedCodes[key].map(code => [code, key])));

function unitStatus(code) {
  if (Object.hasOwn(units, code)) return { status: 'active-reviewed', rec20Status: 'active' };
  const key = retired.get(code);
  if (key) return { status: RETIRED[key].status, rec20Status: key };
  return { status: 'unreviewed', rec20Status: null };
}

// The sentence about a code that should no longer be used, or null.
function retiredUnit(code) {
  const key = retired.get(code);
  return key ? `unit code ${code} is ${RETIRED[key].words} in UN/CEFACT Rec 20 (status ${key})` : null;
}

module.exports = { unitDecision, unitStatus, retiredUnit, version, reviewedUnits: Object.keys(units).length };
