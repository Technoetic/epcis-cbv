-- [Full Query 02] Broad historical exposure. Use q08 for as-shipped membership.
-- Five results: finished units by product, customers, items to find in the plant,
-- totals, and what this recall could not see. Read the last one before you act:
-- an ALERT there means the customers above may not be all of them.
--
-- A customer may have received a finished unit, an intermediate such as a spare
-- board, or an amount of a lot. item_kind keeps them apart, reached_by says how
-- the source lot got there: SOURCE_LOT, LOT_SPLIT, SERIAL_OF_LOT, TRANSFORMED,
-- MOUNTED or UNMOUNTED_REWORK.
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?supplier_lot_no}
\else
\if :{?root_lot_id}
\set supplier_lot_no ''
\else
\set supplier_lot_no 'SUP-LOT-99881'
\endif
\endif
\if :{?supplier_code}
\else
\set supplier_code ''
\endif
\if :{?item_code}
\else
\set item_code ''
\endif
\if :{?root_lot_id}
\else
\set root_lot_id ''
\endif

-- 1. Finished units, one row per product/status group. A removed part stays in historical scope.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
affected AS MATERIALIZED (
    SELECT u.*, i.item_type, i.item_code
    FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id) n
    JOIN mes.serialized_units u ON n.node_type = 'U' AND u.unit_id = n.node_id
                               AND u.plant_id = :'plant_id'::int
    JOIN master.items i ON i.item_id = u.item_id
),
installed AS MATERIALIZED (
    SELECT n.node_type, n.node_id FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'current') n
), final_products AS (
    SELECT a.*, CASE WHEN c.node_id IS NULL THEN 'UNMOUNTED_REWORK'
                     WHEN a.lot_id = r.lot_id THEN 'DIRECT_LOT'
                     ELSE 'MOUNTED' END AS ever_mounted_status,
           c.node_id IS NOT NULL AS still_present
    FROM affected a CROSS JOIN root r
    LEFT JOIN installed c ON c.node_type = 'U' AND c.node_id = a.unit_id
    WHERE a.item_type = 'FG'
)
SELECT item_code, ever_mounted_status, count(DISTINCT unit_id) AS affected_unit_cnt,
       count(DISTINCT unit_id) FILTER (WHERE trace.shipment_recorded(plant_id, unit_id, unit_status, shipped_at)) AS shipped_cnt,
       count(DISTINCT unit_id) FILTER (WHERE still_present AND
           trace.in_plant_target(plant_id, unit_id, unit_status, shipped_at)) AS in_plant_containable_cnt,
       min(created_at) AS containment_start_at, max(created_at) AS containment_stop_at,
       min(serial_no) AS first_serial_no, max(serial_no) AS last_serial_no,
       array_agg(DISTINCT reported_no ORDER BY reported_no) FILTER (WHERE reported_no IS NOT NULL) AS affected_shipments,
       count(DISTINCT unit_id) FILTER (WHERE unit_status <> 'SHIPPED' AND
           trace.shipment_recorded(plant_id, unit_id, unit_status, shipped_at)) AS stale_status_cnt
FROM final_products fp
LEFT JOIN LATERAL (
    SELECT fp.shipment_no AS reported_no
    UNION
    SELECT s.shipment_no
    FROM mes.shipment_units su
    JOIN mes.shipments s ON s.plant_id = su.plant_id AND s.shipment_id = su.shipment_id
    WHERE su.plant_id = fp.plant_id AND su.unit_id = fp.unit_id
) mapped ON true
GROUP BY item_code, ever_mounted_status ORDER BY item_code, ever_mounted_status;

-- 2. Historical notification candidates, one row per customer, kind and unit of
-- measure. For a lot, affected_unit_cnt counts lots and the numbers are lot
-- numbers. A QA decision is required before notification.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
)
SELECT s.customer_code, s.customer_name, count(DISTINCT s.node_id) AS affected_unit_cnt,
       array_agg(DISTINCT s.shipment_no ORDER BY s.shipment_no) AS shipments,
       min(s.item_no) AS first_serial_no, max(s.item_no) AS last_serial_no,
       min(s.shipped_at) AS first_shipped_at,
       s.item_kind, array_agg(DISTINCT s.item_code ORDER BY s.item_code) AS item_codes,
       string_agg(DISTINCT s.reached_by, ', ') AS reached_by, sum(s.shipped_qty) AS shipped_qty, s.uom
FROM root r CROSS JOIN LATERAL trace.recall_shipments(:'plant_id'::int, r.lot_id) s
GROUP BY s.customer_code, s.customer_name, s.item_kind, s.uom
ORDER BY s.customer_code, s.item_kind, s.uom;

-- 3. Items to find in the plant: intermediates that are in no other unit now, and
-- every lot made from the source lot. q03 puts holds on units only.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
shipped AS MATERIALIZED (
    SELECT t.node_type, t.node_id, string_agg(trim_scale(t.qty) || ' ' || t.uom, ', ' ORDER BY t.uom) AS amounts
    FROM (SELECT s.node_type, s.node_id, s.uom, sum(s.shipped_qty) AS qty
          FROM root r CROSS JOIN LATERAL trace.recall_shipments(:'plant_id'::int, r.lot_id) s
          GROUP BY s.node_type, s.node_id, s.uom) t
    GROUP BY t.node_type, t.node_id
)
SELECT a.item_no, a.item_code, a.item_type, a.item_status, a.item_kind, a.reached_by,
       l.remaining_qty, l.uom, s.amounts AS shipped
FROM root r
CROSS JOIN LATERAL trace.recall_items(:'plant_id'::int, r.lot_id) a
LEFT JOIN mes.material_lots l ON a.node_type = 'L' AND l.plant_id = :'plant_id'::int AND l.lot_id = a.node_id
LEFT JOIN shipped s ON s.node_type = a.node_type AND s.node_id = a.node_id
WHERE (a.node_type = 'L' AND a.node_id <> r.lot_id)
   OR (a.node_type = 'U' AND a.item_type <> 'FG' AND NOT EXISTS (
    SELECT 1 FROM trace.flow_edges f
    WHERE f.plant_id = :'plant_id'::int AND f.src_type = 'U' AND f.src_id = a.node_id
      AND trace.link_visible(f.state, f.started_at, f.ended_at, 'current', NULL)
))
ORDER BY a.item_no, a.node_id;

-- 4. Totals deduplicated across all paths and item codes, one row per kind and
-- one for everything. A shipment with a unit and a lot counts once in ALL.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
)
SELECT count(DISTINCT a.node_id) AS distinct_products,
       count(DISTINCT s.node_id) AS distinct_mapped_shipped_products,
       count(DISTINCT s.shipment_id) AS distinct_shipments,
       count(DISTINCT s.customer_code) AS distinct_customers,
       count(DISTINCT (s.customer_code, s.ship_to_code))
           FILTER (WHERE s.ship_to_code IS NOT NULL) AS known_destinations,
       CASE WHEN grouping(a.item_kind) = 1 THEN 'ALL' ELSE a.item_kind END AS item_kind
FROM root r
CROSS JOIN LATERAL trace.recall_items(:'plant_id'::int, r.lot_id) a
LEFT JOIN trace.recall_shipments(:'plant_id'::int, r.lot_id) s ON s.node_type = a.node_type AND s.node_id = a.node_id
GROUP BY GROUPING SETS ((a.item_kind), ())
ORDER BY grouping(a.item_kind), a.item_kind;

-- 5. What this recall could not see. No row means nothing was found missing.
WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
items AS MATERIALIZED (
    SELECT a.* FROM root r CROSS JOIN LATERAL trace.recall_items(:'plant_id'::int, r.lot_id) a
),
gaps AS (
    SELECT 'ALERT' AS level, 'SHIPPED_WITHOUT_SHIPMENT_LINE' AS reason,
           'marked as shipped, but in no shipment, so the customer is unknown' AS meaning, a.item_no AS example
    FROM items a
    JOIN mes.serialized_units u ON a.node_type = 'U' AND u.plant_id = :'plant_id'::int AND u.unit_id = a.node_id
    WHERE (u.unit_status = 'SHIPPED' OR u.shipped_at IS NOT NULL OR u.shipment_no IS NOT NULL)
      AND NOT EXISTS (SELECT FROM mes.shipment_units su WHERE su.plant_id = u.plant_id AND su.unit_id = u.unit_id)
    UNION ALL
    SELECT 'ALERT', 'LOT_USE_NOT_RECORDED',
           'stock went down, but no unit, lot, transformation or shipment says where it went', a.item_no
    FROM items a
    JOIN mes.material_lots l ON a.node_type = 'L' AND l.plant_id = :'plant_id'::int AND l.lot_id = a.node_id
    WHERE l.remaining_qty < l.received_qty
      AND NOT EXISTS (SELECT FROM mes.shipment_lots sl WHERE sl.plant_id = l.plant_id AND sl.lot_id = l.lot_id)
      AND NOT EXISTS (SELECT FROM trace.flow_edges f
                      WHERE f.plant_id = l.plant_id AND f.src_type = 'L' AND f.src_id = l.lot_id)
    UNION ALL
    SELECT 'ALERT', 'CROSS_PLANT_LINK', 'linked to another plant, where this recall does not look',
           x.table_name || ' ' || x.row_key || ' ' || x.column_name
    FROM trace.cross_plant_links x
    WHERE x.plant_id = :'plant_id'::int
      AND (x.from_type, x.from_id) IN (SELECT a.node_type, a.node_id FROM items a)
    UNION ALL
    -- Goods that left according to a captured EPCIS event. The kit stores these
    -- events and does not turn them into shipments.
    SELECT 'NOTICE', 'EPCIS_DEPARTURES_NOT_READ',
           'EPCIS shipping, departing or consigning events in this plant are not in mes.shipments; ask the EPCIS trace command too',
           e.event_id COLLATE "default"
    FROM (
        SELECT ev.event_id FROM trace.epcis_events ev
        WHERE ev.plant_id = :'plant_id'::int AND ev.declaration IS NULL
          AND ev.body->>'type' IN ('ObjectEvent','AggregationEvent','AssociationEvent','TransactionEvent','TransformationEvent')
          AND ev.body->>'bizStep' IN ('shipping','departing','consigning',
              'cbv:BizStep-shipping','cbv:BizStep-departing','cbv:BizStep-consigning',
              'https://ref.gs1.org/cbv/BizStep-shipping','https://ref.gs1.org/cbv/BizStep-departing',
              'https://ref.gs1.org/cbv/BizStep-consigning')
        LIMIT 1000  -- enough to say so; a large plant has millions
    ) e
)
SELECT g.level, g.reason, count(*) AS count,
       g.meaning || ': ' || array_to_string((array_agg(g.example ORDER BY g.example))[1:5], ', ')
           || CASE WHEN count(*) > 5 THEN ', ...' ELSE '' END AS detail
FROM gaps g GROUP BY g.level, g.reason, g.meaning ORDER BY g.level, g.reason;
