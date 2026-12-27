"""Offline diagnostic controls; official-artifact tests opt in with a local directory."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "verify-shacl.py"
spec = importlib.util.spec_from_file_location("verify_shacl", SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
REFS = os.environ.get("EPCIS_SHACL_REFERENCES")


def document():
    return {
        "@context": mod.GS1 + "epcis-context.jsonld",
        "type": "EPCISDocument", "schemaVersion": "2.0",
        "creationDate": "2026-12-26T12:00:01Z",
        "epcisBody": {"eventList": [{
            "type": "ObjectEvent",
            "eventID": "urn:uuid:00000000-0000-4000-8000-000000000001",
            "eventTime": "2026-12-26T12:00:00Z",
            "eventTimeZoneOffset": "+00:00",
            "epcList": ["urn:epc:id:sgtin:0614141.107346.2017"],
            "action": "OBSERVE", "bizStep": "shipping",
        }]},
    }


class OfflineControls(unittest.TestCase):
    def test_context_pin_and_no_remote(self):
        self.assertEqual(mod.localize(document(), {"type": "@type"})["@context"], {"type": "@type"})
        for value in (
            {"@context": "https://example.org/context"},
            {"@context": [{"nested": {"@context": "file:///etc/passwd"}}]},
            {"@context": {"@import": "https://example.org/context"}},
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                mod.localize(value, {})

    def test_bounded_strict_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "input.json"
            for raw in (b'{"type":"A","type":"B"}', b'{"x":NaN}', b'{"x":1e999}', b'\xff'):
                file.write_bytes(raw)
                with self.assertRaises(ValueError):
                    mod.load_document(file)
            file.write_bytes(b" " * (4 * 1024 * 1024 + 1))
            with self.assertRaisesRegex(ValueError, "bounded regular"):
                mod.load_document(file)
            with self.assertRaisesRegex(ValueError, "bounded regular"):
                mod.load_document(Path(tmp))

    def test_digest_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / next(iter(mod.DIGESTS))).write_text("{}")
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                mod.references(Path(tmp))

    def test_declared_unknown(self):
        self.assertIsNone(mod.declared_counts({"type": "EPCISQueryDocument"}))
        self.assertIsNone(mod.declared_counts({"type": "EPCISDocument", "epcisBody": {"eventList": [{}]}}))
        self.assertEqual(mod.declared_counts(document())["ObjectEvent"], 1)


@unittest.skipUnless(REFS, "set EPCIS_SHACL_REFERENCES for pinned official artifact controls")
class OfficialControls(unittest.TestCase):
    def run_cli(self, doc):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "fixture.json"
            file.write_text(json.dumps(doc))
            proc = subprocess.run([sys.executable, str(SCRIPT), "--local", REFS, "--file", str(file)],
                                  capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        report = json.loads(proc.stdout)
        self.assertEqual(report["officialShacl"]["status"], "shape_load_error")
        self.assertEqual(report["officialShacl"]["invalidNodeShapeCount"], 21)
        return report

    def test_normal_and_missing_time(self):
        doc = document()
        good = self.run_cli(doc)
        self.assertEqual(good["officialShacl"]["engineOutcome"], "ShapeLoadError")
        self.assertEqual(good["coverage"]["status"], "count_match")
        self.assertEqual(good["jsonSchema"]["status"], "no_violation")
        self.assertEqual(good["isolatedEventTime"]["status"], "no_violation")
        self.assertEqual(good["isolatedEventTime"]["focusCount"], 1)
        del doc["epcisBody"]["eventList"][0]["eventTime"]
        bad = self.run_cli(doc)
        self.assertEqual(bad["jsonSchema"]["status"], "violation")
        self.assertEqual(bad["isolatedEventTime"]["status"], "violation")
        self.assertEqual(bad["isolatedEventTime"]["resultCount"], 1)

    def test_wrong_context_zero_targets(self):
        doc = document()
        doc["@context"] = {"@vocab": "https://example.org/wrong/", "type": "@type"}
        report = self.run_cli(doc)
        self.assertEqual(report["jsonSchema"]["status"], "no_violation")
        self.assertEqual(report["coverage"]["status"], "zero_targets")
        self.assertEqual(report["isolatedEventTime"]["status"], "not_evaluated")

    def test_wrong_action_does_not_change_event_time(self):
        doc = document()
        doc["epcisBody"]["eventList"][0]["action"] = "WRONG"
        report = self.run_cli(doc)
        self.assertEqual(report["jsonSchema"]["status"], "violation")
        self.assertEqual(report["isolatedEventTime"]["status"], "no_violation")

    def test_collapsed_identity_and_remote_context(self):
        doc = document()
        doc["epcisBody"]["eventList"] *= 2
        report = self.run_cli(doc)
        self.assertEqual(report["coverage"]["status"], "partial_or_mismatch")
        self.assertEqual(report["isolatedEventTime"]["status"], "not_evaluated")
        doc["@context"] = "https://example.org/never-fetch"
        report = self.run_cli(doc)
        self.assertEqual(report["coverage"]["status"], "expansion_error")
        self.assertEqual(report["isolatedEventTime"]["status"], "not_evaluated")


class DatasetShaclDsControls(unittest.TestCase):
    """Opt-in multi-graph SHACL-DS dataset diagnostic controls (v0.17.0)."""

    def _run_dataset_cli(self, docs):
        with tempfile.TemporaryDirectory() as tmp:
            paths = []
            for idx, doc in enumerate(docs):
                p = Path(tmp) / f"g{idx}.json"
                p.write_text(json.dumps(doc), encoding="utf-8")
                paths.append(p)
            cmd = [sys.executable, str(SCRIPT), "--dataset"]
            for p in paths:
                cmd.extend(["--file", str(p)])
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
            return proc.returncode, json.loads(proc.stdout)

    def test_clean_multi_graph_shipping_and_receiving_passes(self):
        ship = document()
        recv = document()
        recv["epcisBody"]["eventList"][0]["eventID"] = "urn:uuid:00000000-0000-4000-8000-000000000002"
        recv["epcisBody"]["eventList"][0]["bizStep"] = "receiving"
        rc, report = self._run_dataset_cli([ship, recv])
        self.assertEqual(rc, 0)
        self.assertEqual(report["report"], "epcis-shacl-ds-diagnostic/v1")
        self.assertEqual(report["graphCount"], 2)
        self.assertEqual(report["shaclDs"]["status"], "no_violation")
        self.assertEqual(report["shaclDs"]["advisoryCount"], 0)

    def test_cross_graph_event_conflict_violates_and_context_drift_is_an_advisory(self):
        left = document()
        left["@context"] = [mod.GS1 + "epcis-context.jsonld", {"ext": "https://a.example.org/ns#"}]
        right = document()
        right["@context"] = [mod.GS1 + "epcis-context.jsonld", {"ext": "https://b.example.org/ns#"}]
        right["epcisBody"]["eventList"][0]["bizStep"] = "receiving"
        rc, report = self._run_dataset_cli([left, right])
        self.assertEqual(rc, 1)
        self.assertEqual([(v["constraint"], v["fields"]) for v in report["shaclDs"]["violations"]], [("CROSS_GRAPH_EVENT_CONFLICT", ["bizStep"])])
        # JSON-LD lets every document choose its prefixes.
        self.assertIn("CROSS_GRAPH_CONTEXT_DRIFT", {v["constraint"] for v in report["shaclDs"]["advisories"]})

    def test_cross_graph_dangling_correction_and_missing_original(self):
        decl_doc = document()
        decl_doc["epcisBody"]["eventList"][0]["eventID"] = "urn:uuid:00000000-0000-4000-8000-000000000099"
        decl_doc["epcisBody"]["eventList"][0]["errorDeclaration"] = {
            "declarationTime": "2026-12-26T13:00:00Z",
            "correctiveEventIDs": ["urn:uuid:00000000-0000-4000-8000-000000000100"],
        }
        rc, report = self._run_dataset_cli([document(), decl_doc])
        self.assertEqual(rc, 1)
        constraints = {v["constraint"] for v in report["shaclDs"]["violations"]}
        self.assertIn("CROSS_GRAPH_MISSING_ORIGINAL", constraints)
        self.assertIn("CROSS_GRAPH_DANGLING_CORRECTION", constraints)

    def test_cross_graph_receipt_without_shipment_is_advisory_not_violation(self):
        recv = document()
        recv["epcisBody"]["eventList"][0]["bizStep"] = "receiving"
        rc, report = self._run_dataset_cli([recv])
        self.assertEqual(rc, 0)
        self.assertEqual(report["shaclDs"]["status"], "no_violation")
        self.assertEqual(report["shaclDs"]["advisoryCount"], 1)
        self.assertEqual(report["shaclDs"]["advisories"][0]["constraint"], "CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT")

    def test_missing_event_id_and_retracted_shipment_do_not_crash_or_suppress_advisory(self):
        # Audit regression (MAJOR #7): missing eventID on receiving event must not raise TypeError,
        # and a retracted shipping event must not suppress CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT.
        ship = document()
        decl = document()
        decl["epcisBody"]["eventList"][0]["errorDeclaration"] = {
            "declarationTime": "2026-12-26T12:30:00Z",
        }
        recv = document()
        ev1 = dict(recv["epcisBody"]["eventList"][0], eventID="urn:uuid:00000000-0000-4000-8000-000000000002", bizStep="receiving")
        ev2 = dict(recv["epcisBody"]["eventList"][0], bizStep="receiving")
        del ev2["eventID"]
        recv["epcisBody"]["eventList"] = [ev1, ev2]
        rc, report = self._run_dataset_cli([ship, decl, recv])
        self.assertEqual(rc, 0)
        self.assertEqual(report["shaclDs"]["status"], "no_violation")
        self.assertEqual(report["shaclDs"]["advisoryCount"], 2)

    def test_single_file_mode_still_requires_local_and_rejects_multiple_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "a.json"
            p2 = Path(tmp) / "b.json"
            p1.write_text(json.dumps(document()), encoding="utf-8")
            p2.write_text(json.dumps(document()), encoding="utf-8")
            proc = subprocess.run([sys.executable, str(SCRIPT), "--file", str(p1), "--file", str(p2)],
                                  capture_output=True, text=True, check=False)
            self.assertEqual(proc.returncode, 2)
            out = json.loads(proc.stdout)
            self.assertEqual(out["status"], "input_or_engine_error")


ID = "urn:uuid:0a0b0c0d-0000-4000-8000-00000000000"
CTX = mod.GS1 + "epcis-context.jsonld"
CASE, PALLET = "urn:epc:id:sgtin:0614141.107346.2017", "urn:epc:id:sscc:0614141.1234567890"
LOT = {"epcClass": "urn:epc:class:lgtin:0614141.107346.L1", "quantity": 1, "uom": "KGM"}
CAPITALS = (ID + "1").upper().replace("URN:UUID:", "urn:uuid:")
WRONG = {"declarationTime": "2026-12-26T13:00:00Z", "reason": "incorrect_data"}


def event(n=1, **more):
    fields = {"type": "ObjectEvent", "eventID": ID + str(n), "eventTime": "2026-12-26T12:00:00Z", "eventTimeZoneOffset": "+00:00",
              "epcList": [CASE], "action": "OBSERVE", "bizStep": "shipping", **more}
    return {k: v for k, v in fields.items() if v is not None}


def capture(*events, **prefixes):
    return {"@context": [CTX, prefixes] if prefixes else [CTX], "type": "EPCISDocument", "schemaVersion": "2.0",
            "creationDate": "2026-12-26T12:00:01Z", "epcisBody": {"eventList": list(events)}}


def answer(*events):
    return {**capture(), "type": "EPCISQueryDocument", "epcisBody": {"queryResults": {"queryName": "q", "resultsBody": {"eventList": list(events)}}}}


class DatasetRules(unittest.TestCase):
    """What the rules across documents call a contradiction, and what they say when they could not look."""

    def said(self, *documents):
        report = mod.inspect_dataset(list(documents))
        rules = report["shaclDs"]
        self.assertEqual(report["reviewRequired"], bool(report["alerts"]))
        for entry in report["alerts"] + report["notices"]:
            self.assertEqual(sorted(entry), ["count", "detail", "examples", "reason"])
        return (rules["status"], [x["constraint"].replace("CROSS_GRAPH_", "") for x in rules["violations"]],
                [x["constraint"].replace("CROSS_GRAPH_", "") for x in rules["advisories"]], [x["reason"] for x in report["alerts"]])

    def test_another_spelling_of_one_event_is_no_conflict(self):
        two = ["urn:epc:id:sgtin:0614141.107346.1", "urn:epc:id:sgtin:0614141.107346.2"]
        for name, left, right in (
            ("recordTime", event(), event(recordTime="2026-12-27T00:00:00Z")),
            ("order of the fields", event(), dict(reversed(list(event().items())))),
            ("1 and 1.0", event(quantityList=[LOT]), event(quantityList=[{**LOT, "quantity": 1.0}])),
            ("milliseconds", event(), event(eventTime="2026-12-26T12:00:00.000Z")),
            ("another zone", event(), event(eventTime="2026-12-26T21:00:00+09:00")),
            ("business step as an address", event(), event(bizStep="https://ref.gs1.org/cbv/BizStep-shipping")),
            ("business step as a URN", event(), event(bizStep="urn:epcglobal:cbv:bizstep:shipping")),
            ("Digital Link", event(), event(epcList=["https://id.gs1.org/01/10614141073464/21/2017"])),
            ("Digital Link of a company", event(), event(epcList=["https://example.com/p/01/10614141073464/10/L1/21/2017?17=261231"])),
            ("order of a list", event(epcList=two), event(epcList=two[::-1])),
            ("empty list", event(), event(bizTransactionList=[])),
            ("eventID in capitals", event(), event(eventID=CAPITALS)),
        ):
            with self.subTest(name):
                self.assertEqual(self.said(capture(left), capture(right)), ("no_violation", [], [], []))
        own = capture(event(**{"a:note": "x"}), a="https://example.org/ns#"), capture(event(**{"b:note": "x"}), b="https://example.org/ns#")
        self.assertEqual(self.said(*own), ("no_violation", [], [], []))

    def test_a_contradiction_is_found_in_every_spelling(self):
        other = event(bizStep="receiving", epcList=[PALLET])
        for name, documents in (
            ("eventID in capitals", [capture(event()), capture({**other, "eventID": CAPITALS})]),
            ("eventID with a prefix", [capture(event(eventID="https://example.org/e/1")), capture({**other, "eventID": "ex:1"}, ex="https://example.org/e/")]),
            ("both in one document", [capture(event(), other), capture(event(2))]),
            ("query answers", [answer(event()), answer(other)]),
            ("another amount", [capture(event(quantityList=[LOT])), capture(event(quantityList=[{**LOT, "quantity": 2}]))]),
            ("another lot", [capture(event(quantityList=[LOT])), capture(event(quantityList=[{**LOT, "epcClass": "urn:epc:class:lgtin:0614141.107346.L2"}]))]),
            ("a declaration about something else", [capture(event()), capture({**other, "errorDeclaration": WRONG})]),
            ("two declarations", [capture(event(), event(errorDeclaration=WRONG)), capture(event(errorDeclaration={**WRONG, "reason": "did_not_occur"}))]),
        ):
            with self.subTest(name):
                status, violations, _, alerts = self.said(*documents)
                self.assertEqual((status, violations, alerts), ("violation", ["EVENT_CONFLICT"], []))
        # One prefix with two addresses makes two fields out of one name.
        own = capture(event(**{"a:note": "x"}), a="https://example.org/1#"), capture(event(**{"a:note": "x"}), a="https://example.org/2#")
        self.assertEqual(self.said(*own), ("violation", ["EVENT_CONFLICT"], ["CONTEXT_DRIFT"], []))

    def test_declarations_find_their_events_in_other_documents(self):
        replaced = event(errorDeclaration={**WRONG, "correctiveEventIDs": [ID + "2"]})
        clean = ("no_violation", [], [], [])
        self.assertEqual(self.said(capture(event()), capture(event(errorDeclaration=WRONG))), clean)
        self.assertEqual(self.said(capture(event(eventID=CAPITALS)), capture(replaced), capture(event(2))), clean)
        self.assertEqual(self.said(capture(event()), capture(replaced)), ("violation", ["DANGLING_CORRECTION"], [], []))
        self.assertEqual(self.said(capture(replaced), capture(event(2))), ("violation", ["MISSING_ORIGINAL"], [], []))
        # The replacement is there, but only as a declaration that withdraws it.
        self.assertEqual(self.said(capture(event(), replaced), capture(event(2, errorDeclaration=WRONG))), ("violation", ["MISSING_ORIGINAL"], [], []))
        # Without an eventID the content says which event is meant.
        bare = event(eventID=None)
        self.assertEqual(self.said(capture(event(3), bare), capture({**bare, "errorDeclaration": WRONG})), clean)

    def test_what_could_not_be_checked_is_no_success(self):
        good = capture(event())
        for name, documents, reason in (
            ("no event", [capture(), capture()], "NO_EVENTS"), ("no event in one", [good, capture()], "NO_EVENTS"),
            ("no EPCIS document", [good, {"hello": 1}], "DOCUMENT_NOT_READ"), ("a list", [good, [1]], "DOCUMENT_NOT_READ"),
            ("eventList is no list", [good, {**good, "epcisBody": {"eventList": {}}}], "DOCUMENT_NOT_READ"),
            ("entries that are no events", [good, capture(event(2), "text", 5)], "EVENT_NOT_READ"),
            ("eventID is a number", [good, capture(event(eventID=1))], "EVENT_NOT_READ"),
            ("goods that are no list", [good, capture(event(2, epcList=CASE))], "EVENT_NOT_READ"),
            ("a number among the goods", [good, capture(event(2, epcList=[CASE, 5]))], "EVENT_NOT_READ"),
            ("an amount of nothing", [good, capture(event(2, quantityList=[{"quantity": 5}]))], "EVENT_NOT_READ"),
            ("correctiveEventIDs is a text", [capture(event(), event(errorDeclaration={**WRONG, "correctiveEventIDs": ID + "2"})), good], "EVENT_NOT_READ"),
            ("no context of EPCIS 2.0", [good, {**good, "@context": {"@vocab": "https://example.org/ns#"}}], "CONTEXT_NOT_READ"),
            ("an event with its own context", [good, capture({"@context": {"a": "https://example.org/ns#"}, **event()})], "EVENT_NOT_READ"),
            ("no event has an eventID", [capture(event(eventID=None)), capture(event(eventID=None, bizStep="packing"))], "NO_EVENT_ID"),
        ):
            with self.subTest(name):
                self.assertEqual(self.said(*documents), ("incomplete", [], [], [reason]))
        reasons = [x["reason"] for x in mod.inspect_dataset([good, good])["notices"]]
        self.assertEqual(reasons, ["SAME_DOCUMENT_TWICE"])
        self.assertEqual([x["reason"] for x in mod.inspect_dataset([good])["notices"]], ["ONE_DOCUMENT"])
        self.assertEqual([x["reason"] for x in mod.inspect_dataset([good, capture(event(2, bizStep="packing"))])["notices"]], ["NO_EVENT_IN_TWO_DOCUMENTS"])

    def test_a_name_whose_prefix_is_not_declared_is_said(self):
        # Compared as plain text, the second version of the event was one that no other file has.
        base, partner = "https://example.org/e/", "https://partner.example/context.jsonld"
        other = event(eventID="ex:1", bizStep="packing")
        conflict, borrowed = ["EVENT_CONFLICT"], ["IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT"]

        def linked(address, *events):
            return {**capture(*events), "@context": [CTX, address]}

        self.assertEqual(self.said(capture(event(eventID="ex:1"), ex=base), capture(other)), ("violation", conflict, [], borrowed))
        self.assertEqual(self.said(capture(event(eventID="ex:1"), ex=base), linked(partner, other)), ("violation", conflict, [], borrowed))
        self.assertEqual(self.said(capture(event(eventID=base + "1")), linked(partner, other)), ("incomplete", [], [], ["IDENTIFIER_PREFIX_NOT_READ"]))
        self.assertEqual(self.said(capture(event(eventID="b:1"), a="https://example.org/", b="a:e/"), capture({**other, "eventID": base + "1"})), ("violation", conflict, [], []))
        # A field that one file declares and the other one takes from a context that is not read.
        own = event(**{"x:note": "a"})
        self.assertEqual(self.said(capture(own, x="https://partner.example/ns#"), linked(partner, own)), ("incomplete", [], [], borrowed))
        self.assertEqual(self.said(linked(partner, own), linked(partner + "2", own)), ("incomplete", [], [], ["UNDECLARED_PREFIX"]))
        # Nothing to say: one context for all, a scheme of one's own, and an address that no name needs.
        clean = ("no_violation", [], [], [])
        self.assertEqual(self.said(linked(partner, own), linked(partner, event(2, **{"x:note": "b"}))), clean)
        self.assertEqual(self.said(capture(event(readPoint={"id": "acme:door-1"}), ex=base), capture(event(2, readPoint={"id": "acme:door-1"}))), clean)
        self.assertEqual(self.said(linked(partner, event()), capture(event(2))), clean)

    def test_receipts_find_their_shipment_by_pallet_lot_and_spelling(self):
        pack = event(5, type="AggregationEvent", epcList=None, parentID=PALLET, childEPCs=[CASE], action="ADD", bizStep="packing", eventTime="2026-12-26T11:00:00Z")
        unpack = {**pack, "eventID": ID + "6", "action": "DELETE", "bizStep": "unpacking", "eventTime": "2026-12-26T11:30:00Z"}
        link, other = "https://id.gs1.org/01/10614141073464/21/2017", "urn:epc:id:sgtin:0614141.107346.9"
        found, missing = ("no_violation", [], [], []), ("no_violation", [], ["RECEIPT_WITHOUT_SHIPMENT"], [])
        lots = {"epcList": None, "quantityList": [LOT]}
        for name, sent, received, wanted in (
            ("pallet sent, case received", [pack, event(epcList=[PALLET])], event(2, bizStep="receiving"), found),
            ("case sent, pallet received", [pack, event()], event(2, bizStep="receiving", epcList=[PALLET]), found),
            ("case taken off before", [pack, unpack, event(epcList=[PALLET])], event(2, bizStep="receiving"), missing),
            ("URN sent, Digital Link received", [event()], event(2, bizStep="receiving", epcList=[link]), found),
            ("lot sent and received", [event(**lots)], event(2, bizStep="receiving", **lots), found),
            ("another lot", [event(**lots)], event(2, bizStep="receiving", epcList=None, quantityList=[{**LOT, "epcClass": "urn:epc:class:lgtin:0614141.107346.L2"}]), missing),
            ("cases sent, pallet unpacked on receipt", [event()], {**unpack, "eventID": ID + "2", "bizStep": "receiving"}, found),
            ("sent by consigning", [event(bizStep="consigning")], event(2, bizStep="receiving"), found),
            ("another case sent", [event(epcList=[other])], event(2, bizStep="receiving"), missing),
            ("received as a pallet with its cases", [event(epcList=[other])], {**pack, "eventID": ID + "2", "bizStep": "receiving", "action": "OBSERVE"}, missing),
        ):
            with self.subTest(name):
                self.assertEqual(self.said(capture(*sent), capture(received)), wanted)
        # A serial number may belong to the lot that was sent. The records do not say.
        report = mod.inspect_dataset([capture(event(**lots)), capture(event(2, bizStep="receiving"))])
        self.assertEqual((report["shaclDs"]["advisories"], report["notices"][0]["reason"]), ([], "RECEIPT_AT_ANOTHER_LEVEL"))

    def test_exit_codes(self):
        run = DatasetShaclDsControls()._run_dataset_cli
        code, report = run([capture(event()), capture()])
        self.assertEqual((code, report["shaclDs"]["status"], report["reviewRequired"]), (2, "incomplete", True))
        # What was not read counts more than a violation, as it does with --local.
        code, report = run([capture(event()), capture(event(bizStep="packing")), {"hello": 1}])
        self.assertEqual((code, report["shaclDs"]["status"], report["checked"]["events"]), (2, "violation", 2))


if __name__ == "__main__":
    unittest.main()
