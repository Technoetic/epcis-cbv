-- EPCIS 2.0 capture profile. Neither the SQL nor the CLI retrieves contexts,
-- sensor data or any other links. Validate external documents against GS1
-- schema and business rules as well. Bindings to MES master data are optional.
-- What the reader in epcis/ takes is taken here too, and an event is stored as
-- its author wrote it. Messages and hints are fixed texts without any data of
-- the document, because epcis/postgres.cjs passes them on.
SET ROLE trace_owner;

CREATE OR REPLACE FUNCTION trace.epcis_identifier(v jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    val text := v #>> '{}';
    parts text[];
    digits text;
    n int;
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'string' OR NOT trace.epcis_uri(val) THEN
        RETURN false;
    END IF;
    parts := regexp_match(val COLLATE "C", '^https?://id\.gs1\.org/(00|01|414|417)(/([^/?#]*))?([/?#]|$)', 'i');
    IF parts IS NULL THEN RETURN true; END IF;
    digits := parts[3];
    n := CASE parts[1] WHEN '00' THEN 18 WHEN '01' THEN 14 ELSE 13 END;
    IF digits IS NULL OR length(digits) <> n OR digits COLLATE "C" !~ '^[0-9]+$' THEN RETURN false; END IF;
    RETURN (SELECT sum(substr(digits,i,1)::int * CASE WHEN (n-i)%2 = 1 THEN 3 ELSE 1 END)
            FROM generate_series(1,n) i) % 10 = 0;
END;
$$;

-- An identifier can be written with a prefix of the document, such as ext:dock1.
CREATE OR REPLACE FUNCTION trace.epcis_expand(v jsonb, ext jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN jsonb_typeof(ext->split_part(val,':',1)) = 'string' AND strpos(val,':') > 0 AND substr(val,strpos(val,':')+1,2) <> '//'
        THEN to_jsonb((ext->>split_part(val,':',1)) || substr(val,strpos(val,':')+1)) ELSE v END
    FROM (SELECT v #>> '{}' AS val) s
$$;

-- Own fields are named prefix:name with a declared prefix or by a full address.
-- Inside their values plain names are possible too. The values are not judged.
CREATE OR REPLACE FUNCTION trace.epcis_check_names(obj jsonb, known text, ext jsonb)
RETURNS void LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    own jsonb;
    name record;
    bound boolean;
BEGIN
    IF jsonb_typeof(obj) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Expected an object' USING ERRCODE = '22023';
    END IF;
    own := obj - string_to_array(known,' ');
    IF own = '{}' THEN RETURN; END IF;
    FOR name IN
        SELECT k AS key, false AS nested FROM jsonb_object_keys(own) k
        UNION
        SELECT k, true FROM jsonb_each(own) field, jsonb_path_query(field.value,'strict $.** ? (@.type() == "object")') part, jsonb_object_keys(part) k
    LOOP
        bound := substr(name.key,strpos(name.key,':')+1,2) <> '//' AND (ext ? split_part(name.key,':',1)
            OR split_part(name.key,':',1) IN ('cbv','cbvmda','gs1','rdfs','owl','xsd','dcterms'));
        IF (CASE
            WHEN name.nested AND starts_with(name.key,'@') THEN name.key NOT IN ('@id','@type','@value','@language','@direction')
            WHEN name.key !~ '^[^:[:space:]]+:[^[:space:]]+$' THEN NOT name.nested
            WHEN bound THEN starts_with(trace.epcis_expand(to_jsonb(name.key),ext) #>> '{}','https://ref.gs1.org/epcis/')
            ELSE name.key !~* '^(https?://[^/]|urn:[a-z0-9-]+:.)' OR starts_with(name.key,'https://ref.gs1.org/epcis/')
            END) THEN
            RAISE EXCEPTION 'Unsupported event field or undeclared extension' USING ERRCODE = '22023',
                HINT = 'Name own fields prefix:name and declare the prefix in @context, such as { "ext": "https://example.com/vocab/" }';
        END IF;
    END LOOP;
END;
$$;

-- The short name of a standard term in every spelling that the reader takes:
-- shipping, cbv:BizStep-shipping and https://ref.gs1.org/cbv/BizStep-shipping.
-- Any other value stays as it is written.
CREATE OR REPLACE FUNCTION trace.epcis_term_name(kind text, val text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
    SELECT CASE WHEN starts_with(val,'cbv:' || kind || '-') THEN substr(val,length(kind)+6)
                WHEN starts_with(val,'https://ref.gs1.org/cbv/' || kind || '-') THEN substr(val,length(kind)+26)
                ELSE val END
$$;

CREATE OR REPLACE FUNCTION trace.epcis_term(kind text, v jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    val text := trace.epcis_term_name(kind, v #>> '{}');
    names text;
BEGIN
    names := CASE kind
        WHEN 'BizStep' THEN 'accepting arriving assembling collecting commissioning consigning creating_class_instance cycle_counting decommissioning departing destroying disassembling dispensing encoding entering_exiting holding inspecting installing killing loading other packing picking receiving removing repackaging repairing replacing reserving retail_selling sampling sensor_reporting shipping staging_outbound stock_taking stocking storing transporting unloading unpacking void_shipping'
        WHEN 'Disp' THEN 'active available completeness_verified completeness_inferred conformant container_closed container_open damaged destroyed dispensed disposed encoded expired in_progress in_transit inactive mismatch_instance mismatch_class mismatch_quantity needs_replacement no_pedigree_match non_conformant non_sellable_other partially_dispensed recalled reserved retail_sold returned sellable_accessible sellable_not_accessible stolen unavailable unknown'
        WHEN 'BTT' THEN 'bol cert desadv inv pedigree po poc prodorder recadv rma testprd testres upevt'
        WHEN 'SDT' THEN 'owning_party possessing_party location'
        WHEN 'ER' THEN 'did_not_occur incorrect_data'
    END;
    IF jsonb_typeof(v) = 'string' AND val = ANY(string_to_array(names, ' ')) THEN RETURN val; END IF;
    -- A private term is a web address, a URN or prefix:name, never in a namespace of GS1.
    IF jsonb_typeof(v) = 'string' AND val = v #>> '{}' AND octet_length(val) <= 1000 AND val !~ '[[:space:]<>"]'
       AND val ~* '^(https?://[^/]|urn:[a-z0-9-]+:.|(?!urn:)[^:/?#]+:(?!//).)'
       AND val !~* '^((cbv|gs1|epcis):|urn:epc(global)?:|https?://((ref|ns|id)\.gs1\.org|(www\.)?gs1\.org/(cbv|voc|epcis))([/?#:]|$))' THEN RETURN val; END IF;
    RAISE EXCEPTION 'Invalid or unsupported vocabulary term (%)',kind USING ERRCODE = '22023',
        HINT = 'Use a term of CBV 2.0 for this field, or a private term with a prefix or address of your own';
END;
$$;

CREATE OR REPLACE FUNCTION trace.epcis_check_event(ev jsonb, ext jsonb)
RETURNS void LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    typ text := ev->>'type';
    act text := ev->>'action';
    err jsonb := ev->'errorDeclaration';
    pd jsonb := ev->'persistentDisposition';
    common text := 'type eventID eventTime eventTimeZoneOffset recordTime errorDeclaration certificationInfo bizStep disposition readPoint bizLocation bizTransactionList sourceList destinationList sensorElementList';
    extra text;
    k text;
    item jsonb;
    element jsonb;
    ids text[];
    id text;
    seen text[] := '{}';
    qty numeric;
    meta jsonb;
    inputs int;
    outputs int;
    children int;
    objects int;
BEGIN
    extra := CASE typ
        WHEN 'ObjectEvent' THEN 'action epcList quantityList persistentDisposition ilmd'
        WHEN 'AggregationEvent' THEN 'action parentID childEPCs childQuantityList'
        WHEN 'AssociationEvent' THEN 'action parentID childEPCs childQuantityList'
        WHEN 'TransactionEvent' THEN 'action parentID epcList quantityList'
        WHEN 'TransformationEvent' THEN 'inputEPCList inputQuantityList outputEPCList outputQuantityList transformationID persistentDisposition ilmd'
    END;
    IF extra IS NULL OR NOT trace.epcis_identifier(trace.epcis_expand(ev->'eventID',ext))
       OR NOT coalesce(ev->>'eventTimeZoneOffset' ~ '^[+-]((0[0-9]|1[0-3]):[0-5][0-9]|14:00)$', false)
       OR jsonb_path_exists(ev, '$.**."@context"')
       OR (typ <> 'TransformationEvent' AND (act IS NULL OR act NOT IN ('ADD','OBSERVE','DELETE'))) THEN
        RAISE EXCEPTION 'Invalid event type, ID, context, offset or action' USING ERRCODE = '22023';
    END IF;
    PERFORM trace.epcis_instant(ev->>'eventTime');
    IF ev ? 'recordTime' THEN PERFORM trace.epcis_instant(ev->>'recordTime'); END IF;
    PERFORM trace.epcis_check_names(ev,common || ' ' || extra,ext);
    IF ev ? 'ilmd' THEN PERFORM trace.epcis_check_names(ev->'ilmd','',ext); END IF;
    FOREACH k IN ARRAY ARRAY['readPoint','bizLocation'] LOOP
        IF NOT ev ? k THEN CONTINUE; END IF;
        PERFORM trace.epcis_check_names(ev->k,'id',ext);
        IF NOT trace.epcis_identifier(trace.epcis_expand(ev->k->'id',ext)) THEN
            RAISE EXCEPTION 'Invalid location' USING ERRCODE = '22023';
        END IF;
    END LOOP;
    FOREACH k IN ARRAY ARRAY['parentID','transformationID'] LOOP
        IF ev ? k AND NOT trace.epcis_identifier(trace.epcis_expand(ev->k,ext)) THEN
            RAISE EXCEPTION 'Invalid identifier' USING ERRCODE = '22023';
        END IF;
    END LOOP;
    IF ev ? 'bizStep' THEN PERFORM trace.epcis_term('BizStep', ev->'bizStep'); END IF;
    IF ev ? 'disposition' THEN PERFORM trace.epcis_term('Disp',ev->'disposition'); END IF;
    IF pd IS NOT NULL THEN
        IF jsonb_typeof(pd) <> 'object' OR pd = '{}' OR pd - ARRAY['set','unset'] <> '{}' THEN
            RAISE EXCEPTION 'Expected persistentDisposition set or unset' USING ERRCODE = '22023';
        END IF;
        FOR k IN SELECT jsonb_object_keys(pd) LOOP
            IF jsonb_array_length(pd->k) = 0 THEN
                RAISE EXCEPTION 'Empty disposition list' USING ERRCODE = '22023';
            END IF;
            FOR item IN SELECT value FROM jsonb_array_elements(pd->k) LOOP
                id := trace.epcis_term('Disp',item);
                IF id = ANY(seen) THEN
                    RAISE EXCEPTION 'Repeated or conflicting disposition' USING ERRCODE = '22023';
                END IF;
                seen := array_append(seen,id);
            END LOOP;
        END LOOP;
    END IF;
    FOREACH k IN ARRAY ARRAY['epcList','childEPCs','inputEPCList','outputEPCList',
                             'quantityList','childQuantityList','inputQuantityList','outputQuantityList'] LOOP
        IF NOT ev ? k THEN CONTINUE; END IF;
        ids := '{}';
        FOR item IN SELECT value FROM jsonb_array_elements(ev->k) LOOP
            IF lower(k) LIKE '%quantitylist' THEN
                IF NOT trace.epcis_identifier(trace.epcis_expand(item->'epcClass',ext))
                   OR item - ARRAY['epcClass','quantity','uom'] <> '{}'
                   OR (item ? 'quantity' AND jsonb_typeof(item->'quantity') <> 'number')
                   OR (item ? 'uom' AND (NOT item ? 'quantity' OR jsonb_typeof(item->'uom') <> 'string'
                       OR item->>'uom' COLLATE "C" !~ '^[A-Z0-9]{2,3}$')) THEN
                    RAISE EXCEPTION 'Invalid EPC class, quantity or unit' USING ERRCODE = '22023';
                END IF;
                qty := (item->>'quantity')::numeric;
                IF qty <= 0 OR (NOT item ? 'uom' AND (qty <> trunc(qty) OR qty > 9007199254740991)) THEN
                    RAISE EXCEPTION 'Expected positive amount or integer count' USING ERRCODE = '22023';
                END IF;
                id := item->>'epcClass';
            ELSE
                IF NOT trace.epcis_identifier(trace.epcis_expand(item,ext)) THEN
                    RAISE EXCEPTION 'Invalid EPC or GS1 check digit' USING ERRCODE = '22023';
                END IF;
                id := item #>> '{}';
            END IF;
            -- The standard wants distinct members in these two types only.
            -- One lot on two lines, for example from two pallets, is normal.
            IF id = ANY(ids) OR (k IN ('childEPCs','childQuantityList') AND id = ev->>'parentID') THEN
                RAISE EXCEPTION 'Duplicate or self-referencing child' USING ERRCODE = '22023';
            END IF;
            IF typ IN ('ObjectEvent','TransformationEvent') AND lower(k) NOT LIKE '%quantitylist' THEN
                ids := array_append(ids,id);
            END IF;
        END LOOP;
    END LOOP;
    FOREACH k IN ARRAY ARRAY['source','destination','bizTransaction'] LOOP
        FOR item IN SELECT value FROM jsonb_array_elements(ev->(k || 'List')) LOOP
            IF NOT trace.epcis_identifier(trace.epcis_expand(item->k,ext)) OR item - ARRAY[k,'type'] <> '{}' THEN
                RAISE EXCEPTION 'Invalid business transaction or endpoint' USING ERRCODE = '22023';
            END IF;
            IF item ? 'type' OR k <> 'bizTransaction' THEN
                PERFORM trace.epcis_term(CASE WHEN k='bizTransaction' THEN 'BTT' ELSE 'SDT' END, item->'type');
            END IF;
        END LOOP;
    END LOOP;
    IF ev ? 'sensorElementList' THEN
        FOR element IN SELECT value FROM jsonb_array_elements(ev->'sensorElementList') LOOP
            IF coalesce(jsonb_array_length(element->'sensorReport'),0) = 0
               OR (element ? 'sensorMetadata' AND jsonb_typeof(element->'sensorMetadata') <> 'object') THEN
                RAISE EXCEPTION 'Missing sensor reports or invalid metadata' USING ERRCODE = '22023';
            END IF;
            meta := coalesce(element->'sensorMetadata','{}'::jsonb);
            PERFORM trace.epcis_check_names(element,'sensorMetadata sensorReport',ext);
            PERFORM trace.epcis_check_names(meta,'time deviceID deviceMetadata rawData startTime endTime dataProcessingMethod bizRules',ext);
            -- A time after the event is wrong in a way that the reader reports.
            FOREACH k IN ARRAY ARRAY['time','startTime','endTime'] LOOP
                IF meta ? k THEN PERFORM trace.epcis_instant(meta->>k); END IF;
            END LOOP;
            IF meta ? 'startTime' AND meta ? 'endTime'
               AND trace.epcis_instant(meta->>'startTime') >= trace.epcis_instant(meta->>'endTime') THEN
                RAISE EXCEPTION 'Invalid sensor interval' USING ERRCODE = '22023';
            END IF;
            FOR item IN SELECT value FROM jsonb_array_elements(element->'sensorReport') LOOP
                PERFORM trace.epcis_check_names(item,'type exception deviceID deviceMetadata rawData dataProcessingMethod bizRules time microorganism chemicalSubstance coordinateReferenceSystem value component stringValue booleanValue hexBinaryValue uriValue minValue maxValue meanValue sDev percRank percValue uom',ext);
                IF item ? 'time' THEN PERFORM trace.epcis_instant(item->>'time'); END IF;
                IF jsonb_typeof(item->'type') IS DISTINCT FROM 'string' OR item->>'type' = '' THEN
                    RAISE EXCEPTION 'Missing sensor type' USING ERRCODE = '22023';
                END IF;
            END LOOP;
        END LOOP;
    END IF;
    objects := coalesce(jsonb_array_length(ev->'epcList'),0) + coalesce(jsonb_array_length(ev->'quantityList'),0);
    children := coalesce(jsonb_array_length(ev->'childEPCs'),0) + coalesce(jsonb_array_length(ev->'childQuantityList'),0);
    inputs := coalesce(jsonb_array_length(ev->'inputEPCList'),0) + coalesce(jsonb_array_length(ev->'inputQuantityList'),0);
    outputs := coalesce(jsonb_array_length(ev->'outputEPCList'),0) + coalesce(jsonb_array_length(ev->'outputQuantityList'),0);
    IF (typ = 'ObjectEvent' AND objects = 0 AND NOT (act='OBSERVE' AND ev ? 'readPoint' AND coalesce(jsonb_array_length(ev->'sensorElementList'),0) > 0))
       OR (typ = 'ObjectEvent' AND ev ? 'ilmd' AND act <> 'ADD')
       OR (typ = 'TransactionEvent' AND (coalesce(jsonb_array_length(ev->'bizTransactionList'),0) = 0
           OR (objects=0 AND (act <> 'DELETE' OR ev ? 'parentID'))))
       OR (typ IN ('AssociationEvent','AggregationEvent') AND ((act <> 'DELETE' AND children = 0)
           OR (NOT ev ? 'parentID' AND (typ = 'AssociationEvent' OR act <> 'OBSERVE'))))
       OR (typ = 'TransformationEvent' AND (inputs+outputs = 0
           OR ((inputs = 0 OR outputs = 0) AND NOT ev ? 'transformationID'))) THEN
        RAISE EXCEPTION 'Missing required event identifiers, parent, transaction or transformation side'
            USING ERRCODE = '22023';
    END IF;
    IF err IS NOT NULL THEN
        PERFORM trace.epcis_check_names(err,'declarationTime reason correctiveEventIDs',ext);
        -- It can be older than the event: the wrong time may lie ahead.
        PERFORM trace.epcis_instant(err->>'declarationTime');
        IF err ? 'reason' THEN PERFORM trace.epcis_term('ER',err->'reason'); END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(err->'correctiveEventIDs') LOOP
            IF NOT trace.epcis_identifier(trace.epcis_expand(item,ext)) OR item = ev->'eventID' THEN
                RAISE EXCEPTION 'Invalid or self-referencing corrective event ID' USING ERRCODE = '22023';
            END IF;
        END LOOP;
    END IF;
END;
$$;

-- One transaction per document by default. The proceed policy isolates
-- independent events in subtransactions. Correction sets remain atomic.
CREATE OR REPLACE FUNCTION trace.capture_epcis(p_plant int, p_doc jsonb, p_policy text DEFAULT 'rollback')
RETURNS TABLE (inserted int, replayed int, declared int, rejected int, errors jsonb)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    ext jsonb;
    entry record;
    payload jsonb := p_doc #> '{epcisBody,eventList}';
    ev jsonb;
    eid text;
    err jsonb;
    stored trace.epcis_events%ROWTYPE;
    bad boolean;
    advice text;
BEGIN
    IF p_plant IS NULL OR p_plant IS DISTINCT FROM nullif(current_setting('app.plant_id', true),'')::int THEN
        RAISE EXCEPTION 'EPCIS plant scope mismatch' USING ERRCODE = '42501';
    END IF;
    IF p_policy IS NULL OR p_policy NOT IN ('rollback','proceed')
       OR p_doc->>'type' IS DISTINCT FROM 'EPCISDocument' OR NOT coalesce((p_doc->'schemaVersion')::text ~ '^"2\.0(\.[0-9]+)*"$',false)
       OR jsonb_typeof(payload) IS DISTINCT FROM 'array' OR jsonb_array_length(payload) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'Expected a supported EPCIS 2.0 envelope, policy and 1..1000 events' USING ERRCODE = '22023',
            HINT = 'Send an EPCISDocument with schemaVersion 2.0 and 1 to 1000 events in epcisBody.eventList';
    END IF;
    ext := trace.epcis_prefixes(p_doc->'@context');
    PERFORM trace.epcis_instant(p_doc->>'creationDate');
    IF p_policy = 'proceed' AND EXISTS (SELECT FROM jsonb_array_elements(payload) WHERE value ? 'errorDeclaration') THEN
        RAISE EXCEPTION 'Correction sets require rollback policy' USING ERRCODE = '22023',
            HINT = 'Capture error declarations and their replacements as a whole';
    END IF;
    PERFORM pg_advisory_xact_lock(1162888019, p_plant);
    -- An answer for the whole plant has one address for each prefix. GS1 itself
    -- writes the one of cbvmda in two ways.
    IF ext - 'cbvmda' <> '{}' AND EXISTS (SELECT FROM trace.epcis_events e, jsonb_each(ext - 'cbvmda') x WHERE e.plant_id=p_plant
        AND e.prefixes ? x.key AND e.prefixes->x.key <> x.value) THEN
        RAISE EXCEPTION 'Extension namespace collision' USING ERRCODE = '23505',
            HINT = 'A prefix of this document has another address in this plant, or a field another type. Compare @context with the one in the answer of a query, and use another prefix in this document';
    END IF;
    inserted := 0;
    replayed := 0;
    declared := 0;
    rejected := 0;
    errors := '[]';
    FOR entry IN SELECT value, ordinality FROM jsonb_array_elements(payload) WITH ORDINALITY
                 ORDER BY (value ? 'errorDeclaration'), ordinality LOOP
        BEGIN
            ev := entry.value;
            PERFORM trace.epcis_check_event(ev,ext);
            eid := ev->>'eventID';
            err := ev->'errorDeclaration';
            SELECT * INTO stored FROM trace.epcis_events e WHERE e.plant_id=p_plant AND e.event_id=eid;
            IF NOT FOUND THEN
                IF err IS NOT NULL THEN
                    RAISE EXCEPTION 'Capture original before declaration or in the same document' USING ERRCODE = '23503',
                        HINT = 'The event that this declaration withdraws is not stored. Capture it first, without errorDeclaration, or put it into this document';
                END IF;
                INSERT INTO trace.epcis_events(plant_id,event_id,event_at,body,prefixes)
                    VALUES(p_plant,eid,trace.epcis_instant(ev->>'eventTime'),ev,ext);
                inserted := inserted + 1;
            ELSIF stored.body - 'recordTime' IS DISTINCT FROM ev - ARRAY['recordTime','errorDeclaration']
               OR trace.epcis_prefix_lost(ev,stored.prefixes,ext) THEN
                RAISE EXCEPTION 'EPCIS eventID reused with different body or namespace' USING ERRCODE = '23505',
                    HINT = 'The stored event with this eventID has other content or another spelling. Send it exactly as it was captured, or give a new event its own eventID. To correct a stored event, withdraw it with an errorDeclaration';
            ELSIF err IS NULL OR stored.declaration = err THEN
                replayed := replayed + 1;
            ELSIF stored.declaration IS NOT NULL THEN
                RAISE EXCEPTION 'Cannot replace an error declaration' USING ERRCODE = '23505',
                    HINT = 'This event is already withdrawn by another declaration, and that one stays. If the replacement was wrong too, withdraw the replacement with a declaration of its own';
            ELSE
                IF EXISTS (SELECT FROM jsonb_array_elements_text(err->'correctiveEventIDs') x
                    WHERE NOT EXISTS (SELECT FROM trace.epcis_events e WHERE e.plant_id=p_plant AND e.event_id=x.value)) THEN
                    RAISE EXCEPTION 'Missing corrective event' USING ERRCODE = '23503',
                        HINT = 'An event in correctiveEventIDs is not stored. Capture the replacement first, or put it into this document';
                END IF;
                -- Only a path back to this newly declared node can close a
                -- cycle. UNION also bounds the work on reconverging paths.
                WITH RECURSIVE walk(id) AS (
                    SELECT value COLLATE "C" FROM jsonb_array_elements_text(err->'correctiveEventIDs')
                    UNION
                    SELECT c.corrective_id FROM walk w JOIN trace.epcis_corrections c
                      ON c.plant_id=p_plant AND c.event_id=w.id
                ) SELECT EXISTS (SELECT FROM walk WHERE id=eid) INTO bad;
                IF bad THEN
                    RAISE EXCEPTION 'Cyclic corrective events' USING ERRCODE = '22023',
                        HINT = 'The replacement was itself replaced by this event. Name a new event as the replacement';
                END IF;
                UPDATE trace.epcis_events SET declaration=err WHERE plant_id=p_plant AND event_id=eid;
                declared := declared + 1;
            END IF;
        EXCEPTION WHEN data_exception OR unique_violation OR foreign_key_violation THEN
            IF p_policy = 'rollback' THEN
                GET STACKED DIAGNOSTICS advice = PG_EXCEPTION_HINT;
                RAISE EXCEPTION USING MESSAGE = SQLERRM, ERRCODE = SQLSTATE, DETAIL = 'eventList[' || entry.ordinality-1 || ']',
                    HINT = coalesce(nullif(advice,''),'Check the event at this place');
            END IF;
            rejected := rejected + 1;
            errors := errors || jsonb_build_array(jsonb_build_object('index',entry.ordinality-1,'sqlstate',SQLSTATE,'message',SQLERRM));
        END;
    END LOOP;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION trace.capture_epcis(int,jsonb,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION trace.capture_epcis(int,jsonb,text) TO mes_app_rw;
RESET ROLE;
