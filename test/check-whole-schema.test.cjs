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
    // PostgreSQL refuses WITH GRANT OPTION for PUBLIC. In a .sql file it is a finding all the same, so a
    // program with it does not pass either.
    grant('FUNCTIONS IN SCHEMA audit', 'PUBLIC WITH GRANT OPTION'),
    // Neither PUBLIC nor these functions, or another right.
    ...['GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA audit TO PUBLIC', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO app_role WITH GRANT OPTION', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO "PUBLIC"', 'GRANT USAGE ON SCHEMA audit TO PUBLIC', 'GRANT EXECUTE ON FUNCTION audit.n() TO PUBLIC',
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

test('a .sql file tells functions from procedures', () => {
  const F1 = definer('audit.f');
  const both = `${NONE}${F1}${PROCEDURE}`;
  const shut = `${both}REVOKE ALL ON ROUTINE audit.f(), audit.p() FROM PUBLIC;\n`;
  // The functions and procedures that PUBLIC may run in the end, as PostgreSQL 17 has them.
  const open = (sql) => {
    const c = check([F(['sql/01.sql', sql])]).controls.find((x) => x.id === 'T18');
    return [c.status, ...['audit.f', 'audit.p'].filter((name) => c.findings.some((x) => x.message.startsWith(`${name}() is missing REVOKE`)))].join(' ');
  };
  const wrong = [];
  for (const [want, sql] of [
    ['fail audit.p', `${both}REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA audit FROM PUBLIC;`],
    ['fail audit.f', `${both}REVOKE EXECUTE ON ALL PROCEDURES IN SCHEMA audit FROM PUBLIC;`],
    ['pass', `${both}REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA audit FROM PUBLIC;`],
    ['pass', `${both}REVOKE ALL ON ALL FUNCTIONS IN SCHEMA web, audit FROM PUBLIC;\nREVOKE ALL ON ALL PROCEDURES IN SCHEMA audit FROM PUBLIC;`],
    ['fail audit.f', `${shut}GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO PUBLIC;`],
    ['fail audit.p', `${shut}GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA audit TO PUBLIC;`],
    ['fail audit.f audit.p', `${shut}GRANT EXECUTE ON ALL ROUTINES IN SCHEMA audit TO PUBLIC;`],
    // One by one. PostgreSQL refuses the wrong word, so nothing is closed by it.
    ['pass', `${both}REVOKE ALL ON FUNCTION audit.f() FROM PUBLIC;\nREVOKE ALL ON PROCEDURE audit.p() FROM PUBLIC;`],
    ['pass', `${both}REVOKE ALL ON FUNCTION audit.f FROM PUBLIC;\nREVOKE ALL ON PROCEDURE audit.p FROM PUBLIC;`],
    ['pass', `${both}REVOKE ALL ON ROUTINE audit.f, audit.p FROM PUBLIC;`],
    ['fail audit.p', `${both}REVOKE ALL ON FUNCTION audit.f() FROM PUBLIC;\nREVOKE ALL ON FUNCTION audit.p() FROM PUBLIC;`],
    ['fail audit.f', `${both}REVOKE ALL ON PROCEDURE audit.f() FROM PUBLIC;\nREVOKE ALL ON PROCEDURE audit.p() FROM PUBLIC;`],
    ['fail audit.p', `${shut}GRANT EXECUTE ON PROCEDURE audit.p() TO PUBLIC;`],
    // Default privileges have one word for both.
    ...['FUNCTIONS', 'ROUTINES'].flatMap((what) => [
      ['pass', `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON ${what} FROM PUBLIC;\n${both}`],
      ['fail audit.f audit.p', `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;\nALTER DEFAULT PRIVILEGES GRANT EXECUTE ON ${what} TO PUBLIC;\n${both}`],
    ]),
    // A procedure of another file that is made again keeps its rights.
    ['pass', `${both}REVOKE ALL ON ALL ROUTINES IN SCHEMA audit FROM PUBLIC;\n${PROCEDURE.replace('CREATE', 'CREATE OR REPLACE')}`],
  ]) {
    const got = open(sql);
    if (got !== want) wrong.push(`${got}, expected ${want}: ${sql.split('\n').filter((x) => /PRIV|GRANT|REVOKE/.test(x)).join(' ')}`);
  }
  assert.deepEqual(wrong, []);
});

test('REVOKE GRANT OPTION FOR takes no right away', () => {
  const state = (sql) => check([F(['sql/01.sql', sql])]).controls.find((x) => x.id === 'T18').status;
  for (const what of ['ALL FUNCTIONS IN SCHEMA audit', 'ALL ROUTINES IN SCHEMA audit', 'FUNCTION audit.f()']) {
    assert.equal(state(`${OPEN}REVOKE GRANT OPTION FOR EXECUTE ON ${what} FROM PUBLIC;`), 'fail', what);
    assert.equal(state(`${CLOSED}REVOKE GRANT OPTION FOR EXECUTE ON ${what} FROM PUBLIC;`), 'pass', what);
  }
});

test('a default privilege of one schema stays when the one of all schemas is taken away', () => {
  const all = 'ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;\n';
  const one = (schema, what = 'FUNCTIONS') => `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT EXECUTE ON ${what} TO PUBLIC;\n`;
  const back = (what = 'FUNCTIONS') => `ALTER DEFAULT PRIVILEGES IN SCHEMA audit REVOKE EXECUTE ON ${what} FROM PUBLIC;\n`;
  for (const [want, sql] of [
    ['fail', one('audit') + all],
    ['fail', all + one('audit')],
    ['fail', one('web, "audit"', 'ROUTINES') + all],
    ['pass', one('audit') + all + back()],
    ['pass', one('audit') + all + back('ROUTINES')],
    ['pass', one('web') + all],
    // Behind that REVOKE a grant for one schema counts for all, and nothing takes it back. That says too much, never too little.
    ['fail', all + one('web')],
    ['fail', all + one('audit') + back()],
    ['fail', back()],
    ['fail', `${all}ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;\n`],
    ['fail', `${all}ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;\n${back()}`],
    ['fail', all + one('audit').replace('TO PUBLIC', 'TO GROUP PUBLIC')],
    // The role may stand before the schema or behind it.
    ['fail', one('audit FOR ROLE app_owner') + all],
    ['fail', one('audit').replace('IN SCHEMA', 'FOR ROLE app_owner IN SCHEMA') + all],
    ['pass', one('web FOR ROLE app_owner') + all],
    // Nobody knows whether this REVOKE runs.
    ['fail', `${one('audit')}${all}DO $$ BEGIN IF false THEN ${back().trim()} END IF; END $$;\n`],
    // A schema whose name cannot be read may be any of them, and nothing takes that back.
    ...[':"app_schema"', '${schema}', '@schema@'].flatMap((name) => [['fail', one(name) + all], ['fail', one(name) + all + back()]]),
    ['fail', `${all}DO $$ DECLARE s text; BEGIN FOR s IN SELECT nspname FROM pg_namespace LOOP EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT EXECUTE ON FUNCTIONS TO PUBLIC', s); END LOOP; END $$;\n`],
    ['fail', `${all}SELECT format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT EXECUTE ON FUNCTIONS TO PUBLIC', nspname) FROM pg_namespace \\gexec\n`],
  ]) assert.equal(check([F(['sql/01.sql', sql + OPEN])]).controls.find((x) => x.id === 'T18').status, want, sql);
  // A name without a schema stands in the first one of the search_path. A name in quotes is another one.
  const state = (sql) => check([F(['sql/01.sql', `CREATE SCHEMA audit;\nCREATE SCHEMA web;\nCREATE SCHEMA "Audit";\n${sql}`])]).controls.find((x) => x.id === 'T18').status;
  for (const [want, sql] of [
    ['fail', `${one('audit')}${all}SET search_path = audit;\n${definer('f')}`],
    ['pass', `${one('audit')}${all}${definer('f')}`],
    ['pass', `${one('audit')}${all}SET search_path = web;\n${definer('f')}`],
    ['pass', `${one('audit')}${all}${definer('"Audit".f')}`],
    ['pass', `${one('"Audit"')}${all}${definer('audit.f')}`],
    ['fail', `${one('"Audit"')}${all}${definer('"Audit".f')}`],
    ['pass', `${one('web')}${all}ALTER SCHEMA web OWNER TO app_owner;\n${definer('audit.f')}`],
  ]) assert.equal(state(sql), want, sql);
  // The time grows with the length of the statement, not with its square.
  const start = process.cpuUsage().user;
  state(`${definer('audit.f')}ALTER DEFAULT PRIVILEGES${' IN SCHEMA a'.repeat(30000)};\n`);
  assert.ok(process.cpuUsage().user - start < 5e6);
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

test('a function that got another name can be the one whose arguments the program puts in', () => {
  const grant = (name) => ['a.js', `await db.query(\`GRANT EXECUTE ON FUNCTION ${name}(\${types}) TO PUBLIC\`);\n`];
  assert.equal(judge(CLOSED, grant('web.touch')), 'pass');
  for (const [name, moved] of [['ledger.f', 'ALTER SCHEMA audit RENAME TO ledger;'], ['audit.h', 'ALTER FUNCTION audit.f() RENAME TO h;'], ['web.f', 'ALTER FUNCTION audit.f() SET SCHEMA web;']])
    assert.equal(judge(`${CLOSED}${moved}\n`, grant(name)), 'not_checked', moved);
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

test('no function of a list is lost behind one that cannot be read', () => {
  const java = (list, to = 'PUBLIC') => ['A.java', `st.execute("GRANT EXECUTE ON FUNCTION ${list} TO ${to}");\n`];
  const shell = (list, to = 'PUBLIC') => ['a.sh', `psql -c "GRANT EXECUTE ON FUNCTION ${list} TO ${to}"\n`];
  const template = (list) => ['a.js', `await db.query(\`GRANT EXECUTE ON FUNCTION ${list} TO PUBLIC\`);\n`];
  const broken = 'web.touch(int, " + (a != null ? a : "text") + ")';
  const wrong = [];
  for (const [want, [name, text]] of [
    ['not_checked', java(`${broken}, \\"" + schema + "\\".f(), \\"web\\".g()`)],
    ['not_checked', java(`${broken},\\"web\\".g(),web.touch,audit." + q(x) + "(" + q(x) + ")`)],
    ['not_checked', java(`${broken}, web.touch, " + name + "()`)],
    ['not_checked', java(`${broken}, ${broken}, audit." + name + "(), web.g()`)],
    ['not_checked', shell('\\"audit\\".$(echo \\"f\\")(),web.touch(),:\\"x\\".g(\\"char\\")')],
    ['not_checked', shell('web.touch(\\"char\\"), \\"audit\\".$(echo f), \\"web\\".g(\\"char\\")')],
    ['not_checked', shell('\\"web\\".touch(), \\"audit\\".${name}(), web.touch()')],
    // The name can be read, only the arguments in front of it cannot.
    ['not_checked', java(`${broken}, audit.f()`)],
    ['not_checked', java(`${broken}, web.touch(), \\"audit\\".f(), web.touch()`)],
    ['not_checked', java('web.touch(" + cfg.get("args") + "), audit.f()')],
    ['not_checked', java('audit.g(\\"" + type + "\\")')],
    ['not_checked', java('web.touch(int), audit.g(int, \\"" + type + "\\")')],
    ['not_checked', ['a.php', '<?php\n$pdo->exec("GRANT EXECUTE ON FUNCTION audit.g($types[a]) TO PUBLIC");\n']],
    ['not_checked', shell('audit.g(:types)')],
    ['not_checked', ['a.go', 'db.Exec(fmt.Sprintf("GRANT EXECUTE ON FUNCTION audit.g(%[1]s) TO PUBLIC", types))\n']],
    ['pass', shell('web.touch(:types)')],
    ['not_checked', java('web.touch(" + cfg.get("args") + ")" + more + "')],
    ['not_checked', java('web.touch(" + type("a") + ")" + more("fns") + "')],
    ['not_checked', java('web.touch(" + type("a") + ")" + fns.stream().map(f -> ", " + f).collect(Collectors.joining("")) + "')],
    ['not_checked', ['a.go', 'db.Exec(`GRANT EXECUTE ON FUNCTION web.touch(` + typ("a") + `)` + strings.Join(xs, "") + ` TO PUBLIC`)\n']],
    ['not_checked', ['a.php', "<?php\n$pdo->exec('GRANT EXECUTE ON FUNCTION web.touch(' . t('a') . ')' . more('fns') . ' TO PUBLIC');\n"]],
    ['not_checked', template("web.touch(int)${a ? ', audit.f()' : ''}")],
    ['not_checked', template("web.touch(${t('a')})${a ? ', audit.f()' : ''}")],
    // In the middle of the list as well.
    ['not_checked', ['a.go', 'db.Exec(`GRANT EXECUTE ON FUNCTION web.touch(` + q("x") + `)` + q(x) + `, "audit".f(), web.touch() TO PUBLIC`)\n']],
    ['not_checked', template("web.touch(${xs.map((s) => `${s}`).join(',')}, text)${more('x')}, web.touch()")],
    ['not_checked', ['a.py', `cur.execute(f"GRANT EXECUTE ON FUNCTION web.touch({q('x')}){', '.join(xs)}, web.touch() TO PUBLIC")\n`]],
    ['pass', template("web.touch(${a ? 'int' : 'text'})")],
    ['pass', java('web.touch(" + type("a") + ")" + "')],
    ['not_checked', java('web.touch(" + q(a, "char") + "), audit.f()')],
    ['not_checked', java('audit.g(" + q(a, "char") + ")')],
    ['not_checked', java('audit.g(" + (a ? "numeric, text" : "text") + ")')],
    ['not_checked', java('web.touch(\\"char\\"), audit.g(numeric, \\"text\\"), web.touch(\\"char\\")')],
    ['not_checked', template('web.touch(${a ? `${a}` : "text"}), web.touch(), "audit".f()')],
    ['not_checked', template('web.touch("char"), audit.f(), audit.n("char")')],
    // Nothing in the list is of concern, or no right for PUBLIC.
    ['pass', java(broken)],
    ['pass', java(`${broken}, \\"web\\".g(), audit.n()`)],
    ['pass', java('web.touch(" + cfg.get("args") + "), audit.n(), web.touch()')],
    ['pass', java('web.touch(numeric(10, 2), \\"char\\"), web.touch(\\"char\\")')],
    ['pass', template('web.touch(numeric(10, 2), "char"), web.touch("char"), audit.n("char")')],
    ['pass', template('web.touch(${args}), audit.n(int, ${type})')],
    ['not_checked', template('web.touch(${args}), audit.f(${type})')],
    ['pass', shell('web.touch(\\"char\\"), \\"audit\\".n(), \\"web\\".g(\\"char\\")')],
    ['pass', java(`${broken}, \\"" + schema + "\\".f(), \\"web\\".g()`, 'app_role')],
    ['pass', shell('web.touch(\\"char\\"), \\"audit\\".$(echo f), \\"web\\".g(\\"char\\")', 'app_role')],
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

test('RESET ALL in a string of its own ends no other statement', () => {
  const cost = 'ALTER FUNCTION audit.f() COST 100';
  const apart = [
    ...[cost, 'ALTER FUNCTION audit.f() SET work_mem = 1000', 'ALTER FUNCTION audit.g(numeric(10,2), text) STABLE', 'ALTER FUNCTION audit.f STRICT', 'ALTER ROUTINE "audit".f() STABLE', 'ALTER FUNCTION audit.f() DEPENDS ON EXTENSION ltree'].map((s) => [s, 'RESET ALL']),
    [cost, 'RESET search_path'],
  ];
  // The program can make one statement of the strings of a list, so there it is told.
  const LIST = 'JavaScript, a list on one line';
  table(apart.map((list) => [CLOSED, 'pass', ...list]), Object.keys(KINDS).filter((kind) => kind !== LIST));
  table(apart.map((list) => [CLOSED, 'not_checked', ...list]), [LIST]);
  table([
    [CLOSED, 'pass', 'CREATE FUNCTION web.g() RETURNS int LANGUAGE sql AS $$ select 1 $$', 'RESET ALL'],
    [CLOSED, 'pass', 'SELECT 1', 'RESET ALL'],
    [CLOSED, 'not_checked', cost, 'RESET ALL', RESET],
    [CLOSED, 'not_checked', cost, RESET],
    [CLOSED, 'not_checked', `${cost} RESET ALL`, 'RESET ALL'],
  ]);
  // The quotes belong to a value of SQL.
  table(["ALTER FUNCTION audit.f() SET work_mem = '4MB' RESET ALL", "ALTER FUNCTION audit.f()\n  SET work_mem = '4MB'\n  SET datestyle = 'iso'\n  RESET ALL"].map((s) => [CLOSED, 'not_checked', s]),
    ['Python', 'Python, one text', 'TypeScript', 'Java', 'Ruby', 'Go', 'C#', 'psql -c "', 'here-document', 'Compose', 'Dockerfile']);
  const wrong = [];
  for (const [want, name, text] of [
    // The program makes one statement of the two strings.
    ['not_checked', 'a.py', `cur.execute("\\n".join(["${cost}", "RESET ALL"]))\n`],
    ['not_checked', 'a.js', `const sql = ['${cost}', 'RESET ALL'].join(' ');\n`],
    ['not_checked', 'a.php', `<?php\n$sql = implode(' ', ['${cost}', 'RESET ALL']);\n`],
    ['not_checked', 'a.py', `sql = '${cost} '\nsql += 'RESET ALL'\ncur.execute(sql)\n`],
    ['not_checked', 'a.py', `parts.append('${cost}')\nparts.append('RESET ALL')\n`],
    ['not_checked', 'A.java', `st.execute("${cost}" + NL + "RESET ALL");\n`],
    ['not_checked', 'a.js', `await db.query('${cost} ' +\n  'RESET ALL');\n`],
    ['not_checked', 'a.js', `await db.query(\`${cost}\n  RESET ALL\`);\n`],
    ['not_checked', 'a.rb', `execute ['${cost}', 'RESET ALL'].join ' '\n`],
    ['not_checked', 'A.kt', `st.execute(listOf("${cost}", "RESET ALL").joinToString(" "))\n`],
    ['not_checked', 'A.kt', `st.execute(listOf(\n  q("${cost}"),\n  q("RESET ALL")\n).joinToString(" "))\n`],
    ['not_checked', 'A.java', `st.execute(Stream.of("${cost}", "RESET ALL").collect(Collectors.joining(" ")));\n`],
    ['not_checked', 'a.py', `cur.execute("{} {}".format("${cost}", "RESET ALL"))\n`],
    ['not_checked', 'a.js', `db.query(['${cost}', 'RESET ALL'].reduce((a, b) => a + ' ' + b));\n`],
    ['not_checked', 'a.sh', `cat > fix.sql <<EOF\n${cost}\nEOF\ncat >> fix.sql <<EOF\nRESET ALL;\nEOF\npsql -f fix.sql\n`],
    // Each one is run by itself.
    ['pass', 'a.sh', `psql -d mes -c "${cost}" && psql -d mes -c "RESET ALL"\n`],
    ['pass', 'a.sh', `psql -d mes -c "${cost}" -c "RESET ALL"\n`],
    ['pass', 'a.sh', `psql -d mes <<EOF\n${cost}\nEOF\npsql -d mes <<EOF\nRESET ALL\nEOF\n`],
    ['pass', 'a.js', `await db.query('${cost}')\nawait db.query('RESET ALL')\n`],
    ['pass', 'a.py', `cur.execute("""${cost}""")\ncur.execute("""\nRESET ALL""")\n`],
    ['pass', 'a.rb', `execute <<~SQL\n  ${cost}\nSQL\nexecute <<~SQL\n  RESET ALL\nSQL\n`],
    ['pass', 'a.js', `await this.db.query('${cost}')\nawait this.db.query('RESET ALL')\n`],
    ['pass', 'a.rb', `execute("${cost}")\nexecute("RESET ALL")\n`],
    ['pass', 'a.php', `<?php\n$this->execute('${cost}');\n$this->execute('RESET ALL');\n`],
    ['pass', 'a.php', `<?php\nDB::statement('${cost}');\nDB::statement('RESET ALL');\n`],
    ['pass', 'A.cs', `m.Sql(@"${cost}");\nm.Sql(@"RESET ALL");\n`],
    // One call writes both to a file, or puts them into one list.
    ['not_checked', 'a.js', `console.log('${cost}')\nconsole.log('RESET ALL')\n`],
    ['not_checked', 'a.js', `line('${cost}')\nline('RESET ALL')\nawait db.query(out.join(' '))\n`],
    ['not_checked', 'a.js', `const exec = (x) => out.push(x)\nexec('${cost}')\nexec('RESET ALL')\nawait db.query(out.join(' '))\n`],
    ['not_checked', 'a.js', `const execute = (x) => out.push(x)\nexecute('${cost}')\nexecute('RESET ALL')\nawait db.query(out.join(' '))\n`],
    ['not_checked', 'a.js', `class A {\n  query (x) { this.list.push(x) }\n  run () {\n    this.query('${cost}')\n    this.query('RESET ALL')\n    return this.db.query(this.list.join(' '))\n  }\n}\n`],
    ['not_checked', 'a.rb', `query = <<~SQL\n  ${cost}\nSQL\nquery << <<~SQL\n  RESET ALL\nSQL\nexecute(query)\n`],
    ['not_checked', 'a.sh', `docker exec -i db tee /tmp/a.sql <<EOF\n${cost}\nEOF\ndocker exec -i db tee -a /tmp/a.sql <<EOF\nRESET ALL;\nEOF\n`],
    ['not_checked', 'a.js', `const change = sql.raw('${cost} ')\nawait db.execute(sql.join([change, sql.raw('RESET ALL')]))\n`],
    // The program puts something into the first one: that can be the RESET ALL.
    ['not_checked', 'a.py', 'def alter(what):\n    cur.execute(f"ALTER FUNCTION audit.f() {what}")\n\nalter("RESET ALL")\n'],
    ['not_checked', 'a.js', "const alter = (what) => db.query(`ALTER FUNCTION audit.f() ${what}`)\nawait alter('RESET ALL')\n"],
    ['not_checked', 'a.sh', 'psql -d mes -c "ALTER FUNCTION audit.f() $ACT" -c "RESET ALL"\n'],
    ['not_checked', 'a.yml', 'command: ["psql", "-c", "ALTER FUNCTION audit.f() ${ACT}", "-c", "RESET ALL"]\n'],
    // The first string holds no more than the name, so it is no statement yet.
    ['not_checked', 'a.js', "run(['ALTER FUNCTION audit.f()', 'RESET ALL']);\n"],
    ['not_checked', 'a.js', "run(['ALTER FUNCTION audit.g(numeric(10,2), text)', 'RESET ALL']);\n"],
  ]) {
    const got = judge(CLOSED, [name, text]);
    if (got !== want) wrong.push(`${got}, expected ${want}: ${text}`);
  }
  assert.deepEqual(wrong, []);
});

test('two texts are two statements only when psql runs each of them, and not where psql is a name', () => {
  const cost = 'ALTER FUNCTION audit.f() COST 100', wrong = [];
  const texts = (command, first = cost) => ['a.sh', `#!/bin/sh\n${command} <<EOF\n${first}\nEOF\n${command} <<EOF\nRESET ALL;\nEOF\n`];
  const options = (command) => ['a.sh', `#!/bin/sh\n${command} -c "${cost}" -c "RESET ALL"\n${command} -c "${cost}" && ${command} -c "RESET ALL"\n`];
  const runs = ['psql', '/usr/bin/psql -d mes', 'PGPASSWORD=x psql -h db mes', 'sudo -u postgres psql', 'sudo -E -u postgres psql mes', 'docker exec -i db psql -U postgres', 'docker exec -i -u postgres db psql', 'docker exec -i psql psql -U postgres',
    'docker compose exec -T db psql -U postgres mes', 'docker-compose exec -T db psql', 'podman exec -i db psql', 'docker run --rm -i --network mes postgres:17 psql -h db'];
  const names = ['tee -a psql/fix.sql', 'sudo -u psql tee -a fix.sql', 'sudo tee -a /etc/psql', 'docker exec -i psql tee -a /tmp/fix.sql', 'docker exec -i -u psql db tee -a /tmp/fix.sql', 'docker compose exec -T psql tee -a /tmp/fix.sql',
    'docker run --name psql -i alpine tee -a /tmp/fix.sql', 'kubectl exec -i psql -n mes -- tee -a /tmp/fix.sql', 'ssh psql tee -a fix.sql', 'PSQL=psql tee -a fix.sql', 'dd of=psql'];
  for (const [want, [name, text]] of [
    ...runs.flatMap((command) => [['pass', texts(command)], ['pass', options(command)]]),
    ['pass', options('kubectl exec -i -n mes pg-0 -- psql -d mes')],
    ...names.map((command) => ['not_checked', texts(command)]),
    // A function of the script can write to a file, and execute is no command of it.
    ['not_checked', ['a.sh', `execute() { cat >> fix.sql; }\n${texts('execute')[1]}psql -f fix.sql\n`]],
    // A builder, or the class above, can put both into one text.
    ['not_checked', ['a.js', `const text = new Lines()\n  .query('${cost}')\n  .query('RESET ALL')\n  .text()\nawait db.query(text)\n`]],
    ['not_checked', ['a.js', `class A extends Lines {\n  run () {\n    super.query('${cost}')\n    super.query('RESET ALL')\n    return db.query(this.list.join(' '))\n  }\n}\n`]],
    // psql puts something in: a variable can hold the RESET ALL.
    ['not_checked', texts('psql -d mes', 'ALTER FUNCTION audit.f() COST :rest')],
    ['not_checked', texts('psql -d mes', 'ALTER FUNCTION audit.f() COST 100 :"rest"')],
  ]) {
    const got = judge(CLOSED, [name, text]);
    if (got !== want) wrong.push(`${got}, expected ${want}: ${text}`);
  }
  assert.deepEqual(wrong, []);
});

test('two texts are two statements only when nothing else can come into the first one', () => {
  const cost = 'ALTER FUNCTION audit.f() COST 100', current = 'ALTER FUNCTION audit.f() SET search_path FROM CURRENT', wrong = [];
  const twice = (first, before = '') => `#!/bin/sh\n${before}psql <<EOF\n${first}\nEOF\npsql <<EOF\nRESET ALL;\nEOF\n`;
  const calls = (first, second = 'RESET ALL', end = '') => `await db.query(${first})${end}\nawait db.query(${second})${end}\n`;
  for (const [want, name, text] of [
    // The function gets the search_path of the session, and no text says which one that is.
    ['not_checked', 'a.js', calls(`'${current}'`, "'RESET search_path'")],
    ['not_checked', 'a.sh', twice(current)],
    ['not_checked', 'a.yml', `command: ["psql", "-c", "SET search_path = public", "-c", "${current}", "-c", "RESET ALL"]\n`],
    // What the shell, the program or the CI service puts in can be the RESET ALL.
    ['not_checked', 'a.sh', `psql -c "${cost} $*" -c "RESET ALL"\n`],
    ['not_checked', 'a.sh', twice(`${cost} $@`)],
    ['not_checked', 'a.sh', twice(`${cost} $(\n  cat rest.txt\n)`)],
    ['not_checked', 'a.js', calls(`\`${cost} \${\n  options.rest\n}\``, '`RESET ALL`')],
    ['not_checked', 'a.bat', `setlocal enabledelayedexpansion\r\npsql -c "${cost} !REST!" -c "RESET ALL"\r\n`],
    ['not_checked', '.gitlab-ci.yml', `a:\n  script:\n    - psql -c "${cost} $[[ inputs.rest ]]" -c "RESET ALL"\n`],
    ['not_checked', '.circleci/config.yml', `a:\n  steps:\n    - run: psql -c "${cost} << parameters.rest >>" -c "RESET ALL"\n`],
    // The file makes the command or the function itself, so the name says nothing about what it does.
    ['not_checked', 'a.sh', twice(cost, 'psql() { cat >> fix.sql; }\n')],
    ['not_checked', 'a.sh', twice(cost, 'function psql { cat >> fix.sql; }\n')],
    ['not_checked', 'a.js', `class Script {\n  lines = []\n  query (x) { this.lines.push(x) }\n}\nconst s = new Script()\ns.query('${cost}')\ns.query('RESET ALL')\nawait db.query(s.lines.join(' '))\n`],
    ['not_checked', 'a.rb', `def execute(text) = LINES << text\nexecute('${cost}')\nexecute('RESET ALL')\nDB.run(LINES.join(' '))\n`],
    // -c belongs to another program, or psql is no more than a name in the line.
    ['not_checked', 'a.py', `subprocess.run(["python", "alter.py", "-c", "${cost}", "-c", "RESET ALL"])\n`],
    ['not_checked', 'a.sh', twice(cost).replaceAll('psql <<', 'docker run -i --entrypoint=tee postgres:17 psql <<')],
    // Each one is run by itself.
    ['pass', 'a.py', `subprocess.run(["psql", "-c", "${cost}", "-c", "RESET ALL"])\n`],
    ['pass', 'a.py', `cur.execute("""${cost}""")\ncur.execute("""RESET ALL""")\n`],
    ['pass', 'A.kt', `st.execute("""${cost}""")\nst.execute("""RESET ALL""")\n`],
    ['pass', 'app/migrations/0002_cost.py', `operations = [\n    migrations.RunSQL("${cost}"),\n    migrations.RunSQL("RESET ALL"),\n]\n`],
    ['pass', 'a.js', calls(`'${cost} -- cheap'`, "'RESET ALL'", ';')],
    ['pass', 'A.java', `st.execute("${cost} -- cheap");\nst.execute("RESET ALL");\n`],
  ]) {
    const got = judge(CLOSED, [name, text]);
    if (got !== want) wrong.push(`${got}, expected ${want}: ${text}`);
  }
  assert.deepEqual(wrong, []);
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
