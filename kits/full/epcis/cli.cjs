'use strict';

const { clockSkew } = require('./packing.cjs');
const path = require('node:path');
const { check, ProfileError, CONTEXT, CANONICAL } = require('./profile.cjs');
const { history } = require('./history.cjs');
const { queryInFull } = require('./eventid.cjs');
const { readJSON, capture, reviewLine } = require('./input.cjs');
const { compile, queryDocument } = require('./query.cjs');
const { trace } = require('./trace.cjs');
const { eventHash } = require('./hash.cjs');
const { database, eventWindow } = require('./postgres.cjs');
const { readForTrace, historyOf, limitedRead, answerAlerts } = require('./database-read.cjs');
const { envelope, documentErrors } = require('./validate.cjs');
const { foldState } = require('./fold.cjs');
const { asWarnings, queryWindowDisclosure, disclosureForLocalQuery } = require('./contracts.cjs');
const { help } = require('./options.cjs');

const HELP = [
  'EPCIS & CBV • GS1 EPCIS 2.0 • JSON to stdout',
  '  epcis cbv list|lookup|validate|normalize|party|demo [--help]',
  '  epcis demo [--out new.html]',
  '  epcis validate --file document.json [--file another.json] [--target 1.2 | --cbv compliant|compatible]',
  '  epcis hash --file document.json [--index 0] [--cbv-version 2.0|2.1|compare]',
  '  epcis trace --root URI [--at instant] [--as-of-record-time instant] [--input-amount extra|total] [--packing-amount extra|total | --packing-rules file] [--handover [--allow-split-handover]] [--clock-skew-ms N] [--disclosure] [--single-parent] [--lead-time] [--fail-on-review] (--file document.json ... | DB)',
  '  epcis query [--where query.json] [--effective] [--disclosure] [--budget-milestones] (--file document.json ... | DB)',
  '  epcis fold --file document.json ... [--at instant] [--as-of-record-time instant] [--verify-leak-free]',
  '  epcis dl translate|validate|schemes [--help]',
  '  epcis dte wrap|verify|secret|mask|prove|sd-sign|sd-disclose|sd-verify [--help]',
  '  epcis contracts --help    recall scope, judgments, receipts, signatures, units and analysis',
  '  epcis capture --file document.json [--policy rollback|proceed] [--cbv compliant|compatible] DB',
  '  epcis serve [--port 0] [--cbv compliant|compatible] DB',
  'DB = --db postgresql://user@127.0.0.1:port/database --plant ID [--pg-bin directory]',
  '  query and trace read at most 10000 events: [--ge-event-time instant] [--lt-event-time instant], trace also [--around identifier]',
  'Use qa_recall_ro for query or trace. Capture and serve require mes_app_rw.',
  'Use only local lab databases. Supply PGPASSWORD via the environment.',
  'Serve additionally needs PGTRACE_EPCIS_TOKEN and optionally PGTRACE_EPCIS_READ_TOKEN.',
].join('\n');

const flags = {
  demo: ['out'], validate: ['file', 'target', 'cbv'], hash: ['file', 'index', 'cbv-version'],
  trace: ['file', 'root', 'at', 'as-of-record-time', 'input-amount', 'packing-amount', 'packing-rules', 'handover', 'allow-split-handover', 'clock-skew-ms', 'disclosure', 'single-parent', 'lead-time', 'fail-on-review', 'envelope', 'budget-milestones'],
  query: ['file', 'where', 'effective', 'disclosure', 'envelope', 'budget-milestones'],
  capture: ['file', 'policy', 'cbv'], serve: ['port', 'cbv'],
};
const dbOptions = ['db', 'plant', 'pg-bin'];
const readOptions = ['ge-event-time', 'lt-event-time', 'around'];

function options(command, args) {
  check(Object.hasOwn(flags, command), 'epcis', 'unknown command, see --help');
  const accepts = [...flags[command], 'json'];
  if (['serve', 'capture', 'query', 'trace'].includes(command)) accepts.push(...dbOptions);
  if (command === 'trace') accepts.push(...readOptions);
  if (command === 'query') accepts.push('ge-event-time', 'lt-event-time');
  const opts = Object.create(null);
  const files = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const key = arg.slice(2);
    check(arg.startsWith('--') && accepts.includes(key) && !(key in opts), 'epcis', 'invalid or repeated option');
    if (key === 'effective' || key === 'json' || key === 'disclosure' || key === 'envelope' ||
        key === 'budget-milestones' || key === 'handover' || key === 'allow-split-handover' || key === 'lead-time' || key === 'single-parent' || key === 'fail-on-review') opts[key] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), key, 'value required');
      if (key === 'file') files.push(value);
      else opts[key] = value;
    }
  }
  if (dbOptions.some(k => k in opts) || ['capture', 'serve'].includes(command)) {
    check(opts.db && opts.plant && (command === 'capture' || !files.length), 'db', 'specify one source and supply both --db and --plant');
  }
  for (const key of readOptions) check(!(key in opts) || opts.db, key, 'narrows a database read; use it with --db');
  check([undefined, 'extra', 'total'].includes(opts['input-amount']), 'input-amount', 'extra or total');
  if (['capture', 'hash'].includes(command)) check(files.length === 1, 'file', 'supply exactly one document');
  if (command !== 'demo' && !opts.db) check(files.length && files.length <= 16, 'file', 'supply 1..16 documents');
  return { opts, files };
}

function example() {
  const sample = key => readJSON(path.join(__dirname, '..', 'examples', 'epcis', key + '.json'));
  const doc = sample('r7'), events = doc.epcisBody.eventList;
  const root = events[0].inputQuantityList[0].epcClass;
  const original = history([doc]);
  const delayed = history([{ ...doc, epcisBody: { eventList: events.filter((_, i) => i !== 3) } }]);
  const corrected = history([doc, doc, sample('r7-correction')]);
  const shipment = compile({ EQ_bizStep: ['shipping'] });
  return {
    fixture: 'R7', events: original.raw.length,
    matches: compile(sample('r7-query'))(original.raw).length,
    shippingHash: eventHash(events[5]),
    lateDelete: { before: trace(delayed, root).shipped, after: trace(original, root).shipped },
    correction: { replayed: corrected.replayed, shippingHistory: shipment(corrected.raw).length,
      effectiveShipments: shipment(corrected.effective).length },
    recall: trace(corrected, root),
  };
}

function legacyRisks(events) {
  return events.flatMap((ev, index) => {
    const features = ['sensorElementList', 'persistentDisposition', 'certificationInfo'].filter(k => k in ev);
    if (ev.type === 'AssociationEvent') features.push(ev.type);
    return features.length ? [{ index, features }] : [];
  });
}

// The draft of the context on gs1.github.io gives the short names of measurement
// types and alerts an old address, and the reference implementation follows it.
// The same event under a published context gets another ID there.
function oldAddress(event, ext) {
  if (!ext[CONTEXT]?.draft) return undefined;
  const short = v => typeof v === 'string' && !v.includes(':');
  for (const [i, element] of (event.sensorElementList || []).entries()) {
    for (const [j, report] of (element.sensorReport || []).entries()) {
      const key = ['type', 'exception'].find(k => short(report[k]));
      if (key) return 'sensorElementList[' + i + '].sensorReport[' + j + '].' + key;
    }
  }
  return undefined;
}

// One row per event, so that one event nobody can hash does not hide the rest.
function hashRow(event, ext, index, cbvVersion = '2.0') {
  if (event?.errorDeclaration) {
    return { index, status: 'declaration', reason: 'a declaration keeps the ID of the event it corrects, so there is nothing to compute' };
  }
  try {
    if (cbvVersion === '2.1') {
      const { eventHashCbv21 } = require('./untp-adapter.cjs');
      const digest = eventHashCbv21(event, ext);
      const foreign = digest.matches === null && /^ni:/i.test(event.eventID || '');
      return { index, status: foreign ? 'unsupported' : digest.matches === null ? 'no-hash-id' : digest.matches ? 'match' : 'mismatch', ...digest,
        ...(foreign && { path: 'eventID', reason: 'only SHA-256 IDs of CBV 2.1 can be compared in --cbv-version 2.1 mode' }) };
    }
    if (cbvVersion === 'compare') {
      const { compareHashVersions } = require('./untp-adapter.cjs');
      const cmp = compareHashVersions(event, ext);
      return { index, status: cmp.identicalPreHash ? 'identical-prehash' : 'differs-prehash', ...cmp };
    }
    const digest = eventHash(event, ext);
    const old = digest.matches !== true && oldAddress(event, ext);
    if (old) {
      return { index, status: 'unsupported', code: 'Unsupported', path: old, reason: 'the draft context at gs1.github.io gives this name another address than the published one, so the ID is not agreed. Name ' + CANONICAL + ' in @context' };
    }
    const foreign = digest.matches === null && /^ni:/i.test(event.eventID);
    return { index, status: foreign ? 'unsupported' : digest.matches === null ? 'no-hash-id' : digest.matches ? 'match' : 'mismatch', ...digest,
      ...(foreign && { path: 'eventID', reason: 'only SHA-256 IDs of CBV 2.0 can be compared. Ask for an ID that ends in ?ver=CBV2.0' }) };
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return { index, status: 'unsupported', code: e.code, path: e.path, reason: e.reason };
  }
}

function hashExit(rows) {
  if (rows.some(x => x.status === 'mismatch')) return 2;
  return rows.some(x => x.status === 'unsupported') || rows.every(x => x.status === 'declaration') ? 3 : 0;
}

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

const PROFILE = 'pg-traceability/epcis/2.0';
const MAX_ERRORS = 20;
// What is wrong with the documents, at most one entry per event. The first
// one also goes to stderr, where a single error always went.
function refused(errors, documents) {
  output({ profile: PROFILE, valid: false, documents, errors: errors.slice(0, MAX_ERRORS), omittedErrors: Math.max(0, errors.length - MAX_ERRORS) });
  const [{ path: where, reason }] = errors;
  console.error(where + ' — ' + reason + (errors.length > 1 ? ' (and ' + (errors.length - 1) + ' more, see stdout)' : ''));
  process.exitCode = 1;
}

function validate(docs, target) {
  const found = docs.flatMap((doc, i) => documentErrors(doc, true).map(e => ({ document: i, ...e })));
  if (found.length) return refused(found, docs.length);
  let h;
  try {
    h = history(docs);
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    return refused([{ path: e.path, code: e.code, reason: e.reason }], docs.length);
  }
  const result = { profile: PROFILE, valid: true, reviewRequired: h.alerts.length > 0, documents: docs.length,
    assertionsAndDeclarations: h.raw.length, effective: h.effective.length, replayed: h.replayed,
    absentOriginals: h.absentOriginals, unresolvedCorrections: h.unresolved,
    byType: Object.fromEntries([...new Set(h.raw.map(e => e.type))].map(k => [k, h.raw.filter(e => e.type === k).length])),
    alerts: h.alerts, notices: h.notices };
  if (!h.raw.length) process.exitCode = 3;
  if (target) {
    check(target === '1.2', 'target', 'only the optional 1.2 loss review is supported');
    result.lossReview = { target: '1.2', conversionPerformed: false, risks: docs.map(d => legacyRisks(envelope(d, true).events)) };
    if (result.lossReview.risks.some(x => x.length)) process.exitCode = 2;
  }
  output(result);
  reviewLine(result);
}

// Zero stored events and an empty list of hashes look like work that was done.
function nothingIn(files, docs) {
  require('./cbv/cli.cjs').reviewEmpty(files.map((file, i) => ({ file, doc: docs[i] })));
}

async function run(argv) {
  if (argv[0] === 'cbv') return require('./cbv/cli.cjs').run(argv.slice(1));
  const [command, ...args] = argv;
  if (['dl', 'fold', 'dte', 'contracts'].includes(command)) {
    const text = help(command, args);
    return text === null ? require('./extras.cjs').runExtra(command, args) : console.log(text);
  }
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return console.log(HELP);
  const { opts, files } = options(command, args);
  if (command === 'demo') {
    if (!opts.out) return output(example());
    check(path.extname(opts.out).toLowerCase() === '.html', 'out', 'use a new HTML file');
    const render = require('./report.cjs').render;
    const fixture = key => readJSON(path.join(__dirname, '..', 'examples', 'epcis', key + '.json'));
    const html = render(fixture('r7'), fixture('r7-correction'));
    require('node:fs').writeFileSync(opts.out, html, { flag: 'wx', encoding: 'utf8' });
    return output({ fixture: 'R7', path: path.resolve(opts.out) });
  }
  if (opts.cbv) {
    require('./cbv/review.cjs').modeName(opts.cbv);
    check(!opts.target, 'target', 'run the 1.2 loss review separately from CBV checks');
  }
  const docs = files.length > 1 ? require('./cbv/cli.cjs').documentsOf(files.map(file => ({ file, doc: readJSON(file) }))) : files.map(readJSON);
  if (command === 'validate' && opts.cbv) return require('./cbv/cli.cjs').validate(docs, opts.cbv);
  const db = opts.db && database({ db: opts.db, plant: opts.plant, pgBin: opts['pg-bin'] });
  if (command === 'serve') {
    const server = await require('./http.cjs').listen(db, { port: opts.port, cbv: opts.cbv,
      token: process.env.PGTRACE_EPCIS_TOKEN, readToken: process.env.PGTRACE_EPCIS_READ_TOKEN });
    return output({ url: 'http://127.0.0.1:' + server.address().port, plant: Number(opts.plant) });
  }
  if (db) await db.ready({ write: command === 'capture' });
  if (command === 'capture') {
    const stats = await capture(db, docs[0], opts.policy, opts.cbv);
    if (stats.rejected) process.exitCode = 2;
    output(stats);
    return nothingIn(files, docs);
  }
  if (command === 'hash') {
    const cbvVersion = opts['cbv-version'] || '2.0';
    check(['2.0', '2.1', 'compare'].includes(cbvVersion), 'cbv-version', 'expected 2.0, 2.1 or compare');
    const { events, ext } = envelope(docs[0], true);
    if (opts.index !== undefined) {
      check(/^(0|[1-9]\d*)$/.test(opts.index) && Number(opts.index) < events.length, 'index', 'out of range');
      const row = hashRow(events[Number(opts.index)], ext, Number(opts.index), cbvVersion);
      process.exitCode = hashExit([row]);
      return output(row);
    }
    const rows = events.map((ev, i) => hashRow(ev, ext, i, cbvVersion));
    process.exitCode = hashExit(rows);
    output(rows);
    return nothingIn(files, docs);
  }
  if (command === 'query') {
    const review = alerts => reviewLine({ alerts, reviewRequired: alerts.length > 0 });
    let where = opts.where ? readJSON(opts.where) : {};
    if (where?.name && where.query && Object.keys(where).length === 2) where = where.query;
    if (db) {
      const window = eventWindow(opts['ge-event-time'], opts['lt-event-time']);
      for (const [key, value] of [['GE_eventTime', window.ge], ['LT_eventTime', window.lt]]) {
        if (value === undefined) continue;
        check(!(key in where), key, 'given in the query and on the command line');
        where = { ...where, [key]: value };
      }
      if (!opts.disclosure) {
        const doc = await db.query(where, opts.effective), alerts = await answerAlerts(db, doc);
        output(doc);
        return review(alerts);
      }
      compile(where);
      const base = Object.fromEntries(Object.entries(where).filter(([k]) =>
        !/^(order|eventCountLimit|maxEventCount)/.test(k)));
      const rawDoc = await db.query(base, opts.effective);
      const matched = rawDoc.epcisBody.queryResults.resultsBody.eventList;
      const resultEvents = compile(Object.fromEntries(Object.entries(where).filter(([k]) => !(k in base))))(matched);
      const doc = { ...rawDoc, epcisBody: { queryResults: { queryName: rawDoc.epcisBody.queryResults.queryName,
        resultsBody: { eventList: resultEvents } } } };
      const alerts = await answerAlerts(db, doc);
      const ignoredBySql = Object.keys(base).filter(k =>
        /^(EQ_persistentDisposition_|EQ_(bizTransaction|source|destination)_|(GE|LT)_errorDeclaration_Time)/.test(k));
      doc.disclosure = disclosureForLocalQuery(where, matched, resultEvents, {
        effective: !!opts.effective, appliedBy: 'cli+sql', sqlScanLimit: 10000, ignoredBySql, matched: matched.length, warnings: asWarnings(alerts),
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      });
      output(doc);
      return review(alerts);
    }
    const h = history(docs);
    check(!opts.effective || !h.unresolved.length, 'correctiveEventIDs', 'include missing corrective events for the effective view');
    const events = opts.effective ? h.effective : h.raw, asked = queryInFull(where, h);
    const resultEvents = compile(asked)(events);
    const doc = queryDocument(h.context, resultEvents);
    if (opts.disclosure) doc.disclosure = disclosureForLocalQuery(asked, events, resultEvents,
      { effective: !!opts.effective, warnings: asWarnings(h.alerts),
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}) });
    output(doc);
    return review(h.alerts);
  }
  if (command === 'validate') return validate(docs, opts.target);
  const read = db && await readForTrace(db, { root: opts.root, around: opts.around,
    window: eventWindow(opts['ge-event-time'], opts['lt-event-time']) });
  if (command === 'trace') {
    const asOfRecord = opts['as-of-record-time'];
    const load = (input, more) => (asOfRecord === undefined ? history(input, more) : foldState(input, { eventTime: opts.at, recordTime: asOfRecord, ...more }));
    const h = db ? historyOf(read, load) : load(docs);
    const result = trace(h, opts.root, opts.at, { leadTime: opts['lead-time'] === true, notChecked: read?.notChecked,
      singleParent: opts['single-parent'] === true, disclosure: opts.disclosure === true, inputAmount: opts['input-amount'],
      packingAmount: opts['packing-amount'],
      packingRules: opts['packing-rules'] === undefined ? undefined : readJSON(opts['packing-rules']),
      handover: opts.handover === true, allowSplitHandover: opts['allow-split-handover'] === true, clockSkewMs: clockSkew(opts['clock-skew-ms']) });
    if (db) limitedRead(result, read);
    if (opts.disclosure) {
      result.disclosure = queryWindowDisclosure({
        filtersApplied: [
          { param: 'root', value: opts.root },
          ...(opts.at !== undefined ? [{ param: 'at', value: opts.at }] : []),
          ...readOptions.filter(k => k in opts).map(k => ({ param: k.replaceAll('-', '_'), value: opts[k] })),
          ...(asOfRecord !== undefined ? [{ param: 'as_of_record_time', value: asOfRecord }] : []),
        ],
        order: null,
        eventWindow: opts.at !== undefined ? { at: opts.at } : null,
        recordWindow: asOfRecord !== undefined ? { at: asOfRecord } : null,
        effective: true, limits: {}, truncated: false, appliedBy: 'cli',
        warnings: asWarnings(result.alerts),
        ...(opts.envelope ? { envelope: 'source-advisory' } : {}),
        ...(opts['budget-milestones'] ? { budgetMilestones: true } : {}),
      });
    }
    output(result);
    reviewLine(result);
    if (result.reviewRequired && opts['fail-on-review']) process.exitCode = 2;
    return undefined;
  }
}

function report(error) {
  console.error(error instanceof ProfileError ? error.message : error.code || 'EPCIS operation failed');
  process.exitCode = 1;
}

if (require.main === module) run(process.argv.slice(2)).catch(report);
module.exports = { run, report, example, legacyRisks, commands: Object.freeze(['cbv', 'dl', 'fold', 'dte', 'contracts', ...Object.keys(flags)]) };
