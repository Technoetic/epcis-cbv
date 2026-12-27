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

    def test_cross_graph_event_conflict_and_context_drift_violate(self):
        left = document()
        left["@context"] = [mod.GS1 + "epcis-context.jsonld", {"ext": "https://a.example.org/ns#"}]
        right = document()
        right["@context"] = [mod.GS1 + "epcis-context.jsonld", {"ext": "https://b.example.org/ns#"}]
        right["epcisBody"]["eventList"][0]["bizStep"] = "receiving"
        rc, report = self._run_dataset_cli([left, right])
        self.assertEqual(rc, 1)
        constraints = {v["constraint"] for v in report["shaclDs"]["violations"]}
        self.assertIn("CROSS_GRAPH_EVENT_CONFLICT", constraints)
        self.assertIn("CROSS_GRAPH_CONTEXT_DRIFT", constraints)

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


if __name__ == "__main__":
    unittest.main()
