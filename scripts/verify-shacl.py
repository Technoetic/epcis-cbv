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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", type=Path, required=True, help="Directory of three pinned GS1 artifacts")
    parser.add_argument("--file", type=Path, required=True, help="One capture JSON document")
    args = parser.parse_args()
    try:
        result = inspect(load_document(args.file), references(args.local))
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
