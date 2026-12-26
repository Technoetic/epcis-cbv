-- ==============================================================================
-- [Lite Query 03] Effective Shipment Lookup (by shipment_no or all shipments)
-- One row per SHIP event. finished_serial holds the lot number for a lot, whose
-- amount comes from attributes.quantity and attributes.uom as recorded.
-- ==============================================================================
\if :{?site_code}
\else
\set site_code 'P1'
\endif
\if :{?shipment_no}
\else
\set shipment_no ''
\endif

SELECT e.reference_no              AS shipment_no,
       o.part_no                   AS finished_part_no,
       o.trace_code                AS finished_serial,
       e.occurred_at               AS shipped_at,
       e.location_code             AS dock,
       e.attributes ->> 'customer' AS customer,
       e.source_event_id,
       o.object_type,
       CASE WHEN o.object_type = 'LOT' THEN e.attributes ->> 'quantity' ELSE '1' END AS shipped_qty,
       CASE WHEN o.object_type = 'LOT' THEN e.attributes ->> 'uom' ELSE 'EA' END AS uom
FROM trace.v_effective_event e
JOIN trace.trace_object o
  ON o.site_code = e.site_code
 AND o.object_id = e.subject_object_id
WHERE e.site_code = :'site_code'
  AND e.event_type = 'SHIP'
  AND (:'shipment_no' = '' OR e.reference_no = :'shipment_no')
ORDER BY e.reference_no, o.trace_code;
