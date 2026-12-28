'use strict';

// T16 on projects whose truth PostgreSQL 17 has decided: could another role read the rows of
// another plant after these files had run? Every shape that was passed over once stands next
// to its sound neighbour.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile } = require('../lib/workspace.cjs');

const P = "NULLIF(current_setting('app.plant_id', true), '')::int";
const table = (name, more = '') => `CREATE TABLE mes.${name} (id bigint, plant_id int NOT NULL, serial_no text, note text${more});\n`;
const UNITS = `CREATE SCHEMA mes; CREATE ROLE app_ro LOGIN; CREATE ROLE qa LOGIN;\n${table('units')}`;
const LOTS = table('lots');
const CODES = 'CREATE TABLE mes.codes (code text, id bigint);\n';
const own = (t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;\nCREATE POLICY p ON ${t} USING (plant_id = ${P});\n`;
const loop = (where = "c.relkind IN ('r','p')") => `DO $$ DECLARE r record; BEGIN
FOR r IN SELECT c.oid::regclass AS tbl FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'plant_id'
 WHERE ${where} AND c.relnamespace = 'mes'::regnamespace LOOP
 EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', r.tbl);
 EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.tbl);
 EXECUTE format('CREATE POLICY plant_isolation ON %s USING (plant_id = NULLIF(current_setting(''app.plant_id'', true), '''')::int)', r.tbl);
END LOOP; END $$;\n`;
const RUNS = 'CREATE TABLE mes.runs (id bigint, plant_id int NOT NULL, d date NOT NULL) PARTITION BY RANGE (d);\n';
const YEAR = "CREATE TABLE mes.runs_26 PARTITION OF mes.runs FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');\n";
const may = (name, role = 'app_ro') => `GRANT SELECT ON ${name} TO ${role};\n`;
const LATER = 'ALTER DEFAULT PRIVILEGES IN SCHEMA mes GRANT SELECT ON TABLES TO app_ro;\n';

// fail: a finding. asks: not_checked. quiet: T16 passes. text: what the message has to say.
function each(cases) {
  const wrong = [];
  for (const [want, name, files, text] of cases) {
    const report = evaluateControls({ root: '.', files: Object.entries(files).map(([p, sql]) => ({ path: p, kind: classifyFile(p), text: sql })), skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' });
    const c = report.controls.find((x) => x.id === 'T16');
    const got = { fail: 'fail', not_checked: 'asks', pass: 'quiet' }[c.status] || c.status;
    const said = [...c.findings, ...c.notChecked].map((x) => `${x.file}:${x.line} ${x.message || x.reason}`).join(' | ');
    if (got !== want) wrong.push(`${name}: ${got}, expected ${want}: ${said.slice(0, 300)}`);
    else if (text && !text.test(said)) wrong.push(`${name}: does not say ${text}: ${said.slice(0, 300)}`);
  }
  assert.deepEqual(wrong, []);
}

test('tables that come after the loop in other ways than CREATE TABLE', () => {
  const after = (sql, first = UNITS, middle = loop()) => ({ '01.sql': first, '02.sql': middle, '03.sql': sql });
  each([
    ['fail', 'EXECUTE with a fixed text', after("DO $$ BEGIN EXECUTE 'CREATE TABLE mes.lots (id int, plant_id int)'; END $$;"), /03\.sql:1 mes\.lots .* made later/],
    ['quiet', 'EXECUTE with a fixed text, before the loop', { '01.sql': UNITS, '02.sql': "DO $$ BEGIN EXECUTE 'CREATE TABLE mes.lots (id int, plant_id int)'; END $$;", '03.sql': loop() }],
    ['fail', 'a function that a script calls', after('SELECT mes.make();', `${UNITS}CREATE FUNCTION mes.make() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN ${LOTS} END $f$;`), /mes\.lots .* made later/],
    ['quiet', 'a function that nobody calls', after('SELECT 1;', `${UNITS}CREATE FUNCTION mes.make() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN ${LOTS} END $f$;`)],
    ['fail', 'the plant column of the second parent', after('CREATE TABLE mes.old (reason text) INHERITS (mes.base, mes.units);', `${UNITS}CREATE TABLE mes.base (extra text);`), /mes\.old .* made later/],
    ['quiet', 'no parent has a plant column', after('CREATE TABLE mes.old (reason text) INHERITS (mes.base, mes.codes);', `${UNITS}${CODES}CREATE TABLE mes.base (extra text);`)],
    ['fail', 'a plant column that is added later', after('SELECT 1;\nALTER TABLE mes.codes ADD COLUMN plant_id int NOT NULL DEFAULT 10;', UNITS + CODES), /03\.sql:2 mes\.codes .* gets that column later/],
    ['fail', 'a column that gets the name later', after('ALTER TABLE mes.x RENAME COLUMN p TO plant_id;', `${UNITS}CREATE TABLE mes.x (id int, p int);`), /03\.sql:1 mes\.x .* gets that column later/],
    ['quiet', 'the added column with statements of its own', after(`ALTER TABLE mes.codes ADD COLUMN plant_id int;\n${own('mes.codes')}`, UNITS + CODES)],
    ['quiet', 'a table that only gets another name', after('ALTER TABLE mes.lots RENAME TO raw_lots;', UNITS + LOTS)],
    ['quiet', 'a table that only moves', after('CREATE SCHEMA arch;\nALTER TABLE mes.lots SET SCHEMA arch;', UNITS + LOTS)],
    ['fail', 'moved away, and a new one under the old name', after(`CREATE SCHEMA arch;\nALTER TABLE mes.lots SET SCHEMA arch;\n${LOTS}`, UNITS + LOTS), /mes\.lots .* made later/],
    ['quiet', 'a table of the session', after('CREATE TABLE pg_temp.stage (plant_id int, note text);')],
    ['fail', 'protected by an upgrade script that calls no other file', { 'install.sql': '\\ir units.sql\n\\ir rls.sql\n\\ir lots.sql\n', 'units.sql': UNITS, 'rls.sql': loop(), 'lots.sql': LOTS, 'migrations/from_0_1_0.sql': own('mes.lots') }, /mes\.lots .* \(in a new installation, which does not run migrations\/from_0_1_0\.sql/],
  ]);
});

test('partitions: who may read them past their table, and which loops leave them out', () => {
  const after = (sql, first = UNITS + RUNS) => ({ '01.sql': first, '02.sql': loop(), '03.sql': sql });
  const made = (where, more = '') => ({ '01.sql': UNITS + own('mes.units') + RUNS + YEAR + more, '02.sql': loop(where) });
  each([
    ['quiet', 'nobody may read it', after(YEAR)],
    ['fail', 'granted', after(YEAR + may('mes.runs_26')), /Partition mes\.runs_26 is granted directly/],
    ['asks', 'default privileges', after(YEAR, UNITS + LATER + RUNS), /partition mes\.runs_26 .* ALTER DEFAULT PRIVILEGES may let app_ro read it/],
    ['quiet', 'default privileges, taken back', after(`${YEAR}REVOKE ALL ON mes.runs_26 FROM app_ro;`, UNITS + LATER + RUNS)],
    ['quiet', 'default privileges, made before the loop', after('SELECT 1;', UNITS + LATER + RUNS + YEAR)],
    ['fail', 'detached: a table of its own', after(`${YEAR}ALTER TABLE mes.runs DETACH PARTITION mes.runs_26;`), /mes\.runs_26 .* made later/],
    ['quiet', 'detached with its own policy', after(`${YEAR}${own('mes.runs_26')}ALTER TABLE mes.runs DETACH PARTITION mes.runs_26;`)],
    ['asks', 'a loop over ordinary tables leaves the partitioned one open', made("c.relkind = 'r'"), /mes\.runs: .* no row level security, unlike other tables here/],
    ['quiet', 'a loop over both kinds', made()],
    ['fail', 'a loop that leaves partitions out, and a right on one', made("c.relkind IN ('r','p') AND NOT c.relispartition", may('mes.runs_26')), /Partition mes\.runs_26 is granted directly/],
    ['quiet', 'a loop that leaves partitions out', made("c.relkind IN ('r','p') AND NOT c.relispartition")],
    ['asks', 'a view over a late partition', after(`${YEAR}CREATE VIEW mes.v AS SELECT * FROM mes.runs_26;\n${may('mes.v')}`), /view mes\.v reads mes\.runs_26/],
  ]);
});

test('views: where the tables stand in the query', () => {
  const SAFE = UNITS + own('mes.units') + CODES + LOTS + own('mes.lots');
  const view = (query, more = '') => ({ '01.sql': SAFE, '02.sql': `${more}CREATE VIEW mes.v AS ${query};\n${may('mes.v')}` });
  each([
    ['asks', 'a join in brackets, as pg_dump writes it', view('SELECT u.serial_no FROM (mes.codes c JOIN mes.units u ON ((u.id = c.id)))'), /view mes\.v reads mes\.units/],
    ['quiet', 'the same without a protected table', view('SELECT c.code FROM (mes.codes c JOIN mes.codes d ON ((d.id = c.id)))')],
    ['asks', 'a comma behind a join', view('SELECT u.note FROM mes.codes c JOIN mes.codes d ON c.id = d.id, mes.units u')],
    ['asks', 'a comma behind a function', view('SELECT u.note FROM generate_series(1, 1) n, mes.units u')],
    ['asks', 'a comma behind a subquery', view('SELECT u.note FROM (SELECT 1 AS a) s, mes.units u')],
    ['quiet', 'a name of WITH is no table', view('WITH units AS (SELECT * FROM mes.codes) SELECT * FROM units', 'SET search_path = mes;\n')],
    ['asks', 'WITH over the table', view('WITH x AS (SELECT * FROM mes.units) SELECT note FROM x')],
    ['quiet', 'WITH that asks for the plant', view(`WITH x AS (SELECT * FROM mes.units WHERE plant_id = ${P}) SELECT note FROM x`)],
    ['asks', 'two tables, one of them bound', view(`SELECT l.note FROM mes.units u JOIN mes.lots l ON true WHERE u.plant_id = ${P}`), /reads mes\.lots/],
    ['asks', 'a table joined to itself, one side bound', view(`SELECT b.note FROM mes.units a JOIN mes.units b ON true WHERE a.plant_id = ${P}`)],
    ['quiet', 'joined by the plant', view(`SELECT l.note FROM mes.units u JOIN mes.lots l ON l.plant_id = u.plant_id WHERE u.plant_id = ${P}`)],
    ['quiet', 'joined USING the plant', view(`SELECT note FROM mes.units JOIN mes.lots USING (plant_id) WHERE plant_id = ${P}`)],
    ['quiet', 'both bound', view(`SELECT l.note FROM mes.units u, mes.lots l WHERE u.plant_id = ${P} AND l.plant_id = ${P}`)],
    ['quiet', 'bound in ON of an inner join', view(`SELECT u.note FROM mes.codes c JOIN mes.units u ON u.plant_id = ${P}`)],
    ['asks', 'bound in ON of an outer join only', view(`SELECT l.note FROM mes.lots l LEFT JOIN mes.units u ON l.plant_id = u.plant_id AND u.plant_id = ${P}`)],
    ['asks', 'EXECUTE with a fixed text', { '01.sql': SAFE, '02.sql': "DO $$ BEGIN EXECUTE 'CREATE VIEW mes.v AS SELECT * FROM mes.units'; EXECUTE 'GRANT SELECT ON mes.v TO app_ro'; END $$;" }],
    ['asks', 'over a table that moved', { '01.sql': SAFE, '02.sql': `CREATE SCHEMA arch;\nALTER TABLE mes.units SET SCHEMA arch;\nCREATE VIEW mes.v AS SELECT * FROM arch.units;\n${may('mes.v')}` }, /reads arch\.units/],
  ]);
});

test('views: totals, and the owner of the view', () => {
  const SAFE = UNITS + own('mes.units') + CODES;
  const view = (query) => ({ '01.sql': SAFE, '02.sql': `CREATE VIEW mes.v AS ${query};\n${may('mes.v')}` });
  const owned = (more) => ({ '01.sql': SAFE, '02.sql': `CREATE VIEW mes.v AS SELECT * FROM mes.units;\nALTER VIEW mes.v OWNER TO qa;\n${more}` });
  each([
    ['quiet', 'totals without a plant', view('SELECT note, count(*) AS n FROM mes.units GROUP BY note')],
    ['quiet', 'rows of a subquery with totals', view('SELECT note, n FROM (SELECT note, count(*) AS n FROM mes.units GROUP BY note) x')],
    ['asks', 'rows joined to totals', view('SELECT u.note FROM mes.units u JOIN (SELECT id, count(*) AS n FROM mes.codes GROUP BY id) c ON c.id = u.id')],
    ['asks', 'rows and totals in one UNION', view('SELECT note, 1::bigint AS n FROM mes.units UNION ALL SELECT note, count(*) FROM mes.units GROUP BY note')],
    ['asks', 'a list of the serial numbers', view("SELECT note, string_agg(serial_no, ',') AS s FROM mes.units GROUP BY note")],
    ['asks', 'the rows as one JSON value', view('SELECT json_agg(u) AS j FROM mes.units u')],
    ['asks', 'the highest serial number', view('SELECT max(serial_no) AS last FROM mes.units')],
    ['asks', 'a window keeps the rows', view('SELECT max(note) OVER (PARTITION BY id) AS n FROM mes.units')],
    ['quiet', 'the owner is an ordinary role under the policies', owned(may('mes.units', 'qa') + may('mes.v'))],
    ['asks', 'the owner may pass over policies', owned(`ALTER ROLE qa BYPASSRLS;\n${may('mes.v')}`)],
    ['asks', 'the inner view reads for the installer', { '01.sql': SAFE, '02.sql': `CREATE VIEW mes.v AS SELECT * FROM mes.units;\nCREATE VIEW mes.v2 AS SELECT * FROM mes.v;\nALTER VIEW mes.v2 OWNER TO qa;\n${may('mes.v', 'qa')}${may('mes.v2')}` }],
  ]);
});
