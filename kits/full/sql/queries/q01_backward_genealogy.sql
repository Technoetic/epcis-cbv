-- [Full Query 01] Backward evidence including parent lots and transformations.
-- Default is the entire effective history. Set as_of for membership at one instant.
--
-- One row per part, lot or transformation, with one shortest path to it.
-- path_count says how many paths lead there. When it is above 1, the part was
-- used in several places or mounted several times: set paths=all for one row per
-- path, each with its own amount and times. That list doubles with every place
-- where the material splits and joins again, so it stops with an error above
-- max_paths instead of running into the statement timeout.
--
-- Set lot_id instead of serial_no to start from a lot, for goods without a serial.
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?serial_no}
\else
\if :{?lot_id}
\set serial_no ''
\else
\set serial_no 'FG-20261215-000123'
\endif
\endif
\if :{?lot_id}
\else
\set lot_id ''
\endif
\if :{?as_of}
\else
\set as_of ''
\endif
\if :{?paths}
\else
\set paths 'shortest'
\endif
\if :{?max_paths}
\else
\set max_paths 10000
\endif

WITH RECURSIVE start AS MATERIALIZED (
    SELECT s.node_type, s.node_id, CASE WHEN :'as_of' = '' THEN 'ever' ELSE 'as_of' END AS mode,
           nullif(:'as_of','')::timestamptz AS at
    FROM trace.ancestry_start(:'plant_id'::int, :'serial_no', nullif(:'lot_id','')::uuid, :'paths') s
),
ancestry(kind, id, relation, qty, uom, state, started_at, ended_at, event_id, depth, mode, at) AS (
    SELECT s.node_type, s.node_id, NULL::text, NULL::numeric, NULL::text, NULL::text,
           NULL::timestamptz, NULL::timestamptz, NULL::text COLLATE "C", 0, s.mode, s.at
    FROM start s
    WHERE :'paths' = 'all'
      AND trace.require_path_budget(:'plant_id'::int, s.node_type, s.node_id, s.mode, s.at, :'max_paths'::bigint)
    UNION ALL
    SELECT f.src_type, f.src_id, f.position_code, f.qty, f.uom, f.state,
           f.started_at, f.ended_at, f.event_id, a.depth + 1, a.mode, a.at
    FROM ancestry a
    JOIN trace.flow_edges f ON f.plant_id = :'plant_id'::int
                           AND f.dst_type = a.kind AND f.dst_id = a.id
    WHERE trace.link_visible(f.state, f.started_at, f.ended_at, a.mode, a.at)
)
CYCLE kind, id SET is_cycle USING trace_path,
evidence AS (
    SELECT a.depth, a.relation, a.state, a.kind, a.id, a.qty, a.uom, a.started_at, a.ended_at, a.event_id,
           count(*) OVER (PARTITION BY a.kind, a.id)::numeric AS path_count, w.kinds, w.ids
    FROM ancestry a
    CROSS JOIN LATERAL (
        SELECT array_agg(p.kind ORDER BY p.n) AS kinds, array_agg(p.id ORDER BY p.n) AS ids
        FROM ROWS FROM (unnest(a.trace_path) AS (kind text, id uuid)) WITH ORDINALITY AS p(kind, id, n)
    ) w
    WHERE a.depth > 0 AND NOT a.is_cycle
    UNION ALL
    SELECT n.depth, n.relation, n.state, n.node_type, n.node_id, n.qty, n.uom, n.started_at, n.ended_at, n.event_id,
           n.path_count, n.path_types, n.path_ids
    FROM start s
    CROSS JOIN LATERAL trace.ancestor_nodes(:'plant_id'::int, s.node_type, s.node_id, s.mode, s.at) n
    WHERE :'paths' <> 'all'
)
SELECT e.depth, e.relation AS bom_position, e.state AS link_status,
       u.serial_no AS child_serial_no, i.item_code AS component_item_code,
       i.item_name AS component_item_name, i.risk_class, l.lot_no AS internal_lot_no,
       l.supplier_code, l.supplier_lot_no, e.qty AS consumed_qty,
       e.started_at AS mounted_at, e.ended_at AS unmounted_at, e.uom, e.event_id,
       e.kind AS node_type, e.id AS node_id,
       e.path_count, k.path
FROM evidence e
LEFT JOIN mes.serialized_units u ON e.kind = 'U' AND u.unit_id = e.id AND u.plant_id = :'plant_id'::int
LEFT JOIN mes.material_lots l ON l.plant_id = :'plant_id'::int
    AND l.lot_id = CASE WHEN e.kind = 'L' THEN e.id ELSE u.lot_id END
LEFT JOIN master.items i ON i.item_id = coalesce(u.item_id, l.item_id)
CROSS JOIN LATERAL (
    SELECT array_agg(p.kind || p.id::text ORDER BY p.n) AS sort_key,
           string_agg(coalesce(pu.serial_no, pl.lot_no, px.event_id COLLATE "default", p.id::text), ' <- ' ORDER BY p.n) AS path
    FROM unnest(e.kinds, e.ids) WITH ORDINALITY AS p(kind, id, n)
    LEFT JOIN mes.serialized_units pu ON p.kind = 'U' AND pu.plant_id = :'plant_id'::int AND pu.unit_id = p.id
    LEFT JOIN mes.material_lots pl ON p.kind = 'L' AND pl.plant_id = :'plant_id'::int AND pl.lot_id = p.id
    LEFT JOIN trace.epcis_events px ON p.kind = 'X' AND px.plant_id = :'plant_id'::int AND px.node_id = p.id
) k
ORDER BY k.sort_key, e.started_at, e.relation;

-- Links to another plant that this trace could not follow. Normally no rows. New
-- links of this kind are refused; an upgrade reports and keeps the old ones. For a
-- part that another plant booked into a unit of this one, only the number of such
-- links is shown, and foreign_id is the unit of this plant.
WITH start AS MATERIALIZED (
    SELECT s.node_type, s.node_id
    FROM trace.ancestry_start(:'plant_id'::int, :'serial_no', nullif(:'lot_id','')::uuid, :'paths') s
)
, seen AS MATERIALIZED (
    SELECT s.node_type, s.node_id FROM start s
    UNION ALL
    SELECT n.node_type, n.node_id FROM start s
    CROSS JOIN LATERAL trace.ancestor_nodes(:'plant_id'::int, s.node_type, s.node_id) n
)
SELECT 'ALERT' AS level, 'CROSS_PLANT_LINK' AS reason, x.table_name, x.row_key, x.column_name, x.foreign_id
FROM trace.cross_plant_links x
WHERE x.plant_id = :'plant_id'::int AND (x.from_type, x.from_id) IN (SELECT s.node_type, s.node_id FROM seen s)
UNION ALL
SELECT 'ALERT', 'CROSS_PLANT_LINK', 'trace.unit_genealogy', o.links || ' recorded by another plant', 'parent_unit_id', o.node_id
FROM trace.links_in_other_plants(:'plant_id'::int, ARRAY(SELECT s.node_type FROM seen s ORDER BY s.node_type, s.node_id),
                                 ARRAY(SELECT s.node_id FROM seen s ORDER BY s.node_type, s.node_id), 'backward') o
ORDER BY 3, 4, 5, 6;
