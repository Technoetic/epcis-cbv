-- ==============================================================================
-- [Full Query 04] PG 17 Atomic Rework Component Replacement
-- Guards remount INSERT with WHERE EXISTS (SELECT 1 FROM unmounted) so an invalid
-- parent/position or already-unmounted slot never creates a duplicate MOUNTED row.
-- Takes a part out of exactly one row of trace.unit_genealogy. When the position has
-- several rows, name the one with old_serial_no, old_lot_no or old_edge_id. When the
-- row holds an amount other than 1 (four bolts of one lot, 0.35 G of paste), say with
-- removed_qty how much came out, in the unit of the lot. That amount is closed as
-- UNMOUNTED_REWORK and the rest stays mounted in a row of its own with the old
-- mounted_at, so that a recall still finds it. Without the name or the amount the
-- script stops with an error that says what is there, and changes nothing. A result
-- without a row means that nothing was changed, too.
-- ==============================================================================
\if :{?plant_id}
\else
\set plant_id 10
\endif
\if :{?parent_unit_id}
\else
\set parent_unit_id '019b21c0-0001-7000-8000-000000000001'
\endif
\if :{?new_child_unit_id}
\else
\set new_child_unit_id '019b21c0-0009-7000-8000-000000000099'
\endif
\if :{?bom_position}
\else
\set bom_position 'PCB_MAIN'
\endif
\if :{?old_serial_no}
\else
\set old_serial_no ''
\endif
\if :{?old_lot_no}
\else
\set old_lot_no ''
\endif
\if :{?old_edge_id}
\else
\set old_edge_id ''
\endif
\if :{?removed_qty}
\else
\set removed_qty ''
\endif
\if :{?unmount_reason}
\else
\set unmount_reason 'AOI Solder Bridge Defect - Rework #RW-2026-881'
\endif

WITH slot AS MATERIALIZED (
    SELECT s.edge_id, s.held, s.removed
    FROM trace.rework_slot(:plant_id, :'parent_unit_id'::uuid, :'bom_position', :'old_serial_no', :'old_lot_no',
                           nullif(:'old_edge_id','')::uuid, nullif(:'removed_qty','')::numeric) s
),
unmounted AS (
    UPDATE trace.unit_genealogy g
    SET link_status    = 'UNMOUNTED_REWORK',
        consumed_qty   = s.removed,
        unmounted_at   = now(),
        unmount_reason = :'unmount_reason'
    FROM slot s
    WHERE g.plant_id     = :plant_id
      AND g.edge_id      = s.edge_id
      AND g.link_status  = 'MOUNTED'
      -- Somebody else took a part out of this row in the meantime: change nothing.
      AND g.consumed_qty = s.held
    RETURNING
        g.edge_id,
        g.child_unit_id        AS old_child_unit_id,
        'MOUNTED'::varchar(20) AS prev_status,
        g.link_status          AS curr_status,
        g.unmounted_at,
        g.child_lot_id         AS old_child_lot_id,
        g.mounted_exec_id      AS old_exec_id,
        g.mounted_at           AS old_mounted_at,
        s.removed,
        s.held - s.removed     AS rest
),
kept AS (
    INSERT INTO trace.unit_genealogy (
        plant_id, parent_unit_id, child_lot_id, bom_position, consumed_qty, link_status, mounted_exec_id, mounted_at
    )
    SELECT
        :plant_id,
        :'parent_unit_id'::uuid,
        u.old_child_lot_id,
        :'bom_position',
        u.rest,
        'MOUNTED',
        u.old_exec_id,
        u.old_mounted_at
    FROM unmounted u
    WHERE u.rest > 0
    RETURNING edge_id AS rest_edge_id, consumed_qty AS rest_qty
),
remounted AS (
    INSERT INTO trace.unit_genealogy (
        plant_id, parent_unit_id, child_unit_id, bom_position, consumed_qty, link_status
    )
    SELECT
        :plant_id,
        :'parent_unit_id'::uuid,
        :'new_child_unit_id'::uuid,
        :'bom_position',
        1,
        'MOUNTED'
    WHERE EXISTS (SELECT 1 FROM unmounted)
    RETURNING edge_id AS new_edge_id, child_unit_id AS new_child_unit_id, mounted_at
)
SELECT u.edge_id, u.old_child_unit_id, u.prev_status, u.curr_status, u.unmounted_at, r.*, u.old_child_lot_id,
       u.removed AS removed_qty, k.rest_edge_id, k.rest_qty
FROM unmounted u CROSS JOIN remounted r LEFT JOIN kept k ON true
-- Always true. It makes PostgreSQL call trace.rework_slot() also when row level
-- security hides the plant (app.plant_id is not set, or is another one): then the
-- function says that nothing is there, instead of an empty result without a word.
WHERE (SELECT count(*) FROM slot) >= 0;
