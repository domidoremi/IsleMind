import hashlib
import importlib.util
import json
from pathlib import Path
import struct
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("gemini_preflight", Path(__file__).with_name("verify-gemini-preflight.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class GeminiStaticPreflightTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.staging = Path(temporary.name)
        self.node = self.staging / "node.exe"
        self.node.write_bytes(self.pe_header())
        self.modules = self.staging / "node_modules"
        self.package = self.modules / "@google/gemini-cli"
        self.entry = self.package / "bundle/gemini.js"
        self.entry.parent.mkdir(parents=True)
        self.entry.write_bytes(b"synthetic CLI entry; not a program")
        self.metadata = self.package / "package.json"
        self.metadata.write_text(json.dumps({
            "name": "@google/gemini-cli", "version": "0.71.1", "bin": {"gemini": "bundle/gemini.js"},
        }), encoding="utf-8")
        self.dependency = self.modules / "synthetic-optional-dependency/payload"
        self.dependency.parent.mkdir()
        self.dependency.write_bytes(b"synthetic dependency payload")
        self.node_pin = self.sha(self.node)
        self.payload_pin = self.tree_pin([self.entry, self.metadata, self.dependency])

    @staticmethod
    def sha(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()

    @staticmethod
    def pe_header(*, machine=0x8664, magic=0x020B, characteristics=0x0002):
        dos = bytearray(64)
        dos[:2] = b"MZ"
        struct.pack_into("<I", dos, 0x3C, len(dos))
        optional = struct.pack("<H", magic) + bytes(110)
        coff = struct.pack("<HHIIIHH", machine, 1, 0, 0, 0, len(optional), characteristics)
        return bytes(dos) + b"PE\0\0" + coff + optional + bytes(40)

    def tree_pin(self, paths):
        hashes = {path.relative_to(self.modules).as_posix(): self.sha(path) for path in paths}
        return hashlib.sha256(json.dumps(hashes, sort_keys=True, separators=(",", ":")).encode("ascii")).hexdigest()

    def test_static_receipt_binds_entry_and_dependencies_to_reviewed_inputs(self):
        result = preflight.verify(self.staging, self.node_pin, self.payload_pin)
        self.assertEqual(result["entry"], "node_modules/@google/gemini-cli/bundle/gemini.js")
        self.assertEqual(result["entrySha256"], self.sha(self.entry))
        self.assertEqual(result["scope"], "staged_files_only")
        self.assertIs(result["candidateEnabled"], False)

    def test_matching_pin_does_not_make_a_wrong_runtime_image_windows_x64(self):
        for name, header in (
            ("text", b"not an executable image"),
            ("x86", self.pe_header(machine=0x014C, magic=0x010B)),
            ("arm64", self.pe_header(machine=0xAA64)),
            ("dll", self.pe_header(characteristics=0x2002)),
            ("truncated", self.pe_header()[:100]),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Windows x64 PE executable"):
                self.node.write_bytes(header)
                preflight.verify(self.staging, self.sha(self.node), self.payload_pin)

    def test_replacing_cli_or_dependency_leaves_node_pin_valid_but_fails_preflight(self):
        for path in (self.entry, self.dependency):
            original = path.read_bytes()
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "node_modules digest mismatch"):
                path.write_bytes(b"substituted package code")
                self.assertEqual(self.sha(self.node), self.node_pin)
                preflight.verify(self.staging, self.node_pin, self.payload_pin)
            path.write_bytes(original)

    def test_added_package_file_or_replaced_node_fails(self):
        extra = self.package / "extra.js"
        extra.write_bytes(b"unexpected package code")
        with self.assertRaisesRegex(ValueError, "node_modules digest mismatch"):
            preflight.verify(self.staging, self.node_pin, self.payload_pin)
        self.node.write_bytes(b"unexpected Node executable")
        with self.assertRaisesRegex(ValueError, "Node executable digest mismatch"):
            preflight.verify(self.staging, self.node_pin, self.payload_pin)

    def test_repinning_cannot_change_fixed_package_version_or_cli_entry(self):
        original = self.metadata.read_text(encoding="utf-8")
        for text, error in ((original.replace("0.71.1", "0.71.2"), "version mismatch"),
                            (original.replace("bundle/gemini.js", "other.js"), "entry mismatch")):
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                self.metadata.write_text(text, encoding="utf-8")
                preflight.verify(self.staging, self.node_pin, self.tree_pin([self.entry, self.metadata, self.dependency]))

    def test_package_tree_cannot_resolve_through_a_link(self):
        link = self.package / "linked-payload"
        try:
            link.symlink_to(self.node)
        except OSError as error:
            self.skipTest(f"local host does not permit unprivileged symlinks: {error}")
        with self.assertRaisesRegex(ValueError, "links and reparse points"):
            preflight.verify(self.staging, self.node_pin, self.payload_pin)


if __name__ == "__main__":
    unittest.main()
