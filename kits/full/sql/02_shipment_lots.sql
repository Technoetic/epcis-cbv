-- ==============================================================================
-- [PG 17 Full Kit 02] Shipped lot amounts, amounts that are numbers, and links that
-- stay inside one plant
-- Shared by the installation and the migrations. Re-runnable.
--
-- mes.shipment_units says which serial went to which customer. Goods without a
-- serial leave as an amount of a lot: mes.shipment_lots holds those. One lot may
-- go to many customers, and one shipment may carry a lot in several handling
-- units. A line is never edited into a different lot or customer without a
-- trace: 04_audit_ledger.sql records every insert, update and delete.
-- ==============================================================================

SET ROLE trace_owner;

-- A foreign key on the ID alone accepts a unit of another plant. Every trace
-- compares the plant, so such a link was stored and then silently missing.
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipments_plant_id ON mes.shipments (plant_id, shipment_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_units_plant_id     ON mes.serialized_units (plant_id, unit_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_lots_plant_id      ON mes.material_lots (plant_id, lot_id);

CREATE TABLE IF NOT EXISTS mes.shipment_lots (
    shipment_id         UUID NOT NULL,
    lot_id              UUID NOT NULL,
    plant_id            SMALLINT NOT NULL REFERENCES master.plants(plant_id),
    shipped_qty         NUMERIC(14,4) NOT NULL CHECK (shipped_qty > 0 AND shipped_qty <> 'NaN'),
    uom                 VARCHAR(12) NOT NULL CHECK (uom <> ''),
    -- Empty when the lot was not packed into a numbered box or pallet.
    handling_unit_no    VARCHAR(32) NOT NULL DEFAULT '',
    packed_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    recorded_by         TEXT NOT NULL DEFAULT COALESCE(NULLIF(current_setting('app.user_id', true), ''), session_user),
    PRIMARY KEY (shipment_id, lot_id, handling_unit_no),
    CONSTRAINT fk_shiplots_shipment_plant FOREIGN KEY (plant_id, shipment_id) REFERENCES mes.shipments (plant_id, shipment_id),
    CONSTRAINT fk_shiplots_lot_plant      FOREIGN KEY (plant_id, lot_id)      REFERENCES mes.material_lots (plant_id, lot_id)
);
CREATE INDEX IF NOT EXISTS idx_shiplots_lot ON mes.shipment_lots (lot_id) INCLUDE (shipment_id, shipped_qty, uom);

-- A recall asks for serials of an item that have no lot. idx_units_plant_lot holds the others.
CREATE INDEX IF NOT EXISTS idx_units_without_lot ON mes.serialized_units (plant_id, item_id) WHERE lot_id IS NULL;

RESET ROLE;

-- NaN is above every number for PostgreSQL, so a check like "remaining_qty >= 0" lets
-- it in, and a stock of NaN looks as if nothing was ever used. New rows are refused
-- from now on. If old rows hold NaN they are kept and reported, and the constraint
-- stays NOT VALID until somebody has corrected them.
DO $amounts$
DECLARE
    r     record;
    v_bad bigint;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('mes.material_lots',    'ck_lots_received_qty_number',  'received_qty'),
        ('mes.material_lots',    'ck_lots_remaining_qty_number', 'remaining_qty'),
        ('trace.unit_genealogy', 'ck_gen_consumed_qty_number',   'consumed_qty')
    ) AS v(tbl, con, col)
    LOOP
        IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = r.tbl::regclass AND conname = r.con AND convalidated) THEN
            CONTINUE;
        END IF;
        IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = r.tbl::regclass AND conname = r.con) THEN
            EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (%I <> ''NaN'') NOT VALID', r.tbl, r.con, r.col);
        END IF;
        EXECUTE format('SELECT count(*) FROM %s t WHERE t.%I = ''NaN''', r.tbl, r.col) INTO v_bad;
        IF v_bad = 0 THEN
            EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.con);
        ELSE
            RAISE WARNING '% row(s) of % hold NaN in %. They are kept, but nothing can be calculated from them',
                v_bad, r.tbl, r.col
                USING HINT = format('Such a row accepts no change before its amount is corrected. List them with: SELECT * FROM %s WHERE %I = ''NaN''; correct them, then: ALTER TABLE %s VALIDATE CONSTRAINT %I;',
                                    r.tbl, r.col, r.tbl, r.con);
        END IF;
    END LOOP;
END $amounts$;

-- Add the plant to the keys of the older tables. New rows are checked from now on. If
-- old rows break it they are kept and reported, never deleted, and the
-- constraint stays NOT VALID until somebody has corrected them.
-- This part runs as the installer: under FORCE ROW LEVEL SECURITY trace_owner
-- would see no rows here and call every table clean.
DO $plants$
DECLARE
    r     record;
    v_bad bigint;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        ('trace.unit_genealogy',  'fk_gen_parent_plant',        'parent_unit_id', 'mes.serialized_units', 'unit_id'),
        ('trace.unit_genealogy',  'fk_gen_child_unit_plant',    'child_unit_id',  'mes.serialized_units', 'unit_id'),
        ('trace.unit_genealogy',  'fk_gen_child_lot_plant',     'child_lot_id',   'mes.material_lots',    'lot_id'),
        ('mes.serialized_units',  'fk_units_lot_plant',         'lot_id',         'mes.material_lots',    'lot_id'),
        ('mes.material_lots',     'fk_lots_parent_plant',       'parent_lot_id',  'mes.material_lots',    'lot_id'),
        ('mes.shipment_units',    'fk_shipunits_shipment_plant','shipment_id',    'mes.shipments',        'shipment_id'),
        ('mes.shipment_units',    'fk_shipunits_unit_plant',    'unit_id',        'mes.serialized_units', 'unit_id')
    ) AS v(tbl, con, col, ref, refcol)
    LOOP
        IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = r.tbl::regclass AND conname = r.con AND convalidated) THEN
            CONTINUE;
        END IF;
        IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = r.tbl::regclass AND conname = r.con) THEN
            EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (plant_id, %I) REFERENCES %s (plant_id, %I) NOT VALID',
                           r.tbl, r.con, r.col, r.ref, r.refcol);
        END IF;
        EXECUTE format('SELECT count(*) FROM %s t JOIN %s x ON x.%I = t.%I WHERE x.plant_id <> t.plant_id',
                       r.tbl, r.ref, r.refcol, r.col) INTO v_bad;
        IF v_bad = 0 THEN
            EXECUTE format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.con);
        ELSE
            RAISE WARNING '% row(s) of % point to another plant through %. They are kept, but no trace follows them',
                v_bad, r.tbl, r.col
                USING HINT = format('List them with: SELECT * FROM trace.cross_plant_links; correct them, then: ALTER TABLE %s VALIDATE CONSTRAINT %I;', r.tbl, r.con);
        END IF;
    END LOOP;
END $plants$;
