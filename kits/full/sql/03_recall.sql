-- ==============================================================================
-- [PG 17 Full Kit 03] Recall answers on top of 03_flow.sql
-- What a source lot reached and who received it, the backward trace that visits
-- each thing once, and the choice of the part to remove in a rework.
-- Everything here runs with the rights and the plant scope of the caller.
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

-- The one mounted part that a rework removes. A position name may hold several
-- parts (two bolts, four chips) and the schema cannot know how many belong
-- there. When it holds more than one, the caller has to say which one.
CREATE OR REPLACE FUNCTION trace.rework_slot(
    p_plant int, p_parent uuid, p_position text,
    p_old_serial text DEFAULT NULL, p_old_lot text DEFAULT NULL, p_edge uuid DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql STABLE AS $$
DECLARE
    v_edges uuid[];
    v_parts text;
    v_named boolean := nullif(p_old_serial,'') IS NOT NULL OR nullif(p_old_lot,'') IS NOT NULL OR p_edge IS NOT NULL;
BEGIN
    SELECT array_agg(m.edge_id ORDER BY m.part, m.edge_id),
           string_agg(m.part, ', ' ORDER BY m.part, m.edge_id) FILTER (WHERE m.n <= 10)
    INTO v_edges, v_parts
    FROM (
        SELECT g.edge_id, CASE WHEN u.unit_id IS NOT NULL THEN 'serial ' || u.serial_no ELSE 'lot ' || l.lot_no END AS part,
               row_number() OVER (ORDER BY u.serial_no, l.lot_no, g.edge_id) AS n
        FROM trace.unit_genealogy g
        LEFT JOIN mes.serialized_units u ON u.plant_id = g.plant_id AND u.unit_id = g.child_unit_id
        LEFT JOIN mes.material_lots l ON l.plant_id = g.plant_id AND l.lot_id = g.child_lot_id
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
        RETURN NULL;
    END IF;
    IF cardinality(v_edges) > 1 THEN
        RAISE EXCEPTION 'Position % holds % matching parts: %. Name the one to remove', p_position, cardinality(v_edges), v_parts
            USING ERRCODE = '21000', HINT = 'Set old_serial_no, old_lot_no or old_edge_id.';
    END IF;
    RETURN v_edges[1];
END;
$$;

RESET ROLE;
