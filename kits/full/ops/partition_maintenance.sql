-- ==============================================================================
-- Daily partition upkeep for the native path (sql/02_partitions_native.sql)
-- Creates the months that are missing among the next 24 and reports how long the
-- partitions last. On most days it creates nothing, so it is safe to run daily.
--
--   psql -X -q -A -t -v ON_ERROR_STOP=1 -d mes_traceability -f partition_maintenance.sql
--
-- Run as: postgres, or a role that may act as trace_owner. Schedule it with
-- partition-maintenance.timer, or with one line of cron:
--   17 3 * * *  postgres  psql -X -q -A -t -v ON_ERROR_STOP=1 -d mes_traceability -f /etc/traceability/partition_maintenance.sql
--
-- The output is in the Prometheus text format for the textfile collector of
-- node_exporter. The rules are in postgresql_traceability_alerts.yml.
--
-- It waits at most 5 seconds for a lock and then fails without a change. The next
-- run tries again, and TracePartitionCheckMissing fires when it keeps failing.
-- Rows that already sit in a DEFAULT partition for past months are only reported.
-- Move them when the lines are quiet: SELECT * FROM trace.drain_default_partitions();
--
-- Not for pg_partman, which has its own background worker. The function refuses
-- tables that pg_partman manages.
-- ==============================================================================
\set ON_ERROR_STOP on
\if :{?months}
\else
\set months 24
\endif

SELECT '# created trace.' || partition_name || ', moved ' || moved_rows || ' row(s) into it'
FROM trace.add_month_partitions(:'months'::int);

\echo '# HELP pg_traceability_partition_days_left Days until the first month without a partition of its own.'
\echo '# TYPE pg_traceability_partition_days_left gauge'
SELECT format('pg_traceability_partition_days_left{table="%s"} %s', table_name, coalesce(days_left::text, '+Inf'))
FROM trace.partition_health(60) ORDER BY table_name;

\echo '# HELP pg_traceability_default_partition_rows Rows of a month that had no partition when they arrived.'
\echo '# TYPE pg_traceability_default_partition_rows gauge'
SELECT format('pg_traceability_default_partition_rows{table="%s"} %s', table_name, default_rows)
FROM trace.partition_health(60) ORDER BY table_name;

\echo '# HELP pg_traceability_partition_check_timestamp_seconds When this check last succeeded.'
\echo '# TYPE pg_traceability_partition_check_timestamp_seconds gauge'
SELECT 'pg_traceability_partition_check_timestamp_seconds ' || extract(epoch FROM now())::bigint;
