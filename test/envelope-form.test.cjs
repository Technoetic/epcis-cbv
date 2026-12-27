'use strict';

// dte wrap and dte verify are two halves of one promise: what the first one
// hands out, the second one takes. Whatever cannot be taken is refused at once,
// with the reason, while the author still has the documents at hand.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { wrapDte, verifyDte, extractEvents, maskEvents } = require('../kits/full/epcis/dte.cjs');
const { validateDocument } = require('../kits/full/epcis/validate.cjs');
const { createEd25519KeyPair, signDataIntegrity, multikeyOf } = require('../kits/full/epcis/signing.cjs');

const GS1 = 'https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld';
const OLD = 'https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld';
const OTHER = 'https://example.org/context.jsonld';
const OWN = { acme: 'https://example.org/acme/' };
const uuid = n => 'urn:uuid:00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const event = (more, n = 1) => ({ type: 'ObjectEvent', eventID: uuid(n), eventTime: '2026-05-01T00:00:00Z', eventTimeZoneOffset: '+09:00',
  action: 'OBSERVE', bizStep: 'shipping', epcList: ['https://id.gs1.org/01/09521234543213/21/S' + n], ...more });
const document = (context, ...events) => ({ '@context': context, type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-02T00:00:00Z',
  epcisBody: { eventList: events.length ? events : [event()] } });
const about = { id: 'https://example.org/dte/1', issuer: 'did:web:example.org', issuerName: 'Example Org' };
const parse = value => JSON.parse(JSON.stringify(value));
const wrap = (docs, more) => parse(wrapDte([].concat(docs), { ...about, ...more }));
const verify = (credential, docs, more) => verifyDte(credential, { documents: [].concat(docs), ...more });
const refused = (docs, more, code, where, reason) => assert.throws(() => wrap(docs, more), e => {
  assert.deepEqual([e.code, e.path], [code, where], e.message);
  assert.match(e.message, reason);
  return true;
});

test('an envelope around every document that the reader takes is accepted again', () => {
  const own = event({ 'acme:grade': 'A' });
  for (const doc of [
    // The same context under every address where GS1 published it.
    ...[GS1, OLD, GS1.replace('2.0.1/', ''), OLD.replace('https:', 'http:'), 'https://gs1.github.io/EPCIS/epcis-context.jsonld']
      .flatMap(address => [document([address]), document(address), document([address, OWN], own)]),
    // Its place in the list is up to the author.
    document([OWN, OLD], own), document([OTHER, GS1, OWN], own), document([GS1, OLD]), document([GS1, OTHER]),
    document([GS1, { ...OWN, 'acme:grade': { '@type': 'xsd:string' } }], own),
    // A term with a prefix that nobody declares says as little in the envelope as in the document.
    document([GS1], event({ bizStep: 'acme:sorting' }))]) {
    const text = JSON.stringify(doc['@context']);
    assert.equal(validateDocument(doc, true).length, 1, text);
    const credential = wrap(doc), report = verify(credential, doc);
    assert.deepEqual([report.valid, report.content, report.errors], [true, 'matches', []], text);
    assert.deepEqual(extractEvents(credential), doc.epcisBody.eventList, text);
    assert.equal(maskEvents(credential, { allowGuessable: true }).events.length, 1, text);
  }
  // The address is the author's, and other addresses are still no context of an envelope.
  assert.equal(wrap(document([OWN, OLD], own))['@context'][2], OLD);
  for (const address of [OTHER, OLD.replace('2.0.0', '2.1.0'), OLD.replace('ref.gs1.org', 'ref.gs1.org.example.com')]) {
    const credential = wrap(document([GS1]));
    credential['@context'][2] = address;
    assert.deepEqual(verifyDte(credential).errors.map(e => e.code), ['CONTEXT'], address);
  }
});

test('the envelope keeps what the document says about the type of a field', () => {
  const typed = { ...OWN, 'acme:when': { '@type': 'xsd:date' } }, doc = document([GS1, typed], event({ 'acme:when': '2026-05-01' }));
  assert.deepEqual(wrap(doc)['@context'].slice(3), [typed]);
  assert.deepEqual(wrap([doc, document([GS1, typed], event({}, 2))])['@context'].slice(3), [typed]);
  refused([doc, document([GS1, { ...typed, 'acme:when': { '@type': 'xsd:dateTime' } }], event({}, 2))], {}, 'Conflict', '@context', /prefix or value type/);
  // The envelope has one context for all. A type that one document states would hold for the text of the other one too.
  const text = document([GS1, OWN], event({ 'acme:when': 'in May' }, 2)), silent = document([GS1, OWN], event({ 'acme:grade': 'A' }, 2));
  refused([doc, text], {}, 'InvalidInput', '@context', /acme:when stands for nothing in the source and for \{"@type":"xsd:date"\} in the envelope.*so none was made/);
  assert.equal(verify(wrap([doc, silent]), [doc, silent]).content, 'matches');
  // To repeat the name without a type says nothing new.
  const repeats = document([GS1, { ...OWN, 'acme:when': { '@id': 'acme:when' } }], event({ 'acme:when': 'late May' }));
  assert.equal(verify(wrap([repeats, text]), [repeats, text]).content, 'matches');
});

test('the envelope keeps a name that the document defines without a prefix', () => {
  // Such a name has no place in EPCIS itself, only inside a field of one's own.
  const grade = { ...OWN, grade: { '@id': 'acme:grade' } }, part = event({ 'acme:part': { grade: 'A' } }), doc = document([GS1, grade], part);
  assert.deepEqual(wrap(doc)['@context'].slice(3), [grade]);
  assert.equal(verify(wrap(doc), doc).content, 'matches');
  refused([doc, document([GS1, { ...OWN, grade: { '@id': 'acme:class' } }], event({}, 2))], {}, 'Conflict', '@context', /prefix or value type/);
  refused([doc, document([GS1, OWN], event({ 'acme:part': { grade: 'A' } }, 2))], {}, 'InvalidInput', '@context', /the name grade stands for nothing in the source/);
  // One word for a prefix and for a name cannot go into one context.
  refused(document([GS1, { ...OWN, grade: 'https://example.org/grade/' }, grade], part), {}, 'Conflict', '@context', /prefix or value type/);
});

test('an envelope that gives a name another meaning than the source does not match it', () => {
  const own = { ...OWN, 'acme:when': { '@type': 'xsd:date' }, 'acme:link': { '@type': '@id' }, grade: { '@id': 'acme:grade' } };
  const differs = (doc, change) => {
    const credential = wrap(doc);
    assert.equal(verify(credential, doc).content, 'matches');
    change(credential['@context'][3]);
    const report = verify(credential, doc);
    assert.equal(report.valid, report.content === 'matches');
    return [report.content, report.errors.map(e => e.code + ' ' + e.path)];
  };
  const MATCHES = ['matches', []], MISMATCH = ['differs', ['SOURCE_MISMATCH @context', 'SOURCE_MISMATCH credentialSubject']];
  const when = document([GS1, own], event({ 'acme:when': '2026-05-01' })), inside = document([GS1, own], event({ 'acme:part': { grade: 'A' } }));
  for (const type of ['xsd:string', undefined]) {
    const change = context => { if (type) context['acme:when'] = { '@type': type }; else delete context['acme:when']; };
    assert.deepEqual([differs(when, change), differs(inside, change)], [MISMATCH, MATCHES], type);
  }
  for (const change of [context => { context.grade = { '@id': 'acme:other' }; }, context => { delete context.grade; }]) {
    assert.deepEqual([differs(inside, change), differs(when, change)], [MISMATCH, MATCHES]);
  }
  // A colon means something in an address and in the name of a type, and nothing in free text.
  const move = context => { context.note = 'https://example.org/other/'; };
  const noted = { ...own, note: 'https://example.org/note/', 'acme:kinds': { '@type': '@vocab', '@container': '@set' } };
  for (const [value, expected] of [[{ 'acme:part': { '@id': 'note:7' } }, MISMATCH], [{ 'acme:part': { '@type': ['note:Part'] } }, MISMATCH], [{ 'acme:link': 'note:7' }, MISMATCH],
    [{ 'acme:kinds': ['note:a', 'note:b'] }, MISMATCH], [{ 'acme:text': 'note:7' }, MATCHES], [{ 'acme:when': 'note:7' }, MATCHES], [{ 'acme:part': { '@value': 'note:7' } }, MATCHES]]) {
    assert.deepEqual(differs(document([GS1, noted], event(value)), move), expected, JSON.stringify(value));
  }
});

test('of two addresses of the GS1 context both go into the envelope', () => {
  for (const [list, expected] of [[[OLD, GS1], [OLD, GS1]], [[GS1, OLD], [GS1, OLD]], [[OLD, OLD], [OLD]], [[OLD, OTHER], [OLD]]]) {
    const doc = document([...list, OWN], event({ 'acme:grade': 'A' })), credential = wrap(doc);
    assert.deepEqual([credential['@context'].slice(2), verify(credential, doc).valid], [[...expected, OWN], true]);
  }
  refused([document([OLD]), document([GS1], event({}, 2))], {}, 'Conflict', '@context', /one EPCIS context URL/);
});

test('a name that only an unread address explains does not go into an envelope', () => {
  for (const [more, where] of [[{ 'acme:grade': 'A' }, 'eventList[0]'], [{ bizStep: 'acme:sorting' }, 'eventList[0].bizStep'],
    [{ epcList: ['acme:7'] }, 'eventList[0].epcList[0]'], [{ 'own:part': { grade: 'A' } }, 'eventList[0].own:part'],
    [{ sensorElementList: [{ sensorReport: [{ type: 'acme:Haze', value: 1 }] }] }, 'eventList[0].sensorElementList[0].sensorReport[0].type']]) {
    const own = { own: 'https://example.org/own/' }, doc = document([GS1, OTHER, own], event(more));
    assert.equal(validateDocument(doc, true).length, 1, where);
    assert.throws(() => wrap(doc), e => e.code === 'Unsupported' && e.path.startsWith('eventList[0]') && /Declare the prefix in the document itself/.test(e.message), where);
    // Declared by the document itself, the same names go in.
    if (!('own:part' in more)) assert.equal(verify(wrap(document([GS1, OTHER, own, OWN], event(more))), document([GS1, OTHER, own, OWN], event(more))).content, 'matches', where);
  }
});

test('a prefix has one meaning in the envelope and in every document of it', () => {
  const uses = document([GS1], event({ bizStep: 'acme:sorting' })), declares = document([GS1, OWN], event({ 'acme:grade': 'A' }, 2));
  refused([uses, declares], {}, 'InvalidInput', '@context', /acme stands for nothing in the source .* so none was made/);
  assert.equal(verify(wrap(declares), declares).content, 'matches');
  // Another address for the prefix after the envelope was made: every name of it is another one.
  for (const more of [{ 'acme:grade': 'A' }, { bizStep: 'acme:sorting' }, { epcList: ['acme:7'] }, { 'own:part': { 'acme:grade': 'A' } }]) {
    const doc = document([GS1, { ...OWN, own: 'https://example.org/own/' }], event(more)), changed = wrap(doc);
    changed['@context'][3].acme = 'https://example.org/other/';
    assert.deepEqual([verify(changed, doc).valid, verify(changed, doc).content], [false, 'differs'], JSON.stringify(more));
  }
  // A colon in free text means nothing, and a prefix that no event uses is no difference.
  const text = document([GS1, OWN], event({ 'acme:grade': 'A' })), open = document([GS1, { ...OWN, note: 'https://example.org/note/' }], event({ 'acme:grade': 'note: soft' }));
  for (const doc of [text, open]) {
    const changed = wrap(doc);
    changed['@context'][3].note = 'https://example.org/other/';
    assert.equal(verify(changed, doc).content, 'matches');
  }
  // GS1 declares cbvmda itself, so a document may repeat it and an envelope may leave it out.
  const ilmd = { ilmd: { 'cbvmda:lotNumber': 'L1' }, action: 'ADD', bizStep: 'commissioning' };
  const repeats = document([GS1, { cbvmda: 'urn:epcglobal:cbv:mda:' }], event(ilmd)), without = wrap(repeats);
  without['@context'].length = 3;
  assert.equal(verify(without, repeats).content, 'matches');
});

test('an issuer or a key that nobody could accept is refused when the envelope is made', () => {
  const doc = document([GS1]), issuer = { id: about.issuer, name: 'Example Org' };
  for (const type of [undefined, 'CredentialIssuer', ['CredentialIssuer', 'Organization']]) {
    assert.equal(verify(wrap(doc, { issuer: { ...issuer, ...(type && { type }) } }), doc).valid, true, String(type));
  }
  for (const type of ['Organization', ['Organization'], []]) refused(doc, { issuer: { ...issuer, type } }, 'InvalidInput', 'issuer.type', /must include CredentialIssuer.* so none was made/);

  const pair = createEd25519KeyPair(), other = createEd25519KeyPair(), didKey = x => 'did:key:' + multikeyOf(x.publicKey);
  const signing = { signKey: pair.privateKeyPem, created: '2026-05-02T00:00:00Z' };
  for (const verificationMethod of [didKey(pair), didKey(pair) + '#' + multikeyOf(pair.publicKey), about.issuer + '#key-1']) {
    assert.equal(verify(wrap(doc, { ...signing, verificationMethod }), doc, { verifyKey: pair.publicKeyPem, keyOwner: about.issuer }).authenticated, true, verificationMethod);
  }
  for (const verificationMethod of [didKey(other), didKey(pair) + '#key-1', 'did:key:x']) {
    refused(doc, { ...signing, verificationMethod }, 'InvalidInput', 'verificationMethod', /not the key that signs/);
    assert.throws(() => signDataIntegrity({ a: 1 }, { ...signing, verificationMethod }), e => e.path === 'verificationMethod');
  }
});

test('on the command line an envelope that has run out is made, and somebody is told', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envelope-form-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, value) => { const file = path.join(dir, name); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return file; };
  const file = put('doc.json', document([OLD])), key = put('key.pem', createEd25519KeyPair().privateKeyPem);
  const run = (...more) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '../kits/full/epcis/cli.cjs'), 'dte', 'wrap', '--file', file, '--id', about.id, '--issuer', about.issuer,
      '--issuer-name', about.issuerName, ...more], { encoding: 'utf8', windowsHide: true });
    return [r.status, r.stderr.trim(), r.stdout ? JSON.parse(r.stdout).credentialSubject.length : 0];
  };
  assert.deepEqual(run('--valid-from', '2098-01-01T00:00:00Z', '--valid-until', '2099-01-01T00:00:00Z'), [0, '', 1]);
  assert.deepEqual(run('--valid-until', '2020-01-01T00:00:00Z'), [0, 'epcis: review required — 1 reason(s): EXPIRED', 1]);
  assert.deepEqual(run('--sign-key', key, '--verification-method', about.issuer + '#1', '--created', '2099-01-01T00:00:00Z'),
    [0, 'epcis: review required — 1 reason(s): PROOF_FROM_FUTURE', 1]);
});
