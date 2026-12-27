'use strict';

// T14: the wait time of every sqlite3 connection in a Python file. What counts as one was
// measured with Python 3.12 against a locked file: timeout=0, timeout=-1, PRAGMA busy_timeout = 0
// and = -1 fail at once. connect(path, 1), PRAGMA busy_timeout = 1000 and
// PRAGMA busy_timeout(1000) wait. PRAGMA busy_timeout without a value changes nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateControls } = require('../lib/controls.cjs');

const t14 = (text) => evaluateControls({ root: '.', files: [{ path: 'edge/worker.py', kind: 'python', text }], skipped: [], skippedByReason: {}, unicodeFindings: [] })
  .controls.find((c) => c.id === 'T14');
const wait = (value) => `c.execute('PRAGMA busy_timeout = ${value}')`;
// Everything else that T14 asks for is there.
const HEAD = 'import os, sqlite3\nfrom contextlib import closing\n';
const REST = '\ndef store(row):\n    os.makedirs(os.path.dirname(DB), exist_ok=True)\n    k.execute("PRAGMA journal_mode = WAL")\n    k.execute("BEGIN IMMEDIATE")\n';
const FIRST = 3; // the line below HEAD
const def = (name, ...lines) => [`def ${name}():`, ...lines.map((l) => `    ${l}`), ''].join('\n');
const SOUND = def('opened', 'return sqlite3.connect(DB, timeout=30)'); // two lines
const BARE = def('opened', 'return sqlite3.connect(DB)');
const send = (...lines) => def('send', ...lines); // its first line below SOUND or BARE is FIRST + 3

function judge(rows) {
  for (const [label, wanted, ...parts] of rows) {
    const c = t14(HEAD + parts.join('') + REST);
    const got = c.status === 'fail' ? c.findings.map((f) => f.line) : c.status;
    assert.deepEqual(got, wanted, `${label}: ${JSON.stringify(c.findings)} ${JSON.stringify(c.notChecked)}`);
  }
}

test('a wait time in the call counts however the call is written', () => {
  judge([
    ['one line', 'pass', SOUND],
    ['one argument per line', 'pass', def('opened', 'return sqlite3.connect(', '    DB,', '    timeout=30,', '    isolation_level=None,', ')')],
    ['the second call has one argument per line', 'pass', SOUND, send('c = sqlite3.connect(', '    DB,', '    timeout=30,', ')')],
    ['second argument', 'pass', def('opened', 'return sqlite3.connect(DB, 30)'), send('c = sqlite3.connect(os.path.join("a", "b"), 0.5)')],
    ['brackets, commas and a comment that mean nothing', 'pass', def('opened', 'return sqlite3.connect("a),(b.db", timeout=30)'), send('c = sqlite3.connect("""x) ', '""",  # the store :)', '    30)')],
    ['a line that goes on after a backslash', 'pass', SOUND, send('c = \\', '    sqlite3.connect(DB, \\', '        timeout=5)')],
    ['other names of the module and the function', 'pass', 'import json, sqlite3 as db\nfrom sqlite3 import (\n    Row,\n    connect as opening,\n)\n', send('c = db.connect(DB, 5)', 'd = opening(DB, timeout=5)')],
    ['memory and read-only, one argument per line', 'pass', SOUND, send('m = sqlite3.connect(', '    ":memory:",', ')', 'r = sqlite3.connect(', '    f"file:{DB}?mode=ro",', '    uri=True,', ')')],
    ['connect of something else', 'pass', 'import psycopg\nfrom sqlite3 import connect\n', send('p = psycopg.connect("dbname=x", connect_timeout=5)', 'self.connect(DB)', 'print("sqlite3.connect(DB) failed")', 'return connect(DB, 5)'), 'class A:\n    def connect(self): pass\n'],
    ['a parameter of the factory', [FIRST + 1], def('opened', 'return sqlite3.connect(DB, factory=lambda *a, timeout=1: 0)')],
    ['0', [FIRST + 1], def('opened', 'return sqlite3.connect(DB, timeout=0.0)')],
    ['0 as the second argument', [FIRST + 1], def('opened', 'return sqlite3.connect(DB, 0)')],
    ['below 0', [FIRST + 1], def('opened', 'return sqlite3.connect(DB, timeout=-1)')],
    ['a variable that is 0', [FIRST + 2], 'WAIT = 0\n', def('opened', 'return sqlite3.connect(DB, timeout=WAIT)')],
    ['a variable', 'pass', 'WAIT = 30\n', def('opened', 'return sqlite3.connect(DB, timeout=WAIT)')],
    ['only the nested call has it', [FIRST + 1], def('opened', 'return sqlite3.connect(where(DB, timeout=30))')],
    ['only in a string', [FIRST + 1], def('opened', 'return sqlite3.connect("x, timeout=30")')],
    ['only a parameter of that name', [FIRST + 1], 'def opened(busy_timeout=5000):\n    return sqlite3.connect(DB)\n'],
  ]);
});

test('every connection without a wait time is reported at its own line', () => {
  judge([
    ['the only one', [FIRST + 1], BARE],
    ['the second', [FIRST + 3], SOUND, send('c = sqlite3.connect(DB)')],
    ['the first', [FIRST + 1], BARE, send('c = sqlite3.connect(DB, timeout=30)')],
    ['both', [FIRST + 1, FIRST + 3], BARE, send('c = sqlite3.connect(DB)')],
    ['one argument per line', [FIRST + 3], SOUND, send('c = sqlite3.connect(', '    DB,', ')')],
  ]);
  const said = (time) => t14(HEAD + def('opened', `return sqlite3.connect(DB${time})`) + REST).findings.map((f) => f.message);
  assert.match(said(', timeout=0').join(), /^Edge SQLite connection sets its busy_timeout to 0/);
  assert.match(said('').join(), /^Edge SQLite buffer sets no busy_timeout/);
  const { findings } = t14(`import sqlite3\nc = sqlite3.connect(DB)\nc.execute("PRAGMA journal_mode = DELETE")\nc.execute("BEGIN")\n`);
  assert.deepEqual(findings.map((f) => [f.line, /journal_mode|busy_timeout|BEGIN|parent directory/.exec(f.message)[0]]), [[3, 'journal_mode'], [2, 'busy_timeout'], [4, 'BEGIN'], [2, 'parent directory']]);
});

test('a PRAGMA counts for the connection it is run on', () => {
  const each = (...lines) => [SOUND, send(...lines)];
  judge([
    ['on both', 'pass', def('opened', 'c = sqlite3.connect(DB)', wait(5000), 'return c'), send('c = sqlite3.connect(DB)', wait(5000))],
    ['after timeout=0', 'pass', ...each('c = sqlite3.connect(DB, timeout=0)', wait(5000))],
    ['in brackets', 'pass', ...each('c = sqlite3.connect(DB)', 'c.execute("PRAGMA busy_timeout(5000)")')],
    ['value put in', 'pass', ...each('c = sqlite3.connect(DB)', 'c.execute(f"PRAGMA busy_timeout = {ms}")')],
    ['value put in with %', 'pass', ...each('c = sqlite3.connect(DB)', 'c.execute("PRAGMA busy_timeout = %d" % ms)')],
    ['several statements', 'pass', ...each('c = sqlite3.connect(DB)', 'c.executescript("""', 'PRAGMA journal_mode = WAL;', 'PRAGMA busy_timeout = 5000;', '""")')],
    ['a text in two pieces', 'pass', ...each('c = sqlite3.connect(DB)', 'c.execute(("PRAGMA "', '           "busy_timeout = 5000"))')],
    ['with a type', 'pass', ...each('c: sqlite3.Connection = sqlite3.connect(DB)', wait(5000))],
    ['with', 'pass', ...each(`with sqlite3.connect(DB) as c: ${wait(5000)}`)],
    ['with closing', 'pass', ...each('with open("x") as f, closing(sqlite3.connect(DB)) as c:', `    ${wait(5000)}`)],
    ['with in brackets', 'pass', ...each('with (', '    open("x") as f,', '    closing(sqlite3.connect(DB)) as c,', '):', `    ${wait(5000)}`)],
    ['self.db', 'pass', ...each('d = self.db = sqlite3.connect(DB)', 'self.db.execute("PRAGMA busy_timeout = 5000")')],
    ['a cursor', 'pass', ...each('c = sqlite3.connect(DB)', 'cur = c.cursor()', 'cur.execute("PRAGMA busy_timeout = 5000")')],
    ['a cursor without a name', 'pass', ...each('c = sqlite3.connect(DB)', 'c.cursor().execute("PRAGMA busy_timeout = 5000")')],
    ['the call itself', 'pass', ...each('(', '    sqlite3.connect(DB)', '    .execute("PRAGMA busy_timeout = 5000")', ')')],
    ['two branches', 'pass', ...each('if DB:', '    c = sqlite3.connect(DB)', 'else:', '    c = sqlite3.connect("x.db")', wait(5000))],
    ['one of two calls', 'pass', ...each('c = sqlite3.connect(DB) if DB else sqlite3.connect("x.db")', wait(5000))],
    ['opened when it is not there yet', 'pass', ...each('if self.db is None:', '    self.db = sqlite3.connect(DB)', '    self.db.execute("PRAGMA busy_timeout = 5000")')],
    ['CRLF', 'pass', ...each('c = sqlite3.connect(', '    DB,', ')', wait(5000)).map((x) => x.replace(/\n/g, '\r\n'))],
    ['only on the first', [FIRST + 5], def('opened', 'c = sqlite3.connect(DB, timeout=0.0)', wait(5000), 'return c'), send('c = sqlite3.connect(DB, timeout=0)')],
    ['only on the second', [FIRST + 1], BARE, send('c = sqlite3.connect(DB)', wait(5000))],
    ['0 after timeout=30', [FIRST + 3], ...each('c = sqlite3.connect(DB, timeout=30)', wait(0))],
    ['0 after timeout=30 on the only connection', [FIRST + 1], def('opened', 'c = sqlite3.connect(DB, timeout=30)', wait(0), 'return c')],
    ['the last one counts', [FIRST + 3], ...each('c = sqlite3.connect(DB)', wait(5000), wait(0))],
    ['in the other branch', [FIRST + 4], ...each('if DB:', '    c = sqlite3.connect("x.db")', 'else:', '    c = sqlite3.connect(DB)', `    ${wait(5000)}`)],
    ['on the connection that came after it', [FIRST + 3], ...each('c = sqlite3.connect("old.db")', 'c = sqlite3.connect(DB)', wait(5000))],
    ['only a question', [FIRST + 3], ...each('c = sqlite3.connect(DB)', 'c.execute("PRAGMA busy_timeout")')],
    ['only on the one in memory', [FIRST + 1], BARE, send('c = sqlite3.connect(":memory:")', wait(5000))],
  ]);
});

test('where the connection of a PRAGMA cannot be seen, T14 says so and neither passes nor accuses', () => {
  const tune = `def tune(c):\n    ${wait(5000)}\n    return c\n`; // three lines
  judge([
    // One connection: the PRAGMA of the file is its own.
    ['one connection, a helper', 'pass', tune, def('opened', 'return tune(sqlite3.connect(DB))')],
    ['one connection from a function', 'pass', BARE, send('c = opened()', wait(5000))],
    ['one connection, a list of PRAGMAs', 'pass', def('opened', 'c = sqlite3.connect(DB)', 'for p in ("journal_mode = WAL", "busy_timeout = 5000"):', '    c.execute("PRAGMA " + p)')],
    ['one connection, a helper switches the wait off', [FIRST + 3], `def fast(c): ${wait(0)}\n`, def('opened', 'return fast(', '    sqlite3.connect(DB, timeout=5))')],
    ['every call has a time, and a helper sets one too', 'pass', SOUND, tune, send('c = tune(sqlite3.connect(DB, timeout=5))')],
    ['a helper, two connections', 'not_checked', tune, def('opened', 'return tune(sqlite3.connect(DB))'), send('c = sqlite3.connect(DB)')],
    ['a helper on one line, a variable of the same name', 'not_checked', 'c = sqlite3.connect(DB, timeout=5)\n', `def tune(c): ${wait(5000)}\n`, BARE],
    ['a lambda', 'not_checked', 'c = sqlite3.connect(DB, timeout=5)\n', `tune = lambda c: ${wait(5000)}\n`, BARE],
    ['from a function', 'not_checked', BARE, send('c = opened()', wait(5000)), def('look', 'c = sqlite3.connect(DB, timeout=5)')],
    ['self.db in another method', 'not_checked', SOUND, def('one', 'self.db = sqlite3.connect(DB)'), def('two', 'self.db.execute("PRAGMA busy_timeout = 5000")')],
    ['given, or a new one', 'not_checked', `def opened(old):\n    c = old or sqlite3.connect(DB)\n    ${wait(5000)}\n`, send('opened(sqlite3.connect(DB))')],
    ['given, or a new one, with if', 'not_checked', `def opened(c=None):\n    if c is None:\n        c = sqlite3.connect(DB)\n    ${wait(5000)}\n`, send('opened(sqlite3.connect(DB))')],
    ['a global that may be set already', 'not_checked', def('opened', 'global c', 'if not c: c = sqlite3.connect(DB)', wait(5000)), send('global c', 'c = sqlite3.connect(DB)')],
    ['a loop over two', 'not_checked', def('opened', 'a = sqlite3.connect(DB)', 'b = sqlite3.connect("x.db")', 'for c in (a, b):', `    ${wait(5000)}`)],
    ['a class around the connection', 'not_checked', SOUND, send('c = Store(sqlite3.connect(DB))', wait(5000))],
    ['a helper switches the wait off, two connections', 'not_checked', SOUND, `def fast(c):\n    ${wait(0)}\n`, send('c = sqlite3.connect(DB, timeout=5)')],
    ['name and value apart', 'not_checked', def('opened', 'c = sqlite3.connect(DB)', 'for k, v in (("busy_timeout", 5000),):', '    c.execute(f"PRAGMA {k} = {v}")')],
    ['settings in a variable', 'not_checked', def('opened', 'return sqlite3.connect(DB, **options)')],
    ['the function without a call', 'not_checked', 'opened = functools.partial(sqlite3.connect, DB)\n'],
    ['the imported function without a call', 'not_checked', 'from sqlite3 import connect\n', def('opened', 'return asyncio.to_thread(connect, DB)')],
  ]);
  const c = t14(HEAD + tune + def('opened', 'return tune(sqlite3.connect(DB))') + send('c = sqlite3.connect(DB)') + REST);
  assert.deepEqual(c.notChecked.map((n) => [n.file, n.line]), [['edge/worker.py', FIRST + 4]]);
  assert.match(c.reason, new RegExp(`PRAGMA busy_timeout .* in line ${FIRST + 4}, ${FIRST + 6} is not known`), 'names every connection it is about');
  // A connection without a time next to one that cannot be seen is still a finding when no PRAGMA can reach it.
  assert.deepEqual(t14(HEAD + def('opened', 'return sqlite3.connect(DB, **options)') + send('c = sqlite3.connect(DB)') + REST).findings.map((f) => f.line), [FIRST + 3]);
});

test('a time that SQLite reads as 0 is none', () => {
  // Read back with PRAGMA busy_timeout, Python 3.12: 0.0009, 2147484 and infinite seconds, 0.5 and 2147483648 milliseconds all give 0.
  const call = (time) => def('opened', `return sqlite3.connect(DB, timeout=${time})`);
  const pragma = (text) => def('opened', 'c = sqlite3.connect(DB, timeout=5)', `c.execute(${text})`, 'return c');
  judge([
    ...['False', '0.0009', '2147484', '3e6', 'float("inf")', 'math.inf', 'float(0)', '+0', '0 * 60'].map((time) => [time, [FIRST + 1], call(time)]),
    ...['True', '0.001', '2147483', 'float("5")', '5 * 60', 'max(0, 5)'].map((time) => [time, 'pass', call(time)]),
    ...['"PRAGMA busy_timeout = %d" % NONE', '"PRAGMA busy_timeout = {}".format(NONE)', '"PRAGMA busy_timeout = " + str(NONE)', 'f"PRAGMA busy_timeout = {NONE:d}"',
      '"PRAGMA busy_timeout = 0.5"', '"PRAGMA busy_timeout = 2147483648"', '"PRAGMA busy_timeout = off"'].map((text) => [text, [FIRST + 2], 'NONE = 0\n', pragma(text)]),
    ...['"PRAGMA busy_timeout = %d" % MS', '"PRAGMA %s = %d" % ("busy_timeout", MS)', '"PRAGMA busy_timeout = 0x10"', 'f"PRAGMA busy_timeout = {int(5 * 1000)}"'].map((text) => [text, 'pass', 'MS = 5000\n', pragma(text)]),
    ['a name of the class', [FIRST + 4], 'class A:\n    wait = 0\n    def opened(self):\n        ', 'c = 1\n        return sqlite3.connect(DB, timeout=self.wait)\n'],
    ['the same name in another class', 'pass', 'class A:\n    wait = 0\nclass B:\n    wait = 5\ndef opened():\n    return sqlite3.connect(DB, timeout=B.wait)\n'],
    ['a value that grows', 'pass', def('opened', 't = 0', 't += 5', 'return sqlite3.connect(DB, timeout=t)')],
  ]);
});

test('a wait time that callers give is read where they are in the file', () => {
  const opened = (usual) => `def opened(path, timeout${usual}):\n    return sqlite3.connect(path, timeout=timeout)\n`;
  judge([
    ['0 for everyone', [FIRST + 1], opened('=0'), send('c = opened(DB)')],
    ['0 with a type', [FIRST + 1], opened(': float = 0.0'), send('c = opened(DB)')],
    ['0, but nobody here calls it', 'not_checked', opened('=0')],
    ['given by name', 'pass', opened('=0'), send('c = opened(DB, timeout=30)')],
    ['given by place', 'pass', opened('=0'), send('c = opened(DB, 30)')],
    ['0 given', [FIRST + 1], opened('=30'), send('c = opened(DB, timeout=0)')],
    ['0 given by one of two', 'not_checked', opened('=30'), send('c = opened(DB, timeout=0)', 'd = opened(DB)')],
    ['nothing given', 'pass', opened('=30'), send('c = opened(DB)')],
    ...[['', [FIRST + 4]], [', 0', [FIRST + 4]], [', 5', 'pass']].map(([more, wanted]) => ['kept in self, called with' + more, wanted,
      'class A:\n    def __init__(self, path, wait=0):\n        self.wait = wait\n    def opened(self):\n        return sqlite3.connect(DB, timeout=self.wait)\n', send(`a = A(DB${more})`)]),
    ['a name that stands for itself', 'pass', 'A = B\nB = A\n', def('opened', 'return sqlite3.connect(DB, timeout=A)')],
    // Following every way through them would take days.
    ['two names that stand for each other in many places', [FIRST + 602], 'A = B\nB = A\n'.repeat(300), 'A = 0\n', def('opened', 'return sqlite3.connect(DB, timeout=A)')],
    ['the caller hands on a list', 'pass', opened('=0'), send('c = opened(*GIVEN)')],
    ['0 may be put into the PRAGMA', 'not_checked', `def opened(ms=0):\n    c = sqlite3.connect(DB, timeout=5)\n    c.execute(f"PRAGMA busy_timeout = {ms}")\n    return c\n`],
    ['a class', [FIRST + 2], 'class A:\n    def __init__(self, path, wait=5):\n        self.db = sqlite3.connect(path, wait)\n', send('a = A(DB, 0)')],
  ]);
});

test('a text about the PRAGMA is not the PRAGMA', () => {
  const bare = (line) => def('opened', 'c = sqlite3.connect(DB)', line, 'return c');
  judge([
    ...['c.executescript("-- PRAGMA busy_timeout = 5000\\nSELECT 1")', 'c.executescript("/* PRAGMA busy_timeout = 5000; */ SELECT 1")', 'print("PRAGMA busy_timeout = 5000")', 'log.info("busy_timeout = 5000 is set")',
      'assert c, "busy_timeout = 5000 is missing"', 'raise ValueError("busy_timeout = 5000 is missing")', 'text = "PRAGMA busy_timeout = 5000"'].map((line) => [line, [FIRST + 1], bare(line)]),
    ['after a comment', 'pass', bare('c.executescript("-- wait\\nPRAGMA busy_timeout = 5000")')],
    ['inside of print()', 'pass', bare('print(c.execute("PRAGMA busy_timeout = 5000").fetchone())')],
    ['a constant that nobody uses here', 'not_checked', 'SETUP = "PRAGMA busy_timeout = 5000"\n', BARE],
  ]);
});

test('a PRAGMA with a name of its own, and other ways to name a connection', () => {
  const each = (...lines) => [SOUND, send(...lines)];
  const bare = 'c = sqlite3.connect(DB)';
  judge([
    ['a constant, run on both', 'pass', 'SETUP = "PRAGMA busy_timeout = 5000"\n', def('opened', bare, 'c.execute(SETUP)', 'return c'), send(bare, 'c.execute(SETUP)')],
    ['a constant, run on one', [FIRST + 6], 'SETUP = "PRAGMA busy_timeout = 5000"\n', def('opened', bare, 'c.execute(SETUP)', 'return c'), send(bare)],
    ['a constant of the class', 'pass', SOUND, 'class A:\n    SETUP = "PRAGMA busy_timeout = 5000"\n    def __init__(self):\n        self.db = sqlite3.connect(DB)\n        self.db.execute(self.SETUP)\n'],
    ['a loop over PRAGMAs, two connections', 'pass', ...each(bare, 'for p in ("journal_mode = WAL", "busy_timeout = 5000"):', '    c.execute(f"PRAGMA {p}")')],
    ['a loop over PRAGMAs, only one of them', [FIRST + 6], def('opened', bare, 'for p in ("PRAGMA user_version", "PRAGMA busy_timeout = 5000"):', '    c.execute(p)', 'return c'), send(bare)],
    ['the text is replaced before it is run', [FIRST + 3], ...each(bare, 'sql = "PRAGMA busy_timeout = 5000"', 'sql = "SELECT 1"', 'c.execute(sql)')],
    ['the text is replaced only in a branch', 'not_checked', ...each(bare, 'sql = "PRAGMA busy_timeout = 5000"', 'if DB:', '    sql = "SELECT 1"', 'c.execute(sql)')],
    ['the same name for another text elsewhere', [FIRST + 6], def('opened', bare, 'sql = "PRAGMA busy_timeout = 5000"', 'c.execute(sql)'), send('sql = "SELECT 1"', bare, 'c.execute(sql)')],
    ['a constant that a helper gets as well', 'not_checked', 'SETUP = "PRAGMA busy_timeout = 5000"\n', def('opened', bare, 'c.execute(SETUP)', 'return c'), send(bare, 'tune(c, SETUP)')],
    ['a global name', 'pass', SOUND, send('global c', bare, wait(5000))],
    ['self.db only in a branch', 'not_checked', ...each('if DB:', '    self.db = sqlite3.connect(DB)', 'self.db.execute("PRAGMA busy_timeout = 5000")', bare)],
    [':= in if', 'pass', ...each('if (c := sqlite3.connect(DB)):', `    ${wait(5000)}`)],
    [':= on another one', [FIRST + 3], ...each(bare, `if d := sqlite3.connect(DB): d.execute('PRAGMA busy_timeout = 5000')`)],
    [':= and execute', 'pass', ...each(`(c := sqlite3.connect(DB)).execute('PRAGMA busy_timeout = 5000')`)],
    ['a function on one line', 'pass', SOUND, `def send(): c = sqlite3.connect(DB); ${wait(5000)}; return c\n`],
    ['two at once', [FIRST + 3], ...each(`c, d = sqlite3.connect(DB, timeout=5), sqlite3.connect(DB)`, wait(5000))],
    ['or inside of the call', 'pass', ...each('c = sqlite3.connect(DB or "x.db")', wait(5000))],
    ['a lambda inside of the call', 'pass', ...each(`sqlite3.connect(DB, factory=lambda *a: 0).execute('PRAGMA busy_timeout = 5000')`)],
    ['for inside of brackets', 'not_checked', ...each(bare, 'd = sqlite3.connect(DB)', `[${wait(5000)} for c in (c, d)]`)],
    ['0 in one of two branches', [FIRST + 3], ...each(bare, 'if DB:', `    ${wait(0)}`, 'else:', `    ${wait(5000)}`)],
    ['0 in a branch, and a time after it', 'pass', ...each(bare, `if DB: ${wait(0)}`, wait(5000))],
    ['opened again, the PRAGMA comes in the next round', 'not_checked', ...each('c = sqlite3.connect(DB, timeout=5)', 'while True:', `    ${wait(5000)}`, '    c = sqlite3.connect(DB)')],
    ['a helper, one in memory', 'not_checked', `def tune(c): ${wait(5000)}\n`, BARE, send('tune(sqlite3.connect(":memory:"))')],
  ]);
  // Names that stand for each other in many branches must not take long.
  const start = performance.now();
  judge([['many', 'pass', def('opened', bare, 'd = c', ...Array(300).fill(['if DB: c = d', 'if DB: d = c']).flat(), wait(5000), 'return c')]]);
  assert.ok(performance.now() - start < 20000);
});

test('other ways to open a file', () => {
  judge([
    ['import *', [FIRST + 1], 'from sqlite3 import *\n', 'c = connect(DB)\n'],
    ['sqlite3.Connection()', [FIRST], 'c = sqlite3.Connection(DB)\n'],
    ['sqlite3.Connection() with a time', 'pass', 'c = sqlite3.Connection(DB, 5)\n'],
    ['Connection as a type', 'not_applicable', 'def f(c: sqlite3.Connection) -> None: c.commit()\n'],
    ['a class made from it', 'not_checked', 'class A(sqlite3.Connection): pass\nc = A(DB)\n'],
    ['a class made from it as factory', 'pass', 'class A(sqlite3.Connection): pass\nc = sqlite3.connect(DB, timeout=5, factory=A)\n'],
    ['getattr', 'not_checked', 'c = getattr(sqlite3, "connect")(DB)\n'],
    ['the module under a name given later', 'not_checked', 'lite = sqlite3\nc = lite.connect(DB)\n'],
    ['in memory unless a file is named', [FIRST], 'c = sqlite3.connect(os.environ.get("DB", ":memory:"))\n'],
    ['in memory by a name', 'not_applicable', 'MEMORY = ":memory:"\nc = sqlite3.connect(MEMORY)\n'],
    ['read-only by a name', 'not_applicable', 'def look(p):\n    uri = f"file:{p}?mode=ro"\n    return sqlite3.connect(uri, uri=True)\n'],
    ['mode=ro is a part of the name without uri=True', [FIRST], 'c = sqlite3.connect(f"file:{DB}?mode=ro")\n'],
    ['mode=ro only sometimes', [FIRST], 'c = sqlite3.connect(DB + ("?mode=ro" if LOOK else ""), uri=True)\n'],
    ['quotes inside of an f-string', [FIRST + 1], 'a = sqlite3.connect(f"{d["path"]}/x.db", timeout=5)\nb = sqlite3.connect(f"{d["path"]}/x.db")\n'],
  ]);
  // A program that asks and also changes is not a mere reader.
  for (const text of ['DROP TABLE q', 'UPDATE {T} AS t SET a = 1']) {
    assert.equal(t14(`import sqlite3\nc = sqlite3.connect(DB)\nc.execute("SELECT 1")\nc.execute(f"${text}")\n`).status, 'fail', text);
  }
  assert.equal(t14('import sqlite3\nc = sqlite3.connect(DB)\nc.execute("SELECT a FROM t")\n').status, 'not_applicable');
});

test('a PRAGMA in another file counts as not seen when the two files work together', () => {
  const files = (list) => evaluateControls({ root: '.', files: list.map(([path, text]) => ({ path, kind: 'python', text })), skipped: [], skippedByReason: {}, unicodeFindings: [] }).controls.find((c) => c.id === 'T14');
  const db = (more, line) => ['edge/db.py', HEAD + more + `def opened():\n    ${line}\n` + REST];
  const tune = `def tune(c):\n    ${wait(5000)}\n    return c\n`;
  const helper = files([db('from tune import tune\n', 'return tune(sqlite3.connect(DB))'), ['edge/tune.py', tune]]);
  assert.equal(helper.status, 'not_checked');
  assert.match(helper.reason, /PRAGMA busy_timeout is run in edge\/tune\.py, .* line 5 is not known/);
  assert.equal(files([db('', 'return sqlite3.connect(DB)'), ['edge/send.py', `from db import opened\nc = opened()\n${wait(5000)}\n`]]).status, 'not_checked');
  // Not this one: no connection goes from one file to the other.
  assert.equal(files([db('', 'return sqlite3.connect(DB)'), ['edge/tune.py', tune]]).status, 'fail');
  assert.equal(files([db('from tune import other\n', 'return sqlite3.connect(DB)'), ['edge/tune.py', tune]]).status, 'fail');
  assert.equal(files([db('from tune import tune\n', 'return tune(sqlite3.connect(DB, timeout=5))'), ['edge/tune.py', tune]]).status, 'pass');
});
