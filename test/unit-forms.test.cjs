'use strict';

// Expected values: NIST SP 811 (2008), appendix B, and the legal definitions of
// the inch (25.4 mm), the US gallon (231 cubic inches), the avoirdupois pound
// (0.45359237 kg) and the standard atmosphere (101 325 Pa). They are written
// here as decimal strings and are not read from the table under test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const cbv = path.join(root, 'kits/full/epcis/cbv');
const { canConvert, convertUnit, convertiblePeers, auditUnitCode } = require(path.join(cbv, 'unit-convert.cjs'));
const { unitDecision } = require(path.join(cbv, 'units.cjs'));
const table = require(path.join(cbv, 'unit-table.json'));
const conversions = require(path.join(cbv, 'unit-conversions.json'));
const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/epcis.cjs'), ...args],
  { encoding: 'utf8', timeout: 20000, cwd: os.tmpdir() });
const code = (fn, expected) => assert.throws(fn, e => e.code === expected, expected);

test('units of everyday trade convert by their legal definitions', () => {
  for (const [value, from, to, expected] of [
    [1, 'GLL', 'LTR', '3.785411784'], [231, 'GLL', 'MTQ', '0.874430122104'],
    [1, 'CMQ', 'MLT', '1'], [1, 'DMQ', 'LTR', '1'], [2.5, 'HLT', 'LTR', '250'],
    [1, 'ONZ', 'GRM', '28.349523125'], [16, 'ONZ', 'LBR', '1'],
    [1, 'STN', 'LBR', '2000'], [1, 'LTN', 'LBR', '2240'], [1, 'STN', 'KGM', '907.18474'],
    [1, 'LTN', 'KGM', '1016.0469088'], [750, 'MC', 'MGM', '0.75'],
    [1, 'INH', 'MMT', '25.4'], [1, 'FOT', 'INH', '12'], [1, 'FOT', 'CMT', '30.48'],
    [1013.25, 'A97', 'ATM', '1'], [1, 'ATM', 'KPA', '101.325'], [1, 'MBR', 'A97', '1'], [1, 'BAR', 'MBR', '1000'],
  ]) assert.equal(convertUnit(value, from, to).exactDecimal, expected, value + ' ' + from + ' -> ' + to);
  // The Rec 20 code HPA is a hectolitre of pure alcohol, not a hectopascal.
  code(() => convertUnit(1, 'HPA', 'PAL'), 'UNKNOWN_UNIT');
  code(() => convertUnit(1, 'GLL', 'KGM'), 'INCOMPATIBLE_DIMENSION');
});

test('the new codes are reviewed in both tables and accepted by the measurement check', () => {
  for (const [type, codes] of Object.entries({
    Volume: ['GLL', 'CMQ', 'DMQ', 'HLT'], Mass: ['ONZ', 'STN', 'LTN', 'MC'],
    Length: ['INH', 'FOT'], Altitude: ['INH', 'FOT'], Pressure: ['A97', 'MBR', 'ATM'],
  })) {
    for (const unit of codes) {
      assert.ok(table.measurements[type].codes.includes(unit), type + ' ' + unit);
      assert.ok(conversions.units[unit].measurements.includes(type), unit);
      assert.equal(unitDecision(type, unit), 'matched');
      assert.equal(auditUnitCode(unit).status, 'active-reviewed');
    }
  }
  const pairs = Object.values(table.measurements).flatMap(m => m.codes);
  assert.deepEqual([...new Set(pairs)].sort(), Object.keys(conversions.units).sort());
});

test('a temperature below absolute zero is refused, absolute zero itself is not', () => {
  assert.equal(convertUnit(-273.15, 'CEL', 'KEL').value, 0);
  assert.equal(convertUnit(-459.67, 'FAH', 'KEL').value, 0);
  assert.equal(convertUnit(0, 'KEL', 'CEL').value, -273.15);
  for (const [value, from, to] of [[-500, 'CEL', 'KEL'], [-273.16, 'CEL', 'FAH'], [-459.68, 'FAH', 'CEL'],
    [-0.01, 'KEL', 'CEL'], [-500, 'CEL', 'CEL']]) code(() => convertUnit(value, from, to), 'BELOW_ABSOLUTE_ZERO');
  // Negative amounts of other quantities stay possible: a correction, a gauge pressure.
  assert.equal(convertUnit(-5, 'KGM', 'GRM').value, -5000);
});

test('an amount that a double cannot hold is refused instead of becoming 0 or Infinity', () => {
  for (const [value, from, to] of [[1e308, 'TNE', 'KGM'], [-1e308, 'TNE', 'KGM'], [1e308, 'KGM', 'GRM'], [1e308, 'CEL', 'FAH'],
    [5e-324, 'GRM', 'KGM'], [1e-323, 'GRM', 'TNE'], [1e-320, 'MMT', 'KMT'],
    // The result would fit, but siValue would not.
    [1e308, 'TNE', 'TNE'], [5e-324, 'GRM', 'GRM']]) code(() => convertUnit(value, from, to), 'OUT_OF_RANGE');
  // Before it becomes 0 a result loses its digits: 3e-321 g would be 5e-324 kg.
  for (const [value, from, to] of [[3e-321, 'GRM', 'KGM'], [-3e-321, 'GRM', 'KGM'], [1e-306, 'GRM', 'KGM'], [1e-303, 'GRM', 'TNE'], [1e-306, 'GRM', 'GRM']]) {
    assert.throws(() => convertUnit(value, from, to), e => e.code === 'OUT_OF_RANGE' && / with digits lost$/.test(e.reason), value + ' ' + from + ' -> ' + to);
  }
  for (const [value, from, to, expected] of [[1e308, 'KGM', 'KGM', 1e308], [1e-304, 'GRM', 'KGM', 1e-307], [3e-321, 'KGM', 'KGM', 3e-321], [1e300, 'GRM', 'KGM', 1e297], [0, 'GRM', 'KGM', 0], [-0, 'GRM', 'KGM', 0],
    // A temperature may really be 0.
    [32, 'FAH', 'CEL', 0], [-273.15, 'CEL', 'KEL', 0], [0, 'CEL', 'CEL', 0]]) assert.equal(convertUnit(value, from, to).value, expected, value + ' ' + from + ' -> ' + to);
});

test('a count is not a percentage unless the caller says the value is a ratio', () => {
  for (const ratio of ['P1', '59', '61']) {
    code(() => convertUnit(5, 'C62', ratio), 'INCOMPATIBLE_MEASUREMENT');
    code(() => convertUnit(5, ratio, 'C62'), 'INCOMPATIBLE_MEASUREMENT');
    assert.equal(canConvert('C62', ratio), false);
    assert.equal(canConvert('C62', ratio, { measurement: 'Dimensionless' }), true);
  }
  assert.equal(convertUnit(0.05, 'C62', 'P1', { measurement: 'Dimensionless' }).value, 5);
  code(() => convertUnit(5, 'C62', 'P1', { measurement: 'Count' }), 'INCOMPATIBLE_MEASUREMENT');
  assert.equal(convertUnit(2, 'P1', '59').value, 20000);
  assert.deepEqual(convertiblePeers('C62'), []);
  assert.deepEqual(convertiblePeers('P1').includes('C62'), false);
  assert.equal(convertUnit(5, 'C62', 'C62').value, 5);
});

test('the command line refuses the same conversions with exit 2 and a reason', () => {
  const run = (...args) => {
    const r = cli('contracts', 'convertUnit', ...args);
    return { status: r.status, body: JSON.parse(r.stdout) };
  };
  assert.equal(run('--value', '1', '--from', 'GLL', '--to', 'LTR').body.value, 3.785411784);
  const cold = run('--value', '-500', '--from', 'CEL', '--to', 'KEL');
  assert.equal(cold.status, 2);
  assert.equal(cold.body.code, 'BELOW_ABSOLUTE_ZERO');
  assert.equal(run('--value', '5', '--from', 'C62', '--to', 'P1').status, 2);
  // JavaScript reads the first one as 0. Zero in any spelling stays zero.
  assert.deepEqual(run('--value', '1e-400', '--from', 'GRM', '--to', 'KGM'), { status: 2,
    body: { ok: false, code: 'OUT_OF_RANGE', reason: '1e-400 is too small to convert: it would be read as 0' } });
  assert.deepEqual(run('--value', '1e308', '--from', 'TNE', '--to', 'KGM').body.code, 'OUT_OF_RANGE');
  const zero = run('--value', '0e-400', '--from', 'GRM', '--to', 'KGM');
  assert.deepEqual([zero.status, zero.body.value], [0, 0]);
  for (const some of [['--from', 'GLL', '--to', 'LTR'], ['--value', '1', '--to', 'LTR'], ['--value', '1', '--from', 'GLL']]) {
    const r = cli('contracts', 'convertUnit', ...some);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /supply --value, --from and --to/);
  }
  assert.equal(run('--value', '0.05', '--from', 'C62', '--to', 'P1', '--measurement', 'Dimensionless').body.value, 5);
});

test('texts that state the size of the table are computed or match it', () => {
  const size = Object.keys(conversions.units).length;
  assert.match(convertUnit(1, 'KGM', 'GRM').limits[0], new RegExp('\\b' + size + ' reviewed'));
  assert.match(conversions.attribution.changes, new RegExp('\\b' + size + ' reviewed'));
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'scripts/verify-unit-table.py'), 'utf8'), /\b\d{3} reviewed/);
});
