-- ==============================================================================
-- [PG 17 Full Kit 03] Recall answers on top of 03_flow.sql
-- What a source lot reached and who received it, what that answer could not see,
-- the backward trace that visits each thing once, and the choice of the part to
-- remove in a rework.
-- Everything here runs with the rights and the plant scope of the caller, except
-- trace.links_in_other_plants(), which counts and shows nothing.
-- Shared by the installation and the migrations. Re-runnable.
-- ==============================================================================

SET ROLE trace_owner;

-- Links into another plant. The foreign keys of 02_shipment_lots.sql refuse new
-- ones, so a table is only searched while its constraint is still NOT VALID.
-- from_type/from_id name the item of this plant where a trace stops short.
CREATE OR REPLACE VIEW trace.cross_plant_links WITH (security_invoker = true) AS
SELECT g.plant_id, 'trace.unit_genealogy'::text AS table_name, g.edge_id::text AS row_key,
       'child_unit_id'::text AS column_name, g.child_unit_id AS foreign_id,
       'U'::text AS from_type, g.parent_unit_id AS from_id
FROM trace.unit_genealogy g
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'trace.unit_genealogy'::regclass
              AND c.conname = 'fk_gen_child_unit_plant' AND NOT c.convalidated)
  AND g.child_unit_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM mes.serialized_units u WHERE u.plant_id = g.plant_id AND u.unit_id = g.child_unit_id)
UNION ALL
SELECT g.plant_id, 'trace.unit_genealogy', g.edge_id::text, 'child_lot_id', g.child_lot_id, 'U', g.parent_unit_id
FROM trace.unit_genealogy g
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'trace.unit_genealogy'::regclass
              AND c.conname = 'fk_gen_child_lot_plant' AND NOT c.convalidated)
  AND g.child_lot_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM mes.material_lots l WHERE l.plant_id = g.plant_id AND l.lot_id = g.child_lot_id)
UNION ALL
SELECT g.plant_id, 'trace.unit_genealogy', g.edge_id::text, 'parent_unit_id', g.parent_unit_id,
       CASE WHEN g.child_unit_id IS NULL THEN 'L' ELSE 'U' END, coalesce(g.child_unit_id, g.child_lot_id)
FROM trace.unit_genealogy g
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'trace.unit_genealogy'::regclass
              AND c.conname = 'fk_gen_parent_plant' AND NOT c.convalidated)
  AND NOT EXISTS (SELECT FROM mes.serialized_units u WHERE u.plant_id = g.plant_id AND u.unit_id = g.parent_unit_id)
UNION ALL
SELECT u.plant_id, 'mes.serialized_units', u.unit_id::text, 'lot_id', u.lot_id, 'U', u.unit_id
FROM mes.serialized_units u
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'mes.serialized_units'::regclass
              AND c.conname = 'fk_units_lot_plant' AND NOT c.convalidated)
  AND u.lot_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM mes.material_lots l WHERE l.plant_id = u.plant_id AND l.lot_id = u.lot_id)
UNION ALL
SELECT m.plant_id, 'mes.material_lots', m.lot_id::text, 'parent_lot_id', m.parent_lot_id, 'L', m.lot_id
FROM mes.material_lots m
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'mes.material_lots'::regclass
              AND c.conname = 'fk_lots_parent_plant' AND NOT c.convalidated)
  AND m.parent_lot_id IS NOT NULL
  AND NOT EXISTS (SELECT FROM mes.material_lots l WHERE l.plant_id = m.plant_id AND l.lot_id = m.parent_lot_id)
UNION ALL
SELECT su.plant_id, 'mes.shipment_units', su.shipment_id::text || '/' || su.unit_id::text, 'shipment_id',
       su.shipment_id, 'U', su.unit_id
FROM mes.shipment_units su
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'mes.shipment_units'::regclass
              AND c.conname = 'fk_shipunits_shipment_plant' AND NOT c.convalidated)
  AND NOT EXISTS (SELECT FROM mes.shipments s WHERE s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id)
UNION ALL
SELECT su.plant_id, 'mes.shipment_units', su.shipment_id::text || '/' || su.unit_id::text, 'unit_id',
       su.unit_id, 'S', su.shipment_id
FROM mes.shipment_units su
WHERE EXISTS (SELECT FROM pg_constraint c WHERE c.conrelid = 'mes.shipment_units'::regclass
              AND c.conname = 'fk_shipunits_unit_plant' AND NOT c.convalidated)
  AND NOT EXISTS (SELECT FROM mes.serialized_units u WHERE u.plant_id = su.plant_id AND u.unit_id = su.unit_id);

-- The other half of that view. A lot of this plant that another plant built into
-- its own goods has its link stored there, where row level security hides it from
-- this plant. This function runs as trace_ri_guard, which may read the columns of
-- the links and nothing else. The caller names items of the plant of the session
-- and gets one number for each: no name, number or ID of the other plant.
GRANT USAGE ON SCHEMA mes TO trace_ri_guard;
GRANT SELECT (plant_id, parent_unit_id, child_unit_id, child_lot_id) ON trace.unit_genealogy TO trace_ri_guard;
GRANT SELECT (plant_id, unit_id, lot_id) ON mes.serialized_units TO trace_ri_guard;
GRANT SELECT (plant_id, lot_id, parent_lot_id) ON mes.material_lots TO trace_ri_guard;
GRANT SELECT (plant_id, unit_id) ON mes.shipment_units TO trace_ri_guard;
GRANT USAGE, CREATE ON SCHEMA trace TO trace_ri_guard;
SET ROLE trace_ri_guard;

CREATE OR REPLACE FUNCTION trace.links_in_other_plants(
    p_plant int, p_types text[], p_ids uuid[], p_way text DEFAULT 'forward'
) RETURNS TABLE (node_type text, node_id uuid, links bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_closed text[];
BEGIN
    -- A login that sees every plant anyway may ask for any of them.
    IF p_plant IS DISTINCT FROM nullif(current_setting('app.plant_id', true), '')::int
       AND NOT (SELECT r.rolsuper OR r.rolbypassrls OR pg_has_role(r.oid, 'trace_owner', 'MEMBER')
                FROM pg_roles r WHERE r.rolname = session_user) THEN
        RAISE EXCEPTION 'Recall plant scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF p_way IS NULL OR p_way NOT IN ('forward','backward') THEN
        RAISE EXCEPTION 'Use forward or backward' USING ERRCODE = '22023';
    END IF;
    -- A validated key has looked at every row already.
    SELECT array_agg(c.conname::text) INTO v_closed FROM pg_constraint c
    WHERE c.convalidated AND c.contype = 'f'
      AND c.conrelid IN ('trace.unit_genealogy'::regclass, 'mes.serialized_units'::regclass,
                         'mes.material_lots'::regclass, 'mes.shipment_units'::regclass);
    v_closed := coalesce(v_closed, '{}');
    RETURN QUERY
    WITH own AS MATERIALIZED (
        SELECT DISTINCT n.kind, n.id FROM unnest(p_types, p_ids) AS n(kind, id)
        WHERE (n.kind = 'U' AND EXISTS (SELECT FROM mes.serialized_units u WHERE u.plant_id = p_plant AND u.unit_id = n.id))
           OR (n.kind = 'L' AND EXISTS (SELECT FROM mes.material_lots l WHERE l.plant_id = p_plant AND l.lot_id = n.id))
    ), filed AS (
        SELECT o.kind, o.id FROM own o JOIN trace.unit_genealogy g ON g.child_unit_id = o.id AND g.plant_id <> p_plant
        WHERE p_way = 'forward' AND o.kind = 'U' AND 'fk_gen_child_unit_plant' <> ALL (v_closed)
        UNION ALL
        SELECT o.kind, o.id FROM own o JOIN trace.unit_genealogy g ON g.child_lot_id = o.id AND g.plant_id <> p_plant
        WHERE p_way = 'forward' AND o.kind = 'L' AND 'fk_gen_child_lot_plant' <> ALL (v_closed)
        UNION ALL
        SELECT o.kind, o.id FROM own o JOIN mes.serialized_units u ON u.lot_id = o.id AND u.plant_id <> p_plant
        WHERE p_way = 'forward' AND o.kind = 'L' AND 'fk_units_lot_plant' <> ALL (v_closed)
        UNION ALL
        SELECT o.kind, o.id FROM own o JOIN mes.material_lots l ON l.parent_lot_id = o.id AND l.plant_id <> p_plant
        WHERE p_way = 'forward' AND o.kind = 'L' AND 'fk_lots_parent_plant' <> ALL (v_closed)
        UNION ALL
        SELECT o.kind, o.id FROM own o JOIN mes.shipment_units s ON s.unit_id = o.id AND s.plant_id <> p_plant
        WHERE p_way = 'forward' AND o.kind = 'U' AND 'fk_shipunits_unit_plant' <> ALL (v_closed)
        UNION ALL
        -- Backwards: a part that another plant booked into a unit of this one.
        SELECT o.kind, o.id FROM own o JOIN trace.unit_genealogy g ON g.parent_unit_id = o.id AND g.plant_id <> p_plant
        WHERE p_way = 'backward' AND o.kind = 'U' AND 'fk_gen_parent_plant' <> ALL (v_closed)
    )
    SELECT f.kind, f.id, count(*) FROM filed f GROUP BY f.kind, f.id;
END;
$$;
REVOKE EXECUTE ON FUNCTION trace.links_in_other_plants(int, text[], uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trace.links_in_other_plants(int, text[], uuid[], text) TO trace_owner, mes_app_rw, qa_recall_ro;

SET ROLE trace_owner;
REVOKE CREATE ON SCHEMA trace FROM trace_ri_guard;

-- Everything a source lot ever reached, one row per thing and never per path.
-- reached_by names every kind of link that leads to it from another reached
-- item. A lot is as much an answer as a serial: it may have been shipped.
CREATE OR REPLACE FUNCTION trace.recall_items(p_plant int, p_root uuid)
RETURNS TABLE (node_type text, node_id uuid, item_kind text, item_no text, item_code text,
               item_type text, item_status text, reached_by text, still_present boolean)
LANGUAGE sql STABLE AS $$
    WITH reached AS MATERIALIZED (
        SELECT n.node_type, n.node_id FROM trace.recall_nodes(p_plant, p_root) n
    ), present AS MATERIALIZED (
        SELECT n.node_type, n.node_id FROM trace.recall_nodes(p_plant, p_root, 'current') n
    ), arrivals AS MATERIALIZED (
        SELECT f.dst_type, f.dst_id, string_agg(DISTINCT CASE
                   WHEN f.src_type = 'X' THEN 'TRANSFORMED'
                   WHEN f.state = 'PERMANENT' AND f.dst_type = 'L' THEN 'LOT_SPLIT'
                   WHEN f.state = 'PERMANENT' THEN 'SERIAL_OF_LOT'
                   ELSE f.state END, '+') AS how
        FROM reached s
        JOIN trace.flow_edges f ON f.plant_id = p_plant AND f.src_type = s.node_type AND f.src_id = s.node_id
        WHERE f.dst_type <> 'X'
        GROUP BY f.dst_type, f.dst_id
    )
    SELECT n.node_type, n.node_id,
           CASE WHEN n.node_type = 'U' AND i.item_type = 'FG' THEN 'FINISHED_UNIT'
                WHEN n.node_type = 'U' THEN 'INTERMEDIATE_UNIT'
                WHEN i.item_type = 'FG' THEN 'FINISHED_LOT'
                WHEN i.item_type = 'SEMI' THEN 'INTERMEDIATE_LOT'
                ELSE 'MATERIAL_LOT' END,
           coalesce(u.serial_no, l.lot_no)::text, i.item_code::text, i.item_type::text,
           coalesce(u.unit_status, l.qc_status)::text,
           CASE WHEN n.node_type = 'L' AND n.node_id = p_root THEN 'SOURCE_LOT' ELSE a.how END,
           p.node_id IS NOT NULL
    FROM reached n
    LEFT JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id AND u.plant_id = p_plant
    LEFT JOIN mes.material_lots l ON n.node_type = 'L' AND l.lot_id = n.node_id AND l.plant_id = p_plant
    JOIN master.items i ON i.item_id = coalesce(u.item_id, l.item_id)
    LEFT JOIN arrivals a ON a.dst_type = n.node_type AND a.dst_id = n.node_id
    LEFT JOIN present p ON p.node_type = n.node_type AND p.node_id = n.node_id
$$;

-- Every shipment line of a reached item. A serial is one piece; a lot line
-- keeps the amount and unit that were recorded. Amounts are never converted.
CREATE OR REPLACE FUNCTION trace.recall_shipments(p_plant int, p_root uuid)
RETURNS TABLE (node_type text, node_id uuid, item_kind text, item_no text, item_code text, reached_by text,
               shipment_id uuid, shipment_no text, customer_code text, customer_name text, ship_to_code text,
               shipped_at timestamptz, shipped_qty numeric, uom text)
LANGUAGE sql STABLE AS $$
    WITH items AS MATERIALIZED (SELECT * FROM trace.recall_items(p_plant, p_root)),
    lines AS (
        SELECT 'U'::text AS kind, su.unit_id AS id, su.shipment_id, 1::numeric AS qty, 'EA'::text AS uom
        FROM mes.shipment_units su
        WHERE su.plant_id = p_plant AND su.unit_id IN (SELECT i.node_id FROM items i WHERE i.node_type = 'U')
        UNION ALL
        SELECT 'L', sl.lot_id, sl.shipment_id, sum(sl.shipped_qty), sl.uom::text
        FROM mes.shipment_lots sl
        WHERE sl.plant_id = p_plant AND sl.lot_id IN (SELECT i.node_id FROM items i WHERE i.node_type = 'L')
        GROUP BY sl.lot_id, sl.shipment_id, sl.uom
    )
    SELECT i.node_type, i.node_id, i.item_kind, i.item_no, i.item_code, i.reached_by,
           s.shipment_id, s.shipment_no::text, s.customer_code::text, s.customer_name, s.ship_to_code::text,
           s.shipped_at, d.qty, d.uom
    FROM lines d
    JOIN items i ON i.node_type = d.kind AND i.node_id = d.id
    JOIN mes.shipments s ON s.plant_id = p_plant AND s.shipment_id = d.shipment_id
$$;

-- ------------------------------------------------------------------------------
-- Goods that left as an amount of their lot. A serial without a shipment line of
-- its own may be gone all the same: somebody shipped its lot, or a part of it.
-- ------------------------------------------------------------------------------

-- One name per unit of measure: EPCIS writes KGM and H87 where a plant writes KG
-- and EA. Other names of the same unit only, never a conversion.
CREATE OR REPLACE FUNCTION trace.uom_name(p_uom text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE upper(btrim(p_uom))
        WHEN 'KGM' THEN 'KG' WHEN 'GRM' THEN 'G' WHEN 'LTR' THEN 'L' WHEN 'MTR' THEN 'M'
        WHEN 'H87' THEN 'EA' WHEN 'C62' THEN 'EA' WHEN 'PCE' THEN 'EA' WHEN 'PCS' THEN 'EA'
        ELSE upper(btrim(p_uom)) END
$$;

-- Five examples are enough to start with. The count beside them is exact.
CREATE OR REPLACE FUNCTION trace.first_five(p_list text[]) RETURNS text
LANGUAGE sql STABLE AS $$
    SELECT array_to_string(p_list[1:5], ', ') || CASE WHEN cardinality(p_list) > 5 THEN ', ...' ELSE '' END
$$;

-- What the records of the unit itself say: in this plant and in no other unit.
-- This applies to a finished good that is mounted into another product, too.
CREATE OR REPLACE FUNCTION trace.unit_at_hand(
    p_plant int, p_unit uuid, p_status text, p_shipped_at timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_status <> 'SCRAPPED'
       AND NOT trace.shipment_recorded(p_plant, p_unit, p_status, p_shipped_at)
       AND NOT EXISTS (
           SELECT 1 FROM trace.flow_edges f
           WHERE f.plant_id = p_plant AND f.src_type = 'U' AND f.src_id = p_unit
             AND trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL)
       )
$$;

-- The amount of a lot in each shipment, in the unit of the lot. Pieces with a
-- line of their own in the same shipment are the same goods written twice, so
-- they are taken off. other_uom: a line in a unit that cannot be compared.
CREATE OR REPLACE FUNCTION trace.loose_lot_lines(p_plant int, p_lots uuid[])
RETURNS TABLE (lot_id uuid, shipment_id uuid, loose numeric, other_uom boolean)
LANGUAGE sql STABLE AS $$
    SELECT d.lot_id, d.shipment_id,
           greatest(coalesce(d.qty, 0) - CASE WHEN d.uom = 'EA' THEN (
               SELECT count(*) FROM mes.shipment_units su
               JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.unit_id = su.unit_id
               WHERE su.plant_id = p_plant AND su.shipment_id = d.shipment_id
                 AND u.lot_id = d.lot_id AND u.item_id = d.item_id) ELSE 0 END, 0),
           d.other_uom
    FROM (
        SELECT l.lot_id, l.item_id, trace.uom_name(l.uom) AS uom, sl.shipment_id,
               sum(sl.shipped_qty) FILTER (WHERE trace.uom_name(sl.uom) = trace.uom_name(l.uom)) AS qty,
               bool_or(trace.uom_name(sl.uom) <> trace.uom_name(l.uom)) AS other_uom
        FROM (SELECT DISTINCT n.id FROM unnest(p_lots) AS n(id)) n
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = n.id
        JOIN mes.shipment_lots sl ON sl.plant_id = p_plant AND sl.lot_id = l.lot_id
        GROUP BY l.lot_id, l.item_id, l.uom, sl.shipment_id
    ) d
$$;

-- Pieces that were split from a lot into lots of their own while nobody wrote which
-- serials went with them. Those serials are still on this lot.
CREATE OR REPLACE FUNCTION trace.split_without_serials(p_plant int, p_lot uuid) RETURNS numeric
LANGUAGE sql STABLE AS $$
    SELECT coalesce(sum(greatest(c.received_qty - (
               SELECT count(*) FROM mes.serialized_units u
               WHERE u.plant_id = p_plant AND u.lot_id = c.lot_id AND u.item_id = c.item_id), 0)), 0)
    FROM mes.material_lots l
    JOIN mes.material_lots c ON c.plant_id = p_plant AND c.parent_lot_id = l.lot_id AND c.item_id = l.item_id
    WHERE l.plant_id = p_plant AND l.lot_id = p_lot AND trace.uom_name(c.uom) = trace.uom_name(l.uom)
$$;

-- Lots of which an amount left.
-- loose: no serial accounts for some of it. A serial that is marked as shipped and
-- has no line is one of the pieces in an amount, unless the stock is lower than the
-- number of serials here: then others were in it. amount: the pieces that no
-- marked serial accounts for.
-- whole: the amounts and the serials whose own records say where they are make up
-- all of the lot and its stock is 0, so none of it can be here. With stock left,
-- goods came back, or nobody books the stock: then nobody can tell.
-- numbered: every piece has a serial in this lot, so no other unit is in it.
-- more: more left than the stock went down by. Pieces came back, or pieces of a
-- lot split from this one left under this number. A serial that came back is not
-- one of them: its line and its status say so.
-- beyond: more left than there was after the splits, so some were of such a lot.
CREATE OR REPLACE FUNCTION trace.lot_departures(p_plant int, p_lots uuid[])
RETURNS TABLE (lot_id uuid, lot_no text, loose boolean, amount numeric, whole boolean, numbered boolean,
               more boolean, beyond boolean, shipment_nos text[], recipients text)
LANGUAGE sql STABLE AS $$
    WITH loose AS MATERIALIZED (
        SELECT x.* FROM trace.loose_lot_lines(p_plant, p_lots) x WHERE x.loose > 0 OR x.other_uom
    ), amounts AS (
        SELECT x.lot_id, sum(x.loose) AS qty, bool_or(x.other_uom) AS other_uom,
               array_agg(s.shipment_no::text ORDER BY s.shipment_no) AS shipment_nos,
               trace.first_five(array_agg(s.shipment_no || ' to ' || s.customer_code ORDER BY s.shipment_no)) AS recipients
        FROM loose x JOIN mes.shipments s ON s.plant_id = p_plant AND s.shipment_id = x.shipment_id
        GROUP BY x.lot_id
    ), pieces AS (
        SELECT l.lot_id, count(*) AS made, count(*) FILTER (WHERE v.marked) AS marked,
               count(*) FILTER (WHERE NOT v.marked AND NOT trace.unit_at_hand(p_plant, u.unit_id, u.unit_status, u.shipped_at)) AS placed,
               count(*) FILTER (WHERE u.unit_status NOT IN ('SHIPPED', 'SCRAPPED')
                                  AND EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = u.unit_id)
                                  AND NOT EXISTS (SELECT FROM trace.flow_edges f WHERE f.plant_id = p_plant AND f.src_type = 'U' AND f.src_id = u.unit_id
                                                  AND trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL))) AS back
        FROM amounts a
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = a.lot_id AND trace.uom_name(l.uom) = 'EA'
        JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.lot_id = l.lot_id AND u.item_id = l.item_id
        CROSS JOIN LATERAL (SELECT (u.unit_status = 'SHIPPED' OR u.shipped_at IS NOT NULL) AND NOT EXISTS (
            SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = u.unit_id) AS marked) v
        GROUP BY l.lot_id
    )
    SELECT l.lot_id, l.lot_no::text,
           a.other_uom OR a.qty > coalesce(p.marked, 0)
               OR coalesce(p.made - p.marked - p.placed > l.remaining_qty + trace.split_without_serials(p_plant, l.lot_id), false),
           greatest(a.qty - coalesce(p.marked, 0), 0),
           a.qty > 0 AND l.remaining_qty = 0 AND v.gone >= v.size,
           coalesce(p.made, 0) >= l.received_qty,
           -- Stock that never went down is not kept. It proves nothing.
           v.gone - coalesce(p.back, 0) + v.split > v.size - CASE WHEN l.remaining_qty < l.received_qty THEN l.remaining_qty ELSE 0 END,
           a.qty + v.split > v.size,
           a.shipment_nos, a.recipients
    FROM amounts a
    JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = a.lot_id
    LEFT JOIN pieces p ON p.lot_id = a.lot_id
    CROSS JOIN LATERAL (
        SELECT greatest(a.qty, coalesce(p.marked, 0)) + coalesce(p.placed, 0) AS gone,
               greatest(l.received_qty, coalesce(p.made, 0)) AS size,
               (SELECT coalesce(sum(c.received_qty), 0) FROM mes.material_lots c
                WHERE c.plant_id = p_plant AND c.parent_lot_id = l.lot_id AND c.item_id = l.item_id
                  AND trace.uom_name(c.uom) = trace.uom_name(l.uom)) AS split
    ) v
$$;

-- Units that are here by their own records although their lot, or a lot split from
-- it, left as an amount. whole: they left with it. Otherwise nobody can tell.
-- A lot that this one was split from counts when more left under its number than
-- it had, or when this lot has fewer pieces in stock than serials here and its own
-- amounts do not explain the difference.
-- Only a lot of the same item counts: a unit made from a lot of material is not
-- in a shipment of that material.
CREATE OR REPLACE FUNCTION trace.unit_departures(p_plant int, p_units uuid[])
RETURNS TABLE (unit_id uuid, serial_no text, lot_id uuid, whole boolean, shipment_nos text[], detail text, lot_ids uuid[])
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE units AS MATERIALIZED (
        SELECT u.unit_id, u.serial_no::text AS serial_no, u.unit_status, u.shipped_at, u.lot_id
        FROM (SELECT DISTINCT n.id FROM unnest(p_units) AS n(id)) n
        JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.unit_id = n.id
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = u.lot_id AND l.item_id = u.item_id
    ), family(lot_id, part_id) AS (
        SELECT DISTINCT u.lot_id, u.lot_id FROM units u
        UNION
        SELECT f.lot_id, c.lot_id FROM family f
        JOIN mes.material_lots p ON p.plant_id = p_plant AND p.lot_id = f.part_id
        JOIN mes.material_lots c ON c.plant_id = p_plant AND c.parent_lot_id = p.lot_id AND c.item_id = p.item_id
    ), above(lot_id, part_id) AS (
        SELECT DISTINCT u.lot_id, u.lot_id FROM units u
        UNION
        SELECT a.lot_id, p.lot_id FROM above a
        JOIN mes.material_lots c ON c.plant_id = p_plant AND c.lot_id = a.part_id
        JOIN mes.material_lots p ON p.plant_id = p_plant AND p.lot_id = c.parent_lot_id AND p.item_id = c.item_id
    ), gone AS MATERIALIZED (
        SELECT d.* FROM trace.lot_departures(p_plant, ARRAY(SELECT f.part_id FROM family f UNION SELECT a.part_id FROM above a)) d
    ), found AS MATERIALIZED (
        SELECT f.lot_id, g.lot_id AS part_id, g.lot_no, g.shipment_nos, g.recipients, g.whole AND f.part_id = f.lot_id AS whole
        FROM family f JOIN gone g ON g.lot_id = f.part_id
        WHERE g.loose AND (f.part_id = f.lot_id OR NOT g.numbered)
        UNION
        SELECT a.lot_id, g.lot_id, g.lot_no, g.shipment_nos, g.recipients, false
        FROM above a JOIN gone g ON g.lot_id = a.part_id AND a.part_id <> a.lot_id
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = a.lot_id
        LEFT JOIN gone own ON own.lot_id = a.lot_id
        WHERE g.beyond OR l.remaining_qty + coalesce(own.amount, 0) + trace.split_without_serials(p_plant, l.lot_id) < (
            SELECT count(*) FROM mes.serialized_units u
            WHERE u.plant_id = p_plant AND u.lot_id = l.lot_id AND u.item_id = l.item_id
              AND trace.unit_at_hand(p_plant, u.unit_id, u.unit_status, u.shipped_at))
    ), lots AS MATERIALIZED (
        SELECT f.lot_id, bool_or(f.whole) AS whole, array_agg(f.part_id) AS lot_ids,
               string_agg('lot ' || f.lot_no || ' (root_lot_id ' || f.part_id || ') in ' || f.recipients, ', '
                          ORDER BY f.lot_no, f.part_id) AS detail,
               ARRAY(SELECT DISTINCT s.no FROM found f2 CROSS JOIN LATERAL unnest(f2.shipment_nos) AS s(no)
                     WHERE f2.lot_id = f.lot_id ORDER BY s.no) AS shipment_nos
        FROM found f GROUP BY f.lot_id
    )
    SELECT u.unit_id, u.serial_no, u.lot_id, l.whole, l.shipment_nos, l.detail, l.lot_ids
    FROM units u JOIN lots l ON l.lot_id = u.lot_id
    WHERE trace.unit_at_hand(p_plant, u.unit_id, u.unit_status, u.shipped_at)
$$;

-- Only top-level units that are still in the plant are eligible for propagated
-- holds. For many units ask trace.unit_departures() once, as q02 and q03 do.
CREATE OR REPLACE FUNCTION trace.in_plant_target(
    p_plant int, p_unit uuid, p_status text, p_shipped_at timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT trace.unit_at_hand(p_plant, p_unit, p_status, p_shipped_at)
       AND NOT EXISTS (SELECT FROM trace.unit_departures(p_plant, ARRAY[p_unit]) d WHERE d.whole)
$$;

-- Lots whose stock went down by more than all records together explain, each in
-- the unit of the lot. missing is the amount without a record. comparable is
-- false when a record in another unit, a product with its own yield or serials
-- still in the plant could be the reason: then nobody can tell from here. A
-- negative amount says that the records explain more than the stock went down by:
-- goods came back, and a use without a record would hide behind them.
CREATE OR REPLACE FUNCTION trace.lot_use_gaps(p_plant int, p_lots uuid[])
RETURNS TABLE (lot_id uuid, missing numeric, uom text, comparable boolean)
LANGUAGE sql STABLE AS $$
    WITH lots AS MATERIALIZED (
        SELECT l.lot_id, l.item_id, l.received_qty, l.remaining_qty, trace.uom_name(l.uom) AS uom, l.uom::text AS written
        FROM (SELECT DISTINCT n.id FROM unnest(p_lots) AS n(id)) n
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = n.id
        WHERE l.remaining_qty < l.received_qty AND l.received_qty <> 'NaN'
    ), direct AS MATERIALIZED (
        -- Mounted, also when it was taken out again: it did not go back into stock.
        SELECT l.lot_id, g.parent_unit_id AS product, g.consumed_qty AS qty, true AS exact
        FROM lots l JOIN trace.unit_genealogy g ON g.plant_id = p_plant AND g.child_lot_id = l.lot_id
        UNION ALL
        -- A split keeps the amount. A product made from the lot has a yield.
        SELECT l.lot_id, c.lot_id, CASE WHEN trace.uom_name(c.uom) = l.uom THEN c.received_qty ELSE 0 END,
               trace.uom_name(c.uom) = l.uom AND c.item_id = l.item_id
        FROM lots l JOIN mes.material_lots c ON c.plant_id = p_plant AND c.parent_lot_id = l.lot_id
    ), inputs AS MATERIALIZED (
        SELECT l.lot_id, m.node_id, CASE WHEN trace.uom_name(m.uom) = l.uom THEN m.quantity ELSE 0 END AS qty,
               trace.uom_name(m.uom) = l.uom AS exact
        FROM lots l
        JOIN trace.epcis_materials m ON m.plant_id = p_plant AND m.lot_id = l.lot_id AND m.side = 'input'
        JOIN trace.epcis_events e ON e.plant_id = p_plant AND e.node_id = m.node_id AND e.declaration IS NULL
    ), outputs AS MATERIALIZED (
        SELECT DISTINCT i.lot_id, i.node_id, coalesce(o.unit_id, o.lot_id) AS product
        FROM inputs i JOIN trace.epcis_materials o ON o.plant_id = p_plant AND o.node_id = i.node_id AND o.side = 'output'
    ), events AS (
        -- A transformation whose product is linked to the lot directly is one use
        -- written twice. Take the larger of the two amounts.
        SELECT i.lot_id, sum(i.qty) FILTER (WHERE NOT v.twice) AS qty, sum(i.qty) FILTER (WHERE v.twice) AS twice,
               bool_and(i.exact OR v.twice) AS exact
        FROM inputs i
        CROSS JOIN LATERAL (SELECT EXISTS (
            SELECT FROM outputs o JOIN direct d ON d.lot_id = o.lot_id AND d.product = o.product
            WHERE o.lot_id = i.lot_id AND o.node_id = i.node_id) AS twice) v
        GROUP BY i.lot_id
    ), linked AS (
        SELECT d.lot_id, sum(d.qty) AS qty, bool_and(d.exact) AS exact,
               sum(d.qty) FILTER (WHERE EXISTS (SELECT FROM outputs o WHERE o.lot_id = d.lot_id AND o.product = d.product)) AS twice
        FROM direct d GROUP BY d.lot_id
    ), shipped AS (
        SELECT x.lot_id, sum(x.loose) AS qty, bool_and(NOT x.other_uom) AS exact
        FROM trace.loose_lot_lines(p_plant, ARRAY(SELECT l.lot_id FROM lots l)) x GROUP BY x.lot_id
    ), serials AS (
        SELECT l.lot_id,
               count(*) FILTER (WHERE s.same AND s.marked) AS marked,
               count(*) FILTER (WHERE s.same AND NOT s.marked AND NOT s.at_hand) AS gone,
               count(*) FILTER (WHERE s.same AND s.at_hand) AS here,
               count(*) FILTER (WHERE NOT s.same) AS made,
               bool_and(l.uom = 'EA' AND s.same) AS exact
        FROM lots l
        JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.lot_id = l.lot_id
        CROSS JOIN LATERAL (SELECT u.item_id = l.item_id AS same,
            (u.unit_status = 'SHIPPED' OR u.shipped_at IS NOT NULL) AND NOT EXISTS (
                SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = u.unit_id) AS marked,
            trace.unit_at_hand(p_plant, u.unit_id, u.unit_status, u.shipped_at) AS at_hand) s
        WHERE NOT EXISTS (SELECT FROM direct d WHERE d.lot_id = l.lot_id AND d.product = u.unit_id)
          AND NOT EXISTS (SELECT FROM outputs o WHERE o.lot_id = l.lot_id AND o.product = u.unit_id)
        GROUP BY l.lot_id
    ), rounding AS (
        -- Thirds of a kilogram do not add up to one. Allow half of the last digit
        -- for each amount with three or four decimals, and nothing for the others.
        SELECT v.lot_id, sum(CASE min_scale(v.qty) WHEN 3 THEN 0.0005 WHEN 4 THEN 0.00005 ELSE 0 END) AS qty
        FROM (
            SELECT d.lot_id, d.qty FROM direct d UNION ALL SELECT i.lot_id, i.qty FROM inputs i
            UNION ALL SELECT l.lot_id, l.received_qty FROM lots l UNION ALL SELECT l.lot_id, l.remaining_qty FROM lots l
            UNION ALL SELECT sl.lot_id, sl.shipped_qty FROM lots l
                      JOIN mes.shipment_lots sl ON sl.plant_id = p_plant AND sl.lot_id = l.lot_id
        ) v GROUP BY v.lot_id
    ), totals AS (
        SELECT l.lot_id, l.written, l.remaining_qty, r.qty AS allowed,
               l.received_qty - l.remaining_qty - coalesce(k.qty, 0)
                   - coalesce(e.qty, 0) - greatest(coalesce(e.twice, 0) - coalesce(k.twice, 0), 0)
                   - CASE WHEN l.uom = 'EA'
                          THEN greatest(coalesce(h.qty, 0), coalesce(s.marked, 0)) + coalesce(s.gone + s.made, 0)
                               -- More serials here than stock: those have left the stock already.
                               + greatest(coalesce(s.here, 0) - l.remaining_qty, 0)
                          ELSE coalesce(h.qty, 0) END AS missing,
               CASE WHEN l.uom = 'EA' THEN least(coalesce(s.here, 0), l.remaining_qty) ELSE 0 END AS perhaps,
               coalesce(k.exact, true) AND coalesce(e.exact, true) AND coalesce(h.exact, true) AND coalesce(s.exact, true) AS exact,
               s.lot_id IS NOT NULL AS serials
        FROM lots l
        JOIN rounding r ON r.lot_id = l.lot_id
        LEFT JOIN linked k ON k.lot_id = l.lot_id
        LEFT JOIN events e ON e.lot_id = l.lot_id
        LEFT JOIN shipped h ON h.lot_id = l.lot_id
        LEFT JOIN serials s ON s.lot_id = l.lot_id
    )
    SELECT t.lot_id, trim_scale(t.missing), t.written, t.exact AND t.missing > t.perhaps + t.allowed
    FROM totals t
    -- NaN is above every number. recall_gaps names the row that has it.
    WHERE t.missing <> 'NaN' AND (t.missing > t.allowed OR (t.missing < -t.allowed AND t.exact AND NOT t.serials))
$$;

-- Serials that have the item of one of these lots, no lot of their own and nothing on
-- record that says what they were made from: no part and no transformation. They may
-- be of such a lot, and no recall finds them. They are followed to where they are now:
-- into the unit that holds them, and through a transformation into its products.
-- left_plant: the unit or something that it went into has a shipment on record.
-- shipments names them with the customer, inside is what it ended up in. When all of
-- that was scrapped here it is not asked for: no customer has it and nobody needs to
-- hold it.
CREATE OR REPLACE FUNCTION trace.serials_without_lot(p_plant int, p_lots uuid[])
RETURNS TABLE (unit_id uuid, serial_no text, item_code text, unit_status text, inside text, left_plant boolean, shipments text[])
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE places(unit_id, item_code, kind, place_id, from_kind, from_id) AS (
        SELECT u.unit_id, i.item_code::text, 'U'::text, u.unit_id, NULL::text, NULL::uuid
        FROM (SELECT DISTINCT l.item_id FROM mes.material_lots l WHERE l.plant_id = p_plant AND l.lot_id = ANY (p_lots)) k
        JOIN master.items i ON i.item_id = k.item_id
        JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.item_id = k.item_id AND u.lot_id IS NULL
        WHERE NOT EXISTS (SELECT FROM trace.unit_genealogy g WHERE g.plant_id = p_plant AND g.parent_unit_id = u.unit_id)
          AND NOT EXISTS (SELECT FROM trace.epcis_materials m
                          JOIN trace.epcis_events e ON e.plant_id = m.plant_id AND e.node_id = m.node_id
                          WHERE m.plant_id = p_plant AND m.unit_id = u.unit_id AND m.side = 'output' AND e.declaration IS NULL)
        UNION
        SELECT p.unit_id, p.item_code, f.dst_type, f.dst_id, p.kind, p.place_id FROM places p
        JOIN trace.flow_edges f ON f.plant_id = p_plant AND f.src_type = p.kind AND f.src_id = p.place_id
        WHERE trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL)
    ), stops AS MATERIALIZED (
        -- last: nothing took it up. One list and one GROUP BY instead of a join, because
        -- nobody can estimate how many units there are.
        SELECT v.unit_id, v.item_code, v.kind, v.place_id, NOT bool_or(v.taken) AS last
        FROM (SELECT p.unit_id, p.item_code, p.kind, p.place_id, false AS taken FROM places p
              UNION ALL
              SELECT p.unit_id, p.item_code, p.from_kind, p.from_id, true FROM places p WHERE p.from_id IS NOT NULL) v
        GROUP BY v.unit_id, v.item_code, v.kind, v.place_id
    ), departures AS MATERIALIZED (
        SELECT d.unit_id, d.whole, d.detail
        FROM trace.unit_departures(p_plant, ARRAY(SELECT DISTINCT s.place_id FROM stops s WHERE s.kind = 'U' AND s.place_id <> s.unit_id)) d
    ), facts(unit_id, item_code, own_no, own_status, inside, scrapped, gone, line) AS (
        -- A shipment number in the unit itself counts when no shipment has a line for it.
        SELECT s.unit_id, s.item_code, CASE WHEN o.own THEN u.serial_no::text END, CASE WHEN o.own THEN u.unit_status::text END,
               CASE WHEN s.last AND NOT o.own THEN u.serial_no::text END, CASE WHEN s.last THEN u.unit_status = 'SCRAPPED' END,
               trace.shipment_recorded(p_plant, u.unit_id, u.unit_status, u.shipped_at) OR u.shipment_no IS NOT NULL,
               CASE WHEN u.shipment_no IS NOT NULL
                     AND NOT EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = u.unit_id)
                    THEN u.shipment_no || ' to ' || coalesce((SELECT h.customer_code FROM mes.shipments h
                         WHERE h.plant_id = p_plant AND h.shipment_no = u.shipment_no), 'an unknown customer') END
        FROM stops s JOIN mes.serialized_units u ON s.kind = 'U' AND u.plant_id = p_plant AND u.unit_id = s.place_id
        CROSS JOIN LATERAL (SELECT s.place_id = s.unit_id AS own) o
        UNION ALL
        SELECT s.unit_id, s.item_code, NULL, NULL, CASE WHEN s.last THEN 'lot ' || l.lot_no END, l.qc_status = 'SCRAPPED', false, NULL
        FROM stops s JOIN mes.material_lots l ON s.kind = 'L' AND l.plant_id = p_plant AND l.lot_id = s.place_id
        UNION ALL
        SELECT s.unit_id, s.item_code, NULL, NULL, NULL, NULL, true, h.shipment_no || ' to ' || h.customer_code
        FROM stops s JOIN mes.shipment_units su ON s.kind = 'U' AND su.plant_id = p_plant AND su.unit_id = s.place_id
        JOIN mes.shipments h ON h.plant_id = p_plant AND h.shipment_id = su.shipment_id
        UNION ALL
        SELECT s.unit_id, s.item_code, NULL, NULL, NULL, NULL, true, h.shipment_no || ' to ' || h.customer_code
        FROM stops s JOIN mes.shipment_lots sl ON s.kind = 'L' AND sl.plant_id = p_plant AND sl.lot_id = s.place_id
        JOIN mes.shipments h ON h.plant_id = p_plant AND h.shipment_id = sl.shipment_id
        UNION ALL
        SELECT s.unit_id, s.item_code, NULL, NULL, NULL, NULL, d.whole, d.detail
        FROM stops s JOIN departures d ON s.kind = 'U' AND d.unit_id = s.place_id
    )
    SELECT f.unit_id, max(f.own_no), f.item_code, max(f.own_status),
           trace.first_five(array_agg(DISTINCT f.inside) FILTER (WHERE f.inside IS NOT NULL)), bool_or(f.gone),
           array_agg(DISTINCT f.line) FILTER (WHERE f.line IS NOT NULL)
    FROM facts f
    GROUP BY f.unit_id, f.item_code
    HAVING bool_or(f.gone) OR NOT coalesce(bool_and(f.scrapped), false)
$$;

-- What a recall from this lot could not see, one row per reason. No row means
-- nothing was found missing. ALERT: the answer may be wrong or incomplete.
-- NOTICE: something to know that does not make it wrong.
CREATE OR REPLACE FUNCTION trace.recall_gaps(p_plant int, p_root uuid)
RETURNS TABLE (level text, reason text, count bigint, detail text)
LANGUAGE sql STABLE AS $$
    WITH RECURSIVE items AS MATERIALIZED (SELECT a.* FROM trace.recall_items(p_plant, p_root) a),
    departures AS MATERIALIZED (
        SELECT d.* FROM trace.unit_departures(p_plant, ARRAY(SELECT a.node_id FROM items a WHERE a.node_type = 'U')) d
    ), numbers(unit_id, item_no, lot_id) AS (
        -- The lot of a unit and the lots of the same item that it was split from.
        SELECT a.node_id, a.item_no, l.lot_id
        FROM items a JOIN mes.serialized_units u ON a.node_type = 'U' AND u.plant_id = p_plant AND u.unit_id = a.node_id
        JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = u.lot_id AND l.item_id = u.item_id
        UNION
        SELECT n.unit_id, n.item_no, p.lot_id
        FROM numbers n JOIN mes.material_lots c ON c.plant_id = p_plant AND c.lot_id = n.lot_id
        JOIN mes.material_lots p ON p.plant_id = p_plant AND p.lot_id = c.parent_lot_id AND p.item_id = c.item_id
    ), earlier AS (
        -- Told by another row: units that may have left by now, and those marked as shipped.
        SELECT n.item_no, bool_and(EXISTS (SELECT FROM items a WHERE a.node_type = 'L' AND a.node_id = n.lot_id)) AS reached,
               array_agg('lot ' || d.lot_no || ' (root_lot_id ' || d.lot_id || ') in ' || d.recipients) AS lots
        FROM numbers n
        JOIN trace.lot_departures(p_plant, ARRAY(SELECT DISTINCT n2.lot_id FROM numbers n2)) d ON d.lot_id = n.lot_id AND d.loose AND d.more
        JOIN mes.serialized_units u ON u.plant_id = p_plant AND u.unit_id = n.unit_id
        WHERE NOT EXISTS (SELECT FROM departures x WHERE x.unit_id = n.unit_id)
          AND (u.unit_status <> 'SHIPPED' AND u.shipped_at IS NULL
               OR EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.unit_id = u.unit_id))
        GROUP BY n.unit_id, n.item_no
    ), kin(lot_id) AS (
        -- Every lot whose amounts were used above: the reached ones, and for reached
        -- units their lots with all lots of the same item above and below them.
        SELECT a.node_id FROM items a WHERE a.node_type = 'L'
        UNION
        SELECT r.lot_id FROM (
            WITH RECURSIVE same(lot_id) AS (
                SELECT n.lot_id FROM numbers n
                UNION
                SELECT c.lot_id FROM same s
                JOIN mes.material_lots p ON p.plant_id = p_plant AND p.lot_id = s.lot_id
                JOIN mes.material_lots c ON c.plant_id = p_plant AND c.parent_lot_id = p.lot_id AND c.item_id = p.item_id
            ) SELECT s.lot_id FROM same s
        ) r
    ), lotless AS MATERIALIZED (
        SELECT s.* FROM trace.serials_without_lot(p_plant, ARRAY(SELECT a.node_id FROM items a WHERE a.node_type = 'L')) s
    ),
    gaps(level, reason, meaning, n, examples, more) AS (
        SELECT 'ALERT', 'SHIPPED_WITHOUT_SHIPMENT_LINE',
               'marked as shipped, but in no shipment, so the customer is unknown', count(*),
               array_agg(a.item_no || coalesce(' (its lot is in ' || x.recipients || ')', '') ORDER BY a.item_no), ''
        FROM items a
        JOIN mes.serialized_units u ON a.node_type = 'U' AND u.plant_id = p_plant AND u.unit_id = a.node_id
        LEFT JOIN LATERAL (
            SELECT trace.first_five(array_agg(DISTINCT s.shipment_no || ' to ' || s.customer_code)) AS recipients
            FROM mes.material_lots l
            JOIN mes.shipment_lots sl ON sl.plant_id = p_plant AND sl.lot_id = l.lot_id
            JOIN mes.shipments s ON s.plant_id = p_plant AND s.shipment_id = sl.shipment_id
            WHERE l.plant_id = p_plant AND l.lot_id = u.lot_id AND l.item_id = u.item_id
        ) x ON true
        WHERE (u.unit_status = 'SHIPPED' OR u.shipped_at IS NOT NULL OR u.shipment_no IS NOT NULL)
          AND NOT EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = u.plant_id AND su.unit_id = u.unit_id)
        HAVING count(*) > 0
        UNION ALL
        SELECT v.level, v.reason, v.meaning, count(*), array_agg(d.serial_no ORDER BY d.serial_no),
               '; ' || trace.first_five(array_agg(DISTINCT d.detail))
        FROM departures d
        CROSS JOIN LATERAL (
            -- Every lot named here has a row with its customers, or nobody listed them.
            SELECT CASE WHEN d.whole AND d.lot_ids <@ ARRAY(SELECT a.node_id FROM items a WHERE a.node_type = 'L')
                        THEN 'NOTICE' ELSE 'ALERT' END AS level,
                   CASE WHEN d.whole THEN 'SHIPPED_WITH_ITS_LOT' ELSE 'MAY_HAVE_LEFT_WITH_ITS_LOT' END AS reason
        ) k
        CROSS JOIN LATERAL (
            SELECT k.level, k.reason, CASE
                WHEN k.level = 'NOTICE' THEN 'counted as shipped, because the whole lot was shipped as an amount; the customers have a row for the lot'
                WHEN d.whole THEN 'counted as shipped, because the whole lot was shipped as an amount, but not in the list of customers; ask again with this root_lot_id'
                ELSE 'an amount of the lot was shipped, so these may be in the plant or at a customer; look for them and ask again with this root_lot_id' END AS meaning
        ) v
        GROUP BY v.level, v.reason, v.meaning
        UNION ALL
        SELECT CASE WHEN e.reached THEN 'NOTICE' ELSE 'ALERT' END, 'MAY_HAVE_LEFT_BEFORE',
               'more of the lot left than its stock went down by, so pieces came back and these may have been among them; '
               || CASE WHEN e.reached THEN 'they are not counted as shipped for that, but the customers have a row for the lot'
                       ELSE 'ask again with this root_lot_id' END,
               count(*), array_agg(e.item_no ORDER BY e.item_no),
               '; ' || trace.first_five(array_agg(DISTINCT v.lot))
        FROM earlier e CROSS JOIN LATERAL (SELECT array_to_string(ARRAY(SELECT x FROM unnest(e.lots) x ORDER BY x), ', ') AS lot) v
        GROUP BY e.reached
        UNION ALL
        SELECT v.level, v.reason, v.meaning, count(*), array_agg(a.item_no || ' ' || abs(g.missing) || ' ' || g.uom ORDER BY a.item_no), ''
        FROM trace.lot_use_gaps(p_plant, ARRAY(SELECT a.node_id FROM items a WHERE a.node_type = 'L')) g
        JOIN items a ON a.node_type = 'L' AND a.node_id = g.lot_id
        CROSS JOIN LATERAL (SELECT * FROM (VALUES
            (0, g.missing < 0, 'NOTICE', 'LOT_USE_NOT_COMPARED',
             'the records say that more left than the stock went down by, because goods came back or the stock was not booked, so a use without a record cannot be seen'),
            (1, a.item_status = 'SCRAPPED', 'NOTICE', 'SCRAPPED_LOT',
             'the lot is scrapped, so the amount without a record is taken as scrapped'),
            (2, NOT g.comparable, 'NOTICE', 'LOT_USE_NOT_COMPARED',
             'stock went down by more than the records in the same unit say, and records in another unit, products or serials may explain it'),
            (3, true, 'ALERT', 'LOT_USE_NOT_RECORDED',
             'stock went down, but no unit, lot, transformation or shipment says where this amount went')
        ) AS c(pos, fits, level, reason, meaning) WHERE c.fits ORDER BY c.pos LIMIT 1) v
        GROUP BY v.level, v.reason, v.meaning
        UNION ALL
        SELECT 'ALERT', 'AMOUNT_NOT_A_NUMBER',
               'the amount is NaN, so a use or a shipment without a record cannot be seen; correct it and ask again', count(*),
               array_agg(b.example ORDER BY b.example), ''
        FROM (
            SELECT l.lot_no || ' ' || v.col AS example
            FROM kin k JOIN mes.material_lots l ON l.plant_id = p_plant AND l.lot_id = k.lot_id
            CROSS JOIN LATERAL (VALUES ('received_qty', l.received_qty), ('remaining_qty', l.remaining_qty)) v(col, qty)
            WHERE v.qty = 'NaN'
            UNION ALL
            SELECT a.item_no || ' consumed_qty, edge_id ' || g.edge_id
            FROM items a JOIN trace.unit_genealogy g ON a.node_type = 'L' AND g.plant_id = p_plant AND g.child_lot_id = a.node_id
            WHERE g.consumed_qty = 'NaN'
        ) b
        HAVING count(*) > 0
        UNION ALL
        SELECT 'ALERT', 'SERIAL_WITHOUT_LOT', v.meaning, count(*),
               array_agg(l.serial_no || coalesce(' (in ' || l.inside || ')', '')
                         || CASE WHEN l.left_plant AND l.shipments IS NULL THEN ' (in no shipment)' ELSE '' END ORDER BY l.serial_no),
               coalesce((SELECT '; in ' || count(*) || CASE WHEN count(*) = 1 THEN ' shipment, ' ELSE ' shipments, ' END
                                || trace.first_five(array_agg(s.line ORDER BY s.line))
                         FROM (SELECT DISTINCT unnest(l2.shipments) AS line FROM lotless l2 WHERE l2.left_plant = l.left_plant) s
                         HAVING count(*) > 0), '')
        FROM lotless l
        CROSS JOIN LATERAL (SELECT CASE WHEN l.left_plant
            THEN 'left the plant, alone or inside other goods, with no lot and no parts on record, so they may be of a lot of this recall, and the results above may not name their customers'
            ELSE 'no shipment, no lot and no parts on record, so they may be of a lot of this recall; look for them, q03 puts no hold on them' END AS meaning) v
        GROUP BY l.left_plant, v.meaning
        UNION ALL
        SELECT 'ALERT', 'CROSS_PLANT_LINK', 'linked to another plant, where this recall does not look', sum(c.n)::bigint,
               array_agg(c.example ORDER BY c.example), ''
        FROM (
            SELECT 1::bigint AS n, x.table_name || ' ' || x.row_key || ' ' || x.column_name AS example
            FROM trace.cross_plant_links x
            WHERE x.plant_id = p_plant AND (x.from_type, x.from_id) IN (SELECT a.node_type, a.node_id FROM items a)
            UNION ALL
            SELECT o.links, a.item_no || ' (' || o.links || ' recorded by another plant)'
            FROM trace.links_in_other_plants(p_plant, ARRAY(SELECT a.node_type FROM items a ORDER BY a.node_type, a.node_id),
                                             ARRAY(SELECT a.node_id FROM items a ORDER BY a.node_type, a.node_id)) o
            JOIN items a ON a.node_type = o.node_type AND a.node_id = o.node_id
        ) c
        HAVING count(*) > 0
        UNION ALL
        SELECT 'NOTICE', 'SHIPMENT_WITHOUT_LINE',
               'shipments of this plant that name no unit and no lot, so nobody can tell what they carried', count(*),
               array_agg(s.shipment_no::text ORDER BY s.shipment_no), ''
        FROM mes.shipments s
        WHERE s.plant_id = p_plant
          AND NOT EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = p_plant AND su.shipment_id = s.shipment_id)
          AND NOT EXISTS (SELECT FROM mes.shipment_lots sl WHERE sl.plant_id = p_plant AND sl.shipment_id = s.shipment_id)
        HAVING count(*) > 0
        UNION ALL
        -- Goods that left according to a captured EPCIS event. The kit stores these
        -- events and does not turn them into shipments.
        SELECT 'NOTICE', 'EPCIS_DEPARTURES_NOT_READ',
               'EPCIS shipping, departing or consigning events in this plant are not in mes.shipments; ask the EPCIS trace command too',
               count(*), array_agg(e.event_id ORDER BY e.event_id), CASE WHEN count(*) = 1000 THEN ' (the count stops at 1000)' ELSE '' END
        FROM (
            SELECT ev.event_id COLLATE "default" AS event_id FROM trace.epcis_events ev
            WHERE ev.plant_id = p_plant AND ev.declaration IS NULL
              AND ev.body->>'type' IN ('ObjectEvent','AggregationEvent','AssociationEvent','TransactionEvent','TransformationEvent')
              AND ev.body->>'bizStep' IN ('shipping','departing','consigning',
                  'cbv:BizStep-shipping','cbv:BizStep-departing','cbv:BizStep-consigning',
                  'https://ref.gs1.org/cbv/BizStep-shipping','https://ref.gs1.org/cbv/BizStep-departing',
                  'https://ref.gs1.org/cbv/BizStep-consigning',
                  'urn:epcglobal:cbv:bizstep:shipping','urn:epcglobal:cbv:bizstep:departing','urn:epcglobal:cbv:bizstep:consigning')
            LIMIT 1000  -- enough to say so; a large plant has millions
        ) e
        HAVING count(*) > 0
    )
    SELECT g.level, g.reason, g.n, g.meaning || ': ' || trace.first_five(g.examples) || g.more
    FROM gaps g ORDER BY g.level, g.reason, g.meaning
$$;

-- Where a backward trace starts. An unknown number is an error: an empty
-- answer would read as "nothing went into this unit".
CREATE OR REPLACE FUNCTION trace.ancestry_start(
    p_plant int, p_serial text, p_lot_id uuid DEFAULT NULL, p_paths text DEFAULT 'shortest'
) RETURNS TABLE (node_type text, node_id uuid) LANGUAGE plpgsql STABLE AS $$
BEGIN
    IF p_paths IS NULL OR p_paths NOT IN ('shortest','all') THEN
        RAISE EXCEPTION 'Use paths=shortest or paths=all' USING ERRCODE = '22023';
    END IF;
    IF p_lot_id IS NOT NULL THEN
        RETURN QUERY SELECT 'L'::text, l.lot_id FROM mes.material_lots l WHERE l.plant_id = p_plant AND l.lot_id = p_lot_id;
    ELSE
        RETURN QUERY SELECT 'U'::text, u.unit_id FROM mes.serialized_units u WHERE u.plant_id = p_plant AND u.serial_no = p_serial;
    END IF;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'No unit or lot with this number in the current plant scope' USING ERRCODE = 'P0002';
    END IF;
END;
$$;

-- Backward trace that visits each thing once. A product line that splits and
-- joins again doubles the number of paths every time; the number of things
-- stays small. Each row has the shortest path and says how many paths exist.
-- path_count is NULL for things on or behind a loop, where paths have no end.
CREATE OR REPLACE FUNCTION trace.ancestor_nodes(
    p_plant int, p_type text, p_id uuid, p_mode text DEFAULT 'ever', p_at timestamptz DEFAULT NULL
) RETURNS TABLE (node_type text, node_id uuid, depth int, relation text, qty numeric, uom text, state text,
                 started_at timestamptz, ended_at timestamptz, event_id text, path_count numeric,
                 path_types text[], path_ids uuid[])
LANGUAGE plpgsql STABLE AS $$
DECLARE
    types    text[] := ARRAY[p_type];
    ids      uuid[] := ARRAY[p_id];
    depths   int[]  := ARRAY[0];
    via      int[]  := ARRAY[0];          -- position of the previous thing on the shortest path
    rels     text[] := ARRAY[NULL::text];
    qtys     numeric[] := ARRAY[NULL::numeric];
    uoms     text[] := ARRAY[NULL::text];
    states   text[] := ARRAY[NULL::text];
    begins   timestamptz[] := ARRAY[NULL::timestamptz];
    ends     timestamptz[] := ARRAY[NULL::timestamptz];
    events   text[] := ARRAY[NULL::text];
    lv       record;
    lo       int := 1;                    -- the current level is lo..hi
    hi       int := 1;
    link_to  int[];                       -- links by position: from link_to back to link_from
    link_from int[];
    first_link int[];
    waiting  int[];
    counts   numeric[];
    queue    int[] := ARRAY[1];
    head     int := 1;
    cur      int;
    k        int;
    nxt      int;
BEGIN
    IF p_mode IS NULL OR p_mode NOT IN ('ever','current','as_of')
       OR (p_mode = 'as_of') <> (p_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Use ever, current, or as_of with a timestamp' USING ERRCODE = '22023';
    END IF;
    LOOP
        SELECT array_agg(x.src_type ORDER BY x.n) AS types, array_agg(x.src_id ORDER BY x.n) AS ids,
               array_agg(x.via ORDER BY x.n) AS via, array_agg(x.position_code ORDER BY x.n) AS rels,
               array_agg(x.qty ORDER BY x.n) AS qtys, array_agg(x.uom ORDER BY x.n) AS uoms,
               array_agg(x.state ORDER BY x.n) AS states, array_agg(x.started_at ORDER BY x.n) AS begins,
               array_agg(x.ended_at ORDER BY x.n) AS ends, array_agg(x.event_id ORDER BY x.n) AS events,
               count(*)::int AS found
        INTO lv
        FROM (
            SELECT d.*, row_number() OVER (ORDER BY d.via, d.position_code, d.src_type, d.src_id) AS n
            FROM (
                SELECT DISTINCT ON (f.src_type, f.src_id) f.src_type, f.src_id, (lo + l.pos - 1)::int AS via,
                       f.position_code, f.qty, f.uom, f.state, f.started_at, f.ended_at, f.event_id
                FROM unnest(types[lo:hi], ids[lo:hi]) WITH ORDINALITY AS l(kind, id, pos)
                JOIN trace.flow_edges f ON f.plant_id = p_plant AND f.dst_type = l.kind AND f.dst_id = l.id
                WHERE trace.link_visible(f.state, f.started_at, f.ended_at, p_mode, p_at)
                  AND NOT EXISTS (SELECT FROM unnest(types, ids) AS seen(kind, id)
                                  WHERE seen.kind = f.src_type AND seen.id = f.src_id)
                -- Of several links to one thing show the one that holds now, else the latest.
                ORDER BY f.src_type, f.src_id, trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL) DESC,
                         f.started_at DESC NULLS LAST, l.pos, f.position_code, f.event_id
            ) d
        ) x;
        EXIT WHEN lv.found = 0;
        depths := depths || array_fill(depths[hi] + 1, ARRAY[lv.found]);
        types := types || lv.types;
        ids := ids || lv.ids;
        via := via || lv.via;
        rels := rels || lv.rels;
        qtys := qtys || lv.qtys;
        uoms := uoms || lv.uoms;
        states := states || lv.states;
        begins := begins || lv.begins;
        ends := ends || lv.ends;
        events := events || lv.events;
        lo := hi + 1;
        hi := hi + lv.found;
    END LOOP;

    -- Count paths in the order in which all earlier things are known. A link
    -- back into the start closes a loop and starts no new path.
    SELECT array_agg(t.pos::int ORDER BY t.pos), array_agg(s.pos::int ORDER BY t.pos) INTO link_to, link_from
    FROM unnest(types, ids) WITH ORDINALITY AS t(kind, id, pos)
    JOIN trace.flow_edges f ON f.plant_id = p_plant AND f.dst_type = t.kind AND f.dst_id = t.id
    JOIN unnest(types, ids) WITH ORDINALITY AS s(kind, id, pos) ON s.kind = f.src_type AND s.id = f.src_id
    WHERE s.pos > 1 AND trace.link_visible(f.state, f.started_at, f.ended_at, p_mode, p_at);
    counts := array_fill(0::numeric, ARRAY[hi]);
    waiting := array_fill(0, ARRAY[hi]);
    first_link := array_fill(NULL::int, ARRAY[hi]);
    counts[1] := 1;
    FOR k IN 1..coalesce(cardinality(link_to), 0) LOOP
        waiting[link_from[k]] := waiting[link_from[k]] + 1;
        first_link[link_to[k]] := coalesce(first_link[link_to[k]], k);
    END LOOP;
    WHILE head <= cardinality(queue) LOOP
        cur := queue[head];
        head := head + 1;
        k := first_link[cur];
        WHILE k <= cardinality(link_to) AND link_to[k] = cur LOOP
            nxt := link_from[k];
            counts[nxt] := counts[nxt] + counts[cur];
            waiting[nxt] := waiting[nxt] - 1;
            IF waiting[nxt] = 0 THEN
                queue := array_append(queue, nxt);
            END IF;
            k := k + 1;
        END LOOP;
    END LOOP;

    FOR n IN 2..hi LOOP
        node_type := types[n];
        node_id := ids[n];
        depth := depths[n];
        relation := rels[n];
        qty := qtys[n];
        uom := uoms[n];
        state := states[n];
        started_at := begins[n];
        ended_at := ends[n];
        event_id := events[n];
        path_count := CASE WHEN waiting[n] = 0 THEN counts[n] END;
        path_types := '{}';
        path_ids := '{}';
        cur := n;
        WHILE cur > 0 LOOP
            path_types := array_prepend(types[cur], path_types);
            path_ids := array_prepend(ids[cur], path_ids);
            cur := via[cur];
        END LOOP;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- Listing every path is only sensible while there are few. Refuse with the
-- number instead of running into the statement timeout.
CREATE OR REPLACE FUNCTION trace.require_path_budget(
    p_plant int, p_type text, p_id uuid, p_mode text, p_at timestamptz, p_max bigint
) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_paths numeric;
    v_items bigint;
BEGIN
    SELECT coalesce(sum(n.path_count), 0), count(*) INTO v_paths, v_items
    FROM trace.ancestor_nodes(p_plant, p_type, p_id, p_mode, p_at) n;
    IF v_paths > p_max THEN
        RAISE EXCEPTION 'This trace has % paths over % items, the limit is %', v_paths, v_items, p_max
            USING ERRCODE = '54000', HINT = 'Use the default form, one row per item with path_count, or raise max_paths.';
    END IF;
    RETURN true;
END;
$$;

-- The mounted row from which a rework takes a part. A position name may hold several
-- parts (two bolts, four chips) and the schema cannot know how many belong
-- there. When it holds more than one row, the caller has to say which one. One row
-- may hold an amount, too (four bolts of a lot, 0.35 G of paste). Then the caller has
-- to say how much came out: taking all of it would leave parts in the unit that no
-- recall finds. held is the amount in the row, removed the part of it that came out.
CREATE OR REPLACE FUNCTION trace.rework_slot(
    p_plant int, p_parent uuid, p_position text,
    p_old_serial text DEFAULT NULL, p_old_lot text DEFAULT NULL, p_edge uuid DEFAULT NULL,
    p_removed numeric DEFAULT NULL
) RETURNS TABLE (edge_id uuid, held numeric, removed numeric) LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_edges uuid[];
    v_parts text;
    v_named boolean := nullif(p_old_serial,'') IS NOT NULL OR nullif(p_old_lot,'') IS NOT NULL OR p_edge IS NOT NULL;
    v_row   record;
BEGIN
    -- Two rows of one lot have the same name. Only edge_id tells them apart.
    SELECT array_agg(m.edge_id ORDER BY m.n),
           string_agg(m.part || CASE WHEN m.same = 1 THEN '' ELSE format(' (old_edge_id=%s, %s mounted at %s)',
               m.edge_id, m.amount, m.mounted_at) END, ', ' ORDER BY m.n) FILTER (WHERE m.n <= 10)
               || CASE WHEN count(*) > 10 THEN ', ...' ELSE '' END
    INTO v_edges, v_parts
    FROM (
        SELECT g.edge_id, g.mounted_at, trim_scale(g.consumed_qty) || coalesce(' ' || l.uom, '') AS amount, p.part,
               count(*) OVER (PARTITION BY p.part) AS same,
               row_number() OVER (ORDER BY u.serial_no, l.lot_no, g.edge_id) AS n
        FROM trace.unit_genealogy g
        LEFT JOIN mes.serialized_units u ON u.plant_id = g.plant_id AND u.unit_id = g.child_unit_id
        LEFT JOIN mes.material_lots l ON l.plant_id = g.plant_id AND l.lot_id = g.child_lot_id
        CROSS JOIN LATERAL (SELECT coalesce('serial ' || u.serial_no, 'lot ' || l.lot_no, 'a part of another plant') AS part) p
        WHERE g.plant_id = p_plant AND g.parent_unit_id = p_parent AND g.bom_position = p_position
          AND g.link_status = 'MOUNTED'
          AND (nullif(p_old_serial,'') IS NULL OR u.serial_no = p_old_serial)
          AND (nullif(p_old_lot,'') IS NULL OR l.lot_no = p_old_lot)
          AND (p_edge IS NULL OR g.edge_id = p_edge)
    ) m;
    IF v_edges IS NULL THEN
        IF v_named THEN
            RAISE EXCEPTION 'The named part is not mounted at position % of this parent', p_position USING ERRCODE = 'P0002';
        END IF;
        RAISE WARNING 'Nothing is mounted at position % of this parent. Nothing was changed', p_position;
        RETURN;
    END IF;
    IF cardinality(v_edges) > 1 THEN
        RAISE EXCEPTION 'Position % holds % matching parts: %. Name the one to remove', p_position, cardinality(v_edges), v_parts
            USING ERRCODE = '21000', HINT = 'Set old_serial_no, old_lot_no or old_edge_id.';
    END IF;

    SELECT g.consumed_qty AS qty, g.child_unit_id, g.child_lot_id, trim_scale(g.consumed_qty) || coalesce(' ' || l.uom, '') AS amount,
           coalesce('lot ' || l.lot_no, 'serial ' || u.serial_no, 'a part of another plant') AS part
    INTO v_row
    FROM trace.unit_genealogy g
    LEFT JOIN mes.serialized_units u ON u.plant_id = g.plant_id AND u.unit_id = g.child_unit_id
    LEFT JOIN mes.material_lots l ON l.plant_id = g.plant_id AND l.lot_id = g.child_lot_id
    WHERE g.plant_id = p_plant AND g.edge_id = v_edges[1];
    IF v_row.qty = 'NaN' THEN
        RAISE EXCEPTION 'The amount of % at position % is NaN', v_row.part, p_position
            USING ERRCODE = '22023', HINT = format('Correct consumed_qty in trace.unit_genealogy first, edge_id %s.', v_edges[1]);
    END IF;
    -- A serial number is one part, whatever amount its row has.
    IF p_removed IS NULL AND v_row.child_lot_id IS NOT NULL AND v_row.qty <> 1 THEN
        RAISE EXCEPTION 'Position % holds % of % in one row. Say how much of it came out', p_position, v_row.amount, v_row.part
            USING ERRCODE = '22023', HINT = format('Set removed_qty, for example -v removed_qty=1. The rest stays mounted. removed_qty=%s takes out all of it.', trim_scale(v_row.qty));
    END IF;
    IF p_removed = 'NaN' OR p_removed <= 0 OR p_removed > v_row.qty OR p_removed <> round(p_removed, 4) THEN
        RAISE EXCEPTION 'removed_qty % does not fit: position % holds % of %', p_removed, p_position, v_row.amount, v_row.part
            USING ERRCODE = '22023', HINT = format('Give an amount above 0 and up to %s, with at most four decimals.', trim_scale(v_row.qty));
    END IF;
    IF v_row.child_unit_id IS NOT NULL AND p_removed <> v_row.qty THEN
        RAISE EXCEPTION 'Position % holds a serial number, which cannot come out in part', p_position
            USING ERRCODE = '22023', HINT = format('Set removed_qty=%s to take out the whole row.', trim_scale(v_row.qty));
    END IF;
    edge_id := v_edges[1];
    held := v_row.qty;
    removed := coalesce(p_removed, v_row.qty);
    RETURN NEXT;
END;
$$;

RESET ROLE;
