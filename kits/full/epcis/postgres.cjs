'use strict';

// Local integration lab only. psql receives the statement on stdin and no
// credentials or payload on argv. The plant is fixed for the entire adapter.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { PINNED, check, instant, ProfileError } = require('./profile.cjs');
const { compile, queryDocument } = require('./query.cjs');
const { parseJSON } = require('./input.cjs');
const { findProgram } = require('./program-path.cjs');

const EVENT_LIMIT = 10000; // trace.query_epcis refuses more
const MAX_OUTPUT = 16 * 1024 * 1024;
const NARROW = 'Choose a shorter event time window (--ge-event-time and --lt-event-time, or GE_eventTime and LT_eventTime in a query)';

function parseDatabase(value) {
  const m = typeof value === 'string' &&
    /^postgres(?:ql)?:\/\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})@(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})$/.exec(value);
  check(m && Number(m[3]) < 65536, 'db', 'use postgresql://user@127.0.0.1:port/database without credentials or parameters');
  return { user: m[1], host: m[2] === '[::1]' ? '::1' : m[2], port: m[3], db: m[4] };
}

function jsonValue(value) {
  // The only characters derived from the payload are the base64 alphabet.
  return "convert_from(decode('" + Buffer.from(JSON.stringify(value)).toString('base64') + "','base64'),'UTF8')::jsonb";
}

// An event time window as SQL. The values travel as data, like every payload.
function within({ ge, lt } = {}) {
  const at = v => '(SELECT trace.epcis_instant(' + jsonValue(v) + " #>> '{}'))";
  return (ge === undefined ? '' : ' AND event_at >= ' + at(ge)) + (lt === undefined ? '' : ' AND event_at < ' + at(lt));
}

// `transport` replaces the psql process in tests: it takes the script and
// returns its output, or throws an error with the sqlstate as its message.
function database({ db, plant, pgBin, password = process.env.PGPASSWORD, transport = null }) {
  const conn = parseDatabase(db);
  const plantID = Number(plant);
  check(/^[1-9]\d{0,4}$/.test(String(plant)) && plantID <= 32767, 'plant', 'expected a positive smallint');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|COMSPEC|WINDIR|PATHEXT|SYSTEMDRIVE|TEMP|TMP|LANG)$/i.test(key)));
  Object.assign(env, { PGCLIENTENCODING: 'UTF8', PGCONNECT_TIMEOUT: '5', PGPASSFILE: process.platform === 'win32' ? 'NUL' : '/dev/null' });
  if (password) env.PGPASSWORD = password;
  const psql = process.platform === 'win32' ? 'psql.exe' : 'psql';
  // Found when it is needed, so that a wrong plant or role is reported first.
  const program = () => (pgBin ? path.resolve(pgBin, psql) : findProgram('psql', { option: 'pg-bin' }));
  const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate',
    '-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.db];

  function execute(sql, write = false) {
    check(!write || conn.user !== 'qa_recall_ro', 'db', 'qa_recall_ro supports query and trace only');
    // Always leave the login role before reading plant data. Prefer the stock
    // query role when the session has SET permission, even for NOINHERIT logins.
    // Both role names are fixed here. A client cannot supply a SQL identifier.
    const role = write ? 'SET LOCAL ROLE mes_app_rw;\n' :
      "SELECT CASE WHEN pg_catalog.pg_has_role(SESSION_USER, 'qa_recall_ro', 'SET') " +
      "THEN 'qa_recall_ro' ELSE 'mes_app_rw' END AS query_role \\gset\n" +
      'SET LOCAL ROLE :"query_role";\n';
    const script = 'BEGIN' + (write ? '' : ' READ ONLY') + ';\n' +
      'SET LOCAL search_path = pg_catalog, pg_temp;\n' + role +
      "SET LOCAL statement_timeout = '10s';\nSET LOCAL lock_timeout = '3s';\n" +
      "SET LOCAL app.plant_id = '" + plantID + "';\n" + sql + ';\nCOMMIT;\n';
    return (transport ? transport(script) : psqlOutput(script)).then(stdout => {
      try { return parseJSON(Buffer.from(stdout), MAX_OUTPUT); }
      catch { throw new ProfileError('postgres', 'unexpected database response', 'Unavailable'); }
    }, err => {
      if (err instanceof ProfileError) throw err;
      if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new ProfileError('postgres', 'the answer is larger than ' + MAX_OUTPUT / 1024 / 1024 + ' MiB. ' + NARROW, 'TooLarge');
      }
      const state = /\b(22[A-Z0-9]{3}|23503|23505|42501|54000|57014)\b/.exec(err.message)?.[1];
      const code = state === '23505' ? 'Conflict' : state === '54000' ? 'TooLarge' :
        !state || state === '42501' || state === '57014' ? 'Unavailable' : 'InvalidInput';
      throw new ProfileError('postgres', state === '57014' ? 'statement stopped after its time limit (57014)' :
        state ? 'statement rejected (' + state + ')' : 'database unavailable', code);
    });
  }

  function psqlOutput(script) {
    const exe = program();
    return new Promise((resolve, reject) => {
      const child = execFile(exe, args, { env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 18000,
        maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
        // Only the code and psql's own message go on: err.message repeats the command.
        if (err) reject(Object.assign(new Error(stderr), { code: err.code }));
        else resolve(stdout);
      });
      child.stdin.on('error', () => {}); // execFile reports the process error without leaking the statement.
      child.stdin.end(script);
    });
  }

  const history = 'trace.epcis_history WHERE plant_id = ' + plantID;
  const count = (window, effective = false) => execute('SELECT count(*) FROM ' + history +
    (effective ? ' AND effective' : '') + within(window));

  return {
    limit: EVENT_LIMIT,
    count,
    // The identifiers, processes and corrections of every event, page by page,
    // without the rest of its content. Later pages leave out what was recorded
    // after the first one, so that all pages show the same moment.
    async links(window, { after = null, until = null, size = 5000 } = {}) {
      const heavy = ['sensorElementList', 'readPoint', 'bizLocation', 'bizStep', 'disposition', 'persistentDisposition',
        'sourceList', 'destinationList', 'certificationInfo', 'recordTime', 'eventTimeZoneOffset'];
      return execute("SELECT json_build_object('until', trace.epcis_utc(coalesce((c.v->>'until')::timestamptz, statement_timestamp())), " +
        "'rows', (SELECT coalesce(json_agg(json_build_array(trace.epcis_utc(event_at), is_declaration, slim)), '[]') FROM (" +
        "SELECT event_at, event_id, is_declaration, event - ARRAY['" + heavy.join("','") + "'] AS slim FROM " + history + within(window) +
        " AND recorded_at <= coalesce((c.v->>'until')::timestamptz, statement_timestamp())" +
        " AND (c.v->'after' = 'null' OR (event_at, event_id, is_declaration) > " +
        "((c.v #>> '{after,0}')::timestamptz, c.v #>> '{after,1}', (c.v #>> '{after,2}')::boolean))" +
        ' ORDER BY event_at, event_id, is_declaration LIMIT ' + Number(size) + ') page)) FROM (SELECT ' +
        jsonValue({ after, until }) + ' AS v) c');
    },
    // Everything recorded under these event IDs: the assertions and their declarations.
    async events(ids) {
      const found = await execute("SELECT json_build_object('events', coalesce((SELECT json_agg(event) FROM " + history + ' AND event_id IN (' +
        'SELECT jsonb_array_elements_text(' + jsonValue(ids) + "))), '[]'), 'prefixes', (SELECT jsonb_object_agg(p.key, p.value) FROM " +
        'trace.epcis_history h, jsonb_each(h.prefixes) p WHERE h.plant_id = ' + plantID + ' AND h.event_id IN (' +
        'SELECT jsonb_array_elements_text(' + jsonValue(ids) + '))))');
      return queryDocument(found.prefixes ? [PINNED, found.prefixes] : [PINNED], found.events);
    },
    async ready({ write = false } = {}) {
      const ok = await execute("SELECT (current_setting('server_version_num')::int / 10000 = 17 AND " +
        "to_regprocedure('trace.capture_epcis(integer,jsonb,text)') IS NOT NULL AND " +
        "to_regprocedure('trace.query_epcis(integer,jsonb,boolean)') IS NOT NULL AND " +
        "EXISTS (SELECT FROM master.plants WHERE plant_id=" + plantID + "))::text", write);
      check(ok === true, 'db', 'expected the Full v0.3 schema and a visible plant on PostgreSQL 17');
    },
    async capture(doc, policy = 'rollback') {
      check(['rollback', 'proceed'].includes(policy), 'policy', 'expected rollback or proceed');
      return execute("SELECT row_to_json(r) FROM trace.capture_epcis(" + plantID + ',' + jsonValue(doc) + ",'" + policy + "') r", true);
    },
    async query(filter, effective = false) {
      const select = compile(filter);
      // Let PostgreSQL narrow large histories first. Remaining predicates
      // and ordering use the same implementation as local file queries.
      const core = Object.fromEntries(Object.entries(filter).filter(([k]) =>
        !/^(order|eventCountLimit|maxEventCount|EQ_persistentDisposition_|EQ_(bizTransaction|source|destination)_|(GE|LT)_errorDeclaration_Time)/.test(k)));
      const doc = await execute('SELECT trace.query_epcis(' + plantID + ',' + jsonValue(core) + ',' + (effective ? 'true' : 'false') + ')')
        .catch(async e => {
          if (e.code !== 'TooLarge' || !e.reason.includes('54000')) throw e;
          const window = { ge: core.GE_eventTime, lt: core.LT_eventTime };
          const only = Object.keys(core).every(k => /^(GE|LT)_eventTime$/.test(k));
          const n = await count(window, effective);
          const where = window.ge === undefined && window.lt === undefined ? 'this plant has ' : 'this window has ';
          throw new ProfileError('postgres', (only ? '' : 'more than ' + EVENT_LIMIT + ' events match; ') + where + n +
            ' events and one read returns at most ' + EVENT_LIMIT + '. ' + NARROW, 'TooLarge');
        });
      const body = doc.epcisBody.queryResults.resultsBody;
      body.eventList = select(body.eventList);
      return doc;
    },
  };
}

// Check a window before it reaches the database. Returns {} when there is none.
function eventWindow(ge, lt) {
  const window = {};
  if (ge !== undefined) { instant(ge, 'ge-event-time'); window.ge = ge; }
  if (lt !== undefined) { instant(lt, 'lt-event-time'); window.lt = lt; }
  check(ge === undefined || lt === undefined || instant(ge) < instant(lt), 'lt-event-time', 'expected a time after --ge-event-time');
  return window;
}

module.exports = { database, parseDatabase, eventWindow, EVENT_LIMIT };
