#!/usr/bin/env node
'use strict';

// Run the commands that the documentation shows and compare the exit codes. Check every relative link and anchor.
// The commands run in temporary copies of the repository, never in the checkout, and several at the same time.
// A command waits for the earlier ones of its document that name the same file, because it may need what they wrote.
// A document whose commands name files of their own gets its own copy, so two documents can use the same file name.
// Every command that is not run is listed with the reason.
//
// The expected exit code is 0. Another one is stated in a comment at the end of the command or on the line above it:
//   node scripts/epcis.cjs hash --file other.json   # 종료 코드 2          (or: exit code 2)
// A block that cannot run here, for example because it uses the reader's own file, is marked on the line before it:
//   <!-- verify-docs: skip needs your own events -->
// A mark without a reason, or with another word, is reported as wrong.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const TIMEOUT = 90000;
const AT_ONCE = 4; // a GitHub runner has 4 CPUs
const SHELLS = new Set(['sh', 'bash', 'shell', 'console']);
const PLACES = { '<plugin-root>': '.', '<target-root>': '../target' };
const NOT_RUN = [
  [/<[A-Za-z][^>]*>|\.\.\.|…|\s\[--|\w\|\w/, 'a template with parts to fill in'],
  [/\s--(?:db|disposable|pg-bin|integration-python)\b|\bepcis\.cjs serve\b/, 'needs PostgreSQL'],
  [/\bscripts\/install(?:-host)?\.cjs\b/, 'installs into a host application'],
  [/\bverify-planted\.cjs\b|\bbenchmark-sensor\.cjs\b|\bnode --test\b|\btest\/\S+\.test\.cjs\b|\bverify-docs\.cjs\b/, 'a longer check with its own step'],
  [/\$\w|\$\(|&&|;|<<|\s\|\s/, 'needs a shell'],
];
const pkg = require('../package.json');

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const markdown = dir => fs.readdirSync(path.join(ROOT, dir)).filter(name => name.endsWith('.md')).map(name => path.posix.join(dir, name));
const skills = () => fs.readdirSync(path.join(ROOT, 'skills')).map(name => 'skills/' + name + '/SKILL.md');
const commandDocs = () => ['README.md', 'CONTRIBUTING.md', ...markdown('docs'), ...skills()];
const linkDocs = () => [...markdown('.'), ...markdown('docs'), ...markdown('docs/releases'), ...skills()];

// Words of one command line. Returns the words, the file that > writes to and the comment.
function split(line) {
  const words = [];
  let word = '', open = false, quote = '', comment = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = ''; else word += c; }
    else if (c === '"' || c === "'") { quote = c; open = true; }
    else if (c === '#' && !word && !open) { comment = line.slice(i); break; }
    else if (/\s/.test(c)) { if (word || open) words.push(word); word = ''; open = false; }
    else word += c;
  }
  if (word || open) words.push(word);
  const at = words.indexOf('>');
  return { words: at < 0 ? words : words.slice(0, at), out: at < 0 ? null : words[at + 1], comment };
}
const statedExit = text => { const m = /(?:종료 코드|exit code)\s*`?(\d)/i.exec(text || ''); return m && Number(m[1]); };

function extract(text) {
  const found = [];
  let block = null, pending = null, note = '', skip = '';
  text.split('\n').forEach((line, index) => {
    const fence = /^\s*```(\w*)/.exec(line);
    if (fence) { block = block === null ? fence[1] || 'text' : null; note = ''; if (block === null) skip = ''; return; }
    if (block === null) {
      // Between backticks a mark is only talked about.
      const [mark, reason] = /<!--\s*verify-docs\b(?::\s*skip\s+(?!-->)(.*?\S)\s*-->)?/.exec(line.replace(/`[^`]*`/g, '')) || [];
      if (line.trim()) skip = reason || '';
      if (mark && !reason) found.push({ line: index + 1, command: line.trim(), exit: 0, broken: 'a mark that is not "skip" with a reason' });
      const inline = [...line.matchAll(/`((?:node scripts\/|npm (?:run|test))[^`]*)`/g)];
      for (const [, command] of inline) {
        found.push({ line: index + 1, command, exit: (inline.length === 1 && statedExit(line)) || 0 });
      }
      return;
    }
    if (!SHELLS.has(block)) return;
    const part = line.trim().replace(/^\$ /, '');
    if (!pending && (!part || part.startsWith('#'))) { note = part; return; }
    if (pending) pending.command += ' ' + part; else pending = { line: index + 1, command: part };
    if (part.endsWith('\\')) { pending.command = pending.command.slice(0, -1).trim(); return; }
    found.push({ ...pending, exit: statedExit(split(pending.command).comment) ?? statedExit(note) ?? 0, ...(skip && { skip }) });
    pending = null;
    note = '';
  });
  return found;
}

// The arguments for node, or the reason why the command is not run.
function plan({ command, skip, broken }) {
  if (broken) return { broken };
  if (skip) return { skip };
  let text = command;
  for (const [from, to] of Object.entries(PLACES)) text = text.replaceAll(from, to);
  const { words, out, comment } = split(text);
  if (comment) text = text.slice(0, text.length - comment.length).trim();
  const env = {};
  while (/^[A-Z_]+=/.test(words[0] || '')) { const [name] = words[0].split('=', 1); env[name] = words.shift().slice(name.length + 1); }
  if (words[0] === 'npm') {
    const args = words.slice(1).filter(word => word !== '--silent');
    const script = args[0] === 'test' ? 'test' : args[0] === 'run' ? args.splice(0, 1) && args[0] : null;
    if (!pkg.scripts[script]) return script ? { broken: 'package.json has no script ' + script } : { skip: 'not a command of this repository' };
    const rest = args.slice(1);
    if (rest[0] === '--') rest.shift();
    words.splice(0, words.length, ...pkg.scripts[script].split(' '), ...rest);
    text = words.join(' ');
  }
  if (words[0] === 'epcis') words.splice(0, 1, 'node', pkg.bin.epcis);
  // A shell reads nothing inside single quotes, and between double quotes only what starts with $.
  const bare = text.replace(/'[^']*'|"([^"]*)"/g, (all, inside = '') => inside.replace(/[^$\w(]/g, ' '));
  for (const [pattern, reason] of NOT_RUN) if (pattern.test(reason === 'needs a shell' ? bare : text)) return { skip: reason };
  if (words[0] !== 'node') return { skip: 'not a command of this repository' };
  return { args: words.slice(1), out, env };
}

// The paths among the words of a command. `own` are the ones that the repository does not have, and every file that the
// command is told to write. Code after node -e or -p can use any file, so nothing is known about it (null).
function paths({ args, out }) {
  if (/^-(?:e|p|pe|-eval|-print)$/.test(args[0])) return null;
  const words = args.map(word => word.replace(/^--[\w-]+=/, ''));
  const written = [out, ...words.filter((word, i) => args[i - 1] === '--out' || args[i].startsWith('--out='))].filter(Boolean);
  const named = words.filter(word => /[./\\]/.test(word) && !/^--|:\/\/|^(?:urn|did):|^[\d.]+$/.test(word));
  const full = word => path.resolve(ROOT, word);
  const known = word => within(full(word), ROOT) && fs.existsSync(full(word));
  return { all: [...words, ...written].map(full), own: [...named.filter(word => !known(word)), ...written].map(full) };
}
const within = (file, dir) => file === dir || file.startsWith(dir + path.sep);
const meet = (some, others) => some.some(a => others.some(b => within(a, b) || within(b, a)));
// Whether two commands keep the order in which the document shows them.
const inOrder = (a, b) => !a || !b || meet(a.own, b.all) || meet(a.all, b.own);

function run(cwd, { args, out, env }) {
  // Tokens and database settings of the caller do not belong in a documented example.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG|TOKEN|SECRET|PASSWORD/i.test(key)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const text = { stdout: [], stderr: [] };
    let late = false;
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', data => text[stream].push(data));
    const timer = setTimeout(() => { late = true; child.kill('SIGKILL'); }, TIMEOUT);
    child.on('error', reject);
    child.on('close', status => {
      clearTimeout(timer);
      if (out) fs.writeFileSync(path.join(cwd, out), Buffer.concat(text.stdout));
      resolve({ status: late ? 'no end after ' + TIMEOUT / 1000 + ' s' : status, stderr: Buffer.concat(text.stderr).toString('utf8') });
    });
  });
}

async function checkCommands(docs = commandDocs(), { workers = AT_ONCE, text = read } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-docs-'));
  let free = workers;
  const queue = [];
  // The command with the longest row behind it goes first. Otherwise that row would be left over at the end.
  const slot = async (row, work) => {
    if (free) free--; else await new Promise(go => queue.push({ row, go }));
    try { return await work(); } finally { if (queue.length) queue.sort((a, b) => b.row - a.row).shift().go(); else free++; }
  };
  const copies = {};
  const copy = name => copies[name] ||= (async () => {
    const cwd = path.join(base, name, 'repo');
    await fs.promises.cp(ROOT, cwd, { recursive: true, filter: from => !/[\\/](?:\.git|node_modules)$/.test(from) });
    return cwd;
  })();
  const check = async (command, p, cwd) => {
    const project = p.args[p.args.indexOf('--project') + 1];
    if (/^\.\.\/[\w-]+$/.test(project)) fs.mkdirSync(path.join(cwd, project), { recursive: true });
    const { status, stderr } = await run(cwd, p);
    return { ...command, ok: status === command.exit, got: status, ...(status !== command.exit && { stderr: stderr.trim().slice(0, 300) }) };
  };
  const start = (doc, n) => {
    const commands = extract(text(doc)).map(({ broken, ...command }) => ({ command: { doc, ...command }, plan: plan({ ...command, broken }) }));
    const running = commands.filter(c => c.plan.args);
    running.forEach((c, i) => {
      c.paths = paths(c.plan);
      c.before = running.slice(0, i).filter(earlier => inOrder(earlier.paths, c.paths));
      c.row = 0;
    });
    for (const c of running.toReversed()) for (const earlier of c.before) earlier.row = Math.max(earlier.row, c.row + 1);
    const name = running.some(c => !c.paths || c.paths.own.length) ? String(n) : 'shared';
    return commands.map(({ command, plan: p }, i) => {
      if (!p.args) return { ...command, ...(p.skip ? { skip: p.skip } : { ok: false, got: p.broken }) };
      const { before, row } = commands[i];
      return commands[i].end = Promise.all(before.map(earlier => earlier.end)).then(() => copy(name)).then(cwd => slot(row, () => check(command, p, cwd)));
    });
  };
  try {
    // Every command has ended before the copies are removed, also when one of them could not be started.
    const ends = await Promise.allSettled(docs.flatMap(start));
    const failed = ends.find(end => end.status === 'rejected');
    if (failed) throw failed.reason;
    return ends.map(end => end.value);
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// The anchor GitHub gives a heading.
const slug = heading => heading.replace(/<[^>]+>/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase()
  .replace(/[^\p{L}\p{N}\p{M}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
function* prose(text) {
  let fenced = false;
  for (const [index, line] of text.split('\n').entries()) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (!fenced) yield [index + 1, line];
  }
}
function anchors(text) {
  const found = new Set(), seen = {};
  for (const [, line] of prose(text)) {
    for (const m of line.matchAll(/<a (?:name|id)="([^"]+)"/g)) found.add(m[1]);
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
    if (!heading) continue;
    const name = slug(heading[1]);
    found.add(seen[name] ? name + '-' + seen[name] : name);
    seen[name] = (seen[name] || 0) + 1;
  }
  return found;
}

function checkLinks(docs = linkDocs(), text = read) {
  const broken = [];
  let checked = 0, external = 0;
  for (const doc of docs) {
    for (const [line, content] of prose(text(doc))) {
      const links = [...content.replace(/`[^`]*`/g, '').matchAll(/\]\(<?([^)\s>]+)>?\)|(?:href|src|srcset)="([^"\s]+)"/g)].map(m => m[1] || m[2]);
      for (const link of links) {
        if (/^(?:https?:|mailto:)/.test(link)) { external++; continue; }
        checked++;
        const [file, anchor] = link.split('#').map(decodeURIComponent);
        const target = file ? path.posix.join(path.posix.dirname(doc), file) : doc;
        if (target.startsWith('..') || !fs.existsSync(path.join(ROOT, target))) broken.push({ doc, line, link, problem: 'no such file' });
        else if (anchor && target.endsWith('.md') && !anchors(text(target)).has(anchor)) broken.push({ doc, line, link, problem: 'no such heading or anchor' });
      }
    }
  }
  return { checked, external, broken };
}

async function main(args) {
  const known = new Set(linkDocs());
  const linksOnly = args.includes('--links');
  const json = args.includes('--json');
  const docs = args.filter(arg => !arg.startsWith('--')).map(arg => arg.replace(/\\/g, '/'));
  if (args.some(arg => arg.startsWith('--') && !['--links', '--json'].includes(arg)) || docs.some(doc => !known.has(doc))) {
    console.error('Usage: node scripts/verify-docs.cjs [--links] [--json] [README.md docs/epcis.md ...]');
    return 1;
  }
  const links = checkLinks(docs.length ? docs : undefined);
  const commands = linksOnly ? [] : await checkCommands(docs.length ? docs : undefined);
  const ran = commands.filter(c => c.ok !== undefined);
  const wrong = ran.filter(c => !c.ok);
  if (json) console.log(JSON.stringify({ schema: 'epcis/docs-check/1.0', commands, links }, null, 2));
  else {
    for (const c of commands.filter(x => x.skip)) console.log(`not run  ${c.doc}:${c.line}  ${c.skip}: ${c.command}`);
    for (const c of wrong) console.log(`WRONG    ${c.doc}:${c.line}  stated ${c.exit}, got ${c.got}: ${c.command}${c.stderr ? '\n         ' + c.stderr : ''}`);
    for (const b of links.broken) console.log(`BROKEN   ${b.doc}:${b.line}  ${b.link}: ${b.problem}`);
    if (!linksOnly) console.log(`Commands: ${ran.length} ran, ${wrong.length} wrong, ${commands.length - ran.length} not run`);
    console.log(`Links: ${links.checked} relative ones checked, ${links.broken.length} broken. ${links.external} to other sites are not checked.`);
  }
  if (wrong.length || links.broken.length) return 2;
  return (linksOnly ? links.checked : ran.length) ? 0 : 3;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { extract, plan, split, paths, inOrder, checkCommands, checkLinks, anchors, main };
