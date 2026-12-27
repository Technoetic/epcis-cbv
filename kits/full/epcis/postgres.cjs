'use strict';

// Local integration lab only. psql receives the statement on stdin and no
// credentials or payload on argv. The plant is fixed for the entire adapter.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { PINNED, PREDECLARED, TERMS, check, instant, term, ProfileError } = require('./profile.cjs');
const { compile, queryDocument, values } = require('./query.cjs');
const { queryInFull } = require('./eventid.cjs');
const { parseJSON } = require('./input.cjs');
const { findProgram } = require('./program-path.cjs');

const EVENT_LIMIT = 10000; // trace.query_epcis refuses more
const MAX_OUTPUT = 16 * 1024 * 1024;
// Every refusal of the functions in sql/03_epcis.sql and sql/03_epcis_capture.sql
// and what to do about it, word for word. Any other message of the database can
// repeat data of a document and is not passed on.
const REFUSALS = {
  'Capture original before declaration or in the same document': 'The event that this declaration withdraws is not stored. Capture it first, without errorDeclaration, or put it into this document',
  'Missing corrective event': 'An event in correctiveEventIDs is not stored. Capture the replacement first, or put it into this document',
  'EPCIS eventID reused with different body or namespace': 'The stored event with this eventID has other content or another spelling. Send it exactly as it was captured, or give a new event its own eventID. To correct a stored event, withdraw it with an errorDeclaration',
  'Cannot replace an error declaration': 'This event is already withdrawn by another declaration, and that one stays. If the replacement was wrong too, withdraw the replacement with a declaration of its own',
  'Cyclic corrective events': 'The replacement was itself replaced by this event. Name a new event as the replacement',
  'Extension namespace collision': 'A prefix of this document has another address in this plant, or a field another type. Compare @context with the one in the answer of a query, and use another prefix in this document',
  'EPCIS envelope names a context address that is not read': 'Declare the prefixes in the document itself, such as { "ext": "https://example.com/vocab/" }, and leave the other address out',
  'EPCIS envelope without the GS1 context of EPCIS 2.0': 'Add https://ref.gs1.org/standards/epcis/epcis-context.jsonld to @context',
  'Unsupported namespace dictionary': 'Give each prefix one http, https or urn address, and do not redefine names of the EPCIS context',
  'Unsupported event field or undeclared extension': 'Name own fields prefix:name and declare the prefix in @context, such as { "ext": "https://example.com/vocab/" }',
  'Expected a supported EPCIS 2.0 envelope, policy and 1..1000 events': 'Send an EPCISDocument with schemaVersion 2.0 and 1 to 1000 events in epcisBody.eventList',
  'Correction sets require rollback policy': 'Capture error declarations and their replacements as a whole',
};
const OUTDATED = 'The capture functions of this database are older than this version and refuse documents that it reads. ' +
  'Run kits/full/migrations/from_0_3_0.sql as installation administrator, then capture the document again';
const NARROW = 'Choose a shorter event time window (--ge-event-time and --lt-event-time, or GE_eventTime and LT_eventTime in a query)';

// What stands before a colon and is never a prefix: URI schemes, times and offsets.
const NO_PREFIX = /^(?:urn|https?|ni|geo|did|_|\d{4}-\d\d-\d\dT\d\d|[+-]\d\d)$/i;
// The conditions of a query that name an identifier, for JavaScript and SQL.
const IDENTIFIERS = /^MATCH_|ID$|^EQ_(readPoint|bizLocation)$/;

function parseDatabase(value) {
  const m = typeof value === 'string' &&
    /^postgres(?:ql)?:\/\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})@(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/([a-zA-Z_][a-zA-Z_0-9-]{0,62})$/.exec(value);
  check(m && Number(m[3]) < 65536, 'db', 'use postgresql://user@127.0.0.1:port/database without credentials or parameters');
  return { user: m[1], host: m[2] === '[::1]' ? '::1' : m[2], port: m[3], db: m[4] };
}

// The state 22... without a known message is a check that the reader does not have.
const UNKNOWN = 'A check of the database refuses what this tool reads. The log of the PostgreSQL server has the reason';
const reasonOf = (state, message) => (Object.hasOwn(REFUSALS, message ?? '') ? message + '. ' + REFUSALS[message] : /^22/.test(state) ? UNKNOWN : '');

// The first line of what psql prints is "ERROR:  23505: message", in the language
// of the server. The state is always there, the message only if it is ours.
function refusal(text) {
  const [, state, message] = /(?:^|: )[^\s:]+:[ \t]+(?!0[01])([0-9A-Z]{5})(?:: ([^\r\n]*))?\r?$/m.exec(text) || [];
  if (!/^(?:22...|23503|23505|42501|54000|57014)$/.test(state)) return {};
  const at = /^[^:\n]+:[ \t]+(eventList\[\d{1,4}\])\r?$/m.exec(text)?.[1], said = reasonOf(state, message);
  return { state, said: (at && said ? at + ': ' : '') + said };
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
// returns its output, or throws an error with what psql prints as its message.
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
  const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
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
      const { state, said } = refusal(err.message);
      const code = state === '23505' ? 'Conflict' : state === '54000' ? 'TooLarge' :
        !state || state === '42501' || state === '57014' ? 'Unavailable' : 'InvalidInput';
      throw Object.assign(new ProfileError('postgres', state === '57014' ? 'statement stopped after its time limit (57014)' :
        state ? 'statement rejected (' + state + ')' + (said ? '. ' + said : '') : 'database unavailable', code), { state, said });
    });
  }

  // Functions of an older kit know fewer spellings than the reader, which has
  // checked the document before.
  async function outdated(error) {
    const old = /^22/.test(error.state) && !error.said.includes('Cyclic') && await execute("SELECT to_jsonb(to_regprocedure('trace.epcis_prefixes(jsonb)') IS NULL)", true).catch(() => false);
    return old ? new ProfileError('postgres', 'statement rejected (' + error.state + '). ' + OUTDATED, 'Unavailable') : error;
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

  // What the documents of the plant declared. Many events share a few of them.
  const declarations = '(SELECT DISTINCT prefixes FROM ' + history + " AND prefixes <> '{}') h";
  // An identifier can have a prefix that no document in the answer declares and
  // another document of the plant does. The answer needs its address too.
  async function withPrefixes(found, events) {
    const names = new Set([...JSON.stringify(events).matchAll(/"([^":/?#\s\\]+):(?!\/\/)/g)].map(m => m[1])
      .filter(name => !NO_PREFIX.test(name) && !Object.hasOwn(PREDECLARED, name) && !Object.hasOwn(found || {}, name)));
    if (!names.size) return found;
    const more = await execute("SELECT coalesce(jsonb_object_agg(p.key, p.value), '{}') FROM " + declarations + ", jsonb_each(h.prefixes) p WHERE p.key IN (SELECT jsonb_array_elements_text(" + jsonValue([...names]) + '))');
    return Object.keys(more).length ? { ...more, ...found } : found;
  }
  // An event with such a prefix does not say what the full address stands for,
  // so the search names the address and every short spelling of it. It may ask
  // with one prefix for what an event wrote with another.
  const spelled = core => (Object.keys(core).some(k => IDENTIFIERS.test(k))
    ? "(WITH p AS MATERIALIZED (SELECT DISTINCT x.key, x.value #>> '{}' AS base FROM " + declarations + ", jsonb_each(h.prefixes) x WHERE jsonb_typeof(x.value) = 'string') " +
      "SELECT jsonb_object_agg(c.key, CASE WHEN c.key ~ '" + IDENTIFIERS.source + "' THEN c.value || coalesce((SELECT jsonb_agg(DISTINCT s.id) FROM jsonb_array_elements_text(c.value) v, " +
      "LATERAL (SELECT v.value AS id UNION SELECT p.base || substr(v.value, length(p.key) + 2) FROM p WHERE starts_with(v.value, p.key || ':') AND substr(v.value, length(p.key) + 2, 2) <> '//') f, " +
      "LATERAL (SELECT f.id UNION SELECT p.key || ':' || substr(f.id, length(p.base) + 1) FROM p WHERE starts_with(f.id, p.base) AND length(f.id) > length(p.base)) s WHERE trace.epcis_identifier(to_jsonb(s.id))), '[]') ELSE c.value END) FROM jsonb_each(" + jsonValue(core) + ') c)'
    : jsonValue(core));

  // An event that is stored keeps the prefixes it came with. The SQL takes the
  // same event with one more for a repetition and leaves the address out, so no
  // later answer would have it, and nobody would know. A declaration that
  // withdraws such an event is no repetition.
  async function declaredLate(doc) {
    const own = Object.entries(doc['@context'][1] || {}).filter(([k, v]) => typeof v === 'string' && k !== 'cbvmda').map(([k]) => k);
    const events = doc.epcisBody.eventList, withdrawn = new Set(events.filter(ev => ev.errorDeclaration).map(ev => ev.eventID));
    const using = own.length ? events.flatMap((ev, i) => {
      const used = withdrawn.has(ev.eventID) ? [] : own.filter(k => values(ev).some(x => typeof x === 'string' && x.startsWith(k + ':')));
      return used.length ? [{ i, id: ev.eventID, used }] : [];
    }) : [];
    return using.length ? execute("SELECT coalesce(json_agg(json_build_array(x.i, h.missing) ORDER BY x.i), '[]') FROM jsonb_to_recordset(" + jsonValue(using) +
      ') x(i int, id text, used jsonb), LATERAL (SELECT (SELECT json_agg(k) FROM jsonb_array_elements_text(x.used) k WHERE NOT prefixes ? k) AS missing FROM ' +
      history + ' AND effective AND event_id = x.id) h WHERE h.missing IS NOT NULL') : [];
  }

  return {
    limit: EVENT_LIMIT,
    count,
    // Every event, page by page, without sensor values and certificates. Later
    // pages leave out what was recorded after the first one, so that all pages
    // show the same moment.
    async links(window, { after = null, until = null, size = 5000 } = {}) {
      const page = await execute('WITH c AS (SELECT ' + jsonValue({ after, until }) + ' AS v), page AS (' +
        "SELECT event_at, event_id, is_declaration, prefixes, event - ARRAY['sensorElementList','certificationInfo'] AS slim FROM c, " +
        history + within(window) + " AND recorded_at <= coalesce((c.v->>'until')::timestamptz, statement_timestamp())" +
        " AND (c.v->'after' = 'null' OR (event_at, event_id, is_declaration) > " +
        "((c.v #>> '{after,0}')::timestamptz, c.v #>> '{after,1}', (c.v #>> '{after,2}')::boolean))" +
        ' ORDER BY event_at, event_id, is_declaration LIMIT ' + Number(size) + ') ' +
        "SELECT json_build_object('until', (SELECT trace.epcis_utc(coalesce((v->>'until')::timestamptz, statement_timestamp())) FROM c), " +
        "'rows', (SELECT coalesce(json_agg(json_build_array(trace.epcis_utc(event_at), is_declaration, slim) " +
        "ORDER BY event_at, event_id, is_declaration), '[]') FROM page), " +
        "'prefixes', (SELECT jsonb_object_agg(p.key, p.value) FROM page, jsonb_each(page.prefixes) p))");
      return { ...page, prefixes: await withPrefixes(page.prefixes, page.rows) };
    },
    // Everything recorded under these event IDs: the assertions and their declarations.
    async events(ids) {
      const found = await execute("SELECT json_build_object('events', coalesce((SELECT json_agg(event) FROM " + history + ' AND event_id IN (' +
        'SELECT jsonb_array_elements_text(' + jsonValue(ids) + "))), '[]'), 'prefixes', (SELECT jsonb_object_agg(p.key, p.value) FROM " +
        'trace.epcis_history h, jsonb_each(h.prefixes) p WHERE h.plant_id = ' + plantID + ' AND h.event_id IN (' +
        'SELECT jsonb_array_elements_text(' + jsonValue(ids) + '))))');
      const prefixes = await withPrefixes(found.prefixes, found.events);
      return queryDocument(prefixes ? [PINNED, prefixes] : [PINNED], found.events);
    },
    // What the document of each event declared itself: [[prefixes, event IDs], ...].
    async declared(ids) {
      return execute("SELECT coalesce(json_agg(json_build_array(prefixes, ids)), '[]') FROM (SELECT prefixes, json_agg(event_id) AS ids FROM " + history +
        ' AND NOT is_declaration AND event_id IN (SELECT jsonb_array_elements_text(' + jsonValue(ids) + ')) GROUP BY prefixes) own');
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
      const late = (await declaredLate(doc)).map(([index, names]) => ({ index, sqlstate: '23505', reason: 'This event is stored already, without the prefix ' + names.join(', ') +
        ' that this document declares. A stored event does not change, so answers from the database would not have the address. ' +
        'Withdraw the stored event with an errorDeclaration, and give this one a new eventID' }));
      if (policy === 'rollback' && late.length) throw new ProfileError('eventList[' + late[0].index + ']', late[0].reason, 'Conflict');
      const events = doc.epcisBody.eventList, places = events.map((_, i) => i).filter(i => !late.some(e => e.index === i));
      if (!places.length) return { inserted: 0, replayed: 0, declared: 0, rejected: late.length, errors: late };
      const sent = late.length ? { ...doc, epcisBody: { eventList: places.map(i => events[i]) } } : doc;
      const stats = await execute("SELECT row_to_json(r) FROM trace.capture_epcis(" + plantID + ',' + jsonValue(sent) + ",'" + policy + "') r", true)
        .catch(async e => { throw await outdated(e); });
      return { ...stats, rejected: stats.rejected + late.length, errors: [...late, ...stats.errors.map(({ message, ...e }) => {
        // Only the functions of an older kit send no message.
        const reason = message === undefined && /^22/.test(e.sqlstate) ? OUTDATED : reasonOf(e.sqlstate, message);
        return { ...e, index: places[e.index], ...(reason && { reason }) };
      })] };
    },
    async query(filter, effective = false) {
      compile(filter); // refuses what the same query over a file refuses
      // Let PostgreSQL narrow large histories first. Remaining predicates
      // and ordering use the same implementation as local file queries.
      const here = ([k]) => /^(order|eventCountLimit|maxEventCount|EQ_persistentDisposition_|EQ_(bizTransaction|source|destination)_|(GE|LT)_errorDeclaration_Time)/.test(k);
      const parts = Object.entries(filter), core = Object.fromEntries(parts.filter(x => !here(x)));
      // Kits before 0.18 compare a term with cbv: as plain text, so ask for both.
      for (const [k, kind] of Object.entries({ EQ_bizStep: 'BizStep', EQ_disposition: 'Disp', EQ_errorReason: 'ER' })) {
        if (Object.hasOwn(core, k)) core[k] = core[k].flatMap(v => { const t = term(kind, v); return TERMS[kind].includes(t) ? [t, 'cbv:' + kind + '-' + t] : [v]; });
      }
      const doc = await execute('SELECT trace.query_epcis(' + plantID + ',' + spelled(core) + ',' + (effective ? 'true' : 'false') + ')')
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
      const prefixes = await withPrefixes(doc['@context'][1], [body.eventList, filter]);
      if (prefixes) doc['@context'][1] = prefixes;
      // Only with its address can a condition turn out to have a wrong number.
      compile(queryInFull(filter, { context: doc['@context'] }));
      body.eventList = compile(Object.fromEntries(parts.filter(here)), doc['@context'][1])(body.eventList);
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

module.exports = { database, parseDatabase, eventWindow, EVENT_LIMIT, REFUSALS };
