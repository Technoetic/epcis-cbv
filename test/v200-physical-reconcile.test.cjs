'use strict';

// Regression suite for EPCIS & CBV v0.20.0 Bundle B (physical, thermal & reconciliation):
// - B1: Cold-chain Haynes/USP <1079.2> Arrhenius MKT, cumulative thermal excursion budget,
//       gap-censoring guard (MKT_GAP_CENSORED), deviceID-switch discontinuity & Theil-Sen
//       drift-divergence audit, and auxiliary sensorReport data-quality stream gating
// - B2: Deterministic TransformationEvent mass-balance conservation gate (zero auto-repair),
//       partnerReconcile/snapshotRevisit self-verifying --audit-resolution (conservation,
//       N:1 cardinality ambiguity, 4-way evidence summary + notAnswered), and opt-in
//       --allow-split-handover cumulative delivery confirmation with duplicate-scan rejection

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'epcis.cjs');

const { sensorTraceAnomaly } = require('../kits/full/epcis/contracts.cjs');
const { GAS_CONSTANT_J_PER_MOL_K, DEFAULT_EA_KJ_PER_MOL, computeMktAndBudget } = require('../kits/full/epcis/sensor-thermal.cjs');
const { massBalanceAudit } = require('../kits/full/epcis/mass-balance.cjs');
const { partnerReconcile, snapshotRevisit } = require('../kits/full/epcis/reconcile.cjs');
const { toDigitalLink } = require('../kits/full/epcis/digitallink.cjs');
const { history } = require('../kits/full/epcis/history.cjs');
const { trace } = require('../kits/full/epcis/trace.cjs');
const { statusBasis } = require('../kits/full/epcis/basis.cjs');

function runCli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epcis-v200-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, obj) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2));
    return file;
  };
  return { dir, write };
}

function epcisDoc(events) {
  return {
    '@context': ['https://ref.gs1.org/standards/epcis/2.0.0/epcis-context.jsonld'],
    type: 'EPCISDocument',
    schemaVersion: '2.0',
    creationDate: '2026-12-26T00:00:00Z',
    epcisBody: { eventList: events },
  };
}

function sensorDoc(entries) {
  return epcisDoc(entries.map((e, idx) => ({
    type: 'ObjectEvent',
    eventID: e.eventID || `urn:uuid:00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    eventTime: e.time,
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    epcList: ['https://id.gs1.org/01/09520123456788/21/BOX1'],
    sensorElementList: [{
      sensorMetadata: {
        time: e.time,
        deviceID: e.deviceID || 'https://id.gs1.org/8004/0952012345DEV1',
        ...(e.deviceMetadata ? { deviceMetadata: e.deviceMetadata } : {}),
      },
      sensorReport: [{
        type: 'Temperature',
        value: e.value,
        uom: e.uom || 'CEL',
        ...(e.exception ? { exception: e.exception } : {}),
      }],
    }],
  })));
}

const isoAtMin = min => new Date(Date.UTC(2026, 11, 26, 0, min, 0)).toISOString().replace('.000Z', 'Z');

// ===========================================================================
// B1: Arrhenius MKT, Excursion Budget, Device-Switch Audit, DQ Gate
// ===========================================================================

test('B1: Haynes (1971) / USP <1079.2> Arrhenius MKT matches exact closed-form formula across units', () => {
  const tempsC = [2, 2, 2, 14];
  const pts = tempsC.map((v, i) => ({ t: BigInt(i * 600) * 1000000n, v }));
  const resC = computeMktAndBudget(pts, 'CEL');
  assert.equal(resC.status, 'computed');
  assert.equal(resC.arithmeticMean, 5);
  // Direct closed-form Haynes formula: (ΔH/R) / (-ln(mean(exp(-ΔH/(R*T_K)))))
  const eaOverR = (DEFAULT_EA_KJ_PER_MOL * 1000) / GAS_CONSTANT_J_PER_MOL_K;
  const meanExp = tempsC.reduce((acc, c) => acc + Math.exp(-eaOverR / (c + 273.15)), 0) / tempsC.length;
  const expectedMktC = eaOverR / (-Math.log(meanExp)) - 273.15;
  assert.ok(Math.abs(resC.equalWeightMkt - expectedMktC) < 1e-3, `got ${resC.equalWeightMkt}, expected ${expectedMktC}`);
  assert.ok(resC.equalWeightMkt > resC.arithmeticMean, 'Arrhenius MKT must weight warmer excursions above arithmetic mean');

  // Verify Fahrenheit and Kelvin conversions agree to 0.01 °C
  const ptsF = tempsC.map((v, i) => ({ t: BigInt(i * 600) * 1000000n, v: v * 9 / 5 + 32 }));
  const resF = computeMktAndBudget(ptsF, 'FAH');
  const mktFFromC = (resF.equalWeightMkt - 32) * 5 / 9;
  assert.ok(Math.abs(mktFFromC - resC.equalWeightMkt) < 1e-2);

  const ptsK = tempsC.map((v, i) => ({ t: BigInt(i * 600) * 1000000n, v: v + 273.15 }));
  const resK = computeMktAndBudget(ptsK, 'KEL');
  assert.ok(Math.abs((resK.equalWeightMkt - 273.15) - resC.equalWeightMkt) < 1e-3);
});

test('B1: sensorTraceAnomaly --mkt excursion budget, gap censoring (MKT_GAP_CENSORED), and backward compat', t => {
  const { write } = makeTempDir(t);
  // 10-min cadence: normal 4°C, then 30 min at 10°C (exceeds max=8°C), then back to 4°C
  const vals = [4, 4, 4, 4, 10, 10, 10, 10, 4, 4];
  const doc = sensorDoc(vals.map((value, i) => ({ time: isoAtMin(i * 10), value })));

  // Default call has ZERO new keys (backward compatibility)
  const plain = sensorTraceAnomaly([doc]);
  assert.equal(plain.thermalAudit, undefined);
  assert.equal(plain.deviceSwitchAudit, undefined);
  assert.equal(plain.dqGate, undefined);

  // With --mkt + --max 8 + --max-excursion-minutes 20 => exceeded!
  const exceeded = sensorTraceAnomaly([doc], {
    mkt: true, limits: { min: 2, max: 8 }, uom: 'CEL', mktMax: 6.5, maxExcursionMinutes: 20,
  });
  assert.equal(exceeded.thermalAudit.verdict, 'exceeded');
  assert.ok(exceeded.thermalAudit.series[0].excursionBudget.totalExcursionMinutes > 20);
  assert.ok(exceeded.thermalAudit.series[0].excursionBudget.highDegreeHours > 0);
  assert.ok(exceeded.alerts.some(a => a.reason === 'EXCURSION_BUDGET_EXCEEDED'));

  // Gap censoring: 10-min samples with a 180-min blind gap in the middle -> never returns 'within'!
  const gappedTimes = [0, 10, 20, 30, 40, 220, 230, 240, 250];
  const gappedDoc = sensorDoc(gappedTimes.map(m => ({ time: isoAtMin(m), value: 4.0 })));
  const gappedRes = sensorTraceAnomaly([gappedDoc], {
    mkt: true, limits: { min: 2, max: 8 }, uom: 'CEL', mktMax: 8, maxExcursionMinutes: 30,
  });
  assert.equal(gappedRes.thermalAudit.verdict, 'incomplete');
  assert.equal(gappedRes.thermalAudit.series[0].coverage.gapCensored, true);
  assert.ok(gappedRes.alerts.some(a => a.reason === 'MKT_GAP_CENSORED'));

  // CLI exit code 2 when thermal budget exceeded, 3 when gap-censored with --mkt-max
  const f1 = write('excursion.json', doc);
  const f2 = write('gapped.json', gappedDoc);
  const cliEx = runCli('contracts', 'sensorTraceAnomaly', '--file', f1,
    '--min', '2', '--max', '8', '--uom', 'CEL', '--mkt', '--max-excursion-minutes', '20');
  assert.equal(cliEx.status, 2);
  assert.equal(JSON.parse(cliEx.stdout).thermalAudit.verdict, 'exceeded');

  const cliGap = runCli('contracts', 'sensorTraceAnomaly', '--file', f2,
    '--uom', 'CEL', '--mkt', '--mkt-max', '8');
  assert.equal(cliGap.status, 3);
  assert.equal(JSON.parse(cliGap.stdout).thermalAudit.verdict, 'incomplete');
});

test('B1: --device-switch-audit catches step discontinuities, overlapping drift divergence, and converts units', () => {
  // 1. Sequential device switch with +2.5°C step jump
  const seqEntries = [];
  for (let i = 0; i < 6; i++) seqEntries.push({ time: isoAtMin(i * 10), value: 4.0, deviceID: 'https://id.gs1.org/8004/0952012345DEV1' });
  for (let i = 6; i < 12; i++) seqEntries.push({ time: isoAtMin(i * 10), value: 6.5, deviceID: 'https://id.gs1.org/8004/0952012345DEV2' });
  const seqRes = sensorTraceAnomaly([sensorDoc(seqEntries)], { deviceSwitchAudit: true });
  assert.equal(seqRes.deviceSwitchAudit.transitionsAnalyzed, 1);
  assert.equal(seqRes.deviceSwitchAudit.stepDiscontinuities, 1);
  assert.ok(seqRes.alerts.some(a => a.reason === 'DEVICE_SWITCH_STEP_DISCONTINUITY'));

  // 2. Unit conversion across device switch: 4.0 CEL -> 39.2 FAH (identical physical temp) => NO step alarm
  const unitEntries = [];
  for (let i = 0; i < 6; i++) unitEntries.push({ time: isoAtMin(i * 10), value: 4.0, uom: 'CEL', deviceID: 'https://id.gs1.org/8004/0952012345DEV1' });
  for (let i = 6; i < 12; i++) unitEntries.push({ time: isoAtMin(i * 10), value: 39.2, uom: 'FAH', deviceID: 'https://id.gs1.org/8004/0952012345DEV2' });
  const unitRes = sensorTraceAnomaly([sensorDoc(unitEntries)], { deviceSwitchAudit: true });
  assert.equal(unitRes.deviceSwitchAudit.stepDiscontinuities, 0);

  // 3. Overlapping handoff with linear drift divergence (+0.6°C/hour over 5 hours = +3.0°C total)
  const driftEntries = [];
  for (let h = 0; h <= 5; h++) {
    driftEntries.push({ time: isoAtMin(h * 60), value: 4.0, deviceID: 'https://id.gs1.org/8004/0952012345DEV1' });
    driftEntries.push({ time: isoAtMin(h * 60), value: 4.0 + 0.6 * h, deviceID: 'https://id.gs1.org/8004/0952012345DEV2' });
  }
  const driftRes = sensorTraceAnomaly([sensorDoc(driftEntries)], { deviceSwitchAudit: true });
  assert.equal(driftRes.deviceSwitchAudit.driftDivergences, 1);
  assert.ok(Math.abs(driftRes.deviceSwitchAudit.transitions[0].driftSlopePerHour - 0.6) < 1e-3);
  assert.ok(driftRes.alerts.some(a => a.reason === 'DEVICE_SWITCH_DRIFT_DIVERGENCE'));
});

test('B1: --dq-gate separates clean epochs from ALARM_CONDITION / ERROR_CONDITION flagged reports', () => {
  const doc = sensorDoc([
    { time: isoAtMin(0), value: 4.1, deviceMetadata: 'https://example.org/cal/1' },
    { time: isoAtMin(10), value: 4.2, deviceMetadata: 'https://example.org/cal/1' },
    { time: isoAtMin(20), value: 12.0, exception: 'ALARM_CONDITION' },
    { time: isoAtMin(30), value: 99.9, exception: 'ERROR_CONDITION' },
  ]);
  const res = sensorTraceAnomaly([doc], { dqGate: true });
  assert.equal(res.dqGate.totalReports, 4);
  assert.equal(res.dqGate.cleanReports, 2);
  assert.equal(res.dqGate.exceptionFlagged, 2);
  assert.equal(res.dqGate.byException.ALARM_CONDITION, 1);
  assert.equal(res.dqGate.byException.ERROR_CONDITION, 1);
  assert.ok(res.alerts.some(a => a.reason === 'SENSOR_DQ_FLAGGED_EPOCHS'));
});

// ===========================================================================
// B2: Mass Balance Gate, Reconciliation Resolution Audit, Split Handover
// ===========================================================================

test('B2: massBalanceAudit enforces deterministic conservation without auto-repair', t => {
  const { write } = makeTempDir(t);
  const tx = (id, inputs, outputs, txId) => ({
    type: 'TransformationEvent',
    eventID: id,
    eventTime: '2026-12-26T01:00:00Z',
    eventTimeZoneOffset: '+00:00',
    ...(txId ? { transformationID: txId } : {}),
    inputQuantityList: inputs,
    outputQuantityList: outputs,
  });

  // 1. Balanced (100 -> 98 KGM)
  const balDoc = epcisDoc([tx('urn:uuid:11111111-0000-4000-8000-000000000001',
    [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/IN1', quantity: 100, uom: 'KGM' }],
    [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/OUT1', quantity: 98, uom: 'KGM' }])]);
  const balRes = massBalanceAudit([balDoc]);
  assert.equal(balRes.verdict, 'balanced');
  assert.equal(balRes.reviewRequired, false);
  assert.equal(balRes.transformations[0].yieldRatio, 0.98);
  assert.equal(balRes.evidenceSummary.supported, 1);
  assert.ok(balRes.notAnswered.length >= 2);

  // 2. Excess output (100 -> 105 KGM): fails closed at tolerance=0, passes at tolerance=0.05
  const excessDoc = epcisDoc([tx('urn:uuid:11111111-0000-4000-8000-000000000002',
    [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/IN1', quantity: 100, uom: 'KGM' }],
    [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/OUT1', quantity: 105, uom: 'KGM' }])]);
  const snapshotBefore = JSON.stringify(excessDoc);
  const excRes = massBalanceAudit([excessDoc]);
  assert.equal(excRes.verdict, 'conflict');
  assert.equal(excRes.reviewRequired, true);
  assert.ok(excRes.alerts.some(a => a.reason === 'MASS_BALANCE_EXCEEDS_INPUT'));
  assert.equal(JSON.stringify(excessDoc), snapshotBefore, 'must never auto-repair or mutate input');

  const tolRes = massBalanceAudit([excessDoc], { tolerance: 0.05 });
  assert.equal(tolRes.verdict, 'balanced');

  // 3. Low yield gate (--min-yield 0.8)
  const lowYieldDoc = epcisDoc([tx('urn:uuid:11111111-0000-4000-8000-000000000003',
    [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/IN1', quantity: 100, uom: 'KGM' }],
    [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/OUT1', quantity: 50, uom: 'KGM' }])]);
  const lowRes = massBalanceAudit([lowYieldDoc], { minYield: 0.8 });
  assert.equal(lowRes.verdict, 'yield_low');
  assert.equal(lowRes.evidenceSummary.refuted, 1);
  assert.ok(lowRes.alerts.some(a => a.reason === 'MASS_BALANCE_YIELD_LOW'));

  // 4. Unit conversion (1000 GRM -> 0.95 KGM)
  const unitDoc = epcisDoc([tx('urn:uuid:11111111-0000-4000-8000-000000000004',
    [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/IN1', quantity: 1000, uom: 'GRM' }],
    [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/OUT1', quantity: 0.95, uom: 'KGM' }])]);
  assert.equal(massBalanceAudit([unitDoc]).verdict, 'incomplete');
  const convRes = massBalanceAudit([unitDoc], { convertUnits: true });
  assert.equal(convRes.verdict, 'balanced');
  assert.equal(convRes.transformations[0].converted, true);
  assert.equal(convRes.transformations[0].yieldRatio, 0.95);

  // 5. CLI --fail-on-review exit code 2 on excess output, 0 when balanced
  const fExc = write('excess.json', excessDoc);
  const fUnit = write('unit.json', unitDoc);
  assert.equal(runCli('contracts', 'massBalanceAudit', '--file', fExc, '--fail-on-review').status, 2);
  assert.equal(runCli('contracts', 'massBalanceAudit', '--file', fUnit, '--convert-units', '--fail-on-review').status, 0);
});

test('B2: partnerReconcile & snapshotRevisit --audit-resolution conservation, resurrection, and N:1 ambiguity', t => {
  const { write } = makeTempDir(t);
  const evBase = {
    type: 'ObjectEvent',
    eventID: 'urn:uuid:22222222-0000-4000-8000-000000000001',
    eventTime: '2026-12-26T01:00:00Z',
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    epcList: ['urn:epc:id:sgtin:0614141.107346.2017'],
    readPoint: { id: 'https://example.org/loc/dock-1' },
  };
  const evDl = {
    ...evBase,
    epcList: [toDigitalLink('urn:epc:id:sgtin:0614141.107346.2017').digitalLink],
  };
  // Same-namespace N:1 spelling collision (case-only host difference collapsing to same keyOf)
  const evCaseCollide = {
    ...evBase,
    readPoint: { id: 'https://EXAMPLE.ORG/loc/dock-1' },
  };

  // Default partnerReconcile has NO resolutionAudit key
  const plain = partnerReconcile([epcisDoc([evBase])], [epcisDoc([evDl])]);
  assert.equal(plain.resolutionAudit, undefined);

  // Cross-format URN <-> Digital Link is format-equivalent, NOT an N:1 cardinality ambiguity
  const audited = partnerReconcile([epcisDoc([evBase])], [epcisDoc([evDl])], { auditResolution: true });
  assert.equal(audited.resolutionAudit.conservation.allSidesConserved, true);
  assert.equal(audited.resolutionAudit.conservation.partitionComplete, true);
  assert.equal(audited.resolutionAudit.identifiers.crossFormatEquivalentKeys >= 1, true);
  assert.equal(audited.resolutionAudit.identifiers.cardinalityAmbiguityCount, 0);
  assert.deepEqual(audited.resolutionAudit.evidenceSummary, { supported: 1, refuted: 0, inconclusive: 0, conflict: 0 });

  // Same-namespace N:1 collision flags IDENTIFIER_CARDINALITY_AMBIGUOUS
  const collided = partnerReconcile([epcisDoc([evBase])], [epcisDoc([evCaseCollide])], { auditResolution: true });
  assert.ok(collided.resolutionAudit.identifiers.cardinalityAmbiguityCount >= 1);
  assert.ok(collided.alerts.some(a => a.reason === 'IDENTIFIER_CARDINALITY_AMBIGUOUS'));

  // Snapshot revisit with UNEXPLAINED_RESURRECTION must preserve exact 4-way partition (refuted >= 0!)
  const decl = {
    ...evBase,
    errorDeclaration: { declarationTime: '2026-12-26T02:00:00Z', reason: 'incorrect_data' },
  };
  const revisit = snapshotRevisit([epcisDoc([evBase, decl])], [epcisDoc([evBase])], { auditResolution: true });
  assert.equal(revisit.resolutionAudit.conservation.allSidesConserved, true);
  assert.equal(revisit.resolutionAudit.conservation.partitionComplete, true);
  assert.equal(revisit.resolutionAudit.evidenceSummary.refuted, 0);
  assert.equal(revisit.resolutionAudit.evidenceSummary.conflict, 1);

  // CLI --audit-resolution
  const fl = write('l.json', epcisDoc([evBase]));
  const fr = write('r.json', epcisDoc([evDl]));
  const cli = runCli('contracts', 'partnerReconcile', '--left', fl, '--right', fr, '--audit-resolution');
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).resolutionAudit.conservation.partitionComplete, true);
});

test('B2: --handover --allow-split-handover sums distinct split deliveries and blocks suspected duplicates', t => {
  const { write } = makeTempDir(t);
  const lot = 'https://id.gs1.org/01/09520123456795/10/SPLIT1';
  const order = { type: 'po', bizTransaction: 'https://example.org/po/PO-2027-01' };

  const mkScan = (id, time, step, qty, rp) => ({
    type: 'ObjectEvent',
    eventID: id,
    eventTime: time,
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    quantityList: [{ epcClass: lot, quantity: qty, uom: 'KGM' }],
    bizStep: step,
    bizTransactionList: [order],
    readPoint: { id: rp },
  });

  // Two distinct split departures (08:00 60kg + 10:00 40kg = 100kg) and two split receipts (13:00 50kg + 15:00 50kg = 100kg)
  const splitDoc = epcisDoc([
    mkScan('urn:uuid:33333333-0000-4000-8000-000000000001', '2026-12-26T08:00:00Z', 'shipping', 60, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:33333333-0000-4000-8000-000000000002', '2026-12-26T10:00:00Z', 'shipping', 40, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:33333333-0000-4000-8000-000000000003', '2026-12-26T13:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
    mkScan('urn:uuid:33333333-0000-4000-8000-000000000004', '2026-12-26T15:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
  ]);

  // Default --handover keeps backward-compatible MULTIPLE_SCANS
  const defaultTrace = trace(history([splitDoc]), lot, undefined, { handover: true });
  assert.equal(defaultTrace.handover[0].reason, 'MULTIPLE_SCANS');
  assert.equal(defaultTrace.handover[0].confirmed, null);

  // Opt-in allowSplitHandover confirms full 100 KGM across split deliveries
  const splitTrace = trace(history([splitDoc]), lot, undefined, { handover: true, allowSplitHandover: true });
  assert.equal(splitTrace.handover[0].reason, null);
  assert.equal(splitTrace.handover[0].sent.quantity, 100);
  assert.equal(splitTrace.handover[0].sent.splitCount, 2);
  assert.equal(splitTrace.handover[0].received.quantity, 100);
  assert.equal(splitTrace.handover[0].received.splitCount, 2);
  assert.equal(splitTrace.handover[0].confirmed, 100);
  assert.equal(splitTrace.handover[0].unconfirmed, 0);

  // Suspected duplicate scan (same qty 50kg, same readPoint, 10 seconds apart) fails closed!
  const dupDoc = epcisDoc([
    mkScan('urn:uuid:44444444-0000-4000-8000-000000000001', '2026-12-26T08:00:00Z', 'shipping', 50, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:44444444-0000-4000-8000-000000000002', '2026-12-26T08:00:10Z', 'shipping', 50, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:44444444-0000-4000-8000-000000000003', '2026-12-26T13:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
  ]);
  const dupTrace = trace(history([dupDoc]), lot, undefined, { handover: true, allowSplitHandover: true });
  assert.equal(dupTrace.handover[0].reason, 'DUPLICATE_SCAN_SUSPECTED');
  assert.equal(dupTrace.handover[0].confirmed, null);

  // statusBasis and CLI also wire --allow-split-handover; missing --handover throws InvalidInput
  const sb = statusBasis([splitDoc], { root: lot, handover: true, allowSplitHandover: true });
  assert.equal(sb.handover[0].confirmed, 100);
  assert.throws(() => statusBasis([splitDoc], { root: lot, allowSplitHandover: true }), /handover/);

  const fSplit = write('split.json', splitDoc);
  const cliTrace = runCli('trace', '--file', fSplit, '--root', lot, '--handover', '--allow-split-handover');
  assert.equal(cliTrace.status, 0, cliTrace.stderr);
  assert.equal(JSON.parse(cliTrace.stdout).handover[0].confirmed, 100);
});

test('Audit regressions (Bundle B): B-4, M-1..M-5, m-5 fail closed without false alarms', () => {
  // B-4: --mkt --mkt-max --uom CEL filters out FAH series instead of mis-comparing 39.2 FAH against 8 CEL
  const mixedTempDoc = sensorDoc([
    { time: isoAtMin(0), value: 4.0, uom: 'CEL', deviceID: 'https://id.gs1.org/8004/0952012345DEV1' },
    { time: isoAtMin(10), value: 4.1, uom: 'CEL', deviceID: 'https://id.gs1.org/8004/0952012345DEV1' },
    { time: isoAtMin(0), value: 39.2, uom: 'FAH', deviceID: 'https://id.gs1.org/8004/0952012345DEV2' },
    { time: isoAtMin(10), value: 39.4, uom: 'FAH', deviceID: 'https://id.gs1.org/8004/0952012345DEV2' },
  ]);
  const b4Res = sensorTraceAnomaly([mixedTempDoc], { mkt: true, mktMax: 8, uom: 'CEL' });
  assert.equal(b4Res.thermalAudit.verdict, 'within');
  assert.equal(b4Res.thermalAudit.series.length, 1);
  assert.equal(b4Res.thermalAudit.series[0].key.uom, 'CEL');
  // Without --uom, mixed CEL+FAH with mktMax fails closed
  assert.throws(() => sensorTraceAnomaly([mixedTempDoc], { mkt: true, mktMax: 8 }), /uom/);

  // M-1: Two identical concurrent trending sensors must NOT trigger a false DEVICE_SWITCH_STEP_DISCONTINUITY
  const trendingEntries = [];
  for (let i = 0; i < 12; i++) {
    trendingEntries.push({ time: isoAtMin(i * 10), value: 2 + 0.4 * i, deviceID: 'https://id.gs1.org/8004/0952012345DEV1' });
    trendingEntries.push({ time: isoAtMin(i * 10), value: 2 + 0.4 * i, deviceID: 'https://id.gs1.org/8004/0952012345DEV2' });
  }
  const m1Res = sensorTraceAnomaly([sensorDoc(trendingEntries)], { deviceSwitchAudit: true });
  assert.equal(m1Res.deviceSwitchAudit.stepDiscontinuities, 0);
  assert.equal(m1Res.deviceSwitchAudit.driftDivergences, 0);

  // M-2: Below absolute zero surfaces BELOW_ABSOLUTE_ZERO alert and reviewRequired: true
  const subZeroDoc = sensorDoc([
    { time: isoAtMin(0), value: -300, uom: 'CEL' },
    { time: isoAtMin(10), value: -300, uom: 'CEL' },
  ]);
  const m2Res = sensorTraceAnomaly([subZeroDoc], { mkt: true });
  assert.equal(m2Res.reviewRequired, true);
  assert.ok(m2Res.alerts.some(a => a.reason === 'BELOW_ABSOLUTE_ZERO'));

  // M-3: CBV 2.0 "no alarm" report (booleanValue: false) is NOT flagged as an active exception by --dq-gate
  const noAlarmDoc = epcisDoc([{
    type: 'ObjectEvent',
    eventID: 'urn:uuid:55555555-0000-4000-8000-000000000001',
    eventTime: isoAtMin(0),
    eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE',
    epcList: ['https://id.gs1.org/01/09520123456788/21/BOX1'],
    sensorElementList: [{
      sensorMetadata: { time: isoAtMin(0), deviceID: 'https://id.gs1.org/8004/0952012345DEV1' },
      sensorReport: [{ type: 'Temperature', exception: 'ALARM_CONDITION', booleanValue: false }],
    }],
  }]);
  const m3Res = sensorTraceAnomaly([noAlarmDoc], { dqGate: true });
  assert.equal(m3Res.dqGate.exceptionFlagged, 0);
  assert.ok(!m3Res.alerts.some(a => a.reason === 'SENSOR_DQ_FLAGGED_EPOCHS'));

  // M-4: massBalanceAudit emits UNRESOLVED_CORRECTIONS and verdict 'incomplete' when replacement is missing
  const origTx = {
    type: 'TransformationEvent',
    eventID: 'urn:uuid:66666666-0000-4000-8000-000000000001',
    eventTime: '2026-12-26T01:00:00Z',
    eventTimeZoneOffset: '+00:00',
    inputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456795/10/IN1', quantity: 100, uom: 'KGM' }],
    outputQuantityList: [{ epcClass: 'https://id.gs1.org/01/09520123456788/10/OUT1', quantity: 150, uom: 'KGM' }],
  };
  const declTx = {
    ...origTx,
    errorDeclaration: {
      declarationTime: '2026-12-26T02:00:00Z',
      reason: 'incorrect_data',
      correctiveEventIDs: ['urn:uuid:66666666-0000-4000-8000-000000000099'],
    },
  };
  const m4Res = massBalanceAudit([epcisDoc([origTx, declTx])]);
  assert.equal(m4Res.verdict, 'incomplete');
  assert.equal(m4Res.reviewRequired, true);
  assert.ok(m4Res.alerts.some(a => a.reason === 'UNRESOLVED_CORRECTIONS'));

  // M-5: Split handover enforces prefix causality (100 received before second 50 departed -> ORDER_UNCLEAR)
  const lot = 'https://id.gs1.org/01/09520123456795/10/CAUSAL1';
  const order = { type: 'po', bizTransaction: 'https://example.org/po/PO-2027-02' };
  const mkScan = (id, time, step, qty, rp) => ({
    type: 'ObjectEvent', eventID: id, eventTime: time, eventTimeZoneOffset: '+00:00', action: 'OBSERVE',
    quantityList: [{ epcClass: lot, quantity: qty, uom: 'KGM' }],
    bizStep: step, bizTransactionList: [order], readPoint: { id: rp },
  });
  const acausalDoc = epcisDoc([
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000001', '2026-12-26T08:00:00Z', 'shipping', 50, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000002', '2026-12-26T09:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000003', '2026-12-26T10:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000004', '2026-12-26T16:00:00Z', 'shipping', 50, 'https://example.org/dock/out-1'),
  ]);
  const m5Trace = trace(history([acausalDoc]), lot, undefined, { handover: true, allowSplitHandover: true });
  assert.equal(m5Trace.handover[0].reason, 'ORDER_UNCLEAR');
  assert.equal(m5Trace.handover[0].confirmed, null);

  // r-2: Chronological split over-receipt (50 shipped 08:00; 30 received 09:00 + 40 received 10:00) reports RECEIPT_EXCEEDS_DEPARTURE
  const overRecDoc = epcisDoc([
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000011', '2026-12-26T08:00:00Z', 'shipping', 50, 'https://example.org/dock/out-1'),
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000012', '2026-12-26T09:00:00Z', 'receiving', 30, 'https://example.org/dock/in-1'),
    mkScan('urn:uuid:77777777-0000-4000-8000-000000000013', '2026-12-26T10:00:00Z', 'receiving', 40, 'https://example.org/dock/in-1'),
  ]);
  const r2Trace = trace(history([overRecDoc]), lot, undefined, { handover: true, allowSplitHandover: true });
  assert.equal(r2Trace.handover[0].reason, 'RECEIPT_EXCEEDS_DEPARTURE');
  assert.equal(r2Trace.handover[0].confirmed, null);

  // m-5: Duplicate scan using canonical-equivalent readPoint (URN vs Digital Link) still blocked as DUPLICATE_SCAN_SUSPECTED
  const sglnUrn = 'urn:epc:id:sgln:9521234.56789.0';
  const dupUrnDlDoc = epcisDoc([
    mkScan('urn:uuid:88888888-0000-4000-8000-000000000001', '2026-12-26T08:00:00Z', 'shipping', 50, sglnUrn),
    mkScan('urn:uuid:88888888-0000-4000-8000-000000000002', '2026-12-26T08:00:15Z', 'shipping', 50, toDigitalLink(sglnUrn).digitalLink),
    mkScan('urn:uuid:88888888-0000-4000-8000-000000000003', '2026-12-26T13:00:00Z', 'receiving', 50, 'https://example.org/dock/in-1'),
  ]);
  const m5bTrace = trace(history([dupUrnDlDoc]), lot, undefined, { handover: true, allowSplitHandover: true });
  assert.equal(m5bTrace.handover[0].reason, 'DUPLICATE_SCAN_SUSPECTED');
});

