#!/usr/bin/env python3
"""Optional offline GS1 EPCIS 2.0.1 SHACL diagnostic; not a conformance gate."""
import argparse
import functools
import hashlib
import importlib.metadata
import json
import math
import re
import stat
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, unquote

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

# The prefixes that the EPCIS context itself declares.
PREDECLARED = {
    "epcis": EPCIS, "cbv": "https://ref.gs1.org/cbv/", "cbvmda": "urn:epcglobal:cbv:mda:", "gs1": "https://ref.gs1.org/voc/",
    "rdfs": "http://www.w3.org/2000/01/rdf-schema#", "owl": "http://www.w3.org/2002/07/owl#",
    "xsd": "http://www.w3.org/2001/XMLSchema#", "dcterms": "http://purl.org/dc/terms/",
}
# The context of EPCIS 2.0 under every address where GS1 published it.
GS1_CONTEXT = re.compile(r"https?://(?:ref\.gs1\.org/standards/epcis/(?:2\.0\.[01]/)?|gs1\.github\.io/EPCIS/)epcis-context\.jsonld")
# What stands in front of a colon and is no prefix.
SCHEMES_OF_ADDRESSES = re.compile(r"https?|urn|ni|geo|did|tag|info|mailto|tel", re.I)
# What the text in a field of the standard is. Own fields have a colon in their
# name, and nobody here knows what theirs is.
ADDRESSES = frozenset(
    "eventID correctiveEventIDs parentID transformationID epcList childEPCs inputEPCList outputEPCList epcClass id "
    "bizTransaction source destination deviceID deviceMetadata rawData dataProcessingMethod bizRules uriValue "
    "microorganism chemicalSubstance coordinateReferenceSystem".split())
TERMS = frozenset("bizStep disposition set unset reason type exception component".split())
TIMES = frozenset("eventTime declarationTime time startTime endTime".split())
LEAVES = frozenset(("shipping", "departing", "consigning"))
GOODS = ("epcList", "childEPCs"), ("quantityList", "childQuantityList")

# EPC scheme: application identifier, digits in front of the company prefix,
# digits without the check digit (0 where the reference is free text), parts
# after the reference, and the application identifier of the last part.
SCHEMES = {
    "sgtin": ("01", 1, 13, 1, "21"), "lgtin": ("01", 1, 13, 1, "10"), "upui": ("01", 1, 13, 1, "235"),
    "itip": ("8006", 1, 13, 3, "21"), "sscc": ("00", 1, 17, 0, None), "sgln": ("414", 0, 12, 1, "254"),
    "pgln": ("417", 0, 12, 0, None), "gsrn": ("8018", 0, 17, 0, None), "gsrnp": ("8017", 0, 17, 0, None),
    "gsin": ("402", 0, 16, 0, None), "grai": ("8003", 0, 12, 1, None), "gdti": ("253", 0, 12, 1, None),
    "sgcn": ("255", 0, 12, 1, None), "giai": ("8004", 0, 0, 0, None), "ginc": ("401", 0, 0, 0, None),
    "cpi": ("8010", 0, 0, 1, "8011"),
}
# Application identifier of a key: the form of its value, and which digit is the check digit.
KEYS = {
    "00": (r"\d{18}", 18), "01": (r"\d{14}", 14), "253": (r"\d{13}.{0,17}", 13), "255": (r"\d{13,25}", 13),
    "401": (r"\d{6}.{1,24}", 0), "402": (r"\d{17}", 17), "414": (r"\d{13}", 13), "417": (r"\d{13}", 13),
    "8003": (r"0\d{13}.{0,16}", 14), "8004": (r"\d{6}.{1,24}", 0), "8006": (r"\d{18}", 14),
    "8010": (r"\d{6}.{1,24}", 0), "8017": (r"\d{18}", 18), "8018": (r"\d{18}", 18),
}
# What says more exactly which one is meant, the finest level first.
FINER = {"01": ("21", "235", "10"), "414": ("254",), "8006": ("21", "10"), "8010": ("8011",)}
NAMES_NOTHING = r"22|7040|8019|1[1-35-7]|7006|3[1-6]\d\d"  # a variant, a date or a measure


def _check_digit(digits):
    return str(-sum(int(d) * (1 if i % 2 else 3) for i, d in enumerate(reversed(digits))) % 10)


def _link(ai, value, qualifiers):
    """The GS1 Digital Link of CBV 2.0 section 8.9.2: no company domain, finest level only. None if the number is broken."""
    form, last = KEYS[ai]
    if not re.fullmatch(form, value, re.A) or (last and _check_digit(value[:last - 1]) != value[last - 1]):
        return None
    if ai == "414" and qualifiers.get("254") == "0":  # no extension
        qualifiers = {}
    finest = next((q for q in FINER.get(ai, ()) if q in qualifiers), None)
    return "https://id.gs1.org/" + "/".join(quote(x, safe="") for x in (ai, value, *((finest, qualifiers[finest]) if finest else ())))


def _link_of_urn(text):
    found = re.fullmatch(r"urn:epc:(id|class|idpat):([a-z]+):(\d{6,12})\.(.+)", text, re.I | re.A)
    if not found or found[2].lower() not in SCHEMES:
        return None
    kind, scheme, company = found[1].lower(), found[2].lower(), found[3]
    ai, lead, size, more, last = SCHEMES[scheme]
    reference, *rest = found[4].split(".", more)
    if (kind == "class") != (scheme == "lgtin") or "" in rest:
        return None
    if size:
        if not re.fullmatch(r"\d*", reference, re.A) or len(company + reference) != size:
            return None
        number = reference[:lead] + company + reference[lead:]
        value = ("0" if ai == "8003" else "") + number + _check_digit(number)
    else:
        value = company + unquote(reference)
    if scheme == "itip":
        value, rest = value + "".join(rest[:2]), rest[2:]
    # The class of an asset, a document or a coupon and a place without extension may end here.
    if more and not rest and ai not in ("414", "8003", "253", "255"):
        return None
    if kind == "idpat":
        if rest != ["*"]:
            return None
        rest = []
    serial = unquote(rest[0]) if rest else ""
    return _link(ai, value, {last: serial} if serial else {}) if last else _link(ai, value + serial, {})


def _link_of_address(text):
    """A company may use its own domain, a path in front of the key and a query string behind it."""
    found = re.match(r"https?://([^/?#]*)([^?#]*)", text, re.I)
    if not found:
        return None
    parts, home = [unquote(x) for x in found[2].split("/")[1:]], found[1].lower() == "id.gs1.org"
    if parts and not parts[-1] and not home:
        parts.pop()
    for i in range(0 if home else len(parts) - 2, -1, -1):
        ai, value, rest = parts[i], "".join(parts[i + 1:i + 2]), parts[i + 2:]
        names = rest[::2]
        if ai not in KEYS or len(rest) % 2 or len(set(names)) < len(names) or not all(rest) or \
                not all(x in FINER.get(ai, ()) or re.fullmatch(NAMES_NOTHING, x, re.A) for x in names):
            continue
        if ai == "01" and re.fullmatch(r"\d{8}|\d{12,13}", value, re.A):
            value = value.zfill(14)
        link = _link(ai, value, dict(zip(names, rest[1::2])))
        if link:
            return link
    return None


def _plain(text):
    """One spelling for one address: RFC 3986 section 6.2.2, and small letters in a UUID and a hash."""
    if re.match(r"urn:uuid:|ni:///sha-256;", text, re.I):
        return text.lower()
    text = re.sub(r"^(?:urn:[^:]*|https?://[^/?#]*)", lambda m: m[0].lower(), text, flags=re.I)
    text = re.sub(r"[^\x00-\x7f]+", lambda m: quote(m[0]), text)
    return re.sub(r"%[0-9a-f]{2}", lambda m: unquote(m[0]) if re.fullmatch(r"[\w\-.~]", unquote(m[0]), re.A) else m[0].upper(), text, flags=re.I)


@functools.lru_cache(maxsize=200000)
def _key(text):
    """One key for one thing, as an EPC URN, as a GS1 Digital Link or as any other address."""
    return _link_of_urn(text) or _link_of_address(text) or _plain(text)


def _expand(text, prefixes):
    """The full address of prefix:name, and any other text as it is."""
    prefix, colon, name = text.partition(":")
    base = prefixes.get(prefix, PREDECLARED.get(prefix))
    return base + name if colon and base and not name.startswith("//") else text


def _term(text, prefixes):
    """The short name of a term of the CBV in any of its spellings, and the full address of another one."""
    full = _expand(text, prefixes)
    found = re.fullmatch(r"https://ref\.gs1\.org/cbv/[A-Za-z]+-(\w+)|urn:epcglobal:cbv:(?:bizstep|disp|btt|sdt|er):(\w+)|https://(?:ref\.|www\.)?gs1\.org/voc/(\w+)", full, re.I)
    return found[found.lastindex] if found else full


def _moment(text):
    """The moment that a time names, to the millisecond as the Event Hash of the CBV has it."""
    try:
        time = datetime.fromisoformat(text.upper().replace("Z", "+00:00"))
        return (time + timedelta(microseconds=500)).astimezone(timezone.utc).isoformat(timespec="milliseconds") if time.tzinfo else text
    except (ValueError, OverflowError):
        return text


def _name(field, prefixes):
    """The full name of an own field. Two documents may give one address different prefixes."""
    full = re.sub(r"^urn:epcglobal:cbv:mda:?", PREDECLARED["cbvmda"], _expand(field, prefixes))
    return re.sub(r"^https://(?:www\.)?gs1\.org/voc/", PREDECLARED["gs1"], full)


def _text(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _usual(value, prefixes, key=""):
    """The same for every spelling of a value. The lists of the standard have no order, and an empty one says nothing."""
    own = ":" in key
    if isinstance(value, list):
        items = [_usual(x, prefixes, key) for x in value]
        return items if own else sorted(items, key=_text)
    if isinstance(value, dict):
        return {_name(k, prefixes) if ":" in k else k: _usual(v, prefixes, key if own else k)
                for k, v in value.items() if k != "rdfs:comment" and (own or v != [])}
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if own or not isinstance(value, str):
        return value
    return (_key(_expand(value, prefixes)) if key in ADDRESSES else _term(value, prefixes) if key in TERMS
            else _moment(value) if key in TIMES else value)


def _extract_extension_prefixes(document):
    ctx = document.get("@context") if isinstance(document, dict) else None
    prefixes = {}
    for item in ctx if isinstance(ctx, list) else [ctx]:
        if isinstance(item, dict):
            for key, val in item.items():
                val = val.get("@id") if isinstance(val, dict) else val
                if not key.startswith("@") and ":" not in key and isinstance(val, str):
                    prefixes[key] = val
    return {key: _expand(val, prefixes) for key, val in prefixes.items()}


def _context_addresses(document):
    ctx = document.get("@context") if isinstance(document, dict) else None
    return [x for x in (ctx if isinstance(ctx, list) else [ctx]) if isinstance(x, str)]


def _short_names(value, key=""):
    """Each text that may be prefix:name, and whether it is the name of a field."""
    if isinstance(value, dict):
        for k, v in value.items():
            if ":" in k:
                yield k, True
            yield from _short_names(v, key if ":" in key else k)
    elif isinstance(value, list):
        for x in value:
            yield from _short_names(x, key)
    elif isinstance(value, str) and ":" in value and (key in ADDRESSES or key in TERMS):
        yield value, False


def _events(document):
    """The events of a capture document or of a query answer, or None if it is neither."""
    body = document.get("epcisBody") if isinstance(document, dict) else None
    if isinstance(body, dict) and document.get("type") == "EPCISQueryDocument":
        body = body.get("queryResults")
        body = body.get("resultsBody") if isinstance(body, dict) else None
    elif not isinstance(body, dict) or document.get("type") != "EPCISDocument":
        return None
    events = body.get("eventList") if isinstance(body, dict) else None
    return events if isinstance(events, list) else None


def _goods(event, prefixes):
    """Key and text of the container and of all other goods that an event names."""
    units, amounts = [[x for field in fields if isinstance(event.get(field), list) for x in event[field]] for fields in GOODS]
    many = units + [x.get("epcClass") for x in amounts if isinstance(x, dict)]
    parent, rest = [{_key(_expand(x, prefixes)): x for x in names if isinstance(x, str)} for names in ([event.get("parentID")], many)]
    return parent, rest


def _receipts(rows):
    """What was received without a shipment, and how much was received in all.

    One entry is (row, text of the goods, whether the same item was shipped under
    a number of another kind). A case that was on a shipped pallet was shipped,
    and so was a pallet when all that is on it was shipped.
    """
    inside, shipped, received = {}, set(), []

    def with_contents(keys):
        seen, todo = set(), list(keys)
        while todo:
            x = todo.pop()
            if x not in seen:
                seen.add(x)
                todo.extend(inside.get(x, ()))
        return seen

    for row in sorted(rows, key=lambda x: (x["time"], x["event"]["type"] != "AggregationEvent")):
        event, (parent, goods) = row["event"], _goods(row["event"], row["prefixes"])
        for x in parent if event["type"] == "AggregationEvent" else ():
            if event.get("action") == "DELETE":
                inside[x] = inside.get(x, set()) - set(goods) if goods else set()
            else:
                inside.setdefault(x, set()).update(goods)
        if row["step"] in LEAVES:
            shipped |= with_contents([*parent, *goods])
        elif row["step"] == "receiving":
            # A container stands for what is on it, also when it is unpacked here.
            for x, text in (parent or goods).items():
                received.append((row, x, text, with_contents([x, *goods] if parent else [x]) - {x}))

    levels = {}
    item = re.compile(r"(https://id\.gs1\.org/01/\d{14})(?:/(\d+)/.*)?")
    for x in shipped:
        found = item.fullmatch(x)
        if found:
            levels.setdefault(found[1], set()).add(found[2])
    result = []
    for row, x, text, contents in received:
        if x not in shipped and not (contents and contents <= shipped):
            found = item.fullmatch(x)
            result.append((row, text, bool(found and levels.get(found[1], set()) - {found[2]})))
    return result, len(received)


def inspect_dataset(documents, ref=None, names=None):
    """Opt-in rules across several EPCIS documents.

    Each document is a named graph (`urn:epcis:dataset:graph:<idx>`), after the
    idea of SHACL-DS (arXiv:2505.09198). The rules themselves are written here in
    Python; no SHACL-DS engine runs. The pinned official diagnostic of a single
    document stays as it is.
    """
    if not isinstance(documents, list) or len(documents) < 1 or len(documents) > MAX_DATASET_FILES:
        raise ValueError(f"dataset diagnostic requires 1..{MAX_DATASET_FILES} documents")
    graphs, rows, bindings = [], [], {}
    notes = {"alert": {}, "notice": {}}

    def note(kind, reason, detail, **example):
        entry = notes[kind].setdefault((reason, detail), {"reason": reason, "detail": detail, "count": 0, "examples": []})
        entry["count"] += 1
        if example and len(entry["examples"]) < 5:
            entry["examples"].append(example)

    contexts = [(_extract_extension_prefixes(doc), [x for x in _context_addresses(doc) if not GS1_CONTEXT.fullmatch(x)]) for doc in documents]
    one_context = len({tuple(others) for _, others in contexts}) == 1
    for idx, (own, _) in enumerate(contexts):
        for prefix, address in own.items():
            if prefix not in PREDECLARED:
                bindings.setdefault(prefix, {}).setdefault(address, []).append(f"urn:epcis:dataset:graph:{idx}")

    for idx, doc in enumerate(documents):
        graph_iri = f"urn:epcis:dataset:graph:{idx}"
        source = names[idx] if names and idx < len(names) else f"doc-{idx}"
        sha = hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        events, (own, others) = _events(doc), contexts[idx]
        # A document can forget a prefix that another one declares. It is read as it was surely meant, and somebody has to look.
        prefixes = {**{prefix: next(iter(addresses)) for prefix, addresses in bindings.items() if len(addresses) == 1}, **own}
        if any(sha == g["sha256"] for g in graphs):
            note("notice", "SAME_DOCUMENT_TWICE", "this file has the same content as another one, so comparing the two says nothing", graph=graph_iri, source=source)
        entry = {"graph": graph_iri, "source": source, "sha256": sha,
                 "events": None if events is None else len(events), "declared": declared_counts(doc)}
        if ref is not None:
            entry["singleGraph"] = inspect(doc, ref)
        graphs.append(entry)
        if events is None:
            note("alert", "DOCUMENT_NOT_READ", "this file is no EPCISDocument or EPCISQueryDocument with an eventList, so nothing in it was checked", graph=graph_iri, source=source)
        elif not events:
            note("alert", "NO_EVENTS", "there is no event in this file, so nothing in it was checked", graph=graph_iri, source=source)
        elif len(others) == len(_context_addresses(doc)):
            note("alert", "CONTEXT_NOT_READ", "@context does not name the context of EPCIS 2.0, so the names in this file may mean something else", graph=graph_iri, source=source)

        for place, event in enumerate(events or []):
            at = {"graph": graph_iri, "source": source, "path": f"eventList[{place}]"}
            if not isinstance(event, dict) or event.get("type") not in EVENTS:
                note("alert", "EVENT_NOT_READ", "an entry of the eventList is no event of the standard and was not checked", **at)
                continue
            eid, declaration = event.get("eventID"), event.get("errorDeclaration")
            if "eventID" not in event:
                note("notice", "EVENT_WITHOUT_ID", "eventID is optional in EPCIS. Without one, nobody can tell whether another event contradicts this one", **at)
            elif not isinstance(eid, str) or not eid:
                note("alert", "EVENT_NOT_READ", "eventID is no text, so the event was not compared with others", **at)
                eid = None
            if "errorDeclaration" in event and not isinstance(declaration, dict):
                note("alert", "EVENT_NOT_READ", "errorDeclaration is no object, so nobody can tell whether the event was withdrawn", **at)
                declaration = None
            if "@context" in event:
                note("alert", "EVENT_NOT_READ", "the event has a context of its own, which is not read here, so its short names may mean something else", **at)
            for name, is_field in _short_names(event) if others or bindings.keys() - own.keys() else ():
                prefix, _, rest = name.partition(":")
                if prefix in own or prefix in PREDECLARED or rest.startswith("//") or SCHEMES_OF_ADDRESSES.fullmatch(prefix):
                    continue
                if prefix in bindings:
                    note("alert", "IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT", "a name has a prefix that its document does not declare and another document does. "
                         "It is read with the address from there if there is just one. Declare the prefix in each document", **at, name=name)
                elif others and not (is_field and one_context):
                    note("alert", "UNDECLARED_PREFIX" if is_field else "IDENTIFIER_PREFIX_NOT_READ", "a name may be written with a prefix from the other context address. "
                         "Nothing is fetched, so it is compared as plain text. Declare the prefix in this document", **at, name=name)
            for field, kind in [*((k, list) for fields in GOODS for k in fields), ("bizStep", str), ("eventTime", str), ("parentID", str)]:
                value = event.get(field)
                if field in event and (not isinstance(value, kind) or kind is list and not all(isinstance(x.get("epcClass") if isinstance(x, dict) else x, str) for x in value)):
                    note("alert", "EVENT_NOT_READ", "a field has a value that the standard does not allow there, so the goods, the step or the time of the event are not known", **at, field=field)
            # The content without who recorded it when, and without what the Event Hash leaves out.
            body = _usual({k: v for k, v in event.items() if k not in ("@context", "eventID", "recordTime", "errorDeclaration", "certificationInfo")}, prefixes)
            corrections = declaration.get("correctiveEventIDs", []) if declaration else []
            if not isinstance(corrections, list) or not all(isinstance(x, str) for x in corrections):
                note("alert", "EVENT_NOT_READ", "correctiveEventIDs is no list of texts, so nobody can tell which event replaces this one", **at)
            rows.append({
                "graph": graph_iri, "event": event, "prefixes": prefixes, "eventID": eid, "body": body, "text": _text(body),
                "id": _plain(_expand(eid, prefixes)) if eid else None,
                "declaration": None if declaration is None else _usual(declaration, prefixes, "errorDeclaration"),
                "corrections": {_plain(_expand(x, prefixes)): x for x in corrections if isinstance(x, str)} if isinstance(corrections, list) else {},
                "step": _term(event["bizStep"], prefixes) if isinstance(event.get("bizStep"), str) else None,
                "time": body.get("eventTime") if isinstance(body.get("eventTime"), str) else "",
            })

    violations, advisories = [], []
    by_id = {}
    for row in rows:
        if row["id"]:
            by_id.setdefault(row["id"], []).append(row)

    # 1. Two contents or two declarations under one eventID, also within one document
    for eid in sorted(by_id):
        same = by_id[eid]
        fields = [k for k in sorted({k for row in same for k in row["body"]})
                  if len({_text(row["body"][k]) if k in row["body"] else None for row in same}) > 1]
        if len({_text(row["declaration"]) for row in same if row["declaration"] is not None}) > 1:
            fields.append("errorDeclaration")
        if fields:
            violations.append({
                "constraint": "CROSS_GRAPH_EVENT_CONFLICT",
                "eventID": same[0]["eventID"],
                "graphs": sorted({row["graph"] for row in same}),
                "fields": fields,
                "detail": "one eventID with different content. If these are two events, one of them needs another eventID",
            })

    # 2. Declarations about an event, or with a replacement, that is in no document
    originals = {row["text"] for row in rows if row["declaration"] is None}
    withdrawn = [row for row in rows if row["declaration"] is not None]
    missing = {}
    for row in withdrawn:
        if (all(x["declaration"] is not None for x in by_id[row["id"]]) if row["id"] else row["text"] not in originals):
            missing.setdefault(row["id"] or row["text"], (row["eventID"], set()))[1].add(row["graph"])
    for _, (eid, where) in sorted(missing.items()):
        violations.append({
            "constraint": "CROSS_GRAPH_MISSING_ORIGINAL",
            "eventID": eid,
            "graphs": sorted(where),
            "detail": "errorDeclaration retracts an event that is absent from all named graphs in the dataset",
        })
    dangling = {(row["id"] or row["text"], row["graph"], key): (row["eventID"], text)
                for row in withdrawn for key, text in row["corrections"].items() if key not in by_id}
    for (_, graph_iri, _), (eid, text) in sorted(dangling.items(), key=lambda x: x[0]):
        violations.append({
            "constraint": "CROSS_GRAPH_DANGLING_CORRECTION",
            "eventID": eid,
            "correctiveEventID": text,
            "graphs": [graph_iri],
            "detail": "errorDeclaration references a correctiveEventID absent from all named graphs",
        })

    # 3. One prefix with two addresses. JSON-LD allows it: own fields are compared by their full name above.
    for prefix, addresses in sorted(bindings.items()):
        if len(addresses) > 1:
            advisories.append({
                "constraint": "CROSS_GRAPH_CONTEXT_DRIFT",
                "prefix": prefix,
                "bindings": {uri: sorted(set(gs)) for uri, gs in sorted(addresses.items())},
                "detail": "same extension prefix resolves to different namespace URIs across named graphs. Whoever merges the documents has to rename one",
            })

    # 4. Receipts without a shipment. A copy of an event in a second document is one receipt.
    gone, gone_texts = {row["id"] for row in withdrawn if row["id"]}, {row["text"] for row in withdrawn if not row["id"]}
    effective = {(row["id"], row["text"]) if row["id"] else id(row): row for row in reversed(rows)
                 if row["declaration"] is None and row["id"] not in gone and row["text"] not in gone_texts}
    unmatched, receipts = _receipts(effective.values())
    for row, text, other_level in sorted(unmatched, key=lambda x: (x[1], x[0]["graph"], x[0]["eventID"] or "")):
        if other_level:
            note("notice", "RECEIPT_AT_ANOTHER_LEVEL", "received by serial number and shipped by lot or item number, or the other way round, so nobody can tell from the records whether these are the same goods",
                 graph=row["graph"], eventID=row["eventID"], epc=text)
            continue
        advisories.append({
            "constraint": "CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT",
            "epc": text,
            "graph": row["graph"],
            "eventID": row["eventID"],
            "detail": "no effective shipping, departing or consigning event in the dataset names these goods, a container that held them, or all of their contents",
        })

    shared = sum(len({row["graph"] for row in same}) > 1 for same in by_id.values())
    if rows and not by_id:
        note("alert", "NO_EVENT_ID", "no event has an eventID, so no two versions of an event could be compared")
    elif len(documents) == 1:
        note("notice", "ONE_DOCUMENT", "only one document was given, so nothing was compared with another one")
    elif rows and not shared:
        note("notice", "NO_EVENT_IN_TWO_DOCUMENTS", "no eventID is in two documents, so no two versions of an event were compared")
    alerts, notices = (list(notes[kind].values()) for kind in ("alert", "notice"))
    return {
        "report": "epcis-shacl-ds-diagnostic/v1",
        "mode": "dataset",
        "graphCount": len(graphs),
        "perGraphOfficialShacl": "evaluated" if ref is not None else "not_requested",
        "graphs": graphs,
        "checked": {"events": len(rows), "eventIDs": len(by_id), "eventIDsInSeveralDocuments": shared, "declarations": len(withdrawn),
                    "shipments": sum(row["step"] in LEAVES for row in effective.values()), "receivedGoods": receipts},
        "shaclDs": {
            "status": "violation" if violations else "incomplete" if alerts else "no_violation",
            "violationCount": len(violations),
            "advisoryCount": len(advisories),
            "violations": violations,
            "advisories": advisories,
        },
        "alerts": alerts,
        "notices": notices,
        "reviewRequired": bool(alerts),
        "caveat": "Dataset-level cross-graph checks after the idea of SHACL-DS inspect structural/referential consistency across supplied named graphs offline; they are rules of this script, not a SHACL-DS engine. Passing does not certify GS1 conformance or physical movement.",
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", type=Path, required=False, help="Directory of three pinned GS1 artifacts")
    parser.add_argument("--file", type=Path, action="append", required=True, help="Capture JSON document (repeat with --dataset)")
    parser.add_argument("--dataset", action="store_true", help="Check rules across all --file documents, each one a named graph after the idea of SHACL-DS. "
                        "Exit code 0: no violation, 1: violation, 2: something was not checked")
    args = parser.parse_args()
    try:
        if args.dataset:
            if len(args.file) > MAX_DATASET_FILES:
                raise ValueError(f"dataset diagnostic supports at most {MAX_DATASET_FILES} --file arguments")
            ref = references(args.local) if args.local else None
            docs = [load_document(p) for p in args.file]
            names = [p.name for p in args.file]
            result = inspect_dataset(docs, ref=ref, names=names if len(set(names)) == len(names) else [str(p) for p in args.file])
            print(json.dumps(result, indent=2))
            if result["reviewRequired"]:
                return 2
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
