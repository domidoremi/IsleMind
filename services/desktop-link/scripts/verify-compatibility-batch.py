"""Check reviewed compatibility counts without running products or rewriting the matrix."""

import hashlib
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parents[1]
# SHA-256 of compact JSON [[id, core], ...] in frozen roster order.
FROZEN_ROSTER_SHA256 = "d62bb2ef97b64bbdd68cab2c9ef175d3e054c858261cc71a75aaa29e50013caf"
BUILD_IDENTITY_FIELDS = ("mainAppBuildSha256", "bridgeBuildSha256", "upstreamIdentitySha256")
TURN_IDENTITY_FIELDS = ("productId", "batchId", "bridgeRunId", "upstreamIdentitySha256", "executionTurnRef")
# The Codex driver's 1 MiB native line limit plus room for the local trace wrapper.
CODEX_MODEL_SOURCE_LIMIT = 2 * 1024 * 1024


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON key")
        result[key] = value
    return result


def read_object(data):
    result = json.loads(data, object_pairs_hook=unique_keys)
    require(isinstance(result, dict), "expected JSON object")
    return result


def is_sha256(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def is_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", value) is not None


def is_opaque_label(value):
    return isinstance(value, str) and bool(value) and value == value.strip() and value.isprintable()


def is_positive_json_u64(value):
    return (isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,19}", value) is not None
            and int(value) <= 0xffffffffffffffff)


def verified_file(root, reference):
    require(isinstance(reference, dict), "missing evidence file reference")
    name, digest = reference.get("file"), reference.get("sha256")
    require(isinstance(name, str) and name and is_sha256(digest), "invalid evidence file reference")
    relative = Path(name)
    require(not relative.anchor and ".." not in relative.parts, "evidence path must remain in its archive")
    root = root.resolve()
    path = (root / relative).resolve()
    require(path.is_relative_to(root) and path.is_file(), "evidence file missing or outside its archive")
    return path, digest


def verify_actual_model(root, report):
    reference = report.get("actualModelEvidence")
    require(isinstance(reference, dict), "M1 requires an actual-model evidence reference")
    require(is_bridge_native_id(report.get("executionTurnRef")), "M1 requires a reviewed execution turn reference (Bridge turn ID)")
    path, digest = verified_file(root, reference)
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == digest, "actual-model evidence digest mismatch")
    evidence = read_object(body)
    model = evidence.get("actualModel")
    require(evidence.get("schema") == "islemind.desktop-link.actual-model-evidence.v1"
            and evidence.get("source") == "native_upstream_reported_model"
            and is_opaque_label(model) and model.casefold() != "not_reported", "invalid native actual-model evidence")
    require(all(evidence.get(key) == report.get(key) for key in TURN_IDENTITY_FIELDS),
            "actual-model evidence identity does not match the reviewed execution turn")
    verify_bridge_model_report(root, report, evidence)


def verify_bridge_model_report(root, report, evidence):
    bridge, upstream = evidence.get("bridgeReport"), evidence.get("rawUpstreamReport")
    require(isinstance(bridge, dict) and isinstance(upstream, dict),
            "M1 requires a Bridge model report and its upstream source")
    envelope = verified_json(root, bridge, "Bridge model report")
    message = envelope.get("message")
    batch = message.get("runtimeEvents") if isinstance(message, dict) else None
    session, epoch = report.get("bridgeSessionId"), report.get("bridgeRuntimeEpoch")
    require(isinstance(batch, dict) and is_bridge_native_id(session) and is_bridge_native_id(epoch)
            and batch.get("sessionId") == session and batch.get("runtimeEpoch") == epoch,
            "Bridge model report does not match the reviewed session and runtime")
    if "adapterStartupEvidence" in report:
        require(report.get("adapterSessionId") == session and report.get("adapterRuntimeEpoch") == epoch,
                "Bridge model report does not match the Adapter startup session and runtime")
    events = verify_model_runtime_batch(envelope, message, batch)
    reports = []
    for item in events:
        model = item["event"].get("turnModelReported")
        if isinstance(model, dict) and model.get("turnId") == report["executionTurnRef"]:
            reports.append(model)
    require(len(reports) == 1, "Bridge model report must identify one model event for the execution turn")
    event = reports[0]
    model = event.get("report")
    # Protocol kind 2 reports an actual model; 1 (not reported) and 3 (auto route) do not.
    require(isinstance(model, dict) and type(model.get("kind")) is int and model["kind"] == 2
            and model.get("modelDisplayId") == evidence["actualModel"],
            "Bridge model report does not report the reviewed actual execution model")
    source, digest = verified_file(root, upstream)
    source_digest = event.get("sourceEvidenceDigest")
    require(isinstance(source_digest, list) and len(source_digest) == 32
            and all(type(byte) is int and 0 <= byte <= 255 for byte in source_digest)
            and bytes(source_digest).hex() == digest, "Bridge model report source digest does not match the upstream reference")
    with source.open("rb") as stream:
        require(stream.read(1), "upstream model report is empty")
        stream.seek(0)
        if report["productId"] == "codex":
            native = stream.read(CODEX_MODEL_SOURCE_LIMIT + 1)
            require(len(native) <= CODEX_MODEL_SOURCE_LIMIT, "Codex upstream model report exceeds the capture bound")
            observed = hashlib.sha256(native).hexdigest()
        else:
            native = None
            observed = hashlib.file_digest(stream, "sha256").hexdigest()
    require(observed == digest, "upstream model report digest mismatch")
    if native is not None:
        reject_codex_non_model_source(native)


def verify_model_runtime_batch(envelope, message, batch):
    error = "M1 requires a complete Bridge runtime batch with consistent stream positions"
    require(envelope.keys() == {"message"} and message.keys() == {"runtimeEvents"}
            and batch.keys() == {"subscriptionId", "sessionId", "runtimeEpoch", "firstRuntimeSeq",
                                 "lastRuntimeSeq", "events", "requestNonce"}, error)
    events, subscription, nonce = batch["events"], batch["subscriptionId"], batch["requestNonce"]
    require(isinstance(events, list) and 1 <= len(events) <= 100, error)
    # Live events are sent singly; native replay echoes the subscription and request nonce.
    require((subscription == "" and nonce == [] and len(events) == 1)
            or (is_bridge_native_id(subscription) and isinstance(nonce, list) and len(nonce) == 16
                and all(type(byte) is int and 0 <= byte <= 255 for byte in nonce)), error)
    previous = 0
    for item in events:
        require(isinstance(item, dict) and item.keys() == {"firstRuntimeSeq", "runtimeSeq", "controlRevision", "event"}
                and all(is_positive_json_u64(item[key]) for key in ("firstRuntimeSeq", "runtimeSeq", "controlRevision"))
                and isinstance(item["event"], dict) and len(item["event"]) == 1, error)
        start, end = int(item["firstRuntimeSeq"]), int(item["runtimeSeq"])
        # A model report is a discrete control event, not a range of deltas.
        require(previous < start <= end and ("turnModelReported" not in item["event"] or start == end), error)
        previous = end
    require(batch["firstRuntimeSeq"] == events[0]["firstRuntimeSeq"]
            and batch["lastRuntimeSeq"] == events[-1]["runtimeSeq"], error)
    return events


def reject_codex_non_model_source(native):
    try:
        payload = json.loads(native)
    except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
        return  # Other source formats still require manual upstream review.
    if not isinstance(payload, dict):
        return
    if "message" in payload and payload.get("direction") in ("from_upstream", "to_upstream"):
        require(payload["direction"] == "from_upstream", "outbound Codex trace cannot report an execution model")
        payload = payload.get("message")
    if not isinstance(payload, dict):
        return
    method = payload.get("method")
    require(method != "model/rerouted", "Codex routing notification does not report an execution model")
    require(method != "turn/start", "Codex turn/start requests a model; it does not report an execution model")
    # The pinned app-server Turn schema has no execution model field. Do not infer
    # it from completion or from models mentioned in the turn's items.
    require(method != "turn/completed", "Codex turn completion does not report an execution model")


def verify_engineering_task(root, report):
    reference = report.get("engineeringTaskEvidence")
    require(isinstance(reference, dict), "L2 requires an engineering-task evidence reference")
    require(is_bridge_native_id(report.get("executionTurnRef")), "L2 requires a reviewed execution turn reference (Bridge turn ID)")
    path, digest = verified_file(root, reference)
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == digest, "engineering-task evidence digest mismatch")
    evidence = read_object(body)
    project_file = evidence.get("projectFile")
    require(evidence.get("schema") == "islemind.desktop-link.engineering-task-evidence.v1"
            and evidence.get("source") == "independent_isolated_worktree_capture"
            and is_opaque_label(project_file) and "\\" not in project_file and ":" not in project_file
            and all(part not in ("", ".", "..") for part in project_file.split("/")),
            "invalid independent engineering-task evidence")
    require(all(evidence.get(key) == report.get(key) for key in TURN_IDENTITY_FIELDS),
            "engineering-task evidence identity does not match the reviewed execution turn")
    require("before" in evidence and "after" in evidence, "engineering snapshots must identify both file states")
    snapshots = []
    for entry in (evidence["before"], evidence["after"]):
        if entry is None:
            snapshots.append(None)
            continue
        snapshot, digest = verified_file(root, entry)
        with snapshot.open("rb") as stream:
            observed = hashlib.file_digest(stream, "sha256").hexdigest()
        require(observed == digest, "engineering snapshot digest mismatch")
        snapshots.append(digest)
    before, after = snapshots
    require(before != after, "engineering snapshots do not record a file change")
    verify_independent_engineering_verification(root, evidence, before, after)
    verify_completed_engineering_turn(root, report, evidence)


def verified_json(root, reference, label):
    path, digest = verified_file(root, reference)
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == digest, f"{label} digest mismatch")
    return read_object(body)


def verify_upstream_identity(root, report):
    reference = report.get("upstreamIdentityEvidence")
    require(isinstance(reference, dict), "L2 or M1 requires an upstream identity evidence reference")
    require(reference.get("sha256") == report["upstreamIdentitySha256"],
            "upstream identity evidence does not match the reviewed upstream identity digest")
    identity = verified_json(root, reference, "upstream identity evidence")
    require(identity.get("schema") == "islemind.desktop-link.upstream-identity-evidence.v1"
            and identity.get("source") == "independent_loaded_upstream_capture"
            and is_opaque_label(identity.get("runtimeVersion")) and is_sha256(identity.get("entrySha256"))
            and ("loadedPackageSha256" not in identity or is_sha256(identity["loadedPackageSha256"])),
            "invalid loaded upstream identity evidence")
    require(report["productId"] != "gemini" or "loadedPackageSha256" in identity,
            "Gemini requires a loaded package digest (loadedPackageSha256); the Node entry alone is insufficient")
    require(all(identity.get(key) == report.get(key) for key in
                ("productId", "batchId", "bridgeRunId", "bridgeSessionId", "bridgeRuntimeEpoch")),
            "upstream identity evidence does not match the reviewed product and runtime")
    # The entry of an interpreted product may be a shared host such as Node.
    return identity.get("loadedPackageSha256", identity["entrySha256"])


def verify_native_send_receipt(send):
    # The native phone view serializes the complete CommandReceipt, with uint64s as strings.
    fields = {"bridgeIdentityEpoch", "clientDeviceId", "pairingEpoch", "commandId", "operation",
              "commandDigest", "ledgerRevision", "status", "rejectionCode", "sessionId",
              "interruptOutcome", "targetDigest", "blockerId"}
    require(send.keys() == fields
            and all(is_bridge_native_id(send[key]) for key in ("bridgeIdentityEpoch", "clientDeviceId", "pairingEpoch"))
            and all(isinstance(send[key], list) and len(send[key]) == 32
                    and all(type(byte) is int and 0 <= byte <= 255 for byte in send[key])
                    for key in ("commandDigest", "targetDigest"))
            and is_positive_json_u64(send["ledgerRevision"])
            and all(type(send[key]) is int and send[key] == 0 for key in ("rejectionCode", "interruptOutcome"))
            and send["blockerId"] is None,
            "L2 requires a complete native CommandReceipt for the successful Bridge send")


def verify_completed_engineering_turn(root, report, engineering):
    send_ref, terminal_ref = engineering.get("bridgeSendReceipt"), engineering.get("adapterTerminalReply")
    require(isinstance(send_ref, dict) and isinstance(terminal_ref, dict),
            "L2 requires a Bridge send receipt and an Adapter terminal reply")
    dispatch_ref = engineering.get("adapterSendDispatch")
    require(isinstance(dispatch_ref, dict), "L2 requires an Adapter send dispatch")
    session, epoch = report.get("bridgeSessionId"), report.get("bridgeRuntimeEpoch")
    require(is_bridge_native_id(session) and is_bridge_native_id(epoch),
            "L2 requires a reviewed Bridge session and runtime")
    if "adapterStartupEvidence" in report:
        require(report.get("adapterSessionId") == session and report.get("adapterRuntimeEpoch") == epoch,
                "engineering turn does not match the Adapter startup session and runtime")
    send = verified_json(root, send_ref, "Bridge send receipt")
    # CommandReceipt: SEND_MESSAGE = 2, SUCCEEDED = 5.
    require(send.get("sessionId") == session and is_bridge_native_id(send.get("commandId"))
            and type(send.get("operation")) is int and send["operation"] == 2
            and type(send.get("status")) is int and send["status"] == 5,
            "engineering turn requires a successful Bridge send in the reviewed session")
    verify_native_send_receipt(send)
    terminal = verified_json(root, terminal_ref, "Adapter terminal reply")
    envelope, seq = terminal.get("envelope"), terminal.get("seq")
    body = envelope.get("body") if isinstance(envelope, dict) else None
    reply = body.get("reply") if isinstance(body, dict) else None
    require(terminal.get("direction") == "from_adapter" and type(seq) is int and seq > 0
            and isinstance(reply, dict), "invalid Adapter terminal reply")
    evidence = reply.get("evidence")
    turn = evidence.get("turnState") if isinstance(evidence, dict) else None
    # AdapterReply: UPSTREAM_STATE = 3; TurnStateEvent: COMPLETED = 2.
    require(reply.get("commandId") == send["commandId"] and reply.get("sessionId") == session
            and reply.get("runtimeEpoch") == epoch and is_bridge_native_id(reply.get("dispatchAttemptId"))
            and type(reply.get("outcome")) is int and reply["outcome"] == 3
            and isinstance(turn, dict) and turn.get("turnId") == report["executionTurnRef"]
            and type(turn.get("state")) is int and turn["state"] == 2,
            "Adapter terminal reply does not match the Bridge send and engineering turn")
    # The Bridge receipt lacks the dispatch attempt and assigned turn IDs.
    dispatch = verified_json(root, dispatch_ref, "Adapter send dispatch")
    envelope, dispatch_seq = dispatch.get("envelope"), dispatch.get("seq")
    body = envelope.get("body") if isinstance(envelope, dict) else None
    command = body.get("command") if isinstance(body, dict) else None
    operation = command.get("operation") if isinstance(command, dict) else None
    require(dispatch.get("direction") == "to_adapter" and type(dispatch_seq) is int and 0 < dispatch_seq < seq
            and isinstance(operation, dict) and operation.keys() == {"sendMessage"}
            and isinstance(operation["sendMessage"], dict), "invalid or out-of-order Adapter send dispatch")
    text = operation["sendMessage"].get("text")
    require(isinstance(text, str) and text.strip() and len(text.encode("utf-8")) <= 48 * 1024,
            "invalid engineering task text in Adapter send dispatch")
    require(all(command.get(key) == reply[key] for key in ("commandId", "sessionId", "runtimeEpoch", "dispatchAttemptId"))
            and command.get("assignedTurnId") == turn["turnId"],
            "Adapter send dispatch does not match the Adapter terminal reply and engineering turn")
    committed = terminal.get("bridgeCommittedReceipt")
    require(isinstance(committed, dict) and committed, "L2 requires the Bridge committed receipt in the Adapter terminal trace")
    verify_native_send_receipt(committed)
    require(type(committed["status"]) is int and type(committed["operation"]) is int and send == committed,
            "main app send receipt does not match the Bridge committed receipt for the reviewed turn")


def verify_independent_engineering_verification(root, engineering, before, after):
    reference = engineering.get("independentVerification")
    require(isinstance(reference, dict), "L2 requires an independent engineering verification reference")
    verification = verified_json(root, reference, "independent engineering verification")
    require(verification.get("schema") == "islemind.desktop-link.independent-engineering-verification.v1"
            and verification.get("source") == "independent_acceptance_reviewer",
            "invalid independent engineering verification")
    require(all(verification.get(key) == engineering[key] for key in TURN_IDENTITY_FIELDS),
            "independent engineering verification identity does not match the reviewed execution turn")
    require(verification.get("projectFile") == engineering["projectFile"]
            and "beforeSha256" in verification and verification["beforeSha256"] == before
            and "afterSha256" in verification and verification["afterSha256"] == after,
            "independent engineering verification does not match the engineering snapshots")
    exit_code = verification.get("exitCode")
    require(verification.get("passed") is True and type(exit_code) is int and exit_code == 0,
            "independent engineering verification did not pass")
    output, digest = verified_file(root, verification.get("output"))
    with output.open("rb") as stream:
        require(stream.read(1), "independent engineering verification output is empty")
        stream.seek(0)
        observed = hashlib.file_digest(stream, "sha256").hexdigest()
    require(observed == digest, "independent engineering verification output digest mismatch")


def is_bridge_native_id(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{32}", value) is not None


def verify_adapter_startup(root, report):
    startup = verified_json(root, report["adapterStartupEvidence"], "Adapter startup evidence")
    require(startup.get("schema") == "islemind.desktop-link.adapter-startup-evidence.v1"
            and startup.get("source") == "process_bound_adapter_image"
            and is_sha256(startup.get("adapterBuildSha256")), "invalid process-bound Adapter startup evidence")
    require(all(startup.get(key) == report.get(key) for key in ("productId", "batchId", "bridgeRunId")),
            "Adapter startup evidence identity does not match the receipt")
    capture = verified_json(root, startup.get("capture"), "Adapter process capture")
    pid = capture.get("adapterPid")
    require(capture.get("schema") == "islemind.desktop-link.windows-adapter-startup-capture.v1"
            and capture.get("source") == "process_bound_adapter_image"
            and type(pid) is int and 0 < pid <= 0xffffffff
            and is_id(capture.get("profileId"))
            and all(is_bridge_native_id(capture.get(key)) for key in
                    ("sessionId", "runtimeEpoch", "createCommandId", "dispatchAttemptId")),
            "invalid Adapter process capture")
    require(capture.get("bridgeRunId") == report["bridgeRunId"]
            and capture.get("profileId") == report.get("adapterProfileId")
            and capture.get("sessionId") == report.get("adapterSessionId")
            and capture.get("runtimeEpoch") == report.get("adapterRuntimeEpoch")
            and capture.get("imageSha256") == startup["adapterBuildSha256"],
            "Adapter process capture does not match the reviewed run and session")
    create = verified_json(root, startup.get("createReceipt"), "Adapter session create receipt")
    # CommandReceipt uses protobuf RemoteOperation and CommandStatus numeric values.
    require(type(create.get("operation")) is int and create["operation"] == 1
            and type(create.get("status")) is int and create["status"] == 5
            and create.get("commandId") == capture["createCommandId"]
            and create.get("sessionId") == capture["sessionId"],
            "Adapter session create receipt does not confirm the captured session")


def reviewed_products(reference, reports_root, roster):
    if reference is None:
        return None, set(), 0
    path, digest = verified_file(reports_root, reference)
    body = path.read_bytes()
    require(hashlib.sha256(body).hexdigest() == digest, "reviewed batch digest mismatch")
    batch = read_object(body)
    batch_id = batch.get("batchId")
    require(batch.get("schema") == "islemind.desktop-link.reviewed-compatibility-batch.v1"
            and is_id(batch_id) and batch.get("rosterSha256") == FROZEN_ROSTER_SHA256,
            "invalid reviewed batch identity or roster")
    receipts = batch.get("receipts")
    require(isinstance(receipts, list), "missing reviewed batch receipts")
    seen_products, seen_runs, seen_evidence, seen_sessions, passed = set(), set(), set(), set(), set()
    seen_upstream_content = set()
    for receipt in receipts:
        require(isinstance(receipt, dict), "invalid product receipt")
        product, run = receipt.get("productId"), receipt.get("bridgeRunId")
        require(is_id(product) and product in roster and product not in seen_products,
                "unknown or duplicate receipt product")
        require(receipt.get("batchId") == batch_id and is_id(run) and run not in seen_runs,
                "receipt is outside this batch or reuses a Bridge run")
        require(receipt.get("source") == "real_bridge_main_app"
                and all(is_sha256(receipt.get(key)) for key in BUILD_IDENTITY_FIELDS),
                "receipt lacks real Bridge and loaded runtime provenance")
        l2, m1 = receipt.get("l2"), receipt.get("m1")
        require(type(l2) is bool and type(m1) is bool, "receipt must record both L2 and M1 results")
        require(not m1 or receipt.get("actualModelStatus") == "reported",
                "M1 requires attributable actual-model evidence")
        evidence, evidence_digest = verified_file(path.parent, receipt.get("evidence"))
        require(evidence != path and evidence_digest not in seen_evidence,
                "product receipts cannot reuse an evidence artifact")
        evidence_body = evidence.read_bytes()
        require(hashlib.sha256(evidence_body).hexdigest() == evidence_digest, "product evidence digest mismatch")
        report = read_object(evidence_body)
        require(report.get("schema") == "islemind.desktop-link.reviewed-product-evidence.v1",
                "invalid reviewed product evidence schema")
        require(all(report.get(key) == receipt.get(key) for key in
                    ("productId", "batchId", "bridgeRunId", "source", *BUILD_IDENTITY_FIELDS)),
                "product evidence identity does not match the receipt")
        require(report.get("l2") is l2 and report.get("m1") is m1
                and report.get("actualModelStatus") == receipt.get("actualModelStatus"),
                "product evidence results do not match the receipt")
        if l2 or m1:
            upstream_content = verify_upstream_identity(path.parent, report)
        if l2:
            verify_engineering_task(path.parent, report)
        if m1:
            verify_actual_model(path.parent, report)
        if "adapterStartupEvidence" in report:
            verify_adapter_startup(path.parent, report)
        if l2 or m1:
            # A persisted Bridge session belongs to one Agent profile regardless of runtime epoch.
            session = report["bridgeSessionId"]
            require(session not in seen_sessions, "product receipts cannot reuse a Bridge session")
            require(upstream_content not in seen_upstream_content,
                    "product receipts cannot reuse loaded upstream product content")
            seen_sessions.add(session)
            seen_upstream_content.add(upstream_content)
        seen_products.add(product)
        seen_runs.add(run)
        seen_evidence.add(evidence_digest)
        if l2 and m1:
            passed.add(product)
    return batch_id, passed, len(seen_products)


def verify(matrix_path, reports_root):
    matrix = read_object(matrix_path.read_bytes())
    require(matrix.get("schema") == "islemind.desktop-link.compatibility.v1"
            and matrix.get("baseline") == "v3.5" and matrix.get("frozenOn") == "2026-11-26"
            and matrix.get("denominator") == 24 and matrix.get("requiredL2AndM1") == 22
            and matrix.get("requiredCore") == 8 and matrix.get("fixtureResultsCountTowardCompatibility") is False,
            "compatibility baseline or acceptance rules changed")
    products = matrix.get("products")
    require(isinstance(products, list) and len(products) == 24
            and all(isinstance(row, dict) and is_id(row.get("id")) and type(row.get("core")) is bool
                    and type(row.get("acceptedL2AndM1")) is bool for row in products),
            "invalid frozen roster rows")
    frozen = json.dumps([[row["id"], row["core"]] for row in products], separators=(",", ":")).encode("ascii")
    require(hashlib.sha256(frozen).hexdigest() == FROZEN_ROSTER_SHA256, "frozen roster changed")
    roster = {row["id"]: row["core"] for row in products}
    batch_id, passed, reviewed_count = reviewed_products(matrix.get("reviewedBatch"), reports_root, roster)
    core_passed = sum(roster[product] for product in passed)
    claimed = {row["id"] for row in products if row["acceptedL2AndM1"]}
    require(claimed == passed and type(matrix.get("passedL2AndM1")) is int
            and matrix["passedL2AndM1"] == len(passed) and type(matrix.get("corePassed")) is int
            and matrix["corePassed"] == core_passed, "matrix claims do not match the single reviewed batch")
    real_products_run = matrix.get("realProductsRun")
    require(type(real_products_run) is int and reviewed_count <= real_products_run <= len(roster),
            "real product count must cover reviewed receipts and stay within the frozen roster")
    return {
        "reviewedBatchId": batch_id,
        "passedL2AndM1": len(passed),
        "denominator": 24,
        "corePassed": core_passed,
        "coreDenominator": 8,
        "compatibilityThresholdMet": len(passed) >= 22 and core_passed == 8,
    }


if __name__ == "__main__":
    try:
        result = verify(ROOT / "profiles" / "compatibility.json", ROOT / "reports")
    except (ValueError, OSError, RuntimeError) as error:
        sys.exit(f"Compatibility evidence rejected: {error}")
    print(json.dumps(result))
