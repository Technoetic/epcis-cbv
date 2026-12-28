-- ==============================================================================
-- [PG 17 Full Kit 02] Monthly partition upkeep
-- Shared by the installation, the migrations and the daily job in
-- ops/partition_maintenance.sql. Re-runnable.
--
-- Every bound is a UTC month start, whatever time zone the session uses. A
-- partition made by an older kit in another time zone keeps its bounds, and the
-- next one begins exactly where it ends.
--
-- With pg_partman use only trace.partition_health(). Two tools that both create
-- partitions on one table get in each other's way.
-- ==============================================================================

SET ROLE trace_owner;

-- The ranges of one parent that already have a partition of their own.
CREATE OR REPLACE FUNCTION trace.partition_ranges(p_parent regclass)
RETURNS tstzmultirange LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' SET datestyle = 'ISO, YMD'
AS $$
    SELECT coalesce(range_agg(tstzrange(
               CASE WHEN b[1] <> 'MINVALUE' THEN trim(b[1], '''')::timestamptz END,
               CASE WHEN b[2] <> 'MAXVALUE' THEN trim(b[2], '''')::timestamptz END, '[)')), '{}')
    FROM pg_inherits i
    JOIN pg_class c ON c.oid = i.inhrelid
    CROSS JOIN LATERAL regexp_match(pg_get_expr(c.relpartbound, c.oid),
        '^FOR VALUES FROM \((.+)\) TO \((.+)\)$') AS b
    WHERE i.inhparent = p_parent AND b IS NOT NULL
$$;

-- Create the missing partitions for the given months of one parent. Rows of
-- those months that already sit in the default partition move along, because
-- PostgreSQL refuses a new partition while the default one holds its rows.
CREATE OR REPLACE FUNCTION trace.make_month_partitions(p_parent text, p_months date[])
RETURNS TABLE (partition_name text, lower_bound timestamptz, upper_bound timestamptz, moved_rows bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC' SET datestyle = 'ISO, YMD' SET lock_timeout = '5s'
AS $$
DECLARE
    v_parent   regclass;
    v_default  regclass;
    v_key      name;
    v_columns  text;
    v_piece    tstzrange;
    v_low      timestamptz;
    v_high     timestamptz;
    v_month    timestamptz;
    v_name     text;
    v_found    boolean;
    v_detached boolean := false;
BEGIN
    IF p_parent IS NULL OR p_parent NOT IN ('operation_executions', 'test_measurements') THEN
        RAISE EXCEPTION 'Not a monthly partitioned table: %', p_parent USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'partman' AND c.relname = 'part_config') THEN
        EXECUTE 'SELECT EXISTS (SELECT FROM partman.part_config WHERE parent_table = $1)'
            INTO v_found USING 'trace.' || p_parent;
        IF v_found THEN
            RAISE EXCEPTION 'pg_partman already manages trace.%', p_parent
                USING ERRCODE = '55000', HINT = 'Use partman.run_maintenance_proc() for this table.';
        END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('trace.make_month_partitions', 0));

    v_parent := format('trace.%I', p_parent)::regclass;
    SELECT nullif(p.partdefid, 0)::regclass, a.attname INTO v_default, v_key
    FROM pg_partitioned_table p
    JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
    WHERE p.partrelid = v_parent;
    SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO v_columns
    FROM pg_attribute WHERE attrelid = v_parent AND attnum > 0 AND NOT attisdropped;

    FOR v_piece IN
        SELECT unnest(range_agg(tstzrange(m::timestamp AT TIME ZONE 'UTC',
                                          (m + INTERVAL '1 month') AT TIME ZONE 'UTC', '[)'))
                      - trace.partition_ranges(v_parent))
        FROM (SELECT date_trunc('month', d::timestamp) AS m FROM unnest(p_months) d WHERE d IS NOT NULL) months
    LOOP
        v_low := lower(v_piece);
        WHILE v_low < upper(v_piece) LOOP
            -- A few hours left over before a month start, next to a partition
            -- made in another time zone, belong to the month that follows.
            v_month := date_trunc('month', v_low + INTERVAL '1 day');
            v_high := least(v_month + INTERVAL '1 month', upper(v_piece));
            v_name := p_parent || '_p' || to_char(greatest(v_month, date_trunc('day', v_low)), 'YYYYMMDD');
            IF to_regclass(format('trace.%I', v_name)) IS NOT NULL THEN
                RAISE EXCEPTION 'Table trace.% exists but is not the partition for % to %', v_name, v_low, v_high
                    USING ERRCODE = '42P07', HINT = 'Attach it, or move it to the archive schema.';
            END IF;

            EXECUTE format('CREATE TABLE trace.%I (LIKE %s INCLUDING ALL)', v_name, v_parent);
            moved_rows := 0;
            IF v_default IS NOT NULL THEN
                EXECUTE format('SELECT EXISTS (SELECT FROM %s WHERE %I >= $1 AND %I < $2)', v_default, v_key, v_key)
                    INTO v_found USING v_low, v_high;
                IF v_found THEN
                    -- Detached first: a move is no new receipt and no change of
                    -- a record, so neither trigger may see it.
                    IF NOT v_detached THEN
                        EXECUTE format('ALTER TABLE %s DETACH PARTITION %s', v_parent, v_default);
                        v_detached := true;
                    END IF;
                    EXECUTE format('WITH moved AS (DELETE FROM %s WHERE %I >= $1 AND %I < $2 RETURNING %s) '
                                   'INSERT INTO trace.%I (%s) SELECT %s FROM moved',
                                   v_default, v_key, v_key, v_columns, v_name, v_columns, v_columns)
                        USING v_low, v_high;
                    GET DIAGNOSTICS moved_rows = ROW_COUNT;
                END IF;
            END IF;
            EXECUTE format('ALTER TABLE %s ATTACH PARTITION trace.%I FOR VALUES FROM (%L) TO (%L)',
                           v_parent, v_name, v_low, v_high);

            -- The same protection as 05_rls_and_grants.sql and 06_autovacuum.sql.
            EXECUTE format('ALTER TABLE trace.%I ENABLE ROW LEVEL SECURITY', v_name);
            EXECUTE format('ALTER TABLE trace.%I FORCE ROW LEVEL SECURITY', v_name);
            EXECUTE format(
                $p$CREATE POLICY plant_isolation ON trace.%I
                    FOR ALL
                    TO mes_app_rw, edge_ingest_rw, qa_recall_ro
                    USING      (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint)
                    WITH CHECK (plant_id = NULLIF(current_setting('app.plant_id', true), '')::smallint)$p$, v_name);
            EXECUTE format('REVOKE ALL ON trace.%I FROM mes_app_rw, edge_ingest_rw, qa_recall_ro', v_name);
            EXECUTE format('ALTER TABLE trace.%I SET (autovacuum_vacuum_insert_scale_factor = 0.02, '
                           'autovacuum_vacuum_insert_threshold = 1000, autovacuum_analyze_scale_factor = 0.05)', v_name);

            partition_name := v_name;
            lower_bound := v_low;
            upper_bound := v_high;
            RETURN NEXT;
            v_low := v_high;
        END LOOP;
    END LOOP;
    IF v_detached THEN
        EXECUTE format('ALTER TABLE %s ATTACH PARTITION %s DEFAULT', v_parent, v_default);
    END IF;
END;
$$;

-- Have the month of p_from and the p_months after it ready. Returns only what
-- was created, so a daily run normally returns nothing.
CREATE OR REPLACE FUNCTION trace.add_month_partitions(p_months int DEFAULT 24, p_from date DEFAULT NULL)
RETURNS TABLE (partition_name text, lower_bound timestamptz, upper_bound timestamptz, moved_rows bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
AS $$
DECLARE
    v_from   date := date_trunc('month', coalesce(p_from, current_date)::timestamp)::date;
    v_parent text;
BEGIN
    IF p_months IS NULL OR p_months NOT BETWEEN 0 AND 120 THEN
        RAISE EXCEPTION 'Expected 0 to 120 months, got %', p_months USING ERRCODE = '22023';
    END IF;
    FOREACH v_parent IN ARRAY ARRAY['operation_executions', 'test_measurements'] LOOP
        RETURN QUERY SELECT * FROM trace.make_month_partitions(v_parent,
            ARRAY(SELECT (v_from + make_interval(months => n))::date FROM generate_series(0, p_months) n));
    END LOOP;
END;
$$;

-- Move rows from the default partitions into partitions of their months. A
-- scanner with a wrong clock may have sent 1970 or 2099: rows outside the
-- window stay where they are and are counted, never dropped.
CREATE OR REPLACE FUNCTION trace.drain_default_partitions(p_from date DEFAULT NULL, p_until date DEFAULT NULL)
RETURNS TABLE (table_name text, partition_name text, moved_rows bigint, remaining_rows bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
AS $$
DECLARE
    v_from    date := coalesce(p_from, (current_date - INTERVAL '5 years')::date);
    v_until   date := coalesce(p_until, (current_date + INTERVAL '2 years')::date);
    v_parent  text;
    v_default regclass;
    v_key     name;
    v_months  date[];
    v_total   bigint;
    r         record;
BEGIN
    IF v_until <= v_from OR v_until > (v_from + INTERVAL '30 years')::date THEN
        RAISE EXCEPTION 'Expected p_from before p_until and at most 30 years between them' USING ERRCODE = '22023';
    END IF;
    FOREACH v_parent IN ARRAY ARRAY['operation_executions', 'test_measurements'] LOOP
        SELECT nullif(p.partdefid, 0)::regclass, a.attname INTO v_default, v_key
        FROM pg_partitioned_table p
        JOIN pg_attribute a ON a.attrelid = p.partrelid AND a.attnum = p.partattrs[0]
        WHERE p.partrelid = format('trace.%I', v_parent)::regclass;
        CONTINUE WHEN v_default IS NULL;
        EXECUTE format('SELECT array_agg(DISTINCT date_trunc(''month'', %I)::date) FROM %s WHERE %I >= $1 AND %I < $2',
                       v_key, v_default, v_key, v_key) INTO v_months USING v_from, v_until;
        v_total := 0;
        table_name := 'trace.' || v_parent;
        IF v_months IS NOT NULL THEN
            FOR r IN SELECT * FROM trace.make_month_partitions(v_parent, v_months) LOOP
                partition_name := r.partition_name;
                moved_rows := r.moved_rows;
                remaining_rows := NULL;
                v_total := v_total + r.moved_rows;
                RETURN NEXT;
            END LOOP;
        END IF;
        partition_name := v_parent || '_default';
        moved_rows := v_total;
        EXECUTE format('SELECT count(*) FROM %s', v_default) INTO remaining_rows;
        RETURN NEXT;
    END LOOP;
END;
$$;

-- How long the ready partitions last from now on, and what is already in the
-- default partition. warning is NULL when nobody has to act.
CREATE OR REPLACE FUNCTION trace.partition_health(p_warn_days int DEFAULT 60)
RETURNS TABLE (table_name text, ready_until timestamptz, days_left int, default_rows bigint, warning text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
AS $$
DECLARE
    v_parent  text;
    v_default regclass;
BEGIN
    FOREACH v_parent IN ARRAY ARRAY['operation_executions', 'test_measurements'] LOOP
        table_name := 'trace.' || v_parent;
        -- The first gap counts, not the last partition.
        SELECT upper(r) INTO ready_until
        FROM unnest(trace.partition_ranges(table_name::regclass)) r WHERE r @> now();
        ready_until := coalesce(ready_until, now());
        days_left := CASE WHEN isfinite(ready_until)
                          THEN floor(extract(epoch FROM ready_until - now()) / 86400)::int END;
        SELECT nullif(partdefid, 0)::regclass INTO v_default
        FROM pg_partitioned_table WHERE partrelid = table_name::regclass;
        default_rows := 0;
        IF v_default IS NOT NULL THEN
            EXECUTE format('SELECT count(*) FROM %s', v_default) INTO default_rows;
        END IF;
        warning := nullif(concat_ws(', ',
            CASE WHEN days_left < p_warn_days THEN 'READY_PARTITIONS_END_SOON' END,
            CASE WHEN default_rows > 0 THEN 'DEFAULT_PARTITION_HOLDS_ROWS' END,
            CASE WHEN v_default IS NULL THEN 'NO_DEFAULT_PARTITION' END), '');
        RETURN NEXT;
    END LOOP;
END;
$$;

-- These run with the rights of the table owner and see row counts of all plants.
REVOKE EXECUTE ON FUNCTION trace.partition_ranges(regclass) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.make_month_partitions(text, date[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.add_month_partitions(int, date) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.drain_default_partitions(date, date) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION trace.partition_health(int) FROM PUBLIC;

RESET ROLE;
