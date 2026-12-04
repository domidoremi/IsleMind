"""Capture sanitized, read-only history from the pinned Codex app-server.

The only outbound messages are initialize, initialized, and one thread/read.
This helper never starts/resumes a thread or answers a server request. It reads
the current Windows user's existing Codex history without editing configuration.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time
import uuid


CODEX_VERSION = "0.172.0"
CODEX_SHA256 = "3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6"
SCHEMA_SHA256 = "88f541c50da39797a301e606fc3b40ec6fa4f97926fb89bfdda2336780333a61"
MAX_FRAME_BYTES = 32 * 1024 * 1024
MAX_STDOUT_BYTES = 64 * 1024 * 1024
MAX_STDERR_BYTES = 16 * 1024 * 1024
INIT_TIMEOUT = 30
READ_TIMEOUT = 45
TOTAL_TIMEOUT = 85
ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}")
RUN_SUMMARY = re.compile(r"Ran [0-9]{1,7} tests? in [0-9]{1,7}\.[0-9]{1,6}s")
RESULT_SUMMARY = re.compile(
    r"(?:OK(?: \((?:skipped|expected failures|unexpected successes)=[0-9]{1,7}"
    r"(?:, (?:skipped|expected failures|unexpected successes)=[0-9]{1,7})*\))?"
    r"|FAILED \((?:failures|errors|skipped|expected failures|unexpected successes)=[0-9]{1,7}"
    r"(?:, (?:failures|errors|skipped|expected failures|unexpected successes)=[0-9]{1,7})*\))"
)


class EvidenceError(Exception):
    """A fixed, non-sensitive failure code suitable for an evidence report."""


def require(condition, code):
    if not condition:
        raise EvidenceError(code)


def file_sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def text_sha256(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def object_value(value, code):
    require(isinstance(value, dict), code)
    return value


def list_value(value, code):
    require(isinstance(value, list), code)
    return value


def identifier(value):
    require(isinstance(value, str) and ID_PATTERN.fullmatch(value), "invalid-identifier")
    return value


def optional_integer(value, code, minimum=None, maximum=None):
    require(value is None or type(value) is int, code)
    if value is not None:
        require(minimum is None or value >= minimum, code)
        require(maximum is None or value <= maximum, code)
    return value


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate-json-key")
        result[key] = value
    return result


def reject_constant(_value):
    raise EvidenceError("non-finite-json-number")


def load_json(value):
    return json.loads(value, object_pairs_hook=unique_object, parse_constant=reject_constant)


def contract_enums(schema, value):
    """Resolve only local schema references and finite enum branches."""
    if "$ref" in value:
        parts = value["$ref"].split("/")
        require(parts[0] == "#" and len(parts) <= 5, "unsupported-schema-reference")
        target = schema
        for part in parts[1:]:
            target = target[part]
        return contract_enums(schema, target)
    if "enum" in value:
        return set(value["enum"])
    result = set()
    for branch in value.get("oneOf", value.get("allOf", [])):
        result.update(contract_enums(schema, branch))
    return result


def read_contract(schema_path):
    schema = load_json(schema_path.read_bytes())
    version = schema["definitions"]["v2"]
    read_params = version["ThreadReadParams"]
    require(read_params["required"] == ["threadId"], "thread-read-contract-mismatch")
    require(read_params["properties"]["threadId"]["type"] == "string", "thread-read-contract-mismatch")
    require(read_params["properties"]["includeTurns"]["type"] == "boolean", "thread-read-contract-mismatch")
    require(version["ThreadReadResponse"]["required"] == ["thread"], "thread-read-contract-mismatch")
    item_statuses = {}
    for item in version["ThreadItem"]["oneOf"]:
        properties = item["properties"]
        item_type = properties["type"]["enum"][0]
        item_statuses[item_type] = (
            contract_enums(schema, properties["status"]) if "status" in properties else None
        )
    return {
        "itemStatuses": item_statuses,
        "turnStatuses": contract_enums(schema, version["TurnStatus"]),
        "threadStatuses": {
            item["properties"]["type"]["enum"][0] for item in version["ThreadStatus"]["oneOf"]
        },
        "itemsViewDefault": version["Turn"]["properties"]["itemsView"]["default"],
    }


def same_directory(value, project):
    require(isinstance(value, str) and Path(value).is_absolute(), "invalid-thread-directory")
    return os.path.normcase(str(Path(value).resolve(strict=True))) == os.path.normcase(str(project))


def relative_path(value, project):
    require(isinstance(value, str) and value, "invalid-file-path")
    require(not any(ord(character) < 32 for character in value), "invalid-file-path")
    candidate = Path(value)
    require(not candidate.drive or candidate.is_absolute(), "invalid-file-path")
    if not candidate.is_absolute():
        candidate = project / candidate
    candidate = candidate.resolve(strict=False)
    try:
        relative = candidate.relative_to(project)
    except ValueError:
        raise EvidenceError("file-path-outside-project") from None
    require(relative.parts and ".." not in relative.parts, "invalid-file-path")
    return relative.as_posix()


def unittest_summary(output):
    """Keep only recognized unittest totals paired with a terminal result line."""
    summaries = []
    pending = None
    distance = 0
    # splitlines would duplicate a potentially large history output in memory.
    for match in re.finditer(r"[^\r\n]*(?:\r\n|\r|\n|$)", output):
        line = match.group(0).rstrip("\r\n")
        if len(line) <= 256 and RUN_SUMMARY.fullmatch(line):
            pending = line
            distance = 0
        elif pending is not None:
            distance += 1
            if len(line) <= 256 and RESULT_SUMMARY.fullmatch(line):
                require(len(summaries) < 128, "too-many-unittest-summaries")
                summaries.extend((pending, line))
                pending = None
            elif line.strip() or distance > 3:
                pending = None
    return summaries


def sanitize_history(result, thread_id, project, contract):
    thread = object_value(object_value(result, "invalid-read-result").get("thread"), "invalid-thread")
    require(thread.get("id") == thread_id, "thread-id-mismatch")
    require(same_directory(thread.get("cwd"), project), "thread-directory-mismatch")
    status = object_value(thread.get("status"), "invalid-thread-status").get("type")
    require(status in contract["threadStatuses"], "invalid-thread-status")
    require(status in {"idle", "notLoaded"}, "thread-not-settled")
    source_turns = list_value(thread.get("turns"), "missing-turn-history")
    require(source_turns, "empty-turn-history")
    turns = []
    turn_ids = set()
    item_ids = set()
    for source_turn in source_turns:
        source_turn = object_value(source_turn, "invalid-turn")
        turn_id = identifier(source_turn.get("id"))
        require(turn_id not in turn_ids, "duplicate-turn-id")
        turn_ids.add(turn_id)
        turn_status = source_turn.get("status")
        require(turn_status in contract["turnStatuses"] and turn_status != "inProgress", "turn-not-terminal")
        require(source_turn.get("itemsView", contract["itemsViewDefault"]) == "full", "incomplete-item-history")
        turn = {
            "id": turn_id,
            "status": turn_status,
            "itemsView": "full",
            "commands": [],
            "fileChanges": [],
            "agentMessages": [],
            "agentMessageCount": 0,
            "userMessageCount": 0,
            "otherItemCounts": {},
        }
        for item in list_value(source_turn.get("items"), "missing-turn-items"):
            item = object_value(item, "invalid-item")
            item_id = identifier(item.get("id"))
            require(item_id not in item_ids, "duplicate-item-id")
            item_ids.add(item_id)
            item_type = item.get("type")
            require(item_type in contract["itemStatuses"], "unknown-item-type")
            allowed_statuses = contract["itemStatuses"][item_type]
            if allowed_statuses is not None:
                require(allowed_statuses and item.get("status") in allowed_statuses, "invalid-item-status")
                require(item["status"] in {"completed", "failed", "declined"}, "item-not-terminal")
            if item_type == "commandExecution":
                output = item.get("aggregatedOutput")
                require(output is None or isinstance(output, str), "invalid-command-output")
                turn["commands"].append({
                    "id": item_id,
                    "status": item["status"],
                    "exitCode": optional_integer(item.get("exitCode"), "invalid-exit-code", -(2**31), 2**31 - 1),
                    "durationMs": optional_integer(item.get("durationMs"), "invalid-duration", 0),
                    "outputPresent": output is not None,
                    "outputSha256": text_sha256(output or ""),
                    "outputBytes": len((output or "").encode("utf-8")),
                    "testSummary": unittest_summary(output or ""),
                })
            elif item_type == "fileChange":
                changes = []
                for change in list_value(item.get("changes"), "invalid-file-changes"):
                    change = object_value(change, "invalid-file-change")
                    kind = object_value(change.get("kind"), "invalid-file-change-kind")
                    kind_type = kind.get("type")
                    require(kind_type in {"add", "delete", "update"}, "invalid-file-change-kind")
                    safe_kind = {"type": kind_type}
                    if kind_type == "update":
                        move_path = kind.get("move_path")
                        safe_kind["move_path"] = None if move_path is None else relative_path(move_path, project)
                    diff = change.get("diff")
                    require(isinstance(diff, str), "invalid-file-diff")
                    changes.append({
                        "path": relative_path(change.get("path"), project),
                        "kind": safe_kind,
                        "diffSha256": text_sha256(diff),
                    })
                turn["fileChanges"].append({"id": item_id, "status": item["status"], "changes": changes})
            elif item_type == "agentMessage":
                text = item.get("text")
                require(isinstance(text, str), "invalid-agent-message")
                turn["agentMessages"].append({"id": item_id, "textSha256": text_sha256(text)})
                turn["agentMessageCount"] += 1
            elif item_type == "userMessage":
                turn["userMessageCount"] += 1
            else:
                turn["otherItemCounts"][item_type] = turn["otherItemCounts"].get(item_type, 0) + 1
        turns.append(turn)
    return {"threadId": thread_id, "status": {"type": status}, "turns": turns}


class ReadOnlyAppServer:
    def __init__(self, executable, project):
        allowed = ("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PATH", "HOME", "CODEX_HOME")
        environment = {key: os.environ[key] for key in allowed if key in os.environ}
        self.process = subprocess.Popen(
            [str(executable), "app-server"], cwd=project, env=environment,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        self.deadline = time.monotonic() + TOTAL_TIMEOUT
        self.messages = queue.Queue(maxsize=4)
        self.stdout_hash = hashlib.sha256()
        self.stderr_hash = hashlib.sha256()
        self.stdout_bytes = 0
        self.stderr_bytes = 0
        self.reader_error = None
        self.stdout_closed = threading.Event()
        self.notification_count = 0
        self.rpc_error = None
        self.sent = []
        self.readers = [
            threading.Thread(target=self._stdout_reader, daemon=True),
            threading.Thread(target=self._stderr_reader, daemon=True),
        ]
        for reader in self.readers:
            reader.start()

    def _stdout_reader(self):
        try:
            while True:
                line = self.process.stdout.readline(MAX_FRAME_BYTES + 1)
                if not line:
                    break
                self.stdout_hash.update(line)
                self.stdout_bytes += len(line)
                require(self.stdout_bytes <= MAX_STDOUT_BYTES, "stdout-limit-exceeded")
                require(len(line) <= MAX_FRAME_BYTES and line.endswith(b"\n"), "invalid-protocol-frame")
                message = object_value(load_json(line), "invalid-protocol-message")
                try:
                    self.messages.put(message, timeout=1)
                except queue.Full:
                    raise EvidenceError("protocol-queue-limit") from None
        except BaseException as error:
            self.reader_error = str(error) if isinstance(error, EvidenceError) else "stdout-reader-failed"
        finally:
            self.stdout_closed.set()

    def _stderr_reader(self):
        try:
            while True:
                chunk = self.process.stderr.read(8192)
                if not chunk:
                    break
                self.stderr_hash.update(chunk)
                self.stderr_bytes += len(chunk)
                require(self.stderr_bytes <= MAX_STDERR_BYTES, "stderr-limit-exceeded")
        except BaseException as error:
            self.reader_error = str(error) if isinstance(error, EvidenceError) else "stderr-reader-failed"

    def send(self, message):
        sequence = ("initialize", "initialized", "thread/read")
        require(len(self.sent) < len(sequence), "outbound-message-limit")
        require(message.get("method") == sequence[len(self.sent)], "outbound-method-rejected")
        require(time.monotonic() < self.deadline, "overall-timeout")
        self.process.stdin.write(json.dumps(message, separators=(",", ":")).encode("utf-8") + b"\n")
        self.process.stdin.flush()
        self.sent.append(message["method"])

    def await_result(self, request_id, timeout):
        deadline = min(self.deadline, time.monotonic() + timeout)
        while time.monotonic() < deadline:
            require(self.reader_error is None, self.reader_error or "reader-failed")
            try:
                message = self.messages.get(timeout=min(0.2, max(0.001, deadline - time.monotonic())))
            except queue.Empty:
                require(not self.stdout_closed.is_set(), "app-server-closed")
                continue
            require(message.get("jsonrpc", "2.0") == "2.0", "invalid-jsonrpc-version")
            if "method" in message:
                require("id" not in message, "unexpected-server-request")
                self.notification_count += 1
                require(self.notification_count <= 1024, "notification-limit-exceeded")
                continue
            require(message.get("id") == request_id, "unexpected-rpc-id")
            if "error" in message:
                error = object_value(message["error"], "invalid-rpc-error")
                encoded = json.dumps(error, sort_keys=True, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
                text = error.get("message", "")
                category = "unclassified"
                if isinstance(text, str):
                    lowered = text.lower()
                    for label, needles in (
                        ("permission", ("permission denied", "access is denied", "access denied")),
                        ("history-not-found", ("not found", "no rollout", "does not exist", "unable to find")),
                        ("history-not-loaded", ("not loaded",)),
                        ("experimental-api", ("experimental",)),
                        ("history-contract", ("includeturns", "paginated", "historymode")),
                        ("invalid-params", ("invalid param", "missing field", "unknown field")),
                    ):
                        if any(needle in lowered for needle in needles):
                            category = label
                            break
                self.rpc_error = {
                    "code": optional_integer(error.get("code"), "invalid-rpc-error-code", -(2**31), 2**31 - 1),
                    "category": category,
                    "bytes": len(encoded),
                    "sha256": hashlib.sha256(encoded).hexdigest(),
                }
                raise EvidenceError("rpc-error")
            require("result" in message, "missing-rpc-result")
            return message["result"]
        raise EvidenceError("rpc-timeout")

    def read(self, thread_id):
        self.send({"id": "evidence-initialize", "method": "initialize", "params": {
            "clientInfo": {"name": "islemind-history-evidence", "version": "0.1.0"},
            "capabilities": {"experimentalApi": False},
        }})
        object_value(self.await_result("evidence-initialize", INIT_TIMEOUT), "invalid-initialize-result")
        self.send({"method": "initialized"})
        self.send({"id": "evidence-read", "method": "thread/read", "params": {
            "threadId": thread_id, "includeTurns": True,
        }})
        return self.await_result("evidence-read", READ_TIMEOUT)

    def close(self):
        # Only this Popen process is stopped; no process-name or process-tree kills.
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=3)
        for reader in self.readers:
            reader.join(timeout=2)
        require(not any(reader.is_alive() for reader in self.readers), "reader-cleanup-timeout")
        self.process.stdin.close()
        self.process.stdout.close()
        self.process.stderr.close()
        require(self.reader_error is None, self.reader_error or "reader-failed")

    def diagnostics(self):
        return {
            "outboundMethods": self.sent,
            "notificationCount": self.notification_count,
            "stdoutBytes": self.stdout_bytes,
            "stdoutSha256": self.stdout_hash.hexdigest(),
            "stderrBytes": self.stderr_bytes,
            "stderrSha256": self.stderr_hash.hexdigest(),
            "rpcError": self.rpc_error,
            "ownedProcessExited": self.process.poll() is not None,
            "ownedReadersStopped": not any(reader.is_alive() for reader in self.readers),
        }


def write_new_json(path, value):
    with path.open("x", encoding="utf-8", newline="\n") as destination:
        json.dump(value, destination, ensure_ascii=True, indent=2, allow_nan=False)
        destination.write("\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--codex", required=True)
    parser.add_argument("--schema", required=True)
    parser.add_argument("--thread", required=True)
    parser.add_argument("--output", required=True, help="New evidence directory; existing paths are rejected")
    parser.add_argument("--expected-project", required=True)
    args = parser.parse_args()
    output = None
    server = None
    stage = "preflight"
    try:
        require(str(uuid.UUID(args.thread)) == args.thread, "invalid-thread-id")
        executable = Path(args.codex).resolve(strict=True)
        schema_path = Path(args.schema).resolve(strict=True)
        project = Path(args.expected_project).resolve(strict=True)
        require(project.is_dir(), "invalid-expected-project")
        require(file_sha256(executable) == CODEX_SHA256, "executable-pin-mismatch")
        require(file_sha256(schema_path) == SCHEMA_SHA256, "schema-pin-mismatch")
        contract = read_contract(schema_path)
        requested_output = Path(args.output).absolute()
        require(not requested_output.exists() and not requested_output.is_symlink(), "output-already-exists")
        requested_output.mkdir(exist_ok=False)
        output = requested_output
        stage = "read"
        server = ReadOnlyAppServer(executable, project)
        try:
            history = sanitize_history(server.read(args.thread), args.thread, project, contract)
        finally:
            server.close()
        stage = "write"
        history["capture"] = {
            "formatVersion": 1,
            "runtimeVersion": CODEX_VERSION,
            "executableSha256": CODEX_SHA256,
            "schemaSha256": SCHEMA_SHA256,
            "allTurnsTerminal": True,
            "allItemsFull": True,
            **server.diagnostics(),
        }
        write_new_json(output / "product-history.json", history)
        print(json.dumps({"capture": "completed", "turnCount": len(history["turns"])}))
        return 0
    except (Exception, KeyboardInterrupt) as error:
        failure = {
            "capture": "failed", "stage": stage,
            "code": str(error) if isinstance(error, EvidenceError) else type(error).__name__,
        }
        if server is not None:
            failure["diagnostics"] = server.diagnostics()
        if output is not None:
            try:
                write_new_json(output / "capture-failure.json", failure)
            except Exception:
                pass
        print(json.dumps(failure))
        return 1


if __name__ == "__main__":
    sys.exit(main())
