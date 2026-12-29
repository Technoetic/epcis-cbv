'use strict';

// GRANT ... ON ALL FUNCTIONS IN SCHEMA ... TO PUBLIC does not name the functions that it
// opens. In a .sql file it counts. In a program or a shell script nobody knows whether it
// runs, so T18 is not_checked there. What each statement does was tried out on PostgreSQL 17.
// Every group also holds neighbours that must stay quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile } = require('../lib/workspace.cjs');

const F = ([name, text]) => ({ path: name, kind: classifyFile(name), text });
const check = (files) => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' });

const SAFE = 'SET search_path = pg_catalog, pg_temp';
const definer = (name, args = '') => `CREATE FUNCTION ${name}(${args}) RETURNS int LANGUAGE sql SECURITY DEFINER ${SAFE} AS 'select 1';\n`;
const plain = (name) => `CREATE FUNCTION ${name}() RETURNS int LANGUAGE sql AS 'select 1';\n`;
const NONE = `CREATE SCHEMA audit;\nCREATE SCHEMA web;\nCREATE SCHEMA "Audit";\n${plain('web.touch')}${plain('audit.n')}`;
// audit.f() and audit.g() run with the rights of their owner, and only for those who were given the right.
const CLOSED = `${NONE}${definer('audit.f')}REVOKE ALL ON FUNCTION audit.f() FROM PUBLIC;\n${definer('audit.g', 'a text, b numeric(10,2)')}REVOKE ALL ON FUNCTION audit.g(text, numeric) FROM PUBLIC;\n`;
const OPEN = NONE + definer('audit.f');
const PROCEDURE = `CREATE PROCEDURE audit.p() LANGUAGE sql SECURITY DEFINER ${SAFE} AS 'select 1';\n`;

const ALL = 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO PUBLIC';
const TAKEN = 'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA audit FROM PUBLIC';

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
    ...['app_role, PUBLIC', 'PUBLIC, app_role', 'public', '"app_role", PUBLIC', 'GROUP PUBLIC'].map((to) => grant('FUNCTIONS IN SCHEMA audit', to)),
    ...['ALL', 'ALL PRIVILEGES', 'execute'].map((right) => grant('FUNCTIONS IN SCHEMA audit', 'PUBLIC', right)),
    // PostgreSQL refuses WITH GRANT OPTION for PUBLIC, and ALL PROCEDURES opens no function. In a .sql file
    // both are a finding all the same, so a program with one of them does not pass either.
    grant('FUNCTIONS IN SCHEMA audit', 'PUBLIC WITH GRANT OPTION'),
    grant('PROCEDURES IN SCHEMA audit'),
    // Neither PUBLIC nor these functions, or another right.
    ...['GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA audit TO app_role WITH GRANT OPTION', 'GRANT USAGE ON SCHEMA audit TO PUBLIC', 'GRANT EXECUTE ON FUNCTION audit.n() TO PUBLIC',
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
  ]);
});
