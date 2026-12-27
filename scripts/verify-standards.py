#!/usr/bin/env python3
"""Compare public synthetic fixtures to pinned GS1 standards. Uploads no input."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[1]
GS1 = "https://ref.gs1.org/standards/epcis/2.0.1/"
GIT = "https://raw.githubusercontent.com/gs1/"
# The example documents of GS1 at a pinned commit. They are not copied into this
# repository, because their licence does not mention redistribution.
EXAMPLES_AT = GIT + "EPCIS/6f71468231838e424bb5dfa836e006e8dc69615c/JSON/"
EXAMPLES = {
    "AssociationEvent/AssociationEvent-a.jsonld":
        "e7fdbc51961a36253694808235122a3cd54421c0cb55b0477b4efecae44f3855",
    "AssociationEvent/AssociationEvent-b.jsonld":
        "2c0b73a00284749e34568091ea73293cbee30d68357f870437d4964d8a4ad4bd",
    "AssociationEvent/AssociationEvent-c.jsonld":
        "c2e3f925b39ddfa53122ac2e741dfb00f1312740cd3432704e20535eae3b82da",
    "AssociationEvent/AssociationEvent-d.jsonld":
        "c812af77a0f6b6be00ed86f6f85270cf0cb6d7749578e3353b46a3c5c485c416",
    "AssociationEvent/AssociationEvent-e.jsonld":
        "8df34ec704d7e38269b71a3aa0adf49963e41f3f8e0513af4af2a4252960afc3",
    "AssociationEvent/AssociationEvent-f.jsonld":
        "6cc47af3a9e4a3f2e1615da466f2ef87c130a4cbca2ee31569a9826cb45307b3",
    "AssociationEvent/AssociationEvent-g.jsonld":
        "0bc098d85b63b5dfc0ee4a8862f04120ad90a5c1d5d19db5f4045285f5ac1298",
    "AssociationEvent/AssociationEvent-h.jsonld":
        "f251224688eed41b272889c0eeb19668a52ad6a686fb5a695fbf6e8c88eb995b",
    "EPCISQueryDocument.jsonld":
        "a79acff4134e9939298755a9e9ef61e02bf51f6f8c20f8cd8055710edf43216c",
    "Example-TransactionEvents-2020_07_03y.jsonld":
        "cc0ed1033089f7fbd45e107d50b809af0354ca139262b971683d49b349845e94",
    "Example-Type-sourceOrDestination,measurement,bizTransaction.jsonld":
        "62d732994332e4b1bd68f89df6c7357ca91558a4414af569c99bb5b02eb5132c",
    "Example_9.6.1-ObjectEvent-with-pseudo-SBDH-headers.jsonld":
        "a1881e5673c0913bcc9094f23182293dd1b0dabf37399c5451cc63bd91c3124e",
    "Example_9.6.1-ObjectEvent.jsonld":
        "9ee67e724585b05c546150aa8aca57215cf14e40e9e393d0916773c92f9eb85f",
    "Example_9.6.1-with-comment.jsonld":
        "5e777261d38ad4652183dc4222d3f8b36145c4814ab980326a6dd9b7db4ac132",
    "Example_9.6.2-ObjectEvent.jsonld":
        "ef81701963204ceebea4482803cdf12d52ff4ba03c1417acb6a032de356cf264",
    "Example_9.6.3-AggregationEvent.jsonld":
        "93abd7cc49a876eaf240ada38be1a383175e4d8aca0f7b4a7be36b9c8372efcb",
    "Example_9.6.4-TransformationEvent.jsonld":
        "2c417de9d2d31b697c99e5c8c120d2a94ae69204c1a7bc99a309fd86ac91b53d",
    "PersistentDisposition-example.jsonld":
        "3b245cf1e6994b9523befa62e79b5040a543b6b5f33cced9925ff072f99b7ce7",
    "WithDigitalLinkID/Example_9.6.1-ObjectEventWithDigitalLink.jsonld":
        "a685017a818969736a9b94b19940b9d13b98c4fcb0ce29fc08add8ce7040e3a8",
    "WithDigitalLinkID/Example_9.6.2-ObjectEventWithDigitalLink.jsonld":
        "114767f2d9d4632515717c5fe60ec7c5b3d4680a61e97cd10a0b04a7ca65e8a1",
    "WithDigitalLinkID/Example_9.6.3-AggregationEventWithDigitalLink.jsonld":
        "8385a8736970e6409de2dd25abf33d95ef227642c49c844ca13d0c56bf64d318",
    "WithDigitalLinkID/Example_9.6.4-TransformationEventWithDigitalLink.jsonld":
        "262f2bd276a33fbf084eed8e3e2d0978898678c6c61676d45d75f00706d00b24",
    "WithErrorDeclaration/ErrorDeclarationAndCorrectiveEvent.jsonld":
        "d7cb49eda1c3be1fa7892dabb71f68786381459d1ac860eb7564f04dd8e49228",
    "WithErrorDeclaration/Example_9.6.1-ObjectEvent-with-error-declaration.jsonld":
        "c0d55fd53ef45079bda66382fb878004939f7df723a1edbf045e275813f8e257",
    "WithFullCombinationOfFields/aggregation_event_all_possible_fields.jsonld":
        "6a0cc305713a48f8d93730a6b84e9e548353846adfd657986b0b2f3c120aced4",
    "WithFullCombinationOfFields/association_event_all_possible_fields.jsonld":
        "289ae99226cb151418595c8ad74679cb4e2ce6c835dcb2014e5b4325991e7370",
    "WithFullCombinationOfFields/object_event_all_possible_fields.jsonld":
        "77ec0db796964baa59a6b236b0d35689e3ad553ca379c32e47d946933d6ed30c",
    "WithFullCombinationOfFields/transaction_event_all_possible_fields.jsonld":
        "f48387754204f734b984115b8932d69cc6deafe2e3a2d377efabf1c62349bdf9",
    "WithFullCombinationOfFields/transformation_event_all_possible_fields.jsonld":
        "5e6d0817370f9fd234fe90dcb9cca8deaad872a614fab8c586bc96a506757e40",
    "WithSensorData/SensorDataExample1.jsonld":
        "a60490e95ace24f39943b95f0c68bd3fc3f9d6a2c7aa4aa95c39cac837b6e93d",
    "WithSensorData/SensorDataExample10.jsonld":
        "fbcdecede73177057dcf55d8add41e1c84b0dac1281c3808581ae5ea7e0f20f9",
    "WithSensorData/SensorDataExample11.jsonld":
        "5292ccab57dd1a5fba0a243415a48cefd53223cd5145228900d1e4776974cbed",
    "WithSensorData/SensorDataExample12.jsonld":
        "78e4703406ca1d2ddc1fce4bd8b62ccab018f92c02f403cdb530050ff40bf969",
    "WithSensorData/SensorDataExample13.jsonld":
        "462fc5ad6cc9e077c8db31b0d701ce6d2aa0961cad718d5797c66118fca58dab",
    "WithSensorData/SensorDataExample14.jsonld":
        "a3b104a41bca5f4c650bdefdbd0816ee50dc3e6ae0eb8e58b8ab432aee97fbf2",
    "WithSensorData/SensorDataExample15.jsonld":
        "36fda9fc6e39571c60b94dc5ace836634042fd007bc39e34fefb47d83e5fa0b2",
    "WithSensorData/SensorDataExample16.jsonld":
        "1f90b07b27b6421c5b58aa2dba5b59c4ad5267c53013f62c7a86d21cb3c90f6a",
    "WithSensorData/SensorDataExample17.jsonld":
        "d8c578f213ac26935e7a279a060db50ff71ef03a204cd6f273f61be890ca17f8",
    "WithSensorData/SensorDataExample1b.jsonld":
        "d0cae3135d80d0cbcabe485526f8028b2dccaa5192b988e20dfa024321b22e5a",
    "WithSensorData/SensorDataExample2.jsonld":
        "a45c025193345df9fbb283ce1fcb392ffd13eca4ee5cbec0db815d05b19a2f78",
    "WithSensorData/SensorDataExample3.jsonld":
        "151e0921a6784f55cf07f6483f41e87d67f865640025497079d579044e0ee82b",
    "WithSensorData/SensorDataExample4.jsonld":
        "e38de3053e3ceb8a42b1283ec9e4505c0849c1e21cd906776b4130778926e4bb",
    "WithSensorData/SensorDataExample5.jsonld":
        "e7bb5dd5dfd90632bfda9535d1363a6eeffc2818979ce9df0ca588d855cf6d55",
    "WithSensorData/SensorDataExample6.jsonld":
        "7cfb494df70e02527da61f39b662f4af466166de235e87fbd9bd282e0f83ba86",
    "WithSensorData/SensorDataExample7.jsonld":
        "ef99aa87e860cf8f6c6b9f0b3ddb9468707195cf4a2a386a40b525d2358e2eb3",
    "WithSensorData/SensorDataExample8.jsonld":
        "b99cb2f24976ec94c466ec4b5be2ffff1d254c12e481440aeae0a658e216fb44",
    "WithSensorData/SensorDataExample9.jsonld":
        "d3266245fa20874a32ffc0becbcbf1bc4d6f48ac0a797f663bd9cf60b49dedbb",
}
# Every AI that digitallink.cjs reads in an identifier.
KEYS = set("00 01 10 21 235 253 254 255 401 402 414 417 8003 8004 8006 8010 8011 8017 8018".split())
REFERENCES = {
    "cbv-ontology.ttl": (GS1 + "cbv-ontology.ttl",
        "9d41ff84c2b298ca0247ac72a26dc4ad92ca30efc5d34e3f67c65a13a72ca289"),
    "epcis-json-schema.json": (GS1 + "epcis-json-schema.json",
        "0f46ff694efffd8d8ce840a33dfde84228add11b516b8b258f3200740ae210af"),
    "query-schema.json": (GS1 + "query-schema.json",
        "4b5583c9a0a715324594617f3cf6744f4f930568484f7df8fb7aa81819355341"),
    "epcis-shacl.ttl": (GS1 + "epcis-shacl.ttl",
        "7db2547a7a55e7d6e6f19c0ad472d1f0987ef19f3d04a43b195bca55c0cc7f42"),
    "epcis-context.jsonld": (GS1 + "epcis-context.jsonld",
        "5056c65f991425b1d3a35e35edf4f7d0c7ff56cf688c2912b930f93494713737"),
    "gs1-syntax-dictionary.txt": (
        GIT + "gs1-syntax-dictionary/19a3288d0a882f69217095d184dbf49f1f4c0b49/gs1-syntax-dictionary.txt",
        "1ea02f4e3b81d3092e095987600e01c7fd55310f4da5181f5a070262ff6ffc94",
    ),
    "lint_cset82.c": (
        GIT + "gs1-syntax-engine/557b967ff464bfbd602f2eff5fc945bff4a363d9/src/c-lib/syntax/lint_cset82.c",
        "baabe753e097129a9597798de9b0b117f4ccde21e6cb38db35b2288432803740",
    ),
}


def read_reference(name, local):
    if name in EXAMPLES:
        url = EXAMPLES_AT + urllib.parse.quote(name)
        digest = EXAMPLES[name]
        local = local and local / "JSON"
    else:
        url, digest = REFERENCES[name]
    if local:
        data = (local / name).read_bytes()
    else:
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=25) as response:
                    data = response.read(1_000_000)
                break
            except urllib.error.HTTPError as error:
                if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 2:
                    raise
            except (TimeoutError, urllib.error.URLError):
                if attempt == 2:
                    raise
            time.sleep(1 + attempt)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Digest mismatch for {name}")
    return data.decode("utf8")


def check_terms(context, ontology):
    report = context["sensorElementList"]["@context"]["sensorReport"]["@context"]
    expected = {
        "BizStep": context["bizStep"]["@context"],
        "Disp": context["disposition"]["@context"],
        "SDT": context["sourceList"]["@context"]["type"]["@context"],
        "BTT": context["bizTransactionList"]["@context"]["type"]["@context"],
        "ER": context["errorDeclaration"]["@context"]["reason"]["@context"],
        "MeasurementType": report["type"]["@context"],
        "SensorAlertType": report["exception"]["@context"],
        "Comp": report["component"]["@context"],
    }
    entries = json.loads(subprocess.check_output([
        "node", "-e", "console.log(JSON.stringify(require('./kits/full/epcis/cbv/catalog.cjs').entries))"
    ], cwd=ROOT))
    sql = (ROOT / "kits/full/sql/03_epcis_capture.sql").read_text("utf8")
    if set(expected) != {row["group"] for row in entries} or len(entries) != 180:
        raise AssertionError("Unexpected local vocabulary groups or size")
    pairs = set()
    for kind, mapping in expected.items():
        voc = kind in ("MeasurementType", "SensorAlertType")
        prefix = "gs1:" if voc else f"cbv:{kind}-"
        terms = {key for key, iri in mapping.items() if iri == prefix + key}
        rows = [r for r in entries if r["group"] == kind]
        stored = [r["term"] for r in rows]
        if sorted(terms) != sorted(stored):
            raise AssertionError(f"Check the {kind} terms against the GS1 context")
        if not voc and kind != "Comp" and f"WHEN '{kind}' THEN '{' '.join(stored)}'" not in sql:
            raise AssertionError(f"Review the SQL {kind} vocabulary")
        for row in rows:
            name = row["term"]
            namespace, local = mapping[name].split(":")
            if row["web"] != context[namespace] + local or not row["labelKo"].strip():
                raise AssertionError(f"Review the web IRI or label of {kind} {name}")
            if voc:
                if row["urn"] is not None:
                    raise AssertionError(f"Unexpected CBV URN for {name}")
                continue
            block = re.search(r"(?ms)^cbv:" + re.escape(local) + r"\s+.*?(?=\n\n|\Z)", ontology)
            if not block or re.findall(r"owl:sameAs\s+<([^>]+)>", block.group()) != [row["urn"]]:
                raise AssertionError(f"Review the typed URN for {kind} {name}")
            pairs.add(row["urn"])
    if len(pairs) != 106:
        raise AssertionError("Expected 106 distinct CBV URN pairs")


def check_keys(dictionary):
    """Compare the lengths and check digits of digitallink.cjs with the dictionary."""
    def digits(count):
        base = ("0952012345678901234567890")[:count - 1]
        total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(reversed(base)))
        return base + str(-total % 10)

    found, rows = set(), []
    for line in dictionary.splitlines():
        match = re.match(r"(\d{2,4})\s+[*?]*\s+((?:\[?[NXY][\d.]+[\w,]*\]?\s)+)", line)
        if not match or match.group(1) not in KEYS:
            continue
        ai, longest, shortest, last = match.group(1), "", "", None
        found.add(ai)
        for part in match.group(2).split():
            kind, open_end, size = re.match(r"\[?([NXY])(\.\.)?(\d+)", part).groups()
            size = int(size)
            if "csum" in part:
                value = digits(size)
                rows.append([ai, longest + value[:-1] + str((int(value[-1]) + 1) % 10), False])
            elif "pieceoftotal" in part:
                value = "0102"
                rows.append([ai, longest + "0302", False])
            elif "zero" in part.split(","):
                value = "0"
            elif open_end:
                value = ("9520123" if "gcppos1" in part else "")
                value += ("1" if kind == "N" else "A") * (size - len(value))
                last = value[-1]
            else:
                raise AssertionError(f"Review the format {part} of AI {ai}")
            longest += value
            if not part.startswith("["):
                shortest += value
        rows += [[ai, longest, True], [ai, shortest, True], [ai, longest + (last or "1"), False]]
        if kind == "N" and open_end:
            rows.append([ai, longest[:-1] + "A", False])
    if found != KEYS:
        raise AssertionError(f"Missing in the dictionary: {sorted(KEYS - found)}")
    answers = json.loads(subprocess.check_output([
        "node", "-e", "const { RULES, problemOf } = require('./kits/full/epcis/digitallink.cjs');"
        "const rows = JSON.parse(require('node:fs').readFileSync(0));"
        "console.log(JSON.stringify([Object.keys(RULES), rows.map(([ai, value]) => !problemOf(ai, value))]))"
    ], input=json.dumps(rows).encode("utf8"), cwd=ROOT))
    if set(answers[0]) != KEYS:
        raise AssertionError("The identifier rules cover other AIs than this check")
    for (ai, value, expected), actual in zip(rows, answers[1]):
        if actual != expected:
            raise AssertionError(f"AI {ai} {value}: the dictionary says {expected}")
    return len(rows)


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--download", action="store_true", help="Fetch six digest-pinned GS1 files into memory")
    mode.add_argument("--local", type=Path, help="Directory of the same six reference files")
    parser.add_argument("--examples", action="store_true", help="Also check the 47 pinned example documents of GS1 and the SHACL diagnostic")
    args = parser.parse_args()
    formats = jsonschema.FormatChecker()
    if formats.conforms("x_partner:unloading", "uri") or formats.conforms("bad-date", "date-time"):
        raise RuntimeError("URI and date-time checks are required. Install test/requirements.txt.")
    schema = json.loads(read_reference("epcis-json-schema.json", args.local))
    validator = jsonschema.validators.validator_for(schema)(schema, format_checker=formats)
    queries = json.loads(read_reference("query-schema.json", args.local))
    q_validator = jsonschema.validators.validator_for(queries)(queries, format_checker=formats)
    fixtures = ROOT / "kits/full/examples/epcis"
    names = ("transformation", "correction", "cold-chain", "links", "r7", "r7-correction")
    types = set()
    for name in names:
        doc = json.loads((fixtures / (name + ".json")).read_bytes())
        validator.validate(doc)
        types.update(e["type"] for e in doc["epcisBody"]["eventList"])
        del doc["epcisBody"]["eventList"][0]["eventTimeZoneOffset"]
        if validator.is_valid(doc):
            raise AssertionError("Expected a missing event offset to fail the reference schema")
    if len(types) != 5:
        raise AssertionError("Missing event type in capture examples")
    cbv = fixtures.parent / "cbv"
    for name in ("base", "route", "check", "temp", "xyz", "fix"):
        file = cbv / (name + ".json")
        validator.validate(json.loads(file.read_bytes()))
        web = subprocess.check_output([
            "node", str(ROOT / "scripts/epcis.cjs"), "cbv", "normalize", "--file", str(file), "--to", "web"
        ], cwd=cbv)
        validator.validate(json.loads(web))
    q_validator.validate(json.loads((fixtures / "r7-query.json").read_bytes()))
    for where in ([], ["--where", "r7-query.json"]):
        result = subprocess.check_output([
            "node", str(ROOT / "scripts/epcis.cjs"), "query", "--file", "r7.json",
            "--file", "r7-correction.json", "--file", "links.json", "--file", "cold-chain.json", *where
        ], cwd=fixtures)
        validator.validate(json.loads(result))
    check_terms(json.loads(read_reference("epcis-context.jsonld", args.local))["@context"],
                read_reference("cbv-ontology.ttl", args.local))
    if args.examples:
        # One request at a time.
        examples = {name: read_reference(name, args.local) for name in EXAMPLES}
        for text in examples.values():
            validator.validate(json.loads(text))
        result = json.loads(subprocess.check_output([
            "node", "scripts/verify-cbv.cjs", "--stdin-examples"
        ], input=json.dumps(examples).encode("utf8"), cwd=ROOT))
        if result != {"examples": 47, "read": 45, "sending": 38, "receiving": 39}:
            raise AssertionError(f"Unexpected outcome of the GS1 examples: {result}")
        print("47 GS1 examples, all valid against the GS1 schema: 45 are read, 2 are refused as Unsupported. "
              "38 pass the sending check and 39 the receiving check. The others fail for the expected reason.")
        # The hosted reference job exercises the exact pinned, untouched SHACL
        # graph and the isolated negative controls. A known shape-load error
        # is evidence of a blocked assessment, not a full GS1 pass.
        with tempfile.TemporaryDirectory() as tmp:
            reference_dir = Path(tmp)
            for name in ("epcis-json-schema.json", "epcis-context.jsonld", "epcis-shacl.ttl"):
                (reference_dir / name).write_bytes(read_reference(name, args.local).encode("utf-8"))
            env = {**os.environ, "EPCIS_SHACL_REFERENCES": tmp}
            subprocess.run([sys.executable, "-B", str(ROOT / "test/test_shacl_diagnostic.py"), "-v"],
                           cwd=ROOT, env=env, check=True)
        print("Pinned SHACL diagnostic controls verified; official full shape remains blocked.")
    dictionary = read_reference("gs1-syntax-dictionary.txt", args.local)
    for ai, spec in {"00": "N18,csum", "01": "N14,csum", "10": "X..20", "11": "N6,yymmd0",
                     "17": "N6,yymmd0", "21": "X..20", "414": "N13,csum", "417": "N13,csum"}.items():
        if not any(line.startswith(ai + " ") and spec in line for line in dictionary.splitlines()):
            raise AssertionError(f"Review the supported GS1 rule for AI {ai}")
    keys = check_keys(dictionary)
    engine = read_reference("lint_cset82.c", args.local)
    alphabet = re.search(r"CSET 82 characters: (\S+)", engine).group(1)
    sql = (ROOT / "kits/full/sql/03_functions.sql").read_text("utf8")
    if len(set(alphabet)) != 82 or "$chars$" + alphabet + "$chars$" not in sql:
        raise AssertionError("GS1 CSET 82 differs from the supported SQL alphabet")
    print("GS1 2.0.1 checks passed for 12 capture documents and six web variants, five types, query and results, "
          f"negative controls, 180 terms, 106 typed URNs, eight AIs, {keys} values at the limits of {len(KEYS)} AIs and CSET 82")


if __name__ == "__main__":
    main()
