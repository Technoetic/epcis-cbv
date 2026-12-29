'use strict';

// GRANT ... ON ALL FUNCTIONS IN SCHEMA ... TO PUBLIC does not name the functions that it
// opens, and ALTER FUNCTION ... RESET ALL does not name the search_path that it takes away.
// In a .sql file both count. In a program or a shell script nobody knows whether they run,
// so T18 is not_checked there. What each statement does was tried out on PostgreSQL 17.
// Every group also holds neighbours that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');
const { checkExitCode } = require('../scripts/epcis.cjs');

const F = ([name, text]) => ({ path: name, kind: classifyFile(name), text });
const check = (files) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' });

const SAFE = 'SET search_path = pg_catalog, pg_temp';
const definer = (name, args = '') => `CREATE FUNCTION ${name}(${args}) RETURNS int LANGUAGE sql SECURITY DEFINER ${SAFE} AS 'select 1';\n`;
const plain = (name) => `CREATE FUNCTION ${name}() RETURNS int LANGUAGE sql AS 'select 1';\n`;
const NONE = `CREATE SCHEMA audit;\nCREATE SCHEMA web;\nCREATE SCHEMA "Audit";\n${plain('web.touch')}${plain('audit.n')}`;
// audit.f() and audit.g() run with the rights of their owner, and only for those who were given the right.
const CLOSED = `${NONE}${definer('audit.f')}REVOKE ALL ON FUNCTION audit.f() FROM PUBLIC;\n${definer('audit.g', 'a numeric(10,2), b text')}REVOKE ALL ON FUNCTION audit.g(numeric, text) FROM PUBLIC;\n`;
const OPEN = NONE + definer('audit.f');
const PROCEDURE = `CREATE PROCEDURE audit.p() LANGUAGE sql SECURITY DEFINER ${SAFE} AS 'select 1';\n`;

const ALL = 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO PUBLIC';
const TAKEN = 'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA audit FROM PUBLIC';
const RESET = 'ALTER FUNCTION audit.f() RESET ALL';

// The same statements in each kind of file that is read for SQL.
const each = (list, make) => list.map(make).join('');
const joined = (list) => each(list, (s) => `${s};\n`);
const escaped = (s) => s.replace(/"/g, '\\"').replace(/\n/g, ' ');
const KINDS = {
  Python: (l) => ['alembic/versions/0009.py', `def upgrade():\n${each(l, (s) => `    op.execute("${escaped(s)}")\n`)}`],
  'Python, one text': (l) => ['tools/a.py', `SQL = """\n${joined(l)}"""\ncur.execute(SQL)\n`],
  'Python, a string for each word': (l) => ['tools/b.py', each(l, (s) => `cur.execute(${s.split(/\s+/).map((w) => `"${escaped(w)} "`).join('\n    ')})\n`)],
  JavaScript: (l) => ['src/a.js', each(l, (s) => `await db.query('${s.replace(/\n/g, ' ')}');\n`)],
  'JavaScript, a list on one line': (l) => ['src/b.js', `for (const q of [${l.map((s) => `'${s.replace(/\n/g, ' ')}'`).join(', ')}]) await db.query(q);\n`],
  TypeScript: (l) => ['src/a.ts', `export const up = (db: Db) => db.query(\`\n${joined(l)}\`);\n`],
  Java: (l) => ['src/A.java', `class A {\n  void run(Statement st) throws SQLException {\n${each(l, (s) => `    st.execute("${escaped(s)}");\n`)}  }\n}\n`],
  Ruby: (l) => ['db/migrate/1_a.rb', `class A < ActiveRecord::Migration[7.1]\n  def up\n${each(l, (s) => `    execute <<~SQL\n      ${s}\n    SQL\n`)}  end\nend\n`],
  Go: (l) => ['cmd/a.go', `func rights(db *sql.DB) {\n${each(l, (s) => `\tdb.Exec(\`${s}\`)\n`)}}\n`],
  'C#': (l) => ['Migrations/A.cs', `protected override void Up(MigrationBuilder m)\n{\n${each(l, (s) => `    m.Sql(@"${s.replace(/"/g, '""')}");\n`)}}\n`],
  PHP: (l) => ['database/a.php', `<?php\n${each(l, (s) => `DB::statement('${s}');\n`)}`],
  'psql -c "': (l) => ['deploy/a.sh', `#!/bin/sh\n${each(l, (s) => `psql -d mes -c "${escaped(s)}"\n`)}`],
  'psql -c ", a line for each word': (l) => ['deploy/d.sh', `#!/bin/sh\n${each(l, (s) => `psql -d mes -c "${escaped(s).split(/\s+/).join(' \\\n    ')}"\n`)}`],
  "psql -c '": (l) => ['deploy/b.sh', `#!/bin/sh\n${each(l, (s) => `psql -d mes -c '${s}'\n`)}`],
  'here-document': (l) => ['deploy/c.sh', `#!/bin/sh\npsql -d mes <<'EOF'\n${joined(l)}EOF\n`],
  Compose: (l) => ['docker-compose.yml', `services:\n  setup:\n    image: postgres:17\n    command: ["psql", ${l.map((s) => `"-c", "${escaped(s)}"`).join(', ')}]\n`],
  YAML: (l) => ['deploy/setup.yml', `- hosts: db\n  tasks:\n${each(l, (s) => `    - shell: psql -c '${s.replace(/\n/g, ' ')}'\n`)}`],
  Dockerfile: (l) => ['Dockerfile', `FROM postgres:17\n${each(l, (s) => `RUN psql -c "${escaped(s)}"\n`)}`],
};

// What T18 says about a project with one file more. A doubt has to name the line of a statement in that file.
function judge(project, [name, text]) {
  const { status, notChecked } = check([F(['sql/01_functions.sql', project]), F([name, text])]).controls.find((c) => c.id === 'T18');
  const lines = text.split('\n');
  if (status === 'not_checked' && !notChecked.every((x) => x.file === name && /\b(?:grant|revoke|alter|execute|select|call)\b/i.test(lines[x.line - 1]))) return 'not_checked elsewhere';
  return status;
}
function table(rows, kinds = Object.keys(KINDS)) {
  const wrong = [];
  for (const [project, want, ...list] of rows) {
    for (const kind of kinds) {
      const got = judge(project, KINDS[kind](list));
      if (got !== want) wrong.push(`${kind}: ${got}, expected ${want}: ${list.join('; ')}`);
    }
  }
  assert.deepEqual(wrong, []);
}

test('a program that lets PUBLIC run all functions of a schema is not_checked, in every kind of file', () => {
  table([
    [CLOSED, 'not_checked', ALL],
    [CLOSED, 'not_checked', ALL, TAKEN],
    [CLOSED, 'not_checked', TAKEN, ALL],
    [CLOSED, 'pass', TAKEN],
    [CLOSED, 'pass', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO app_role'],
    [CLOSED, 'pass', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA web TO PUBLIC'],
    [NONE, 'not_applicable', ALL],
  ]);
});

test('the grant is found in every spelling', () => {
  const grant = (what, to = 'PUBLIC', right = 'EXECUTE') => [CLOSED, 'not_checked', `GRANT ${right} ON ALL ${what} TO ${to}`];
  table([
    ...['FUNCTIONS IN SCHEMA audit', 'ROUTINES IN SCHEMA audit', 'FUNCTIONS IN SCHEMA web, audit', 'FUNCTIONS IN SCHEMA audit,web', 'FUNCTIONS IN SCHEMA "audit"',
      'FUNCTIONS IN SCHEMA "web", "audit"', 'FUNCTIONS IN SCHEMA AUDIT', 'FUNCTIONS\n  IN SCHEMA audit'].map((what) => grant(what)),
    ...['app_role, PUBLIC', 'PUBLIC, app_role', 'public', '"app_role", PUBLIC', '"public"', 'app_role, "public"', 'GROUP PUBLIC'].map((to) => grant('FUNCTIONS IN SCHEMA audit', to)),
    ...['ALL', 'ALL PRIVILEGES', 'execute'].map((right) => grant('FUNCTIONS IN SCHEMA audit', 'PUBLIC', right)),
    // PostgreSQL refuses WITH GRANT OPTION for PUBLIC, and ALL PROCEDURES opens no function. In a .sql file
    // both are a finding all the same, so a program with one of them does not pass either.
    grant('FUNCTIONS IN SCHEMA audit', 'PUBLIC WITH GRANT OPTION'),
    grant('PROCEDURES IN SCHEMA audit'),
    // Neither PUBLIC nor these functions, or another right.
    ...['GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO app_role WITH GRANT OPTION', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO "PUBLIC"', 'GRANT USAGE ON SCHEMA audit TO PUBLIC', 'GRANT EXECUTE ON FUNCTION audit.n() TO PUBLIC',
      'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "Audit" TO PUBLIC', 'REVOKE GRANT OPTION FOR EXECUTE ON ALL FUNCTIONS IN SCHEMA audit FROM PUBLIC'].map((s) => [CLOSED, 'pass', s]),
  ]);
  // A schema may have the name public.
  const own = `${definer('f')}REVOKE ALL ON FUNCTION f() FROM PUBLIC;\n`;
  const all = (schema, to = 'PUBLIC') => `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${to}`;
  table([[own, 'not_checked', all('public')], [own, 'pass', all('public', 'app_role')], [CLOSED, 'pass', all('public')]]);
  // A capital letter belongs to the name.
  const upper = `${NONE}${definer('"Audit".f')}REVOKE ALL ON FUNCTION "Audit".f() FROM PUBLIC;\n`;
  table([[upper, 'not_checked', all('"Audit"')], [upper, 'pass', all('audit')], [upper, 'pass', all('Audit')]]);
});

test('a comment inside the statement, and GROUP in front of a role, do not hide it', () => {
  table([
    [CLOSED, 'not_checked', 'GRANT EXECUTE ON FUNCTION audit.f()  -- open to everyone\n  TO PUBLIC'],
    [CLOSED, 'not_checked', 'GRANT EXECUTE ON FUNCTION web.touch(),  -- called from the terminal; twice\n  audit.f()  /* open to all */\n  TO PUBLIC'],
    [CLOSED, 'not_checked', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit  -- see to it\n  TO PUBLIC'],
    [CLOSED, 'not_checked', 'GRANT EXECUTE ON FUNCTION audit.f() TO app_role,  -- terminals, reports\n  report_role /* offices */, PUBLIC'],
    [CLOSED, 'not_checked', 'GRANT EXECUTE /* on request */ ON FUNCTION audit.f() TO /* all */ PUBLIC'],
    [OPEN, 'not_checked', 'REVOKE ALL ON FUNCTION audit.f()  -- called from the report server only\n  FROM PUBLIC'],
    [CLOSED, 'not_checked', 'ALTER FUNCTION audit.f()  -- the owner to be\n  RESET ALL'],
    // What stands in the comment is not run.
    [CLOSED, 'pass', 'GRANT EXECUTE ON FUNCTION audit.f() TO app_role  -- not to a, PUBLIC'],
    [CLOSED, 'pass', 'GRANT EXECUTE ON FUNCTION audit.f() TO app_role  /* , PUBLIC */'],
    [CLOSED, 'pass', 'GRANT EXECUTE ON FUNCTION audit.n()  -- audit.f() is open to nobody\n  TO PUBLIC'],
    [CLOSED, 'pass', 'GRANT USAGE ON SCHEMA audit  -- on function audit.f() to app_role\n  TO GROUP app_role, PUBLIC'],
    [OPEN, 'fail', 'REVOKE ALL ON FUNCTION audit.f() FROM app_role  -- not from a, PUBLIC'],
  ], ['Python, one text', 'TypeScript', 'Go', 'C#', 'here-document']);
  table([
    ...['GROUP app_role, PUBLIC', 'app_role, GROUP report_role, GROUP PUBLIC', 'group app_role, "report_role", "public"'].map((roles) => [CLOSED, 'not_checked', `GRANT EXECUTE ON FUNCTION audit.f() TO ${roles}`]),
    [CLOSED, 'not_checked', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO GROUP app_role, PUBLIC'],
    [CLOSED, 'pass', 'GRANT EXECUTE ON FUNCTION audit.f() TO GROUP app_role, GROUP report_role'],
    [CLOSED, 'pass', 'GRANT EXECUTE ON FUNCTION audit.n() TO GROUP app_role, PUBLIC'],
  ]);
  // This -- belongs to the shell command that the program starts.
  for (const [want, name] of [['not_checked', 'f'], ['pass', 'n']]) assert.equal(judge(CLOSED, ['a.py', `subprocess.run("kubectl exec pod -- psql -c 'GRANT EXECUTE ON FUNCTION audit.${name}() TO PUBLIC'", shell=True)\n`]), want);
});

test('ALL FUNCTIONS leaves procedures alone, and no function is closed by ALL PROCEDURES', () => {
  const closed = `${NONE}${PROCEDURE}REVOKE ALL ON PROCEDURE audit.p() FROM PUBLIC;\n`;
  const all = (what, end = 'TO PUBLIC') => `${end === 'TO PUBLIC' ? 'GRANT' : 'REVOKE'} EXECUTE ON ALL ${what} IN SCHEMA audit ${end}`;
  table([
    [closed, 'pass', ALL],
    [closed, 'not_checked', all('PROCEDURES')],
    [closed, 'not_checked', all('ROUTINES')],
    // The .sql files leave it open, and the program may close it.
    [OPEN, 'not_checked', TAKEN],
    [OPEN, 'not_checked', all('ROUTINES', 'FROM PUBLIC')],
    [OPEN, 'fail', all('PROCEDURES', 'FROM PUBLIC')],
    [NONE + PROCEDURE, 'fail', TAKEN],
    [NONE + PROCEDURE, 'not_checked', all('PROCEDURES', 'FROM PUBLIC')],
    [OPEN, 'fail', 'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA web FROM PUBLIC'],
    [OPEN, 'fail', 'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA audit FROM app_role'],
    [OPEN, 'fail', 'REVOKE GRANT OPTION FOR EXECUTE ON FUNCTION audit.f() FROM PUBLIC'],
  ]);
});

test('a program that resets the search_path of a function is not_checked, in every kind of file', () => {
  table([
    [CLOSED, 'not_checked', RESET],
    [CLOSED, 'not_checked', 'ALTER FUNCTION audit.f() RESET search_path'],
    [CLOSED, 'not_checked', RESET, `ALTER FUNCTION audit.f() ${SAFE}`],
    [CLOSED, 'pass', 'ALTER FUNCTION audit.f() RESET work_mem'],
    [CLOSED, 'pass', 'ALTER FUNCTION web.touch() RESET ALL'],
    [CLOSED, 'pass', `ALTER FUNCTION audit.f() ${SAFE}`],
    [NONE, 'not_applicable', RESET],
  ]);
});

test('the reset is found in every spelling', () => {
  const upper = `${NONE}${definer('"Audit".f')}REVOKE ALL ON FUNCTION "Audit".f() FROM PUBLIC;\n`;
  table([
    [upper, 'not_checked', 'ALTER FUNCTION "Audit".f() RESET ALL'],
    [upper, 'pass', 'ALTER FUNCTION audit.f() RESET ALL'],
    ...['FUNCTION audit.f RESET ALL', 'FUNCTION audit.f RESET search_path', 'ROUTINE audit.f() RESET ALL', 'FUNCTION "audit".f() RESET ALL', 'FUNCTION audit.f()\n  RESET\n  ALL',
      'FUNCTION audit.g(numeric(10,2), text) RESET ALL', 'FUNCTION audit.g(numeric(10,2), text) RESET search_path', 'FUNCTION audit.f() COST 10 RESET ALL',
      'FUNCTION audit.f() SET search_path TO DEFAULT', 'FUNCTION audit.f() SET search_path=DEFAULT'].map((what) => [CLOSED, 'not_checked', `ALTER ${what}`]),
    ...['FUNCTION audit.n RESET ALL', 'FUNCTION "Audit".f() RESET ALL', 'FUNCTION f(int) RESET ALL', 'FUNCTION audit.f() SET work_mem TO DEFAULT'].map((what) => [CLOSED, 'pass', `ALTER ${what}`]),
  ]);
  // The .sql files set none. The program may set one, but not with DEFAULT.
  const loose = `${NONE}${definer('audit.f').replace(` ${SAFE}`, '')}REVOKE ALL ON FUNCTION audit.f() FROM PUBLIC;\n`;
  table([[loose, 'not_checked', `ALTER FUNCTION audit.f() ${SAFE}`], [loose, 'fail', 'ALTER FUNCTION audit.f() SET search_path TO DEFAULT']]);
});

test('a statement that goes on behind the escape for a line break or a tab is found', () => {
  const kinds = {
    JavaScript: (s) => ['a.js', `await db.query('${s}');\n`],
    Python: (s) => ['a.py', `cur.execute("${s}")\n`],
    Java: (s) => ['A.java', `st.execute("${s}");\n`],
    Go: (s) => ['a.go', `db.Exec("${s}")\n`],
    shell: (s) => ['a.sh', `psql -c $'${s}'\n`],
  };
  const wrong = [];
  for (const [kind, make] of Object.entries(kinds)) {
    for (const gap of ['\\n', '\\r\\n', '\\t']) {
      for (const [want, s] of [['not_checked', `ALTER FUNCTION audit.f()${gap}RESET ALL`], ['pass', `ALTER FUNCTION audit.n()${gap}RESET ALL`], ['pass', `SELECT 1;${gap}RESET ALL`]]) {
        const got = judge(CLOSED, make(s));
        if (got !== want) wrong.push(`${kind}: ${got}, expected ${want}: ${s}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('a command behind -- is read, a comment of SQL behind -- is not', () => {
  const run = 'kubectl exec -n mes pg-0 -- psql -d mes';
  const wrong = [];
  for (const [want, statement] of [['not_checked', ALL], ['not_checked', RESET], ['pass', ALL.replace('PUBLIC', 'app_role')]]) {
    for (const [name, text] of [
      ['a.sh', `${run} -c "${statement}"\n`],
      ['a.sh', `${run} -tA --command='${statement};'\n`],
      ['a.sh', `${run} \\\n  -c "${statement}"\n`],
      ['a.sh', `kubectl exec "$(kubectl get pod -l app=db -o name)" \\\n  -- psql -c "${statement}"\n`],
      ['a.sh', `kubectl exec pg-0 -- bash -c "psql -c \\"${statement}\\""\n`],
      ['a.sh', `${run} <<< "${statement}"\n`],
      ['a.ps1', `${run} -c "${statement}"\n`],
      ['.gitlab-ci.yml', `rights:\n  script:\n    - ${run} -c "${statement}"\n`],
      ['Dockerfile', `FROM postgres:17\nCMD ${run} -c "${statement}"\n`],
      // A line with nothing behind the -- does not take the next one with it.
      ['a.sh', `psql <<'EOF'\n--\n${statement};\nEOF\n`],
    ]) {
      const got = judge(CLOSED, [name, text]);
      if (got !== want) wrong.push(`${got}, expected ${want}: ${text}`);
    }
  }
  const here = (lines) => ['a.sh', `psql -d mes <<'EOF'\n${lines}\nEOF\n`];
  for (const file of [
    here(`-- ${ALL};\nSELECT 1;`),
    here(`  -- once: psql -c "${ALL}"\nSELECT 1;`),
    here(`SELECT 1; -- ${ALL};`),
    here(`SELECT 1; -- once: psql -c "${ALL}"`),
    here(`SELECT 1 -- ${ALL}\n;`),
    ['a.sh', `kubectl exec -i pg-0 -- psql <<'EOF'\n-- ${ALL};\nSELECT 1;\nEOF\n`],
    ['a.yml', `data:\n  init.sql: |\n    SELECT 1; -- ${ALL};\n    -- ${ALL};\n`],
  ]) {
    const got = judge(CLOSED, file);
    if (got !== 'pass') wrong.push(`${got}, expected pass: ${file[1]}`);
  }
  assert.deepEqual(wrong, []);
});

test('a name that the program puts in can be every function', () => {
  const files = {
    'the schema': ['a.py', 'cur.execute(f"GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA {schema} TO PUBLIC")\n'],
    'the schema, shell': ['a.sh', 'psql -c "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA $SCHEMA TO PUBLIC"\n'],
    'the function': ['a.js', 'await db.query(`ALTER FUNCTION ${name} RESET ALL`);\n'],
    'the arguments': ['b.js', 'await db.query(`ALTER FUNCTION audit.g(${args}) RESET ALL`);\n'],
  };
  for (const [label, file] of Object.entries(files)) assert.equal(judge(CLOSED, file), 'not_checked', label);
  assert.equal(judge(CLOSED, ['a.js', 'await db.query(`ALTER FUNCTION web.touch(${args}) RESET ALL`);\n']), 'pass');
  // Without its schema the name means either of two functions, whichever stands in front in the search_path.
  const two = `${CLOSED}${definer('web.f')}REVOKE ALL ON FUNCTION web.f() FROM PUBLIC;\n`;
  for (const s of ['ALTER FUNCTION f() RESET ALL', 'GRANT EXECUTE ON FUNCTION f() TO PUBLIC']) assert.equal(judge(two, KINDS.Python([s])), 'not_checked', s);
});

test('a name that is put together in the notation of a language can be every function', () => {
  const all = (s) => `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO PUBLIC`;
  const java = (sql) => ['A.java', `st.execute("${sql}");\n`];
  const php = (sql) => ['a.php', `<?php\n$pdo->exec('${sql}');\n`];
  const here = (sql) => ['a.sh', `psql -v schema=audit <<'EOF'\n${sql}\nEOF\n`];
  const wrong = [];
  for (const [want, [name, text]] of [
    ['not_checked', java('ALTER FUNCTION " + schema + "." + name + "() RESET ALL')],
    ['not_checked', java('GRANT EXECUTE ON FUNCTION " + schema + "." + name + "() TO PUBLIC')],
    ['not_checked', java('ALTER FUNCTION " + rs.getString("signature") + " RESET ALL')],
    ['not_checked', java(all('\\"" + schema + "\\"'))],
    ['not_checked', java('ALTER FUNCTION audit.g(" + rs.getString("args") + ") RESET ALL')],
    ['not_checked', java('ALTER FUNCTION audit.f() COST " + cfg.get("cost") + " RESET ALL')],
    ['not_checked', java('GRANT EXECUTE ON FUNCTION web.touch(), " + rs.getString("signature") + " TO PUBLIC')],
    ['not_checked', java('GRANT EXECUTE ON FUNCTION \\"audit\\"." + cfg.get("name") + "() TO PUBLIC')],
    ['not_checked', java('GRANT EXECUTE ON FUNCTION web.touch(" + cfg.get("args") + "), audit." + name + "() TO PUBLIC')],
    ['not_checked', ['A.cs', `cmd.CommandText = "${all('" + r["schema"] + "')}";\n`]],
    ['not_checked', php(all("'.$schema.'"))],
    ['not_checked', php(all("' . $this->schema . '"))],
    ['not_checked', ['a.go', `db.Exec(fmt.Sprintf("${all('%[1]s')}", schema))\n`]],
    ['not_checked', ['a.js', 'await db.query(`ALTER FUNCTION "${schema}".f() RESET ALL`);\n']],
    ['not_checked', ['a.js', `await db.query(\`${all('${s ? `"${s}"` : "audit"}')}\`);\n`]],
    ['not_checked', ['a.js', `await db.query('GRANT EXECUTE ON FUNCTION web.touch(), "audit".f() TO PUBLIC');\n`]],
    ['not_checked', ['a.rb', `execute <<~SQL\n  ${all('"web", #{names.map { |s| "\\"#{s}\\"" }.join(", ")}, "#{other}"')}\nSQL\n`]],
    ['not_checked', ['a.sh', `psql -c '${all("'$SCHEMA'")}'\n`]],
    ['not_checked', ['a.bat', `psql -c "${all('!SCHEMA!')}"\r\n`]],
    ['not_checked', ['a.sh', 'for kind in TABLES FUNCTIONS; do\n  psql -c "GRANT ALL ON ALL $kind IN SCHEMA audit TO PUBLIC"\ndone\n']],
    ['not_checked', here(`${all(':schema')};`)],
    ['not_checked', here("SELECT 'ALTER FUNCTION ' || oid::regprocedure || ' RESET ALL' FROM pg_proc \\gexec")],
    ['not_checked', ['a.py', `cur.execute("""DO $$ BEGIN EXECUTE format('${all('%I')}', s); END $$""")\n`]],
    // Rights for a role, and a function that is of no concern.
    ['pass', java('GRANT EXECUTE ON FUNCTION " + schema + "." + name + "() TO app_role')],
    ['pass', java('GRANT USAGE ON SCHEMA " + rs.getString("schema") + " TO PUBLIC')],
    ['pass', java('ALTER FUNCTION web.touch(" + rs.getString("args") + ") RESET ALL')],
    ['pass', java('ALTER FUNCTION web.touch() COST " + cfg.get("cost") + " RESET ALL')],
    ['pass', java('GRANT EXECUTE ON FUNCTION web.touch(" + cfg.get("args") + "), audit." + name + "() TO app_role')],
    ['pass', ['a.js', `await db.query(\`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${'${s ? `"${s}"` : "audit"}'} TO app_role\`);\n`]],
    ['pass', java('GRANT EXECUTE ON FUNCTION web.touch(), \\"audit\\".n() TO PUBLIC')],
    ['pass', ['a.sh', 'for kind in TABLES SEQUENCES; do\n  psql -c "GRANT ALL ON ALL $kind IN SCHEMA audit TO PUBLIC"\ndone\n']],
    // A message for a reader names no function.
    ['pass', ['a.js', "log('ALTER FUNCTION ... RESET ALL takes the search_path away');\nlog('GRANT EXECUTE ON FUNCTION <name> TO PUBLIC');\n"]],
    ['pass', ['a.py', "print('alter function ')\nprint('reset all')\n"]],
  ]) {
    const got = judge(CLOSED, [name, text]);
    if (got !== want) wrong.push(`${got}, expected ${want}: ${text}`);
  }
  assert.deepEqual(wrong, []);
});

test('a statement ends where the next one begins, with or without a semicolon', () => {
  const role = 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO app_role';
  table([
    [CLOSED, 'not_checked', 'GRANT USAGE ON SCHEMA audit TO app_role', ALL],
    [CLOSED, 'not_checked', 'REVOKE ALL ON SCHEMA audit FROM app_role', ALL],
    [CLOSED, 'not_checked', 'GRANT USAGE ON SCHEMA audit TO app_role', 'GRANT EXECUTE ON FUNCTION audit.f() TO PUBLIC'],
    [CLOSED, 'not_checked', 'ALTER FUNCTION audit.n() OWNER TO app_role', RESET],
    [CLOSED, 'not_checked', 'ALTER FUNCTION audit.n() COST 10', RESET],
    [CLOSED, 'pass', role, 'GRANT USAGE ON SCHEMA audit TO PUBLIC'],
    [CLOSED, 'pass', role, 'GRANT USAGE ON SCHEMA audit TO other_role, PUBLIC'],
    [CLOSED, 'pass', role, 'REVOKE EXECUTE ON FUNCTION audit.n() FROM PUBLIC'],
    [CLOSED, 'pass', role, 'SELECT id FROM public.items'],
    [CLOSED, 'pass', role, 'SELECT a.id FROM web.a, public.b'],
    // RESET ALL alone, and for a role or a database, changes no function.
    [CLOSED, 'pass', 'ALTER FUNCTION audit.f() OWNER TO app_role', 'RESET ALL'],
    [CLOSED, 'pass', 'ALTER FUNCTION audit.f() RENAME TO f2', 'RESET ALL'],
    [CLOSED, 'pass', 'ALTER FUNCTION audit.f() SET SCHEMA web', 'RESET ALL'],
    [CLOSED, 'pass', `ALTER FUNCTION audit.f() ${SAFE}`, 'RESET ALL'],
    [CLOSED, 'pass', 'RESET ALL', 'ALTER ROLE app_role RESET ALL', 'ALTER DATABASE mes RESET ALL'],
  ]);
});

test('default privileges count for a function that has no REVOKE of its own', () => {
  const closed = `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;\n${OPEN}`;
  const given = (what, where = '') => `ALTER DEFAULT PRIVILEGES${where} GRANT ${what}`;
  table([
    ...[given('EXECUTE ON FUNCTIONS TO PUBLIC'), given('ALL ON ROUTINES TO PUBLIC'), given('EXECUTE ON FUNCTIONS TO app_role, PUBLIC'), given('EXECUTE ON FUNCTIONS TO PUBLIC', ' IN SCHEMA web, audit'),
      given('EXECUTE ON FUNCTIONS TO PUBLIC', ' FOR ROLE app_role'), ALL].map((s) => [closed, 'not_checked', s]),
    ...[given('EXECUTE ON FUNCTIONS TO app_role'), given('SELECT ON TABLES TO PUBLIC'), given('EXECUTE ON FUNCTIONS TO PUBLIC', ' IN SCHEMA web')].map((s) => [closed, 'pass', s]),
    [closed, 'not_checked', given('EXECUTE ON FUNCTIONS TO app_role', ' IN SCHEMA web'), given('EXECUTE ON FUNCTIONS TO PUBLIC')],
    [CLOSED, 'pass', given('EXECUTE ON FUNCTIONS TO PUBLIC')],
    [OPEN, 'fail', given('EXECUTE ON FUNCTIONS TO PUBLIC')],
  ]);
  assert.equal(judge(closed, ['a.py', `cur.execute(f"${given('EXECUTE ON FUNCTIONS TO PUBLIC', ' IN SCHEMA {schema}')}")\n`]), 'not_checked');
  // A .sql file in its order opens only what is made after it. A script that is left out has no place in the order.
  const give = given('EXECUTE ON FUNCTIONS TO PUBLIC');
  for (const [want, ...file] of [
    ['pass', 'sql/99_later.sql', `${give};\n`],
    ['pass', 'sql/99_later.sql', `SELECT dblink_exec('dbname=mes', '${give}');\n`],
    ['not_checked', 'tools/cleanup.sql', `${give};\n`],
  ]) assert.equal(judge(closed, file), want, file.join(': '));
});

test('in a .sql file the statement counts, and what a script puts together is followed or told', () => {
  const later = (sql) => ['sql/99_later.sql', `${sql}\n`];
  const block = (body, declare = '') => later(`DO $$ ${declare}BEGIN ${body} END $$;`);
  const wrong = [];
  for (const [want, label, file] of [
    ['fail', 'grant', later(`${ALL};`)],
    ['pass', 'grant and revoke', later(`${ALL};\n${TAKEN};`)],
    ['pass', 'grant before the functions are made', ['sql/00_early.sql', `CREATE SCHEMA audit;\n${ALL};\n`]],
    ['fail', 'reset', later(`${RESET};`)],
    ['fail', 'reset without brackets', later('ALTER FUNCTION audit.f RESET ALL;')],
    ['pass', 'reset of the session, of a role and of a database', later('RESET ALL;\nALTER ROLE app_role RESET ALL;\nALTER DATABASE mes RESET ALL;')],
    ['fail', 'grant in EXECUTE', block(`EXECUTE '${ALL}';`)],
    ['fail', 'reset in EXECUTE', block(`EXECUTE '${RESET}';`)],
    ['fail', 'reset in a procedure that is called', later(`CREATE PROCEDURE web.p() LANGUAGE plpgsql AS $$ BEGIN ${RESET}; END $$;\nCALL web.p();`)],
    ['pass', 'reset in a procedure that is not called', later(`CREATE PROCEDURE web.p() LANGUAGE plpgsql AS $$ BEGIN ${RESET}; END $$;`)],
    ['not_checked', 'grant under a condition', block(`IF current_database() = 'x' THEN ${ALL}; END IF;`)],
    ['not_checked', 'reset under a condition', block(`IF current_database() = 'x' THEN ${RESET}; END IF;`)],
    ['not_checked', 'grant for every schema', block("FOR s IN SELECT nspname FROM pg_namespace LOOP EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO PUBLIC', s); END LOOP;", 'DECLARE s text; ')],
    ['not_checked', 'grant for every schema, a role and PUBLIC', block("FOR s IN SELECT nspname FROM pg_namespace LOOP EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO app_role, PUBLIC', s); END LOOP;", 'DECLARE s text; ')],
    ['not_checked', 'reset for every function', block("FOR s IN SELECT oid::regprocedure FROM pg_proc LOOP EXECUTE format('ALTER FUNCTION %s RESET ALL', s); END LOOP;", 'DECLARE s text; ')],
    ['not_checked', 'reset by gexec', later("SELECT format('ALTER FUNCTION %s RESET ALL', oid::regprocedure) FROM pg_proc WHERE prosecdef \\gexec")],
    ['not_checked', 'reset, psql variable', later('ALTER FUNCTION :name RESET ALL;')],
    ['not_checked', 'grant in another session', later(`SELECT dblink_exec('dbname=mes', '${ALL}');`)],
    ['not_checked', 'grant to the group PUBLIC in another session', later(`SELECT dblink_exec('dbname=mes', '${ALL.replace('PUBLIC', 'GROUP PUBLIC')}');`)],
    ['not_checked', 'grant to "public" in another session', later(`SELECT dblink_exec('dbname=mes', '${ALL.replace('PUBLIC', '"public"')}');`)],
    ['not_checked', 'reset in another session', later(`SELECT dblink_exec('dbname=mes', '${RESET}');`)],
    ['not_checked', 'reset in another language', later(`DO $$ plpy.execute("${RESET}") $$ LANGUAGE plpython3u;`)],
    ['not_checked', 'grant in another language, a role and PUBLIC', later('DO $$ plpy.execute("GRANT EXECUTE ON FUNCTION audit.f() TO app_role, PUBLIC") $$ LANGUAGE plpython3u;')],
    ['pass', 'a query of two tables in another language', later('DO $$ plpy.execute("SELECT a.id FROM web.a, public.b") $$ LANGUAGE plpython3u;')],
    ['pass', 'a query of a table in quotes in another language', later("DO $$ plpy.execute('SELECT id FROM \"public\".\"b\"') $$ LANGUAGE plpython3u;")],
    ['not_checked', 'grant in a script whose name leaves its purpose open', ['tools/cleanup.sql', `${ALL};\n`]],
    ['pass', 'the way back', ['sql/01_functions.down.sql', `${ALL};\n${RESET};\n`]],
    ['pass', 'words in a message', later("COMMENT ON SCHEMA audit IS 'never ALTER FUNCTION x RESET ALL';")],
  ]) {
    const got = judge(CLOSED, file);
    if (got !== want) wrong.push(`${label}: ${got}, expected ${want}`);
  }
  assert.deepEqual(wrong, []);
});

test('files that are not judged, the way back and other uses of the words stay quiet', () => {
  for (const [name, text] of [
    ['.github/workflows/setup.yml', `on: push\njobs:\n  a:\n    steps:\n      - run: psql -c '${ALL}'\n`],
    ['tests/rights.py', `cur.execute("${ALL}")\n`],
    ['docs/rights.md', `${ALL};\n${RESET};\n`],
    ['alembic/versions/0009.py', `def upgrade():\n    op.execute("SELECT 1")\n\n\ndef downgrade():\n    op.execute("${ALL}")\n    op.execute("${RESET}")\n`],
    ['a.py', `# ${ALL}\n# ${RESET}\nform.reset()\n`],
    ['a.js', "form.reset();\nconst help = 'Reset all filters of this function';\n"],
  ]) assert.equal(judge(CLOSED, [name, text]), 'pass', name);
});

test('a very long word in a program file does not hold the check up', () => {
  // A picture or a key as hexadecimal digits. A pattern that starts anew at every digit needs minutes for it.
  const start = Date.now();
  const digits = 'a1'.repeat(200000);
  for (const file of [['a.js', `const key = '${digits}';\ndb.query('SELECT id FROM public.items');\n`], ['a.py', `SQL = "SELECT id FROM public.items"\nKEY = "\\"${digits}"\n`]]) {
    assert.equal(judge(CLOSED, file), 'pass', file[0]);
  }
  assert.ok(Date.now() - start < 10000, `took ${Date.now() - start} ms`);
});

test('the exit code over the kits: 0 alone, 3 with such a program, 2 with such a .sql file', () => {
  const kit = (name) => scanWorkspace(path.join(__dirname, '..', 'kits', name)).files;
  const code = (files, ...more) => checkExitCode(check([...files, ...more.map(F)]), true);
  const [full, lite] = [kit('full'), kit('lite')];
  const reset = 'ALTER FUNCTION trace.add_month_partitions(int, date) RESET ALL';
  const role = 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO mes_app';
  assert.equal(code(full), 0);
  for (const s of [ALL, reset]) {
    for (const kind of ['Python', 'here-document']) assert.equal(code(full, KINDS[kind]([s])), 3, `${kind}: ${s}`);
    assert.equal(code(full, ['sql/99_later.sql', `${s};\n`]), 2, s);
  }
  assert.equal(code(full, KINDS.Python([role]), KINDS['here-document'](['RESET ALL'])), 0);
  // The Lite kit has no SECURITY DEFINER function.
  assert.equal(code(lite, KINDS.Python([ALL, RESET]), KINDS['here-document']([ALL, RESET])), 0);
});
