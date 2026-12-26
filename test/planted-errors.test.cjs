'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ENGINE, FILES, KINDS, plant, allErrors, verify, LIST, plantModule, choose, testsFor, verifyModules } = require('../scripts/verify-planted.cjs');
const { conformanceCases } = require('../kits/full/epcis/assurance.cjs');

const root = path.resolve(__dirname, '..');

// Load the suite from a scratch copy so that this process keeps its own rules.
function suiteNotices(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-planted-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(root, ENGINE), dir, { recursive: true });
  const real = fs.realpathSync(dir);
  return error => {
    const file = path.join(dir, error.file);
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, error.source);
    try {
      for (const key of Object.keys(require.cache)) if (key.startsWith(real)) delete require.cache[key];
      const result = require(path.join(real, 'assurance.cjs')).runConformance();
      return !result.baseValid || result.passed !== result.cases;
    } finally {
      fs.writeFileSync(file, original);
    }
  };
}
const label = e => e.file + ':' + e.line + ' ' + e.kind + ' ' + e.from;

test('the conformance suite notices every rule that is renamed, disabled or changed in severity', t => {
  const notices = suiteNotices(t);
  const renamed = allErrors(['rename']);
  const reported = allErrors(['silence', 'severity'], ['cbv/review.cjs']).filter(e => /\b(?:issue|report)\(|conflict\)/.test(e.text));
  assert.ok(renamed.length >= 39 && reported.length >= 42);
  assert.deepEqual([...renamed, ...reported].filter(e => !notices(e)).map(label), []);
  // Every code has a named case, not just an accidental failure elsewhere.
  const covered = new Set(conformanceCases().map(c => c.expect.code));
  assert.deepEqual([...new Set(renamed.map(e => e.from))].filter(code => !covered.has(code)), []);
});

test('an error the suite cannot see is reported as unseen', t => {
  // Event ordering is outside the suite. If this counted as noticed, the
  // harness would be failing for some other reason.
  const order = allErrors(['bound'], ['profile.cjs']).filter(e => e.text.includes('a.eventID < b.eventID'));
  assert.equal(order.length, 4);
  const notices = suiteNotices(t);
  assert.ok(order.every(e => !notices(e)));
});

test('planting changes one place, skips comments and leaves the checkout alone', () => {
  const source = "// if (a === b) issue('Comment')\nif (a === b && c) issue('Real', x, 'text', !strict);\n";
  const errors = plant(source, 'x.cjs');
  assert.deepEqual(errors.map(e => [e.kind, e.line, e.from]).sort(), [
    ['compare', 2, '==='], ['logic', 2, '&&'], ['rename', 2, 'Real'], ['severity', 2, ', !strict)'], ['silence', 2, 'issue('],
  ]);
  for (const e of errors) assert.ok(e.source.startsWith(source.split('\n')[0]) && e.source !== source);
  const before = FILES.map(f => fs.readFileSync(path.join(root, ENGINE, f), 'utf8'));
  for (const kind of Object.keys(KINDS)) assert.ok(allErrors([kind]).length > 0, kind);
  assert.deepEqual(FILES.map(f => fs.readFileSync(path.join(root, ENGINE, f), 'utf8')), before);
});

test('the full run reports each planted error once and rejects unknown options', async () => {
  const result = await verify({ files: ['cbv/units.cjs'] });
  assert.equal(result.planted, allErrors(undefined, ['cbv/units.cjs']).length);
  assert.equal(result.caught, result.planted);
  assert.deepEqual(result.missed, []);
  const usage = spawnSync(process.execPath, [path.join(root, 'scripts/verify-planted.cjs'), '--kind', 'other'], { encoding: 'utf8' });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /Usage/);
});

test('errors for the other modules avoid text, close what they open and still compile', () => {
  const source = ["if (a === 1) return b(a);", "const say = 'a && b';", "throw new Error(a || b);", "if (!c) alerts.push(c);", ''].join('\n');
  const errors = plantModule(source, 'x.cjs');
  assert.deepEqual(errors.map(e => e.line + ' ' + e.kind).sort(), ['1 compare', '1 never', '1 result', '4 negate', '4 never', '4 report']);
  const made = kind => errors.find(e => e.kind === kind && e.line === 1).source.split('\n')[0];
  assert.equal(made('never'), 'if (false && (a === 1)) return b(a);');
  assert.equal(made('result'), 'if (a === 1) return null;');
  assert.equal(choose(errors, Infinity).length, errors.length);
});

test('the same sample is chosen again, also after lines are added elsewhere', () => {
  const file = 'kits/full/epcis/joins.cjs';
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const pick = text => choose(plantModule(text, file), 5).map(e => e.kind + e.text);
  const first = pick(source);
  assert.equal(first.length, 5);
  assert.deepEqual(pick(source), first);
  assert.deepEqual(pick("'use strict';\n\n" + source), first);
  assert.notDeepEqual(choose(plantModule(source, file), 5, 1).map(e => e.kind + e.text), first);
  const lines = choose(plantModule(source, file), 5).map(e => e.line);
  assert.equal(new Set(lines).size, lines.length);
});

test('every module in the list has tests that reach it', () => {
  for (const file of LIST.modules.filter(rel => fs.existsSync(path.join(root, rel)))) {
    const { near, far } = testsFor(file);
    assert.ok(near.length + far.length > 0, file);
    assert.ok(![...near, ...far].some(rel => /planted-errors|release|repository/.test(rel)), file);
  }
  assert.ok(testsFor('kits/full/epcis/joins.cjs').near.includes('test/joins.test.cjs'));
});

test('the module run counts caught and missed errors and fails below the share', async () => {
  const result = await verifyModules({ files: ['kits/full/epcis/joins.cjs'], sample: 2, workers: 2 });
  assert.equal(result.planted, 2);
  assert.equal(result.caught + result.missed.length, 2);
  assert.equal(result.ok, result.share >= LIST.minimumShare);
  await assert.rejects(verifyModules({ files: ['lib/none.cjs'] }), /absent lib\/none\.cjs/);
  const usage = args => spawnSync(process.execPath, [path.join(root, 'scripts/verify-planted.cjs'), ...args], { encoding: 'utf8' }).status;
  assert.deepEqual([usage(['--modules', '--kind', 'logic']), usage(['--sample', '2']), usage(['--modules', '--file', 'README.md'])], [1, 1, 1]);
});
