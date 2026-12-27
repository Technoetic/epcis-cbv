#!/usr/bin/env node
'use strict';

// Run the commands that the documentation shows and compare the exit codes. Check every relative link and anchor.
// The commands run in temporary copies of the repository, never in the checkout, and several at the same time.
// A command waits for the earlier ones of its document that name the same file, because it may need what they wrote.
// A document whose commands name files of their own gets its own copy, so two documents can use the same file name.
// Every command that is not run is listed with the reason, one in a block for another shell too. In running text only
// `node scripts/...` and `npm ...` count as commands. The notes of older releases are checked for their links only.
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
  [/<\p{L}[^>]*>|\.\.\.|…|\s\[--|\w\|\w/u, 'a template with parts to fill in'],
  [/\s--(?:db|disposable|pg-bin|integration-python)\b|\bepcis\.cjs serve\b/, 'needs PostgreSQL'],
  [/\bscripts\/install(?:-host)?\.cjs\b/, 'installs into a host application'],
  [/\bverify-planted\.cjs\b|\bbenchmark-sensor\.cjs\b|\bnode --test\b|\btest\/\S+\.test\.cjs\b|\bverify-docs\.cjs\b/, 'a longer check with its own step'],
  [/\$\w|\$\(|&|;|<|>>|\d>|\s\|\s/, 'needs a shell'],
];
const pkg = require('../package.json');

const load = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
// Every document in the repository, so that one that is added later is not left out.
const markdown = (dir, deep) => !fs.existsSync(path.join(ROOT, dir)) ? [] : fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? deep && entry.name !== 'node_modules' ? markdown(path.posix.join(dir, entry.name), deep) : [] : entry.name.endsWith('.md') ? [path.posix.join(dir, entry.name)] : []);
const linkDocs = () => ['README.md', ...markdown('.').filter(doc => doc !== 'README.md'), ...['docs', 'skills', 'kits', 'test'].flatMap(dir => markdown(dir, true))];
const commandDocs = () => linkDocs().filter(doc => !doc.startsWith('docs/releases/'));

// Words of one command line, as sh reads them. Returns the words, the file that > writes to and the comment.
function split(line) {
  const words = [];
  let word = '', open = false, quote = '', comment = '', at = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && quote !== "'" && (quote ? /["\\$`]/ : /[^]/).test(line[i + 1] || '')) word += line[++i];
    else if (quote) { if (c === quote) quote = ''; else word += c; }
    else if (c === '"' || c === "'") { quote = c; open = true; }
    else if (c === '#' && !word && !open) { comment = line.slice(i); break; }
    else if (/\s/.test(c)) { if (word || open) words.push(word); word = ''; open = false; }
    else if (c === '>') { if (word || open) words.push(word); at = words.length; word = ''; open = false; }
    else word += c;
  }
  if (word || open) words.push(word);
  const out = at < 0 ? null : words.splice(at, 1)[0];
  return { words, out, comment };
}
const statedExit = text => { const m = /(?:종료 코드|exit code)\s*`?(\d)/i.exec(text || ''); return m && Number(m[1]); };

// The lines of a document with their numbers. The line that opens a block comes with its language, the one that
// closes it with null. A block may be marked with ~~~ or more than three signs, and stand in a quotation.
function* read(text) {
  let open = null;
  for (const [index, whole] of text.split('\n').entries()) {
    const line = whole.replace(/^\s*(?:>\s?)+/, '');
    const [, sign, language] = /^\s*(`{3,}|~{3,})\s*([^\s`{]*)[^`]*$/.exec(line) || [];
    if (sign && !open) { open = sign; yield [index + 1, line, language.toLowerCase() || 'text']; }
    else if (sign && !language && sign[0] === open[0] && sign.length >= open.length) { open = null; yield [index + 1, line, null]; }
    else yield [index + 1, open ? line : whole];
  }
}

function extract(text) {
  const found = [];
  let block = null, pending = null, note = '', skip = '';
  const push = command => found.push({ ...command, exit: statedExit(split(command.command).comment) ?? statedExit(note) ?? 0, ...(skip && { skip }) });
  for (const [index, line, language] of read(text)) {
    if (language !== undefined) {
      if (pending) push(pending); // the block ends with a backslash
      pending = null;
      block = language;
      note = '';
      if (block === null) skip = '';
      continue;
    }
    if (block === null) {
      // Between backticks a mark is only talked about.
      const [mark, reason] = /<!--\s*verify-docs\b(?::\s*skip\s+(?!-->)(.*?\S)\s*-->)?/.exec(line.replace(/`[^`]*`/g, '')) || [];
      if (line.trim()) skip = reason || '';
      if (mark && !reason) found.push({ line: index, command: line.trim(), exit: 0, broken: 'a mark that is not "skip" with a reason' });
      const inline = [...line.matchAll(/`((?:node scripts\/|npm (?:run|test))[^`]*)`/g)];
      for (const [, command] of inline) {
        found.push({ line: index, command, exit: (inline.length === 1 && statedExit(line)) || 0 });
      }
      continue;
    }
    if (!SHELLS.has(block)) {
      const [, command] = /^\s*(?:(?:PS)?[^\s>]*>\s*|\$\s+)?((?:node scripts[\\/]|npm (?:run|test)\b|npx |epcis ).*)/.exec(line) || [];
      if (command) found.push({ line: index, command: command.trim(), exit: 0, skip: skip || `a block of the kind "${block}"` });
      continue;
    }
    const part = line.trim().replace(/^\$ /, '');
    if (!pending && (!part || part.startsWith('#'))) { note = part; continue; }
    if (pending) pending.command += ' ' + part; else pending = { line: index, command: part };
    if (part.endsWith('\\')) { pending.command = pending.command.slice(0, -1).trim(); continue; }
    push(pending);
    pending = null;
    note = '';
  }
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
  const args = words.slice(1);
  // Each copy stands in a folder of its own, and ../ still belongs to it.
  if (written({ args, out }).some(file => path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || /^(?:~|\.\.\/\.\.(?:\/|$))/.test(path.posix.normalize(file)))) return { skip: 'writes outside of the copy' };
  return { args, out, env };
}

// The paths among the words of a command. `own` are the ones that the repository does not have, and every file that the
// command is told to write. Code after node -e or -p can use any file, so nothing is known about it (null).
const written = ({ args, out }) => [out, ...args.filter((word, i) => args[i - 1] === '--out' || word.startsWith('--out=')).map(word => word.replace(/^--out=/, ''))].filter(Boolean);
function paths({ args, out }) {
  if (/^-(?:e|p|pe|-eval|-print)$/.test(args[0])) return null;
  const words = args.map(word => word.replace(/^--[\w-]+=/, ''));
  const named = words.filter((word, i) => (/[./\\]/.test(word) || /^--(?:project|(?:[\w-]+-)?file)$/.test(args[i - 1])) && !/^--|:\/\/|^(?:urn|did):|^[\d.]+$/.test(word));
  const full = word => path.resolve(ROOT, word);
  const known = word => within(full(word), ROOT) && fs.existsSync(full(word));
  const made = written({ args, out });
  return { all: [...words, ...made].map(full), own: [...named.filter(word => !known(word)), ...made].map(full) };
}
const within = (file, dir) => file === dir || file.startsWith(dir + path.sep);
const meet = (some, others) => some.some(a => others.some(b => within(a, b) || within(b, a)));
// Whether two commands keep the order in which the document shows them.
const inOrder = (a, b) => !a || !b || meet(a.own, b.all) || meet(a.all, b.own);

function run(cwd, { args, out, env }, limit = TIMEOUT) {
  // Tokens and database settings of the caller do not belong in a documented example.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG|TOKEN|SECRET|PASSWORD/i.test(key)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const text = { stdout: [], stderr: [] };
    let late = false;
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', data => text[stream].push(data));
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
      // A process that the command started may live on and hold them open.
      for (const stream of ['stdout', 'stderr']) child[stream].destroy();
    }, limit);
    child.on('error', reject);
    child.on('close', status => {
      clearTimeout(timer);
      let end = late ? 'no end after ' + limit / 1000 + ' s' : status;
      try { if (out) fs.writeFileSync(path.join(cwd, out), Buffer.concat(text.stdout)); } catch (error) { end = 'no file ' + out + ' (' + error.code + ')'; }
      resolve({ status: end, stderr: Buffer.concat(text.stderr).toString('utf8') });
    });
  });
}

async function checkCommands(docs = commandDocs(), { workers = AT_ONCE, text = load } = {}) {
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
  for (const [index, line, language] of read(text)) {
    if (language !== undefined) fenced = language !== null;
    else if (!fenced) yield [index, line];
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

function checkLinks(docs = linkDocs(), text = load) {
  const broken = [];
  let checked = 0, external = 0;
  for (const doc of docs) {
    for (const [line, content] of prose(text(doc))) {
      const links = [...content.replace(/`[^`]*`/g, '').matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|(?:href|src|srcset)="([^"\s]+)"|^ {0,3}\[[^\]^][^\]]*\]:\s*<?([^\s>]+)/g)].map(m => m[1] || m[2] || m[3]);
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

module.exports = { extract, plan, split, paths, inOrder, run, checkCommands, checkLinks, anchors, main };
