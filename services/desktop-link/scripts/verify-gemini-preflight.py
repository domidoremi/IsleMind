"""Verify static identity of a staged Gemini candidate; never start or enable it."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import struct
import sys


PACKAGE = "@google/gemini-cli"
VERSION = "0.71.1"
ENTRY = "bundle/gemini.js"


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def plain_mode(path):
    info = path.lstat()
    require(not stat.S_ISLNK(info.st_mode)
            and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
            "links and reparse points are not allowed in a staged runtime")
    return info.st_mode


def file_sha256(path):
    require(stat.S_ISREG(plain_mode(path)), "staged runtime input must be a regular file")
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_windows_x64_node(path, expected_sha256):
    require(stat.S_ISREG(plain_mode(path)), "staged runtime input must be a regular file")
    error = "staged Node lacks a Windows x64 PE executable header"
    with path.open("rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()
        require(digest == expected_sha256, "staged Node executable digest mismatch")
        size = handle.seek(0, 2)
        handle.seek(0)
        dos = handle.read(64)
        require(len(dos) == 64 and dos[:2] == b"MZ", error)
        pe_offset, = struct.unpack_from("<I", dos, 0x3C)
        require(64 <= pe_offset <= size - 26, error)
        handle.seek(pe_offset)
        header = handle.read(26)
        require(len(header) == 26, error)
        signature, machine, sections, optional_size, flags, magic = struct.unpack("<4sHH12xHHH", header)
        require(signature == b"PE\0\0" and machine == 0x8664 and magic == 0x020B
                and flags & 0x0002 and not flags & 0x2000 and sections > 0 and optional_size >= 112
                and pe_offset + 24 + optional_size + 40 * sections <= size, error)
        return digest


def payload_hashes(root):
    """Hash every file in a plain, self-contained staged node_modules tree."""
    require(stat.S_ISDIR(plain_mode(root)), "staged node_modules must be a directory")
    files = {}
    seen = set()
    directories = [root]
    while directories:
        for path in directories.pop().iterdir():
            relative = path.relative_to(root).as_posix()
            require(relative.casefold() not in seen, "case-colliding staged runtime paths")
            seen.add(relative.casefold())
            if stat.S_ISDIR(plain_mode(path)):
                directories.append(path)
            else:
                files[relative] = file_sha256(path)
    return files


def payload_sha256(hashes):
    content = json.dumps(hashes, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(content.encode("ascii")).hexdigest()


def verify(staging, expected_node, expected_payload):
    for pin in (expected_node, expected_payload):
        require(isinstance(pin, str) and re.fullmatch(r"[0-9a-f]{64}", pin), "invalid reviewed SHA-256 pin")
    require(staging.is_absolute() and stat.S_ISDIR(plain_mode(staging)), "absolute staging directory required")
    node = verify_windows_x64_node(staging / "node.exe", expected_node)

    modules = staging / "node_modules"
    hashes = payload_hashes(modules)
    require(payload_sha256(hashes) == expected_payload, "staged node_modules digest mismatch")

    metadata_path = f"{PACKAGE}/package.json"
    entry_path = f"{PACKAGE}/{ENTRY}"
    require(metadata_path in hashes and entry_path in hashes, "fixed Gemini package or CLI entry missing")
    metadata_body = (modules / metadata_path).read_bytes()
    require(hashlib.sha256(metadata_body).hexdigest() == hashes[metadata_path], "Gemini package metadata changed during preflight")
    metadata = json.loads(metadata_body)
    require(isinstance(metadata, dict) and metadata.get("name") == PACKAGE and metadata.get("version") == VERSION,
            "Gemini package name or version mismatch")
    commands = metadata.get("bin")
    require(isinstance(commands, dict) and commands.get("gemini") == ENTRY, "Gemini CLI entry mismatch")

    return {
        "scope": "staged_files_only",
        "package": PACKAGE,
        "version": VERSION,
        "entry": f"node_modules/{entry_path}",
        "nodeSha256": node,
        "entrySha256": hashes[entry_path],
        "nodeModulesSha256": expected_payload,
        "candidateEnabled": False,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("staging", type=Path, help="absolute isolated directory containing node.exe and node_modules")
    parser.add_argument("--node-sha256", required=True, help="independently reviewed Windows Node executable SHA-256")
    parser.add_argument("--node-modules-sha256", required=True, help="independently reviewed staging file tree SHA-256")
    args = parser.parse_args()
    try:
        result = verify(args.staging, args.node_sha256, args.node_modules_sha256)
    except (OSError, ValueError) as error:
        sys.exit(f"Gemini static preflight rejected: {error}")
    print(json.dumps(result))
