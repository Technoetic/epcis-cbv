'use strict';

// The controls that are judged from configuration files and program code.
// Settings are read as name and value (the last one wins, as in PostgreSQL),
// pg_hba records by position and YAML by its section, not as words in a text.

const path = require('node:path');
const { YES, NO, envPairs, findPasswords, hits, isPgConf, isTestSettings, lineOf, readConf, readHba, readHbaLine, readYaml, stripHashComments } = require('./config.cjs');
const { parameterProblem } = require('./rules-sql.cjs');

const under = (entry, ...path) => path.every((p, i) => entry.path[entry.path.length - path.length + i] === p);
const cut = (s) => s.replace(/\s+/g, ' ').trim().slice(0, 140);
const some = (list) => list.slice(0, 5).join(', ') + (list.length > 5 ? ` and ${list.length - 5} more` : '');
const EXPORTER = /postgres(?:ql)?[_-]exporter/i;

// The files that an include line of postgresql.conf reads; none when they are
// not part of the project. An absolute path is looked for by its end, and next to
// the file that names it (conf.d stands there on Debian).
function includeTargets(files, from, { name, value }) {
  const { join, dirname, basename } = path.posix;
  const target = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const absolute = /^(?:[A-Za-z]:)?\//.test(target);
  const near = join(dirname(from), absolute ? basename(target) : target);
  const end = target.replace(/^[A-Za-z]:/, '');
  const pick = (of) => {
    const exact = absolute ? files.filter((f) => `/${of(f)}`.endsWith(end)) : [];
    return exact.length ? exact : files.filter((f) => of(f) === near);
  };
  if (name !== 'include_dir') return pick((f) => f.path).slice(0, 1);
  // PostgreSQL reads the *.conf files of the folder in the order of their names.
  const inside = pick((f) => dirname(f.path));
  const folder = inside.length ? dirname(inside[0].path) : null;
  return inside.filter((f) => dirname(f.path) === folder && f.path.endsWith('.conf') && !basename(f.path).startsWith('.'))
    .sort((a, b) => (basename(a.path) < basename(b.path) ? -1 : 1));
}

// The settings of one postgresql.conf with its includes, in the order in which the
// server reads them.
function followIncludes(files, root, gaps) {
  const read = new Set();
  const expand = (f, depth) => {
    read.add(f.path);
    return readConf(f.text).flatMap((e) => {
      if (!/^include(?:_dir|_if_exists)?$/.test(e.name)) return [{ ...e, file: f.path, set: root.path }];
      const targets = includeTargets(files, f.path, e);
      if (!targets.length || depth > 10) gaps.push({ file: f.path, line: e.line, raw: e.raw });
      return targets.filter((t) => !read.has(t.path) && depth <= 10).flatMap((t) => expand(t, depth + 1));
    });
  };
  return { settings: expand(root, 0), read };
}

// Parts of patroni.yml that the rules below judge. Everything else in the file
// (logins, tags, the watchdog) may be written in any way.
const PATRONI_PARTS = new Set(['bootstrap', 'dcs', 'postgresql', 'parameters', 'pg_hba', 'initdb', 'basebackup']);
function patroniGaps(entries) {
  return entries.filter((e) => {
    const full = e.key === null || e.key === '<<' ? e.path : [...e.path, e.key];
    const other = full.findIndex((k) => !PATRONI_PARTS.has(k));
    if (other !== -1 && full[other - 1] !== 'parameters') return false;
    return e.unread || (/^(?:pg_hba|parameters)$/.test(e.key) && e.value && !e.flow);
  });
}

// Settings of PostgreSQL inside other YAML: a file kept in a ConfigMap, the values of a
// Helm chart, the section of an operator (CloudNativePG, Zalando, Crunchy).
const HBA_TEXT = /pg_hba|^pgHba(?:Configuration)?$|^hba$/i;
const METHOD = /^(?:trust|reject|scram-sha-256|md5|password|peer|cert|ident|gss|sspi|ldap|radius|pam|bsd|oauth)$/;
// Access rules under any name: every line is one.
function onlyRules(text) {
  const lines = stripHashComments(text).split('\n').filter((l) => l.trim());
  const rules = readHba(text);
  return rules.length > 0 && rules.length === lines.length && rules.every((r) => r.type === 'include' || METHOD.test(r.method));
}
const CONF_TEXT = /^(?:postgresql)?(?:extended)?Conf(?:iguration)?$/i;
const AN_INNER_FILE = /\.ya?ml$|^SPILO_CONFIGURATION$/i;
function settingsInYaml(f, entries, out, moved = 0, depth = 0) {
  const lists = new Map();
  const named = /postgres|pg_?hba|timescale/i.test(`${f.path}\n${f.text}`);
  const lost = (e, what) => out.lost.push({ file: f.path, line: e.line + moved, text: `${what} in a form that this check does not read (an alias, a template or one text)` });
  for (const e of entries) {
    const line = e.line + moved;
    const parent = e.path.at(-1);
    // The text of a file: a block (|), or one line with \n in it.
    const text = e.block ? e.value : e.quoted && /\\n/.test(e.value) ? e.value.replace(/\\n/g, '\n') : e.value;
    const at = (n) => (e.block ? line + n : line);
    if (e.block && onlyRules(text)) out.hba.push({ file: f.path, managed: false, entries: readHba(text).map((r) => ({ ...r, line: at(r.line) })) });
    else if (e.key !== null && !e.flow && HBA_TEXT.test(e.key) && !/file|path|secret|name|mode|enabled/i.test(e.key) && e.value) {
      if (e.unread || /\{\{/.test(text)) lost(e, `${e.key}: the access rules are written`);
      else if (e.block || e.quoted || readHbaLine(text, 1)) out.hba.push({ file: f.path, managed: false, entries: readHba(text).map((r) => ({ ...r, line: at(r.line) })) });
    } else if (parent === 'pg_hba' || parent === 'pgHba') {
      const id = e.path.join('\n');
      if (!lists.has(id)) lists.set(id, { file: f.path, managed: false, entries: [] });
      lists.get(id).entries.push((e.key === null && !e.unread && readHbaLine(e.value, line)) || { type: 'unread', line, raw: e.key || e.value });
    } else if (e.key !== null && (under(e, 'postgresql', 'parameters') || (parent === 'postgresql.conf' && !e.block))) {
      if (e.unread && /^(?:ssl|password_encryption|<<)$/.test(e.key)) lost(e, `${e.key}: the setting is written`);
      else if (!e.unread && !e.flow) out.settings.push({ name: e.key.toLowerCase(), value: e.value, line, file: f.path, set: `${f.path}:${line}` });
    } else if ((e.key === 'parameters' && parent === 'postgresql') || e.key === 'postgresql.conf' || (e.key !== null && /\.conf$/i.test(e.key)) || (e.key === 'content' && e.block) || (CONF_TEXT.test(e.key || '') && e.value && named)) {
      if (e.flow || !e.value) continue;
      if (e.unread) {
        if (/^(?:parameters|postgresql\.conf)$/.test(e.key)) lost(e, `${e.key}: the settings are written`);
        continue;
      }
      if (e.key === 'parameters') {
        lost(e, 'parameters: the settings are written');
        continue;
      }
      // A key such as tls.conf says little: then every line has to be a setting.
      const short = CONF_TEXT.test(e.key) || !/postgres/i.test(e.key);
      if (short && !isPgConf({ path: `${named ? 'conf.d' : 'x'}/${e.key}`, text })) continue;
      if (/^\s*(?:(?:ssl|password_encryption|hba_file|include\w*)\b.*\{\{|\{\{-?\s*(?:include|tpl|toYaml|\.))/m.test(text)) lost(e, `${e.key}: some settings are written`);
      for (const s of readConf(text)) out.settings.push({ ...s, line: at(s.line), file: f.path, set: `${f.path}:${line}`, include: /^include/.test(s.name) });
    } else if (e.block && depth < 3 && AN_INNER_FILE.test(e.key || '') && /pg_hba|parameters|\.conf/.test(text)) {
      settingsInYaml(f, readYaml(text), out, line, depth + 1);
    }
  }
  out.hba.push(...lists.values());
}

// postgres -c name=value in a command. Only what T03 judges, the files it names, and the
// two settings of T02 that lose data.
function commandLine(f) {
  const text = stripHashComments(f.text);
  if (!/postgres|timescale|\bpg_ctl\b/i.test(text)) return [];
  const gap = '(?:["\',\\s\\\\]|-(?=\\s)){0,80}';
  const pair = '(ssl|password[_-]encryption|hba[_-]file|config[_-]file|fsync|full[_-]page[_-]writes)\\s*=\\s*(?:\\\\?["\'])?([^\\s"\',\\]\\\\]+)';
  const argument = '(?:-[A-Za-z]\\b|--?[\\w-]+(?:=[^\\s"\',\\]]+)?|[\\w.]+=[^\\s"\',\\]]+|/[\\w./-]+)';
  return [...hits(text, new RegExp(`(?<![\\w-])-c${gap}${pair}`, 'gi')), ...hits(text, new RegExp(`\\bpostgres(?:${gap}${argument}){0,40}?${gap}\\s["']?--${pair}`, 'gi'))]
    .map((h) => ({ name: h.match[1].toLowerCase().replace(/-/g, '_'), value: h.match[2], file: f.path, line: lineOf(text, h.match.index + h.match[0].lastIndexOf(h.match[1])), raw: h.snippet }));
}

// Everything the rules below share, read once.
function readOps({ files, schema }) {
  const of = (...kinds) => files.filter((f) => kinds.includes(f.kind));
  const yaml = new Map();
  const tree = (f) => {
    if (!yaml.has(f.path)) yaml.set(f.path, readYaml(f.text));
    return yaml.get(f.path);
  };
  const patroni = files.filter((f) => f.kind === 'patroni' || (f.kind === 'yaml' && /^(?:bootstrap|postgresql):/m.test(f.text) && /^(?:scope|bootstrap):/m.test(f.text)));
  const own = files.filter((f) => ['docker', 'yaml', 'shell', 'systemd'].includes(f.kind) && !isTestSettings(f.path));
  const flags = own.flatMap(commandLine);
  const base = (p) => path.posix.basename(p.replace(/\\/g, '/'));
  const started = new Set(flags.filter((s) => s.name === 'config_file').map((s) => base(s.value)));
  const conf = of('pg_conf').filter((f) => isPgConf(f) || started.has(base(f.path)));
  const inner = { settings: [], hba: [], lost: [] };
  for (const f of own) {
    if (['docker', 'yaml'].includes(f.kind) && !patroni.includes(f) && /pg_?hba|\bhba\b|postgresql|\.conf\b|Configuration\b|\bcontent:\s*[|>]|^\s*host(?:no)?(?:ssl)?\s+\S+\s+\S+\s+\S/im.test(f.text)) settingsInYaml(f, tree(f), inner);
  }
  const hidden = patroni.flatMap((f) => patroniGaps(tree(f)).map((e) => ({ file: f.path, line: e.line, parts: [...e.path, e.key], text: `${e.key ?? e.path.at(-1) ?? 'the file'} is written in a form of YAML that this check does not read` })));

  // Server settings: { name, value, file, line, from }
  const settings = [];
  // A file that another one includes is judged there, where a later line may win.
  const includes = [];
  const reads = conf.map((f) => ({ f, ...followIncludes(files, f, []) }));
  const included = new Set(reads.flatMap(({ f, read }) => [...read].filter((p) => p !== f.path)));
  const covered = new Set();
  for (const { f } of [...reads.filter((r) => !included.has(r.f.path)), ...reads.filter((r) => included.has(r.f.path))]) {
    if (covered.has(f.path)) continue;
    const r = followIncludes(files, f, includes);
    for (const p of r.read) covered.add(p);
    settings.push(...r.settings);
  }
  for (const f of patroni) {
    for (const e of tree(f)) if (e.key && !e.unread && !e.flow && under(e, 'postgresql', 'parameters')) settings.push({ name: e.key.toLowerCase(), value: e.value, line: e.line, file: f.path, set: `${f.path}#${e.path[0]}` });
  }
  for (const s of inner.settings) {
    if (s.include) includes.push({ file: s.file, line: s.line, raw: s.raw });
    else settings.push(s);
  }
  // In the order in which a new installation runs the files. What it does not run (a way
  // back, an upgrade script) comes first and takes back only what it has set itself.
  const place = new Map();
  schema.order.steps.forEach((s, i) => {
    if (s.file && !s.upgrade && !place.has(s.file)) place.set(s.file, i);
  });
  for (const st of schema.statements.filter((s) => /^alter system (?:re)?set /.test(s.code)).sort((a, b) => (place.get(a.file) ?? -1) - (place.get(b.file) ?? -1))) {
    const m = /^alter system set (\w+) (?:=|to) (.+)$/.exec(st.text);
    if (m) settings.push({ name: m[1], value: m[2].replace(/^'(.*)'$/, '$1'), file: st.file, line: st.line, set: 'ALTER SYSTEM' });
    // Switched for a large load and taken back: the settings files count again.
    const back = /^alter system reset (\w+)$/.exec(st.text)?.[1] || (m && /^default$/i.test(m[2]) && m[1]);
    if (back) settings.splice(0, settings.length, ...settings.filter((s) => s.set !== 'ALTER SYSTEM' || (back !== 'all' && s.name !== back) || (!place.has(st.file) && s.file !== st.file)));
  }
  const last = new Map();
  for (const s of settings) last.set(`${s.set}\n${s.name}`, s);

  // Access rules, one list per file that a server would load.
  const hba = [];
  // hba_file may name a file that is not called pg_hba.conf.
  const elsewhere = [...last.values(), ...flags].filter((s) => /^(?:hba|config)_file$/.test(s.name) && !/^(?:pg_hba|postgresql)\.conf$/.test(base(s.value)));
  const rulesAt = new Set(elsewhere.filter((s) => s.name === 'hba_file').map((s) => base(s.value)));
  for (const f of files) if (f.kind === 'pg_hba' || rulesAt.has(base(f.path))) hba.push({ file: f.path, entries: readHba(f.text), managed: true });
  for (const s of elsewhere) {
    if (!files.some((f) => base(f.path) === base(s.value))) inner.lost.push({ file: s.file, line: s.line, text: `${s.name} = ${cut(s.value)}: this file is not among the files that were read` });
  }
  hba.push(...inner.hba);
  for (const f of patroni) {
    for (const section of ['postgresql', 'bootstrap']) {
      const entries = tree(f).filter((e) => e.path.at(-1) === 'pg_hba' && e.path[0] === section && (e.key || e.value))
        .map((e) => (e.key === null && !e.unread && readHbaLine(e.value, e.line)) || { type: 'unread', line: e.line, raw: e.key || e.value });
      if (entries.length) hba.push({ file: f.path, entries, managed: section === 'postgresql' });
    }
  }
  for (const f of [...of('shell', 'docker'), ...own.filter((x) => x.kind === 'yaml' && !patroni.includes(x))]) {
    const entries = f.text.split(/\r?\n/).map((l, i) => (/pg_hba/.test(l) && !/^\s*#/.test(l) ? readHbaLine(/\b(host(?:ssl|nossl)?\s+[^"'\\]+)/.exec(l)?.[1] || '', i + 1) : null)).filter((e) => e?.method);
    if (entries.length) hba.push({ file: f.path, entries, managed: false });
  }
  return { of, tree, patroni, conf, settings: [...last.values()], flags, hba, includes, hidden, lost: inner.lost };
}

// --- T01, T02, T03: server settings and access ----------------------------------
function transport({ name, value, file, line }, note) {
  if (name === 'password_encryption' && !/^scram-sha-256$/i.test(value)) note.finding('T03', file, line, `password_encryption = ${cut(value)} is deprecated; use scram-sha-256`);
  if (name === 'ssl' && NO.test(value)) note.finding('T03', file, line, 'ssl = off disables transport encryption');
}

const LOSES = /^(?:fsync|full_page_writes)$/;
const loses = (s) => `${s.name} = ${cut(s.value)} loses or damages data when the server loses its power; leave it on`;

function serverSettings({ ops, note }) {
  const files = new Set(ops.settings.map((s) => s.file));
  if (files.size) {
    note.pass('T01', `Read ${ops.settings.length} server setting(s)`);
    note.pass('T02', `Read ${ops.settings.length} server setting(s) from ${files.size} file(s)`);
    note.pass('T03', `Read TLS and password settings from ${files.size} file(s)`);
  } else note.absent('T02', 'no postgresql.conf, patroni.yml or ALTER SYSTEM');
  for (const s of ops.settings) {
    const at = [s.file, s.line];
    const wrong = parameterProblem(s.name);
    if (wrong) note.finding('T01', ...at, wrong);
    if (/^(?:statement|lock|transaction)_timeout$/.test(s.name) && !/^0\s*(?:ms|s|min|h|d)?$/.test(s.value)) {
      note.finding('T02', ...at, `Global timeout affects DBA/migration sessions; move to ALTER ROLE ... SET: ${s.name} = ${cut(s.value)}`);
    }
    if (s.name === 'jit' && YES.test(s.value)) note.finding('T02', ...at, 'jit = on can introduce compilation stalls on partitioned OLTP queries; set jit = off');
    if (LOSES.test(s.name) && NO.test(s.value) && !isTestSettings(s.file)) note.finding('T02', ...at, loses(s));
    if (s.name === 'timezone' && !/^(?:UTC|Etc\/UTC|GMT|Etc\/GMT|UCT|Etc\/UCT|Zulu|Etc\/Zulu|Universal|Etc\/Universal|\+?00(?::00)?|0)$/i.test(s.value)) {
      note.finding('T02', ...at, `Non-UTC server timezone risks DST aggregation drift: timezone = ${cut(s.value)}`);
    }
    transport(s, note);
  }
  for (const s of ops.flags) {
    if (LOSES.test(s.name)) {
      // ${FSYNC:-off} is off as long as nobody sets the variable.
      const value = /^\$\{\w+:?-([^}]*)\}$/.exec(s.value)?.[1] ?? s.value;
      if (NO.test(value)) note.finding('T02', s.file, s.line, loses(s));
      else if (/^(?:\$|\{\{)/.test(value)) note.unsure('T02', `${s.name} = ${cut(s.value)}: the value comes from outside the files`, s.file, s.line);
      continue;
    }
    note.pass('T03', `${s.file}: settings in the command line read`);
    transport(s, note);
  }
  for (const g of ops.lost) note.unsure('T03', g.text, g.file, g.line);
  for (const g of ops.includes) {
    for (const id of ['T01', 'T02', 'T03']) note.unsure(id, `${cut(g.raw)}: the included settings are not among the files that were read`, g.file, g.line);
  }
  for (const g of ops.hidden) {
    if (g.parts.includes('initdb') || g.parts.includes('basebackup')) continue;
    for (const id of ['T02', 'T03']) note.unsure(id, g.text, g.file, g.line);
  }
  if (files.size && !ops.settings.some((s) => s.name === 'jit')) note.unsure('T02', 'jit is not set in the files read, and PostgreSQL switches it on by default', [...files][0], 1);
}

function accessRules({ ops, files, note }) {
  let rules = 0;
  const inTests = new Set();
  for (const { file, entries } of ops.hba) {
    for (const e of entries) {
      const at = [file, e.line];
      if (e.type === 'include') {
        note.unsure('T03', `${cut(e.raw)}: included access rules are not followed`, ...at);
        continue;
      }
      if (e.type === 'unread') {
        note.unsure('T03', `access rule not understood: ${cut(e.raw)}`, ...at);
        continue;
      }
      rules++;
      if (e.method === 'reject') continue;
      const weak = /^(?:md5|trust|password)$/.test(e.method);
      if (weak) note.finding('T03', ...at, `Weak pg_hba auth method (require scram-sha-256/peer): ${cut(e.raw)}`);
      else if (!METHOD.test(e.method)) note.unsure('T03', `access rule not understood: ${cut(e.raw)}`, ...at);
      if (e.everyone) note.finding('T03', ...at, `Overly broad network CIDR in pg_hba.conf: ${cut(e.raw)}`);
      if (/^host(?:nossl)?$/.test(e.type) && (!e.loopback || weak)) note.finding('T03', ...at, `Unencrypted host rule in pg_hba.conf; require hostssl: ${cut(e.raw)}`);
    }
  }
  for (const f of files.filter((x) => ['docker', 'yaml', 'shell', 'systemd'].includes(x.kind))) {
    const set = hits(stripHashComments(f.text), /\bPOSTGRES_HOST_AUTH_METHOD["']?\s*[:=]\s*["']?(\w[\w-]*)/g).map((h) => ({ line: h.line, value: h.match[1] }));
    if (f.kind !== 'shell' && f.kind !== 'systemd') set.push(...envPairs(ops.tree(f)).filter((p) => p.name === 'POSTGRES_HOST_AUTH_METHOD'));
    for (const { line, value } of set) {
      rules++;
      if (isTestSettings(f.path)) {
        if (/^(?:trust|md5|password)$/.test(value)) inTests.add(f.path);
        continue;
      }
      if (/^(?:trust|md5|password)$/.test(value)) note.finding('T03', f.path, line, `POSTGRES_HOST_AUTH_METHOD = ${value} opens the database to every host; use scram-sha-256`);
    }
  }
  if (inTests.size) note.pass('T03', `POSTGRES_HOST_AUTH_METHOD in test or example files not reported: ${some([...inTests])}`);
  if (rules) note.pass('T03', `Read ${rules} access rule(s)`);
  else note.absent('T03', 'no pg_hba rules and no server settings');
}

// --- T04 ---------------------------------------------------------------------
function hostSetup({ ops, files, note }) {
  const services = files.filter((f) => ['systemd', 'docker', 'shell'].includes(f.kind) && EXPORTER.test(stripHashComments(f.text)));
  let seen = 0;
  const local = services.filter((f) => {
    const text = stripHashComments(f.text);
    const host = /(?:--datasource\.uri[=\s]+|DATA_SOURCE_(?:URI|NAME)["']?\s*[:=]\s*)["']?(?:postgres(?:ql)?:\/\/)?(?:[^@\s"']*@)?(?:host=)?([\w.\-[\]:]+?)(?::\d+)?(?:[/?\s"']|$)/.exec(text)?.[1];
    return !host || /^(?:127\.|localhost$|\[?::1\]?$|x$)/.test(host);
  });
  if (local.length) {
    seen++;
    const lists = ops.hba.filter((h) => h.managed);
    if (!lists.length) note.unsure('T04', 'postgres_exporter runs on the database host, but no access rules were read', local[0].path, 1);
    for (const { file, entries } of lists) {
      let answer = 'missing';
      for (const e of entries) {
        if (e.type === 'include' || e.type === 'unread') answer = 'unknown';
        if (!['host', 'hostssl'].includes(e.type) || !(e.loopback || e.everyone)) continue;
        if (!e.users.some((u) => /^all$|export|monitor|metric|prom|telemetr|stat/i.test(u.replace(/"/g, '')))) continue;
        answer = e.method === 'reject' ? e : 'ok';
        break;
      }
      if (answer === 'missing') note.finding('T04', file, 1, 'postgres_exporter service detected without 127.0.0.1/32 hostssl rule in pg_hba.conf');
      else if (answer === 'unknown') note.unsure('T04', 'the rule for postgres_exporter may stand in an included file', file, 1);
      else if (answer !== 'ok') note.finding('T04', file, answer.line, 'An earlier reject rule shuts out postgres_exporter on 127.0.0.1');
    }
  }
  for (const f of files.filter((x) => ['shell', 'fstab', 'systemd', 'docker', 'yaml'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (f.kind === 'fstab' || /\bmount\b.*\bxfs\b|\bmkfs\.xfs\b|shared_memory_size_in_huge_pages/.test(text)) seen++;
    for (const h of hits(text, /\bnobarrier\b/g)) {
      seen++;
      note.finding('T04', f.path, h.line, 'XFS nobarrier option was removed in Linux 4.19 and risks corruption');
    }
    for (const h of hits(text, /\bpostgres\b[^\n]*\s-D\s*(\S+)[^\n]*-C\s+shared_memory_size_in_huge_pages/g)) {
      if (!h.match[1].includes('/etc/')) note.finding('T04', f.path, h.line, 'Use SHOW shared_memory_size_in_huge_pages on running server or /etc/postgresql/17/main when stopped');
    }
  }
  if (seen) note.pass('T04', 'Compared exporter access, mount options and HugePages commands');
  else note.absent('T04', 'no local postgres_exporter, mount option or HugePages command');
}

// --- T13, T14, T15: program code -------------------------------------------------
const DRIVER = /\b(?:psycopg2?|asyncpg|pg8000|sqlalchemy)\b|\brequire\(\s*['"](?:pg|postgres|pg-promise)['"]\s*\)|\bfrom\s+['"](?:pg|postgres|pg-promise)['"]/;

// Java, C#, Go and others are searched for passwords and locks only.
const OTHER_DRIVER = /jdbc:postgresql|org\.postgresql|\bNpgsql\b|\bjackc\/pgx|\blib\/pq\b|\bpg_p?connect\s*\(|pgsql:|\bPG\.connect\b|tokio_postgres/;

function unreadLanguages({ code, note }) {
  const other = code.filter((f) => f.kind === 'other_code' && OTHER_DRIVER.test(f.code));
  if (!other.length) return;
  const names = other.slice(0, 3).map((f) => f.path).join(', ') + (other.length > 3 ? ` and ${other.length - 3} more` : '');
  for (const id of ['T13', 'T15']) note.unsure(id, `${names}: connects to PostgreSQL in a language this check does not read (only Python and JavaScript/TypeScript)`, other[0].path, 1);
}

function plantContext({ code, schema, note }) {
  const context = schema.statements.some((s) => /^create policy /.test(s.code) || s.owner) && [...schema.tables.values()].some((t) => [...t.policies.values()].some((p) => /current_setting/.test(p.using || '')));
  let seen = 0;
  for (const f of code) {
    // psycopg2 writes the values into the text before it sends it.
    const client = /\bpsycopg2\b/.test(f.code) && !/\b(?:psycopg|asyncpg)\b/.test(f.code);
    for (const h of hits(f.code, /\bset\s+(?:local\s+|session\s+)?\w+\.\w+\s*(?:=|\bto\b)\s*(?:%s|%\(\w+\)s|\$\d+|\?|:\w+)/gi)) {
      seen++;
      if (client && /^set\s+local\b/i.test(h.match[0])) note.pass('T13', `${f.path}: the plant is bound to the transaction with SET LOCAL (psycopg2 fills in the value itself)`);
      else if (client) note.finding('T13', f.path, h.line, "SET without LOCAL keeps the plant for the whole session, so the next user of a pooled connection inherits it; use set_config('app.plant_id', %s, true)");
      else note.finding('T13', f.path, h.line, "Parameterized SET LOCAL fails in psycopg 3/pg (42601); use SELECT set_config('app.plant_id', %s, true)");
    }
    for (const h of hits(f.code, /\bset\s+(?:local\s+|session\s+)\w+\.\w+\s*(?:=|\bto\b)\s*(?:\{|\$\{|['"]\s*(?:\+|%|\.format))/gi)) {
      seen++;
      note.unsure('T13', 'a value is pasted into SET as text; whether it is checked first cannot be read', f.path, h.line);
    }
    for (const h of hits(f.code, /\bset_config\(\s*\\?['"]\w+\.\w+\\?['"]\s*,((?:[^()]|\([^()]*\))*?),\s*(\w+)\s*\)/gi)) {
      seen++;
      if (/^false$/i.test(h.match[2])) note.finding('T13', f.path, h.line, 'set_config(..., false) keeps the plant for the whole session, so the next user of a pooled connection inherits it; use true');
      else if (/^true$/i.test(h.match[2])) note.pass('T13', `${f.path}: the plant is bound to the transaction with set_config(..., true)`);
      else note.unsure('T13', 'the third argument of set_config is not a constant', f.path, h.line);
    }
  }
  if (seen) return;
  const writer = code.find((f) => f.kind !== 'other_code' && DRIVER.test(f.code) && /\b(?:insert\s+into|copy\s+\w|update\s+\w+[\w.]*\s+set)\b/i.test(f.code));
  note.absent('T13', 'no program code that sets a plant for row level security');
  if (writer && context) note.unsure('T13', `${writer.path} writes to PostgreSQL and the policies need a plant, but no set_config was found`, writer.path, 1);
}

// Python with one line per statement and nothing that only looks like code: every character
// of a string becomes a quote, a line break inside brackets or after a backslash a space.
// Positions stay. around gives the bracket that is open at a place, or -1.
function outline(code) {
  let out = '';
  const open = [-1];
  const around = new Int32Array(code.length);
  for (let i = 0; i < code.length;) {
    const c = code[i];
    if (c === '"' || c === "'") {
      const mark = code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + mark.length;
      while (j < code.length && !code.startsWith(mark, j) && (mark.length > 1 || code[j] !== '\n')) j += code[j] === '\\' ? 2 : 1;
      const stop = Math.min(code.length, code.startsWith(mark, j) ? j + mark.length : j);
      out += "'".repeat(stop - i);
      around.fill(open.at(-1), i, stop);
      i = stop;
      continue;
    }
    if (')]}'.includes(c) && open.length > 1) open.pop();
    const joined = c === '\\' ? /^\\\r?\n/.exec(code.slice(i, i + 3))?.[0] : c === '\n' && open.length > 1 ? c : null;
    out += joined ? ' '.repeat(joined.length) : c;
    around[i] = open.at(-1);
    if ('([{'.includes(c)) open.push(i);
    i += joined ? joined.length : 1;
  }
  return { text: out, around };
}

// The parts of text[from, to) between the places outside of brackets where cut(i) holds.
function partsOf(text, from, to, cut) {
  const parts = [];
  let depth = 0;
  for (let i = from; i < to; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    else if (!depth && cut(i)) {
      parts.push([from, i]);
      from = i + 1;
    }
  }
  parts.push([from, to]);
  return parts;
}

// The arguments of a call: the name of each, if it has one, and the place of its value.
function argumentsOf(text, from, to) {
  // The commas between the parameters of a lambda belong to the lambda.
  const comma = (i) => text[i] === ',' && !/\blambda\b[^:]*$/.test(text.slice(from, i));
  return partsOf(text, from, to, comma).filter(([a, b]) => text.slice(a, b).trim()).map(([a, b]) => {
    const key = /^\s*(\w+)\s*=(?!=)/.exec(text.slice(a, b));
    return { key: key?.[1], from: a + (key ? key[0].length : 0), to: b, star: /^\s*\*/.test(text.slice(a, b)) };
  });
}

// The last word before a place, with the dots in it, or the last other character.
function wordBefore(text, from, at) {
  let end = at;
  while (end > from && /\s/.test(text[end - 1])) end--;
  let start = end;
  while (start > from && /[\w.]/.test(text[start - 1])) start--;
  return { word: text.slice(start, end) || text.slice(Math.max(from, end - 1), end), start, end };
}

// Every statement line with the header lines around it (def, if, with) and the function
// or class it belongs to.
function pythonLines(text) {
  const lines = [];
  const around = [];
  let start = 0;
  for (const line of text.split('\n')) {
    if (line.trim()) {
      const indent = /^\s*/.exec(line)[0].replace(/\t/g, '        ').length;
      while (around.length && around.at(-1).indent >= indent) around.pop();
      const l = { start, end: start + line.length, indent, header: /^\s*(?:async\s+)?(\w+)/.exec(line)?.[1], around: around.map((h) => h.start), scope: around.findLast((h) => /^(?:def|class)$/.test(h.header))?.start ?? -1 };
      lines.push(l);
      around.push(l);
    }
    start += line.length + 1;
  }
  return lines;
}

// The names that a line gives a value to: c = ..., self.db = ..., (c := ...), with ... as c.
// from and to are the place of the value, the same place twice when it is not followed:
// parameters, loops, global. within is the block in which this happens.
function boundNames(text, line) {
  const found = [];
  const give = (name, from, to, more) => found.push({ name, from, to, line, scope: line.scope, within: line.around.at(-1) ?? -1, ...more });
  const comma = (i) => text[i] === ',';
  let from = line.start;
  let within = {};
  if (/^(?:def|class|if|elif|else|for|while|with|try|except|finally)$/.test(line.header)) {
    const [[, colon]] = partsOf(text, from, line.end, (i) => text[i] === ':' && text[i + 1] !== '=');
    const head = text.slice(from, colon);
    if (line.header === 'def') {
      const open = from + head.indexOf('(') + 1;
      argumentsOf(text, open, from + head.lastIndexOf(')')).forEach((p, index) => {
        const [, name, hint] = /^[\s*]*(\w*)\s*(:[^=]*=)?/.exec(text.slice(p.key ? text.lastIndexOf(p.key, p.from) : p.from, p.to));
        const start = p.key ? p.from : hint ? p.from + text.slice(p.from, p.to).indexOf('=') + 1 : null;
        give(name, from, from, { scope: line.start, within: line.start, parameter: { index, star: p.star, from: start, to: p.to } });
      });
    } else if (line.header === 'for') {
      for (const name of /\bfor\b(.*?)\bin\b/.exec(head)?.[1].match(/[\w.]+/g) || []) give(name, from, from, { within: line.start });
    } else if (line.header === 'with') {
      // The items may stand in brackets of their own.
      const items = /^(.*?\bwith\b\s*)(\(.*\)\s*$)?/.exec(head);
      const inner = items[2] ? [items[1].length + 1, head.lastIndexOf(')')] : [items[1].length, head.length];
      for (const [a, b] of partsOf(text, from + inner[0], from + inner[1], comma)) {
        const as = /\sas\s+([\w.]+)\s*$/.exec(text.slice(a, b));
        if (as) give(as[1], a, a + as.index);
      }
    }
    from = colon + 1;
    // if x: c = ... and def f(): c = ... on one line
    if (!/^(?:with|try|finally)$/.test(line.header)) within = { within: line.start };
    if (line.header === 'def') within.scope = line.start;
  }
  for (const m of text.slice(line.start, line.end).matchAll(/([A-Za-z_]\w*)\s*:=/g)) {
    const start = line.start + m.index + m[0].length;
    let end = start;
    for (let depth = 0; end < line.end && (depth || !/[,:)\]}]/.test(text[end])); end++) depth += '([{'.includes(text[end]) ? 1 : ')]}'.includes(text[end]) ? -1 : 0;
    give(m[1], start, end, start > from || line.header === 'elif' ? within : {});
  }
  for (const [a, b] of partsOf(text, from, line.end, (i) => text[i] === ';')) {
    for (const name of /^\s*(?:global|nonlocal)\s(.*)/.exec(text.slice(a, b))?.[1].match(/\w+/g) || []) give(name, a, a, { ...within, shared: true });
    const changed = /^\s*([\w.]+)\s*(?:\*\*|\/\/|>>|<<|[-+*/%@&|^])=/.exec(text.slice(a, b))?.[1];
    if (changed) give(changed, a, a, within);
    const sides = partsOf(text, a, b, (i) => text[i] === '=' && text[i + 1] !== '=' && !/[=<>!:+\-*/%&|^@]/.test(text[i - 1]));
    const value = sides.pop();
    for (const [c, d] of sides) {
      const names = text.slice(c, d).replace(/:.*/, '').split(',').map((n) => n.trim());
      // a, b = ..., ... gives each its own, when both sides are written out.
      const values = names.length > 1 ? partsOf(text, ...value, comma) : [value];
      const each = values.length === names.length && !values.some(([x, y]) => /^\s*\*/.test(text.slice(x, y)));
      names.forEach((name, i) => {
        if (/^[\w.]+$/.test(name)) give(name, each ? values[i][0] : value[0], each ? values[i][1] : value[0], within);
      });
    }
  }
  return found;
}

const NUMBER = /^[-+]?(?:\d[\d_]*\.?[\d_]*|\.\d+)(?:e[-+]?\d+)?$/i;
// Whether a time as it is written is one. SQLite counts whole milliseconds in 32 bits: 0, -1,
// False, 0.0001 seconds and infinite seconds all become 0. An expression counts as a time.
function isTime(value, milliseconds) {
  const v = value.replace(/\\\r?\n/g, ' ').trim().replace(/^(?:float|int|str)\s*\(([^()]*)\)$/, '$1').trim();
  if (/^(?:False|["']\+?inf(?:inity)?["']|(?:math|np|numpy)\.inf)$/i.test(v)) return false;
  // 5 * 60 is worked out.
  const factors = v.split('*').map((x) => x.trim());
  if (!factors.every((x) => NUMBER.test(x))) return true;
  const n = Math.trunc(factors.reduce((all, x) => all * Number(x.replace(/_/g, '')), milliseconds));
  return n > 0 && n < 2 ** 31;
}

// The same for a value inside the text of a PRAGMA, which SQLite reads as far as it is a whole number.
function isTimeInSql(value) {
  if (/^(?:on|off|true|false|yes|no)$/i.test(value)) return false;
  return !/^[-+]?\d/.test(value) || /^[-+]?0x/i.test(value) || isTime(/^[-+]?\d+/.exec(value)[0], 1);
}

// The sqlite3 connections of a Python file, each with the wait time that is its own, and the
// PRAGMAs that set one on a connection which cannot be named from the text.
function sqliteConnections(code) {
  const { text, around } = outline(code);
  const modules = ['sqlite3', ...[...text.matchAll(/\b(?:sqlite3(?:\.dbapi2)?|dbapi2)\s+as\s+(\w+)/g)].map((m) => m[1])];
  const member = `\\b(?:${modules.join('|')})(?:\\.dbapi2)?\\.`;
  const imported = { connect: [], Connection: [] };
  for (const [, names] of text.matchAll(/\bfrom\s+sqlite3(?:\.dbapi2)?\s+import\b(.*)/g)) {
    if (/^\s*\*/.test(names)) for (const name of Object.keys(imported)) imported[name].push(name);
    for (const [, name, as] of names.matchAll(/\b(connect|Connection)\b(?:\s+as\s+(\w+))?/g)) imported[name].push(as || name);
  }
  const direct = (names) => (names.length ? `|(?<![\\w.]|\\b(?:def|class)\\s+)(?:${names.join('|')})` : '');
  // sqlite3.Connection(path) opens the file like connect(path).
  const opening = new RegExp(`(?:${member}(?:connect|Connection)\\b${direct([...imported.connect, ...imported.Connection])})\\s*\\(`, 'g');
  const lines = pythonLines(text);
  const lineAt = (at) => {
    let low = 0;
    for (let high = lines.length - 1; low < high;) {
      const middle = (low + high + 1) >> 1;
      if (lines[middle].start <= at) low = middle;
      else high = middle - 1;
    }
    return lines[low];
  };
  // What stands on the line of a def itself belongs to it: def f(): c = ...
  const scopeAt = (at) => { const l = lineAt(at); return l.header === 'def' ? l.start : l.scope; };
  const bound = new Map();
  const lastWord = (name) => name.split('.').at(-1);
  for (const l of lines) {
    for (const b of boundNames(text, l)) {
      const key = `${b.scope} ${b.name}`;
      if (!bound.has(key)) bound.set(key, []);
      bound.get(key).push(b);
    }
  }

  // What the callers of a function in this file give for one of its parameters.
  const parameterTime = ({ line, parameter: p, name }, unit) => {
    if (p.star) return 'time';
    const owner = lines.find((l) => l.start === line.scope);
    const own = /\bdef\s+(\w+)/.exec(text.slice(line.start, line.end))?.[1];
    const called = own === '__init__' && owner?.header === 'class' ? /\bclass\s+(\w+)/.exec(text.slice(owner.start, owner.end))[1] : own;
    const method = /^[^(]*\(\s*(?:self|cls)\b/.test(text.slice(line.start, line.end)) ? 1 : 0;
    const usual = p.from === null ? '?' : code.slice(p.from, p.to);
    const values = [...text.matchAll(new RegExp(`(?<!\\b(?:def|class)\\s+)\\b${called}\\s*\\(`, 'g'))].map((m) => {
      const open = m.index + m[0].length;
      const args = argumentsOf(text, open, open + callArguments(text, open - 1).length);
      const place = args.slice(0, p.index - method + 1);
      const one = args.find((a) => a.key === name) || (args.some((a) => a.star) ? null : place.length > p.index - method && !place.some((a) => a.key) ? place.at(-1) : undefined);
      return one ? code.slice(one.from, one.to) : one === null ? '?' : usual;
    });
    const off = (values.length ? values : [usual]).filter((v) => !isTime(v, unit)).length;
    return !off ? 'time' : values.length && off === values.length ? 'off' : 'hidden';
  };
  // Everything that the file gives a name which is read in a scope: in the function itself, in the ones
  // around it, or in the module. For self.wait and Settings.wait also what the class gives it.
  const valuesOf = (name, scope) => {
    const outer = scope < 0 ? [] : lineAt(scope).around.map(lineAt);
    for (const from of [scope, ...outer.filter((l) => l.header === 'def').map((l) => l.start).reverse(), -1]) {
      const own = bound.get(`${from} ${name}`);
      if (own && !own.some((b) => b.shared)) return from === -1 ? [...own, ...shared.filter((b) => b.name === name)] : own;
    }
    const owner = /^([\w.]+)\.\w+$/.exec(name)?.[1];
    if (!owner) return [];
    const all = [...bound.values()].flat();
    const same = all.filter((b) => b.name === name);
    const inside = /^(?:self|cls)$/.test(owner) ? outer.findLast((l) => l.header === 'class')
      : lines.find((l) => l.header === 'class' && new RegExp(`\\bclass\\s+${lastWord(owner)}\\b`).test(text.slice(l.start, l.end)));
    return [...same, ...(inside ? all.filter((b) => b.scope === inside.start && b.name === lastWord(name)) : [])];
  };
  const shared = [...bound.values()].filter((list) => list.some((b) => b.shared)).flat();
  // A value that stands for a time: time, off, or hidden when it is one for some callers only. A
  // name counts as a time unless this file gives it nothing but 0.
  const timeOf = (value, scope, unit) => {
    const found = new Set();
    const seen = new Set();
    // self.wait = wait: what the other name stands for, each one once.
    for (const todo = [[value, scope]]; todo.length;) {
      const [given, from] = todo.pop();
      const v = given.replace(/\\\r?\n/g, ' ').trim();
      if (seen.has(`${from} ${v}`)) continue;
      seen.add(`${from} ${v}`);
      const values = /^[A-Za-z_][\w.]*$/.test(v) && isTime(v, unit) ? valuesOf(v, from) : null;
      if (!values?.length) found.add(isTime(v, unit) ? 'time' : 'off');
      else if (values.length === 1 && values[0].parameter) found.add(parameterTime(values[0], unit));
      else for (const b of values) {
        if (b.from < b.to) todo.push([code.slice(b.from, b.to), b.scope]);
        else found.add('time');
      }
    }
    return found.has('hidden') ? 'hidden' : found.size === 1 && found.has('off') ? 'off' : 'time';
  };
  // The wait time that a call names itself: timeout=... or the second argument.
  const ownWait = (args, scope) => {
    const star = args.findIndex((a) => a.star);
    const time = args.find((a) => a.key === 'timeout') || (star === 0 || args[1]?.key ? null : args[1]);
    if (time && !time.star) return timeOf(code.slice(time.from, time.to), scope, 1000);
    return star === -1 ? 'none' : 'hidden';
  };
  // Whether a call opens a file that others may write to, not one in memory or for reading only.
  // os.environ.get("DB", ":memory:") may be any file, and without uri=True mode=ro is a part of the name.
  const opensFile = (args, scope) => {
    const db = args.find((a) => a.key === 'database') || (args[0]?.key ? null : args[0]);
    if (!db) return true;
    const uri = args.some((a) => a.star || (a.key === 'uri' && !/^\s*(?:False|0)\s*$/.test(text.slice(a.from, a.to))));
    const apart = ([from, to]) => (/^\s*\w{0,2}'+\s*$/.test(text.slice(from, to)) && /^\W*(?:\w{0,2}["'])?:memory:|\bfile::memory:|[?&]mode=memory\b/.test(code.slice(from, to))) ||
      (uri && /[?&]mode=ro\b/.test(code.slice(from, to)) && !/\b(?:if|or|and)\b/.test(text.slice(from, to)));
    const name = text.slice(db.from, db.to).trim();
    const given = /^[A-Za-z_][\w.]*$/.test(name) ? bound.get(`${scope} ${name}`) || bound.get(`-1 ${name}`) || [] : [];
    return !(given.length ? given.every((b) => b.from < b.to && apart([b.from, b.to])) : apart([db.from, db.to]));
  };
  const calls = [...text.matchAll(opening)].map((m) => {
    const open = m.index + m[0].length - 1;
    const close = open + 1 + callArguments(text, open).length;
    const args = argumentsOf(text, open + 1, close);
    const scope = scopeAt(m.index);
    return { at: m.index, close, line: lineOf(code, m.index), own: ownWait(args, scope), run: [], file: opensFile(args, scope) };
  });

  // Only what comes back as it is: closing(connect()) and (connect()), not Store(connect()).
  const isSame = (from, o) => text[o] === '(' && /^(?:[^\w.)\]]?|(?:\w+\.)?closing)$/.test(wordBefore(text, from, o).word);
  const given = ({ from, to }) => calls.filter((c) => {
    if (c.at < from || c.at >= to) return false;
    let o = around[c.at];
    while (o >= from && isSame(from, o)) o = around[o];
    return o < from;
  });
  // The connections that a name may stand for at a place of a line. sure is false when it may
  // stand for one that is not among them.
  const known = new Map();
  const connectionsOf = (name, at, line, scope, depth = 0) => {
    const key = `${scope} ${name} ${at} ${line.start}`;
    if (known.has(key)) return known.get(key);
    const found = { calls: new Set(), sure: true };
    let last = null;
    for (const b of (bound.get(`${scope} ${name}`) || []).filter((x) => x.from <= at).reverse()) {
      if (last && b.line !== last) break;
      const own = given(b);
      const value = text.slice(b.from, b.to).trim();
      const other = /^(?:(?:\w+\.)?closing\s*\(\s*)?([A-Za-z_][\w.]*?)(?:\.cursor\s*\(\s*\))?\s*\)?$/.exec(value)?.[1];
      if (own.length) {
        for (const c of own) found.calls.add(c);
        if (own.length < 2 && /\b(?:or|else)\b/.test(text.slice(b.from, own[0].at) + text.slice(own[0].close, b.to))) found.sure = false;
      } else if (other && other !== 'None' && depth < 5) {
        const more = connectionsOf(other, b.from - 1, b.line, scope, depth + 1);
        for (const c of more.calls) found.calls.add(c);
        found.sure &&= more.sure;
      } else if (other !== 'None') found.sure = false;
      // Given on every way to this place: what the name stood for before is gone.
      if (b.line === line || b.within === -1 || line.around.includes(b.within)) last = b.line;
    }
    if (!found.calls.size || (!last && name.includes('.'))) found.sure = false;
    known.set(key, found);
    return found;
  };
  // Whether a place stands in the body of a lambda that begins on the same line.
  const inLambda = (from, at) => {
    const outer = new Set([around[at]]);
    for (let o = around[at]; o >= 0; o = around[o]) outer.add(around[o]);
    return [...text.slice(from, at).matchAll(/\blambda\b/g)].some((m) => outer.has(around[from + m.index]));
  };
  // The connections on which the text at a place is run, or null when it is not given to execute().
  const runOn = (at) => {
    const line = lineAt(at);
    // The call that the text is given to. Brackets around the text alone do not count.
    let open = around[at];
    while (open >= line.start && /^[^\w.)\]]?$/.test(wordBefore(text, line.start, open).word)) open = around[open];
    const run = open < line.start ? null : wordBefore(text, line.start, open);
    if (!run || !/^(?:.*\.)?execute(?:script)?$/.test(run.word) || inLambda(line.start, run.start)) return null;
    let name = run.word.replace(/\.?execute(?:script)?$/, '');
    if (!name) {
      // c.cursor().execute, sqlite3.connect(...).execute, (c := ...).execute, and .execute on a line of its own
      const { word, end } = wordBefore(text, line.start, run.start);
      const itself = calls.find((x) => x.close === end - 1);
      if (itself) return { line, calls: [itself], sure: true };
      const cursor = /(?<![\w.)\]])([A-Za-z_][\w.]*)\s*\.\s*cursor\s*\(\s*\)$/.exec(text.slice(Math.max(line.start, end - 200), end));
      const walrus = text[end - 1] === ')' && [...bound.values()].flat().find((b) => b.line === line && b.to === end - 1);
      name = cursor?.[1] || (walrus ? walrus.name : /\w/.test(word) ? word : null);
    }
    // for c in ... inside of brackets makes a name of its own.
    if (!name || (line.header !== 'for' && new RegExp(`\\bfor\\s[^=]*\\b${lastWord(name)}\\b.*?\\bin\\b`).test(text.slice(line.start, line.end)))) return { line, calls: [], sure: false };
    const loop = line.around.map(lineAt).find((l) => /^(?:for|while)$/.test(l.header));
    const next = loop ? (bound.get(`${scopeAt(at)} ${name}`) || []).filter((b) => b.from > at && b.line.around.includes(loop.start)).flatMap(given) : [];
    return { line, ...connectionsOf(name, at, line, scopeAt(at)), next };
  };
  // Where a text that has a name of its own is run: SETUP = "PRAGMA ..." and for p in ("PRAGMA ...", ...).
  // null when the name also goes to a place that is not followed.
  let executes = null;
  const usesOf = (b) => {
    const word = new RegExp(`(?<![\\w.])(?:\\w+\\.)*${lastWord(b.name)}\\b`, 'g');
    const inside = new RegExp(`\\{\\s*${b.name}\\s*[}:!]`);
    // A function of its own may use the same name for something else.
    const isMeant = (at) => {
      const scope = scopeAt(at);
      return scope === b.scope || (!bound.has(`${scope} ${b.name}`) && (b.scope === -1 || b.name.includes('.') || lineAt(at).around.includes(b.scope)));
    };
    executes ||= [...text.matchAll(/\.execute(?:script)?\s*\(/g)].map((m) => {
      const open = m.index + m[0].length;
      return [open, open + callArguments(text, open - 1).length];
    });
    const used = executes.filter(([from, to]) => isMeant(from) && (text.slice(from, to).search(word) !== -1 || inside.test(code.slice(from, to))));
    const all = [...text.matchAll(word)].filter((m) => !/^\s*(?::[^=;]*)?=(?!=)/.test(text.slice(m.index + m[0].length, m.index + m[0].length + 200)) && (m.index < b.line.start || m.index >= b.line.end) && isMeant(m.index));
    // A name that this file never uses may be for another file, unless it ends with its function.
    if (!all.length && !used.length) return b.scope === -1 || lineAt(b.scope).header === 'class' ? 'unused' : [];
    if (all.some((m) => !used.some(([from, to]) => m.index >= from && m.index < to))) return null;
    const runs = [];
    for (const [from] of used) {
      const latest = bound.get(`${b.scope} ${b.name}`).filter((x) => scopeAt(from) !== b.scope || x.from < from).at(-1);
      if (latest?.line === b.line) runs.push(from);
      else if (latest && latest.within !== -1 && !lineAt(from).around.includes(latest.within)) return null;
    }
    return runs;
  };
  const carriers = new Map();
  const runsByName = (at) => {
    const line = lineAt(at);
    if (!carriers.has(line)) carriers.set(line, [...bound.values()].flat().filter((b) => b.line === line && !b.parameter));
    const names = carriers.get(line).filter((b) => (line.header === 'for' && b.from === b.to) || (b.from <= at && at < b.to));
    const uses = names.map((b) => (b.uses === undefined ? b.uses = usesOf(b) : b.uses));
    return uses.length && uses.every(Boolean) ? uses.includes('unused') ? 'unused' : uses.flat() : null;
  };

  // The strings as they are and the rest as in text, but without the SQL comments: a PRAGMA in one is not run.
  const sql = text.replace(/'+/g, (s, at) => code.slice(at, at + s.length).replace(/--(?:(?!\\n)[^\n])*|\/\*[^]*?(?:\*\/|$)/g, (c) => c.replace(/[^\n]/g, ' ')));
  const loose = [];
  // The functions, or classes for __init__, that set a time on a connection which they are given.
  const helpers = new Set();
  const isLoose = (state, at) => {
    loose.push(state);
    const inside = [lineAt(at), ...lineAt(at).around.map(lineAt).reverse()].filter((l) => /^(?:def|class)$/.test(l.header));
    const named = inside.map((l) => /\b(?:def|class)\s+(\w+)/.exec(text.slice(l.start, l.end))?.[1]).find((n) => n !== '__init__');
    if (state === 'time' && named) helpers.add(named);
  };
  const runs = [];
  for (const m of sql.matchAll(/\bbusy_timeout(?:\s*[=(]\s*["']?(?:\{([^{}"'\n]+)\}|([-+]?[\w.]+))?|(?<=["']busy_timeout)["'])/gi)) {
    if (text[m.index] !== "'") continue; // a variable of that name
    const line = lineAt(m.index);
    const open = around[m.index];
    // A message about the PRAGMA does not run it.
    if (open < line.start ? /^(?:assert|raise)$/.test(line.header) : /^(?:print|(?:[\w.]*\.)?(?:debug|info|warn|warning|error|exception|critical|log|add_argument)|sys\.std(?:out|err)\.write|[\w.]*(?:Error|Exception|Warning|Exit))$/.test(wordBefore(text, line.start, open).word)) continue;
    let state;
    if (!/[=(]/.test(m[0])) state = 'unknown'; // 'busy_timeout' alone is a part of a PRAGMA that is put together elsewhere
    else if (m[2]) state = isTimeInSql(m[2]) ? 'time' : 'off';
    else {
      // "... = %d" % ms, "... = {}".format(ms), "... = " + str(ms)
      let end = m.index;
      while (text[end] === "'") end++;
      const value = m[1]?.replace(/(?:![rsa])?(?::[^:]*)?$/, '') ?? /^\s*(?:%|\.\s*format\s*\(|\+)\s*\(?\s*(?:(?:str|int)\s*\(\s*)?([-+]?[\w.]+)(?=\s*(?:[),;\n]|$))/.exec(text.slice(end, end + 200))?.[1] ?? '?';
      const several = !m[1] && /%[sdi][^]*%[sdi]|\}[^]*\{/.test(sql.slice(m.index, end));
      state = several ? 'time' : timeOf(value, scopeAt(m.index), 1);
      if (state === 'hidden') state = 'doubt';
    }
    const at = runOn(m.index) ? [m.index] : runsByName(m.index);
    if (Array.isArray(at)) for (const x of at) runs.push({ at: x, state, ...runOn(x) });
    else isLoose(at === 'unused' ? 'unknown' : state, m.index);
  }
  for (const r of runs.sort((a, b) => a.at - b.at)) {
    for (const c of r.calls) {
      // A later PRAGMA replaces an earlier one, but not when it stands in a branch that may be left out.
      c.run = c.run.filter((x) => x.state === 'off' && r.line !== x.line && r.line.around.some((h) => !x.line.around.includes(h)));
      c.run.push(r);
    }
    for (const c of r.next || []) c.nextRound ||= r.state === 'time';
    if (!r.sure) isLoose(r.state, r.at);
  }

  // partial(sqlite3.connect, ...): the settings stand elsewhere. So do those of a class made from
  // sqlite3.Connection, and of the module under a name that is given later.
  const notCalled = [...text.matchAll(new RegExp(`(?:${member}connect\\b${direct(imported.connect)})(?!\\w|\\s*[(=])`, 'g'))]
    .find((m) => !/^(?:from|import)$/.test(lineAt(m.index).header));
  const classes = [...text.matchAll(new RegExp(`\\bclass\\s+(\\w+)\\s*\\([^)]*(?:${member}Connection\\b${direct(imported.Connection)})`, 'g'))].map((m) => m[1]);
  const other = (classes.length && new RegExp(`(?<![\\w.]|\\bclass\\s+)(?:${classes.join('|')})\\s*\\(`).exec(text)) ||
    new RegExp(`\\bgetattr\\s*\\(\\s*(?:${modules.join('|')})\\s*,|[^=!<>]=\\s*(?:${modules.join('|')})[ \\t]*(?:[;\\r\\n]|$)`).exec(text) ||
    /\b(?:__import__|import_module)\s*\(\s*["']sqlite3["']/.exec(code);
  return {
    calls: calls.filter((c) => c.file), all: calls.length, loose, helpers: [...helpers],
    handedOn: notCalled && lineOf(code, notCalled.index), other: other && lineOf(code, other.index + /^\s*/.exec(other[0])[0].length),
  };
}

// A wait time holds for one connection, so each is judged by itself. linked holds the files that this one
// works with and that set a time on a connection they are given.
function busyWait({ calls, all, loose }, linked, f, note) {
  const [on, off] = ['time', 'off'].map((s) => loose.includes(s));
  const unknown = loose.includes('unknown') || loose.includes('doubt');
  const [elsewhere, hidden, abroad] = [[], [], []];
  for (const c of calls) {
    const states = c.run.map((r) => r.state);
    let state = states.includes('off') ? 'off' : states.at(-1) ?? c.own;
    // A value that is not seen counts as a time, like that of a variable. Alone it is not enough.
    if (state === 'unknown' && c.own === 'time') state = 'time';
    // The PRAGMA of a file with one connection is meant for that one.
    if (all === 1 && !states.length && on !== off) state = on ? 'time' : 'off';
    else if (/^(?:unknown|doubt)$/.test(state) || (state === 'time' ? off : on || unknown || (!states.length && c.nextRound))) {
      elsewhere.push(c.line);
      continue;
    } else if (state === 'hidden') {
      hidden.push(c.line);
      continue;
    } else if (state !== 'time' && linked.length) {
      abroad.push(c.line);
      continue;
    }
    if (state === 'off') note.finding('T14', f.path, c.line, 'Edge SQLite connection sets its busy_timeout to 0, so a busy file fails at once with SQLITE_BUSY');
    else if (state !== 'time') note.finding('T14', f.path, c.line, 'Edge SQLite buffer sets no busy_timeout. Python waits 5 seconds unless told otherwise, then a busy file fails with SQLITE_BUSY');
  }
  if (elsewhere.length) note.unsure('T14', `PRAGMA busy_timeout is run where it cannot be seen on which connection, so the wait time of sqlite3.connect() in line ${some(elsewhere)} is not known`, f.path, elsewhere[0]);
  if (abroad.length) note.unsure('T14', `PRAGMA busy_timeout is run in ${some(linked)}, where it cannot be seen on which connection, so the wait time of sqlite3.connect() in line ${some(abroad)} is not known`, f.path, abroad[0]);
  if (hidden.length) note.unsure('T14', `the settings given to sqlite3.connect() in line ${some(hidden)} are not followed, so the wait time may be missing`, f.path, hidden[0]);
}

// Statements that change a file. A program without one only reads it.
const WRITES = /\b(?:(?:insert|replace)\s+(?:or\s+\w+\s+)?into|delete\s+from|update\s+(?:or\s+\w+\s+)?[^\s;]+\s+(?:(?:as\s+)?\w+\s+)?set|(?:create|drop|alter)\s+(?:temp\w*\s+|unique\s+|virtual\s+)?(?:table|index|trigger|view)|begin)\b/i;

function edgeBuffer({ code, note }) {
  let seen = 0;
  const python = code.filter((x) => x.kind === 'python');
  const read = new Map(python.filter((x) => /\bsqlite3\b|\bbusy_timeout\b/i.test(x.code)).map((x) => [x, sqliteConnections(x.code)]));
  // Files that set a time on a connection which they are given may mean the one of another file:
  // of one that they import, or of one that uses their function.
  const has = (text, before, name) => new RegExp(`${before}\\b${name.replace(/\W/g, '\\$&')}\\b`, 'm').test(text);
  const module = (x) => path.posix.basename(x.path).replace(/\.py$/, '');
  const imports = (x, other) => has(x.code, '^[ \\t]*(?:import|from)\\b[^\\n]*', module(other));
  const tuning = [...read].filter(([, found]) => found.loose.includes('time'));
  const linkedTo = (f) => tuning.filter(([x, { helpers }]) => x !== f && (imports(x, f) || (imports(f, x) && helpers.some((h) => has(f.code.replace(/^[ \t]*from\s+[\w.]+\s+import\b/gm, ''), '', h))))).map(([x]) => x.path);
  for (const f of python.filter((x) => /\bsqlite3\b/.test(x.code))) {
    if (/\bselect\b/i.test(f.code) && !WRITES.test(f.code)) continue;
    const found = read.get(f);
    if (found.handedOn) note.unsure('T14', 'sqlite3.connect is handed on without being called, so its settings are not followed', f.path, found.handedOn);
    if (found.other) note.unsure('T14', 'SQLite is opened in a way that this check does not follow (only sqlite3.connect() and sqlite3.Connection())', f.path, found.other);
    if (!found.calls.length) continue;
    seen++;
    // These three are about the file. Where something stands in its place, that line is named.
    const at = (regex) => hits(f.code, regex)[0]?.line ?? found.calls[0].line;
    if (!/\bjournal_mode\s*=\s*['"]?WAL\b/i.test(f.code)) note.finding('T14', f.path, at(/\bjournal_mode\s*=/gi), 'Edge SQLite buffer missing PRAGMA journal_mode = WAL');
    busyWait(found, linkedTo(f), f, note);
    if (!/\bBEGIN\s+IMMEDIATE\b/i.test(f.code)) note.finding('T14', f.path, at(/["']\s*BEGIN\b/gi), 'Edge SQLite buffer missing BEGIN IMMEDIATE write transaction');
    if (!/\bmakedirs\s*\(|\.mkdir\s*\(/.test(f.code)) note.finding('T14', f.path, found.calls[0].line, 'Edge SQLite buffer does not auto-create parent directory before sqlite3.connect()');
  }
  const other = code.find((f) => /\baiosqlite\b|\bbetter-sqlite3\b|\bnode:sqlite\b|\bsqlite:\/\/\/|require\(\s*['"]sqlite3?['"]\s*\)|\bfrom\s+['"]sqlite3?['"]/.test(f.code));
  if (other) note.unsure('T14', `${other.path}: a SQLite client this check does not read (only the sqlite3 module of Python)`, other.path, 1);
  if (seen) note.pass('T14', `Read ${seen} SQLite edge buffer worker(s)`);
  else note.absent('T14', 'no Python program that writes a local SQLite buffer');
}

// The arguments of a call, up to its closing bracket.
function callArguments(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

function connections({ code, files, note }) {
  let seen = 0;
  for (const f of code.filter((x) => x.kind === 'python')) {
    const direct = /\bfrom\s+psycopg2?\s+import\b[^\n]*\bconnect\b/.test(f.code);
    const calls = hits(f.code, direct ? /(?<![\w.])connect\s*\(/g : /\bpsycopg2?\.(?:(?:Async)?Connection\.)?connect\s*\(/g);
    if (!calls.length) continue;
    seen++;
    // Judge every call. A parameter or a second call of the same file that is
    // named connect_timeout does not limit this one. A bracket in a string closes nothing.
    const { text } = outline(f.code);
    const given = calls.map((h) => {
      const from = h.match.index + h.match[0].length;
      return f.code.slice(from, from + callArguments(text, from - 1).length);
    });
    const elsewhere = given.reduce((text, args) => (args ? text.replace(args, () => ' ') : text), f.code);
    const inSettings = /\bPGCONNECT_TIMEOUT\b|\bconnect_timeout\s*=\s*[\d{%]|["']connect_timeout["']/.test(elsewhere);
    calls.forEach((h, i) => {
      if (inSettings || /\bconnect_timeout\b/.test(given[i])) return;
      if (/\*\*\w/.test(given[i]) || /\bconnect_timeout\s*=(?!=)/.test(elsewhere)) note.unsure('T15', 'the settings given to psycopg.connect() are not followed, so connect_timeout may be missing', f.path, h.line);
      else note.finding('T15', f.path, h.line, 'psycopg.connect() missing connect_timeout (stalled proxy can freeze flush loop)');
    });
    const copy = /\bCOPY\s+_stg_/i.exec(f.code);
    if (/\bCOPY\s+_stg_meas/i.test(f.code) && /\bINSERT\s+INTO\s+trace\.test_measurements/i.test(f.code) &&
        (!/\btrace\.ingest_receipts\b/i.test(f.code) || !/\bIS\s+DISTINCT\s+FROM\b/i.test(f.code) || !/\bINSERT\s+INTO\s+measurement_conflicts\b/i.test(f.code))) {
      note.finding('T15', f.path, lineOf(f.code, copy.index), 'Measurement retries need cross-partition receipts, content comparison and durable quarantine');
    }
    if (copy && !/\bON\s+CONFLICT[\s\S]*?DO\s+NOTHING\b/i.test(f.code)) note.finding('T15', f.path, lineOf(f.code, copy.index), 'Staging COPY merge missing ON CONFLICT ... DO NOTHING idempotency guard');
  }
  // Pools, SQLAlchemy and the JavaScript drivers take the limit in other ways.
  for (const f of code) {
    const at = f.kind === 'js_ts'
      ? DRIVER.test(f.code) && /\bnew\s+(?:\w+\.)?(?:Pool|Client)\s*\(/.exec(f.code)
      : f.kind === 'python' && /\bpsycopg|\bpostgres/.test(f.code) && /\b(?:\w*ConnectionPool|create_(?:async_)?engine)\s*\(/.exec(f.code);
    if (!at) continue;
    seen++;
    if (!/connect_timeout|connectionTimeoutMillis|PGCONNECT_TIMEOUT/.test(f.code)) note.unsure('T15', 'no connection time limit was seen for this client; whether it is set elsewhere cannot be read', f.path, lineOf(f.code, at.index));
  }
  const kinds = ['python', 'js_ts', 'other_code', 'sql', 'shell', 'yaml', 'docker', 'patroni', 'pgbackrest', 'pgbouncer', 'systemd', 'pg_conf', 'prometheus', 'app_conf'];
  let read = 0;
  let fixtures = 0;
  let alone = 0;
  const [inTests, elsewhere] = [[], []];
  for (const f of files.filter((x) => kinds.includes(x.kind))) {
    const r = findPasswords(f);
    if (r.seen) read++;
    fixtures += r.fixtures;
    alone += r.alone;
    if (r.fixtures) inTests.push(f.path);
    if (r.alone) elsewhere.push(f.path);
    for (const p of r.found) note.finding('T15', f.path, p.line, `Credential written into the file (${p.how}); inject via environment/secret manager`);
  }
  if (!seen && !read) note.absent('T15', 'no psycopg connection and no file that names a password');
  else note.pass('T15', `Read ${seen} PostgreSQL client(s) and ${read} file(s) that name a password`);
  if (fixtures) note.pass('T15', `${fixtures} password(s) in test or example files not reported: ${some(inTests)}`);
  if (alone) note.pass('T15', `${alone} password entries without a database next to them not reported: ${some(elsewhere)}`);
}

// --- T20 ---------------------------------------------------------------------
function pooler({ ops, files, note }) {
  for (const f of ops.of('pgbouncer')) {
    const values = new Map();
    f.text.split(/\r?\n/).forEach((l, i) => {
      const m = /^\s*(%include|[a-z_]+)(?:\s*=\s*|\s+)(.*?)\s*(?:[;#].*)?$/.exec(l);
      if (m) values.set(m[1], { value: m[2].replace(/^'(.*)'$/, '$1'), line: i + 1 });
    });
    const v = (k) => values.get(k)?.value;
    if (!values.size) continue;
    note.pass('T20', `${f.path}: PgBouncer settings read`);
    if (values.has('%include')) note.unsure('T20', '%include: the included PgBouncer file is not followed', f.path, values.get('%include').line);
    const auth = v('auth_type');
    if (/^(?:md5|trust|any|plain)$/i.test(auth || '')) note.finding('T20', f.path, values.get('auth_type').line, `PgBouncer auth_type must be scram-sha-256 (is ${auth})`);
    else if (auth === 'hba') note.unsure('T20', 'auth_type = hba: the access rules of PgBouncer are not followed', f.path, values.get('auth_type').line);
    else if (!auth && values.has('pool_mode') && values.has('listen_addr')) note.unsure('T20', 'auth_type is not set; PgBouncer then uses md5', f.path, 1);
    if (/^transaction$/i.test(v('pool_mode') || '') && v('server_reset_query') && v('server_reset_query_always') !== '1') {
      note.finding('T20', f.path, values.get('server_reset_query').line, 'server_reset_query is ignored in pool_mode = transaction; remove to avoid false security assumptions');
    }
  }
  for (const f of files.filter((x) => ['docker', 'shell', 'yaml'].includes(x.kind))) {
    for (const h of hits(stripHashComments(f.text), /\bpgbouncer(?:_version)?(?:["']?\s*[:=]\s*["']?|[_@-])v?(\d+)\.(\d+)(?:\.(\d+))?/gi)) {
      note.pass('T20', `${f.path}: PgBouncer version read`);
      const [, a, b, c] = h.match.map(Number);
      if (a < 1 || (a === 1 && (b < 26 || (b === 26 && c < 1)))) note.finding('T20', f.path, h.line, `PgBouncer version below 1.26.1 is exposed to CVE-2026-107350: ${h.snippet}`);
      else if (a === 1 && b === 26 && Number.isNaN(c)) note.unsure('T20', `${h.snippet}: 1.26 may be 1.26.0, which is exposed to CVE-2026-107350`, f.path, h.line);
    }
  }
  note.absent('T20', 'no PgBouncer file, version or password lookup function');
}

// --- T21 ---------------------------------------------------------------------
function patroniSetup({ ops, note }) {
  for (const f of ops.patroni) {
    const tree = ops.tree(f);
    note.pass('T21', `${f.path}: TLS, pg_hba and WAL directory checked`);
    // What could not be read may hold the thing that seems to be missing.
    const gaps = ops.hidden.filter((g) => g.file === f.path);
    for (const g of gaps) note.unsure('T21', g.text, g.file, g.line);
    const hides = (...elsewhere) => gaps.some((g) => !g.parts.some((p) => elsewhere.includes(p)));
    const sections = tree.filter((e) => e.key === 'parameters' && e.path.at(-1) === 'postgresql');
    const ssl = tree.filter((e) => e.key === 'ssl' && under(e, 'postgresql', 'parameters'));
    const settingsHidden = hides('pg_hba', 'initdb', 'basebackup');
    if (!sections.length && !settingsHidden) note.unsure('T21', `${f.path} has no postgresql.parameters, so TLS may be set elsewhere`, f.path, 1);
    else if (!ssl.length && !settingsHidden) note.finding('T21', f.path, sections[0].line, 'patroni.yml missing ssl: on inside bootstrap.dcs.postgresql.parameters');
    for (const e of ssl) if (!e.unread && !YES.test(e.value)) note.finding('T21', f.path, e.line, `patroni.yml sets ssl: ${cut(e.value)}; the cluster runs without TLS`);
    const hba = tree.filter((e) => e.key === 'pg_hba');
    const once = hba.find((e) => e.path.length === 1 && e.path[0] === 'bootstrap');
    if (once && !hides('parameters', 'initdb', 'basebackup') && !hba.some((e) => e.path.at(-1) === 'postgresql')) note.finding('T21', f.path, once.line, 'Use postgresql.pg_hba instead of one-shot bootstrap.pg_hba so Patroni continuously manages HBA rules');
    const names = (e) => e.key === 'waldir' || (e.key === null && /^(?:--)?waldir\b/.test(e.value));
    const first = tree.find((e) => names(e) && e.path.includes('initdb'));
    const copy = tree.find((e) => e.key === 'basebackup');
    if (first && !hides('parameters', 'pg_hba') && !tree.some((e) => names(e) && e.path.includes('basebackup'))) {
      if (copy) note.finding('T21', f.path, copy.line, 'patroni.yml initdb sets waldir but basebackup lacks waldir (rebuilt standbys would place WAL inside PGDATA)');
      else note.unsure('T21', 'initdb sets waldir, but there is no basebackup section to compare', f.path, first.line);
    }
  }
  if (!ops.patroni.length) note.absent('T21', 'no Patroni file');
}

// --- T22 ---------------------------------------------------------------------
function backup({ ops, files, note }) {
  for (const f of ops.of('keepalived')) {
    for (const h of hits(stripHashComments(f.text), /\bauth_pass\s+("[^"]*"|'[^']*'|\S+)/g)) {
      const pass = h.match[1].replace(/^(["'])(.*)\1$/, '$2');
      note.pass('T22', `${f.path}: auth_pass length checked`);
      if (pass.length > 8 || /[#!]/.test(pass)) note.finding('T22', f.path, h.line, `Keepalived auth_pass has ${pass.length} characters or contains #/! (silently truncated after 8)`);
    }
  }
  for (const f of ops.of('pgbackrest')) {
    const rows = f.text.split(/\r?\n/).map((l, i) => ({ m: /^\s*([\w-]+)\s*=\s*(.*?)\s*$/.exec(l), line: i + 1 })).filter((r) => r.m).map((r) => ({ key: r.m[1], value: r.m[2], line: r.line }));
    const value = (k) => rows.findLast((r) => r.key === k);
    note.pass('T22', `${f.path}: retention, compression and host split checked`);
    for (const r of rows) {
      if (r.key === 'compress-type' && r.value === 'zstd') note.finding('T22', f.path, r.line, 'pgBackRest uses compress-type=zst (zstd is invalid)');
      const repo = /^(repo\d+)-retention-full$/.exec(r.key)?.[1];
      if (!repo) continue;
      const days = value(`${repo}-retention-full-type`)?.value === 'time';
      if (Number(r.value) < (days ? 28 : 5)) note.finding('T22', f.path, r.line, days ? `${r.key}=${r.value} days is shorter than the 28-day PITR window` : `${r.key} < 5 yields a 21-28 day fluctuating PITR window; set 5 for guaranteed 28 days`);
    }
    if (/^\s*\[global:archive-push\]/m.test(f.text)) {
      const mixed = rows.find((r) => /^pg\d+-host$/.test(r.key));
      if (mixed) note.finding('T22', f.path, mixed.line, 'Do not mix pg1-host (backup repo host stanza) and [global:archive-push] (DB node config) in one pgbackrest.conf');
    }
  }
  for (const f of files.filter((x) => ['pgbackrest', 'shell', 'docker', 'yaml', 'systemd', 'patroni'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (f.kind !== 'pgbackrest' && /\bpgbackrest\b[^\n]*\brestore\b/.test(text)) note.pass('T22', `${f.path}: restore command checked`);
    for (const h of hits(text, /--recovery-option(?:=|\s+)["']?archive_mode=off/gi)) note.finding('T22', f.path, h.line, 'Use dedicated pgBackRest restore flag --archive-mode=off instead of --recovery-option="archive_mode=off"');
  }
  note.absent('T22', 'no Keepalived password, pgBackRest file or restore command');
}

// --- T23, T24 ----------------------------------------------------------------
function monitoring({ ops, files, note }) {
  for (const f of files.filter((x) => ['systemd', 'docker', 'yaml', 'shell'].includes(x.kind))) {
    const text = stripHashComments(f.text);
    if (!EXPORTER.test(text)) continue;
    note.pass('T23', `${f.path}: exporter settings read`);
    for (const h of hits(text, /\b(?:PG_EXPORTER_\w+|DATA_SOURCE_URI)\b/g)) note.finding('T23', f.path, h.line, 'Deprecated postgres_exporter env var; switch to --datasource.* / --collector.* CLI flags');
    for (const h of hits(text, /--datasource\.uri(?:=|\s+)["']?postgres(?:ql)?:\/\//gi)) note.finding('T23', f.path, h.line, '--datasource.uri expects host:port/db?params without the postgresql:// scheme prefix');
  }
  note.absent('T23', 'no postgres_exporter service');

  for (const f of ops.of('prometheus', 'yaml')) {
    const text = stripHashComments(f.text);
    if (!/\bpg_\w+/.test(text) || !/\bexpr\s*:/.test(text)) continue;
    const rules = ops.tree(f).filter((e) => e.key === 'expr');
    const lost = ops.tree(f).find((e) => e.unread && (e.key === 'expr' ? /^[*!]/.test(e.value) : /^(?:groups|rules)$/.test(e.key ?? e.path.at(-1))));
    if (lost && rules.length) note.unsure('T24', 'some alert expressions cannot be read (an alias, a template or flow-style YAML)', f.path, lost.line);
    if (!rules.length) {
      note.unsure('T24', `${f.path}: the alert expressions cannot be read (flow-style YAML)`, f.path, 1);
      continue;
    }
    note.pass('T24', `${f.path}: ${rules.length} alert expression(s) read`);
    for (const r of rules) {
      const expr = stripHashComments(r.value);
      if (/\bpg_replication_lag\b/.test(expr)) note.finding('T24', f.path, r.line, 'Use pg_replication_lag_seconds (pg_replication_lag is not emitted by default replication collector)');
      if (!/\bpg_replication_slots_active\b/.test(expr) || !/\bpg_replication_is_replica\b/.test(expr)) continue;
      if (/\bignoring\s*\(/.test(expr)) note.unsure('T24', 'the join uses ignoring(...); whether the remaining labels match cannot be read', f.path, r.line);
      else if (!/\b(?:and|unless)\s+on\s*\([^)]*\binstance\b[^)]*\)/i.test(expr)) note.finding('T24', f.path, r.line, 'Missing on (instance) join between pg_replication_slots_active and pg_replication_is_replica (alert never fires)');
    }
  }
  note.absent('T24', 'no Prometheus rule about PostgreSQL');
}

const RULES = [serverSettings, accessRules, hostSetup, unreadLanguages, plantContext, edgeBuffer, connections, pooler, patroniSetup, backup, monitoring];

module.exports = { RULES, readOps };
