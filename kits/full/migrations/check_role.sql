-- The first step of from_0_1_0.sql, from_0_2_0.sql and from_0_3_0.sql. Do not run
-- it directly. It stops before the first lock when this role cannot finish the
-- upgrade, and says what is missing.

DO $role$
DECLARE
    v_super  boolean;
    v_bypass boolean;
BEGIN
    IF to_regrole('trace_owner') IS NULL OR to_regrole('trace_ri_guard') IS NULL OR to_regnamespace('trace') IS NULL THEN
        RAISE EXCEPTION 'This is not a Full kit database' USING ERRCODE = '55000';
    END IF;
    SELECT rolsuper, rolbypassrls INTO v_super, v_bypass FROM pg_roles WHERE rolname = current_user;
    IF v_super THEN
        RETURN;
    END IF;
    -- Not to_regclass(): this role may not have USAGE on the schema yet.
    IF NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = to_regnamespace('trace') AND relname = 'ingest_receipts') THEN
        RAISE EXCEPTION 'Only a superuser can upgrade a 0.1.0 database, role % is none', current_user
            USING ERRCODE = '42501', DETAIL = 'The upgrade replaces pgbouncer.user_lookup(), which belongs to the superuser who installed the kit.';
    END IF;
    -- Under FORCE ROW LEVEL SECURITY any other role would see no rows, and the
    -- checks of the upgrade would call a faulty database clean.
    IF NOT v_bypass THEN
        RAISE EXCEPTION 'Run the upgrade as a superuser or a role with BYPASSRLS' USING ERRCODE = '42501';
    END IF;
    -- The upgrade acts as both roles and with their rights. A role that installed
    -- the kit got them from 00_database_roles.sql.
    IF EXISTS (SELECT FROM (VALUES ('trace_owner'), ('trace_ri_guard')) AS v(rol)
               WHERE NOT pg_has_role(current_user, v.rol, 'SET') OR NOT pg_has_role(current_user, v.rol, 'USAGE')) THEN
        RAISE EXCEPTION 'Role % needs the rights of trace_owner and trace_ri_guard for the upgrade', current_user
            USING ERRCODE = '42501',
                  HINT = format('Have an administrator run: GRANT trace_owner, trace_ri_guard TO %I WITH INHERIT TRUE, SET TRUE;', current_user);
    END IF;
END $role$;
