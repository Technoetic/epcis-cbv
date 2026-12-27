'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { PINNED, CONTEXT, check, ProfileError } = require('./profile.cjs');
const { envelope, validateEvent } = require('./validate.cjs');

const { modeName, enforce } = require('./cbv/review.cjs');

const MAX_BYTES = 4 * 1024 * 1024;

// A number is a double here. The standard defines the values of a sensor report
// as doubles too, so there a number may be as large as a double, or have more
// digits than it needs: many programs write 21.3 as 21.300000000000001.
// Anywhere else it has to come out again digit for digit, and stay below 2^53.
// The search for changes squares the values of a series: past 1e154 that is no
// number any more, and it would find nothing. No measurement is that large.
const DOUBLE = /(?:^|\.)sensorElementList\[\d+\]\.sensorReport\[\d+\]\.(?:value|minValue|maxValue|meanValue|sDev|percRank|percValue)$/;
const LARGEST = 1e150;
function kept(source, stack) {
  const value = Number(source), written = decimalKey(source);
  if (!Number.isFinite(value)) return false;
  if (written === decimalKey(String(value)) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return true;
  if (!DOUBLE.test(placeOf(stack)) || Math.abs(value) > LARGEST) return false;
  const digits = written.replace(/^-|e.*$/g, '').length;
  return written === decimalKey(String(value)) || (digits <= 100 && written === decimalKey(value.toPrecision(digits)));
}

// The place of a value, as the other messages write it.
const placeOf = stack => stack.map(({ key, index }) => (index !== undefined ? '[' + index + ']' : '.' + (/^[\w.:@-]{1,60}$/.test(key) ? key : '?'))).join('')
  .replace(/^\.(?:epcisBody\.(?:queryResults\.resultsBody\.)?)?/, '') || 'JSON';

// Native JSON.parse and PostgreSQL jsonb both keep the last duplicate key.
// Reject ambiguity before parsing, including escaped spellings of a key.
function parseJSON(bytes, limit = MAX_BYTES) {
  check(bytes.length <= limit, 'JSON', bytes.length + ' bytes, this tool reads up to ' + limit + ' at once', 'TooLarge');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ProfileError('JSON', 'invalid UTF-8'); }
  const stack = [], number = /-?\d[\d.eE+-]*/y;
  let lost;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '[' || ch === '{') {
      check(stack.length < 48, 'JSON', 'too deeply nested');
      stack.push(ch === '[' ? { index: 0 } : { keys: new Set() });
    } else if (ch === ']' || ch === '}') {
      stack.pop();
    } else if (ch === ',') {
      if (stack.at(-1)?.index !== undefined) stack.at(-1).index++;
    } else if (lost === undefined && /[-\d]/.test(ch)) {
      number.lastIndex = i;
      const source = number.exec(text)?.[0];
      if (source === undefined) continue;
      if (!kept(source, stack)) lost = placeOf(stack);
      i += source.length - 1;
    } else if (ch === '"') {
      const begin = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === ':' && stack.at(-1)?.keys) {
        let k;
        try { k = JSON.parse(text.slice(begin, i + 1)); }
        catch { throw new ProfileError('JSON', 'invalid key'); }
        check(!stack.at(-1).keys.has(k), 'JSON', 'duplicate key' + (/^[\w.:@-]{1,60}$/.test(k) ? ' "' + k + '"' : '') +
          '. JSON leaves open which of the two values counts, so this tool reads neither. Remove one of them', 'Unsupported');
        stack.at(-1).keys.add(k);
        stack.at(-1).key = k;
      }
    }
  }
  let content;
  try {
    content = JSON.parse(text, (key, value) => {
      for (const s of typeof value === 'string' ? [key, value] : [key]) {
        check(!s.includes('\0') && s.isWellFormed(), 'JSON', 'invalid Unicode or NUL');
      }
      return value;
    });
  } catch (e) {
    if (e instanceof ProfileError) throw e;
    throw new ProfileError('JSON', 'malformed input');
  }
  // Rounding must not change what the author wrote.
  check(lost === undefined, lost, 'a number with more digits than this tool can keep, or one above 9007199254740991 (1e150 for a sensor value). JSON allows it, but many programs round it. Write at most 15 digits, or write it as text in quotes where the field may be text', 'Unsupported');
  return content;
}

function decimalKey(value) {
  const [base, power = 0] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = base.split('.');
  const digits = (whole.replace('-', '') + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return (base.startsWith('-') ? '-' : '') + digits.slice(0, end) + 'e' + (Number(power) - fraction.length + digits.length - end);
}

function readLimited(file, limit, advice) {
  check(typeof file !== 'string' || path.extname(file).toLowerCase() !== '.xml', 'file',
    'EPCIS also exists as XML, but this tool reads EPCIS 2.0 as JSON only. Ask for JSON, or convert the file first', 'Unsupported');
  check(typeof file === 'string' && ['.json', '.jsonld'].includes(path.extname(file).toLowerCase()), 'file', 'supply a local .json or .jsonld file');
  const stat = fs.lstatSync(file);
  check(stat.isFile(), 'file', 'expected a regular JSON file');
  check(stat.size <= limit, 'file', path.basename(file) + ' has ' + (stat.size / 1024 / 1024).toFixed(1) + ' MiB, this tool reads a file of at most ' +
    limit / 1024 / 1024 + ' MiB. ' + advice, 'TooLarge');
  return parseJSON(fs.readFileSync(file), limit);
}

const SPLIT = 'Split the eventList by time or by lot into several documents and give each with its own --file';

// Callers pass readJSON to map(), so it takes no second argument.
function readJSON(file) {
  return readLimited(file, MAX_BYTES, SPLIT);
}

// A masked receipt repeats every event with longer identifiers, so it can be
// larger than the documents it was issued for.
const MAX_RECEIPT_BYTES = 16 * MAX_BYTES;
function readReceipt(file) {
  return readLimited(file, MAX_RECEIPT_BYTES, 'Issue it for fewer documents at a time');
}

// Single-pass bounded reader for SD-JWT artifacts (either JSON object or compact text).
function readSdJwtInput(file) {
  check(typeof file === 'string' && file.length > 0, 'file', 'supply a local SD-JWT file path', 'InvalidInput');
  let stat;
  try { stat = fs.lstatSync(file); } catch {
    throw new ProfileError(file, 'SD-JWT file not found', 'InvalidInput');
  }
  check(stat.isFile(), 'file', 'expected a regular SD-JWT file', 'InvalidInput');
  check(stat.size > 0 && stat.size <= MAX_RECEIPT_BYTES, 'file',
    path.basename(file) + ' must be a non-empty file of at most ' + (MAX_RECEIPT_BYTES / 1024 / 1024) + ' MiB',
    stat.size > MAX_RECEIPT_BYTES ? 'TooLarge' : 'InvalidInput');
  const bytes = fs.readFileSync(file);
  check(bytes.length <= MAX_RECEIPT_BYTES, 'file', 'SD-JWT file exceeds size limit', 'TooLarge');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ProfileError('file', 'invalid UTF-8', 'InvalidInput'); }
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  check(trimmed.length > 0, 'file', 'SD-JWT file is empty', 'InvalidInput');
  if (trimmed.startsWith('{')) {
    return parseJSON(Buffer.from(trimmed, 'utf8'), MAX_RECEIPT_BYTES);
  }
  return trimmed;
}

// Refuse to issue what readReceipt could not read back.
function receiptText(value, what = 'receipt', advice = 'issue receipts for fewer documents at a time or without the masked events') {
  const fits = ok => check(ok, what, 'larger than ' + MAX_RECEIPT_BYTES / 1024 / 1024 + ' MiB, ' + advice, 'TooLarge');
  let text;
  // Node holds no string of more than about 512 MB.
  try { text = JSON.stringify(value, null, 2); }
  catch (e) { fits(!(e instanceof RangeError)); throw e; }
  // Windows PowerShell saves it with a mark of three bytes and longer line ends.
  let bytes = Buffer.byteLength(text) + 5;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) bytes++;
  fits(bytes <= MAX_RECEIPT_BYTES);
  return text;
}

// One line on stderr, so that a report on stdout is not read past its alerts.
function reviewLine(report) {
  const reasons = [...new Set((report.alerts || []).map(a => a.reason))];
  if (report.reviewRequired) console.error('epcis: review required — ' + reasons.length + ' reason(s): ' + reasons.join(', '));
}

// @context and the version can be written in many ways that mean the same. The
// database gets one address, one object with every prefix, and version 2.0. The
// events stay as their author wrote them.
function forDatabase(doc, ext, eventList) {
  const own = { ...ext, ...ext[CONTEXT].types };
  return { '@context': Object.keys(own).length ? [PINNED, own] : [PINNED], type: 'EPCISDocument', schemaVersion: '2.0',
    creationDate: doc.creationDate, epcisBody: { eventList } };
}

async function capture(store, doc, policy = 'rollback', cbv) {
  if (cbv !== undefined) modeName(cbv);
  // The reader reports a field beside eventList. Nothing of it is stored, so
  // no answer from the database could report it again.
  const unread = [];
  const { events, ext } = envelope(doc, false, (kind, reason, detail, { path }) => { if (reason === 'UNREAD_FIELD') unread.push(path); });
  check(!unread.length, unread[0], (unread.length > 1 ? 'one of ' + unread.length + ' fields' : 'a field') + ' beside eventList. ' +
    'The database keeps the events of eventList only, so no later answer could say that this was left out. ' +
    'Move the events into eventList, or remove the field', 'Unsupported');
  check(!ext[CONTEXT].remote.length, '@context', 'names another context address. This tool fetches none, so the database could not say later ' +
    'what the names from it mean. Declare the prefixes in the document itself, such as { "ext": "https://example.com/vocab/" }, and leave that address out', 'Unsupported');
  check(['rollback', 'proceed'].includes(policy), 'policy', 'expected rollback or proceed');
  check(policy !== 'proceed' || !events.some(e => e && Object.hasOwn(e, 'errorDeclaration')),
    'policy', 'correction sets require rollback');
  const accepted = [], indices = [], errors = [];
  events.forEach((event, index) => {
    try {
      const path = 'eventList[' + index + ']';
      if (cbv) enforce(event, ext, path, cbv);
      else validateEvent(event, ext, path);
      check('eventID' in event, path + '.eventID', 'missing. eventID is optional in EPCIS, but the database keeps every event under its ID. ' +
        'Add a UUID such as urn:uuid:…, or the Event Hash ID that epcis hash prints', 'Unsupported');
      indices.push(index);
      accepted.push(event);
    } catch (e) {
      if (policy === 'rollback' || !(e instanceof ProfileError)) throw e;
      errors.push({ index, path: e.path, code: e.code, reason: e.reason });
    }
  });
  if (accepted.length === 0) return { inserted: 0, replayed: 0, declared: 0, rejected: errors.length, errors };
  const stats = await store.capture(forDatabase(doc, ext, accepted), policy);
  for (const error of stats.errors) errors.push({ ...error, index: indices[error.index] });
  return { ...stats, rejected: errors.length, errors: errors.sort((a, b) => a.index - b.index) };
}

module.exports = { MAX_BYTES, parseJSON, readJSON, readReceipt, readSdJwtInput, receiptText, reviewLine, MAX_RECEIPT_BYTES, capture };
