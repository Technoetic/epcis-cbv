-- [Full Query 08] Compare all historical exposure with the exact configuration
-- at each shipment and the latest recorded state. This does not narrow q02.
-- One row per shipped unit, and per shipped lot and unit of measure. serial_no
-- holds the lot number for a lot; item_kind says which it is. A second result says
-- why this list may be incomplete: the ALERT rows of the last result of q02.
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

WITH root AS MATERIALIZED (
    SELECT trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                             :'item_code', nullif(:'root_lot_id','')::uuid) AS lot_id
),
deliveries AS MATERIALIZED (
    SELECT s.* FROM root r CROSS JOIN LATERAL trace.recall_shipments(:'plant_id'::int, r.lot_id) s
), snapshots AS MATERIALIZED (
    SELECT times.shipped_at, n.node_type, n.node_id
    FROM (SELECT DISTINCT shipped_at FROM deliveries) times CROSS JOIN root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'as_of', times.shipped_at) n
), installed AS MATERIALIZED (
    SELECT n.node_type, n.node_id FROM root r
    CROSS JOIN LATERAL trace.recall_nodes(:'plant_id'::int, r.lot_id, 'current') n
)
SELECT d.shipment_no, d.customer_code, d.item_code, d.item_no AS serial_no, d.shipped_at,
       true AS ever_exposed, s.node_id IS NOT NULL AS present_at_shipment,
       i.node_id IS NOT NULL AS present_now,
       d.item_kind, d.shipped_qty, d.uom
FROM deliveries d
LEFT JOIN snapshots s ON s.shipped_at = d.shipped_at AND s.node_type = d.node_type AND s.node_id = d.node_id
LEFT JOIN installed i ON i.node_type = d.node_type AND i.node_id = d.node_id
ORDER BY d.shipped_at, d.shipment_no, d.item_no, d.item_kind, d.uom;

SELECT g.level, g.reason, g.count, g.detail
FROM trace.recall_gaps(:'plant_id'::int, trace.recall_root(:'plant_id'::int, :'supplier_lot_no', :'supplier_code',
                                                          :'item_code', nullif(:'root_lot_id','')::uuid)) g
WHERE g.level = 'ALERT';
