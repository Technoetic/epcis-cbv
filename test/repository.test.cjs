'use strict';

// Rules about the repository itself: the CI, the tests and what may be published.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { writtenChecks, compareLive } = require('../scripts/check-doc-parity.cjs');
const { readJob } = require('../scripts/release.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const jobsOf = text => Object.fromEntries(text.split('\njobs:\n')[1].split(/\n(?=  [\w-]+:\n)/)
  .map(part => [/^ {2}([\w-]+):/m.exec(part)[1], part]));

// The job all-passed is compared as a whole, because one more word can make it always green.
function requiredCheck(written) {
  const text = written.replace(/\r\n/g, '\n');
  // defaults or env of the workflow would reach into every job.
  const top = [...text.matchAll(/^([^\s#][^:\r\n]*)/gm)].map(m => m[1]);
  assert.deepEqual(top.filter(key => !['name', 'run-name', 'on', 'permissions', 'concurrency', 'jobs'].includes(key)), [], 'keys of the workflow');
  // jobsOf passes over a job whose key is written in another way.
  for (const line of text.split('\njobs:\n')[1].split('\n')) assert.ok(!/^ {0,2}[^ #]/.test(line) || /^ {2}[\w-]+:$/.test(line), line);
  const { 'all-passed': last, ...others } = jobsOf(text);
  assert.ok(last && Object.keys(others).length >= 3);
  // The values without the comments behind them.
  const plain = keys => Object.fromEntries(Object.entries(keys).map(([key, value]) => [key, value.replace(/(?:^|[ \t]+)#.*$/gm, '')]));
  const { steps, ...keys } = readJob(text, 'all-passed');
  const { needs, 'timeout-minutes': minutes, 'runs-on': system, ...rest } = plain(keys);
  assert.deepEqual(rest, { name: 'all-passed', if: 'always()' });
  assert.deepEqual(/^\[(.+)\]$/.exec(needs)[1].split(', ').sort(), Object.keys(others).sort());
  assert.match(minutes, /^\d+$/);
  assert.match(system, /^ubuntu-[\w.-]+$/);
  assert.equal(steps.length, 1);
  const { name, ...step } = plain(steps[0]);
  assert.ok(name);
  assert.deepEqual(step, { env: "\nRESULTS: ${{ join(needs.*.result, ' ') }}",
    run: '|\necho "Results: $RESULTS"\ntest -n "$RESULTS"\nfor result in $RESULTS; do test "$result" = success; done' });
  for (const [key, job] of Object.entries(others)) assert.doesNotMatch(job, /continue-on-error/, key);
}

test('the one required check waits for every other job and accepts only success', () => {
  requiredCheck(read('.github/workflows/verify.yml'));
  // GitHub knows the check by its name only, so no other job may have it.
  const dir = path.join(ROOT, '.github/workflows');
  const named = fs.readdirSync(dir).flatMap(file => fs.readFileSync(path.join(dir, file), 'utf8').match(/^(?: {2}| {4}name: *["']?)all-passed\b/gm) || []);
  assert.deepEqual(named, ['  all-passed', '    name: all-passed']);
  // The commands behind npm test and npm run parity.
  const { scripts } = require('../package.json');
  assert.deepEqual([scripts.test, scripts.parity], ['node --test', 'node scripts/check-doc-parity.cjs']);
});

test('a required check that is always green is noticed, and a comment or a newer runner is not', () => {
  const written = read('.github/workflows/verify.yml'), at = written.indexOf('\n  all-passed:\n');
  // Without the comments of the last job, so that one more comment there does not hide the places below.
  const text = written.slice(0, at) + written.slice(at).replace(/[ \t]+#.*$/gm, '');
  // In the last job only. A value that may change (runner, timeout, names) is not named here.
  const change = (from, to) => {
    assert.equal(text.slice(at).split(from).length, 2, from);
    return text.slice(0, at) + text.slice(at).replace(from, () => to);
  };
  const loop = 'for result in $RESULTS; do test "$result" = success; done\n', name = '    name: all-passed\n';
  const step = /^ {6}- name: .*\n/m.exec(text.slice(at))[0], env = "          RESULTS: ${{ join(needs.*.result, ' ') }}\n";
  const broken = {
    '|| true': change(loop, loop.trimEnd() + ' || true\n'),
    '|| true on the next line': change(loop, loop.trimEnd() + ' \\\n            || true\n'),
    'exit 0 after the loop': change(loop, loop + '          exit 0\n'),
    'exit 0 before the loop': change(loop, 'exit 0\n          ' + loop),
    'the lines folded into one echo': change('        run: |\n', '        run: >\n'),
    'the job may fail': change(name, name + '    continue-on-error: true\n'),
    'the step may fail': change(step, step + '        continue-on-error: true\n'),
    'the step is skipped': change(step, step + '        if: false\n'),
    'another shell': change(step, step + '        shell: "true {0}"\n'),
    'another shell for the job': change(name, name + '    defaults:\n      run:\n        shell: "true {0}"\n'),
    'another shell for the workflow': text.replace('\njobs:\n', '\n"defaults":\n  run:\n    shell: "true {0}"\n\njobs:\n'),
    'other results': change(env, '          RESULTS: success\n'),
    'one more variable': change(env, env + '          BASH_ENV: other.sh\n'),
    'a step before it': change(step, '      - run: echo "RESULTS=success" >> "$GITHUB_ENV"\n' + step),
    'skipped when a job fails': change('    if: always()\n', ''),
    'another name': change(name, '    name: passed\n'),
    'a job that is not waited for': text.slice(0, at) + text.slice(at).replace(/needs: \[[\w-]+, /, 'needs: ['),
    'a new job that is not waited for': text.slice(0, at) + '\n  lint: # new\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' + text.slice(at),
    'another job may fail': text.replace('\n  platforms:\n', '\n  platforms:\n    continue-on-error: true\n'),
  };
  for (const [why, changed] of Object.entries(broken)) {
    assert.notEqual(changed, text, why);
    assert.throws(() => requiredCheck(changed), { code: 'ERR_ASSERTION' }, why);
  }
  // A line break that only YAML knows ends the comment before it.
  for (const end of ['\r', '\x85', '\u2028', '\u2029']) {
    assert.throws(() => requiredCheck(change(name, `${name}    # why${end}    continue-on-error: true\n`)), /a line ends with/);
  }
  const behind = part => change(part, part.trimEnd() + ' # why\n');
  for (const part of [name, env, loop, '    if: always()\n', '        env:\n', '        run: |\n', step]) requiredCheck(behind(part));
  for (const fine of [text.replace(/\n/g, '\r\n'), change(env, '          # why\n\n' + env), change(loop, '# why\n          ' + loop),
    text.slice(0, at) + text.slice(at).replace(/runs-on: .*/, 'runs-on: ubuntu-28.04 # newer'), text.slice(0, at) + text.slice(at).replace(/timeout-minutes: .*/, 'timeout-minutes: 11 # slow'),
    change(step, '      - name: Look at every job\n')]) requiredCheck(fine);
});

test('CI runs the checks exactly as written, and no step can be skipped or ignored', () => {
  const text = read('.github/workflows/verify.yml');
  assert.doesNotMatch(text, /^(?:env|defaults):/m);
  // Either of these would check the code of main in place of the change.
  for (const other of [/^[^#\n]*pull_request_target/m, /^(?:[^#\n]*[\s{,])?["']?(?:ref|repository)["']? *:/m]) assert.doesNotMatch(text, other);
  const jobs = Object.fromEntries(Object.keys(jobsOf(text)).map(name => [name, readJob(text, name)]));
  for (const [name, { steps, ...job }] of Object.entries(jobs)) {
    assert.ok(steps.length, name);
    for (const key of ['defaults', 'env']) assert.ok(!Object.hasOwn(job, key), `${name}: ${key}`);
    if (name !== 'all-passed') assert.ok(!Object.hasOwn(job, 'if'), name);
    // Not among the known keys: if, continue-on-error, shell, working-directory.
    for (const step of steps) assert.deepEqual(Object.keys(step).filter(key => !['name', 'uses', 'with', 'env', 'run'].includes(key)), [], `${name}: ${step.name}`);
  }
  const has = (name, run) => assert.equal(jobs[name].steps.filter(step => step.run === run).length, 1, `${name}: ${run}`);
  has('unit-and-parity', 'npm test');
  has('unit-and-parity', 'npm run parity');
  has('unit-and-parity', 'python3 -m unittest discover -s test -v');
  for (const kit of ['full', 'lite']) has('unit-and-parity', `node scripts/epcis.cjs check --project kits/${kit} --profile ${kit} --fail-on-finding`);
  has('planted-sample', 'node scripts/verify-planted.cjs --modules');
  has('documented-commands', 'node scripts/verify-docs.cjs');
  const newest = /\n +node: \["[\d.]+", "(\d+)"\]/.exec(jobsOf(text).platforms)[1];
  assert.ok(jobsOf(text)['documented-commands'].includes(`node-version: "${newest}"\n`));
  has('platforms', 'npm test');
  has('platforms', 'python -m unittest discover -s test -v');
  // The last two steps of the live job: all scenarios run, and their report is compared with the written ones.
  const [live, compare] = jobs['postgres-17-live'].steps.slice(-2);
  assert.match(live.run, /^\|\nnode scripts\/verify-postgres\.cjs \\\n(?:--[^\n;&|<>]+ \\\n)+--json > "\$RUNNER_TEMP\/live\.json"$/);
  assert.match(live.run, /\n--profile both \\\n/);
  assert.equal(compare.run, 'node scripts/check-doc-parity.cjs --live "$RUNNER_TEMP/live.json"');
});

test('the tests run on three systems with the lowest supported Node.js', () => {
  const { platforms } = jobsOf(read('.github/workflows/verify.yml'));
  for (const system of ['ubuntu-latest', 'windows-latest', 'macos-15-intel']) assert.ok(platforms.includes(system), system);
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
  // Quotes keep these from the shell, so no shell is needed.
  assert.deepEqual(plan({ command: 'node -e "a({ b: 1 }); c(\'x\')" \'$d; e\'' }).args, ['-e', "a({ b: 1 }); c('x')", '$d; e']);
  for (const command of ['git fetch', 'node scripts/epcis.cjs trace --root <URI>', 'node scripts/epcis.cjs query --db "$DB"', 'node a.cjs && node b.cjs',
    'node a.cjs --file "$FILE"', 'node a.cjs --file "$(ls)"', 'node a.cjs "b"; node c.cjs']) {
    assert.ok(plan({ command }).skip, command);
  }
});

test('every command of a document is either read or named with a reason', () => {
  const { extract, plan, split, paths, inOrder, checkLinks } = require('../scripts/verify-docs.cjs');
  const lines = (...text) => extract(text.join('\n')).map(c => [c.line, plan(c).args ? 'runs' : plan(c).skip]);
  // Blocks that are written in another way.
  for (const [open, close] of [['``` sh', '```'], ['~~~sh', '~~~'], ['````sh', '````'], ['```SH', '```'], ['  ```sh title="x"', '  ```']]) assert.deepEqual(lines(open, 'node a.cjs', close, 'node b.cjs'), [[2, 'runs']], open);
  assert.deepEqual(lines('> ```sh', '> node a.cjs > b.txt', '> ```'), [[2, 'runs']]);
  assert.deepEqual(lines('````md', '```sh', 'an example', '```', '````', '```sh', 'node a.cjs', '```'), [[7, 'runs']]);
  assert.deepEqual(lines('```sh', 'node a.cjs \\', '```', '```sh', 'node b.cjs', '```'), [[2, 'runs'], [5, 'runs']]);
  // Blocks for another shell or for none.
  for (const [language, line, kind] of [['powershell', 'node scripts/a.cjs | Out-File b', 'powershell'], ['', 'node scripts/a.cjs', 'text'], ['bat', 'C:\\x> npm run epcis', 'bat'], ['ps1', 'PS> node scripts\\a.cjs', 'ps1']]) {
    assert.deepEqual(lines('```' + language, line, '```'), [[2, `a block of the kind "${kind}"`]], line);
  }
  assert.deepEqual(lines('```text', 'Run node scripts/a.cjs again', 'node: not found', '```'), []);
  // The words are those that sh makes of the line.
  assert.deepEqual(split(String.raw`node a "{\"b\": 1}" 'c\d' e\ f >out.txt g`), { words: ['node', 'a', '{"b": 1}', 'c\\d', 'e f', 'g'], out: 'out.txt', comment: '' });
  for (const [command, reason] of [['node a.cjs < b.txt', /shell/], ['node a.cjs 2> b.txt', /shell/], ['node a.cjs >> b.txt', /shell/], ['node a.cjs &', /shell/], ['node a.cjs <이름>', /template/],
    ['node a.cjs > /tmp/b.txt', /outside/], ['node a.cjs --out ../../b.txt', /outside/], ['node a.cjs --out=C:/b.txt', /outside/]]) assert.match(plan({ command }).skip || '', reason, command);
  assert.ok(plan({ command: 'node a.cjs "1 < 2 & 3" --out ../b.txt' }).args);
  // A folder without a dot in its name is one that the command before may have made.
  assert.ok(inOrder(...['scaffold --project app', 'check --project app'].map(command => paths(plan({ command: 'node scripts/epcis.cjs ' + command })))));
  const links = ['[a](no.md "title")', "[b]( no.md 'title' )", '[c][d]', '[d]: no.md', '~~~', '[e](no.md)', '~~~', '[f](README.md "title")'].join('\n');
  assert.deepEqual(checkLinks(['README.md'], () => links).broken.map(b => b.line), [1, 2, 4]);
});

test('a command that does not end is stopped, also when a process it started goes on', async () => {
  const { run } = require('../scripts/verify-docs.cjs');
  // The second process keeps the output open. The first one ends at once, or waits for it.
  // It is detached, because Windows ends the others together with the process that started them.
  const first = (limit, end) => `const second = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${limit + 22000})'], { stdio: 'inherit', detached: true, windowsHide: true }); console.error('started'); ${end}`;
  await Promise.all(['second.unref()', ''].map(async end => {
    let started = false;
    // A busy computer may need more than 3 s for the first one alone, and then the first try shows nothing.
    for (const limit of [3000, 15000]) {
      const start = performance.now(), { status, stderr } = await run(ROOT, { args: ['-e', first(limit, end)], out: null, env: {} }, limit);
      assert.equal(status, `no end after ${limit / 1000} s`);
      assert.ok(performance.now() - start < limit + 17000, 'did not wait for the second process');
      if ((started = stderr.includes('started'))) break;
    }
    assert.ok(started, 'the second process was started');
  }));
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

test('a command waits only for the earlier ones that name the same file', () => {
  const { plan, paths, inOrder } = require('../scripts/verify-docs.cjs');
  const together = (a, b) => !inOrder(...[a, b].map(command => paths(plan({ command: 'node scripts/epcis.cjs ' + command }))));
  const r7 = '--file kits/full/examples/epcis/r7.json';
  for (const [a, b] of [['demo', 'demo'], [`hash ${r7}`, `validate ${r7}`], [`trace ${r7} --root https://example.com/1`, 'trace --root https://example.com/1'],
    [`hash ${r7} > a.json`, `hash ${r7} > b.json`], ['convert --value 0.5', 'convert --value 0.5'], ['demo --out a.html', 'cbv demo --out b.html']]) {
    assert.ok(together(a, b), a + ' and ' + b);
  }
  for (const [a, b] of [[`hash ${r7} > a.json`, 'hash --file a.json'], ['demo --out a.html', 'show ./a.html'], ['demo --out=page', 'show page'],
    ['secret --out ../keys/one.txt', 'check --project ../keys'], ['demo --out kits/full/new.html', 'check --project kits/full'], ['demo > a.html', 'check --project .'],
    ['demo > README.md', 'show README.md'], ['show mine.json', 'show mine.json']]) {
    assert.ok(!together(a, b), a + ' and ' + b);
    assert.ok(!together(b, a), b + ' and ' + a);
  }
  // Nobody can see which files such code uses.
  assert.equal(paths(plan({ command: 'node -e "x()"' })), null);
  assert.ok(inOrder(null, paths(plan({ command: 'node scripts/epcis.cjs demo' }))));
});

test('the documentation check tells right from wrong, on a small repository of its own', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-docs-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (rel, ...lines) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), lines.join('\n') + '\n');
  };
  for (const rel of ['docs/releases', 'skills']) fs.mkdirSync(path.join(dir, rel), { recursive: true });
  for (const rel of ['package.json', 'scripts/verify-docs.cjs']) write(rel, read(rel));
  // Prints a program that ends with the given code, but not at once.
  write('scripts/make.cjs', "setTimeout(() => console.log('process.exitCode = ' + process.argv[2]), 300);");
  // Ends well only when the other one runs at the same time.
  write('scripts/meet.cjs', "const fs = require('node:fs'), [mine, other] = process.argv.slice(2), end = Date.now() + 60000;", "fs.writeFileSync(mine, '');",
    'const look = () => { if (fs.existsSync(other)) return; if (Date.now() > end) process.exit(1); setTimeout(look, 20); };', 'look();');
  // Ends with 1 when more than four of them run.
  write('scripts/count.cjs', "const fs = require('node:fs'), mine = 'running-' + process.pid;", "fs.writeFileSync(mine, '');",
    "setTimeout(() => { process.exitCode = fs.readdirSync('.').filter(n => n.startsWith('running-')).length > 4 ? 1 : 0; fs.rmSync(mine); }, 300);");
  const check = () => {
    const run = spawnSync(process.execPath, [path.join(dir, 'scripts/verify-docs.cjs')], { encoding: 'utf8' });
    return { status: run.status, lines: run.stdout.trim().split('\n'), stderr: run.stderr };
  };
  const sh = (...lines) => ['```sh', ...lines, '```'];
  const same = code => sh(`node scripts/make.cjs ${code} > same.cjs`, `node same.cjs   # exit code ${code}`);

  // Two blocks that use the same file name, and commands that need no order.
  write('README.md', '[a](docs/a.md)', ...same(3), ...same(4));
  write('CONTRIBUTING.md', ...sh('node scripts/meet.cjs one two', 'node scripts/meet.cjs two one', ...Array(5).fill('node scripts/count.cjs')));
  write('docs/a.md', '<!-- verify-docs: skip needs your own file -->', '', ...sh('node yours.cjs'));
  assert.deepEqual(check(), { status: 0, stderr: '', lines: ['not run  docs/a.md:4  needs your own file: node yours.cjs',
    'Commands: 11 ran, 0 wrong, 1 not run', 'Links: 1 relative ones checked, 0 broken. 0 to other sites are not checked.'] });

  // Everything that must be noticed, in the order of the documents. Only another document writes same.cjs.
  write('README.md', '[a](docs/b.md)', ...sh('node scripts/make.cjs 0 > same.cjs   # exit code 2'));
  write('CONTRIBUTING.md', ...sh('node missing.cjs'), ...sh('node scripts/make.cjs 0 > no/such/folder.txt'));
  write('docs/a.md', '<!-- verify-docs: skip -->', ...sh('node same.cjs'));
  // Documents in places that the list does not name.
  for (const rel of ['docs/more/later.md', 'kits/small/README.md', 'docs/releases/v0.md']) write(rel, ...sh('node missing.cjs'));
  const { status, lines } = check();
  assert.equal(status, 2);
  assert.deepEqual(lines.filter(line => /^(?:WRONG|BROKEN|Commands:|Links:)/.test(line)), [
    'WRONG    README.md:3  stated 2, got 0: node scripts/make.cjs 0 > same.cjs   # exit code 2',
    'WRONG    CONTRIBUTING.md:2  stated 0, got 1: node missing.cjs',
    'WRONG    CONTRIBUTING.md:5  stated 0, got no file no/such/folder.txt (ENOENT): node scripts/make.cjs 0 > no/such/folder.txt',
    'WRONG    docs/a.md:1  stated 0, got a mark that is not "skip" with a reason: <!-- verify-docs: skip -->',
    'WRONG    docs/a.md:3  stated 0, got 1: node same.cjs', 'WRONG    docs/more/later.md:2  stated 0, got 1: node missing.cjs',
    'WRONG    kits/small/README.md:2  stated 0, got 1: node missing.cjs', 'BROKEN   README.md:1  docs/b.md: no such file',
    'Commands: 7 ran, 7 wrong, 0 not run', 'Links: 1 relative ones checked, 1 broken. 0 to other sites are not checked.']);

  // Nothing ran, so nothing is confirmed.
  for (const rel of ['README.md', 'CONTRIBUTING.md', 'docs/a.md', 'docs/more/later.md', 'kits/small/README.md']) write(rel, '# Nothing');
  assert.equal(check().status, 3);
});

test('a mark that skips a block needs a reason', () => {
  const { extract } = require('../scripts/verify-docs.cjs');
  const read = mark => extract([mark, '```sh', 'node a.cjs', '```'].join('\n')).map(c => c.broken ? 'wrong' : c.skip || 'runs');
  assert.deepEqual(read('<!-- verify-docs: skip needs your file -->'), ['needs your file']);
  assert.deepEqual(read('<!--verify-docs:skip needs your file-->'), ['needs your file']);
  for (const mark of ['<!-- verify-docs: skip -->', '<!-- verify-docs: skip   -->', '<!-- verify-docs: later -->', '<!-- verify-docs -->', '<!-- verify-docs: skip needs']) {
    assert.deepEqual(read(mark), ['wrong', 'runs'], mark);
  }
  for (const text of ['Write `<!-- verify-docs: skip -->`.', '<!-- another comment -->']) assert.deepEqual(read(text), ['runs'], text);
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
