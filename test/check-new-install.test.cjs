'use strict';

// What a new installation leaves open although the check used to pass it: a table that
// is made after the loop over all plant tables, a statement that only an upgrade script
// puts right, a view that reads with the rights of its owner, and settings that lose data
// when the power fails. Every group also holds the neighbouring sound cases.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile, scanWorkspace } = require('../lib/workspace.cjs');

const F = (name, text) => ({ path: name, kind: classifyFile(name), text });
const run = (files, profile = 'auto') => evaluateControls({ root: '.', files, skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile });
const control = (report, id) => report.controls.find((c) => c.id === id);
const kit = scanWorkspace(path.join(__dirname, '..', 'kits', 'full')).files;
const inKit = (name, text) => run(kit.map((f) => (f.path === name ? { ...f, text: `${f.text}\n${text}\n` } : f)), 'full');

const P = "NULLIF(current_setting('app.plant_id', true), '')::smallint";
const UNITS = 'CREATE SCHEMA mes; CREATE TABLE mes.units (id bigint PRIMARY KEY, plant_id int NOT NULL, serial_no text);\n';
const LOTS = 'CREATE TABLE mes.lots (id bigint PRIMARY KEY, plant_id int NOT NULL, lot_no text);\n';
const own = (t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON ${t} USING (plant_id = ${P});\n`;
const BODY = `DECLARE r record; BEGIN
FOR r IN SELECT c.oid::regclass AS tbl FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'plant_id'
 WHERE c.relkind IN ('r','p') AND c.relnamespace = 'mes'::regnamespace LOOP
 EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.tbl);
 EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.tbl);
 EXECUTE format('CREATE POLICY plant_isolation ON %s USING (plant_id = NULLIF(current_setting(''app.plant_id'', true), '''')::smallint)', r.tbl);
END LOOP; END`;
const LOOP = `DO $$ ${BODY} $$;\n`;
const PROTECT = `CREATE FUNCTION mes.protect() RETURNS void LANGUAGE plpgsql AS $f$ ${BODY} $f$;\n`;
const EVERY = ['ENABLE ROW LEVEL SECURITY', 'FORCE ROW LEVEL SECURITY'].map((x) => `SELECT format('ALTER TABLE %I.%I ${x}', schemaname, tablename) FROM pg_tables WHERE schemaname = 'mes' \\gexec\n`).join('') +
  "SELECT format('CREATE POLICY p ON %I.%I USING (plant_id = NULLIF(current_setting(''app.plant_id'', true), '''')::int)', schemaname, tablename) FROM pg_tables WHERE schemaname = 'mes' \\gexec\n";

// fail: a finding that points to the file. asks: not_checked with file and line. quiet: T16 passes.
function each(cases) {
  const wrong = [];
  for (const [want, name, files, where] of cases) {
    const c = control(run(Object.entries(files).map(([p, text]) => F(p, text))), 'T16');
    const got = { fail: 'fail', not_checked: 'asks', pass: 'quiet' }[c.status] || c.status;
    if (got !== want) wrong.push(`${name}: ${got}, expected ${want}: ${[...c.findings, ...c.notChecked].map((x) => x.message || x.reason).join(' | ').slice(0, 300)}`);
    else if (where && !(want === 'fail' ? c.findings : c.notChecked).some((x) => x.file === where && x.line > 0)) wrong.push(`${name}: does not point to ${where}`);
  }
  assert.deepEqual(wrong, []);
}

test('a table that is made after the loop over all plant tables has no row level security', () => {
  each([
    ['fail', 'numbered files', { '01.sql': UNITS, '02.sql': LOOP, '03.sql': LOTS }, '03.sql'],
    ['fail', 'numbers of Flyway', { 'V1__units.sql': UNITS, 'V2__rls.sql': LOOP, 'V10__lots.sql': LOTS }, 'V10__lots.sql'],
    ['fail', 'the same file', { 'schema.sql': UNITS + LOOP + LOTS }, 'schema.sql'],
    ['fail', 'one install script', { 'install.sql': '\\ir units.sql\n\\ir rls.sql\n\\ir lots.sql\n', 'units.sql': UNITS, 'rls.sql': LOOP, 'lots.sql': LOTS }, 'lots.sql'],
    ['fail', 'commands of \\gexec', { '01.sql': UNITS, '02.sql': EVERY, '03.sql': LOTS }, '03.sql'],
    ['fail', 'a function that is called too early', { '01.sql': UNITS + PROTECT, '02.sql': 'SELECT mes.protect();', '03.sql': LOTS }, '03.sql'],
    ['fail', 'made once more after the loop', { '01.sql': UNITS + LOTS, '02.sql': LOOP, '03.sql': `DROP TABLE mes.lots;\n${LOTS}` }, '03.sql'],
    ['quiet', 'before the loop', { '01.sql': UNITS, '02.sql': LOTS, '03.sql': LOOP }],
    ['quiet', 'the same file, before the loop', { 'schema.sql': UNITS + LOTS + LOOP }],
    ['quiet', 'one install script, the loop last', { 'install.sql': '\\ir units.sql\n\\ir lots.sql\n\\ir a_rls.sql\n', 'units.sql': UNITS, 'a_rls.sql': LOOP, 'lots.sql': LOTS }],
    ['quiet', 'a function that is called last', { '01.sql': UNITS + PROTECT, '02.sql': LOTS, '03.sql': 'SELECT mes.protect();' }],
    ['quiet', 'the loop runs once more', { '01.sql': UNITS, '02.sql': LOOP, '03.sql': LOTS, '04.sql': LOOP }],
    ['quiet', 'statements of its own', { '01.sql': UNITS, '02.sql': LOOP, '03.sql': LOTS + own('mes.lots') }],
    ['quiet', 'no plant column', { '01.sql': UNITS, '02.sql': EVERY, '03.sql': 'CREATE TABLE mes.reasons (code text PRIMARY KEY);' }],
    ['asks', 'an event trigger may protect it', { '01.sql': UNITS, '02.sql': `${LOOP}CREATE FUNCTION mes.guard() RETURNS event_trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM 1; END $f$;\nCREATE EVENT TRIGGER g ON ddl_command_end EXECUTE FUNCTION mes.guard();`, '03.sql': LOTS }, '03.sql'],
  ]);
});

test('without a known order neither a pass nor a finding rests on how the files were sorted', () => {
  each([
    ['asks', 'the loop is sorted last', { 'units.sql': UNITS, 'lots.sql': LOTS, 'zz_rls.sql': LOOP }, 'lots.sql'],
    ['asks', 'the loop is sorted first', { 'units.sql': UNITS, 'lots.sql': LOTS, 'a_rls.sql': LOOP }, 'lots.sql'],
    ['asks', 'a table of its own file, sorted before the loop', { 'core.sql': UNITS + LOOP, 'a_lots.sql': LOTS }, 'a_lots.sql'],
    ['asks', 'a table of its own file, sorted after the loop', { 'core.sql': UNITS + LOOP, 'lots.sql': LOTS }, 'lots.sql'],
    // A loop in another file than all the tables can only come after them.
    ['quiet', 'one file with all tables', { 'schema.sql': UNITS + LOTS, 'security.sql': LOOP }],
    ['quiet', 'each table with statements of its own', { 'units.sql': UNITS + own('mes.units'), 'lots.sql': LOTS + own('mes.lots') }],
  ]);
});

test('an upgrade script of the kit does not hide what a new installation leaves open', () => {
  const scrap = 'CREATE TABLE mes.scrap_log (plant_id smallint NOT NULL REFERENCES master.plants, note text);';
  const late = control(inKit('sql/06_autovacuum.sql', scrap), 'T16');
  assert.equal(late.status, 'fail');
  assert.equal(late.findings.length, 1);
  assert.equal(late.findings[0].file, 'sql/06_autovacuum.sql');
  assert.match(late.findings[0].message, /mes\.scrap_log .* sql\/05_rls_and_grants\.sql:\d+ .* made later \(in a new installation, which does not run migrations\/from_0_1_0\.sql\)$/);
  for (const [id, text] of [
    ['T16', 'ALTER TABLE mes.material_lots DISABLE ROW LEVEL SECURITY;'],
    ['T17', 'ALTER TABLE audit.trace_events DISABLE ROW LEVEL SECURITY;'],
    ['T18', 'GRANT EXECUTE ON FUNCTION audit.capture_tamper_evident_change() TO PUBLIC;'],
    ['T19', 'ALTER TABLE audit.trace_events DISABLE TRIGGER ALL;'],
  ]) assert.equal(control(inKit('sql/06_autovacuum.sql', text), id).status, 'fail', text);
  assert.equal(inKit('sql/01_schema_core.sql', scrap).verdict, 'pass');
  assert.equal(inKit('sql/06_autovacuum.sql', `${scrap}\n${own('mes.scrap_log')}`).verdict, 'pass');
  // A numbered migration may be part of a new installation. Only an upgrade script is not.
  each([['quiet', 'protected by a numbered migration', { 'install.sql': '\\ir units.sql\n', 'units.sql': UNITS, 'migrations/001_rls.sql': LOOP }]]);
});

test('a view that reads a protected table with the rights of its owner is not passed over', () => {
  const SAFE = `${UNITS}${own('mes.units')}CREATE ROLE app_ro LOGIN;\n`;
  const view = (sql) => ({ '01.sql': SAFE, '02.sql': sql });
  const plain = 'CREATE VIEW mes.v AS SELECT * FROM mes.units;\n';
  const may = 'GRANT SELECT ON mes.v TO app_ro;\n';
  each([
    ['asks', 'granted', view(plain + may), '02.sql'],
    ['asks', 'ALL TABLES IN SCHEMA', view(`${plain}GRANT SELECT ON ALL TABLES IN SCHEMA mes TO app_ro;`), '02.sql'],
    ['asks', 'default privileges', view(`ALTER DEFAULT PRIVILEGES IN SCHEMA mes GRANT SELECT ON TABLES TO app_ro;\n${plain}`), '02.sql'],
    ['asks', 'PUBLIC and a column list', view('CREATE OR REPLACE VIEW mes.v (a, b) AS SELECT id, serial_no FROM mes.units u;\nGRANT ALL ON mes.v TO PUBLIC;'), '02.sql'],
    ['asks', 'only security_barrier', view(`CREATE VIEW mes.v WITH (security_barrier = true) AS SELECT * FROM mes.units;\n${may}`), '02.sql'],
    ['asks', 'the option is off', view(`CREATE VIEW mes.v WITH (security_invoker = 'off') AS SELECT * FROM mes.units;\n${may}`), '02.sql'],
    ['asks', 'the option is taken away', view(`CREATE VIEW mes.v WITH (security_invoker) AS SELECT * FROM mes.units;\n${may}ALTER VIEW mes.v RESET (security_invoker);`), '02.sql'],
    ['asks', 'CREATE OR REPLACE without the option', view(`CREATE VIEW mes.v WITH (security_invoker = true) AS SELECT * FROM mes.units;\n${may}CREATE OR REPLACE VIEW mes.v AS SELECT * FROM mes.units;`), '02.sql'],
    ['asks', 'through another view', view(`CREATE VIEW mes.v1 AS SELECT * FROM mes.units;\nCREATE VIEW mes.v AS SELECT * FROM mes.v1;\n${may}`), '02.sql'],
    ['asks', 'through a materialized view that is closed', view(`CREATE MATERIALIZED VIEW mes.mv AS SELECT * FROM mes.units;\nREVOKE ALL ON mes.mv FROM PUBLIC;\nCREATE VIEW mes.v AS SELECT * FROM mes.mv;\n${may}`), '02.sql'],
    ['asks', 'granted under a new name', view(`${plain}ALTER VIEW mes.v RENAME TO v9;\nGRANT SELECT ON mes.v9 TO app_ro;`), '02.sql'],
    ['asks', 'one half asks for the plant', view(`CREATE VIEW mes.v AS SELECT * FROM mes.units UNION ALL SELECT * FROM mes.units WHERE plant_id = ${P};\n${may}`), '02.sql'],
    ['asks', 'a condition that does not ask the session', view(`CREATE VIEW mes.v AS SELECT * FROM mes.units WHERE plant_id IN (SELECT id FROM mes.plants);\n${may}`), '02.sql'],
    ['quiet', 'security_invoker', view(`CREATE VIEW mes.v WITH (security_invoker = true) AS SELECT * FROM mes.units;\n${may}`)],
    ['quiet', 'security_invoker as pg_dump writes it', view(`CREATE VIEW mes.v WITH (security_barrier='true', security_invoker='true') AS SELECT * FROM mes.units;\n${may}`)],
    ['quiet', 'security_invoker without a value', view(`CREATE VIEW mes.v WITH (security_invoker) AS SELECT * FROM mes.units;\n${may}`)],
    ['quiet', 'the option given later', view(`${plain}${may}ALTER VIEW mes.v SET (security_invoker = on);`)],
    ['quiet', 'nobody else may read it', view(plain)],
    ['quiet', 'the right is taken back', view(`${plain}${may}REVOKE ALL ON mes.v FROM app_ro;`)],
    ['quiet', 'the default right is taken back', view(`ALTER DEFAULT PRIVILEGES IN SCHEMA mes GRANT SELECT ON TABLES TO app_ro;\n${plain}REVOKE ALL ON mes.v FROM app_ro;`)],
    ['quiet', 'default privileges of another schema, or too late', view(`ALTER DEFAULT PRIVILEGES IN SCHEMA rep GRANT SELECT ON TABLES TO app_ro;\n${plain}ALTER DEFAULT PRIVILEGES IN SCHEMA mes GRANT SELECT ON TABLES TO app_ro;`)],
    ['quiet', 'a table without a plant column', view(`CREATE TABLE mes.codes (code text);\nCREATE VIEW mes.v AS SELECT * FROM mes.codes;\n${may}`)],
    ['quiet', 'over a view that asks for the reader', view(`CREATE VIEW mes.v1 WITH (security_invoker = true) AS SELECT * FROM mes.units;\nCREATE VIEW mes.v AS SELECT * FROM mes.v1;\n${may}`)],
    ['quiet', 'the view asks for the plant itself', view(`CREATE VIEW mes.v AS SELECT * FROM mes.units u WHERE u.plant_id = ${P};\n${may}`)],
    ['quiet', 'only totals', view(`CREATE VIEW mes.v AS SELECT count(*) AS n FROM mes.units;\n${may}`)],
    ['quiet', 'dropped again', view(`${plain}${may}DROP VIEW mes.v;`)],
    ['quiet', 'dropped with its schema', view('CREATE SCHEMA rep;\nCREATE VIEW rep.v AS SELECT * FROM mes.units;\nGRANT SELECT ON rep.v TO app_ro;\nDROP SCHEMA rep CASCADE;')],
    ['quiet', 'it belongs to a role that the policies hold back', view(`CREATE POLICY p2 ON mes.units TO app_ro USING (plant_id = ${P});\n${plain}ALTER VIEW mes.v OWNER TO app_ro;\nGRANT SELECT ON mes.v TO other;`)],
  ]);
  // In the kit the rights of ALL TABLES IN SCHEMA reach it, and the verdict changes with it.
  const report = inKit('sql/01_schema_core.sql', 'CREATE VIEW mes.v_all_units AS SELECT * FROM mes.shipment_units;');
  assert.equal(report.verdict, 'incomplete');
  assert.match(control(report, 'T16').reason, /^view mes\.v_all_units reads mes\.shipment_units, .* mes_app_rw, qa_recall_ro may read it; .*security_invoker = true/);
});

test('fsync and full_page_writes stay on', () => {
  const conf = (text, name = 'ops/postgresql.conf') => [F(name, `jit = off\n${text}\n`)];
  const sql = (text) => [...conf(''), F('sql/01.sql', text)];
  const cases = [
    ['fail', conf('fsync = off')],
    ['fail', conf("full_page_writes 'no'")],
    ['fail', sql('ALTER SYSTEM SET fsync = off;')],
    ['fail', sql("ALTER SYSTEM SET full_page_writes TO 'off';")],
    ['fail', [F('patroni.yml', "scope: mes\nbootstrap:\n  dcs:\n    postgresql:\n      parameters:\n        jit: 'off'\n        fsync: 'off'\n")]],
    ['pass', conf('fsync = on\nfull_page_writes = on')],
    ['pass', conf('fsync = off\nfsync = on')],
    ['pass', conf('# fsync = off')],
    // Switched off for a large load, and back to what the settings file says.
    ['pass', sql('ALTER SYSTEM SET fsync = off;\nSELECT pg_reload_conf();\nALTER SYSTEM RESET fsync;')],
    ['pass', sql('ALTER SYSTEM SET fsync = off;\nALTER SYSTEM RESET ALL;')],
    ['fail', sql('ALTER SYSTEM SET fsync = off;\nALTER SYSTEM RESET jit;')],
    // A test database may lose its data.
    ['pass', conf('fsync = off\nfull_page_writes = off', 'tests/db/postgresql.conf')],
  ];
  cases.forEach(([want, files], i) => assert.equal(control(run(files), 'T02').status, want, `case ${i + 1}: ${files.at(-1).text}`));
});
