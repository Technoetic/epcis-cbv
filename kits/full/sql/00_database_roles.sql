-- ==============================================================================
-- [PG 17 Full Kit 00] Roles, Per-Role Guardrails, Schemas & Required Extensions
-- Target: PostgreSQL 17 (17.x latest security patch)
-- Run as: postgres superuser inside target database (e.g. mes_traceability).
--         On a managed server without a superuser, run as a login that has
--         CREATEROLE and CREATE on this database. The WARNING lines then name
--         what the provider has to do or what the kit leaves out
--         (docs/upgrade-0.2.md, "Superuser 없이 설치").
--
-- Database creation example (portable PG 17 builtin C.UTF-8 locale):
--   CREATE DATABASE mes_traceability
--     ENCODING = 'UTF8'
--     LOCALE_PROVIDER = builtin
--     BUILTIN_LOCALE = 'C.UTF-8'
--     LOCALE = 'C'
--     TEMPLATE = template0;
--
-- IMPORTANT: Replace placeholder passwords via secret manager / \password before
--            production deployment. Never commit real credentials.
-- ==============================================================================

-- Stop before the first change, not half-way, when the rest cannot succeed.
DO $preflight$
DECLARE
    v_role text;
    v_schema name;
BEGIN
    IF current_setting('server_version_num')::int < 170000 THEN
        RAISE EXCEPTION 'The Full kit needs PostgreSQL 17, this server is %', current_setting('server_version')
            USING ERRCODE = '0A000';
    END IF;
    SELECT n.nspname INTO v_schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE e.extname = 'pgcrypto' AND n.nspname <> 'public';
    IF v_schema IS NOT NULL THEN
        RAISE EXCEPTION 'pgcrypto is installed in schema %, but trace.uuidv7() calls public.gen_random_bytes()', v_schema
            USING ERRCODE = '55000', HINT = 'ALTER EXTENSION pgcrypto SET SCHEMA public;';
    END IF;
    IF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        RETURN;
    END IF;
    IF NOT (SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user)
       OR NOT has_database_privilege(current_database(), 'CREATE') THEN
        RAISE EXCEPTION 'The Full kit needs a superuser, or a login with CREATEROLE and CREATE on database %', current_database()
            USING ERRCODE = '42501';
    END IF;
    -- Roles belong to the whole server. Another database may have made them.
    SELECT rolname INTO v_role FROM pg_roles
    WHERE rolname IN ('trace_owner','trace_auditor','trace_ri_guard','mes_app_rw','edge_ingest_rw','qa_recall_ro',
                      'pgbouncer_auth','postgres_exporter','telemetry_ingest','pgbouncer_admin')
      AND NOT pg_has_role(current_user, oid, 'MEMBER WITH ADMIN OPTION')
    ORDER BY rolname LIMIT 1;
    IF v_role IS NOT NULL THEN
        RAISE EXCEPTION 'Role % already exists and % may not administer it', v_role, current_user
            USING ERRCODE = '42501', HINT = format('Have its administrator run: GRANT %I TO %I WITH ADMIN OPTION;', v_role, current_user);
    END IF;
END $preflight$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_owner') THEN
        CREATE ROLE trace_owner NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_auditor') THEN
        CREATE ROLE trace_auditor NOLOGIN;
    END IF;
    -- Dedicated internal NOLOGIN role for PG 17 calibration RI trigger checks under FORCE RLS.
    -- Only a role that bypasses RLS itself can hand that on. Without BYPASSRLS the
    -- policies for trace_ri_guard in 05_rls_and_grants.sql do the same work.
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trace_ri_guard') THEN
        IF (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) THEN
            CREATE ROLE trace_ri_guard NOLOGIN BYPASSRLS;
        ELSE
            CREATE ROLE trace_ri_guard NOLOGIN;
        END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mes_app_rw') THEN
        CREATE ROLE mes_app_rw LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'edge_ingest_rw') THEN
        CREATE ROLE edge_ingest_rw LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'qa_recall_ro') THEN
        CREATE ROLE qa_recall_ro LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer_auth') THEN
        CREATE ROLE pgbouncer_auth LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres_exporter') THEN
        CREATE ROLE postgres_exporter LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'telemetry_ingest') THEN
        CREATE ROLE telemetry_ingest LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer_admin') THEN
        CREATE ROLE pgbouncer_admin LOGIN;
    END IF;
    -- A superuser may act as any role. Another installer has to be a member of
    -- the two roles that own the objects, with the rights of trace_owner.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
        EXECUTE format('GRANT trace_owner, trace_ri_guard TO %I WITH INHERIT TRUE, SET TRUE', current_user);
    END IF;
END $$;

-- Per-role timeouts & memory limits (PG 17 docs advise role-level settings, not global postgresql.conf)
ALTER ROLE mes_app_rw       SET statement_timeout = '10s';
ALTER ROLE mes_app_rw       SET lock_timeout = '3s';
ALTER ROLE mes_app_rw       SET idle_in_transaction_session_timeout = '15s';
ALTER ROLE mes_app_rw       SET transaction_timeout = '5min';

ALTER ROLE edge_ingest_rw   SET statement_timeout = '60s';
ALTER ROLE edge_ingest_rw   SET lock_timeout = '5s';
ALTER ROLE edge_ingest_rw   SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE edge_ingest_rw   SET transaction_timeout = '5min';

-- Non-critical high-frequency sensor stream only (never disable global synchronous_commit)
ALTER ROLE telemetry_ingest SET synchronous_commit = 'local';

-- QA recall role: high work_mem & read-only default (routed to read replica via HAProxy :5001)
ALTER ROLE qa_recall_ro     SET work_mem = '256MB';
ALTER ROLE qa_recall_ro     SET statement_timeout = '5min';
ALTER ROLE qa_recall_ro     SET default_transaction_read_only = on;

-- Dedicated schemas
CREATE SCHEMA IF NOT EXISTS master  AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS mes     AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS trace   AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS audit   AUTHORIZATION trace_owner;
CREATE SCHEMA IF NOT EXISTS archive AUTHORIZATION trace_owner;

-- Required contrib extensions (included in PostgreSQL 17 server/contrib)
CREATE EXTENSION IF NOT EXISTS btree_gist;         -- GiST exclusion for calibration windows
CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA public;  -- RFC 9562 UUIDv7 bytes, see trace.uuidv7()

-- Monitoring only. No table, function or query of the kit needs these, so a
-- server that refuses them gets a WARNING and the installation goes on.
DO $monitoring$
DECLARE
    v_name text;
BEGIN
    FOREACH v_name IN ARRAY ARRAY['pg_stat_statements', 'pgstattuple'] LOOP  -- latency, index bloat inspection
        BEGIN
            EXECUTE format('CREATE EXTENSION IF NOT EXISTS %I', v_name);
        EXCEPTION WHEN insufficient_privilege OR feature_not_supported OR undefined_file THEN
            RAISE WARNING 'Extension % was not created (%). Create it as an administrator if you monitor this server', v_name, SQLERRM;
        END;
    END LOOP;
    BEGIN
        GRANT pg_monitor TO postgres_exporter;
    EXCEPTION WHEN insufficient_privilege THEN
        RAISE WARNING 'postgres_exporter did not get pg_monitor. Grant it as an administrator, or use the monitoring of the provider';
    END;
END $monitoring$;

-- Optional production extension (install postgresql-17-pgaudit first):
-- CREATE EXTENSION IF NOT EXISTS pgaudit;
-- pg_partman, its schema and its login role are set up in 02_partitions_partman.sql,
-- because that role can act as trace_owner. The native path does not create it.

-- PostgreSQL 17 RFC 9562 UUIDv7 generator (48-bit Unix ms + version 7 + variant 10xx + 74 random bits)
-- Placed in trace schema so it never collides with PG 18 pg_catalog.uuidv7() during future upgrades.
SET ROLE trace_owner;

CREATE OR REPLACE FUNCTION trace.uuidv7()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_ts_ms BIGINT := FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT;
    v_bytes BYTEA  := decode(lpad(to_hex(v_ts_ms), 12, '0'), 'hex') || public.gen_random_bytes(10);
BEGIN
    v_bytes := set_byte(v_bytes, 6, (get_byte(v_bytes, 6) & 15) | 112); -- Version 7 (0111xxxx)
    v_bytes := set_byte(v_bytes, 8, (get_byte(v_bytes, 8) & 63) | 128); -- Variant   (10xxxxxx)
    RETURN encode(v_bytes, 'hex')::uuid;
END;
$$;

RESET ROLE;

GRANT USAGE ON SCHEMA trace TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
GRANT EXECUTE ON FUNCTION trace.uuidv7() TO mes_app_rw, edge_ingest_rw, qa_recall_ro;
