'use strict';

// fsync and full_page_writes in every spelling that PostgreSQL takes and in every place that
// check reads: settings files, ALTER SYSTEM, YAML of the operators and command lines.
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateControls } = require('../lib/controls.cjs');
const { classifyFile } = require('../lib/workspace.cjs');

const CONF = 'ops/postgresql.conf';
const conf = (text, name = CONF) => ({ [name]: `jit = off\nmax_connections = 100\n${text}\n` });
const compose = (command, name = 'docker-compose.yml') => ({ ...conf(''), [name]: `services:\n  db:\n    image: postgres:17\n    command: ${command}\n` });

const control = (files, id) => evaluateControls({ root: '.', files: Object.entries(files).map(([p, text]) => ({ path: p, kind: classifyFile(p), text })), skipped: [], skippedByReason: {}, unicodeFindings: [] }, { profile: 'auto' }).controls.find((c) => c.id === id);

// Which cases do not end as expected: a finding of T02, or none.
function wrong(cases) {
  return cases.filter(([want, , files]) => {
    const c = control(files, 'T02');
    return want !== (c.status === 'fail' && c.findings.some((x) => /^(?:fsync|full_page_writes) = .* loses or damages data/.test(x.message) && x.file && x.line > 0));
  }).map(([want, name]) => `${name}: ${want ? 'no finding' : 'a finding'}`);
}

test('every spelling of off counts, and every spelling of on does not', () => {
  assert.deepEqual(wrong([
    ...['off', 'OFF', 'of', "'off'", 'false', 'FALSE', 'f', 'fal', 'no', "'n'", '0', "'0'"].map((v) => [true, v, conf(`fsync = ${v}`)]),
    ...['on', 'ON', "'on'", 'true', 't', 'yes', 'y', '1'].map((v) => [false, v, conf(`fsync = ${v}\nfull_page_writes = ${v}`)]),
    [true, 'without an equals sign', conf('fsync off')],
    [true, 'capitals and tabs', conf('\tFSYNC\t=\toff\t')],
    [true, 'a comment behind', conf("full_page_writes = 'off' # it's faster")],
    [true, 'a comment without a blank', conf('fsync = off# for the import')],
    [false, 'only a comment', conf('#fsync = off')],
    [true, 'on, then off', conf('fsync = on\nfsync = off')],
    [false, 'off, then on', conf('fsync = off\nfsync = on')],
    [true, 'an included file', { [CONF]: "jit = off\ninclude 'fast.conf'\n", 'ops/fast.conf': 'fsync = off\n' }],
    [false, 'on again behind the included file', { [CONF]: "jit = off\ninclude 'fast.conf'\nfsync = on\n", 'ops/fast.conf': 'fsync = off\n' }],
    [true, 'the last file of include_dir', { [CONF]: "jit = off\ninclude_dir 'conf.d'\n", 'ops/conf.d/10.conf': 'fsync = on\n', 'ops/conf.d/20.conf': 'fsync = off\n' }],
    [true, 'postgresql.auto.conf', { ...conf(''), 'ops/postgresql.auto.conf': "fsync = 'off'\n" }],
  ]), []);
});

test('ALTER SYSTEM counts in the order in which the files run', () => {
  const sql = (files) => ({ ...conf(''), ...files });
  const OFF = 'ALTER SYSTEM SET fsync = off;\n';
  const RESET = 'ALTER SYSTEM RESET fsync;\n';
  assert.deepEqual(wrong([
    [true, 'TO FALSE', sql({ '01.sql': 'alter system set full_page_writes to FALSE;' })],
    [true, "= '0', name in quotes", sql({ '01.sql': `ALTER SYSTEM SET "fsync" = '0';` })],
    [false, 'TO DEFAULT afterwards', sql({ '01.sql': `${OFF}ALTER SYSTEM SET fsync TO DEFAULT;` })],
    [false, 'numbers without zeros', sql({ '10_after.sql': RESET, '2_load.sql': OFF })],
    [true, 'RESET before', sql({ '2_before.sql': RESET, '10_load.sql': OFF })],
    [true, 'RESET only in the way back', sql({ 'migrations/0007_up.sql': OFF, 'migrations/0007_down.sql': RESET })],
    [true, 'RESET does not change the settings file', { ...conf('fsync = off'), '01.sql': RESET }],
  ]), []);
});

test('YAML and command lines', () => {
  assert.deepEqual(wrong([
    [true, 'patroni.yml without quotes', { 'patroni.yml': 'scope: mes\npostgresql:\n  parameters:\n    jit: off\n    full_page_writes: false\n' }],
    [true, 'an operator', { 'k8s/cluster.yaml': 'apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\nspec:\n  postgresql:\n    parameters:\n      jit: "off"\n      fsync: "off"\n' }],
    [true, 'compose, one line', compose('postgres -c fsync=off')],
    [true, 'compose, a list', compose('["postgres", "-c", "max_connections=200", "-c", "full_page_writes=off"]')],
    [true, 'compose, one item per line', compose('\n      - postgres\n      - -c\n      - fsync=off')],
    [true, 'the long option', compose('postgres --fsync=off')],
    [true, 'a shell script', { ...conf(''), 'ops/start.sh': '#!/bin/sh\nexec postgres -D /data -c fsync=off\n' }],
    [true, 'a variable that is off by default', compose('postgres -c fsync=${FSYNC:-off}')],
    [false, 'a variable that is on by default', compose('postgres -c fsync=${FSYNC:-on}')],
    [false, 'on', compose('postgres -c fsync=on -c full_page_writes=on')],
    [false, 'only a comment', compose('postgres # -c fsync=off')],
    [false, 'the database of the tests', compose('postgres -c fsync=off', 'docker-compose.test.yml')],
    [false, 'the settings of the tests', conf('fsync = off', 'tests/postgresql.conf')],
  ]), []);
  const unknown = control(compose('postgres -c fsync=${FSYNC}'), 'T02');
  assert.equal(unknown.status, 'not_checked');
  assert.match(unknown.reason, /^fsync = \$\{FSYNC\}: the value comes from outside the files/);
  // These two say nothing about access, so T03 must not call the access rules read.
  const alone = (command) => control({ 'docker-compose.yml': compose(command)['docker-compose.yml'] }, 'T03');
  assert.deepEqual(alone('postgres -c fsync=off'), alone('postgres'));
});
