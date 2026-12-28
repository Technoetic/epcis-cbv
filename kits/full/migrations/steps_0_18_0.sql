-- The changes of database schema 0.18. Do not run this file directly: it is the
-- last part of from_0_1_0.sql, from_0_2_0.sql and from_0_3_0.sql, which open the
-- transaction. Everything here may run again without changing anything.

DO $check$
BEGIN
    IF to_regclass('trace.ingest_receipts') IS NULL THEN
        RAISE EXCEPTION 'This is not a Full kit database of 0.3.0 or later'
            USING ERRCODE = '55000', HINT = 'Run migrations/from_0_1_0.sql for a 0.1.0 database.';
    END IF;
    IF to_regprocedure('trace.capture_epcis(integer,jsonb,text)') IS NULL THEN
        RAISE EXCEPTION 'This Full kit database is older than 0.3.0'
            USING ERRCODE = '55000', HINT = 'Run migrations/from_0_2_0.sql.';
    END IF;
END $check$;

\ir ../sql/02_partition_functions.sql
\ir ../sql/02_shipment_lots.sql
\ir ../sql/03_recall.sql
\ir ../sql/04_audit_ledger.sql
\ir ../sql/05_rls_and_grants.sql

-- ---- EPCIS documents --------------------------------------------------------
-- Capture what the reader takes, find a term in every spelling, and refuse with
-- a reason. The functions and views change, no stored event does.
\ir ../sql/03_epcis.sql
\ir ../sql/03_epcis_capture.sql
\ir ../sql/03_epcis_query.sql

DO $partitions$
DECLARE
    r record;
BEGIN
    BEGIN
        PERFORM trace.add_month_partitions(24);
    EXCEPTION WHEN object_not_in_prerequisite_state THEN
        RAISE NOTICE 'pg_partman manages the partitions, so none were added';
    END;
    FOR r IN SELECT * FROM trace.partition_health(60) WHERE warning IS NOT NULL LOOP
        RAISE WARNING '%: %. Ready until %, % row(s) in the default partition',
            r.table_name, r.warning, r.ready_until, r.default_rows
            USING HINT = 'SELECT * FROM trace.drain_default_partitions(); moves the rows into partitions of their months.';
    END LOOP;
END $partitions$;

-- ---- Hold numbers -----------------------------------------------------------
-- They were unique over all plants: a second plant that used a number got an
-- error, and learned from it that another plant has a hold with that number. The
-- new key accepts everything the old one accepted.
DO $holds$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'trace.quality_holds'::regclass
                   AND conname = 'quality_holds_plant_id_hold_code_key') THEN
        ALTER TABLE trace.quality_holds ADD CONSTRAINT quality_holds_plant_id_hold_code_key UNIQUE (plant_id, hold_code);
    END IF;
    ALTER TABLE trace.quality_holds DROP CONSTRAINT IF EXISTS quality_holds_hold_code_key;
END $holds$;

-- Kits before 0.18 made this role in every installation. It can act as the owner
-- of all tables, the audit ledger included. Another database on this server may
-- use it, so this only reports.
DO $partman$
BEGIN
    IF EXISTS (SELECT FROM pg_roles r JOIN pg_auth_members m ON m.member = r.oid
               WHERE r.rolname = 'partman_maintainer' AND m.roleid = 'trace_owner'::regrole)
       AND NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_partman') THEN
        RAISE WARNING 'Role partman_maintainer can act as trace_owner, but pg_partman is not installed here'
            USING HINT = 'If no other database on this server uses it: REVOKE trace_owner FROM partman_maintainer; ALTER ROLE partman_maintainer NOLOGIN;';
    END IF;
END $partman$;

COMMENT ON SCHEMA trace IS 'EPCIS & CBV Full kit, database schema 0.18';
