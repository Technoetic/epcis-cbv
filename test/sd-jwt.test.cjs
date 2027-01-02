'use strict';

// dte sd-sign, sd-disclose and sd-verify: what is hidden stays hidden, what cannot
// be hidden is refused, and nothing is valid that dte verify would refuse.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EPCIS = path.join(__dirname, '..', 'kits', 'full', 'epcis');
const cli = require(path.join(EPCIS, 'cli.cjs'));
const { ProfileError } = require(path.join(EPCIS, 'profile.cjs'));
const { readJSON } = require(path.join(EPCIS, 'input.cjs'));
const { wrapDte, verifyDte } = require(path.join(EPCIS, 'dte.cjs'));
const { createEd25519KeyPair, multikeyOf, trustExitCode } = require(path.join(EPCIS, 'signing.cjs'));
const {
  SD_JWT_TYPE, VCT_UNTP_DTE, encodeDisclosure, hashDisclosure, issueSdJwt, sdSignDte, presentSdJwt, sdDisclose, sdVerifyDte,
} = require(path.join(EPCIS, 'sdjwt.cjs'));

const example = name => path.join(__dirname, '..', 'kits', 'full', 'examples', 'epcis', name + '.json');
const R7 = example('r7'), r7 = readJSON(R7);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-sd-')); after(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
};

const keys = createEd25519KeyPair(), others = createEd25519KeyPair();
const PRIVATE = put('key.pem', keys.privateKeyPem), PUBLIC = put('key.pub.pem', keys.publicKeyPem);
const ISSUER = 'did:web:example.org', KID = ISSUER + '#key-1', NOW = '2026-12-27T00:00:00Z';
const about = { id: 'https://example.org/dte/1', issuer: ISSUER, issuerName: 'Example Org' };
const signing = { ...about, signKey: keys.privateKey, verificationMethod: KID, created: '2026-12-26T00:00:00Z' };
const sign = (docs, more) => sdSignDte([].concat(docs), { ...signing, ...more });
const verify = (token, more) => sdVerifyDte(token, { verifyKey: keys.publicKey, keyOwner: ISSUER, at: NOW, ...more });

const GS1 = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const PLACE = 'https://id.gs1.org/414/9521321000018';
const uuid = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (more, n = 1) => ({
  type: 'ObjectEvent', eventID: uuid(n), eventTime: '2026-05-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
  action: 'OBSERVE', bizStep: 'shipping', epcList: ['https://id.gs1.org/01/09521321000018/21/S' + n], ...more,
});
const documentOf = (events, ...context) => ({
  '@context': [GS1, ...context], type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-02T00:00:00Z',
  epcisBody: { eventList: [].concat(events) },
});
const without = (ev, ...names) => Object.fromEntries(Object.entries(ev).filter(([name]) => !names.includes(name)));

// A token that dte sd-sign would not make.
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(payload, disclosures = [], header = {}) {
  const text = b64({ alg: 'EdDSA', typ: SD_JWT_TYPE, kid: KID, ...header }) + '.' + b64(payload);
  return [text + '.' + crypto.sign(null, Buffer.from(text), keys.privateKey).toString('base64url'), ...disclosures, ''].join('~');
}
const payload = (events, more, inDte) => {
  const { credentialSubject, ...dte } = wrapDte([documentOf(event())], about);
  return { iss: ISSUER, jti: about.id, vct: VCT_UNTP_DTE, iat: 1798243200, _sd_alg: 'sha-256', ...more, dte: { ...dte, credentialSubject: [].concat(events), ...inDte } };
};
const hideable = (name, value) => encodeDisclosure('0123456789abcdef', name, value);
const decoy = () => crypto.randomBytes(32).toString('base64url');

// The command line in this process.
async function run(...args) {
  const { log, error } = console, before = process.exitCode, out = [], err = [];
  console.log = (...x) => out.push(x.join(' '));
  console.error = (...x) => err.push(x.join(' '));
  process.exitCode = undefined;
  let code;
  try {
    try { await cli.run(args); code = process.exitCode ?? 0; } catch (e) {
      assert.ok(e instanceof ProfileError, e.stack);
      cli.report(e);
      code = 1;
    }
  } finally {
    Object.assign(console, { log, error });
    process.exitCode = before;
  }
  return { code, out: out.join('\n'), err: err.join('\n') };
}
const sdSign = (file, ...more) => run('dte', 'sd-sign', '--file', file, '--id', about.id, '--issuer', ISSUER, '--issuer-name', 'Example Org',
  '--sign-key', PRIVATE, '--verification-method', KID, ...more);
const sdVerify = (file, ...more) => run('dte', 'sd-verify', '--file', file, '--verify-key', PUBLIC, '--key-owner', ISSUER, '--at', NOW, ...more);

const codes = report => report.errors.map(e => e.code);
const reasons = entries => entries.map(e => e.reason);

test('healthy records go through all three commands without an alert', () => {
  for (const name of ['r7', 'cold-chain', 'transformation']) {
    const { file, alerts } = issueSdJwt([readJSON(example(name))], { ...signing, validUntil: '2030-01-01T00:00:00Z', discloseAll: true, decoys: 2 });
    assert.deepEqual(alerts, [], name);
    const all = verify(file, { documents: [readJSON(example(name))] });
    assert.deepEqual([all.valid, all.authenticated, all.content, all.alerts], [true, true, 'matches', []], name);
    const part = verify(sdDisclose(file, { hide: [file.disclosures[0].claim] }), { documents: [readJSON(example(name))] });
    assert.deepEqual([part.valid, part.authenticated, part.content, part.alerts], [true, true, 'partial', []], name);
  }
});

test('sd-sign refuses documents without events', async () => {
  const query = { '@context': [GS1], type: 'EPCISQueryDocument', schemaVersion: '2.0', creationDate: '2026-05-02T00:00:00Z',
    epcisBody: { queryResults: { queryName: 'SimpleEventQuery', resultsBody: { eventList: [] } } } };
  for (const empty of [documentOf([]), query]) {
    const { code, out, err } = await sdSign(put('empty.json', empty));
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /there is no event in the input/);
  }
});

test('the file for the partner says nothing about what was hidden, the screen does', async () => {
  const issued = put('issued.json', (await sdSign(R7, '--decoys', '2')).out);
  const { code, out, err } = await run('dte', 'sd-disclose', '--file', issued, '--hide', 'bizLocation', '--hide', 'event[0].readPoint');
  assert.equal(code, 0);
  assert.match(err, /hidden — readPoint \(1\), bizLocation \(1\)\. The receiver can read type, eventID/);

  const file = JSON.parse(out), all = JSON.parse(fs.readFileSync(issued, 'utf8'));
  const gone = all.disclosures.filter(d => d.claim === 'bizLocation' || (d.claim === 'readPoint' && d.eventIndex === 0));
  assert.equal(gone.length, 2);
  // Every part of the token, readable.
  const [jws, ...shown] = file.compact.split('~').filter(Boolean);
  const inside = [...jws.split('.').slice(0, 2), ...shown].map(x => Buffer.from(x, 'base64url').toString()).join('\n');
  const outside = JSON.stringify({ ...file, compact: '' });
  assert.doesNotMatch(inside + outside, /bizLocation|redact|hidden/);
  for (const { encoded, digest } of gone) {
    assert.ok(!file.compact.includes(encoded));
    assert.ok(!outside.includes(digest));
  }
  assert.deepEqual(file.summary, { retainedCount: all.disclosures.length - 2 });
  assert.ok(!file.disclosedClaims.some(d => d.claim === 'readPoint' && d.eventIndex === 0));

  // A place that occurs once only must not be left anywhere.
  const place = 'https://id.gs1.org/414/9521321000025', one = sign(documentOf([event({ bizLocation: { id: place } }), event({ readPoint: { id: PLACE } }, 2)]));
  const text = file => JSON.stringify(file) + file.compact.split(/[~.]/).map(x => Buffer.from(x, 'base64url').toString()).join('\n');
  assert.ok(text(one).includes(place));
  assert.ok(!text(sdDisclose(one, { hide: ['bizLocation'] })).includes(place));
});

test('--hide is refused when the value would leave in the clear', async () => {
  const issued = put('issued.json', (await sdSign(R7)).out);
  const cases = [
    ['bizLocaton', /no event shows such a field/],
    ['BizLocation', /no event shows such a field/],
    ['bizLocation,readPoint', /no event shows such a field/],
    ['event[99].bizLocation', /no event shows such a field/],
    ['event[0].bizLocation', /no event shows such a field/],
    ['*ext', /no event shows such a field/],
    ['bizStep', /bizStep is signed in the clear in event\[0\].*signing the documents again with --disclose-field bizStep/],
    ['epcList', /signed in the clear in event\[1\]/],
    ['eventID', /cannot be hidden/],
    ['event[0].type', /cannot be hidden/],
  ];
  for (const [selector, message] of cases) {
    const { code, out, err } = await run('dte', 'sd-disclose', '--file', issued, '--hide', 'readPoint', '--hide', selector);
    assert.equal(code, 1, selector);
    assert.equal(out, '', selector);
    assert.match(err, message, selector);
  }
  // Fields with a prefix, of which only one was made hideable.
  const own = sign(documentOf(event({ 'ext:cost': 12, 'ext:supplier': 'Secret Supplier' }), { ext: 'https://example.org/ext/' }), { discloseFields: ['ext:cost'] });
  for (const selector of ['*ext', 'event[0].*ext']) assert.throws(() => sdDisclose(own, { hide: [selector] }), /ext:supplier is signed in the clear in event\[0\]/);
  assert.equal(presentSdJwt(own, { hide: ['ext:cost'] }).hidden.length, 1);
  // One event was signed with the field in the clear, the other one was not.
  const mixed = hideable('bizLocation', { id: PLACE });
  const half = token(payload([{ ...event(), _sd: [hashDisclosure(mixed)] }, event({ bizLocation: { id: PLACE } }, 2)]), [mixed]);
  assert.throws(() => sdDisclose(half, { hide: ['bizLocation'] }), /can be hidden in some events only: bizLocation is signed in the clear in event\[1\]/);
  assert.equal(presentSdJwt(half, { hide: ['event[0].bizLocation'] }).hidden.length, 1);
});

test('selectors name a field of all events, of one event, or all fields', () => {
  const issued = sign(r7), count = options => presentSdJwt(issued, options).hidden.map(d => `${d.eventIndex}.${d.claim}`);
  const readPoints = issued.disclosures.filter(d => d.claim === 'readPoint');
  assert.equal(count({ hide: ['readPoint'] }).length, readPoints.length);
  assert.deepEqual(count({ hide: ['event[2].readPoint'] }), ['2.readPoint']);
  assert.deepEqual(count({ hide: [readPoints[3].eventID + '#readPoint'] }), [readPoints[3].eventIndex + '.readPoint']);
  assert.equal(count({ hide: ['*'] }).length, issued.disclosures.length);
  assert.equal(count({ reveal: ['*'] }).length, 0);
  assert.equal(count({ reveal: ['event[2].*'] }).length, issued.disclosures.filter(d => d.eventIndex !== 2).length);
});

test('--reveal of a field that is in no event is answered with an alert', async () => {
  const issued = put('issued.json', (await sdSign(R7)).out);
  const typo = await run('dte', 'sd-disclose', '--file', issued, '--reveal', 'bizLocation', '--reveal', 'readpoint');
  assert.equal(typo.code, 0);
  assert.equal(JSON.parse(typo.out).summary.retainedCount, 1);
  assert.match(typo.err, /NOTHING_TO_REVEAL \(readpoint\)/);
  assert.doesNotMatch((await run('dte', 'sd-disclose', '--file', issued, '--reveal', 'bizLocation', '--reveal', 'bizStep')).err, /NOTHING_TO_REVEAL/);
});

test('--disclose-field: fields that always show are refused, fields in no event are named', async () => {
  for (const name of ['type', 'eventID', 'eventTime', 'eventTimeZoneOffset', 'action', 'errorDeclaration']) {
    const { code, out, err } = await sdSign(R7, '--disclose-field', name);
    assert.deepEqual([code, out], [1, ''], name);
    assert.match(err, new RegExp(name + ' can never be hidden'));
  }
  const typo = await sdSign(R7, '--disclose-field', 'bizLocaton', '--disclose-field', 'readPoint');
  assert.equal(typo.code, 0);
  assert.match(typo.err, /FIELD_IN_NO_EVENT \(bizLocaton\)/);
  const { alerts } = issueSdJwt([r7], { ...signing, discloseFields: ['bizLocaton', 'readPoint'] });
  assert.deepEqual(alerts.map(a => [a.reason, a.count, a.examples]), [['FIELD_IN_NO_EVENT', 1, ['bizLocaton']]]);
  assert.equal((await sdSign(R7, '--disclose-field', 'readPoint')).err, '');
});

test('every field with a prefix can be hidden unless the signer says otherwise', () => {
  const doc = documentOf(event({ 'acme:cost': 12, 'ext:note': 'x' }), { acme: 'https://example.org/acme/', ext: 'https://example.org/ext/' });
  const issued = sign(doc);
  assert.deepEqual(issued.disclosures.map(d => d.claim).sort(), ['acme:cost', 'ext:note']);
  assert.deepEqual(presentSdJwt(issued, { hide: ['*ext'] }).hidden.length, 2);
  assert.equal(verify(sdDisclose(issued, { hide: ['acme:cost'] })).authenticated, true);
});

test('nobody can hide that an event was withdrawn', () => {
  const withdrawn = event({ errorDeclaration: { declarationTime: '2026-05-03T00:00:00Z', reason: 'did_not_occur' } });
  const issued = sign(documentOf(withdrawn), { discloseAll: true });
  assert.ok(!issued.disclosures.some(d => d.claim === 'errorDeclaration'));
  assert.throws(() => sdDisclose(issued, { hide: ['errorDeclaration'] }), /cannot be hidden/);

  // Version 0.17.0 signed such files.
  const { errorDeclaration, ...rest } = withdrawn, declared = hideable('errorDeclaration', errorDeclaration), place = hideable('readPoint', { id: PLACE });
  const old = token(payload({ ...rest, _sd: [hashDisclosure(declared), hashDisclosure(place)] }), [declared, place]);
  assert.throws(() => sdDisclose(old, { hide: ['errorDeclaration'] }), /cannot be hidden/);
  for (const options of [{ hide: ['*'] }, { hide: ['readPoint'] }, { reveal: ['bizStep'] }]) {
    const { reconstructed } = verify(sdDisclose(old, options));
    assert.deepEqual(reconstructed.credentialSubject, [withdrawn]);
  }
  // Somebody who does not use this tool can still cut it out.
  const cut = verify(old.replace(declared + '~', ''));
  assert.match(cut.notices.find(n => n.reason === 'FIELDS_REDACTED').detail, /errorDeclaration, which withdraws the event/);
});

test('events without an ID are verified like others', () => {
  const doc = documentOf([without(event({ readPoint: { id: PLACE } }), 'eventID'), without(event({ readPoint: { id: PLACE } }, 2), 'eventID')]);
  for (const decoys of [0, 1]) {
    const issued = sign(doc, { decoys });
    for (const file of [issued, sdDisclose(issued, { hide: ['event[1].readPoint'] })]) {
      const report = verify(file, { documents: [doc] });
      assert.deepEqual([report.valid, report.authenticated, report.content], [true, true, file === issued ? 'matches' : 'partial']);
    }
  }
});

test('events of one moment without an ID find their own source, whatever is hidden', () => {
  // All of them look alike once the place is hidden, except for the quantity.
  const events = Array.from({ length: 6 }, (_, i) => ({ ...without(event({}, 1), 'eventID'), readPoint: { id: PLACE }, 'ext:n': i % 2, ...(i > 2 ? { 'ext:m': i } : {}) }));
  const doc = documentOf(events, { ext: 'https://example.org/ext/' });
  const issued = sign(doc);
  for (const hide of [['event[0].readPoint', 'event[0].ext:n'], ['ext:n'], ['ext:m', 'event[1].*'], ['*']]) {
    const report = verify(sdDisclose(issued, { hide }), { documents: [doc] });
    assert.deepEqual([report.valid, report.content, report.sourceComparison.matchedEvents], [true, 'partial', 6], hide.join());
  }
});

test('a hidden part does not switch the rules off for the part that is shown', () => {
  const bad = {
    'business step': event({ bizStep: 'shiping' }), 'time': event({ eventTime: 'yesterday' }), 'no time': without(event(), 'eventTime'),
    'action': event({ action: 'WATCH' }), 'no action': without(event(), 'action'), 'type': event({ type: 'FakeEvent' }), 'unknown field': event({ bizzStep: 'shipping' }),
    'check digit': event({ bizLocation: { id: 'https://id.gs1.org/414/9521321000011' } }), 'not an object': 'event',
  };
  for (const [name, ev] of Object.entries(bad)) {
    for (const digests of [0, 1, 16]) {
      const report = verify(token(payload(typeof ev === 'string' ? ev : { ...ev, ...(digests ? { _sd: Array.from({ length: digests }, decoy) } : {}) })));
      assert.deepEqual([report.valid, report.authenticated, report.reconstructed], [false, false, null], name + ', ' + digests);
      assert.ok(codes(report).includes('InvalidInput'), name);
    }
  }
  // One digest is one field at most. This event lacks the goods and the parent.
  const box = { ...without(event(), 'epcList'), type: 'AggregationEvent', action: 'ADD', bizStep: 'packing' };
  assert.equal(verify(token(payload({ ...box, _sd: [decoy()] }))).valid, false);
  assert.equal(verify(token(payload({ ...box, _sd: [decoy(), decoy()] }))).valid, true);
  // An empty list of items is allowed next to quantities, and those may be hidden.
  assert.equal(verify(token(payload(event({ epcList: [] })))).valid, false);
  assert.ok(reasons(verify(token(payload({ ...event({ epcList: [] }), _sd: [decoy()] }))).notices).includes('RULES_NOT_CHECKED'));
});

test('hiding any field of a good event leaves it valid and says which rule was not checked', () => {
  let unchecked = 0;
  for (const name of ['r7', 'r7-correction', 'cold-chain', 'transformation']) {
    const issued = sign(readJSON(example(name)), { discloseAll: true });
    for (const { eventIndex, claim } of issued.disclosures.slice(0, 80)) {
      const report = verify(sdDisclose(issued, { hide: [`event[${eventIndex}].${claim}`] }));
      assert.deepEqual([report.valid, report.authenticated, codes(report)], [true, true, []], `${name} event[${eventIndex}].${claim}`);
      if (reasons(report.notices).includes('RULES_NOT_CHECKED')) unchecked++;
    }
    const bare = verify(sdDisclose(issued, { hide: ['*'] }));
    assert.deepEqual([bare.valid, bare.authenticated], [true, true], name);
    assert.ok(reasons(bare.notices).includes('RULES_NOT_CHECKED'), name);
  }
  assert.ok(unchecked > 0);
  const goods = sdDisclose(sign(documentOf(event()), { discloseAll: true }), { hide: ['epcList'] });
  const { examples } = verify(goods).notices.find(n => n.reason === 'RULES_NOT_CHECKED');
  assert.equal(examples[0].path, 'dte.credentialSubject[0]');
  assert.match(examples[0].rule, /expected objects/);
});

test('hidden elements of a list are supported when valid, and malformed placeholders are refused', () => {
  const element = Buffer.from(JSON.stringify(['0123456789abcdef', 'https://id.gs1.org/01/09521321000018/21/S2'])).toString('base64url');
  const ev = event(), listed = token(payload({ ...ev, epcList: [...ev.epcList, { '...': hashDisclosure(element) }] }));
  const hiddenRes = verify(listed);
  assert.deepEqual([hiddenRes.valid, hiddenRes.authenticated], [true, true]);
  assert.equal(hiddenRes.reconstructed.credentialSubject[0].epcList.length, 1);
  const shownRes = verify(listed + element + '~');
  assert.deepEqual([shownRes.valid, shownRes.authenticated], [true, true]);
  assert.equal(shownRes.reconstructed.credentialSubject[0].epcList.length, 2);
  // Malformed array placeholder with extra sibling key fails closed
  const bad = verify(token(payload({ ...ev, epcList: [{ '...': hashDisclosure(element), extra: 1 }] })));
  assert.deepEqual([bad.valid, bad.authenticated], [false, false]);
  assert.ok(codes(bad).includes('INVALID_ARRAY_DISCLOSURE'));
});

test('one digest in two places is refused, and names that the format needs are not signed', () => {
  const one = decoy();
  const twice = verify(token(payload([{ ...event(), _sd: [one] }, { ...event({}, 2), _sd: [one] }])));
  assert.deepEqual([twice.valid, codes(twice)], [false, ['DUPLICATE_SD_DIGEST']]);
  for (const inner of [{ _sd: ['x'] }, { '...': one }, [{ '...': one }], { _sd_alg: 'md5' }, { deep: { constructor: 1 } }]) {
    assert.throws(() => sign(documentOf(event({ 'ext:own': inner }), { ext: 'https://example.org/ext/' })), e => e instanceof ProfileError && e.code === 'Unsupported' && /Rename it/.test(e.message));
  }
  // The same words as a value are harmless.
  assert.equal(verify(sign(documentOf(event({ 'ext:own': '{"_sd":["..."]}' }), { ext: 'https://example.org/ext/' }))).valid, true);
});

test('what is hidden outside the events costs the authentication', () => {
  const past = hideable('exp', 1700000000), until = hideable('validUntil', '2026-01-01T00:00:00Z');
  const status = hideable('credentialStatus', { id: 'https://example.org/status/3', type: 'BitstringStatusListEntry' });
  const cases = [
    [payload(event(), { _sd: [hashDisclosure(past)] }), past, 'EXPIRED'],
    [payload(event(), {}, { _sd: [hashDisclosure(until)] }), until, 'EXPIRED'],
    [payload(event(), {}, { _sd: [hashDisclosure(status)] }), status, 'CREDENTIAL_STATUS_NOT_CHECKED'],
  ];
  for (const [body, disclosure, reason] of cases) {
    const hidden = verify(token(body)), shown = verify(token(body, [disclosure]));
    assert.deepEqual([hidden.valid, hidden.authenticated, reasons(hidden.alerts)], [true, false, ['HIDDEN_OUTSIDE_EVENTS']], reason);
    assert.deepEqual([shown.authenticated, reasons(shown.alerts)], [false, [reason]]);
  }
});

test('a status list has to be looked up, under either name', async () => {
  const list = { status_list: { idx: 3, uri: 'https://example.org/status/1' } };
  const file = put('status.txt', token(payload(event(), { status: list })));
  const open = await sdVerify(file, '--require-authenticated');
  assert.equal(open.code, 2);
  assert.match(open.err, /CREDENTIAL_STATUS_NOT_CHECKED/);
  const looked = await sdVerify(file, '--require-authenticated', '--status-checked');
  assert.equal(looked.code, 0);
  assert.equal(JSON.parse(looked.out).authenticated, true);
  assert.equal(verify(token(payload(event(), {}, { credentialStatus: { id: 'https://example.org/status/3', type: 'BitstringStatusListEntry' } }))).authenticated, false);
});

test('odd claims are answered with an error code, never with a raw error', () => {
  const cases = [
    [{ nbf: 1e15 }, 'INVALID_NBF'], [{ exp: -1e15 }, 'INVALID_EXP'], [{ iat: 1e15 }, 'INVALID_IAT'], [{ exp: '2030' }, 'INVALID_EXP'], [{ exp: null }, 'INVALID_EXP'],
    [{ jti: 'https://example.org/dte/2' }, 'ID_MISMATCH'], [{ iss: 'did:web:other.example.org' }, 'ISSUER_MISMATCH'], [{ vct: 1 }, 'INVALID_VCT'], [{ _sd_alg: 'sha-512' }, 'UNSUPPORTED_SD_ALG'],
  ];
  for (const [more, code] of cases) {
    const report = verify(token(payload(event(), more)));
    assert.ok(codes(report).includes(code), code);
    assert.deepEqual([report.valid, report.authenticated], [false, false], code);
  }
  for (const kid of [7, null, ['a'], undefined]) assert.ok(codes(verify(token(payload(event()), [], { kid }))).includes('INVALID_VERIFICATION_METHOD'));
  for (const dte of [null, 7, [], { credentialSubject: 7 }, { credentialSubject: [null] }, { _sd: 7 }, { '@context': 7, credentialSubject: [event()] }]) {
    for (const documents of [undefined, [r7]]) assert.equal(verify(token({ ...payload(event()), dte }), { documents }).valid, false, JSON.stringify(dte));
  }
  assert.ok(reasons(verify(token(payload(event(), { cnf: { jwk: {} }, aud: 'x' }))).notices).includes('FIELDS_NOT_EVALUATED'));
  // JSON can hold an object that cannot be made into text.
  const odd = { toString: 1 };
  for (const [text, code] of [[token(payload(event(), { vct: odd })), 'INVALID_VCT'], [token(payload(event(), { _sd_alg: odd })), 'UNSUPPORTED_SD_ALG'],
    [token(payload(event()), [], { typ: odd }), 'INVALID_TYP'], [token(payload(event()), [], { alg: odd }), 'UNSUPPORTED_ALG']]) assert.ok(codes(verify(text)).includes(code), code);
  for (const header of [{ typ: odd }, { alg: odd }]) assert.throws(() => sdDisclose(token(payload(event()), [], header), { hide: ['*'] }), ProfileError);
  const place = hideable('readPoint', { id: PLACE }), unnamed = token(payload({ ...event({ eventID: odd }), _sd: [hashDisclosure(place)] }), [place]);
  assert.equal(presentSdJwt(unnamed, { hide: ['readPoint'] }).hidden[0].eventID, null);
});

test('what breaks the format is refused, shown or not', () => {
  const place = { id: PLACE }, odd = {
    'no salt': b64(['', 'readPoint', place]), 'a salt that is a number': b64([7, 'readPoint', place]), 'four parts': b64(['0123456789abcdef', 'readPoint', place, 1]),
    'one part': b64(['0123456789abcdef']), 'no list': b64({ readPoint: place }), 'padding at the end': hideable('readPoint', place) + '=',
  };
  for (const [name, text] of Object.entries(odd)) {
    const digest = crypto.createHash('sha256').update(text).digest('base64url'), report = verify(token(payload({ ...event(), _sd: [digest] }), [text]));
    assert.deepEqual([report.valid, report.authenticated, codes(report).includes('INVALID_DISCLOSURE')], [false, false, true], name);
  }
  assert.throws(() => hashDisclosure('YQ=='), { code: 'InvalidInput' });
  for (const digest of [7, null, 'YQ==', '']) assert.ok(codes(verify(token(payload({ ...event(), _sd: [digest] })))).includes('INVALID_SD_DIGEST'), String(digest));
  // A file that is bound to the key of a receiver cannot be cut down again,
  // and a malformed or unbound KB-JWT fails closed.
  const bound = sign(r7).compact + 'e30.e30.AAAA';
  assert.throws(() => sdDisclose(bound, { hide: ['readPoint'] }), /key-binding/);
  const boundReport = verify(bound);
  assert.deepEqual([boundReport.valid, boundReport.authenticated], [false, false]);
  assert.ok(codes(boundReport).some(c => ['INVALID_KB_JWT', 'MISSING_HOLDER_CNF', 'KB_SD_HASH_MISMATCH'].includes(c)));
});

test('the dates of the token count to the second', () => {
  const now = Date.parse(NOW) / 1000, status = more => { const { valid, authenticated, validity } = verify(token(payload(event(), more))); return [valid, authenticated, validity.status]; };
  assert.deepEqual(status({ exp: now + 1 }), [true, true, 'current']);
  assert.deepEqual(status({ exp: now }), [false, false, 'expired'], 'RFC 7519: not on the second of exp or after it');
  assert.deepEqual(status({ nbf: now }), [true, true, 'current']);
  assert.deepEqual(status({ nbf: now + 1 }), [false, false, 'not-yet-valid']);
  const { validFrom, validUntil } = sign(r7, { validFrom: '2026-12-01T00:00:00Z' });
  assert.deepEqual([validFrom, validUntil], ['2026-12-01T00:00:00Z', undefined], 'the file says what was asked for');
});

test('a key signs for its owner only', () => {
  const other = 'did:web:other.example.org', { issuer } = wrapDte([documentOf(event())], about);
  // The whole credential names somebody else, and the key is ours.
  const foreign = verify(token(payload(event(), { iss: other }, { issuer: { ...issuer, id: other } })));
  assert.deepEqual([foreign.valid, foreign.authenticated, foreign.signer, codes(foreign)], [false, false, 'differs-from-issuer', ['SIGNER_NOT_ISSUER']]);
  // The credential is ours, and the name of the key is that of somebody else.
  const borrowed = verify(token(payload(event()), [], { kid: other + '#key-1' }));
  assert.deepEqual([borrowed.authenticated, borrowed.signer, codes(borrowed)], [false, 'differs-from-issuer', ['SIGNER_NOT_ISSUER']]);
  const own = 'did:key:' + multikeyOf(keys.publicKey), plain = verify(token(payload(event()), [], { kid: own }));
  assert.deepEqual([plain.authenticated, plain.signer], [true, 'matches-issuer'], 'a did:key says nothing about the owner, the caller does');
});

test('a field that another issuer hid inside of a field goes with it, whatever its name', () => {
  const kind = hideable('type', 'owning_party'), outer = hideable('ext:own', { a: 1, _sd: [hashDisclosure(kind)] });
  const [ctx, vocabulary, gs1] = wrapDte([documentOf(event())], about)['@context'];
  const issued = token(payload({ ...event(), _sd: [hashDisclosure(outer)] }, {}, { '@context': [ctx, vocabulary, gs1, { ext: 'https://example.org/ext/' }] }), [outer, kind]);
  assert.deepEqual(verify(issued).reconstructed.credentialSubject[0]['ext:own'], { a: 1, type: 'owning_party' });
  const cut = presentSdJwt(issued, { hide: ['ext:own'] });
  assert.deepEqual([cut.hidden.map(d => d.claim), verify(cut.file).valid], [['ext:own', 'type'], true]);
});

test('--source gives the answer of dte verify, and partial only for what can be hidden', () => {
  const ext = { ext: 'https://example.org/one/' }, place = { readPoint: { id: PLACE } };
  const doc = documentOf([event(place), event(place, 2)], ext);
  const changed = (more, ...gone) => documentOf([without(event({ ...place, ...more }), ...gone), event(place, 2)], ext);
  const cases = {
    same: doc,
    'an event was left out': documentOf([event(place), event(place, 2), event(place, 3)], ext),
    'an event of its own': documentOf(event(place), ext),
    'another place': changed({ readPoint: { id: 'https://id.gs1.org/414/9521321000025' } }),
    'a field more in the source': changed({ disposition: 'in_transit' }),
    'a field less in the source': changed({}, 'bizStep'),
    'another spelling of the item': changed({ epcList: ['urn:epc:id:sgtin:9521321.000001.S1'] }),
    'the same moment in another zone': changed({ eventTime: '2026-05-01T09:00:00+09:00' }),
    'withdrawn since': changed({ errorDeclaration: { declarationTime: '2026-05-03T00:00:00Z' } }),
    'the prefix means something else': documentOf([event({ ...place, 'ext:a': 1 }), event(place, 2)], { ext: 'https://example.org/two/' }),
  };
  for (const [name, source] of Object.entries(cases)) {
    const signed = name.startsWith('the prefix') ? documentOf([event({ ...place, 'ext:a': 1 }), event(place, 2)], ext) : doc;
    const expected = verifyDte(wrapDte([signed], about), { at: NOW, documents: [source] });
    const actual = verify(sign(signed), { documents: [source] });
    assert.deepEqual([actual.content, actual.valid], [expected.content, expected.valid], name);
    assert.deepEqual(reasons(actual.alerts).filter(x => x === 'SOURCE_SUBSET'), reasons(expected.alerts).filter(x => x === 'SOURCE_SUBSET'), name);
  }
  // Two copies of an event need two copies in the source.
  const both = sign([doc, doc]);
  assert.equal(verify(both, { documents: [doc] }).content, verifyDte(wrapDte([doc, doc], about), { at: NOW, documents: [doc] }).content);
  assert.equal(verify(both, { documents: [doc, doc] }).content, 'matches');
  // One place is hidden, so one field may be missing. The disposition was never signed.
  const hidden = sdDisclose(sign(doc), { hide: ['event[0].readPoint'] });
  assert.equal(verify(hidden, { documents: [doc] }).content, 'partial');
  assert.equal(verify(hidden, { documents: [cases['a field more in the source']] }).content, 'differs');
});

test('digests that stand for no field of the source are counted', () => {
  const doc = documentOf(event({ disposition: 'recalled' })), less = documentOf(event());
  const noted = report => report.notices.filter(n => n.reason === 'DIGESTS_BEYOND_SOURCE').map(n => n.count);
  const hidden = verify(sdDisclose(sign(doc, { discloseAll: true }), { hide: ['disposition'] }), { documents: [less] });
  assert.deepEqual([hidden.content, noted(hidden), hidden.sourceComparison.digestsBeyondSource], ['matches', [1], 1]);
  assert.deepEqual(noted(verify(sign(doc, { decoys: 3 }), { documents: [doc] })), [3]);
  for (const file of [sign(doc), sdDisclose(sign(doc, { discloseAll: true }), { hide: ['disposition'] })]) assert.deepEqual(noted(verify(file, { documents: [doc] })), []);
});

test('a source that cannot be compared never ends as a match', () => {
  const doc = documentOf(event()), issued = sign(doc);
  for (const documents of [[], {}, 'text', [null], [event()], [doc, documentOf(event({ bizStep: 'nonsense' }, 2))], [{ ...doc, '@context': undefined }]]) {
    const report = verify(issued, { documents });
    assert.deepEqual([report.content, report.valid, report.authenticated], ['differs', false, false], JSON.stringify(documents).slice(0, 60));
  }
});

test('signing takes contexts over and warns as dte wrap does', async () => {
  const names = { acme: 'https://example.org/acme/', 'acme:when': { '@type': 'http://www.w3.org/2001/XMLSchema#date' }, grade: { '@id': 'acme:grade' } };
  const doc = documentOf(event({ 'acme:when': '2026-05-01', 'acme:result': { grade: 'A' } }), names);
  const { reconstructed } = verify(sign(doc));
  assert.deepEqual(reconstructed['@context'], wrapDte([doc], about)['@context']);
  assert.equal(verify(sign(doc), { documents: [doc] }).content, 'matches');

  const past = await sdSign(R7, '--valid-until', '2020-01-01T00:00:00Z'), future = await sdSign(R7, '--created', '2999-01-01T00:00:00Z');
  assert.deepEqual([past.code, future.code], [0, 0]);
  assert.match(past.err, /EXPIRED/);
  assert.match(future.err, /PROOF_FROM_FUTURE/);
  assert.equal((await sdSign(R7, '--valid-from', '2999-01-01T00:00:00Z')).err, '');

  const didKey = pair => 'did:key:' + multikeyOf(pair.publicKey) + '#' + multikeyOf(pair.publicKey);
  assert.throws(() => sign(r7, { verificationMethod: didKey(others) }), /did:key of another key/);
  const own = didKey(keys).split('#')[0];
  assert.equal(verify(sign(r7, { verificationMethod: didKey(keys), issuer: own }), { keyOwner: own }).authenticated, true);
});

test('time, owner and exit codes are those of dte verify', () => {
  const period = { validFrom: '2026-06-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z', created: '2026-06-01T00:00:00Z' };
  const both = { sd: sign(r7, period), dte: wrapDte([r7], { ...about, ...period, signKey: keys.privateKey, verificationMethod: KID }) };
  const cases = [
    { at: '2026-05-31T23:59:59Z' }, { at: '2026-06-01T00:00:00Z' }, { at: '2026-12-30T23:59:59Z' }, { at: '2026-12-31T00:00:00Z' }, { at: '2026-12-31T00:00:01Z' }, { at: '2020-01-01T00:00:00Z' },
    { keyOwner: undefined }, { keyOwner: 'did:web:other.example.org' }, { verifyKey: others.publicKey }, { expectedVerificationMethod: ISSUER + '#key-2' }, { verifyKey: undefined, keyOwner: undefined },
  ];
  for (const more of cases) {
    const options = { verifyKey: keys.publicKey, keyOwner: ISSUER, at: '2026-12-27T00:00:00Z', ...more };
    for (const name of Object.keys(options)) if (options[name] === undefined) delete options[name];
    const a = sdVerifyDte(both.sd, options), b = verifyDte(both.dte, options), label = JSON.stringify(more.at ?? Object.keys(more));
    assert.deepEqual([a.valid, a.authenticated, a.validity.status], [b.valid, b.authenticated, b.validity.status], label);
    // The other key is named in an error. The signature itself holds.
    if (!more.expectedVerificationMethod) assert.deepEqual([a.signature, a.signer], [b.signature, b.signer], label);
    for (const strict of [false, true]) assert.equal(trustExitCode(a, strict), trustExitCode(b, strict), label);
  }
});

test('a hidden place that also stands in another field is named', async () => {
  const doc = documentOf([event({ readPoint: { id: PLACE }, bizLocation: { id: PLACE } }), event({ readPoint: { id: 'https://id.gs1.org/414/9521321000025' } }, 2)]);
  const issued = sign(doc), { alerts } = presentSdJwt(issued, { hide: ['bizLocation'] });
  assert.deepEqual(alerts.map(a => [a.reason, a.count, a.examples]), [['HIDDEN_VALUE_STILL_SHOWN', 1, ['event[0].bizLocation is in event[0].readPoint']]]);
  assert.deepEqual(presentSdJwt(issued, { hide: ['bizLocation', 'event[0].readPoint'] }).alerts, []);
  const { code, out, err } = await run('dte', 'sd-disclose', '--file', put('issued.json', issued), '--hide', 'bizLocation');
  assert.equal(code, 0);
  assert.match(err, /HIDDEN_VALUE_STILL_SHOWN \(event\[0\]\.bizLocation is in event\[0\]\.readPoint\)/);
  assert.doesNotMatch(out, /HIDDEN_VALUE|bizLocation/);
  // The other field was signed in the clear.
  const clear = sign(documentOf(event({ readPoint: { id: PLACE }, bizLocation: { id: PLACE } })), { discloseFields: ['bizLocation'] });
  assert.deepEqual(presentSdJwt(clear, { hide: ['bizLocation'] }).alerts.map(a => [a.reason, a.examples]), [['HIDDEN_VALUE_STILL_SHOWN', ['event[0].bizLocation is in event[0].readPoint']]]);
  // The same with a prefix of the document.
  const own = sign(documentOf(event({ readPoint: { id: 'ex:plant-1' }, bizLocation: { id: 'ex:plant-1' } }), { ex: 'https://example.org/id/' }));
  assert.deepEqual(reasons(presentSdJwt(own, { hide: ['bizLocation'] }).alerts), ['HIDDEN_VALUE_STILL_SHOWN']);
  // Two readings of one kind and two orders of one kind have only that in common.
  const reading = type => ({ sensorElementList: [{ sensorReport: [{ type, value: 4, uom: 'CEL' }] }] }), order = (type, n) => ({ bizTransactionList: [{ type, bizTransaction: 'urn:epc:id:gdti:9521321.00001.' + n }] });
  for (const type of ['https://ref.gs1.org/voc/Temperature', 'https://gs1.org/voc/Temperature', 'gs1:Temperature']) {
    assert.deepEqual(presentSdJwt(sign(documentOf([event(reading(type)), event(reading(type), 2)])), { hide: ['event[0].sensorElementList'] }).alerts, [], type);
  }
  for (const type of ['https://ref.gs1.org/cbv/BTT-po', 'https://example.org/orders/internal', 'ex:internal']) {
    assert.deepEqual(presentSdJwt(sign(documentOf([event(order(type, 1)), event(order(type, 2), 2)], { ex: 'https://example.org/orders/' })), { hide: ['event[0].bizTransactionList'] }).alerts, [], type);
  }
  const held = n => event({ disposition: 'ex:on_hold' }, n);
  assert.deepEqual(presentSdJwt(sign(documentOf([held(1), held(2)], { ex: 'https://example.org/disp/' }), { discloseAll: true }), { hide: ['event[0].disposition'] }).alerts, []);
  // The words of the vocabulary are no secret.
  const words = sign(documentOf(event({ disposition: 'https://ref.gs1.org/cbv/Disp-in_transit', persistentDisposition: { set: ['https://ref.gs1.org/cbv/Disp-in_transit'] } })), { discloseAll: true });
  assert.deepEqual(presentSdJwt(words, { hide: ['persistentDisposition'] }).alerts, []);
});

test('a hidden place is found in every spelling, and in the number of its door', () => {
  const urn = 'urn:epc:id:sgln:9521321.00001.', own = 'https://example.org/id/plant-1';
  const cases = [[urn + '0', PLACE, true], [PLACE, urn + '0', true], [urn + '12', PLACE, true], [PLACE + '/254/12', urn + '0', true], ['https://maker.example/414/9521321000018', PLACE, true],
    ['ex:plant-1', own, true], [own, 'ex:plant-1', true], ['https://EXAMPLE.org/id/plant-1', own, true],
    // The number of the building does not say which door, and another one says nothing.
    [PLACE, urn + '12', false], [urn + '13', urn + '12', false], ['urn:epc:id:sgln:9521321.00002.0', PLACE, false], ['ex:plant-2', own, false]];
  for (const [shown, hidden, told] of cases) {
    const issued = sign(documentOf(event({ readPoint: { id: shown }, bizLocation: { id: hidden } }), { ex: 'https://example.org/id/' }));
    assert.deepEqual(reasons(presentSdJwt(issued, { hide: ['bizLocation'] }).alerts), told ? ['HIDDEN_VALUE_STILL_SHOWN'] : [], shown + ' ' + hidden);
  }
});

test('an ID that is a hash of the event lets a hidden value be guessed, and the sender is told', () => {
  const issued = sign(r7), hashed = r7.epcisBody.eventList.findIndex(ev => /^ni:/.test(ev.eventID || '') && ev.readPoint);
  assert.ok(hashed >= 0);
  assert.deepEqual(reasons(presentSdJwt(issued, { hide: ['readPoint', 'bizLocation'] }).alerts), ['HIDDEN_VALUE_GUESSABLE']);
  // Another event was read at a door of the same building.
  assert.deepEqual(presentSdJwt(issued, { hide: [`event[${hashed}].readPoint`] }).alerts.map(a => [a.reason, a.examples]),
    [['HIDDEN_VALUE_STILL_SHOWN', [`event[${hashed}].readPoint is in event[0].readPoint`]], ['HIDDEN_VALUE_GUESSABLE', [`event[${hashed}].readPoint`]]]);
  assert.deepEqual(presentSdJwt(sign(documentOf(event({ readPoint: { id: PLACE } }))), { hide: ['readPoint'] }).alerts, []);
  // The hash covers no comment.
  const comment = sign(documentOf(event({ eventID: 'ni:///sha-256;' + 'a'.repeat(64) + '?ver=CBV2.0', 'rdfs:comment': 'checked by hand', 'ext:note': 'x' }), { ext: 'https://example.org/ext/' }));
  assert.deepEqual(presentSdJwt(comment, { hide: ['rdfs:comment'] }).alerts, []);
  assert.deepEqual(reasons(presentSdJwt(comment, { hide: ['ext:note'] }).alerts), ['HIDDEN_VALUE_GUESSABLE']);
});

test('the screen says when @context names a hidden field, and shows no control characters', async () => {
  const doc = documentOf(event({ 'ext:recipe': '2026-05-01', 'ext:note': 'x' }), { ext: 'https://example.org/ext/', 'ext:recipe': { '@type': 'xsd:date' } });
  const both = await run('dte', 'sd-disclose', '--file', put('named.json', sign(doc)), '--hide', '*ext');
  assert.match(both.err, /Of the hidden fields @context still has the names ext:recipe$/);
  assert.doesNotMatch((await run('dte', 'sd-disclose', '--file', put('named.json', sign(doc)), '--hide', 'ext:note')).err, /@context/);
  const odd = hideable('ext:a\u001b[2K\nepcis: hidden', 1), file = put('odd.txt', token(payload({ ...event(), _sd: [hashDisclosure(odd)] }), [odd]));
  const { code, err } = await run('dte', 'sd-disclose', '--file', file, '--reveal', '*');
  assert.deepEqual([code, err.split('\n').length, err.includes('\u001b')], [0, 1, false]);
});

test('what sd-sign writes for 1,000 events the other two commands can read', { timeout: 60000 }, async () => {
  const events = Array.from({ length: 1000 }, (_, i) => event({ readPoint: { id: PLACE }, bizLocation: { id: PLACE }, disposition: 'in_transit', recordTime: '2026-05-01T00:00:01Z',
    ...Object.fromEntries(Array.from({ length: 10 }, (_, k) => ['ext:f' + k, 'value ' + k])) }, i));
  const source = put('large.json', documentOf(events, { ext: 'https://example.org/ext/' }));
  const signed = await sdSign(source, '--disclose-all', '--decoys', '16', '--created', '2026-12-26T00:00:00Z');
  assert.equal(signed.code, 0, signed.err);
  const issued = put('large-sd.json', signed.out);
  assert.ok(JSON.parse(signed.out).summary.disclosableClaims >= 15000);
  const part = await run('dte', 'sd-disclose', '--file', issued, '--hide', 'ext:f3');
  assert.equal(part.code, 0, part.err);
  const { code, out } = await sdVerify(put('large-part.json', part.out), '--source', source, '--require-authenticated');
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).sourceComparison.redactedFieldCount, 1000);
});
