'use strict';

// One key for one thing.
//
// The same case may be written as an EPC URN, as a GS1 Digital Link on
// id.gs1.org, or as a Digital Link on a company's own domain with a query
// string. Reports that join events (trace, blast radius, weighted lineage,
// lead time, status basis) and the Event Hash ID read identifiers here, so
// that they cannot disagree about what is the same thing.
//
// The key is the constrained canonical Digital Link of CBV 2.0 section 8.9.2
// rule 17: https://id.gs1.org, no query string, and only the most fine-grained
// level of identification. Anything that is not a GS1 identifier keeps its
// text, with one spelling for each address (see plain below). The Event Hash ID
// covers the text that the author wrote, so it never uses such a key.
//
// Lengths, characters and check digits are those of digitallink.cjs.
const { domainToASCII, domainToUnicode } = require('node:url');
const { ORIGIN, toDigitalLink, readLink, dlEncode, validCheckDigit } = require('./digitallink.cjs');

// Primary keys, and their qualifiers from the finest level to the coarsest.
// A qualifier that is not listed (22, 8019 and others) never changes the key.
const PRIMARY = {
  '00': { scheme: 'sscc', holds: 'always' },
  '01': { scheme: 'gtin', finer: { 21: ['sgtin', 'instance'], 235: ['upui', 'instance'], 10: ['lgtin', 'lot'] } },
  253: { scheme: 'gdti', split: 13 },
  255: { scheme: 'sgcn', split: 13 },
  401: { scheme: 'ginc', holds: 'always' },
  402: { scheme: 'gsin', holds: 'always' },
  414: { scheme: 'sgln', finer: { 254: ['sgln', 'instance'] } },
  417: { scheme: 'pgln' },
  8003: { scheme: 'grai', split: 14, holds: 'maybe' },
  8004: { scheme: 'giai', holds: 'maybe' },
  8006: { scheme: 'itip', coarse: 'class', finer: { 21: ['itip', 'instance'], 10: ['itip', 'lot'] } },
  8010: { scheme: 'cpi', coarse: 'class', finer: { 8011: ['cpi', 'instance'] } },
  8017: { scheme: 'gsrnp' },
  8018: { scheme: 'gsrn' },
};

// EPC schemes that have no GS1 key and so no Digital Link. Their URN is the
// only spelling. bic is a shipping container and imovn is a vessel.
const URN_ONLY = { gid: 'maybe', usdod: 'maybe', adi: 'maybe', bic: 'always', imovn: 'always' };

// Two spellings of one address are one name: RFC 3986 section 6.2.2 for the
// letter case of the scheme, the host and the percent digits and for encoded
// letters that need no encoding, RFC 3987 section 3.2 for letters outside
// ASCII, RFC 9562 for a UUID. The port that the scheme has anyway
// says nothing (section 6.2.3 there), and a host in other letters is the host
// with that name in ASCII (xn--…). The readable spelling is the key. An encoded slash
// or question mark is another character than the plain one and stays, and so
// does a percent sign that was encoded itself. What cannot be seen on a screen
// is always written encoded.
const VISIBLE = /[\p{L}\p{M}\p{N}\p{P}\p{S}]/u;
const encodedByte = n => '%' + n.toString(16).toUpperCase().padStart(2, '0');
function decodeRun(run) {
  const bytes = Buffer.from(run.replaceAll('%', ''), 'hex');
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const first = bytes[i], size = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4, part = bytes.subarray(i, i + size), text = part.toString();
    // An invalid sequence does not come back as the same bytes.
    const valid = Buffer.from(text).equals(part), next = i + (valid ? size : 1);
    out += valid && (size === 1 ? /[\w\-.~{}|^`]/ : VISIBLE).test(text) ? text : [...bytes.subarray(i, next)].map(encodedByte).join('');
    i = next;
  }
  return out;
}
const PORT = { 'http://': /:(?:80)?$/, 'https://': /:(?:443)?$/ };
function plainHost(scheme, written) {
  const host = written.toLowerCase().replace(PORT[scheme], '');
  if (!/xn--|[^\0-\x7f]|%[89a-f]/.test(host)) return host;
  const [, name, port] = /^(.*?)(:\d*)?$/s.exec(host);
  try {
    // Node 22 also gives a readable name to xn--…, where no domain can have that name, and it is the name of another one.
    const said = decodeURIComponent(name), readable = domainToUnicode(said);
    return (readable && domainToASCII(readable) === domainToASCII(said) ? readable : name) + (port || '');
  } catch { return host; }
}
function plain(value) {
  if (/^urn:/i.test(value)) value = /^urn:uuid:/i.test(value) ? value.toLowerCase() : value.replace(/^urn:[^:]*/i, x => x.toLowerCase());
  else value = value.replace(/^(https?:\/\/)([^/?#@]*@)?([^/?#]*)/i, (all, scheme, user = '', host) => scheme.toLowerCase() + user + plainHost(scheme.toLowerCase(), host));
  const decoded = value.replace(/[^/?#]+/g, part => {
    const text = part.replace(/(?:%[0-9a-f]{2})+/gi, decodeRun);
    // A part of nothing but one or two full stops means another folder.
    return /^\.\.?$/.test(text) ? part.toUpperCase() : text;
  });
  return decoded.replace(/[^\0-\x7f]/gu, c => (VISIBLE.test(c) ? c : [...Buffer.from(c)].map(encodedByte).join('')));
}

const other = (value, problem = null, more = {}) => ({ key: problem || more.scheme ? value : plain(value), gs1: false, scheme: null, level: 'unknown',
  item: null, lot: null, holds: 'maybe', parts: null, problem, ...more });

function build(ai, value, qualifiers) {
  const spec = PRIMARY[ai];
  // Extension 0 means that the location has no extension.
  if (ai === '414' && qualifiers[254] === '0') delete qualifiers[254];
  let scheme = spec.scheme, level = 'instance', parts = [[ai, value]];
  if (spec.finer) {
    level = spec.coarse || (ai === '01' ? 'class' : 'instance');
    for (const q of ai === '01' ? ['21', '235', '10'] : Object.keys(spec.finer).sort((a, b) => b - a)) {
      if (qualifiers[q] === undefined) continue;
      [scheme, level] = spec.finer[q];
      parts = [[ai, value], [q, qualifiers[q]]];
      break;
    }
  } else if (spec.split) level = value.length > spec.split ? 'instance' : 'class';
  const path = list => ORIGIN + list.map(([k, v]) => '/' + k + '/' + dlEncode(v)).join('');
  const item = ai === '01' || ai === '8006' ? path([[ai, value]]) : null;
  return {
    key: path(parts), gs1: true, scheme, level, item,
    // The lot is known when the identifier itself names one, even though the
    // serial is the finer level and therefore the key.
    lot: item && qualifiers[10] !== undefined ? path([[ai, value], ['10', qualifiers[10]]]) : null,
    // A GTIN that starts with 1 to 8 names a grouping of trade items.
    holds: spec.holds || (ai === '01' && /^[1-8]/.test(value) ? 'maybe' : 'no'),
    parts, problem: null,
  };
}

function read(value) {
  let address = value;
  if (/^urn:epc:/i.test(value)) {
    const alone = /^urn:epc:id:([a-z]+):./i.exec(value)?.[1].toLowerCase();
    if (Object.hasOwn(URN_ONLY, alone)) return other(value, null, { scheme: alone, level: 'instance', holds: URN_ONLY[alone] });
    try {
      address = toDigitalLink(value).digitalLink;
    } catch (e) {
      return other(value, e.reason || e.message);
    }
  }
  if (!/^https?:/i.test(address) || !URL.canParse(address)) return other(value);
  const link = readLink(address);
  // On a private domain a value that fails its check is simply not a GS1
  // identifier; on id.gs1.org it is a broken one, and that has to be said.
  if (link.problem) return other(value, link.home ? link.problem.reason : null);
  return build(link.ai, link.value, link.qualifiers);
}

const cache = new Map();

/**
 * key     canonical Digital Link of a GS1 identifier, otherwise the text in its plain spelling
 * gs1     whether it was read as a GS1 identifier
 * scheme  sgtin, lgtin, gtin, sscc, grai, giai, sgln, pgln, ... or null
 * level   instance, lot, class, or unknown for an identifier that is not GS1
 * item    key of the trade item (GTIN) when there is one
 * lot     key of the lot when the identifier itself names it
 * holds   whether it can hold other things: always (a logistic unit), maybe, no
 * parts   [[AI, value], ...] of the key, decoded
 * problem why something that looks like a GS1 identifier could not be read
 */
function describe(value) {
  let hit = cache.get(value);
  if (!hit) {
    hit = Object.freeze(read(String(value)));
    if (cache.size >= 200000) cache.clear();
    cache.set(value, hit);
  }
  return hit;
}

const keyOf = value => describe(value).key;

// What a web address says beside the key of the thing: the lot or the variant
// next to a serial number, and data behind the question mark such as an expiry
// date. No key has it, and a recall goes by the lot.
function beside(id) {
  const { gs1, key, parts } = describe(id);
  if (!gs1 || id === key || !/^https?:/i.test(id)) return {};
  const { qualifiers, url } = readLink(id);
  // 254 is in the key, or it is the 0 that stands for no extension.
  return { ...Object.fromEntries(Object.entries(qualifiers).filter(([ai]) => ai !== '254' && !parts.some(([k]) => k === ai))), ...Object.fromEntries(url.searchParams) };
}

// An item number, a lot, or the number of a kind of crate, document, coupon or
// part without its serial stands for many, so it belongs in a list with
// quantities. A pallet number or a serial is one thing and belongs in a list
// of units. Of a name of one's own neither can be said.
const namesMany = value => ['lot', 'class'].includes(describe(value).level);
const namesOne = value => describe(value).level === 'instance';

/**
 * Why an identifier is not the GS1 identifier that it looks like, or null.
 * { reason, sure, own, reserved }: sure is false for an address on a private
 * domain, which may only look like a GS1 Digital Link. own is true for one with
 * a valid key and names of the company behind it, and for a name of one's own
 * where only GS1 defines names (reserved): both are usable as plain text.
 */
function flaw(value) {
  const { problem } = describe(value);
  if (problem) return { reason: problem, sure: true };
  // CBV 2.0 sections 8.5.3 and 8.8.3: a business transaction or a transformation
  // named under a GLN. Section 6.2 allows no other identifier of this kind.
  if (/^urn:epcglobal:/i.test(value)) {
    const kind = /^urn:epcglobal:cbv:(bt|xform):/i.exec(value)?.[1].toLowerCase();
    if (!kind) return { reason: 'only GS1 defines names that start with urn:epcglobal:, and this is no identifier of the CBV. Use an address or a urn:uuid: of your own', sure: true, own: true, reserved: true };
    const gln = /^urn:epcglobal:cbv:[a-z]+:(\d{13}):[^:]+$/i.exec(value)?.[1];
    if (!gln) return { reason: 'expected urn:epcglobal:cbv:' + kind + ':<GLN of 13 digits>:<number without a colon>', sure: true };
    return validCheckDigit(gln) ? null : { reason: 'invalid GS1 check digit in the GLN of the ' + { bt: 'business transaction', xform: 'transformation' }[kind], sure: true };
  }
  if (/^urn:epc:id:(?:sgln|grai|gdti|sgcn):[^.]*\.[^.]*$/i.test(value)) {
    return { reason: 'an EPC URN of this scheme ends in a serial number, or in the extension of a location. Write .0 for a location without extension', sure: true };
  }
  if (!/^https?:/i.test(value) || !URL.canParse(value)) return null;
  const { near } = readLink(value);
  return near ? { reason: near.reason, sure: false, own: near.own } : null;
}

// What becomes of a number when another system, a spreadsheet or a person
// writes it again: small letters, other signs between its parts or none, what a
// scanner or a table puts around it, wide letters, no zeros in front, 12345.0. A
// sign between two digits says something, because lot 1-1 is a part of lot 1
// and lot 11 is another one. Only a date is the same with signs and without.
const UNSEEN = /[\p{Cc}\p{Cf}]+/gu, SPACE = /(?:[\s\p{Pd}\u2212\u00B7\u30FB_~]|(?<=[\da-z])\u30FC)+/giu;
const QUOTED = /(?<![^/:=#])(["'*])(.+)\1$/, QUOTE = /(?<![^/:=#])'(?=\d+$)/, WHOLE = /(?<![^/:=#])(\d{3,})\.0+$/;
const DATE = /(?<!\d)(\d{4}|\d\d)([-./]+)(0?[1-9]|1[0-2])\2(0?[1-9]|[12]\d|3[01])(?!\d)/g;
const ZEROS = /(?<!\d)0+(?=\d)/g, FRACTION = /(?<![\d.])\d+\.(\d+)(?![\d.])/g;
const decoded = text => { try { return decodeURIComponent(text); } catch { return text; } };

// The address of a name, also of a GS1 number with a sign that GS1 does not
// allow: a lot in master data may be RM 77, and it stands where RM-77 does.
function address(id) {
  const { key, gs1 } = describe(id);
  if (gs1) return key;
  const [, start, rest] = /^(urn:epc:(?:class:lgtin|id:(?:sgtin|upui|grai|gdti|sgcn)):\d+\.\d+\.)(.+)$/i.exec(key) || [];
  return (start ? describe(start + '1').key.slice(0, -1) + rest : key).replace(/^https?:\/\/[^?#]*?(\/01\/\d{8,14}\/(?:10|21|235)\/[^/?#]+)(?:[?#].*)?$/, 'https://id.gs1.org$1');
}

/**
 * A name without what may differ when it is typed twice, or null for a UUID.
 * Names that may be one have the same group; alike() decides about the two.
 */
function typed(id) {
  const link = address(id);
  if (/^urn:uuid:/i.test(link)) return null;
  const [start, host, scheme] = /^(?:https?:\/\/(?:www\.)?([^/?#]*)|(urn:[^:]*:|[^:]*:))/i.exec(link) || ['', ''];
  // The serial number of a crate or a document has no sign in front of it.
  const text = link.slice(start.length).replace(/\/+$/, '').replace(/^(\/8003\/\d{14}|\/25[35]\/\d{13})(?=.)/, '$1/');
  const said = decoded(text.replace(/\?.*$/s, query => query.replaceAll('+', ' ')).replace(/%2F/gi, '-')).normalize('NFKC').replace(UNSEEN, '').replace(SPACE, '-')
    .replace(QUOTED, '$2').replace(QUOTE, '').replace(WHOLE, '$1').toLowerCase();
  const all = said.replace(DATE, (date, y, sign, m, d) => y + m.padStart(2, '0') + d.padStart(2, '0'))
    .replace(/[-.]+/g, (run, at, whole) => (/\d/.test(whole[at - 1]) && /\d/.test(whole[at + run.length]) ? '~' : '-'));
  const signs = all.replace(ZEROS, '');
  return { group: (scheme || '//' + host).toLowerCase() + ' ' + signs.replaceAll('-', ''), signs, zeros: all.replaceAll('-', ''), fraction: [...said.matchAll(FRACTION)].map(x => x[1]).join() };
}

// Whether one text is the other with some of these signs left out. Where each
// has one that the other lacks, they are two numbers: AB-1 and A-B1.
function leftOut(sign, a, b) {
  const from = (more, less) => {
    let i = 0;
    for (let j = 0; j < more.length; j++) if (more[j] === less[i]) i++; else if (more[j] !== sign) return false;
    return i === less.length;
  };
  return from(a, b) || from(b, a);
}
// Size 1.05 is not size 1.5, while week 26.05 may be 26-5.
const alike = (x, y) => x.group === y.group && leftOut('-', x.signs, y.signs) && leftOut('0', x.zeros, y.zeros) && (!x.fraction || !y.fraction || x.fraction === y.fraction);

/** Whether two different names may be one number that was typed in two ways, such as RM-77, rm77 and RM_077. */
function almostTheSame(a, b) {
  const [x, y] = [typed(a), typed(b)];
  return !!x && !!y && alike(x, y) && keyOf(a) !== keyOf(b);
}

module.exports = { describe, keyOf, beside, plain, namesMany, namesOne, flaw, typed, alike, almostTheSame, PRIMARY };
