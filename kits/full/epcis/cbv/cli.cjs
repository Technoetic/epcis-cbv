'use strict';

const path = require('node:path');
const { check } = require('../profile.cjs');
const { readJSON, receiptText, reviewLine } = require('../input.cjs');
const { isEmpty } = require('../dte.cjs');
const { entries, groups, summary, lookup } = require('./catalog.cjs');
const { normalize } = require('./fields.cjs');
const { review } = require('./review.cjs');
const { validationReceipt } = require('../assurance.cjs');
const { readSecretFile } = require('../masking.cjs');
const { matchParty } = require('./party.cjs');

const HELP = [
  'EPCIS & CBV • GS1 CBV 2.0 • local profile, JSON to stdout',
  '  epcis cbv list [--group BizStep] [--search 출하]',
  '  epcis cbv lookup <compact|web-URI|typed-URN> [--group BizStep]',
  '  epcis cbv validate --file doc.json [--file ...] [--profile compliant|compatible]',
  '                     [--receipt [--mask (--secret-file secret.txt | --allow-guessable)]]',
  '  epcis cbv normalize --file doc.json --to compact|web',
  '  epcis cbv party --file route.json --mapping mapping.json --entity entity.jsonld',
  '  epcis cbv demo [--out new.html]',
  'Groups • ' + groups.join(', '),
  'Validation defaults to compliant. Only a separate normalize command changes spellings.',
  'Exit 0 success, 2 validation errors, unknown lookup or party on hold, 3 no event to check, 1 usage or input error.',
].join('\n');

const flags = {
  list: ['group', 'search'], lookup: ['group'], validate: ['file', 'profile', 'receipt', 'mask', 'secret-file', 'allow-guessable'],
  normalize: ['file', 'to'], party: ['file', 'mapping', 'entity'], demo: ['out'],
};

function output(value, ok = true) {
  if (!ok) process.exitCode = 2;
  console.log(JSON.stringify(value, null, 2));
}

// The line for a document without an event, where the output has no place for it.
const sayEmpty = (empty, more = []) => {
  const alerts = [...(empty ? [{ reason: 'NO_EVENTS' }] : []), ...more];
  reviewLine({ alerts, reviewRequired: alerts.length > 0 });
};

// Names the EPCIS documents without an event among the files. For answers that
// are right without them and have no place to say it.
function reviewEmpty(files) {
  const empty = files.filter(x => isEmpty(x.doc)).map(x => x.file), more = empty.length - 5;
  sayEmpty(false, empty.length ? [{ reason: 'NO_EVENTS (' + empty.slice(0, 5).join(', ') + (more > 0 ? ' and ' + more + ' more' : '') + ')' }] : []);
}

// The documents of a command that reads several. When one of them holds no
// event, the answer is about the others and stays the same, so the missing
// deliveries of that export would go unnoticed. Without any event the answer
// itself says so.
function documentsOf(files) {
  if (files.some(x => !isEmpty(x.doc))) reviewEmpty(files);
  return files.map(x => x.doc);
}

// Prints a verdict, or a receipt of it, for cbv validate, validate --cbv and
// contracts validationReceipt. They must not answer differently.
function validate(docs, mode, { receipt, format = x => x, ...options } = {}) {
  const result = receipt ? validationReceipt(docs, mode, options) : review(docs, mode);
  const text = receipt ? receiptText(format(result)) : JSON.stringify(result, null, 2);
  if (!result.valid) process.exitCode = 2;
  else if (!result.events) process.exitCode = 3; // nothing was checked
  console.log(text);
  sayEmpty(!result.events, result.receipt?.masked?.alerts);
}

function run(argv) {
  if (!argv.length || argv.includes('--help') || argv.includes('-h')) return console.log(HELP);
  const [command, ...args] = argv;
  check(Object.hasOwn(flags, command), 'cbv', 'unknown command, see cbv --help');
  const opts = Object.create(null), files = [];
  const key = command === 'lookup' && args.shift();
  if (command === 'lookup') check(key && !key.startsWith('--'), 'lookup', 'supply a term or URI');
  for (let i = 0; i < args.length; i++) {
    const name = args[i].slice(2);
    check(args[i].startsWith('--') && (name === 'json' || flags[command].includes(name)) &&
      !(name in opts), 'cbv', 'invalid or repeated option');
    if (['json', 'receipt', 'mask', 'allow-guessable'].includes(name)) opts[name] = true;
    else {
      const value = args[++i];
      check(value && !value.startsWith('--'), name, 'value required');
      if (name === 'file') files.push(value);
      else opts[name] = value;
    }
  }
  if (opts.group) check(groups.includes(opts.group), 'group', 'use an exact group name from cbv --help');
  if (command === 'list') {
    const query = (opts.search || '').trim().toLowerCase();
    const terms = entries.filter(entry => (!opts.group || opts.group === entry.group) &&
      [entry.term, entry.labelKo, entry.web, entry.urn, ...entry.fields].some(s => s?.toLowerCase().includes(query)));
    return output({ catalog: summary(), count: terms.length, terms });
  }
  if (command === 'lookup') {
    const hit = lookup(key);
    if (!hit || (opts.group && hit.entry.group !== opts.group)) {
      return output({ found: false, code: hit ? 'WrongVocabulary' : 'UnknownTerm' }, false);
    }
    return output({ found: true, form: hit.form, ...hit.entry });
  }
  if (command === 'demo') {
    const { demo, render } = require('./demo.cjs');
    if (!opts.out) return output(demo());
    check(path.extname(opts.out).toLowerCase() === '.html', 'out', 'use a new HTML file');
    require('node:fs').writeFileSync(opts.out, render(), { flag: 'wx', encoding: 'utf8' });
    return output({ fixture: 'CBV', path: path.resolve(opts.out) });
  }
  if (command === 'validate') {
    check(files.length && files.length <= 16, 'file', 'supply 1..16 documents');
    check(!opts.mask || opts.receipt, 'mask', '--mask requires --receipt');
    check(opts.mask || !(opts['secret-file'] || opts['allow-guessable']), 'mask', '--secret-file and --allow-guessable require --mask');
    return validate(documentsOf(files.map(file => ({ file, doc: readJSON(file) }))), opts.profile, { receipt: opts.receipt, mask: opts.mask, maskOptions: {
      ...(opts['secret-file'] ? { secret: readSecretFile(opts['secret-file']) } : {}),
      ...(opts['allow-guessable'] ? { allowGuessable: true } : {}) } });
  }
  check(files.length === 1, 'file', 'supply exactly one document');
  if (command === 'normalize') {
    const doc = normalize(readJSON(files[0]), opts.to);
    output(doc);
    return sayEmpty(isEmpty(doc));
  }
  check(opts.mapping && opts.entity, 'party', 'supply --mapping and --entity');
  const result = matchParty(readJSON(files[0]), readJSON(opts.mapping), readJSON(opts.entity));
  return output(result, result.matched);
}

module.exports = { run, validate, reviewEmpty, documentsOf };
