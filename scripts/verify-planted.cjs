#!/usr/bin/env node
'use strict';

// Plant one error at a time in a scratch copy of the rules and see whether
// the checks notice. A check that passes on broken rules proves nothing
// about working ones. The checkout itself is never modified.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const ENGINE = 'kits/full/epcis/';
const FILES = ['cbv/review.cjs', 'cbv/fields.cjs', 'cbv/units.cjs', 'cbv/catalog.cjs',
  'validate.cjs', 'profile.cjs', 'history.cjs'];
// Fast and closest to the rules first. An error is caught by the first failure.
const TESTS = ['rule-boundaries', 'reader-boundaries', 'cbv-forms', 'digital-link-rules', 'standard-documents', 'cbv', 'epcis', 'v060', 'v090', 'v100', 'v080-hydra-via-align'];
const TIMEOUT = 60000; // more when the slowest clean check needs a quarter of it
let timeouts = 0;

// Each kind lists [pattern, replacement]. Patterns match the code style of
// this repository and skip comment lines; they are not a JavaScript parser.
const KINDS = {
  rename: [[/(?<=\b(?:issue|report)\('|\berror: '|\bid = error \|\| '|\? '|: ')[A-Z][A-Za-z]+(?=')/g, 'Mutated']],
  silence: [[/(?<!function )\b(?:issue|report)\(/g, '(() => {})('],
    [/(?<!function )\bcheck\((?!,)/g, 'check(true || ']],
  severity: [[/, !strict\)/g, ', strict)'], [/, !conflict\)/g, ', conflict)'], [/(?<=\b(?:issue|report)\('.*), true\)/g, ', false)']],
  compare: [[/ === /g, ' !== '], [/ !== /g, ' === ']],
  logic: [[/ && /g, ' || '], [/ \|\| /g, ' && ']],
  bound: [[/ < /g, ' <= '], [/ > /g, ' >= '], [/ <= /g, ' < '], [/ >= /g, ' > ']],
  negate: [[/\bif \(!/g, 'if (']],
};
// Vocabulary group names look like rule codes but are not reported as such.
const NOT_CODES = new Set(['BizStep', 'Disp', 'BTT', 'SDT', 'ER', 'MeasurementType', 'SensorAlertType', 'Comp',
  'ObjectEvent', 'AggregationEvent', 'AssociationEvent', 'TransactionEvent', 'TransformationEvent']);

function plant(source, file, kinds = Object.keys(KINDS), table = KINDS) {
  const errors = [];
  let offset = 0;
  source.split('\n').forEach((text, index) => {
    if (!/^\s*(?:\/\/|const \{.*require\()/.test(text)) {
      for (const kind of kinds) {
        for (const [pattern, to] of table[kind]) {
          for (const m of text.matchAll(pattern)) {
            if (kind === 'rename' && NOT_CODES.has(m[0])) continue;
            const at = offset + m.index;
            errors.push({ file, line: index + 1, column: m.index + 1, kind, from: m[0].trim(), to: to.trim(),
              text: text.trim(), source: source.slice(0, at) + to + source.slice(at + m[0].length) });
          }
        }
      }
    }
    offset += text.length + 1;
  });
  return errors;
}

function allErrors(kinds, files = FILES) {
  return files.flatMap(file => plant(fs.readFileSync(path.join(ROOT, ENGINE, file), 'utf8'), file, kinds));
}

// Resolves to 'passed', 'failed' or 'timeout'.
function run(cwd, args, limit = TIMEOUT) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: 'ignore' });
    // A planted error may loop forever. Not finishing counts as noticed, and
    // is counted apart because a very slow machine looks the same.
    let expired = false;
    const timer = setTimeout(() => { expired = true; timeouts++; child.kill('SIGKILL'); }, limit);
    child.on('error', reject);
    child.on('exit', status => { clearTimeout(timer); resolve(expired ? 'timeout' : status === 0 ? 'passed' : 'failed'); });
  });
}

const SUITE = "const r = require('./" + ENGINE + "assurance.cjs').runConformance();" +
  'process.exit(r.baseValid && r.passed === r.cases ? 0 : 1);';

// Before anything is planted, not finishing says nothing about the checks.
const tooSlow = (name, limit) => `Time limit: ${name} did not finish within ${limit / 1000} s, before any error was planted. ` +
  'No check failed. The computer is too slow or too busy at the moment, or this file never ends: run it alone.';

async function verify({ kinds, files, workers = Math.max(1, Math.min(8, os.availableParallelism())), progress, start = run } = {}) {
  const errors = allErrors(kinds, files);
  timeouts = 0;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-planted-'));
  try {
    let next = 0, done = 0, slowest = 0, limit = 10 * TIMEOUT, clean;
    await Promise.all(Array.from({ length: Math.min(workers, errors.length) }, async (_, w) => {
      const dir = path.join(scratch, String(w));
      for (const part of ['kits', 'lib', 'scripts', 'test', 'package.json']) {
        fs.cpSync(path.join(ROOT, part), path.join(dir, part), { recursive: true });
      }
      const passes = async (name, args) => {
        const begin = Date.now();
        const result = await start(dir, args, limit);
        slowest = Math.max(slowest, Date.now() - begin);
        if (result === 'timeout' && !next) throw new Error(tooSlow(name, limit));
        return result === 'passed';
      };
      const suite = () => passes('the conformance suite', ['-e', SUITE]);
      const tests = async () => {
        for (const name of TESTS) if (!await passes('test/' + name + '.test.cjs', ['test/' + name + '.test.cjs'])) return name;
        return null;
      };
      // Without a clean start every error would look caught. The other workers wait for it, because its time is
      // the measure for an error that never ends.
      if (w === 0) {
        clean = (async () => {
          const failed = await suite() ? await tests() : 'conformance suite';
          if (failed) throw new Error('The checks fail before any error is planted: ' + failed);
          limit = Math.max(TIMEOUT, 4 * slowest);
        })();
      }
      await clean;
      while (next < errors.length) {
        const error = errors[next++];
        const target = path.join(dir, ENGINE, error.file);
        const original = fs.readFileSync(target);
        fs.writeFileSync(target, error.source);
        error.suite = !await suite();
        error.caughtBy = error.suite ? 'conformance' : await tests();
        fs.writeFileSync(target, original);
        progress?.(++done, errors.length);
      }
    }));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const byKind = {};
  for (const e of errors) {
    const row = byKind[e.kind] ||= { planted: 0, conformance: 0, tests: 0, missed: 0 };
    row.planted++;
    row[e.suite ? 'conformance' : e.caughtBy ? 'tests' : 'missed']++;
  }
  const missed = errors.filter(e => !e.caughtBy).map(({ source, suite, caughtBy, ...e }) => e);
  return {
    schema: 'epcis/planted-errors/1.0',
    planted: errors.length,
    caught: errors.length - missed.length,
    byKind,
    timeouts,
    missed,
    limits: ['One change per run, from the listed kinds and files only. A clean result does not show that a rule is right, only that these changes would be noticed.'],
  };
}

// The second set: errors in the other modules. Not every one is expected to be caught, so this
// reports the share, lists the missed ones and fails only below the share in planted-modules.json.
const LIST = require('./planted-modules.json');
const MODULE_KINDS = {
  check: [KINDS.silence[1]],
  report: [[/\b(?:alerts|notices|warnings|reasons|errors|findings|problems|issues|missing|conflicts|un[a-z]+[A-Z]\w*)\.push\(/g, '(() => {})(']],
  compare: KINDS.compare,
  logic: KINDS.logic,
  bound: KINDS.bound,
  negate: KINDS.negate,
  never: [[/\bif \((?=.)/g, 'if (false && (']], // closed again in plantModule
  result: [[/\breturn (?!null;|undefined;|\{|\(|\[)[^;{]+;/g, 'return null;']],
};
const digest = text => createHash('sha256').update(text).digest('hex');

function inString(text, end) {
  let quote = '';
  for (let i = 0; i < end; i++) {
    if (quote) { if (text[i] === '\\') i++; else if (text[i] === quote) quote = ''; }
    else if (/['"`]/.test(text[i])) quote = text[i];
  }
  return quote !== '';
}

// The position after the bracket that closes the one before at, or -1 if that is on another line.
function closing(text, at) {
  let depth = 1;
  for (; at < text.length && text[at] !== '\n'; at++) {
    if (text[at] === '(') depth++;
    else if (text[at] === ')' && --depth === 0) return at + 1;
  }
  return -1;
}

function compiles(source) {
  try { return Boolean(new vm.Script('(function () {' + source.replace(/^#!.*/, '') + '\n})')); } catch { return false; }
}

function plantModule(source, file) {
  const lines = source.split('\n');
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1);
  return plant(source, file, Object.keys(MODULE_KINDS), MODULE_KINDS).flatMap(error => {
    const line = lines[error.line - 1];
    // Messages, and text that only a person reads, are not logic.
    if (/^\s*\*|\blimits\b|\bthrow new\b/.test(line) || inString(line, error.column - 1)) return [];
    if (error.kind === 'never') {
      const at = starts[error.line - 1] + error.column - 1 + MODULE_KINDS.never[0][1].length;
      const end = closing(error.source, at);
      if (end < 0) return [];
      error.source = error.source.slice(0, end) + ')' + error.source.slice(end);
    }
    return [error];
  });
}

// The same errors are chosen every time. They depend on the changed line and not on its position, so that
// editing one function does not choose other errors in the rest of the file.
function choose(errors, sample, seed = LIST.seed) {
  const seen = {}, lines = new Set(), chosen = [];
  const ranked = errors.map(error => {
    const id = [error.file, error.kind, error.from, error.text].join('\n');
    seen[id] = (seen[id] || 0) + 1;
    return { error, rank: digest(seed + '\n' + id + '\n' + seen[id]) };
  }).sort((a, b) => (a.rank < b.rank ? -1 : 1));
  for (const { error } of ranked) {
    if (chosen.length >= sample) break;
    if ((sample !== Infinity && lines.has(error.line)) || !compiles(error.source)) continue;
    lines.add(error.line);
    chosen.push(error);
  }
  return chosen;
}

// The files of this repository that a file names: the modules it loads and the commands it starts.
const named = new Map();
function filesIn(rel) {
  if (!named.has(rel)) {
    const names = [...fs.readFileSync(path.join(ROOT, rel), 'utf8').matchAll(/'([\w./-]+\.cjs)'/g)].map(m => m[1]);
    const files = names.flatMap(name => (name.startsWith('.') ? [path.posix.join(path.posix.dirname(rel), name)] : [name, ENGINE + name]));
    named.set(rel, [...new Set(files)].filter(file => fs.existsSync(path.join(ROOT, file))));
  }
  return named.get(rel);
}

// Test files that can reach a module. near: those with the fewest files in between, mostly the ones that load it
// themselves. far: all others, for example those that start the command line.
function testsFor(module) {
  const found = new Map();
  for (const name of fs.readdirSync(path.join(ROOT, 'test'))) {
    if (!name.endsWith('.test.cjs') || Object.hasOwn(LIST.testsNotUsed, name.replace('.test.cjs', ''))) continue;
    let files = ['test/' + name], steps = 0;
    const seen = new Set(files);
    while (files.length && !files.includes(module)) {
      steps++;
      files = files.flatMap(filesIn).filter(file => !seen.has(file) && seen.add(file));
    }
    if (files.length) found.set(steps, [...(found.get(steps) || []), 'test/' + name]);
  }
  const [near = [], ...far] = [...found].sort(([a], [b]) => a - b).map(([, tests]) => tests);
  return { near, far: far.flat() };
}

// Several test files in one process, because starting Node.js takes longer than most of them. The first
// failure ends the run. Returns the name of the failed test, or null when all pass.
const LOAD = "for (const file of process.argv.slice(1)) require(require('node:path').resolve(file));";
const NO_END = 'no end';
function firstFailure(cwd, files, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test-reporter=tap', '-e', LOAD, ...files], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
    let failed = null, rest = '';
    const timer = setTimeout(() => { failed ??= NO_END; timeouts++; child.kill('SIGKILL'); }, limit);
    child.stdout.setEncoding('utf8').on('data', data => {
      rest += data;
      const m = /^ *not ok \d+ - (.*)$/m.exec(rest);
      if (m && !failed) { failed = m[1]; child.kill('SIGKILL'); }
      rest = rest.slice(rest.lastIndexOf('\n') + 1);
    });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(timer); resolve(failed ?? (status === 0 ? null : 'exit ' + status)); });
  });
}

async function verifyModules({ files = LIST.modules, sample = LIST.sample, allTests = false, workers = Math.max(1, Math.min(8, os.availableParallelism())), progress,
  start = firstFailure } = {}) {
  const steps = allTests ? ['near', 'far'] : ['near'];
  const absent = files.filter(file => !fs.existsSync(path.join(ROOT, file)));
  const used = new Set();
  const isEquivalent = error => LIST.equivalent.find((entry, i) => ['file', 'kind', 'from', 'text'].every(key => entry[key] === error[key]) && used.add(i));
  const modules = files.filter(file => !absent.includes(file)).map(file => {
    const all = plantModule(fs.readFileSync(path.join(ROOT, file), 'utf8'), file);
    const same = all.filter(isEquivalent);
    return { file, possible: all.length, equivalent: same.length, tests: testsFor(file), errors: choose(all.filter(e => !same.includes(e)), sample) };
  });
  const jobs = modules.flatMap(({ errors, tests }) => errors.map(error => ({ error, tests })));
  if (!jobs.length) throw new Error('No error to plant: ' + (absent.length ? 'absent ' + absent.join(', ') : 'nothing matches'));
  timeouts = 0;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-planted-'));
  try {
    const copies = Array.from({ length: Math.min(workers, jobs.length) }, (_, w) => {
      const dir = path.join(scratch, String(w));
      fs.cpSync(ROOT, dir, { recursive: true, filter: from => !/[\\/](?:\.git|node_modules)$/.test(from) });
      return dir;
    });
    // Without a clean start every error would look caught. The time of each file is the measure for an error
    // that never ends. All workers stop before the copies are removed.
    const waiting = [...new Set(jobs.flatMap(({ tests }) => steps.flatMap(step => tests[step])))], time = {};
    let broken = null;
    await Promise.all(copies.map(async dir => {
      while (waiting.length && !broken) {
        const file = waiting.shift(), begin = Date.now(), failed = await start(dir, [file], 10 * TIMEOUT);
        time[file] = Date.now() - begin;
        if (failed) broken ??= failed === NO_END ? tooSlow(file, 10 * TIMEOUT) : `The tests fail before any error is planted: ${file}: ${failed}`;
      }
    }));
    if (broken) throw new Error(broken);
    let next = 0, done = 0;
    await Promise.all(copies.map(async dir => {
      while (next < jobs.length) {
        const { error, tests } = jobs[next++];
        const target = path.join(dir, error.file);
        const original = fs.readFileSync(target);
        fs.writeFileSync(target, error.source);
        for (const step of steps) {
          if (!error.caughtBy && tests[step].length) error.caughtBy = await start(dir, tests[step], tests[step].reduce((sum, file) => sum + 4 * time[file], 10000));
        }
        fs.writeFileSync(target, original);
        progress?.(++done, jobs.length);
      }
    }));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const rows = modules.map(({ file, possible, equivalent, errors }) => ({ file, possible, equivalent, planted: errors.length,
    caught: errors.filter(e => e.caughtBy).length }));
  const caught = rows.reduce((sum, row) => sum + row.caught, 0);
  const share = Number((caught / jobs.length).toFixed(3));
  return {
    schema: 'epcis/planted-modules/1.0',
    ok: share >= LIST.minimumShare,
    seed: LIST.seed,
    tests: allTests ? 'all' : 'closest',
    planted: jobs.length,
    caught,
    share,
    minimumShare: LIST.minimumShare,
    timeouts,
    modules: rows,
    absent,
    missed: jobs.filter(({ error }) => !error.caughtBy).map(({ error: { source, caughtBy, ...error } }) => error),
    unusedEquivalents: files === LIST.modules ? LIST.equivalent.filter((_, i) => !used.has(i)) : [],
    limits: ['A sample of one-place changes. The share says how many of these the tests noticed, not how many defects they would find.',
      ...(allTests ? [] : ['Only the test files closest to each module were run. Another one may notice what is listed as missed: --all-tests.']),
      'A missed change can be one that alters nothing. It is counted as missed until planted-modules.json gives a reason why it is equivalent.'],
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const opts = {};
  const modules = args[0] === '--modules' && Boolean(args.shift());
  if (modules && args.includes('--all-tests')) opts.allTests = Boolean(args.splice(args.indexOf('--all-tests'), 1));
  const names = { '--file': 'files', '--workers': 'workers', ...(modules ? { '--sample': 'sample' } : { '--kind': 'kinds' }) };
  for (let i = 0; i < args.length; i += 2) {
    const key = names[args[i]];
    const value = args[i + 1];
    const valid = key === 'kinds' ? Object.hasOwn(KINDS, value) : key === 'files' ? (modules ? LIST.modules : FILES).includes(value) :
      key === 'sample' && value === 'all' || /^[1-9]\d?$/.test(value);
    if (!key || !valid) {
      console.error('Usage: node scripts/verify-planted.cjs [--kind ' + Object.keys(KINDS).join('|') + '] [--file ' +
        FILES.join('|') + '] [--workers N]\n       node scripts/verify-planted.cjs --modules [--sample N|all] [--file ' +
        'a path in scripts/planted-modules.json] [--all-tests] [--workers N]');
      process.exit(1);
    }
    if (key === 'workers') opts.workers = Number(value);
    else if (key === 'sample') opts.sample = value === 'all' ? Infinity : Number(value);
    else if (!(opts[key] ||= []).includes(value)) opts[key].push(value);
  }
  if (process.stderr.isTTY) opts.progress = (n, total) => process.stderr.write('\r' + n + '/' + total);
  (modules ? verifyModules : verify)(opts).then(result => {
    console.log(JSON.stringify(result, null, 2));
    if (modules ? !result.ok : result.missed.length) process.exitCode = 2;
  }).catch(e => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { KINDS, FILES, ENGINE, plant, allErrors, run, verify, MODULE_KINDS, LIST, plantModule, choose, testsFor, verifyModules };
