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


if __name__ == "__main__":
    unittest.main()
