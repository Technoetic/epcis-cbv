'use strict';

// Rules about the repository itself: the CI, the tests and what may be published.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { writtenChecks, compareLive } = require('../scripts/check-doc-parity.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const jobsOf = text => Object.fromEntries(text.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/)
  .map(part => [/^ {2}([\w-]+):/m.exec(part)[1], part]));

test('the one required check waits for every other job and accepts only success', () => {
  const jobs = jobsOf(read('.github/workflows/verify.yml'));
  const { 'all-passed': last, ...others } = jobs;
  assert.ok(Object.keys(others).length >= 3);
  assert.match(last, /\n    if: always\(\)\n/);
  const needs = /\n    needs: \[(.+)\]\n/.exec(last)[1].split(', ');
  assert.deepEqual(needs.sort(), Object.keys(others).sort());
  assert.match(last, /RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/);
  assert.match(last, /for result in \$RESULTS; do test "\$result" = success; done/);
  for (const [name, job] of Object.entries(others)) assert.doesNotMatch(job, /continue-on-error/, name);
});

test('the tests run on three systems with the lowest supported Node.js', () => {
  const { platforms } = jobsOf(read('.github/workflows/verify.yml'));
  for (const system of ['ubuntu', 'windows', 'macos']) assert.ok(platforms.includes(system + '-latest'));
  const lowest = require('../package.json').engines.node.replace('>=', '');
  assert.ok(platforms.includes('node: ["' + lowest + '", '), 'the lowest version of package.json is not tested');
});

test('a live PostgreSQL run that leaves out a written check fails', t => {
  const written = writtenChecks();
  assert.ok(written.length > 40 && new Set(written).size === written.length);
  const report = names => ({ profiles: ['full', 'lite'].map(profile => ({ profile, checks: names.filter(n => n.startsWith(profile)) })) });
  assert.deepEqual(compareLive(report(written)), { written: written.length, ran: written.length, notRun: [], unknown: [] });
  assert.deepEqual(compareLive(report(written.slice(1))).notRun, [written[0]]);
  assert.deepEqual(compareLive(report([...written, 'lite.99_new', written[0]])).unknown.sort(), ['lite.99_new', written[0]].sort());
  assert.deepEqual(compareLive({}).notRun, written);

  // The command the workflow runs, on a complete, a short and an empty report.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [names, status] of [[written, 0], [written.slice(1), 1], [[], 1]]) {
    const file = path.join(dir, names.length + '.json');
    fs.writeFileSync(file, JSON.stringify(report(names)));
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-doc-parity.cjs'), '--live', file], { encoding: 'utf8' });
    assert.equal(run.status, status, run.stderr);
    if (status) assert.ok(run.stderr.includes('written but did not run: ' + written[0]));
  }
});

const files = dir => fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(entry => path.relative(ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
  .filter(rel => !rel.includes('__pycache__'));

// The top-level blocks of a test file that make a temporary folder and never remove one. A function that
// returns the folder passes the duty on to every block that calls it.
function keepsFolders(source) {
  const blocks = source.split(/\n(?=[A-Za-z@])/);
  const removes = block => /\b(?:rmSync|rmtree|cleanup)\(/.test(block);
  const makers = ['mkdtempSync', 'mkdtemp'];
  for (const block of blocks) {
    const name = /^(?:async )?(?:function|def) (\w+)|^const (\w+) = (?:async )?(?:\(|\w+ =>)/.exec(block);
    if (name && /\bmkdtemp(?:Sync)?\(/.test(block) && !removes(block) && /\breturn\b/.test(block)) makers.push(name[1] || name[2]);
  }
  const makes = new RegExp('\\b(?:' + makers.join('|') + ')\\(');
  return blocks.filter(block => makes.test(block) && !removes(block) &&
    !makers.some(maker => new RegExp('^(?:async )?(?:function|def|const) ' + maker + '\\b').test(block))).map(block => block.split('\n')[0]);
}

test('every test removes the temporary folders it makes', () => {
  const kept = "test('a', () => {\n  const dir = fs.mkdtempSync('x');\n});\n";
  const removed = "test('b', t => {\n  const dir = fs.mkdtempSync('x');\n  t.after(() => fs.rmSync(dir));\n});\n";
  const helper = "function make() {\n  const dir = fs.mkdtempSync('x');\n  return dir;\n}\n";
  assert.deepEqual(keepsFolders(removed + kept), ["test('a', () => {"]);
  assert.deepEqual(keepsFolders(helper + "test('c', () => {\n  make();\n});\n"), ["test('c', () => {"]);
  assert.deepEqual(keepsFolders(helper + "test('d', () => {\n  const d = make();\n  fs.rmSync(d);\n});\n"), []);
  const tests = files('test').filter(rel => /\.(?:cjs|py)$/.test(rel) && rel !== 'test/repository.test.cjs');
  assert.ok(tests.length > 15);
  const found = [...tests.flatMap(rel => keepsFolders(read(rel)).map(block => rel + ': ' + block)),
    // This file has the samples above inside a test, so its own folders are looked at one by one.
    ...(read('test/repository.test.cjs').match(/= fs\.mkdtempSync\(path[^\n]*\n(?!  t\.after\(\(\) => fs\.rmSync)/g) || [])];
  assert.deepEqual(found, []);
});

// What gives away a person, a company or a computer. This finds the usual shapes, not every name.
const PRIVATE = [
  [/[A-Za-z]:[\\/]+Users[\\/]+\w|\/(?:home|Users)\/\w/, 'a local path'],
  [/[\w.+-]+@(?!(?:[\w-]+\.)*example\.(?:com|org|net)\b)(?:[\w-]+\.)+(?:com|net|org|io|dev|kr|de|eu|info)\b/, 'an e-mail address'],
  [/\(주\)|㈜|(?<!예시유통 )주식회사|\bCo\., ?Ltd\b|\bGmbH\b|\bCorp\./, 'a company name'],
  [/\bdid:(?!example:|key:|web:(?:[\w-]+\.)*example\.(?:com|org|net)\b|web:x\b)[a-z0-9]+:[\w.]/, 'a DID that is not an example'],
  [/\bdid:example:[\w-]*(?:electric|electronics|motors|industr|holdings|corp|group)/i, 'a DID with a company name'],
];
const privateIn = text => PRIVATE.filter(([pattern]) => pattern.test(text)).map(([, what]) => what);

test('tests and examples name no person, company or computer', () => {
  for (const [text, what] of [['C:\\\\Users\\\\someone\\\\x', 'a local path'], ['/home/someone/x', 'a local path'],
    ['someone@mail.co.kr', 'an e-mail address'], ['(주)어느회사', 'a company name'], ['did:web:shop.kr', 'a DID that is not an example'],
    ['did:example:any-electric#key-1', 'a DID with a company name']]) assert.deepEqual(privateIn(text), [what], text);
  for (const text of ['a@example.com', 'did:example:issuer#key-1', 'did:web:example.org', 'https://id.gs1.org/01/09520123456788',
    'postgresql://postgres@127.0.0.1:5432/x', '예시유통 주식회사']) assert.deepEqual(privateIn(text), [], text);
  // Licence texts of outside material keep their authors.
  const looked = ['test', 'kits/full/examples'].flatMap(files).filter(rel => rel !== 'test/repository.test.cjs' && !/\/LICEN[SC]E|\/README\.md$/.test(rel));
  assert.ok(looked.length > 30);
  assert.deepEqual(looked.flatMap(rel => privateIn(read(rel)).map(what => rel + ' has ' + what)), []);
});

test('every relative link and anchor in the documentation leads somewhere', () => {
  const { checkLinks, anchors } = require('../scripts/verify-docs.cjs');
  assert.deepEqual([...anchors('# 센서 `x` & 단위\n## A\n## A\n<a id="own"></a>\n```\n# no\n```\n')], ['센서-x--단위', 'a', 'a-1', 'own']);
  const page = () => '[a](LICENSE) [b](#here) [c](missing.md) [d](#gone) [e](https://example.com)\n<a id="here"></a>\n';
  const found = checkLinks(['README.md'], page);
  assert.deepEqual([found.checked, found.external, found.broken.map(b => b.link)], [4, 1, ['missing.md', '#gone']]);
  const { checked, broken } = checkLinks();
  assert.ok(checked > 100);
  assert.deepEqual(broken, []);
});

test('documented commands are read with the exit code that the text states', () => {
  const { extract, plan } = require('../scripts/verify-docs.cjs');
  const text = ['Run `node scripts/epcis.cjs demo` (종료 코드 `2`).', '```sh', 'node scripts/epcis.cjs a \\', '  --root "x y"   # 종료 코드 3', '# exit code 2',
    'node scripts/epcis.cjs b > out.json', 'node scripts/epcis.cjs c', '```', '<!-- verify-docs: skip needs your file -->', '```sh', 'node scripts/epcis.cjs d', '```',
    '```sh', 'node scripts/epcis.cjs e', '```', '```json', 'node no', '```'].join('\n');
  const found = extract(text);
  assert.deepEqual(found.map(c => [c.line, c.exit, c.skip]), [[1, 2, undefined], [3, 3, undefined], [6, 2, undefined], [7, 0, undefined],
    [11, 0, 'needs your file'], [14, 0, undefined]]);
  assert.deepEqual(plan(found[1]).args, ['scripts/epcis.cjs', 'a', '--root', 'x y']);
  assert.equal(plan(found[2]).out, 'out.json');
  assert.deepEqual(plan({ command: 'npm run epcis -- demo' }).args, ['scripts/epcis.cjs', 'demo']);
  assert.deepEqual(plan({ command: 'X=1 node "<plugin-root>/scripts/epcis.cjs" demo' }), { args: ['./scripts/epcis.cjs', 'demo'], out: null, env: { X: '1' } });
  assert.match(plan({ command: 'npm run nothing' }).broken, /no script nothing/);
  for (const command of ['git fetch', 'node scripts/epcis.cjs trace --root <URI>', 'node scripts/epcis.cjs query --db "$DB"', 'node a.cjs && node b.cjs']) {
    assert.ok(plan({ command }).skip, command);
  }
});

test('the documented commands run in a copy, and a wrong exit code is reported', async () => {
  const { checkCommands, main } = require('../scripts/verify-docs.cjs');
  const text = () => ['```sh', 'node -p 7 > made.cjs', 'node made.cjs', 'node made.cjs  # exit code 2', 'git fetch', '```'].join('\n');
  const results = await checkCommands(['page.md'], { text });
  assert.deepEqual(results.map(r => [r.line, r.exit, r.got, r.ok]), [[2, 0, 0, true], [3, 0, 0, true], [4, 2, 0, false], [5, 0, undefined, undefined]]);
  assert.match(results[3].skip, /not a command/);
  assert.equal(fs.existsSync(path.join(ROOT, 'made.cjs')), false);
  const { error } = console;
  console.error = () => {};
  try { assert.equal(await main(['no-such.md']), 1); } finally { console.error = error; }
});

test('every module is in a planted-error set or has a reason why not', () => {
  const { LIST, FILES, ENGINE } = require('../scripts/verify-planted.cjs');
  const known = [...FILES.map(file => ENGINE + file), ...LIST.modules, ...Object.keys(LIST.notCovered)];
  assert.equal(new Set(known).size, known.length, 'a module is listed twice');
  const modules = ['lib', 'kits/full/epcis'].flatMap(files).filter(rel => rel.endsWith('.cjs'));
  assert.deepEqual(modules.filter(rel => !known.includes(rel)), [], 'add them to scripts/planted-modules.json');
  for (const reason of Object.values({ ...LIST.notCovered, ...LIST.testsNotUsed })) assert.ok(reason.length > 20);
  for (const entry of LIST.equivalent) {
    assert.ok(['file', 'kind', 'from', 'text', 'reason'].every(key => typeof entry[key] === 'string' && entry[key]), JSON.stringify(entry));
  }
});

test('outside data is named in the third-party notices, and the security policy says how to report', () => {
  const notices = read('THIRD-PARTY-NOTICES.md');
  for (const rel of files('kits').filter(name => name.endsWith('.json') && read(name).includes('"attribution"'))) {
    assert.ok(notices.includes('(' + rel + ')'), rel);
  }
  assert.ok(notices.includes('https://creativecommons.org/licenses/by/4.0/'));
  const policy = read('SECURITY.md');
  for (const text of ['/security/advisories/new', '가장 최근 마이너 버전만', 'Only the latest minor version gets fixes']) assert.ok(policy.includes(text), text);
});
