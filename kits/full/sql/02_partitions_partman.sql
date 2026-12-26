-- ==============================================================================
-- [PG 17 Full Kit 02b] pg_partman 5.5.1+ Automated Monthly Partitioning
-- Requires: postgresql-17-partman >= 5.5.1 (fixes CVE-2026-61781, 61817-61822)
-- Run as: postgres superuser. Part 0 creates the role, the rest runs as that role.
-- Do NOT combine with 02_partitions_native.sql on the same parent tables.
-- ==============================================================================

-- 0. pg_partman 5.5+ requires its maintenance role to inherit the rights of the
--    parent table owner. Be aware of what that means: partman_maintainer can act
--    as trace_owner. It can read and change every plant, switch off row security,
--    and disable the triggers that keep audit.trace_events append-only, so it
--    could rewrite the hash chain without a trace inside this database. Give it
--    no password and no pg_hba.conf line (the background worker needs neither),
--    and export audit.chain_heads to storage that this server cannot change.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'partman_maintainer') THEN
        CREATE ROLE partman_maintainer LOGIN;
    END IF;
END $$;
GRANT trace_owner TO partman_maintainer;
CREATE SCHEMA IF NOT EXISTS partman AUTHORIZATION partman_maintainer;
CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;
GRANT ALL ON SCHEMA partman TO partman_maintainer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA partman TO partman_maintainer;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA partman TO partman_maintainer;
GRANT USAGE, CREATE ON SCHEMA trace, archive TO partman_maintainer;
-- trace.make_month_partitions() looks here before it creates a partition itself.
GRANT USAGE ON SCHEMA partman TO trace_owner;
GRANT SELECT ON partman.part_config TO trace_owner;

SET ROLE partman_maintainer;

-- 1. Register monthly declarative partitions (3 months premake)
SELECT partman.create_parent(
    p_parent_table => 'trace.operation_executions',
    p_control      => 'executed_at',
    p_type         => 'range',
    p_interval     => '1 month',
    p_premake      => 3
);

SELECT partman.create_parent(
    p_parent_table => 'trace.test_measurements',
    p_control      => 'measured_at',
    p_type         => 'range',
    p_interval     => '1 month',
    p_premake      => 3
);

-- 2. Retain 24 months hot, detach older partitions into archive schema (never auto-DROP)
--    pg_partman 5.5+ requires child table owner to match archive schema owner (trace_owner)
UPDATE partman.part_config
SET infinite_time_partitions = true,
    inherit_privileges       = true,
    retention                = '24 months',
    retention_schema         = 'archive',
    retention_keep_table     = true,
    retention_keep_index     = false
WHERE parent_table IN ('trace.operation_executions', 'trace.test_measurements');

SELECT partman.reapply_privileges('trace.operation_executions');
SELECT partman.reapply_privileges('trace.test_measurements');

-- run_maintenance_proc() commits between tables and cannot run inside the one
-- transaction of install.sql. The function does the same work in it.
SELECT partman.run_maintenance();

-- pg_partman 5.x columns are partition_schemaname, partition_tablename (NOT child_tablename)
SELECT partition_schemaname, partition_tablename
FROM partman.show_partitions('trace.operation_executions');

RESET ROLE;

-- 3. Zero-downtime partitioned index creation pattern (psql \gexec — CONCURRENTLY cannot run in DO)
--    All leaf partitions (including DEFAULT) must be attached before parent indisvalid becomes true.
--
-- CREATE INDEX idx_opexec_defect ON ONLY trace.operation_executions (plant_id, defect_code)
--   WHERE defect_code IS NOT NULL;
-- SELECT format('CREATE INDEX CONCURRENTLY %I ON %s (plant_id, defect_code) WHERE defect_code IS NOT NULL',
--               'idx_opexec_' || substring(c.relname FROM '(p[0-9]{8}|default)$') || '_defect', t.relid::regclass)
-- FROM pg_partition_tree('trace.operation_executions') t
-- JOIN pg_class c ON c.oid = t.relid
-- WHERE t.isleaf
-- ORDER BY c.relname \gexec
-- SELECT format('ALTER INDEX trace.idx_opexec_defect ATTACH PARTITION trace.%I',
--               'idx_opexec_' || substring(c.relname FROM '(p[0-9]{8}|default)$') || '_defect')
-- FROM pg_partition_tree('trace.operation_executions') t
-- JOIN pg_class c ON c.oid = t.relid
-- WHERE t.isleaf
-- ORDER BY c.relname \gexec
-- SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid = 'trace.idx_opexec_defect'::regclass;
