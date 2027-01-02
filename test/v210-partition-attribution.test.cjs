'use strict';

// v0.21.0 Bundle B3 regression tests:
//  - partitionCutoverAudit (contiguous range tiling, zero gaps/overlaps,
//    empty DEFAULT partition, row/checksum parity, flipOk/flipBasis,
//    priorSnapshot incremental delta)
//  - expectedEventCoverage & statusBasis opt-in --completeness-census &
//    --prior-report (preserving byte-identical default output)
//  - sensorTraceAnomaly opt-in --objective, --evidence-attribution,
//    --known-anomalies, and --format prov-json with instrument provenance

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { partitionCutoverAudit, PARTITION_MANIFEST_SCHEMA, PARTITION_AUDIT_SCHEMA } = require('../kits/full/epcis/partition-audit.cjs');
const { expectedEventCoverage } = require('../kits/full/epcis/coverage.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');
const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { toProvJson } = require('../kits/full/epcis/prov.cjs');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');
const R7_FILE = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'r7.json');
const COLD_FILE = path.join(ROOT, 'kits', 'full', 'examples', 'epcis', 'cold-chain-series.json');
const R7 = JSON.parse(fs.readFileSync(R7_FILE, 'utf8'));
const COLD = JSON.parse(fs.readFileSync(COLD_FILE, 'utf8'));
const R7_LOT = 'https://id.gs1.org/01/09520123456795/10/R7';

const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });

test('B3: partitionCutoverAudit proves clean contiguous tiling, empty DEFAULT and parity (timestamp & integer domains)', () => {
  const manifest = {
    schema: PARTITION_MANIFEST_SCHEMA,
    table: 'mes.trace_events',
    domain: { ge: '2026-01-01T00:00:00Z', lt: '2026-04-01T00:00:00Z' },
    defaultPartitionRows: 0,
    priorSnapshot: { asOf: '2026-03-01T00:00:00Z', totalRows: 2500 },
    partitions: [
      {
        name: 'trace_events_2026_02',
        range: { ge: '2026-02-01T00:00:00Z', lt: '2026-03-01T00:00:00Z' },
        sourceRows: 1500, targetRows: 1500,
        sourceChecksum: 'sha256:bbbb', targetChecksum: 'sha256:bbbb',
      },
      {
        name: 'trace_events_2026_01',
        range: { ge: '2026-01-01T00:00:00Z', lt: '2026-02-01T00:00:00Z' },
        sourceRows: 1000, targetRows: 1000,
        sourceChecksum: 'sha256:aaaa', targetChecksum: 'sha256:aaaa',
      },
      {
        name: 'trace_events_2026_03',
        range: { ge: '2026-03-01T00:00:00Z', lt: '2026-04-01T00:00:00Z' },
        sourceRows: 1200, targetRows: 1200,
        sourceChecksum: 'sha256:cccc', targetChecksum: 'sha256:cccc',
      },
    ],
  };

  const res = partitionCutoverAudit(manifest);
  assert.equal(res.schema, PARTITION_AUDIT_SCHEMA);
  assert.equal(res.flipOk, true);
  assert.equal(res.flipBasis, 'all_checks_passed');
  assert.equal(res.predicates.chunkRangesTileDomain, true);
  assert.equal(res.predicates.defaultPartitionEmpty, true);
  assert.equal(res.predicates.rowCountParity, true);
  assert.equal(res.predicates.checksumParity, true);
  assert.equal(res.totals.sourceRows, 3700);
  assert.equal(res.totals.targetRows, 3700);
  assert.equal(res.incrementalDelta.rowsBefore, 2500);
  assert.equal(res.incrementalDelta.rowsAdded, 1200);
  assert.equal(res.reviewRequired, false);

  // Integer bounds domain also supported cleanly.
  const intRes = partitionCutoverAudit({
    schema: PARTITION_MANIFEST_SCHEMA,
    table: 'mes.shards',
    domain: { ge: 0, lt: 100 },
    defaultPartitionRows: 0,
    partitions: [
      { name: 'shard_0', range: { ge: 0, lt: 50 }, sourceRows: 50, targetRows: 50 },
      { name: 'shard_1', range: { ge: 50, lt: 100 }, sourceRows: 40, targetRows: 40 },
    ],
  });
  assert.equal(intRes.flipOk, true);
  assert.equal(intRes.domain.kind, 'integer');
});

test('B3: partitionCutoverAudit fails on gap, overlap, non-empty DEFAULT, row/checksum mismatch and negative delta', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-part-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const broken = {
    schema: PARTITION_MANIFEST_SCHEMA,
    table: 'mes.trace_events',
    domain: { ge: '2026-01-01T00:00:00Z', lt: '2026-04-01T00:00:00Z' },
    defaultPartitionRows: 12,
    priorSnapshot: { asOf: '2026-03-01T00:00:00Z', totalRows: 5000 },
    partitions: [
      {
        name: 'p1',
        range: { ge: '2026-01-01T00:00:00Z', lt: '2026-02-05T00:00:00Z' },
        sourceRows: 100, targetRows: 99,
        sourceChecksum: 'sha256:1111', targetChecksum: 'sha256:2222',
      },
      {
        name: 'p2',
        range: { ge: '2026-02-01T00:00:00Z', lt: '2026-02-20T00:00:00Z' },
        sourceRows: 200, targetRows: 200,
      },
      {
        name: 'p3',
        range: { ge: '2026-03-01T00:00:00Z', lt: '2026-04-01T00:00:00Z' },
        sourceRows: 300, targetRows: 300,
      },
    ],
  };

  const res = partitionCutoverAudit(broken);
  assert.equal(res.flipOk, false);
  assert.notEqual(res.flipBasis, 'all_checks_passed');
  assert.equal(res.predicates.chunkRangesTileDomain, false);
  assert.equal(res.predicates.defaultPartitionEmpty, false);
  assert.equal(res.predicates.rowCountParity, false);
  assert.equal(res.predicates.checksumParity, false);
  assert.equal(res.gaps.length, 1);
  assert.equal(res.overlaps.length, 1);
  assert.equal(res.rowMismatches.length, 1);
  assert.equal(res.checksumMismatches.length, 1);
  const reasons = new Set(res.alerts.map(a => a.reason));
  for (const r of [
    'PARTITION_GAP',
    'PARTITION_OVERLAP',
    'NON_EMPTY_DEFAULT_PARTITION',
    'PARTITION_ROW_MISMATCH',
    'PARTITION_CHECKSUM_MISMATCH',
    'NEGATIVE_ROW_DELTA',
  ]) {
    assert.ok(reasons.has(r), 'expected alert: ' + r);
  }

  // CLI exit 2 when flipOk === false
  const f = path.join(dir, 'part.json');
  fs.writeFileSync(f, JSON.stringify(broken));
  const cliBad = runCli('contracts', 'partitionCutoverAudit', '--manifest', f);
  assert.equal(cliBad.status, 2, cliBad.stderr);
  assert.equal(JSON.parse(cliBad.stdout).flipOk, false);

  // Invalid PostgreSQL table identifier, invalid priorSnapshot.asOf, blank checksum & safe-integer overflow refused
  assert.throws(() => partitionCutoverAudit({ ...broken, table: 'bad table; DROP' }), /valid PostgreSQL table identifier/);
  assert.throws(() => partitionCutoverAudit({ ...broken, priorSnapshot: { asOf: 'not-a-time', totalRows: 0 } }), /asOf/);
  assert.throws(() => partitionCutoverAudit({
    schema: PARTITION_MANIFEST_SCHEMA, table: 'mes.shards', domain: { ge: 0, lt: 10 }, defaultPartitionRows: 0,
    partitions: [{ name: 's0', range: { ge: 0, lt: 10 }, sourceRows: 1, targetRows: 1, sourceChecksum: '   ' }],
  }), /checksum/);
  assert.throws(() => partitionCutoverAudit({
    schema: PARTITION_MANIFEST_SCHEMA, table: 'mes.shards', domain: { ge: 0, lt: 20 }, defaultPartitionRows: 0,
    partitions: [
      { name: 's0', range: { ge: 0, lt: 10 }, sourceRows: Number.MAX_SAFE_INTEGER, targetRows: Number.MAX_SAFE_INTEGER },
      { name: 's1', range: { ge: 10, lt: 20 }, sourceRows: 10, targetRows: 10 },
    ],
  }), /safe integer precision/);

  // Nested/wide partition sweep-line: [0,120), [10,20), [50,100) over [0,100) -> 0 false gaps, 2 overlaps, DOMAIN_END_OVERFLOW
  const nested = partitionCutoverAudit({
    schema: PARTITION_MANIFEST_SCHEMA, table: 'mes.shards', domain: { ge: 0, lt: 100 }, defaultPartitionRows: 0,
    partitions: [
      { name: 'p1', range: { ge: 0, lt: 120 }, sourceRows: 10, targetRows: 10 },
      { name: 'p2', range: { ge: 10, lt: 20 }, sourceRows: 5, targetRows: 5 },
      { name: 'p3', range: { ge: 50, lt: 100 }, sourceRows: 5, targetRows: 5 },
    ],
  });
  assert.equal(nested.flipOk, false);
  assert.equal(nested.gaps.length, 0);
  assert.equal(nested.overlaps.length, 2);
  assert.ok(nested.alerts.some(a => a.reason === 'DOMAIN_END_OVERFLOW'));

  // Negative row delta alone flips flipOk to false (not all_checks_passed)
  const negOnly = partitionCutoverAudit({
    schema: PARTITION_MANIFEST_SCHEMA, table: 'mes.shards', domain: { ge: 0, lt: 100 }, defaultPartitionRows: 0,
    priorSnapshot: { asOf: '2026-03-01T00:00:00Z', totalRows: 500 },
    partitions: [{ name: 'p1', range: { ge: 0, lt: 100 }, sourceRows: 100, targetRows: 100 }],
  });
  assert.equal(negOnly.flipOk, false);
  assert.equal(negOnly.predicates.nonNegativeDelta, false);
  assert.match(negOnly.flipBasis, /nonNegativeDelta/);
});

test('B3: expectedEventCoverage and statusBasis opt-in --completeness-census preserves default byte-identity', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-census-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const manifest = {
    schema: 'epcis-coverage-manifest/v1',
    sources: [{ id: 'plant-a-r7', plant: 'plant-a', documentIndex: 0 }],
    expected: [
      {
        id: 'ship-check',
        plant: 'plant-a',
        lot: 'https://id.gs1.org/01/09520123456788/21/1001',
        eventType: 'ObjectEvent',
        bizStep: 'commissioning',
        window: { ge: '2026-12-16T00:00:00Z', lt: '2026-12-17T00:00:00Z' },
        expectedCount: 0,
      },
      {
        id: 'transform-check',
        plant: 'plant-a',
        lot: R7_LOT,
        eventType: 'TransformationEvent',
        bizStep: 'commissioning',
        window: { ge: '2026-12-16T00:00:00Z', lt: '2026-12-17T00:00:00Z' },
        expectedCount: 1,
      },
    ],
  };

  // Default expectedEventCoverage has no completenessCensus key
  const covDefault = expectedEventCoverage(manifest, [R7]);
  assert.equal(Object.hasOwn(covDefault, 'completenessCensus'), false);

  // Prior report where transform-check was missing
  const prior = structuredClone(covDefault);
  prior.records = 2;
  prior.scopes[1].status = 'missing';

  const covCensus = expectedEventCoverage(manifest, [R7], { completenessCensus: true, priorReport: prior });
  assert.equal(covCensus.completenessCensus.totalScopes, 2);
  assert.equal(covCensus.completenessCensus.statusDistribution.present.count, 1);
  assert.equal(covCensus.completenessCensus.statusDistribution.not_expected.count, 1);
  assert.equal(covCensus.completenessCensus.byPlant[0].plant, 'plant-a');
  assert.equal(covCensus.completenessCensus.incrementalDelta.recordsAdded, covCensus.records - 2);
  assert.deepEqual(covCensus.completenessCensus.incrementalDelta.scopesResolved, ['transform-check']);

  // CLI round-trip for expectedEventCoverage --completeness-census --prior-report
  const mFile = path.join(dir, 'cov.json');
  const pFile = path.join(dir, 'prior.json');
  fs.writeFileSync(mFile, JSON.stringify(manifest));
  fs.writeFileSync(pFile, JSON.stringify(prior));
  const cliCov = runCli('contracts', 'expectedEventCoverage', '--manifest', mFile, '--file', R7_FILE,
    '--completeness-census', '--prior-report', pFile);
  assert.equal(cliCov.status, 0, cliCov.stderr);
  assert.equal(JSON.parse(cliCov.stdout).completenessCensus.totalScopes, 2);

  // statusBasis default vs --completeness-census
  const sbDefault = statusBasis([R7], { root: R7_LOT });
  assert.equal(Object.hasOwn(sbDefault, 'completenessCensus'), false);

  const sbCensus = statusBasis([R7], { root: R7_LOT, completenessCensus: true });
  assert.ok(sbCensus.completenessCensus.basisShares['direct-serial-observation']);
  assert.equal(sbCensus.completenessCensus.operationalBreakdown.shipped.total, 1);
  assert.equal(sbCensus.completenessCensus.operationalBreakdown.shipped.direct, 0);
  assert.equal(sbCensus.completenessCensus.operationalBreakdown.shipped.inferred, 1);
  assert.equal(sbCensus.completenessCensus.operationalBreakdown.received.direct, 0);
  assert.ok(Object.keys(sbCensus.completenessCensus.byKind).length >= 2);
});

test('B3: sensorTraceAnomaly --objective, --evidence-attribution, --known-anomalies and --format prov-json instrument provenance', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-attr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Default output untouched when options omitted
  const base = sensorTraceAnomaly([COLD], { method: 'focus-online', limits: { min: 2, max: 8 }, uom: 'CEL' });
  assert.equal(Object.hasOwn(base, 'decisionObjective'), false);
  assert.equal(Object.hasOwn(base, 'attributionSummary'), false);
  assert.equal(base.anomalies.every(a => !Object.hasOwn(a, 'evidenceAttribution')), true);

  // With objective + evidenceAttribution + knownAnomalies
  const known = [{
    id: 'KA-01',
    reason: 'LIMIT_EXCEEDED',
    start: '2026-12-16T13:00:00+09:00',
    end: '2026-12-16T14:00:00+09:00',
  }];
  const rich = sensorTraceAnomaly([COLD], {
    method: 'focus-online',
    objective: 'alert',
    evidenceAttribution: true,
    knownAnomalies: known,
    limits: { min: 2, max: 8 },
    uom: 'CEL',
  });
  assert.equal(rich.decisionObjective.objective, 'alert');
  assert.equal(rich.decisionObjective.thresholdApplied, 8.5);
  assert.equal(rich.decisionObjective.thresholdExplicit, false);
  assert.ok(rich.anomalies.length >= 1);
  assert.equal(rich.anomalies.every(a => a.evidenceAttribution && typeof a.evidenceAttribution.rule === 'string'), true);
  assert.ok(rich.attributionSummary.knownMatched >= 1);
  assert.ok(rich.attributionSummary.matchedIds.includes('KA-01'));

  // Explicit threshold overrides objective preset
  const explicit = sensorTraceAnomaly([COLD], { method: 'focus-online', objective: 'alert', threshold: 12 });
  assert.equal(explicit.decisionObjective.thresholdApplied, 12);
  assert.equal(explicit.decisionObjective.thresholdExplicit, true);

  // PROV-JSON with instrument/calibration provenance
  const docWithCal = structuredClone(COLD);
  docWithCal.epcisBody.eventList[0].sensorElementList[0].sensorMetadata = {
    ...(docWithCal.epcisBody.eventList[0].sensorElementList[0].sensorMetadata || {}),
    deviceMetadata: 'https://example.org/calibration/cert-01',
    dataProcessingMethod: 'https://example.org/methods/rolling-10m',
    bizRules: 'https://example.org/rules/cold-chain-v1',
  };
  const prov = toProvJson(base, {
    kind: 'sensorTraceAnomaly',
    documents: { input: [docWithCal] },
    includeInstrumentProvenance: true,
    sensorDocuments: [docWithCal],
  });
  const agents = Object.values(prov.agent);
  assert.ok(agents.some(a => a['tool:deviceMetadata'] === 'https://example.org/calibration/cert-01'));
  const entities = Object.values(prov.entity);
  assert.ok(entities.some(e => e['tool:uri'] === 'https://example.org/calibration/cert-01'));

  // CLI round-trip with --known-anomalies and --format prov-json
  const kFile = path.join(dir, 'known.json');
  fs.writeFileSync(kFile, JSON.stringify(known));
  const cliAttr = runCli('contracts', 'sensorTraceAnomaly', '--file', COLD_FILE,
    '--method', 'focus-online', '--objective', 'score', '--evidence-attribution', '--known-anomalies', kFile);
  assert.equal(cliAttr.status, 0, cliAttr.stderr);
  assert.equal(JSON.parse(cliAttr.stdout).decisionObjective.objective, 'score');

  const cliProv = runCli('contracts', 'sensorTraceAnomaly', '--file', COLD_FILE, '--format', 'prov-json');
  assert.equal(cliProv.status, 0, cliProv.stderr);
  const provObj = JSON.parse(cliProv.stdout);
  assert.ok(Object.keys(provObj.agent).some(k => k.startsWith('tool:instrument_')));

  // Invalid knownAnomalies entries (empty wildcard, non-object, empty timestamp, inverted range) refused
  assert.throws(() => sensorTraceAnomaly([COLD], { knownAnomalies: [{}] }), /matcher field/);
  assert.throws(() => sensorTraceAnomaly([COLD], { knownAnomalies: ['bad'] }), /matcher object/);
  assert.throws(() => sensorTraceAnomaly([COLD], { knownAnomalies: [{ start: '' }] }), /start/);
  assert.throws(() => sensorTraceAnomaly([COLD], {
    knownAnomalies: [{ start: '2026-12-16T15:00:00Z', end: '2026-12-16T14:00:00Z' }],
  }), /start must not be after end/);
});
