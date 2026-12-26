-- ==============================================================================
-- [PG 17 Full Kit 02a] Native Monthly Partitions (pg_partman-free Path)
-- Naming matches pg_partman 5.x (_pYYYYMMDD) plus a safety DEFAULT partition.
-- Needs 02_partition_functions.sql.
--
-- The set is computed from the day of installation: two months back for records
-- that arrive late, and 24 months ahead. It does not grow by itself. Schedule
-- ops/partition_maintenance.sql every day; q07 and the alert rules report when
-- fewer than 60 days are left or when rows have landed in a DEFAULT partition.
-- ==============================================================================

SET ROLE trace_owner;

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['operation_executions', 'test_measurements'] LOOP
        EXECUTE format(
            'CREATE TABLE IF NOT EXISTS trace.%I PARTITION OF trace.%I DEFAULT',
            t || '_default',
            t
        );
    END LOOP;
    PERFORM trace.add_month_partitions(26, ((now() AT TIME ZONE 'UTC') - INTERVAL '2 months')::date);
END $$;

RESET ROLE;
