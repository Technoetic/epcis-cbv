'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// All fixtures run before the original rework/VOID scenarios. Transaction rollback
// keeps the original demo counts and audit history available to subsequent checks.
function fixtureKit(kitSql, exec, linesOf) {
  const query = (name) => fs.readFileSync(path.join(kitSql, 'queries', name + '.sql'), 'utf8');
  function run(sql, vars = {}, fail = false) {
    const result = exec({ sql: `BEGIN;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '20s';
${sql}
ROLLBACK;
`, vars, expectFail: fail });
    return fail ? result.stderr : linesOf(result.stdout);
  }
  return { run, query };
}

const split = `
INSERT INTO mes.material_lots
    (lot_id, plant_id, item_id, lot_no, supplier_code, supplier_lot_no, received_qty, remaining_qty)
SELECT '11111111-1111-4111-8111-111111111111', 10, item_id, 'PARENT', 'S1', 'SPLIT', 1000, 500
FROM master.items WHERE item_code = 'RAW-SOLDER-01';
UPDATE mes.material_lots SET parent_lot_id = '11111111-1111-4111-8111-111111111111'
WHERE lot_no = 'LOT-SOLDER-001';
`;
const app = "SET LOCAL ROLE mes_app_rw; SET LOCAL app.plant_id = '10';";

function verifyFull({ kitSql, exec, linesOf, checks }) {
  const { run, query } = fixtureKit(kitSql, exec, linesOf);
  const q1 = query('q01_backward_genealogy');
  const q2 = query('q02_forward_recall');
  const q3 = query('q03_contain_in_plant_holds');
  const q8 = query('q08_shipment_membership');
  const q9 = query('q09_lot_candidates');
  const parent = { supplier_lot_no: 'SPLIT' };
  const rows = run(split + app + '\n' + q2, parent);
  assert.ok(rows.some(x => x.startsWith('FG-MOD-01|MOUNTED|2|1|1|')), rows.join('\n'));
  assert.ok(rows.includes('2|1|1|1|1|FINISHED_UNIT'));
  assert.ok(rows.some(x => x.startsWith('CUST-A|')));
  assert.ok(run(split + q1).some(x => x.includes('|PARENT|S1|SPLIT|')));
  const holds = run(split + app + '\n' + q3 + '\n' + q3, parent);
  assert.equal(holds.length, 1);
  assert.deepEqual(run(split + `
    INSERT INTO trace.quality_holds(plant_id,hold_code,target_type,target_unit_id,reason_code,reason_detail,issued_by)
    SELECT 10,'LEGACY-1','UNIT',unit_id,'SUPPLIER_LOT_DEFECT','Contains quarantined supplier lot SPLIT','fixture'
    FROM mes.serialized_units WHERE serial_no='FG-20261215-000123';
    ` + q3, parent), []);

  assert.ok(holds[0].endsWith('|019b21c0-0001-7000-8000-000000000001'));
  assert.deepEqual(run(split + `
    UPDATE mes.material_lots SET parent_lot_id = '019b21c0-0002-7000-8000-000000000001'
      WHERE lot_no = 'PARENT';
    SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10, 'SPLIT')) WHERE node_type = 'U';`), ['4']);
  // A serial can originate from a lot without a separate mounted edge.
  const serialLot = split + `
    UPDATE mes.serialized_units SET lot_id = '019b21c0-0002-7000-8000-000000000001'
    WHERE serial_no IN ('FG-20261215-000122','FG-20261215-000123');
  `;
  assert.ok(run(serialLot + q2, parent).includes('3|2|2|2|2|FINISHED_UNIT'));
  assert.equal(run(serialLot + q3 + '\n' + q3, parent).length, 1);
  assert.ok(run(serialLot + q1, { serial_no: 'FG-20261215-000122' }).some(x => x.includes('|PARENT|')));
  assert.deepEqual(run(split + `
    INSERT INTO mes.material_lots(plant_id, item_id, lot_no, received_qty, remaining_qty, supplier_lot_no, lot_id)
    SELECT 10, i.item_id, 'DEEP-' || n, 1, 0, CASE WHEN n = 1 THEN 'DEEP' END, md5(n::text)::uuid
    FROM generate_series(1,64) n, master.items i WHERE i.item_code='RAW-SOLDER-01';
    UPDATE mes.material_lots SET parent_lot_id=md5((n-1)::text)::uuid
    FROM generate_series(2,64) n WHERE lot_no='DEEP-'||n;
    UPDATE mes.material_lots SET parent_lot_id=md5('64')::uuid WHERE lot_no='PARENT';
    SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10,'DEEP')) WHERE node_type='U';`), ['4']);
  checks.push('full.13_split_descendants_ancestors_cycle_and_current_hold');

  const collision = split + `
    UPDATE mes.material_lots SET supplier_code = 'S2', supplier_lot_no = 'SPLIT'
    WHERE lot_no = 'LOT-SOLDER-002';
  `;
  assert.equal(run(collision + q9, parent).length, 2);
  for (const q of [q2, q3]) assert.match(run(collision + q, parent, true), /Ambiguous supplier lot/);
  for (const [supplier_code, count] of [['S1', 2], ['S2', 1]]) {
    const report = run(collision + q2, { ...parent, supplier_code });
    assert.ok(report.some(x => x.startsWith(`FG-MOD-01|MOUNTED|${count}|1|`)));
  }
  assert.ok(run(collision + q2, { root_lot_id: '11111111-1111-4111-8111-111111111111' })
    .some(x => x.startsWith('FG-MOD-01|MOUNTED|2|1|1|')));
  assert.match(run(collision + q2, { ...parent, item_code: 'UNKNOWN' }, true), /No matching source lot/);
  assert.deepEqual(run(split + "SET LOCAL ROLE qa_recall_ro; SET LOCAL app.plant_id = '20';\n" +
    "SELECT count(*) FROM trace.recall_nodes(10,'11111111-1111-4111-8111-111111111111');"), ['0']);
  checks.push('full.14_ambiguous_lot_scoping_and_rls');

  for (const [delta, present] of [[-1,'f'], [0,'f'], [1,'t']]) {
    // Remove a nested input, not the outermost mount, at three shipment boundaries.
    const remove = `
      UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',
             unmounted_at='2026-12-16 10:00+09'::timestamptz + interval '${delta} second'
      WHERE parent_unit_id='019b21c0-0009-7000-8000-000000000001';\n`;
    const shipment = run(remove + q8);
    assert.equal(shipment.length, 1);
    assert.ok(shipment[0].endsWith(`|t|${present}|f|FINISHED_UNIT|1|EA`), shipment[0]);
    assert.ok(run(remove + q2).some(x => x.startsWith('CUST-A|')));
    const past = run(remove + q1, { serial_no: 'FG-20261215-000121', as_of: '2026-12-16 10:00+09' });
    assert.equal(past.some(x => x.includes('SUP-LOT-99881')), present === 't');
  }
  assert.ok(run(q8).some(x => x.endsWith('|t|t|t|FINISHED_UNIT|1|EA')));
  assert.deepEqual(run(`UPDATE trace.unit_genealogy SET link_status='UNMOUNTED_REWORK',
      unmounted_at='2026-12-16 09:00+09' WHERE parent_unit_id='019b21c0-0009-7000-8000-000000000003';\n` + q3), []);
  checks.push('full.15_as_shipped_half_open_nested_paths_and_historical_exposure');

  const op = (result, start, end, prev = 10, serial = 'FG-20261215-000123') => `
    SELECT result_status, result_exec_id FROM trace.record_operation_with_interlock(
      10::smallint, '${serial}', 'SCAN', 20::smallint, ${prev}::smallint,
      (SELECT equip_id FROM master.equipment_hierarchy WHERE equip_code='ST-AOI-01'),
      'op.fixture', '${result}', NULL, '${start}', '${end}', 'CHECK-RETRY');`;
  const t1 = '2026-12-31 23:59:59+00';
  const t2 = '2027-01-01 00:00:01+00';
  const outcomes = run(app + op('PASS', t1, t2) + op('PASS', t1, t2) + op('FAIL', t1, t2) +
    op('PASS', t2, t2) + op('PASS', t1, t2, 5) + op('PASS', t1, t2, 10, 'FG-20261215-000121') +
    op('PASS', '2027-02-01T01:00Z', '2027-02-01T01:01Z'));
  assert.deepEqual(outcomes.map(x => x.split('|')[0]), ['OK', 'DUPLICATE_IGNORED', ...Array(5).fill('IDEMPOTENCY_CONFLICT')]);
  assert.equal(new Set(outcomes.map(x => x.split('|')[1])).size, 1);
  assert.match(run(app + "DELETE FROM trace.ingest_receipts;", {}, true), /permission denied/);

  for (const reset of ["unit_status='WIP'", "unit_status='WIP',shipped_at=NULL,shipment_no=NULL"]) {
    const oldShipment = `UPDATE mes.serialized_units SET ${reset}
       WHERE serial_no='FG-20261215-000121';\n`;
    const summary = run(oldShipment + q2).find(x => x.startsWith('FG-MOD-01|MOUNTED|'));
    assert.ok(summary.startsWith('FG-MOD-01|MOUNTED|2|1|1|'), summary);
    assert.ok(summary.endsWith('|{SHP-20261216-001}|1'), summary);
    assert.equal(run(oldShipment + q3).length, 1);
    const refused = run(oldShipment + app + op('PASS',t1,t2,10,'FG-20261215-000121'));
    assert.deepEqual(refused, ['INTERLOCK_SHIPPED|']);
  }
  checks.push('full.16_operation_retry_changes_and_cross_partition_receipts');

  const invalid = Array.from({ length: 10 }, (_, i) => i).filter(n => n !== 3).map(n => '010880123456789' + n);
  invalid.push('10' + 'X'.repeat(21), '21' + 'X'.repeat(21), '17270230', '11261301',
    '10A B', '21A#B', '10', '', '1727010117270102', '10OLD\x1d10NEW');
  const bad = invalid.map(raw => "'" + raw + "'").join(',');
  const valid = run(`DO $check$
  DECLARE input text;
  BEGIN
    FOREACH input IN ARRAY ARRAY[${bad}] LOOP
      BEGIN
        PERFORM mes.parse_gs1_barcode(input, DATE '2026-12-15');
        RAISE EXCEPTION 'Unexpected GS1 acceptance for %', input;
      EXCEPTION WHEN invalid_parameter_value OR datetime_field_overflow THEN NULL;
      END;
    END LOOP;
  END $check$;
  SELECT mes.parse_gs1_barcode('10' || repeat('A',20) || chr(29) || '21' || repeat('Z',20))->>'serial_no';
  SELECT mes.parse_gs1_barcode('17280229',DATE '2026-12-15')->>'exp_date_yymmdd';`);
  assert.deepEqual(valid, ['Z'.repeat(20), '280229']);
  assert.match(run("UPDATE master.items SET gtin14='08801234567891' WHERE item_code='FG-MOD-01';", {}, true),
    /ck_items_gtin14_check_digit/);
  checks.push('full.17_gs1_check_digits_charset_lengths_dates_and_duplicates');

  // Adjacent certificates cannot jointly cover one execution in the Full policy.
  const adjacent = `
    INSERT INTO master.equipment_calibrations(equip_id,valid_period,cert_no,calibrated_by,calibration_status)
    SELECT equip_id, tstzrange('2027-06-01 00:00+09','2027-12-01 00:00+09','[)'), 'NEXT','lab','VALID'
    FROM master.equipment_hierarchy WHERE equip_code = 'ST-AOI-01';`;
  assert.match(run(adjacent + op('PASS','2027-05-31 23:59:59+09','2027-06-01 00:00:01+09'), {}, true),
    /Calibration violation/);
  assert.ok(run(adjacent + op('PASS','2027-06-01 00:00+09','2027-06-01 00:01+09'))[0].startsWith('OK|'));

  const precise = (start, end) => op('PASS', start, end).replace('ST-AOI-01', 'ST-TRQ-02');
  for (const end of ['11:59:59.999500', '11:59:59.999900', '12:00:00.000000']) {
    const period = run(precise('2026-12-15 11:59:59.999500+09', `2026-12-15 ${end}+09`) +
      `SELECT upper(exec_period) = '2026-12-15 ${end}+09'::timestamptz
         FROM trace.operation_executions WHERE idempotency_key='CHECK-RETRY';`);
    assert.ok(period[0].startsWith('OK|') && period[1] === 't');
  }
  assert.match(run(precise('2026-12-15 11:59:59.999500+09', '2026-12-15 12:00:00.000001+09'), {}, true),
    /Calibration violation/);
  assert.match(run(precise('2026-12-15 12:00:00+09', '2026-12-15 12:00:00+09'), {}, true),
    /Calibration violation/);
  checks.push('full.18_single_certificate_policy_at_adjacent_boundary');

  const sample = name => JSON.parse(fs.readFileSync(path.join(kitSql, '..', 'examples', 'epcis', name + '.json'), 'utf8'));
  const doc = sample('transformation');
  const correction = sample('correction');
  const bindings = sample('bindings');
  const literal = value => "'" + JSON.stringify(value).replaceAll("'", "''") + "'::jsonb";
  const capture = (eventDoc, mapping = bindings) =>
    `SELECT * FROM trace.capture_transformations(10, ${literal(eventDoc)}, ${literal(mapping)});\n`;
  const exportEvents = "SELECT (trace.export_transformations(10) #> '{epcisBody,eventList}')";
  const imported = app + capture(doc);
  const compare = input => `${exportEvents} = (${literal(input)} #> '{epcisBody,eventList}');`;
  const products = `SELECT count(*) FROM trace.recall_nodes(10, trace.recall_root(10,'SUP-LOT-99881')) n
    JOIN mes.serialized_units u ON n.node_type='U' AND n.node_id=u.unit_id
    JOIN master.items i ON i.item_id=u.item_id AND i.item_type='FG';`;
  const roundTrip = run(imported + compare(doc) + products + capture(doc) + `
    SELECT count(*), max(quantity) FILTER (WHERE uom='GRM'), count(*) FILTER (WHERE side='output')
    FROM trace.epcis_materials;` + capture(correction) + products + compare(correction) +
    capture(correction) + capture(doc) + compare(correction));
  assert.deepEqual(roundTrip, ['1|0|0', 't', '3', '0|1|0', '4|0.35|2', '1|0|1', '2', 't', '0|2|0', '0|1|0', 't']);
  assert.ok(run(imported + q1, { serial_no: 'FG-20261215-000122' }).some(x => x.includes('event/mix-001')));
  assert.ok(run(imported + q2).some(x => x.startsWith('FG-MOD-01|MOUNTED|3|2|1|')));
  checks.push('full.19_epcis_mixed_quantities_roundtrip_and_correction');

  const change = (source, mutate) => {
    const copy = structuredClone(source);
    mutate(...copy.epcisBody.eventList);
    return copy;
  };
  const negative = [
    [change(doc, e => { e.inputQuantityList[0].quantity = -1; }), /Invalid quantity/],
    [change(doc, e => { e.eventTime = '2026-11-13T12:00:00'; }), /Expected a timestamp/],
    [change(doc, e => { e.outputEPCList = []; delete e.outputQuantityList; }), /both input and output/],
    [change(correction, e => { e.errorDeclaration = 'withdrawn'; }), /Invalid error declaration/],
    [change(correction, e => { e.errorDeclaration.correctiveEventIDs = ['urn:missing:id']; }), /Missing or self/],
    [change(correction, (e, fix) => {
      fix.errorDeclaration = { ...e.errorDeclaration, correctiveEventIDs: [e.eventID] };
    }), /Cyclic corrective/],
  ];
  for (const [badDoc, error] of negative) assert.match(run(app + capture(badDoc), {}, true), error);
  // The wrong time of an event may lie after its declaration.
  const early = change(correction, e => { e.errorDeclaration.declarationTime = '2025-01-01T00:00:00Z'; });
  assert.deepEqual(run(imported + capture(early) + compare(early)), ['1|0|0', '1|0|1', 't']);
  const changed = change(doc, e => { e.inputQuantityList[0].quantity = 123; });
  assert.match(run(imported + capture(changed), {}, true), /different body/);
  const remap = { ...bindings, 'https://example.org/lot/paste-a': bindings['https://example.org/lot/bolt'] };
  assert.match(run(imported + capture(doc, remap), {}, true), /Cannot remap/);
  assert.match(run(app + capture(doc, {}), {}, true), /unmapped EPC/);
  assert.match(run(app + "SET LOCAL app.plant_id='20';" + capture(doc), {}, true), /plant scope mismatch/);
  assert.match(run("SET LOCAL ROLE qa_recall_ro;" + capture(doc), {}, true), /permission denied/);
  assert.match(run(imported + "UPDATE trace.epcis_events SET declaration = NULL;", {}, true), /permission denied/);
  assert.deepEqual(run(imported + "SET LOCAL app.plant_id='20';" + exportEvents + ";"), ['1|0|0', '[]']);
  checks.push('full.20_epcis_lifecycle_validation_and_scoped_access');
  verifyRecallFacts({ run, query, checks });
  verifyRecallGaps({ run, query, checks });
}

// Expected values below were counted by hand from these fixtures.
function verifyRecallFacts({ run, query, checks }) {
  const q2 = query('q02_forward_recall');
  const cells = (rows, start, ...at) => rows.filter(r => r.startsWith(start)).map(r => at.map(i => r.split('|')[i]).join('|'));
  // The demo ships unit 121 to CUST-A. Added, all of it made from the same solder
  // lot: a spare board to CUST-E, 60 G of a mix in two boxes and 100 EA of a bulk
  // product to CUST-C in one shipment, and 50 EA more of the product to CUST-D.
  const delivered = `
    INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,serial_no,unit_status,work_date,shift_code,shipped_at,shipment_no)
      SELECT '019b21c0-0009-7000-8000-000000000004',10,item_id,'PCB-SPARE','SHIPPED','2026-12-15','DAY','2026-12-18 10:00Z','SHP-S1'
      FROM master.items WHERE item_code='SEMI-PCB-01';
    INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position,consumed_qty)
      VALUES (10,'019b21c0-0009-7000-8000-000000000004','019b21c0-0002-7000-8000-000000000001','SOLDER_PASTE',0.35);
    INSERT INTO master.items(item_code,item_name,item_type,tracking_mode,risk_class) VALUES
      ('SEMI-MIX-01','Mix','SEMI','LOT','STANDARD'),('FG-BULK-01','Bulk product','FG','LOT','STANDARD');
    INSERT INTO mes.material_lots(lot_id,plant_id,item_id,parent_lot_id,lot_no,received_qty,remaining_qty,uom)
      SELECT v.id::uuid,10,i.item_id,v.parent::uuid,v.no,v.got,v.remain,v.uom FROM (VALUES
        ('33333333-3333-4333-8333-000000000001','019b21c0-0002-7000-8000-000000000001','SEMI-MIX-01','M-01',100,20,'G'),
        ('33333333-3333-4333-8333-000000000002','33333333-3333-4333-8333-000000000001','FG-BULK-01','B-01',200,50,'EA'))
        v(id,parent,item,no,got,remain,uom) JOIN master.items i ON i.item_code=v.item;
    INSERT INTO mes.shipments(shipment_id,plant_id,shipment_no,customer_code,customer_name,ship_to_code,shipped_at) VALUES
      ('44444444-4444-4444-8444-000000000001',10,'SHP-L1','CUST-C','Demo Customer C','C-1','2026-12-19 10:00Z'),
      ('44444444-4444-4444-8444-000000000002',10,'SHP-L2','CUST-D','Demo Customer D',NULL,'2026-12-20 10:00Z'),
      ('44444444-4444-4444-8444-000000000003',10,'SHP-S1','CUST-E','Demo Customer E','E-1','2026-12-18 10:00Z');
    INSERT INTO mes.shipment_units(shipment_id,unit_id,plant_id)
      VALUES ('44444444-4444-4444-8444-000000000003','019b21c0-0009-7000-8000-000000000004',10);
    INSERT INTO mes.shipment_lots(shipment_id,lot_id,plant_id,shipped_qty,uom,handling_unit_no) VALUES
      ('44444444-4444-4444-8444-000000000001','33333333-3333-4333-8333-000000000001',10,25,'G','BOX-1'),
      ('44444444-4444-4444-8444-000000000001','33333333-3333-4333-8333-000000000001',10,35,'G','BOX-2'),
      ('44444444-4444-4444-8444-000000000001','33333333-3333-4333-8333-000000000002',10,100,'EA',''),
      ('44444444-4444-4444-8444-000000000002','33333333-3333-4333-8333-000000000002',10,50,'EA','');\n`;
  const recall = run(delivered + app + q2);
  assert.deepEqual(cells(recall, 'CUST-', 0, 2, 3, 7, 10, 11), [
    'CUST-A|1|{SHP-20261216-001}|FINISHED_UNIT|1|EA', 'CUST-C|1|{SHP-L1}|FINISHED_LOT|100.0000|EA',
    'CUST-C|1|{SHP-L1}|INTERMEDIATE_LOT|60.0000|G', 'CUST-D|1|{SHP-L2}|FINISHED_LOT|50.0000|EA',
    'CUST-E|1|{SHP-S1}|INTERMEDIATE_UNIT|1|EA']);
  // 2 units, 3 boards, mix, product and source lot. SHP-L1 counts once.
  assert.ok(recall.includes('8|4|4|4|3|ALL'), recall.join('\n'));
  assert.ok(!recall.some(r => r.startsWith('ALERT|')));
  assert.deepEqual(cells(run(delivered + app + query('q08_shipment_membership')), 'SHP-', 0, 3, 8, 9, 10), [
    'SHP-20261216-001|FG-20261215-000121|FINISHED_UNIT|1|EA', 'SHP-S1|PCB-SPARE|INTERMEDIATE_UNIT|1|EA',
    'SHP-L1|B-01|FINISHED_LOT|100.0000|EA', 'SHP-L1|M-01|INTERMEDIATE_LOT|60.0000|G', 'SHP-L2|B-01|FINISHED_LOT|50.0000|EA']);
  // A gap must be named: no shipment line for unit 121, no use for a part lot.
  const gaps = run(`DELETE FROM mes.shipment_units WHERE unit_id='019b21c0-0001-7000-8000-000000000121';
    INSERT INTO mes.material_lots(plant_id,item_id,parent_lot_id,lot_no,received_qty,remaining_qty)
      SELECT 10,item_id,'019b21c0-0002-7000-8000-000000000001','LOST-1',10,4 FROM master.items WHERE item_code='RAW-SOLDER-01';\n` + app + q2);
  assert.deepEqual(cells(gaps, 'ALERT|', 1, 2), ['LOT_USE_NOT_RECORDED|1', 'SHIPPED_WITHOUT_SHIPMENT_LINE|1']);
  assert.deepEqual(run(delivered + "SET LOCAL ROLE qa_recall_ro; SET LOCAL app.plant_id='20'; SELECT count(*) FROM mes.shipment_lots;"), ['0']);
  checks.push('full.38_recall_names_customers_of_lots_and_intermediates');

  // Relative to today, so that this still holds next year.
  const health = 'SELECT table_name,default_rows,warning FROM trace.partition_health(60);\n';
  const late = `INSERT INTO trace.test_measurements(plant_id,exec_id,unit_id,test_step_code,spec_version,overall_pass,measurements,measured_at)
    SELECT 10,gen_random_uuid(),gen_random_uuid(),'T','1',true,'{}',x::timestamptz
    FROM unnest(ARRAY['2024-03-05Z','2024-03-31 23:59:59.999999Z','2024-04-01 00:00Z','1970-01-01Z']) x;\n`;
  assert.deepEqual(run(health + 'SELECT count(*) FROM trace.add_month_partitions(24);' + `
    SELECT count(*) FROM pg_class WHERE relname = 'operation_executions_p' ||
      to_char(date_trunc('month', now() AT TIME ZONE 'UTC') + interval '24 months', 'YYYYMMDD');`),
  ['trace.operation_executions|0|', 'trace.test_measurements|0|', '0', '1']);
  assert.deepEqual(run(`DO $$ DECLARE p regclass; BEGIN
      FOR p IN SELECT oid FROM pg_class WHERE relnamespace='trace'::regnamespace AND relname ~ '^operation_executions_p[0-9]{8}$'
        AND to_date(right(relname, 8), 'YYYYMMDD') > date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month'
      LOOP EXECUTE 'DROP TABLE ' || p; END LOOP; END $$;\n` + health),
  ['trace.operation_executions|0|READY_PARTITIONS_END_SOON', 'trace.test_measurements|0|']);
  // Two rows of March, one of April. The clock that said 1970 stays and is counted.
  // With the five rows of the demo there are nine.
  assert.deepEqual(run(late + health + `SELECT partition_name,moved_rows,remaining_rows FROM trace.drain_default_partitions('2023-01-01','2027-01-01')
      WHERE table_name='trace.test_measurements'; SELECT count(*) FROM trace.test_measurements;`).slice(1),
  ['trace.test_measurements|4|DEFAULT_PARTITION_HOLDS_ROWS', 'test_measurements_p20240301|2|', 'test_measurements_p20240401|1|',
    'test_measurements_default|3|1', '9']);
  for (const zone of ['Asia/Seoul', 'America/New_York']) {
    assert.deepEqual(run(`SET LOCAL TIME ZONE '${zone}'; SELECT count(*) FROM trace.add_month_partitions(26); SET LOCAL TIME ZONE 'UTC';
      SELECT count(*) FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid CROSS JOIN LATERAL pg_get_expr(c.relpartbound,c.oid) b
      WHERE i.inhparent='trace.operation_executions'::regclass AND b <> 'DEFAULT'
        AND b !~ '^FOR VALUES FROM \\(''[0-9]{4}-[0-9]{2}-01 00:00:00\\+00''\\) TO \\(''[0-9]{4}-[0-9]{2}-01 00:00:00\\+00''\\)$';`), ['4', '0'], zone);
  }
  assert.match(run(app + 'SELECT * FROM trace.add_month_partitions(1);', {}, true), /permission denied/);
  checks.push('full.39_partitions_24_months_warning_drain_and_utc_bounds');

  // Every change of a recall fact leaves one row. Counters that move with each
  // operation leave none.
  const mark = 'CREATE TEMP TABLE mark ON COMMIT DROP AS SELECT coalesce(max(audit_id), 0) AS id FROM audit.trace_events;\n';
  const audited = run(mark + `
    UPDATE mes.shipments SET customer_code='CUST-Z' WHERE shipment_no='SHP-20261216-001';
    INSERT INTO mes.shipments(plant_id,shipment_no,customer_code,customer_name,shipped_at) VALUES (10,'N','C','C',now());
    DELETE FROM mes.shipment_units WHERE unit_id='019b21c0-0001-7000-8000-000000000121';
    UPDATE mes.serialized_units SET serial_no='OTHER' WHERE serial_no='FG-20261215-000121';
    UPDATE mes.serialized_units SET last_op_seq=30, updated_at=now();
    UPDATE mes.material_lots SET supplier_lot_no='OTHER' WHERE lot_no='LOT-SOLDER-001';
    UPDATE mes.material_lots SET remaining_qty=1;
    UPDATE trace.unit_genealogy SET child_lot_id='019b21c0-0002-7000-8000-000000000002'
      WHERE child_lot_id='019b21c0-0002-7000-8000-000000000001' AND parent_unit_id='019b21c0-0009-7000-8000-000000000001';
    UPDATE trace.test_measurements SET overall_pass=false WHERE meas_id=(SELECT min(meas_id::text)::uuid FROM trace.test_measurements);
    DELETE FROM trace.operation_executions WHERE idempotency_key='DEMO-PCB0099-10';
    SELECT table_name || ' ' || action_type || ' ' || count(*) FROM audit.trace_events, mark WHERE audit_id > mark.id GROUP BY table_name, action_type;
    SELECT 'was ' || (before_data->>'customer_code') FROM audit.trace_events, mark
      WHERE audit_id > mark.id AND table_name='mes.shipments' AND action_type='U';\n` + query('q06_audit_integrity_verify'));
  assert.deepEqual(audited.sort(), ['mes.material_lots U 1', 'mes.serialized_units U 1', 'mes.shipment_units D 1', 'mes.shipments I 1',
    'mes.shipments U 1', 'trace.operation_executions D 1', 'trace.test_measurements U 1', 'trace.unit_genealogy U 1', 'was CUST-A']);
  // A separator moved from one field into the next kept its hash under the old rule.
  assert.equal(run(`SET LOCAL app.user_id='qa|lead'; SET LOCAL app.change_reason='ok';
    UPDATE trace.quality_holds SET reason_detail='checked';
    SET LOCAL session_replication_role = replica;
    UPDATE audit.trace_events SET app_user_id='qa', reason_text='lead|ok' WHERE audit_id=(SELECT max(audit_id) FROM audit.trace_events);\n`
    + query('q06_audit_integrity_verify')).length, 1);
  assert.match(run(app + query('q06_audit_integrity_verify'), {}, true), /sees only a part/);
  checks.push('full.40_recall_facts_audited_with_unambiguous_hash');

  const second = `INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,serial_no,unit_status,work_date,shift_code)
      SELECT '019b21c0-0009-7000-8000-000000000005',10,item_id,'PCB-SECOND','PASS','2026-12-15','DAY' FROM master.items WHERE item_code='SEMI-PCB-01';
    INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_unit_id,bom_position)
      VALUES (10,'019b21c0-0001-7000-8000-000000000001','019b21c0-0009-7000-8000-000000000005','PCB_MAIN');\n` + app;
  const mounted = `SELECT u.serial_no FROM trace.unit_genealogy g JOIN mes.serialized_units u ON u.unit_id=g.child_unit_id
    WHERE g.parent_unit_id='019b21c0-0001-7000-8000-000000000001' AND g.bom_position='PCB_MAIN' AND g.link_status='MOUNTED' ORDER BY 1;`;
  const q4 = query('q04_rework_replace');
  assert.match(run(second + q4, {}, true), /holds 2 matching parts: serial PCB-20261215-0003, serial PCB-SECOND/);
  assert.deepEqual(run(second + q4 + mounted, { old_serial_no: 'PCB-20261215-0003' }).slice(1), ['PCB-20261215-0099', 'PCB-SECOND']);
  assert.match(run(second + q4, { old_serial_no: 'PCB-20261215-0001' }, true), /named part is not mounted/);
  // Two rows of one lot have one name, so the message has to give more than that.
  const fg = '019b21c0-0001-7000-8000-000000000001', edge = '55555555-5555-4555-8555-0000000000e2';
  const bolts = { bom_position: 'BOLT_FL', old_lot_no: 'LOT-BOLT-001' };
  const two = `UPDATE trace.unit_genealogy SET consumed_qty=1 WHERE parent_unit_id='${fg}' AND bom_position='BOLT_FL';
    INSERT INTO trace.unit_genealogy(edge_id,plant_id,parent_unit_id,child_lot_id,bom_position,mounted_at)
      SELECT '${edge}',plant_id,parent_unit_id,child_lot_id,bom_position,'2026-12-16 01:00Z' FROM trace.unit_genealogy WHERE parent_unit_id='${fg}' AND bom_position='BOLT_FL';\n` + app;
  assert.match(run(two + q4, bolts, true), new RegExp(`old_edge_id=[0-9a-f-]{36}, 1 EA mounted at 2026-12-15 [^)]+\\), lot LOT-BOLT-001 \\(old_edge_id=${edge}, 1 EA mounted at 2026-12-16 01:00:00`));
  assert.ok(run(two + q4, { ...bolts, old_edge_id: edge })[0].startsWith(edge + '|'));

  // Four bolts of one lot are one row. One of them comes out, three stay.
  const held = `SELECT bom_position,trim_scale(consumed_qty),link_status,mounted_at='2026-12-15 00:10Z' FROM trace.unit_genealogy
    WHERE parent_unit_id='${fg}' AND child_lot_id IS NOT NULL ORDER BY 2;\n`;
  const bolt = { supplier_lot_no: 'SUP-LOT-55001', bom_position: 'BOLT_FL' }, hold = query('q03_contain_in_plant_holds');
  assert.match(run(app + q4, bolt, true), /holds 4 EA of lot LOT-BOLT-001 in one row[^]*Set removed_qty, for example -v removed_qty=1/);
  const one = run(app + q4 + held + hold + q2, { ...bolt, removed_qty: 1 });
  assert.deepEqual(one.slice(1, 3), ['BOLT_FL|1|UNMOUNTED_REWORK|t', 'BOLT_FL|3|MOUNTED|t']);
  assert.ok(one[3].endsWith('|' + fg) && one[4].startsWith('FG-MOD-01|MOUNTED|3|2|1|'), one.join('\n'));
  assert.deepEqual(run(app + q4 + held + hold, { ...bolt, removed_qty: 4 }).slice(1), ['BOLT_FL|4|UNMOUNTED_REWORK|t']);
  for (const qty of ['0', '-1', 'NaN', '4.5', '0.00001']) assert.match(run(app + q4, { ...bolt, removed_qty: qty }, true), /removed_qty \S+ does not fit/, qty);
  assert.match(run(app + q4, { removed_qty: '0.5' }, true), /serial number, which cannot come out in part/);
  // A session without app.plant_id, or of another plant, sees no row. Both queries
  // that write say so: no row and no word would read as "done" and "nothing to hold".
  for (const plant of ['', "SET LOCAL app.plant_id='20';"]) {
    const blind = 'SET LOCAL ROLE mes_app_rw;' + plant + '\n';
    assert.match(run(blind + q4, { ...bolt, removed_qty: 1, old_lot_no: 'LOT-BOLT-001' }, true), /named part is not mounted/);
    assert.match(run(blind + q4 + 'SELECT 1/0;', { ...bolt, removed_qty: 1 }, true), /WARNING:\s+Nothing is mounted[^]*division by zero/);
    assert.match(run(blind + hold, bolt, true), /No matching source lot/);
  }
  checks.push('full.41_rework_removes_only_the_named_part');

  // A lot is split in two and mixed again, 20 times: 2^20 ways back to the first
  // lot, but 5 things per round and the first lot itself.
  const diamonds = n => `
    INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,received_qty,remaining_qty)
      SELECT md5('d'||k||i)::uuid,10,item_id,'D-'||k||i,1,1 FROM master.items, generate_series(0,${n}) i, unnest(ARRAY['A','B','C']) k
      WHERE item_code='RAW-SOLDER-01' AND (k='A' OR i>0);
    INSERT INTO trace.epcis_events(plant_id,event_id,node_id,event_at,body)
      SELECT 10,'https://example.org/event/'||s||i,md5(s||i)::uuid,'2026-10-01'::timestamptz + make_interval(hours => 2*i + (s='join')::int),'{}'
      FROM generate_series(1,${n}) i, unnest(ARRAY['split','join']) s;
    INSERT INTO trace.epcis_materials(plant_id,node_id,side,epc,lot_id,quantity,uom)
      SELECT 10,md5(v.e||i)::uuid,v.side,v.lot||i,md5('d'||v.lot||(i-v.back))::uuid,1,'G' FROM generate_series(1,${n}) i,
        (VALUES ('split','input','A',1),('split','output','B',0),('split','output','C',0),
                ('join','input','B',0),('join','input','C',0),('join','output','A',0)) v(e,side,lot,back);
    INSERT INTO mes.serialized_units(plant_id,item_id,lot_id,serial_no,work_date,shift_code)
      SELECT 10,item_id,md5('dA'||${n})::uuid,'DIAMOND','2026-12-15','DAY' FROM master.items WHERE item_code='FG-MOD-01';
    SET LOCAL statement_timeout = '10s';\n` + app;
  const q1 = query('q01_backward_genealogy');
  const compact = run(diamonds(20) + q1, { serial_no: 'DIAMOND' });
  assert.equal(compact.length, 101);
  assert.equal(compact.find(r => r.includes('|D-A0|')).split('|')[17], String(2 ** 20));
  // Every path is still there on request: 7 x (2^10 - 1) + 1 for 10 rounds.
  assert.equal(run(diamonds(10) + q1, { serial_no: 'DIAMOND', paths: 'all' }).length, 7162);
  assert.match(run(diamonds(20) + q1, { serial_no: 'DIAMOND', paths: 'all' }, true), /7340026 paths over 101 items/);
  assert.match(run(app + q1, { serial_no: 'NO-SUCH' }, true), /No unit or lot/);
  checks.push('full.42_backward_trace_over_20_diamonds');

  const elsewhere = `INSERT INTO master.plants(plant_id,plant_code,plant_name) VALUES (20,'P20','Plant 20');
    INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,serial_no,work_date,shift_code)
      SELECT '019b21c0-0009-7000-8000-000000000020',20,item_id,'PCB-P20','2026-12-15','DAY' FROM master.items WHERE item_code='SEMI-PCB-01';
    INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,received_qty,remaining_qty)
      SELECT '019b21c0-0002-7000-8000-000000000020',20,item_id,'LOT-P20',1,1 FROM master.items WHERE item_code='RAW-SOLDER-01';\n`;
  for (const link of [
    "INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_unit_id,bom_position) VALUES (10,'019b21c0-0001-7000-8000-000000000001','019b21c0-0009-7000-8000-000000000020','X');",
    "INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position) VALUES (10,'019b21c0-0001-7000-8000-000000000001','019b21c0-0002-7000-8000-000000000020','X');",
    "UPDATE mes.material_lots SET parent_lot_id='019b21c0-0002-7000-8000-000000000020' WHERE lot_no='LOT-SOLDER-001';",
    "UPDATE mes.serialized_units SET lot_id='019b21c0-0002-7000-8000-000000000020' WHERE serial_no='FG-20261215-000123';",
    "INSERT INTO mes.shipment_units(shipment_id,unit_id,plant_id) SELECT shipment_id,'019b21c0-0009-7000-8000-000000000020',10 FROM mes.shipments LIMIT 1;",
  ]) assert.match(run(elsewhere + link, {}, true), /violates foreign key constraint/, link);
  checks.push('full.43_links_between_plants_refused');
}

// What a recall has to say about goods that left as an amount of their lot, about
// stock without a record and about links that another plant recorded. Counted by
// hand. Every fixture has a complete neighbour that must stay without an alert.
function verifyRecallGaps({ run, query, checks }) {
  const [q1, q2, q3, q8] = ['q01_backward_genealogy', 'q02_forward_recall', 'q03_contain_in_plant_holds', 'q08_shipment_membership'].map(query);
  const id = n => `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;
  const said = rows => rows.filter(r => /^(ALERT|NOTICE)\|/.test(r)).map(r => r.split('|').slice(0, 3).join(' '));
  // Affected, shipped and still in the plant, over all lines of the product.
  const counts = rows => rows.filter(r => /^FG-MOD-01\|(MOUNTED|DIRECT_LOT|UNMOUNTED_REWORK)\|/.test(r))
    .map(r => r.split('|').slice(2, 5).map(Number)).reduce((a, b) => a.map((v, i) => v + b[i]), [0, 0, 0]);

  // The finished lot FGL-1 has the serials SN-01 to SN-10. All 10 KG of glue GL-1
  // went into SN-01.
  const ten = `
    INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,supplier_lot_no,received_qty,remaining_qty,uom)
      SELECT v.id::uuid,10,i.item_id,v.no,v.no,10,0,v.uom FROM (VALUES ('${id(1)}','RAW-SOLDER-01','GL-1','KG'),
        ('${id(2)}','FG-MOD-01','FGL-1','EA')) v(id,item,no,uom) JOIN master.items i ON i.item_code=v.item;
    INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,lot_id,serial_no,unit_status,work_date,shift_code)
      SELECT ('55555555-5555-4555-8555-0000000001'||lpad(n::text,2,'0'))::uuid,10,item_id,'${id(2)}','SN-'||lpad(n::text,2,'0'),'PASS','2026-12-20','DAY'
      FROM master.items, generate_series(1,10) n WHERE item_code='FG-MOD-01';
    INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position,consumed_qty) VALUES (10,'${id(101)}','${id(1)}','GLUE',10);
    INSERT INTO mes.shipments(shipment_id,plant_id,shipment_no,customer_code,customer_name,shipped_at)
      VALUES ('${id(900)}',10,'SHP-9','CUST-L','Demo Customer L','2026-12-21 10:00Z');\n`;
  const amount = (n, qty, uom) => `INSERT INTO mes.shipment_lots(shipment_id,lot_id,plant_id,shipped_qty,uom) VALUES ('${id(900)}','${id(n)}',10,${qty},'${uom}');\n`;
  const line = "INSERT INTO mes.shipment_units(shipment_id,unit_id,plant_id) VALUES ('" + id(900) + "','" + id(101) + "',10);\n";
  const stock = (no, left) => `UPDATE mes.material_lots SET remaining_qty=${left} WHERE lot_no='${no}';\n`;
  const scrapped = left => "UPDATE mes.serialized_units SET unit_status='SCRAPPED' WHERE serial_no='SN-01';\n" + stock('FGL-1', left);
  const marked = "UPDATE mes.serialized_units SET unit_status='SHIPPED' WHERE serial_no BETWEEN 'SN-07' AND 'SN-10';\n";
  // A second lot of the product: FGL-1 was split from it, or it was split from FGL-1.
  const kin = (no, got, left, sql) => `INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,received_qty,remaining_qty,uom)
    SELECT '${id(3)}',10,item_id,'${no}',${got},${left},'EA' FROM master.items WHERE item_code='FG-MOD-01';\n${sql}`;
  const parent = (left, qty) => kin('FGL-0', 20, left, `UPDATE mes.material_lots SET parent_lot_id='${id(3)}' WHERE lot_no='FGL-1';\n${amount(3, qty, 'EA')}`);
  const childOf = `UPDATE mes.material_lots SET parent_lot_id='${id(2)}' WHERE lot_no='FGL-2';\n`;
  const child = kin('FGL-2', 4, 0, childOf + amount(3, 4, 'EA')) + stock('FGL-1', 6);
  const other = kin('FGL-0', 11, 0, `UPDATE mes.material_lots SET parent_lot_id='${id(3)}' WHERE lot_no='FGL-1';
    INSERT INTO mes.serialized_units(plant_id,item_id,lot_id,serial_no,unit_status,work_date,shift_code)
      SELECT 10,item_id,'${id(3)}','SN-00','SHIPPED','2026-12-20','DAY' FROM master.items WHERE item_code='FG-MOD-01';\n${amount(3, 1, 'EA')}`);
  const serials = `INSERT INTO mes.serialized_units(plant_id,item_id,lot_id,serial_no,unit_status,work_date,shift_code)
    SELECT 10,item_id,'${id(3)}','SN-2'||n,'PASS','2026-12-20','DAY' FROM master.items, generate_series(1,4) n WHERE item_code='FG-MOD-01';\n`;
  for (const [name, sql, lot, expected, reasons, holds, from = 'FGL-1'] of [
    ['the whole lot left', amount(2, 10, 'EA'), 'GL-1', [1, 1, 0], ['ALERT SHIPPED_WITH_ITS_LOT 1'], 0],
    ['the whole lot left, asked by the lot', amount(2, 10, 'EA'), 'FGL-1', [10, 10, 0], ['NOTICE SHIPPED_WITH_ITS_LOT 10'], 0],
    ['a part left', amount(2, 4, 'EA'), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1],
    ['a part left, asked by the lot', amount(2, 4, 'EA'), 'FGL-1', [10, 0, 10], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 10'], 10],
    ['one has a line of its own, nine are an amount', line + amount(2, 9, 'EA'), 'GL-1', [1, 1, 0], [], 0],
    ['a line of its own and in the plant', line.replace(id(101), id(102)), 'GL-1', [1, 0, 1], [], 1],
    ['the whole lot left and three came back', amount(2, 10, 'EA') + stock('FGL-1', 3), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1],
    ['the whole lot left and three came back, asked by the lot', amount(2, 10, 'EA') + stock('FGL-1', 3), 'FGL-1', [10, 0, 10], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 10'], 10],
    ['all came back, then one left by serial', amount(2, 10, 'EA') + line + stock('FGL-1', 9), 'GL-1', [1, 1, 0], ['ALERT MAY_HAVE_LEFT_BEFORE 1'], 0],
    ['one by serial, four as an amount, five here', amount(2, 4, 'EA') + line + stock('FGL-1', 5), 'GL-1', [1, 1, 0], [], 0],
    ['split from a lot of which the rest left', parent(0, 10) + stock('FGL-1', 10), 'GL-1', [1, 0, 1], [], 1],
    ['split from a lot of which more than the rest left', parent(0, 15) + stock('FGL-1', 5), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1, 'FGL-0'],
    ['more of that lot left than its stock went down by, and pieces are missing here', parent(8, 5) + stock('FGL-1', 7), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1, 'FGL-0'],
    ['more of that lot left than its stock went down by, and all pieces are here', parent(8, 5) + stock('FGL-1', 10), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_BEFORE 1'], 1, 'FGL-0'],
    ['that lot has the stock that its records leave, and all pieces are here', parent(5, 5) + stock('FGL-1', 10), 'GL-1', [1, 0, 1], [], 1],
    ['one left by serial and came back, four left as an amount, one was scrapped', amount(2, 4, 'EA') + line.replace(id(101), id(102)) + scrapped(5), 'GL-1', [1, 0, 0], [], 0],
    ['four left as an amount and came back, then one was scrapped', amount(2, 4, 'EA') + scrapped(9), 'GL-1', [1, 0, 0], ['ALERT MAY_HAVE_LEFT_BEFORE 1'], 0],
    ['the same, asked by the lot', amount(2, 4, 'EA') + scrapped(9), 'FGL-1', [10, 0, 9],
      ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 9', 'NOTICE MAY_HAVE_LEFT_BEFORE 1'], 9],
    ['four are an amount and are marked, and six are in stock', amount(2, 4, 'EA') + marked + stock('FGL-1', 6), 'GL-1', [1, 0, 1], [], 1],
    ['four are an amount, four others are marked, and only two are in stock', amount(2, 4, 'EA') + marked + stock('FGL-1', 2), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1],
    ['the same, and two are in a split lot without their serials', amount(2, 4, 'EA') + marked + kin('FGL-2', 2, 2, childOf) + stock('FGL-1', 4), 'GL-1', [1, 0, 1], [], 1],
    ['split from a lot whose one shipped piece is marked, and one is missing here', other + stock('FGL-1', 9), 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1, 'FGL-0'],
    ['split from a lot whose one shipped piece is marked, and all are here', other + stock('FGL-1', 10), 'GL-1', [1, 0, 1], [], 1],
    ['the whole lot left, and more of the lot above it than it had', parent(0, 15) + amount(2, 10, 'EA'), 'FGL-1', [10, 10, 0], ['ALERT SHIPPED_WITH_ITS_LOT 10'], 0],
    ['the whole lot left, and the rest of the lot above it', parent(0, 10) + amount(2, 10, 'EA'), 'FGL-1', [10, 10, 0], ['NOTICE SHIPPED_WITH_ITS_LOT 10'], 0],
    ['a split lot left, and nobody wrote which serials are in it', child, 'GL-1', [1, 0, 1], ['ALERT MAY_HAVE_LEFT_WITH_ITS_LOT 1'], 1, 'FGL-2'],
    ['a split lot left with serials of its own', child + serials, 'GL-1', [1, 0, 1], [], 1],
  ]) {
    const rows = run(ten + sql + app + q2, { supplier_lot_no: lot });
    assert.deepEqual([counts(rows), said(rows)], [expected, reasons], name + '\n' + rows.join('\n'));
    if (reasons.length) assert.match(rows.at(-1), new RegExp(`lot ${from} \\(root_lot_id [0-9a-f-]{36}\\) in SHP-9 to CUST-L$`), name);
    assert.equal(run(ten + sql + app + q3, { supplier_lot_no: lot }).length, holds, name);
  }
  assert.deepEqual(said(run(ten + amount(2, 10, 'EA') + app + q8, { supplier_lot_no: 'GL-1' })), ['ALERT SHIPPED_WITH_ITS_LOT 1']);

  // Serials of a finished lot, which nobody linked to it. A recall cannot reach them.
  const loose = (from, to, status = 'PASS', item = 'FG-MOD-01') => `INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,serial_no,unit_status,work_date,shift_code)
    SELECT md5('L'||n)::uuid,10,item_id,'LOOSE-'||n,'${status}','2026-12-19','DAY' FROM master.items, generate_series(${from},${to}) n WHERE item_code='${item}';\n`;
  const sent = (to, from = 1) => `INSERT INTO mes.shipment_units(shipment_id,unit_id,plant_id) SELECT shipment_id,md5('L'||n)::uuid,10 FROM mes.shipments, generate_series(${from},${to}) n WHERE shipment_no='SHP-9';\n`;
  const strays = (sql, lot = 'FGL-1') => run(ten + sql + app + q2, { supplier_lot_no: lot }).filter(r => r.includes('SERIAL_WITHOUT_LOT')).map(r => r.replace(/\|[^|]*: /, '|'));
  assert.deepEqual(strays(loose(1, 7, 'SHIPPED') + sent(7) + loose(8, 9)), ['ALERT|SERIAL_WITHOUT_LOT|7|LOOSE-1, LOOSE-2, LOOSE-3, LOOSE-4, LOOSE-5, ...; in 1 shipment, SHP-9 to CUST-L', 'ALERT|SERIAL_WITHOUT_LOT|2|LOOSE-8, LOOSE-9']);
  assert.deepEqual(strays(loose(1, 1, 'SHIPPED')), ['ALERT|SERIAL_WITHOUT_LOT|1|LOOSE-1 (in no shipment)']);
  const linked = `INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position) SELECT 10,md5('L1')::uuid,lot_id,'P' FROM mes.material_lots WHERE lot_no='LOT-BOLT-001';\n`;
  assert.deepEqual(strays(loose(1, 1), 'GL-1'), []); // reaches one unit, and no lot of that item
  // Their parts are on record, or their item is none of this recall, or they were scrapped here.
  for (const healthy of ['', loose(1, 1) + linked, loose(1, 3, 'PASS', 'SEMI-PCB-01'), loose(1, 1, 'SCRAPPED')]) assert.deepEqual(strays(healthy), [], healthy);
  // LOOSE-1 is the input of a transformation into LOOSE-2 and LOOSE-3. What became
  // of them decides, also when LOOSE-1 is marked as scrapped because it is used up.
  const turned = (used, second, third) => loose(1, 1, used) + loose(2, 2, second, 'SEMI-PCB-01') + loose(3, 3, third, 'SEMI-PCB-01') + `
    INSERT INTO trace.epcis_events(plant_id,event_id,node_id,event_at,body) VALUES (10,'ev:turned','${id(950)}','2026-12-20 08:00Z','{"type":"TransformationEvent"}');
    INSERT INTO trace.epcis_materials(plant_id,node_id,side,epc,unit_id,quantity,uom)
      SELECT 10,'${id(950)}',CASE n WHEN 1 THEN 'input' ELSE 'output' END,'urn:'||n,md5('L'||n)::uuid,1,'EA' FROM generate_series(1,3) n;\n`;
  for (const used of ['PASS', 'SCRAPPED']) {
    assert.deepEqual(strays(turned(used, 'SHIPPED', 'PASS') + sent(2, 2)), ['ALERT|SERIAL_WITHOUT_LOT|1|LOOSE-1 (in LOOSE-2, LOOSE-3); in 1 shipment, SHP-9 to CUST-L'], used);
    assert.deepEqual(strays(turned(used, 'SCRAPPED', 'PASS')), ['ALERT|SERIAL_WITHOUT_LOT|1|LOOSE-1 (in LOOSE-2, LOOSE-3)'], used);
    assert.deepEqual(strays(turned(used, 'SCRAPPED', 'SCRAPPED')), [], used);
  }
  // Its own row names the shipment, and no line does.
  const named = no => loose(1, 1) + `UPDATE mes.serialized_units SET shipment_no='${no}' WHERE serial_no='LOOSE-1';\n`;
  assert.deepEqual(strays(named('SHP-9')), ['ALERT|SERIAL_WITHOUT_LOT|1|LOOSE-1; in 1 shipment, SHP-9 to CUST-L']);
  assert.deepEqual(strays(named('SHP-X')), ['ALERT|SERIAL_WITHOUT_LOT|1|LOOSE-1; in 1 shipment, SHP-X to an unknown customer']);
  checks.push('full.50_recall_of_units_that_left_as_an_amount_of_their_lot');

  // Glue received and left, how much of it is in the one unit, what else happened.
  const glue = (got, left, used, more = '') => {
    const rows = run(ten + `DELETE FROM mes.shipments WHERE shipment_no='SHP-9' AND ${!/mes\.shipment/.test(more)};
      UPDATE mes.material_lots SET received_qty=${got}, remaining_qty=${left} WHERE lot_no='GL-1';
      UPDATE trace.unit_genealogy SET consumed_qty=${used} WHERE child_lot_id='${id(1)}';\n` + more + app + q2, { supplier_lot_no: 'GL-1' });
    return rows.filter(r => /^(ALERT|NOTICE)\|/.test(r)).map(r => r.replace(/\|[^|]*: /, '|'));
  };
  const part = (qty, uom, item) => `INSERT INTO mes.material_lots(plant_id,item_id,parent_lot_id,lot_no,received_qty,remaining_qty,uom)
    SELECT 10,item_id,'${id(1)}','GL-1-A',${qty},${qty},'${uom}' FROM master.items WHERE item_code='${item}';\n`;
  assert.deepEqual(glue(10, 0, 10), []);
  assert.deepEqual(glue(1000, 0, 10), ['ALERT|LOT_USE_NOT_RECORDED|1|GL-1 990 KG']);
  assert.deepEqual(glue(1000, 0, 10, amount(1, 1, 'KG')), ['ALERT|LOT_USE_NOT_RECORDED|1|GL-1 989 KG']);
  assert.deepEqual(glue(100, 20, 10, part(30, 'KG', 'RAW-SOLDER-01') + amount(1, 40, 'KGM')), []);
  assert.deepEqual(glue(2, 1, 0.6667, part(0.3333, 'KG', 'RAW-SOLDER-01')), []);
  assert.deepEqual(glue(2, 1, 0.66, part(0.33, 'KG', 'RAW-SOLDER-01')), ['ALERT|LOT_USE_NOT_RECORDED|1|GL-1 0.01 KG']);
  assert.deepEqual(glue(100, 20, 10, amount(1, 3, 'DRUM')), ['NOTICE|LOT_USE_NOT_COMPARED|1|GL-1 70 KG']);
  // 40 KG were shipped and 30 KG of them came back: a use could hide behind them.
  assert.deepEqual(glue(100, 60, 30, amount(1, 40, 'KG')), ['NOTICE|LOT_USE_NOT_COMPARED|1|GL-1 30 KG']);
  assert.deepEqual(glue(100, 30, 30, amount(1, 40, 'KG')), []);
  assert.deepEqual(glue(2, 1, 0.6667, part(0.3334, 'KG', 'RAW-SOLDER-01')), []);
  assert.deepEqual(glue(100, 0, 10, "UPDATE mes.material_lots SET qc_status='SCRAPPED' WHERE lot_no='GL-1';\n"), ['NOTICE|SCRAPPED_LOT|1|GL-1 90 KG']);
  assert.deepEqual(glue(10, 0, 10, 'SELECT 1 FROM mes.shipments WHERE false;\n'), ['NOTICE|SHIPMENT_WITHOUT_LINE|1|SHP-9']);

  // NaN is above every number. New rows are refused, and rows of an old database are named.
  const nan = [['mes.material_lots', 'received_qty'], ['mes.material_lots', 'remaining_qty'], ['trace.unit_genealogy', 'consumed_qty']];
  for (const [table, column] of nan) assert.match(run(`UPDATE ${table} SET ${column}='NaN';`, {}, true), new RegExp(`violates check constraint "ck_[a-z]+_${column}_number"`));
  const before = nan.map(([table, column]) => `ALTER TABLE ${table} DROP CONSTRAINT ck_${table === 'mes.material_lots' ? 'lots' : 'gen'}_${column}_number;\n`).join('');
  assert.deepEqual(glue(100, 90, 10, before + "UPDATE mes.material_lots SET remaining_qty='NaN' WHERE lot_no='GL-1';\n"), ['ALERT|AMOUNT_NOT_A_NUMBER|1|GL-1 remaining_qty']);
  checks.push('full.51_stock_without_a_record_is_an_amount');

  // As an upgrade leaves it: the link stays, and its key is not validated.
  const away = ten + `DELETE FROM mes.shipments WHERE shipment_no='SHP-9';
    INSERT INTO master.plants(plant_id,plant_code,plant_name) VALUES (20,'P20','Plant 20');
    INSERT INTO mes.serialized_units(unit_id,plant_id,item_id,serial_no,work_date,shift_code)
      SELECT ('55555555-5555-4555-8555-0000000002'||lpad(n::text,2,'0'))::uuid,20,item_id,'TWENTY-'||n,'2026-12-20','DAY' FROM master.items, generate_series(1,2) n WHERE item_code='FG-MOD-01';
    ALTER TABLE trace.unit_genealogy DROP CONSTRAINT fk_gen_child_lot_plant;
    INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position) SELECT 20,unit_id,'${id(1)}','GLUE' FROM mes.serialized_units WHERE plant_id=20;
    ALTER TABLE trace.unit_genealogy ADD CONSTRAINT fk_gen_child_lot_plant FOREIGN KEY (plant_id, child_lot_id) REFERENCES mes.material_lots (plant_id, lot_id) NOT VALID;\n`;
  for (const role of [app, app.replace('mes_app_rw', 'qa_recall_ro'), '']) {
    const rows = run(away + role + q2, { supplier_lot_no: 'GL-1' });
    assert.deepEqual(rows.filter(r => /^(ALERT|NOTICE)\|/.test(r)),
      ['ALERT|CROSS_PLANT_LINK|2|linked to another plant, where this recall does not look: GL-1 (2 recorded by another plant)'], role);
    assert.ok(!rows.join().includes('TWENTY') && !rows.join().includes('8555-0000000002'), 'a row of another plant is shown');
  }
  assert.deepEqual(said(run(away + app + q2, { supplier_lot_no: 'FGL-1' })), []);
  const count = (plant, role = 'mes_app_rw') => `SET LOCAL ROLE ${role}; SET LOCAL app.plant_id='${plant}';
    SELECT links FROM trace.links_in_other_plants(10, ARRAY['L'], ARRAY['${id(1)}'::uuid]);`;
  assert.deepEqual(run(away + count(10)), ['2']);
  // A login of the application, not a superuser that acts as it.
  const admin = run('SELECT quote_ident(session_user);')[0];
  const login = plant => `SET LOCAL SESSION AUTHORIZATION mes_app_rw; SET LOCAL app.plant_id='${plant}';
    DO $$ BEGIN PERFORM set_config('app.said', links::text, true) FROM trace.links_in_other_plants(10, ARRAY['L'], ARRAY['${id(1)}'::uuid]);
      EXCEPTION WHEN insufficient_privilege THEN PERFORM set_config('app.said', SQLERRM, true); END $$;
    SELECT current_setting('app.said'); SET LOCAL SESSION AUTHORIZATION ${admin};`;
  assert.deepEqual([...run(away + login(10)), ...run(away + login(20))], ['2', 'Recall plant scope mismatch']);
  assert.match(run(away + count(10, 'edge_ingest_rw'), {}, true), /permission denied/);
  // The other way round: plant 20 booked a part of its own into a unit of plant 10.
  const booked = `INSERT INTO mes.material_lots(lot_id,plant_id,item_id,lot_no,received_qty,remaining_qty)
      SELECT '${id(3)}',20,item_id,'LOT-TWENTY',1,1 FROM master.items WHERE item_code='RAW-SOLDER-01';
    ALTER TABLE trace.unit_genealogy DROP CONSTRAINT fk_gen_parent_plant;
    INSERT INTO trace.unit_genealogy(plant_id,parent_unit_id,child_lot_id,bom_position) VALUES (20,'${id(101)}','${id(3)}','X');
    ALTER TABLE trace.unit_genealogy ADD CONSTRAINT fk_gen_parent_plant FOREIGN KEY (plant_id, parent_unit_id) REFERENCES mes.serialized_units (plant_id, unit_id) NOT VALID;\n`;
  assert.deepEqual(run(away + booked + app + q1, { serial_no: 'SN-01' }).filter(r => r.startsWith('ALERT|')),
    ['ALERT|CROSS_PLANT_LINK|trace.unit_genealogy|1 recorded by another plant|parent_unit_id|' + id(101)]);
  assert.deepEqual(run(away + app + q1, { serial_no: 'SN-01' }).filter(r => r.startsWith('ALERT|')), []);
  checks.push('full.52_links_recorded_by_another_plant_are_counted_and_not_shown');

  const event = { type: 'ObjectEvent', eventID: 'https://example.org/event/audited', eventTime: '2026-12-19T00:00:00Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', epcList: ['urn:epc:id:sgtin:9521321.012345.1'] };
  const capture = more => `SELECT inserted,declared FROM trace.capture_epcis(10,'${JSON.stringify({ '@context': 'https://ref.gs1.org/standards/epcis/epcis-context.jsonld',
    type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-12-20T00:00:00Z', epcisBody: { eventList: [{ ...event, ...more }] } })}'::jsonb);\n`;
  const declared = { errorDeclaration: { declarationTime: '2026-12-20T00:00:00Z' } };
  const signed = app + "SET LOCAL app.user_id='qa.lead'; SET LOCAL app.change_reason='wrong lot scanned';\n";
  const entries = `SELECT table_name,action_type,entity_id,app_user_id,reason_text,before_data->'declaration',after_data#>>'{declaration,declarationTime}'
    FROM audit.trace_events WHERE table_name LIKE 'trace.epcis%';\n`;
  assert.deepEqual(run(signed + capture({}) + entries), ['1|0']);
  assert.deepEqual(run(signed + capture({}) + capture(declared) + capture(declared) + entries + 'RESET ROLE;\n' + query('q06_audit_integrity_verify')),
    ['1|0', '0|1', '0|0', 'trace.epcis_events|U|https://example.org/event/audited|qa.lead|wrong lot scanned|null|2026-12-20T00:00:00Z']);
  checks.push('full.53_error_declarations_are_audited');

  const hold = plant => `SET LOCAL app.plant_id='${plant}';
    INSERT INTO trace.quality_holds(plant_id,hold_code,target_type,reason_code,reason_detail,issued_by) VALUES (${plant},'QH-1','WORK_ORDER','R','r','qa') RETURNING hold_code;\n`;
  const second = "INSERT INTO master.plants(plant_id,plant_code,plant_name) VALUES (20,'P20','Plant 20');\n" + app;
  assert.deepEqual(run(second + hold(10) + hold(20)), ['QH-1', 'QH-1']);
  assert.match(run(second + hold(10) + hold(10), {}, true), /duplicate key/);
  checks.push('full.54_hold_numbers_belong_to_a_plant');
}

function verifyLite({ kitSql, exec, linesOf, checks }) {
  const { run, query } = fixtureKit(kitSql, exec, linesOf);
  const forward = query('q01_forward_lot');
  const backward = query('q02_backward_serial');
  const chain = (depth) => `
    INSERT INTO trace.trace_object(site_code,object_type,part_no,trace_code)
    SELECT 'LINE', CASE WHEN i = 0 THEN 'LOT' ELSE 'SERIAL' END,
      CASE WHEN i = 0 THEN 'INPUT' WHEN i = ${depth} THEN 'OTHER-FG' ELSE 'MID' END, 'N' || i
    FROM generate_series(0,${depth}) i;
    INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,occurred_at,location_code)
    SELECT 'LINE','TEST','MK' || i,'ASSEMBLE','2026-10-01 12:00Z','ST' FROM generate_series(1,${depth}) i;
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM generate_series(1,${depth}) i
    JOIN trace.trace_event e ON e.source_event_id = 'MK' || i AND e.site_code = 'LINE'
    JOIN trace.trace_object a ON a.site_code='LINE' AND a.trace_code='N' || (i-1)
    JOIN trace.trace_object b ON b.site_code='LINE' AND b.trace_code='N' || i;
  `;
  const source = { site_code: 'LINE', part_no: 'INPUT', lot_code: 'N0' };
  for (const depth of [2, 20, 21, 64]) {
    const fg = { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N' + depth };
    assert.deepEqual(run(chain(depth) + forward, source), [`SERIAL|OTHER-FG|N${depth}||||||`]);
    const result = run(chain(depth) + backward, fg);
    assert.equal(result.length, depth + 1);
    assert.ok(result[depth].startsWith(`${depth}|LOT|INPUT|N0|`));
  }
  assert.deepEqual(run(chain(2) + forward, { ...source, finished_part_no: 'MID' }), ['SERIAL|MID|N1||||||']);
  checks.push('lite.07_custom_part_and_bidirectional_depth_2_20_21_64');

  const loop = chain(21) + `
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM trace.trace_event e, trace.trace_object a, trace.trace_object b
    WHERE e.site_code='LINE' AND e.source_event_id='MK3'
      AND a.site_code='LINE' AND b.site_code='LINE'
      AND (a.trace_code,b.trace_code) IN (('N4','N2'),('N1','N3'));
  `;
  assert.deepEqual(run(loop + forward, source), ['SERIAL|OTHER-FG|N21||||||']);
  const results = run(loop + backward, { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N21' });
  assert.equal(results.length, 22);
  assert.ok(results.some(x => x.startsWith('20|LOT|INPUT|N0|')));
  // Adding every second shortcut creates millions of paths but just 49 nodes.
  const fanIn = chain(48) + `
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
    SELECT 'LINE', e.event_id, a.object_id, b.object_id, 'ASSEMBLE',1,'EA'
    FROM generate_series(2,48) i
    JOIN trace.trace_event e ON e.site_code='LINE' AND e.source_event_id='MK' || i
    JOIN trace.trace_object a ON a.site_code='LINE' AND a.trace_code='N' || (i-2)
    JOIN trace.trace_object b ON b.site_code='LINE' AND b.trace_code='N' || i;
  `;
  const compact = run(fanIn + backward, { site_code: 'LINE', part_no: 'OTHER-FG', serial_code: 'N48' });
  assert.equal(compact.length, 49);
  assert.ok(compact.includes('24|LOT|INPUT|N0|'));
  checks.push('lite.08_cycles_converging_paths_and_shortest_depth');

  // Solder lot S goes into finished lot FL and intermediate lot ML. FL leaves in
  // two shipments, ML in one, and serial F9 made from FL in one. F8 is in stock.
  const lots = `
    INSERT INTO trace.trace_object(site_code,object_type,part_no,trace_code) VALUES ('L1','LOT','RAW-S','S'),
      ('L1','LOT','FG-BULK','FL'),('L1','LOT','SEMI-M','ML'),('L1','SERIAL','FG-SER','F8'),('L1','SERIAL','FG-SER','F9');
    INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,subject_object_id,occurred_at,location_code,reference_no,attributes)
      SELECT 'L1','T',v.id,v.kind,o.object_id,v.at::timestamptz,'X',v.ref,v.attr::jsonb FROM (VALUES
        ('mk-ML','TRANSFORM','ML','2026-12-01 08:00Z',NULL,'{}'), ('mk-FL','TRANSFORM','FL','2026-12-02 08:00Z',NULL,'{}'),
        ('mk-F8','ASSEMBLE','F8','2026-12-02 10:00Z',NULL,'{}'), ('mk-F9','ASSEMBLE','F9','2026-12-02 11:00Z',NULL,'{}'),
        ('sh-1','SHIP','FL','2026-12-03 08:00Z','SL-1','{"customer":"CUST-L","quantity":120,"uom":"EA"}'),
        ('sh-2','SHIP','FL','2026-12-04 08:00Z','SL-2','{"customer":"CUST-N","quantity":30.5,"uom":"EA"}'),
        ('sh-3','SHIP','ML','2026-12-04 09:00Z','SL-3','{"uom":"KGM"}'),
        ('sh-4','SHIP','F9','2026-12-04 10:00Z','SL-1','{"customer":"CUST-L"}')) v(id,kind,code,at,ref,attr)
      JOIN trace.trace_object o ON o.site_code='L1' AND o.trace_code=v.code;
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
      SELECT 'L1',e.event_id,i.object_id,o.object_id,'TRANSFORM',1,'EA'
      FROM (VALUES ('mk-ML','S','ML'),('mk-FL','S','FL'),('mk-F8','FL','F8'),('mk-F9','FL','F9')) v(ev,i,o)
      JOIN trace.trace_event e ON e.site_code='L1' AND e.source_event_id=v.ev
      JOIN trace.trace_object i ON i.site_code='L1' AND i.trace_code=v.i
      JOIN trace.trace_object o ON o.site_code='L1' AND o.trace_code=v.o;\n`;
  const from = { site_code: 'L1', part_no: 'RAW-S', lot_code: 'S' };
  const shipped = run(lots + forward, from);
  assert.deepEqual(shipped.slice(0, 5), ['SERIAL|FG-SER|F8||||||', 'SERIAL|FG-SER|F9|SL-1|2026-12-04 10:00:00+00|CUST-L|1|EA|sh-4',
    'LOT|FG-BULK|FL|SL-1|2026-12-03 08:00:00+00|CUST-L|120|EA|sh-1', 'LOT|FG-BULK|FL|SL-2|2026-12-04 08:00:00+00|CUST-N|30.5|EA|sh-2',
    'LOT|SEMI-M|ML|SL-3|2026-12-04 09:00:00+00|||KGM|sh-3']);
  assert.deepEqual(shipped.slice(5).map(r => r.split('|').slice(0, 3).join('|')),
    ['ALERT|LOT_SHIPMENT_WITHOUT_AMOUNT|1', 'ALERT|SHIPMENT_WITHOUT_CUSTOMER|1']);
  assert.ok(run(lots + forward, { ...from, lot_code: 'MISTYPED' })[0].startsWith('ALERT|SOURCE_LOT_NOT_FOUND|1|'));
  assert.deepEqual(run(lots + backward, { site_code: 'L1', part_no: 'FG-BULK', serial_code: 'FL', object_type: 'LOT' }),
    ['0|LOT|FG-BULK|FL|', '1|LOT|RAW-S|S|']);
  checks.push('lite.09_lot_and_intermediate_shipments_with_amounts');

  // F8 was never shipped, so its row alone reads as "in the plant".
  const scrap = `INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,subject_object_id,occurred_at,location_code,attributes)
    SELECT 'L1','T','scrap-'||trace_code,'SCRAP',object_id,'2026-12-05 08:00Z','X',CASE trace_code WHEN 'ML' THEN '{"quantity":2,"uom":"KGM"}' ELSE '{}' END::jsonb
    FROM trace.trace_object WHERE site_code='L1' AND trace_code IN ('F8','ML');\n`;
  const again = `INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,subject_object_id,occurred_at,location_code)
    SELECT 'L1','T','scrap-again','SCRAP',object_id,'2026-12-05 10:00Z','X' FROM trace.trace_object WHERE site_code='L1' AND trace_code='ML';\n`;
  const undo = `INSERT INTO trace.event_correction(site_code,source_system,source_correction_id,target_event_id,action,reason,occurred_at)
    SELECT 'L1','T','undo',event_id,'VOID','wrong item','2026-12-05 09:00Z' FROM trace.trace_event WHERE source_event_id='scrap-F8';\n`;
  const scrapped = sql => run(lots + sql + forward, from).filter(r => r.startsWith('NOTICE|'));
  assert.deepEqual(scrapped(''), []);
  assert.deepEqual(scrapped(scrap).map(r => r.replace(/\|[^|]*: /, '|')), ['NOTICE|SCRAPPED|2|FG-SER F8, SEMI-M ML (2 KGM)']);
  assert.deepEqual(scrapped(scrap + undo).map(r => r.replace(/\|[^|]*: /, '|')), ['NOTICE|SCRAPPED|1|SEMI-M ML (2 KGM)']);
  assert.deepEqual(scrapped(scrap + undo + again).map(r => r.replace(/\|[^|]*: /, '|')), ['NOTICE|SCRAPPED|1|SEMI-M ML (2 KGM + no amount recorded)']);
  assert.ok(run(lots + scrap + forward, from).includes('SERIAL|FG-SER|F8||||||'));

  // Serials with the part number of the finished lot, but no edge that says what they were made from.
  const loose = `INSERT INTO trace.trace_object(site_code,object_type,part_no,trace_code) VALUES ('L1','SERIAL','FG-BULK','B1'),('L1','SERIAL','FG-BULK','B2'),('L1','SERIAL','FG-OTHER','B3');\n`;
  const sent = `INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,subject_object_id,occurred_at,location_code,reference_no,attributes)
    SELECT 'L1','T','sh-B1','SHIP',object_id,'2026-12-06 08:00Z','X','SL-9','{"customer":"CUST-9"}' FROM trace.trace_object WHERE site_code='L1' AND trace_code='B1';\n`;
  const strays = sql => run(lots + sql + forward, from).filter(r => r.includes('SERIAL_WITHOUT_LOT')).map(r => r.replace(/\|[^|]*: /, '|'));
  assert.deepEqual(strays(''), []);
  assert.deepEqual(strays(loose + sent), ['ALERT|SERIAL_WITHOUT_LOT|1|B2', 'ALERT|SERIAL_WITHOUT_LOT|1|B1; in 1 shipment, SL-9 to CUST-9']);
  assert.deepEqual(strays(loose + sent + scrap.replace("('F8','ML')", "('B2')")), ['ALERT|SERIAL_WITHOUT_LOT|1|B1; in 1 shipment, SL-9 to CUST-9']);
  // B1 is used up for B4 and B5. It is out of the question only when both were scrapped.
  const made = `INSERT INTO trace.trace_object(site_code,object_type,part_no,trace_code) VALUES ('L1','SERIAL','FG-BULK','B1'),('L1','SERIAL','FG-SET','B4'),('L1','SERIAL','FG-SET','B5');
    INSERT INTO trace.trace_event(site_code,source_system,source_event_id,event_type,subject_object_id,occurred_at,location_code)
      SELECT 'L1','T','mk-'||trace_code,'ASSEMBLE',object_id,'2026-12-04 08:00Z','X' FROM trace.trace_object WHERE site_code='L1' AND part_no='FG-SET';
    INSERT INTO trace.genealogy_edge(site_code,event_id,input_object_id,output_object_id,edge_type,quantity,uom)
      SELECT 'L1',e.event_id,i.object_id,e.subject_object_id,'TRANSFORM',1,'EA' FROM trace.trace_event e JOIN trace.trace_object i ON i.site_code='L1' AND i.trace_code='B1'
      WHERE e.site_code='L1' AND e.source_event_id IN ('mk-B4','mk-B5');\n`;
  const gone = (...codes) => scrap.replace("('F8','ML')", `('${codes.join("','")}')`);
  assert.deepEqual(strays(made + gone('B1')), ['ALERT|SERIAL_WITHOUT_LOT|1|B1']);
  assert.deepEqual(strays(made + gone('B4')), ['ALERT|SERIAL_WITHOUT_LOT|1|B1']);
  assert.deepEqual(strays(made + gone('B1') + sent.replace("trace_code='B1'", "trace_code='B4'")), ['ALERT|SERIAL_WITHOUT_LOT|1|B1; in 1 shipment, SL-9 to CUST-9']);
  assert.deepEqual(strays(made + gone('B4', 'B5')), []);
  checks.push('lite.10_scrapped_items_are_not_in_the_plant');
}

module.exports = { verifyFull, verifyLite };
