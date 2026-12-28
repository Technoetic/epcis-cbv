-- [Full Query 09] Inspect candidate source lots before resolving an ambiguous number.
-- The last three columns say whether the lot itself was shipped, and to whom.
-- Use q02 for everything that was made from it.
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

SELECT ml.lot_id AS root_lot_id, ml.supplier_code, ml.supplier_lot_no, i.item_code,
       ml.lot_no AS internal_lot_no, ml.parent_lot_id, ml.received_qty, ml.uom,
       d.shipment_cnt, d.shipped, d.customers
FROM mes.material_lots ml JOIN master.items i ON i.item_id = ml.item_id
CROSS JOIN LATERAL (
    SELECT (SELECT count(DISTINCT sl.shipment_id) FROM mes.shipment_lots sl
            WHERE sl.plant_id = ml.plant_id AND sl.lot_id = ml.lot_id) AS shipment_cnt,
           (SELECT string_agg(trim_scale(t.qty) || ' ' || t.uom, ', ' ORDER BY t.uom)
            FROM (SELECT sl.uom, sum(sl.shipped_qty) AS qty FROM mes.shipment_lots sl
                  WHERE sl.plant_id = ml.plant_id AND sl.lot_id = ml.lot_id GROUP BY sl.uom) t) AS shipped,
           (SELECT array_agg(DISTINCT s.customer_code ORDER BY s.customer_code) FROM mes.shipment_lots sl
            JOIN mes.shipments s ON s.plant_id = sl.plant_id AND s.shipment_id = sl.shipment_id
            WHERE sl.plant_id = ml.plant_id AND sl.lot_id = ml.lot_id) AS customers
) d
WHERE ml.plant_id = :'plant_id'::int
  AND (:'supplier_lot_no' = '' OR ml.supplier_lot_no = :'supplier_lot_no')
  AND (:'supplier_code' = '' OR ml.supplier_code = :'supplier_code')
  AND (:'item_code' = '' OR i.item_code = :'item_code')
  AND (:'root_lot_id' = '' OR ml.lot_id = nullif(:'root_lot_id','')::uuid)
ORDER BY ml.supplier_code, i.item_code, ml.lot_no;
