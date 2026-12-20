"""Offline checks for the package-publication approval boundary."""
import importlib.util
import json
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location("publisher", Path(__file__).parents[1] / "staging-oci-publication.py")
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class PublicationPacketTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000
        self.source = "a" * 40
        self.build_run = "12345"
        self.packet = dict(schema=publisher.SCHEMA, sourceSha=self.source, buildRunId=self.build_run,
                           tree="b" * 40, expires=self.now + 10,
                           packages={component: {"mode":"existing"} for component in publisher.COMPONENTS},
                           receipts={f"{slot}-{component}":"c" * 64 for slot in publisher.SLOTS
                                     for component in publisher.COMPONENTS})

    def verify(self, raw=None, proof=None, source=None, run=None):
        data = raw or json.dumps(self.packet).encode()
        return publisher.approval_packet(data, proof or publisher.sha(data), source or self.source,
                                         run or self.build_run, self.now)

    def test_exact_approval_packet(self):
        self.assertEqual(self.verify(), self.packet)

    def test_wrong_hash_and_duplicate_keys(self):
        with self.assertRaisesRegex(ValueError, "approval-hash"):
            self.verify(proof="0" * 64)
        data = json.dumps(self.packet).encode().replace(b"{", b'{"sourceSha":"invalid",', 1)
        with self.assertRaisesRegex(ValueError, "duplicate-key"):
            self.verify(raw=data)

    def test_wrong_build_or_checkout(self):
        for values in ({"source": "c" * 40}, {"run": "54321"}):
            with self.subTest(values=values), self.assertRaisesRegex(ValueError, "approval-binding"):
                self.verify(**values)

    def test_expired_or_over_broad_window(self):
        for expiry in (self.now, self.now + 3601):
            with self.subTest(expiry=expiry), self.assertRaisesRegex(ValueError, "approval-binding"):
                self.packet["expires"] = expiry
                self.verify()

    def test_all_components_and_slots_are_required(self):
        self.packet["receipts"].pop("a-web")
        with self.assertRaisesRegex(ValueError, "publication-components"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
