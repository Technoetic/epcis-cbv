-- ==============================================================================
-- [PG 17 Full Kit 04] ALCOA+ / 21 CFR Part 11 Tamper-Evident SHA-256 Audit Ledger
-- Hardened:
--   - Safe SECURITY DEFINER search_path = pg_catalog, pg_temp (built-in sha256())
--   - REVOKE EXECUTE FROM PUBLIC prevents temp-table trigger injection by app roles
--   - Strict append-only BEFORE UPDATE / DELETE / TRUNCATE triggers
-- Note: For full protection against rogue superusers, periodically export
--       audit.chain_heads hashes to external WORM storage or RFC 3161 TSA.
--       The same holds for the table owner trace_owner and for every role that
--       can act as it: they can disable these triggers.
-- Shared by the installation and the migrations. Re-runnable.
-- ==============================================================================

SET ROLE trace_owner;

CREATE TABLE IF NOT EXISTS audit.trace_events (
    audit_id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    plant_id        SMALLINT NOT NULL,
    stream_key      VARCHAR(64) NOT NULL,
    chain_seq       BIGINT NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    db_user         TEXT NOT NULL DEFAULT session_user,
    app_user_id     TEXT NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.user_id', true), ''), 'SYSTEM'),
    reason_text     TEXT NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.change_reason', true), ''), 'SYSTEM_OP'),
    table_name      TEXT NOT NULL,
    entity_id       TEXT NOT NULL,
    action_type     CHAR(1) NOT NULL CHECK (action_type IN ('I','U','D')),
    before_data     JSONB,
    after_data      JSONB,
    prev_hash       CHAR(64) NOT NULL,
    row_hash        CHAR(64) NOT NULL,
    UNIQUE (plant_id, stream_key, chain_seq)
);

-- Which rule produced row_hash. Version 1 joined the fields with '|' and wrote
-- nothing for an absent before or after, so 'a|b' + 'c' and 'a' + 'b|c' gave one
-- hash. Version 2 hashes a JSON array, where every field has its own quotes and
-- an absent one is null. Rows written before 0.18 keep their hash and version 1.
ALTER TABLE audit.trace_events
    ADD COLUMN IF NOT EXISTS hash_version SMALLINT NOT NULL DEFAULT 1 CHECK (hash_version IN (1, 2));
ALTER TABLE audit.trace_events ALTER COLUMN hash_version DROP DEFAULT;

CREATE TABLE IF NOT EXISTS audit.chain_heads (
    plant_id        SMALLINT NOT NULL,
    stream_key      VARCHAR(64) NOT NULL,
    last_seq        BIGINT NOT NULL DEFAULT 0,
    last_hash       CHAR(64) NOT NULL DEFAULT repeat('0', 64),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (plant_id, stream_key)
);

CREATE OR REPLACE FUNCTION audit.block_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'ALCOA+ Violation: audit.trace_events is strictly append-only (% blocked)', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_audit_ud ON audit.trace_events;
CREATE TRIGGER trg_block_audit_ud
    BEFORE UPDATE OR DELETE ON audit.trace_events
    FOR EACH ROW EXECUTE FUNCTION audit.block_audit_mutation();

DROP TRIGGER IF EXISTS trg_block_audit_trunc ON audit.trace_events;
CREATE TRIGGER trg_block_audit_trunc
    BEFORE TRUNCATE ON audit.trace_events
    FOR EACH STATEMENT EXECUTE FUNCTION audit.block_audit_mutation();

-- One chain per plant and table. A trigger argument names the table when it is
-- partitioned: TG_TABLE_NAME would be the partition, with a chain per month.
CREATE OR REPLACE FUNCTION audit.capture_tamper_evident_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_plant_id   SMALLINT;
    v_stream_key VARCHAR(64) := COALESCE(TG_ARGV[0], TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME);
    v_entity_id  TEXT;
    v_before     JSONB;
    v_after      JSONB;
    v_row        JSONB;
    v_prev_seq   BIGINT;
    v_prev_hash  CHAR(64);
    v_next_seq   BIGINT;
    v_now        TIMESTAMPTZ := now();
    v_action     TEXT := substr(TG_OP, 1, 1);
    v_app_user   TEXT := COALESCE(NULLIF(current_setting('app.user_id', true), ''), 'SYSTEM');
    v_reason     TEXT := COALESCE(NULLIF(current_setting('app.change_reason', true), ''), 'SYSTEM_OP');
    v_canonical  TEXT;
    v_row_hash   CHAR(64);
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_after     := to_jsonb(NEW);
    ELSIF TG_OP = 'UPDATE' THEN
        v_before    := to_jsonb(OLD);
        v_after     := to_jsonb(NEW);
        IF v_before = v_after THEN RETURN NEW; END IF;
    ELSE
        v_before    := to_jsonb(OLD);
    END IF;
    v_row       := COALESCE(v_after, v_before);
    v_plant_id  := (v_row->>'plant_id')::smallint;
    v_entity_id := CASE v_stream_key
        WHEN 'mes.shipment_units' THEN concat_ws('/', v_row->>'shipment_id', v_row->>'unit_id')
        WHEN 'mes.shipment_lots'  THEN concat_ws('/', v_row->>'shipment_id', v_row->>'lot_id', v_row->>'handling_unit_no')
        WHEN 'trace.epcis_events'    THEN v_row->>'event_id'
        WHEN 'trace.epcis_materials' THEN concat_ws('/', v_row->>'node_id', v_row->>'side', v_row->>'epc')
        ELSE COALESCE(v_row->>'edge_id', v_row->>'hold_id', v_row->>'meas_id', v_row->>'exec_id',
                      v_row->>'unit_id', v_row->>'lot_id', v_row->>'shipment_id', 'UNKNOWN') END;

    INSERT INTO audit.chain_heads (plant_id, stream_key)
    VALUES (v_plant_id, v_stream_key)
    ON CONFLICT (plant_id, stream_key) DO NOTHING;

    -- The next change of this table in this plant waits here until this
    -- transaction ends. Without the wait two rows could follow the same one.
    SELECT last_seq, last_hash INTO v_prev_seq, v_prev_hash
    FROM audit.chain_heads
    WHERE plant_id = v_plant_id AND stream_key = v_stream_key
    FOR UPDATE;

    v_next_seq := v_prev_seq + 1;

    -- Hash version 2. q06_audit_integrity_verify.sql repeats this expression.
    v_canonical := jsonb_build_array(
        2, v_plant_id, v_stream_key, v_next_seq,
        to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        session_user::text, v_app_user, v_reason, v_stream_key, v_entity_id, v_action,
        v_before, v_after, v_prev_hash::text
    )::text;

    v_row_hash := encode(sha256(convert_to(v_canonical, 'UTF8')), 'hex');

    INSERT INTO audit.trace_events (
        plant_id, stream_key, chain_seq, occurred_at, db_user, app_user_id, reason_text, table_name,
        entity_id, action_type, before_data, after_data, prev_hash, row_hash, hash_version
    ) VALUES (
        v_plant_id, v_stream_key, v_next_seq, v_now, session_user, v_app_user, v_reason, v_stream_key,
        v_entity_id, v_action, v_before, v_after, v_prev_hash, v_row_hash, 2
    );

    UPDATE audit.chain_heads
    SET last_seq = v_next_seq, last_hash = v_row_hash, updated_at = v_now
    WHERE plant_id = v_plant_id AND stream_key = v_stream_key;

    RETURN COALESCE(NEW, OLD);
END;
$$;

-- Hardening: prevent app roles from attaching audit triggers onto their own pg_temp tables
REVOKE EXECUTE ON FUNCTION audit.capture_tamper_evident_change() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION audit.block_audit_mutation() FROM PUBLIC;

-- ------------------------------------------------------------------------------
-- What is recorded (the full list is in docs/upgrade-0.2.md)
--   every insert, update and delete: holds, shipments, shipped units, shipped lots
--   every update and delete:         genealogy links, executions, measurements,
--                                    EPCIS events and their materials. The update
--                                    that an error declaration makes takes a whole
--                                    transformation out of every trace.
--   updates of a fact and deletes:   lots and units, except for running counters
-- Not recorded: the first insert of lots, units, links, executions, measurements
-- and EPCIS events (the row itself says when it was made), master data, and
-- TRUNCATE, which only the table owner may run.
-- ------------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_audit_quality_holds ON trace.quality_holds;
CREATE TRIGGER trg_audit_quality_holds
    AFTER INSERT OR UPDATE OR DELETE ON trace.quality_holds
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

-- Who received what.
DROP TRIGGER IF EXISTS trg_audit_shipments ON mes.shipments;
CREATE TRIGGER trg_audit_shipments
    AFTER INSERT OR UPDATE OR DELETE ON mes.shipments
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_shipment_units ON mes.shipment_units;
CREATE TRIGGER trg_audit_shipment_units
    AFTER INSERT OR UPDATE OR DELETE ON mes.shipment_units
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_shipment_lots ON mes.shipment_lots;
CREATE TRIGGER trg_audit_shipment_lots
    AFTER INSERT OR UPDATE OR DELETE ON mes.shipment_lots
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_genealogy_rework ON trace.unit_genealogy;
CREATE TRIGGER trg_audit_genealogy_rework
    AFTER UPDATE OR DELETE ON trace.unit_genealogy
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_executions ON trace.operation_executions;
CREATE TRIGGER trg_audit_executions
    AFTER UPDATE OR DELETE ON trace.operation_executions
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change('trace.operation_executions');

DROP TRIGGER IF EXISTS trg_audit_measurements ON trace.test_measurements;
CREATE TRIGGER trg_audit_measurements
    AFTER UPDATE OR DELETE ON trace.test_measurements
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change('trace.test_measurements');

-- Who declared an event wrong, when and why (app.user_id, app.change_reason).
DROP TRIGGER IF EXISTS trg_audit_epcis_events ON trace.epcis_events;
CREATE TRIGGER trg_audit_epcis_events
    AFTER UPDATE OR DELETE ON trace.epcis_events
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

DROP TRIGGER IF EXISTS trg_audit_epcis_materials ON trace.epcis_materials;
CREATE TRIGGER trg_audit_epcis_materials
    AFTER UPDATE OR DELETE ON trace.epcis_materials
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

-- Everything about a lot except its stock: supplier number, parent lot, amount
-- received, dates and quality status. The comparison excludes columns instead of
-- naming them, so a column that you add later is recorded too.
DROP TRIGGER IF EXISTS trg_audit_lots_qc ON mes.material_lots;
CREATE TRIGGER trg_audit_lots_qc
    AFTER UPDATE ON mes.material_lots
    FOR EACH ROW
    WHEN (to_jsonb(OLD) - 'remaining_qty' IS DISTINCT FROM to_jsonb(NEW) - 'remaining_qty')
    EXECUTE FUNCTION audit.capture_tamper_evident_change();
DROP TRIGGER IF EXISTS trg_audit_lots_delete ON mes.material_lots;
CREATE TRIGGER trg_audit_lots_delete
    AFTER DELETE ON mes.material_lots
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

-- Everything about a unit except the progress counter that each operation moves.
DROP TRIGGER IF EXISTS trg_audit_units ON mes.serialized_units;
CREATE TRIGGER trg_audit_units
    AFTER UPDATE ON mes.serialized_units
    FOR EACH ROW
    WHEN (to_jsonb(OLD) - ARRAY['last_op_seq','updated_at'] IS DISTINCT FROM to_jsonb(NEW) - ARRAY['last_op_seq','updated_at'])
    EXECUTE FUNCTION audit.capture_tamper_evident_change();
DROP TRIGGER IF EXISTS trg_audit_units_delete ON mes.serialized_units;
CREATE TRIGGER trg_audit_units_delete
    AFTER DELETE ON mes.serialized_units
    FOR EACH ROW EXECUTE FUNCTION audit.capture_tamper_evident_change();

RESET ROLE;
