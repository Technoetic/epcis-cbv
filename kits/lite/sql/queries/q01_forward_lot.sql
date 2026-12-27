-- [Lite Query 01] Who received something made from one source lot.
-- Two results: the serials and lots that were reached, and what this answer could
-- not see. Read the second one before you act on the first.
--
-- 1. One row per shipment of a reached item: finished serials, finished lots with
--    the shipped amount, shipped intermediates, and the source lot itself when it
--    was sold on. Items that were never shipped and never used follow with empty
--    shipment columns: those are still in the plant, unless the second result
--    calls them SCRAPPED.
-- 2. ALERT rows mean that the list may be incomplete, NOTICE rows tell something
--    about an item of the list. No row means nothing was found missing.
--
-- Pass finished_part_no to choose one product, serials or lots, shipped or not.
-- Historical outgoing edges disqualify an unshipped intermediate from becoming a
-- finished product just because a downstream assembly was voided.
--
-- A SHIP event names its customer in attributes.customer, and for a lot the amount
-- in attributes.quantity and attributes.uom. Amounts are shown as recorded and
-- never added up or converted. Other sites of the same database are not searched.
\if :{?site_code}
\else
\set site_code 'P1'
\endif
\if :{?part_no}
\else
\set part_no 'RAW-100'
\endif
\if :{?lot_code}
\else
\set lot_code 'R1'
\endif
\if :{?finished_part_no}
\else
\set finished_part_no ''
\endif

-- The visited set is exactly object_id. No depth or path in the UNION key.
WITH RECURSIVE descendants(object_id) AS (
    SELECT object_id
    FROM trace.trace_object
    WHERE site_code = :'site_code' AND object_type = 'LOT'
      AND part_no = :'part_no' AND trace_code = :'lot_code'
    UNION
    SELECT g.output_object_id
    FROM descendants d
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code' AND g.input_object_id = d.object_id
    JOIN trace.v_effective_event ve
      ON ve.site_code = g.site_code AND ve.event_id = g.event_id
)
SELECT o.object_type, o.part_no, o.trace_code,
       e.reference_no AS shipment_no, e.occurred_at AS shipped_at,
       e.attributes ->> 'customer' AS customer,
       CASE WHEN o.object_type = 'LOT' THEN e.attributes ->> 'quantity'
            WHEN e.event_id IS NOT NULL THEN '1' END AS shipped_qty,
       CASE WHEN o.object_type = 'LOT' THEN e.attributes ->> 'uom'
            WHEN e.event_id IS NOT NULL THEN 'EA' END AS uom,
       e.source_event_id
FROM descendants d
JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = d.object_id
LEFT JOIN trace.v_effective_event e
  ON e.site_code = o.site_code AND e.subject_object_id = o.object_id
 AND e.event_type = 'SHIP'
WHERE CASE WHEN :'finished_part_no' <> '' THEN o.part_no = :'finished_part_no'
           ELSE e.event_id IS NOT NULL OR (
               (o.object_type, o.part_no, o.trace_code) <> ('LOT', :'part_no', :'lot_code')
               AND NOT EXISTS (
                   SELECT 1 FROM trace.genealogy_edge h
                   WHERE h.site_code = o.site_code AND h.input_object_id = o.object_id
               )) END
ORDER BY o.trace_code, o.part_no, o.object_type, e.reference_no, e.occurred_at, e.source_event_id;

-- 2. What this answer could not see.
WITH RECURSIVE descendants(object_id) AS (
    SELECT object_id
    FROM trace.trace_object
    WHERE site_code = :'site_code' AND object_type = 'LOT'
      AND part_no = :'part_no' AND trace_code = :'lot_code'
    UNION
    SELECT g.output_object_id
    FROM descendants d
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code' AND g.input_object_id = d.object_id
    JOIN trace.v_effective_event ve
      ON ve.site_code = g.site_code AND ve.event_id = g.event_id
),
reached AS (
    SELECT o.object_id, o.object_type, o.part_no, o.trace_code, e.event_id, e.attributes,
           o.trace_code || ' in ' || coalesce(e.reference_no, e.source_event_id) AS shipment
    FROM descendants d
    JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = d.object_id
    LEFT JOIN trace.v_effective_event e
      ON e.site_code = o.site_code AND e.subject_object_id = o.object_id
     AND e.event_type = 'SHIP'
),
-- Serials with the part number of a reached lot, while nothing says what they were
-- made from, each with everything that it became a part of.
unlinked(serial_id, object_id, from_id) AS (
    SELECT o.object_id, o.object_id, NULL::bigint
    FROM descendants d
    JOIN trace.trace_object l ON l.site_code = :'site_code' AND l.object_id = d.object_id AND l.object_type = 'LOT'
    JOIN trace.trace_object o ON o.site_code = l.site_code AND o.object_type = 'SERIAL' AND o.part_no = l.part_no
    WHERE NOT EXISTS (SELECT 1 FROM trace.genealogy_edge h
                      JOIN trace.v_effective_event ve
                        ON ve.site_code = h.site_code AND ve.event_id = h.event_id
                      WHERE h.site_code = o.site_code AND h.output_object_id = o.object_id)
    UNION
    SELECT u.serial_id, g.output_object_id, u.object_id
    FROM unlinked u
    JOIN trace.genealogy_edge g
      ON g.site_code = :'site_code' AND g.input_object_id = u.object_id
    JOIN trace.v_effective_event ve
      ON ve.site_code = g.site_code AND ve.event_id = g.event_id
),
-- last: nothing was made from it. A serial is out of the question when all that is
-- left of it was scrapped, not when one of its products was.
stops AS (
    SELECT v.serial_id, v.object_id, NOT bool_or(v.taken) AS last
    FROM (SELECT u.serial_id, u.object_id, false AS taken FROM unlinked u
          UNION ALL
          SELECT u.serial_id, u.from_id, true FROM unlinked u WHERE u.from_id IS NOT NULL) v
    GROUP BY v.serial_id, v.object_id
),
strays AS (
    SELECT s.trace_code, count(e.event_id) > 0 AS shipped,
           coalesce(bool_and(o.object_type = 'SERIAL' AND EXISTS (
               SELECT 1 FROM trace.v_effective_event x
               WHERE x.site_code = o.site_code AND x.subject_object_id = o.object_id AND x.event_type = 'SCRAP'
           )) FILTER (WHERE u.last), false) AS scrapped,
           array_agg(coalesce(e.reference_no, e.source_event_id) || ' to '
                     || coalesce(nullif(btrim(e.attributes ->> 'customer'), ''), 'a customer without a name'))
               FILTER (WHERE e.event_id IS NOT NULL) AS shipments
    FROM stops u
    JOIN trace.trace_object s ON s.site_code = :'site_code' AND s.object_id = u.serial_id
    JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = u.object_id
    LEFT JOIN trace.v_effective_event e
      ON e.site_code = o.site_code AND e.subject_object_id = o.object_id
     AND e.event_type = 'SHIP'
    GROUP BY s.object_id, s.trace_code
)
SELECT g.level, g.reason, cardinality(g.found) AS count,
       g.meaning || ': ' || array_to_string(g.found[1:5], ', ')
           || CASE WHEN cardinality(g.found) > 5 THEN ', ...' ELSE '' END AS detail
FROM (VALUES
    ('ALERT', 'SOURCE_LOT_NOT_FOUND',
     'this site has no such lot, so nothing was searched', ARRAY(
        SELECT :'part_no' || ' ' || :'lot_code'
        WHERE NOT EXISTS (SELECT 1 FROM descendants))),
    ('ALERT', 'SHIPMENT_WITHOUT_CUSTOMER',
     'shipped, but attributes.customer is empty, so nobody can be notified', ARRAY(
        SELECT r.shipment FROM reached r
        WHERE r.event_id IS NOT NULL AND coalesce(btrim(r.attributes ->> 'customer'), '') = ''
        ORDER BY r.shipment)),
    ('ALERT', 'LOT_SHIPMENT_WITHOUT_AMOUNT',
     'a lot was shipped, but attributes.quantity is not a positive number or attributes.uom is empty', ARRAY(
        SELECT r.shipment FROM reached r
        WHERE r.event_id IS NOT NULL AND r.object_type = 'LOT'
          AND (coalesce(r.attributes ->> 'quantity', '') !~ '^[0-9]+([.][0-9]+)?$'
               OR r.attributes ->> 'quantity' !~ '[1-9]'
               OR coalesce(btrim(r.attributes ->> 'uom'), '') = '')
        ORDER BY r.shipment)),
    ('ALERT', 'SHIPMENT_WITHOUT_OBJECT',
     'this SHIP event of the site names no serial or lot, so it may carry a reached one', ARRAY(
        SELECT coalesce(e.reference_no, e.source_event_id)
        FROM trace.v_effective_event e
        WHERE e.site_code = :'site_code' AND e.event_type = 'SHIP' AND e.subject_object_id IS NULL
          AND EXISTS (SELECT 1 FROM descendants)
        ORDER BY 1)),
    ('NOTICE', 'SHIPPED_UNDER_ANOTHER_PART_NO',
     'shipped too, but finished_part_no leaves it out of the list', ARRAY(
        SELECT r.part_no || ' ' || r.shipment FROM reached r
        WHERE r.event_id IS NOT NULL AND :'finished_part_no' <> '' AND r.part_no <> :'finished_part_no'
        ORDER BY 1)),
    ('NOTICE', 'LOOSE_INTERMEDIATE',
     'every use of this item was voided, so it is in the plant and in no other item', ARRAY(
        SELECT r.part_no || ' ' || r.trace_code FROM reached r
        WHERE r.event_id IS NULL
          AND EXISTS (SELECT 1 FROM trace.genealogy_edge h
                      WHERE h.site_code = :'site_code' AND h.input_object_id = r.object_id)
          AND NOT EXISTS (SELECT 1 FROM trace.genealogy_edge h
                          JOIN trace.v_effective_event ve
                            ON ve.site_code = h.site_code AND ve.event_id = h.event_id
                          WHERE h.site_code = :'site_code' AND h.input_object_id = r.object_id)
          AND NOT EXISTS (SELECT 1 FROM trace.v_effective_event x
                          WHERE x.site_code = :'site_code' AND x.subject_object_id = r.object_id
                            AND x.event_type = 'SCRAP')
        ORDER BY 1)),
    ('NOTICE', 'SCRAPPED',
     'has a SCRAP event, so it is not in the plant any more; for a lot, the amount that was scrapped', ARRAY(
        SELECT o.part_no || ' ' || o.trace_code || CASE WHEN o.object_type = 'LOT' THEN ' (' || string_agg(
                   coalesce(btrim((x.attributes ->> 'quantity') || ' ' || coalesce(x.attributes ->> 'uom', '')), 'no amount recorded'), ' + '
                   ORDER BY x.occurred_at, x.event_id) || ')' ELSE '' END
        FROM descendants d
        JOIN trace.trace_object o ON o.site_code = :'site_code' AND o.object_id = d.object_id
        JOIN trace.v_effective_event x ON x.site_code = o.site_code AND x.subject_object_id = o.object_id AND x.event_type = 'SCRAP'
        WHERE :'finished_part_no' IN ('', o.part_no)
        GROUP BY o.object_id, o.object_type, o.part_no, o.trace_code
        ORDER BY 1))
) AS g(level, reason, meaning, found)
WHERE cardinality(g.found) > 0
UNION ALL
SELECT 'ALERT', 'SERIAL_WITHOUT_LOT', cardinality(n.serials),
       n.meaning || ': ' || array_to_string(n.serials[1:5], ', ')
           || CASE WHEN cardinality(n.serials) > 5 THEN ', ...' ELSE '' END
           || coalesce('; in ' || cardinality(n.shipments) || CASE WHEN cardinality(n.shipments) = 1 THEN ' shipment, ' ELSE ' shipments, ' END
                       || array_to_string(n.shipments[1:5], ', ')
                       || CASE WHEN cardinality(n.shipments) > 5 THEN ', ...' ELSE '' END, '')
FROM (
    SELECT array_agg(s.trace_code ORDER BY s.trace_code) AS serials,
           CASE WHEN s.shipped THEN ARRAY(SELECT DISTINCT unnest(s2.shipments) FROM strays s2 WHERE s2.shipped ORDER BY 1) END AS shipments,
           CASE WHEN s.shipped
                THEN 'shipped, alone or inside other goods, with no record of what they were made from, so they may be of a lot of this recall, and the first result may not name their customers'
                ELSE 'no record of a shipment and none of what they were made from, so they may be of a lot of this recall; look for them' END AS meaning
    FROM strays s
    WHERE s.shipped OR NOT s.scrapped
    GROUP BY s.shipped
) n
ORDER BY level, reason, detail;
