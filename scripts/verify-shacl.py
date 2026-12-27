#!/usr/bin/env python3
"""Optional offline GS1 EPCIS 2.0.1 SHACL diagnostic; not a conformance gate."""
import argparse
import hashlib
import importlib.metadata
import json
import math
import stat
from pathlib import Path

GS1 = "https://ref.gs1.org/standards/epcis/2.0.1/"
DIGESTS = {
    "epcis-json-schema.json": "0f46ff694efffd8d8ce840a33dfde84228add11b516b8b258f3200740ae210af",
    "epcis-context.jsonld": "5056c65f991425b1d3a35e35edf4f7d0c7ff56cf688c2912b930f93494713737",
    "epcis-shacl.ttl": "7db2547a7a55e7d6e6f19c0ad472d1f0987ef19f3d04a43b195bca55c0cc7f42",
}
EPCIS = "https://ref.gs1.org/epcis/"
EVENTS = ("ObjectEvent", "AggregationEvent", "AssociationEvent", "TransactionEvent",
          "TransformationEvent")


def read_bounded(path, limit):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
        raise ValueError("expected a bounded regular file")
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("file exceeds size limit")
    return raw


def unique_pairs(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def reject_constant(_):
    raise ValueError("nonfinite JSON number")


def finite_float(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("nonfinite JSON number")
    return value


def load_document(path):
    return json.loads(read_bounded(path, 4 * 1024 * 1024).decode("utf-8"),
                      object_pairs_hook=unique_pairs, parse_constant=reject_constant,
                      parse_float=finite_float)


def references(directory):
    result = {}
    for name, expected in DIGESTS.items():
        raw = read_bounded(directory / name, 1024 * 1024)
        if hashlib.sha256(raw).hexdigest() != expected:
            raise ValueError("reference digest mismatch: " + name)
        result[name] = raw.decode("utf-8")
    return result


def localize(value, context, *, in_context=False):
    """Resolve only pinned context URLs; never pass a remote import to rdflib."""
    if isinstance(value, str) and in_context:
        if value == GS1 + "epcis-context.jsonld":
            return localize(context, context)
        raise ValueError("context outside offline pin")
    if isinstance(value, list):
        return [localize(item, context, in_context=in_context) for item in value]
    if isinstance(value, dict):
        if "@import" in value:
            raise ValueError("JSON-LD imports are outside offline scope")
        return {key: localize(item, context, in_context=(key == "@context"))
                for key, item in value.items()}
    return value


def declared_counts(document):
    """Only the EPCISDocument capture eventList is within declared coverage."""
    if not isinstance(document, dict) or document.get("type") != "EPCISDocument":
        return None
    body = document.get("epcisBody")
    if not isinstance(body, dict) or not isinstance(body.get("eventList"), list):
        return None
    result = {"EPCISDocument": 1, **dict.fromkeys(EVENTS, 0)}
    for event in body["eventList"]:
        if not isinstance(event, dict) or event.get("type") not in EVENTS:
            return None
        result[event["type"]] += 1
    return result


def inspect(document, ref):
    from rdflib import Graph, Namespace, RDF, URIRef
    from rdflib.namespace import SH
    from pyshacl import validate
    from pyshacl.errors import ShapeLoadError, ConstraintLoadError
    import jsonschema

    ns = Namespace(EPCIS)
    result = {
        "report": "epcis-shacl-diagnostic/v1",
        "references": {name: {"url": GS1 + name, "sha256": digest}
                       for name, digest in DIGESTS.items()},
        "engines": {name: importlib.metadata.version(name) for name in
                    ("rdflib", "pyshacl", "jsonschema")},
        "jsonSchema": {}, "coverage": {}, "officialShacl": {},
        "isolatedEventTime": {},
    }
    schema = json.loads(ref["epcis-json-schema.json"])
    formats = jsonschema.FormatChecker()
    if formats.conforms("x_partner:unloading", "uri") or formats.conforms("bad-date", "date-time"):
        raise RuntimeError("URI and date-time format checks unavailable")
    validator = jsonschema.validators.validator_for(schema)(schema, format_checker=formats)
    errors = list(validator.iter_errors(document))
    result["jsonSchema"] = {"status": "violation" if errors else "no_violation",
                            "errorCount": len(errors)}
    shapes = Graph().parse(data=ref["epcis-shacl.ttl"], format="turtle")
    invalid = sorted(str(node) for node in set(shapes.subjects(RDF.type, SH.NodeShape))
                     if (node, SH.path, None) in shapes)
    result["officialShacl"] = {"invalidNodeShapesWithPath": invalid,
                               "invalidNodeShapeCount": len(invalid),
                               "status": "shape_load_error" if invalid else "not_evaluated"}
    result["isolatedEventTime"] = {"status": "not_evaluated",
                                   "scope": "ObjectEvent/EventTimeShape only"}
    declared = declared_counts(document)
    try:
        expanded = localize(document, json.loads(ref["epcis-context.jsonld"])["@context"])
        graph = Graph().parse(data=json.dumps(expanded), format="json-ld",
                              publicID="urn:epcis:offline-diagnostic")
    except Exception as error:
        result["coverage"] = {"status": "expansion_error", "declared": declared,
                              "matched": None, "errorType": type(error).__name__}
        return result
    matched = {name: len(set(graph.subjects(RDF.type, ns[name])))
               for name in ("EPCISDocument", *EVENTS)}
    # Cardinalities are not proof of identity or graph completeness.
    coverage = ("zero_targets" if not sum(matched.values()) else
                "unknown" if declared is None else
                "partial_or_mismatch" if matched != declared else
                "count_match")
    result["coverage"] = {"declared": declared, "matched": matched, "status": coverage}
    if sum(matched.values()):
        try:
            conforms, report_graph, _ = validate(graph, shacl_graph=shapes, inference="none",
                                                  advanced=False, do_owl_imports=False)
            result["officialShacl"]["engineOutcome"] = ("no_violation" if conforms else "violation")
            if not invalid and coverage == "count_match":
                result["officialShacl"]["status"] = result["officialShacl"]["engineOutcome"]
            # Invalid node shapes can never yield an official success, even if an engine tolerates them.
        except (ShapeLoadError, ConstraintLoadError) as error:
            result["officialShacl"].update(status="shape_load_error", engineOutcome=type(error).__name__)
        except Exception as error:
            result["officialShacl"]["engineOutcome"] = type(error).__name__
            if not invalid:
                result["officialShacl"]["status"] = "evaluation_error"
    if coverage != "count_match" or not matched["ObjectEvent"]:
        return result
    # Use only unchanged property triples, in a NEW graph; no repair or full-shape claim.
    prop = ns.EventTimeShape
    wrapper = URIRef("urn:epcis:offline-diagnostic:event-time")
    isolated = Graph()
    for triple in shapes.triples((prop, None, None)):
        isolated.add(triple)
    isolated.add((wrapper, RDF.type, SH.NodeShape))
    isolated.add((wrapper, SH.targetClass, ns.ObjectEvent))
    isolated.add((wrapper, SH.property, prop))
    try:
        conforms, report_graph, _ = validate(graph, shacl_graph=isolated, inference="none",
                                              advanced=False, do_owl_imports=False)
        result["isolatedEventTime"].update(
            status="no_violation" if conforms else "violation",
            focusCount=matched["ObjectEvent"],
            resultCount=len(set(report_graph.subjects(RDF.type, SH.ValidationResult))))
    except Exception as error:
        result["isolatedEventTime"].update(status="evaluation_error", errorType=type(error).__name__)
    return result


MAX_DATASET_FILES = 64


def _match_biz_step(value, target):
    if not isinstance(value, str):
        return False
    return (value == target or
            value.endswith(f"/BizStep-{target}") or
            value.endswith(f":bizstep:{target}"))


def _extract_extension_prefixes(document):
    ctx = document.get("@context")
    items = ctx if isinstance(ctx, list) else ([ctx] if ctx is not None else [])
    prefixes = {}
    for item in items:
        if isinstance(item, dict):
            for key, val in item.items():
                if isinstance(key, str) and not key.startswith("@") and isinstance(val, str):
                    prefixes[key] = val
    return prefixes


def _canonical_event_body(event):
    body = {k: v for k, v in event.items() if k != "recordTime"}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def inspect_dataset(documents, ref=None, names=None):
    """Opt-in multi-graph SHACL-DS dataset diagnostic (arXiv:2505.09198).

    Each input EPCIS document is treated as a distinct named graph
    (`urn:epcis:dataset:graph:<idx>`). Checks cross-graph invariants without
    altering the pinned single-document official SHACL behavior.
    """
    if not isinstance(documents, list) or len(documents) < 1 or len(documents) > MAX_DATASET_FILES:
        raise ValueError(f"dataset diagnostic requires 1..{MAX_DATASET_FILES} documents")
    graphs = []
    # Track assertions across named graphs
    assertions_by_id = {}   # eventID -> list of (graph_iri, canonical_body)
    declarations_by_id = {} # eventID -> list of (graph_iri, corrective_ids)
    prefixes_by_key = {}    # prefix -> dict(uri -> list of graph_iri)
    ship_events = []        # (eventID, epc)
    recv_events = []        # (eventID, epc, graph_iri)

    for idx, doc in enumerate(documents):
        graph_iri = f"urn:epcis:dataset:graph:{idx}"
        doc_bytes = json.dumps(doc, sort_keys=True, separators=(",", ":")).encode("utf-8")
        doc_sha = hashlib.sha256(doc_bytes).hexdigest()
        declared = declared_counts(doc)
        entry = {
            "graph": graph_iri,
            "source": names[idx] if names and idx < len(names) else f"doc-{idx}",
            "sha256": doc_sha,
            "declared": declared,
        }
        if ref is not None:
            entry["singleGraph"] = inspect(doc, ref)
        graphs.append(entry)

        for prefix, ns_uri in _extract_extension_prefixes(doc).items():
            prefixes_by_key.setdefault(prefix, {}).setdefault(ns_uri, []).append(graph_iri)

        body = doc.get("epcisBody") if isinstance(doc, dict) else None
        events = body.get("eventList") if isinstance(body, dict) and isinstance(body.get("eventList"), list) else []
        for ev in events:
            if not isinstance(ev, dict):
                continue
            eid = ev.get("eventID")
            is_decl = "errorDeclaration" in ev
            if isinstance(eid, str) and eid:
                if is_decl:
                    ed = ev.get("errorDeclaration") or {}
                    corr = ed.get("correctiveEventIDs") if isinstance(ed, dict) else []
                    corr_list = [c for c in corr if isinstance(c, str)] if isinstance(corr, list) else []
                    declarations_by_id.setdefault(eid, []).append((graph_iri, corr_list))
                else:
                    assertions_by_id.setdefault(eid, []).append((graph_iri, _canonical_event_body(ev)))

            if is_decl:
                continue
            biz_step = ev.get("bizStep")
            epc_list = ev.get("epcList") if isinstance(ev.get("epcList"), list) else []
            if _match_biz_step(biz_step, "shipping") or _match_biz_step(biz_step, "departing"):
                for epc in epc_list:
                    if isinstance(epc, str):
                        ship_events.append((eid, epc))
            elif _match_biz_step(biz_step, "receiving"):
                for epc in epc_list:
                    if isinstance(epc, str):
                        recv_events.append((eid, epc, graph_iri))

    # Exclude retracted events (those covered by an errorDeclaration) from effective shipping/receiving sets
    retracted_ids = set(declarations_by_id.keys())
    shipped_epcs = {epc for eid, epc in ship_events if not (isinstance(eid, str) and eid in retracted_ids)}
    received_epcs = [(epc, graph_iri, eid) for eid, epc, graph_iri in recv_events
                     if not (isinstance(eid, str) and eid in retracted_ids)]

    violations = []
    advisories = []

    # 1. Cross-graph conflicting event payloads for the same eventID
    for eid in sorted(assertions_by_id):
        rows = assertions_by_id[eid]
        distinct_bodies = {b for _, b in rows}
        distinct_graphs = sorted({g for g, _ in rows})
        if len(distinct_bodies) > 1 and len(distinct_graphs) > 1:
            violations.append({
                "constraint": "CROSS_GRAPH_EVENT_CONFLICT",
                "eventID": eid,
                "graphs": distinct_graphs,
                "detail": "same eventID appears in multiple named graphs with conflicting payloads",
            })

    # 2. Cross-graph dangling errorDeclaration / correctiveEventIDs
    for eid in sorted(declarations_by_id):
        if eid not in assertions_by_id:
            violations.append({
                "constraint": "CROSS_GRAPH_MISSING_ORIGINAL",
                "eventID": eid,
                "graphs": sorted({g for g, _ in declarations_by_id[eid]}),
                "detail": "errorDeclaration retracts an eventID absent from all named graphs in the dataset",
            })
        for graph_iri, corr_ids in declarations_by_id[eid]:
            for cid in corr_ids:
                if cid not in assertions_by_id:
                    violations.append({
                        "constraint": "CROSS_GRAPH_DANGLING_CORRECTION",
                        "eventID": eid,
                        "correctiveEventID": cid,
                        "graphs": [graph_iri],
                        "detail": "errorDeclaration references a correctiveEventID absent from all named graphs",
                    })

    # 3. Cross-graph extension context prefix drift
    for prefix in sorted(prefixes_by_key):
        bindings = prefixes_by_key[prefix]
        if len(bindings) > 1:
            violations.append({
                "constraint": "CROSS_GRAPH_CONTEXT_DRIFT",
                "prefix": prefix,
                "bindings": {uri: sorted(set(gs)) for uri, gs in sorted(bindings.items())},
                "detail": "same extension prefix resolves to different namespace URIs across named graphs",
            })

    # 4. Cross-graph receiving without prior effective shipping in dataset (advisory only)
    for epc, graph_iri, eid in sorted(received_epcs, key=lambda item: (item[0], item[1], item[2] or "")):
        if epc not in shipped_epcs:
            advisories.append({
                "constraint": "CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT",
                "epc": epc,
                "graph": graph_iri,
                "eventID": eid,
                "detail": "receiving event references an EPC with no matching effective shipping/departing event in the dataset",
            })

    return {
        "report": "epcis-shacl-ds-diagnostic/v1",
        "mode": "dataset",
        "graphCount": len(graphs),
        "perGraphOfficialShacl": "evaluated" if ref is not None else "not_requested",
        "graphs": graphs,
        "shaclDs": {
            "status": "violation" if violations else "no_violation",
            "violationCount": len(violations),
            "advisoryCount": len(advisories),
            "violations": violations,
            "advisories": advisories,
        },
        "caveat": "Dataset-level SHACL-DS cross-graph checks inspect structural/referential consistency across supplied named graphs offline; passing does not certify GS1 conformance or physical movement.",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", type=Path, required=False, help="Directory of three pinned GS1 artifacts")
    parser.add_argument("--file", type=Path, action="append", required=True, help="Capture JSON document (repeat with --dataset)")
    parser.add_argument("--dataset", action="store_true", help="Run multi-graph SHACL-DS dataset diagnostic across supplied --file graphs")
    args = parser.parse_args()
    try:
        if args.dataset:
            if len(args.file) > MAX_DATASET_FILES:
                raise ValueError(f"dataset diagnostic supports at most {MAX_DATASET_FILES} --file arguments")
            ref = references(args.local) if args.local else None
            docs = [load_document(p) for p in args.file]
            result = inspect_dataset(docs, ref=ref, names=[p.name for p in args.file])
            print(json.dumps(result, indent=2))
            if ref is not None:
                single_violation = False
                for g in result["graphs"]:
                    sg = g["singleGraph"]
                    if (sg["coverage"]["status"] != "count_match" or
                            sg["officialShacl"]["status"] not in ("violation", "no_violation")):
                        return 2
                    if any(sg[k]["status"] == "violation" for k in ("jsonSchema", "officialShacl", "isolatedEventTime")):
                        single_violation = True
                if single_violation or result["shaclDs"]["status"] == "violation":
                    return 1
                return 0
            return 1 if result["shaclDs"]["status"] == "violation" else 0

        if len(args.file) != 1:
            raise ValueError("multiple --file arguments require --dataset")
        if args.local is None:
            raise ValueError("--local is required unless --dataset is specified")
        result = inspect(load_document(args.file[0]), references(args.local))
    except Exception as error:
        print(json.dumps({"report": "epcis-shacl-diagnostic/v1", "status": "input_or_engine_error",
                          "errorType": type(error).__name__, "message": str(error)
                          if isinstance(error, (ImportError, ValueError, OSError)) else "not evaluated"}))
        return 2
    print(json.dumps(result, indent=2))
    if (result["coverage"]["status"] != "count_match" or
            result["officialShacl"]["status"] not in ("violation", "no_violation")):
        return 2
    return int(any(result[key]["status"] == "violation" for key in
                   ("jsonSchema", "officialShacl", "isolatedEventTime")))


if __name__ == "__main__":
    raise SystemExit(main())
