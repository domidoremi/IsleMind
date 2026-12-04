import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("verify-compatibility-batch.py")
spec = importlib.util.spec_from_file_location("verify_compatibility_batch", SCRIPT)
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class CompatibilityBatchTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.reports = self.root / "reports"
        self.batch_dir = self.reports / "reviewed"
        self.batch_dir.mkdir(parents=True)
        self.matrix_path = self.root / "compatibility.json"
        self.matrix = json.loads((gate.ROOT / "profiles" / "compatibility.json").read_bytes())
        self.batch = {
            "schema": "islemind.desktop-link.reviewed-compatibility-batch.v1",
            "batchId": "synthetic-test-only",
            "rosterSha256": gate.FROZEN_ROSTER_SHA256,
            "receipts": [],
        }

    def make_receipt(self, product, *, l2=True, m1=True, session_product=None, epoch_product=None, turn_product=None,
                     identity_changes=None, include_loaded_package=True):
        receipt = {
            "productId": product,
            "batchId": self.batch["batchId"],
            "source": "real_bridge_main_app",
            "bridgeRunId": f"synthetic-run-{product}",
            "mainAppBuildSha256": "a" * 64,
            "bridgeBuildSha256": "b" * 64,
            "upstreamIdentitySha256": "c" * 64,
            "l2": l2,
            "m1": m1,
            "actualModelStatus": "reported",
        }
        report = {"schema": "islemind.desktop-link.reviewed-product-evidence.v1", **receipt}
        if l2 or m1:
            for field, kind, owner in (
                ("executionTurnRef", "turn", turn_product or product),
                ("bridgeSessionId", "session", session_product or product),
                ("bridgeRuntimeEpoch", "epoch", epoch_product or product),
            ):
                report[field] = hashlib.sha256(f"synthetic-{kind}-{owner}".encode()).hexdigest()[:32]
            package = {"loadedPackageSha256": hashlib.sha256(b"synthetic-gemini-package").hexdigest()} if (
                product == "gemini" and include_loaded_package
            ) else {}
            identity = self.write_attachment(f"{product}-upstream-identity.json", {
                "schema": "islemind.desktop-link.upstream-identity-evidence.v1",
                "source": "independent_loaded_upstream_capture",
                **{key: report[key] for key in
                   ("productId", "batchId", "bridgeRunId", "bridgeSessionId", "bridgeRuntimeEpoch")},
                "runtimeVersion": "0.0.0-fixture",
                "entrySha256": hashlib.sha256(f"synthetic-entry-{product}".encode()).hexdigest(),
                **package,
                **(identity_changes or {}),
            })
            report["upstreamIdentityEvidence"] = identity
            receipt["upstreamIdentitySha256"] = report["upstreamIdentitySha256"] = identity["sha256"]
        if l2:
            committed_send = {
                "bridgeIdentityEpoch": "a" * 32,
                "clientDeviceId": "b" * 32,
                "pairingEpoch": "c" * 32,
                "commandId": "3" * 32,
                "sessionId": report["bridgeSessionId"],
                "operation": 2,
                "commandDigest": [1] * 32,
                "ledgerRevision": "12",
                "status": 5,
                "rejectionCode": 0,
                "interruptOutcome": 0,
                "targetDigest": [2] * 32,
                "blockerId": None,
            }
            send = self.write_attachment(f"{product}-send-receipt.json", committed_send)
            dispatch = self.write_attachment(f"{product}-adapter-send-dispatch.json", {
                "seq": 9,
                "direction": "to_adapter",
                "envelope": {"body": {"command": {
                    "commandId": "3" * 32,
                    "dispatchAttemptId": "4" * 32,
                    "sessionId": report["bridgeSessionId"],
                    "runtimeEpoch": report["bridgeRuntimeEpoch"],
                    "assignedTurnId": report["executionTurnRef"],
                    "operation": {"sendMessage": {"text": "Fix invoice total"}},
                }}},
            })
            terminal = self.write_attachment(f"{product}-adapter-terminal.json", {
                "seq": 12,
                "direction": "from_adapter",
                "bridgeCommittedReceipt": committed_send,
                "envelope": {"body": {"reply": {
                    "commandId": "3" * 32,
                    "dispatchAttemptId": "4" * 32,
                    "sessionId": report["bridgeSessionId"],
                    "runtimeEpoch": report["bridgeRuntimeEpoch"],
                    "outcome": 3,
                    "evidence": {"turnState": {"turnId": report["executionTurnRef"], "state": 2}},
                }}},
            })
            engineering = {
                "schema": "islemind.desktop-link.engineering-task-evidence.v1",
                "source": "independent_isolated_worktree_capture",
                **{key: report[key] for key in
                   ("productId", "batchId", "bridgeRunId", "upstreamIdentitySha256", "executionTurnRef")},
                "projectFile": "invoice.py",
                "before": self.write_attachment(f"{product}-before.py.txt", b"def total(items): return 0\n"),
                "after": self.write_attachment(f"{product}-after.py.txt", b"def total(items): return sum(items)\n"),
                "bridgeSendReceipt": send,
                "adapterSendDispatch": dispatch,
                "adapterTerminalReply": terminal,
            }
            engineering["independentVerification"] = self.write_independent_verification(product, engineering)
            report["engineeringTaskEvidence"] = self.write_attachment(f"{product}-engineering.json", engineering)
        if m1:
            upstream = self.write_attachment(f"{product}-upstream.txt", b"synthetic upstream execution report")
            bridge = self.write_attachment(f"{product}-bridge-model.json", {
                "message": {"runtimeEvents": {
                    "subscriptionId": "",
                    "sessionId": report["bridgeSessionId"],
                    "runtimeEpoch": report["bridgeRuntimeEpoch"],
                    "firstRuntimeSeq": "9",
                    "lastRuntimeSeq": "9",
                    "requestNonce": [],
                    "events": [{
                        "firstRuntimeSeq": "9", "runtimeSeq": "9", "controlRevision": "15",
                        "event": {"turnModelReported": {
                            "turnId": report["executionTurnRef"],
                            "report": {"kind": 2, "modelDisplayId": "synthetic-model",
                                       "providerDisplayName": "Synthetic", "fallbackReported": False},
                            "sourceEvidenceDigest": list(bytes.fromhex(upstream["sha256"])),
                        }},
                    }],
                }},
            })
            report["actualModelEvidence"] = self.write_attachment(f"{product}-model.json", {
                "schema": "islemind.desktop-link.actual-model-evidence.v1",
                "source": "native_upstream_reported_model",
                **{key: report[key] for key in
                   ("productId", "batchId", "bridgeRunId", "upstreamIdentitySha256", "executionTurnRef")},
                "actualModel": "synthetic-model",
                "bridgeReport": bridge,
                "rawUpstreamReport": upstream,
            })
        self.write_evidence(receipt, report)
        self.batch["receipts"].append(receipt)
        return receipt

    def write_independent_verification(self, product, engineering):
        return self.write_attachment(f"{product}-verification.json", {
            "schema": "islemind.desktop-link.independent-engineering-verification.v1",
            "source": "independent_acceptance_reviewer",
            **{key: engineering[key] for key in
               ("productId", "batchId", "bridgeRunId", "upstreamIdentitySha256", "executionTurnRef", "projectFile")},
            "beforeSha256": engineering["before"]["sha256"] if engineering["before"] else None,
            "afterSha256": engineering["after"]["sha256"] if engineering["after"] else None,
            "passed": True,
            "exitCode": 0,
            "output": self.write_attachment(f"{product}-verification-output.txt", b"synthetic reviewer output\n"),
        })

    def write_evidence(self, receipt, data):
        receipt["evidence"] = self.write_attachment(f"{receipt['productId']}.json", data)

    def write_attachment(self, name, data):
        path = self.batch_dir / name
        body = data if isinstance(data, bytes) else json.dumps(data).encode()
        path.write_bytes(body)
        return {"file": path.name, "sha256": hashlib.sha256(body).hexdigest()}

    def score(self, accepted=(), *, with_batch=True):
        batch_body = json.dumps(self.batch).encode()
        (self.batch_dir / "batch.json").write_bytes(batch_body)
        self.matrix["reviewedBatch"] = (
            {"file": "reviewed/batch.json", "sha256": hashlib.sha256(batch_body).hexdigest()}
            if with_batch else None
        )
        core_passed = 0
        for row in self.matrix["products"]:
            row["acceptedL2AndM1"] = row["id"] in accepted
            core_passed += row["core"] and row["acceptedL2AndM1"]
        self.matrix["passedL2AndM1"] = len(accepted)
        self.matrix["corePassed"] = core_passed
        return self.verify_written_matrix()

    def verify_written_matrix(self):
        self.matrix_path.write_text(json.dumps(self.matrix), encoding="utf-8")
        return gate.verify(self.matrix_path, self.reports)

    def test_historical_no_reviewed_batch_can_only_claim_zero(self):
        self.assertEqual(self.score(with_batch=False)["passedL2AndM1"], 0)
        with self.assertRaisesRegex(ValueError, "do not match"):
            self.score(["codex"], with_batch=False)

    def test_threshold_requires_both_22_products_and_every_core(self):
        ids = [row["id"] for row in self.matrix["products"]]
        for indices, expected in ((range(21), False), (range(1, 23), False), (range(22), True)):
            with self.subTest(indices=indices):
                self.batch["receipts"].clear()
                accepted = [ids[i] for i in indices]
                self.matrix["realProductsRun"] = len(accepted)
                for product in accepted:
                    self.make_receipt(product)
                self.assertEqual(self.score(accepted)["compatibilityThresholdMet"], expected)

    def test_rejects_a_threshold_claim_that_exceeds_the_real_product_run_count(self):
        accepted = [row["id"] for row in self.matrix["products"][:22]]
        for product in accepted:
            self.make_receipt(product)
        self.matrix["realProductsRun"] = 1
        with self.assertRaisesRegex(ValueError, "real product count"):
            self.score(accepted)

    def test_real_product_run_count_covers_failed_receipts_and_allows_historical_runs(self):
        self.make_receipt("codex")
        self.make_receipt("claude", l2=False, m1=False)
        self.matrix["realProductsRun"] = 1
        with self.assertRaisesRegex(ValueError, "real product count"):
            self.score(["codex"])
        for count in (2, 3):
            with self.subTest(count=count):
                self.matrix["realProductsRun"] = count
                self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)

    def test_single_level_counts_do_not_combine_across_products_or_duplicate_receipts(self):
        first = self.make_receipt("codex", m1=False)
        self.make_receipt("claude", l2=False)
        self.matrix["realProductsRun"] = 2
        self.assertEqual(self.score()["passedL2AndM1"], 0)
        self.batch["receipts"].append(dict(first, l2=False, m1=True))
        with self.assertRaisesRegex(ValueError, "duplicate receipt product"):
            self.score(["codex"])

    def test_roster_replacement_and_lower_threshold_are_rejected(self):
        original = copy.deepcopy(self.matrix)
        self.matrix["products"][-1]["id"] = "different-product"
        with self.assertRaisesRegex(ValueError, "frozen roster changed"):
            self.score()
        self.matrix = original
        self.matrix["requiredL2AndM1"] = 21
        with self.assertRaisesRegex(ValueError, "acceptance rules changed"):
            self.score()

    def test_rejects_unqualified_source_separate_batch_and_missing_actual_model(self):
        receipt = self.make_receipt("codex")
        original = receipt.copy()
        for key, value, error in (
            ("source", "fixture", "lacks real Bridge"),
            ("source", "direct_protocol", "lacks real Bridge"),
            ("source", "read_only", "lacks real Bridge"),
            ("source", "current_chat", "lacks real Bridge"),
            ("upstreamIdentitySha256", "", "loaded runtime provenance"),
            ("batchId", "different-batch", "outside this batch"),
            ("actualModelStatus", "not_reported", "actual-model evidence"),
            ("productId", "unlisted-product", "unknown or duplicate"),
        ):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, error):
                receipt.update(original, **{key: value})
                self.score(["codex"])

    def test_rejects_copying_another_products_run_or_evidence(self):
        first = self.make_receipt("codex")
        second = self.make_receipt("claude")
        original_run = second["bridgeRunId"]
        second["bridgeRunId"] = first["bridgeRunId"]
        with self.assertRaisesRegex(ValueError, "reuses a Bridge run"):
            self.score(["codex", "claude"])
        second["bridgeRunId"] = original_run
        (self.batch_dir / second["evidence"]["file"]).write_bytes(
            (self.batch_dir / first["evidence"]["file"]).read_bytes()
        )
        second["evidence"]["sha256"] = first["evidence"]["sha256"]
        with self.assertRaisesRegex(ValueError, "reuse an evidence artifact"):
            self.score(["codex", "claude"])

    def test_rejects_relabeling_one_bridge_session_as_two_products(self):
        self.matrix["realProductsRun"] = 2
        for first_m1, second_l2, epoch_product, turn_product, accepted in (
            (True, True, "codex", "codex", ["codex", "gemini"]),
            (False, False, "codex", None, []),
            (True, True, "gemini", None, ["codex", "gemini"]),
        ):
            with self.subTest(first_m1=first_m1, second_l2=second_l2, epoch_product=epoch_product):
                self.batch["receipts"].clear()
                self.make_receipt("codex", m1=first_m1)
                self.make_receipt("gemini", l2=second_l2, session_product="codex",
                                  epoch_product=epoch_product, turn_product=turn_product)
                with self.assertRaisesRegex(ValueError, "reuse a Bridge session"):
                    self.score(accepted)

    def test_distinct_runs_cannot_count_the_same_loaded_product_as_two_products(self):
        self.matrix["realProductsRun"] = 2
        shared_entry = "d" * 64
        shared_package = "e" * 64
        for first_identity, second_identity in (
            ({"entrySha256": shared_entry}, {"entrySha256": shared_entry, "runtimeVersion": "different-label"}),
            ({"loadedPackageSha256": shared_package}, {"loadedPackageSha256": shared_package}),
        ):
            with self.subTest(first=first_identity, second=second_identity):
                self.batch["receipts"].clear()
                self.make_receipt("codex", identity_changes=first_identity)
                self.make_receipt("claude", identity_changes=second_identity)
                with self.assertRaisesRegex(ValueError, "reuse loaded upstream product content"):
                    self.score(["codex", "claude"])

        self.batch["receipts"].clear()
        self.make_receipt("gemini", identity_changes={"entrySha256": shared_entry, "loadedPackageSha256": shared_package})
        self.make_receipt("opencode", identity_changes={"entrySha256": shared_entry, "loadedPackageSha256": "f" * 64})
        self.assertEqual(self.score(["gemini", "opencode"])["passedL2AndM1"], 2)

    def test_rejects_synthetic_partial_evidence_under_a_new_passing_receipt(self):
        receipt = self.make_receipt("codex")
        # Preserve the rejected schema/status contract without reading private
        # historical archives or presenting this fixture as a real receipt.
        report = {
            "schema": "islemind.codex-question-engineering-acceptance.v1",
            "acceptedL2AndM1": False,
            "productionReady": False,
            "fixture": "synthetic-test-only",
        }
        self.assertIs(report["acceptedL2AndM1"], False)
        self.write_evidence(receipt, report)
        with self.assertRaisesRegex(ValueError, "reviewed product evidence schema"):
            self.score(["codex"])

    def test_rejects_validly_hashed_evidence_for_another_identity_or_result(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        for key, value, error in (
            ("productId", "claude", "evidence identity"),
            ("batchId", "earlier-batch", "evidence identity"),
            ("bridgeRunId", "earlier-run", "evidence identity"),
            ("source", "direct_protocol", "evidence identity"),
            ("mainAppBuildSha256", "d" * 64, "evidence identity"),
            ("bridgeBuildSha256", "e" * 64, "evidence identity"),
            ("upstreamIdentitySha256", "f" * 64, "evidence identity"),
            ("l2", False, "evidence results"),
            ("m1", 1, "evidence results"),
            ("actualModelStatus", "not_reported", "evidence results"),
        ):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, error):
                self.write_evidence(receipt, dict(report, **{key: value}))
                self.score(["codex"])

    def test_each_claimed_level_requires_an_upstream_identity_attachment(self):
        for l2, m1 in ((True, False), (False, True), (True, True)):
            with self.subTest(l2=l2, m1=m1):
                self.batch["receipts"].clear()
                receipt = self.make_receipt("codex", l2=l2, m1=m1)
                report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
                report.pop("upstreamIdentityEvidence")
                self.write_evidence(receipt, report)
                with self.assertRaisesRegex(ValueError, "requires an upstream identity evidence reference"):
                    self.score(["codex"] if l2 and m1 else [])

    def test_gemini_requires_its_loaded_package_not_just_the_node_host(self):
        node = hashlib.sha256(b"synthetic-shared-node-host").hexdigest()
        for l2, m1 in ((True, False), (False, True), (True, True)):
            for include_package in (False, True):
                with self.subTest(l2=l2, m1=m1, include_package=include_package):
                    self.batch["receipts"].clear()
                    self.make_receipt("gemini", l2=l2, m1=m1, identity_changes={
                        "entrySha256": node, "runtimeVersion": "0.71.1",
                    }, include_loaded_package=include_package)
                    products = ["gemini"] if l2 and m1 else []
                    if include_package:
                        self.assertEqual(self.score(products)["passedL2AndM1"], len(products))
                    else:
                        with self.assertRaisesRegex(ValueError, "Gemini requires a loaded package digest"):
                            self.score(products)

    def test_upstream_identity_digest_must_reference_the_intact_archive_file(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        reference = report["upstreamIdentityEvidence"]
        path = self.batch_dir / reference["file"]
        identity = json.loads(path.read_bytes())
        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)

        substituted = self.write_attachment("substituted-identity.json", dict(identity, runtimeVersion="other-version"))
        self.write_evidence(receipt, dict(report, upstreamIdentityEvidence=substituted))
        with self.assertRaisesRegex(ValueError, "does not match the reviewed upstream identity digest"):
            self.score(["codex"])

        self.write_evidence(receipt, report)
        path.write_bytes(b"tampered identity")
        with self.assertRaisesRegex(ValueError, "upstream identity evidence digest mismatch"):
            self.score(["codex"])
        path.unlink()
        with self.assertRaisesRegex(ValueError, "evidence file missing"):
            self.score(["codex"])

    def test_upstream_identity_must_belong_to_the_reviewed_product_and_runtime(self):
        wrong_identity = (("productId", "gemini"), ("batchId", "earlier-batch"), ("bridgeRunId", "earlier-run"),
                          ("bridgeSessionId", "1" * 32), ("bridgeRuntimeEpoch", "2" * 32))
        invalid_capture = (("schema", "legacy"), ("source", "installed_package_only"), ("runtimeVersion", ""),
                           ("entrySha256", "unknown"), ("loadedPackageSha256", "unknown"))
        for key, value, error in (
            *((key, value, "upstream identity evidence does not match the reviewed product and runtime")
              for key, value in wrong_identity),
            *((key, value, "invalid loaded upstream identity evidence") for key, value in invalid_capture),
        ):
            with self.subTest(key=key):
                self.batch["receipts"].clear()
                self.make_receipt("codex", identity_changes={key: value})
                with self.assertRaisesRegex(ValueError, error):
                    self.score(["codex"])

    def test_l2_boolean_without_an_engineering_task_attachment_does_not_pass(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        report.pop("engineeringTaskEvidence")
        self.write_evidence(receipt, report)
        with self.assertRaisesRegex(ValueError, "requires an engineering-task evidence reference"):
            self.score(["codex"])

    def test_l2_requires_matching_independent_snapshots_with_a_genuine_change(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        reference = report["engineeringTaskEvidence"]
        evidence = json.loads((self.batch_dir / reference["file"]).read_bytes())
        copied_before = self.write_attachment("copied-before.py.txt", (self.batch_dir / evidence["before"]["file"]).read_bytes())

        def attach(data):
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=self.write_attachment(reference["file"], data)))

        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        for key, value, error in (
            ("source", "agent_claim", "invalid independent engineering-task evidence"),
            ("projectFile", "../invoice.py", "invalid independent engineering-task evidence"),
            ("executionTurnRef", "earlier-turn", "engineering-task evidence identity"),
            ("bridgeRunId", "earlier-run", "engineering-task evidence identity"),
            ("upstreamIdentitySha256", "d" * 64, "engineering-task evidence identity"),
            ("after", copied_before, "engineering snapshots do not record a file change"),
        ):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, error):
                attach(dict(evidence, **{key: value}))
                self.score(["codex"])
        attach(evidence)
        (self.batch_dir / evidence["after"]["file"]).write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "engineering snapshot digest mismatch"):
            self.score(["codex"])

    def test_l2_can_have_an_added_or_removed_engineering_artifact(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        reference = report["engineeringTaskEvidence"]
        evidence = json.loads((self.batch_dir / reference["file"]).read_bytes())
        for key in ("before", "after"):
            with self.subTest(absent=key):
                changed = dict(evidence, **{key: None})
                changed["independentVerification"] = self.write_independent_verification("codex", changed)
                updated = self.write_attachment(reference["file"], changed)
                self.write_evidence(receipt, dict(report, engineeringTaskEvidence=updated))
                self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        for changed in (dict(evidence, before=None, after=None), {key: value for key, value in evidence.items() if key != "before"}):
            with self.subTest(fields=tuple(changed)), self.assertRaisesRegex(ValueError, "engineering snapshots"):
                updated = self.write_attachment(reference["file"], changed)
                self.write_evidence(receipt, dict(report, engineeringTaskEvidence=updated))
                self.score(["codex"])

    def test_l2_verification_requires_a_successful_reviewer_receipt_for_the_same_change(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        engineering_path = self.batch_dir / report["engineeringTaskEvidence"]["file"]
        engineering = json.loads(engineering_path.read_bytes())
        verification_path = self.batch_dir / engineering["independentVerification"]["file"]
        verification = json.loads(verification_path.read_bytes())

        def attach(data):
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=self.write_attachment(engineering_path.name, data)))

        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        attach({key: value for key, value in engineering.items() if key != "independentVerification"})
        with self.assertRaisesRegex(ValueError, "requires an independent engineering verification reference"):
            self.score(["codex"])
        substituted_after = self.write_attachment("substituted-after.py.txt", b"def total(items): return 1\n")
        attach(dict(engineering, after=substituted_after))
        with self.assertRaisesRegex(ValueError, "verification does not match the engineering snapshots"):
            self.score(["codex"])
        for changes, error in (
            ({"source": "agent_claim"}, "invalid independent engineering verification"),
            ({"passed": False}, "did not pass"),
            ({"exitCode": 1}, "did not pass"),
            ({"exitCode": False}, "did not pass"),
            ({"executionTurnRef": "another-turn"}, "verification identity"),
            ({"bridgeRunId": "another-run"}, "verification identity"),
            ({"upstreamIdentitySha256": "e" * 64}, "verification identity"),
            ({"projectFile": "another.py"}, "verification does not match the engineering snapshots"),
            ({"beforeSha256": "d" * 64}, "verification does not match the engineering snapshots"),
            ({"afterSha256": verification["beforeSha256"]}, "verification does not match the engineering snapshots"),
            ({"output": None}, "missing evidence file reference"),
            ({"output": self.write_attachment("empty-verification.txt", b"")}, "verification output is empty"),
        ):
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, error):
                updated = self.write_attachment(verification_path.name, dict(verification, **changes))
                attach(dict(engineering, independentVerification=updated))
                self.score(["codex"])

        updated = self.write_attachment(verification_path.name, verification)
        attach(dict(engineering, independentVerification=updated))
        output_path = self.batch_dir / verification["output"]["file"]
        output_path.write_bytes(b"tampered output")
        with self.assertRaisesRegex(ValueError, "verification output digest mismatch"):
            self.score(["codex"])
        verification_path.write_bytes(b"tampered verification receipt")
        with self.assertRaisesRegex(ValueError, "verification digest mismatch"):
            self.score(["codex"])

    def test_m1_reported_status_without_an_actual_model_attachment_does_not_pass(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        report.pop("actualModelEvidence")
        self.write_evidence(receipt, report)
        with self.assertRaisesRegex(ValueError, "requires an actual-model evidence reference"):
            self.score(["codex"])

    def test_l2_requires_a_completed_bridge_send_linked_to_the_engineering_turn(self):
        receipt = self.make_receipt("codex", m1=False)
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        path = self.batch_dir / report["engineeringTaskEvidence"]["file"]
        engineering = json.loads(path.read_bytes())

        def attach(data):
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=self.write_attachment(path.name, data)))

        self.assertEqual(self.score()["passedL2AndM1"], 0)
        for key in ("bridgeSendReceipt", "adapterTerminalReply"):
            with self.subTest(missing=key), self.assertRaisesRegex(ValueError, "requires a Bridge send receipt and an Adapter terminal reply"):
                attach({name: value for name, value in engineering.items() if name != key})
                self.score()
        for key, field_path, replacement, error in (
            ("bridgeSendReceipt", ("status",), 9, "successful Bridge send"),
            ("bridgeSendReceipt", ("operation",), 1, "successful Bridge send"),
            ("bridgeSendReceipt", ("commandId",), "7" * 32, "does not match the Bridge send and engineering turn"),
            ("adapterTerminalReply", ("direction",), "to_adapter", "invalid Adapter terminal reply"),
            ("adapterTerminalReply", ("envelope", "body", "reply", "runtimeEpoch"), "8" * 32,
             "does not match the Bridge send and engineering turn"),
            ("adapterTerminalReply", ("envelope", "body", "reply", "evidence", "turnState", "turnId"), "9" * 32,
             "does not match the Bridge send and engineering turn"),
            ("adapterTerminalReply", ("envelope", "body", "reply", "evidence", "turnState", "state"), 4,
             "does not match the Bridge send and engineering turn"),
        ):
            with self.subTest(field=field_path), self.assertRaisesRegex(ValueError, error):
                original_path = self.batch_dir / engineering[key]["file"]
                changed = json.loads(original_path.read_bytes())
                field = changed
                for part in field_path[:-1]:
                    field = field[part]
                field[field_path[-1]] = replacement
                attach(dict(engineering, **{key: self.write_attachment(f"changed-{original_path.name}", changed)}))
                self.score()
        attach(engineering)
        for key, label in (("bridgeSendReceipt", "Bridge send receipt"), ("adapterTerminalReply", "Adapter terminal reply")):
            with self.subTest(tampered=key), self.assertRaisesRegex(ValueError, f"{label} digest mismatch"):
                artifact = self.batch_dir / engineering[key]["file"]
                original = artifact.read_bytes()
                artifact.write_bytes(b"tampered")
                try:
                    self.score()
                finally:
                    artifact.write_bytes(original)

    def test_l2_requires_the_complete_native_send_receipt(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        engineering = json.loads((self.batch_dir / report["engineeringTaskEvidence"]["file"]).read_bytes())
        send = json.loads((self.batch_dir / engineering["bridgeSendReceipt"]["file"]).read_bytes())

        def score_send(data, *, committed=None):
            send_ref = self.write_attachment("reviewed-send.json", data)
            terminal = json.loads((self.batch_dir / engineering["adapterTerminalReply"]["file"]).read_bytes())
            terminal["bridgeCommittedReceipt"] = committed if committed is not None else data
            terminal_ref = self.write_attachment("reviewed-terminal.json", terminal)
            engineering_ref = self.write_attachment("reviewed-engineering.json", dict(
                engineering, bridgeSendReceipt=send_ref, adapterTerminalReply=terminal_ref))
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=engineering_ref))
            return self.score(["codex"])

        self.assertEqual(score_send(send)["passedL2AndM1"], 1)
        self.assertEqual(score_send(dict(send, ledgerRevision="18446744073709551615"))["passedL2AndM1"], 1)
        summary = {key: send[key] for key in ("commandId", "sessionId", "operation", "status")}
        with self.assertRaisesRegex(ValueError, "complete native CommandReceipt"):
            score_send(summary)
        for key, value in (
            ("bridgeIdentityEpoch", ""), ("clientDeviceId", None), ("pairingEpoch", "other-pairing"),
            ("commandDigest", [True] * 32), ("targetDigest", [2] * 31),
            ("ledgerRevision", 12), ("ledgerRevision", "012"), ("ledgerRevision", "0"),
            ("ledgerRevision", "18446744073709551616"), ("rejectionCode", 1),
            ("interruptOutcome", 2), ("blockerId", "b" * 32),
        ):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, "complete native CommandReceipt"):
                score_send(dict(send, **{key: value}))

        # Preserve the original completion capture while replacing the app's purported receipt.
        for key, replacement in (
            ("commandDigest", [9] * 32), ("targetDigest", [8] * 32),
            ("clientDeviceId", "7" * 32), ("pairingEpoch", "6" * 32),
            ("bridgeIdentityEpoch", "5" * 32), ("ledgerRevision", "13"),
        ):
            with self.subTest(mismatched=key), self.assertRaisesRegex(ValueError, "does not match the Bridge committed receipt"):
                score_send(dict(send, **{key: replacement}), committed=send)

        with self.assertRaisesRegex(ValueError, "requires the Bridge committed receipt"):
            score_send(send, committed={})

    def test_l2_requires_an_ordered_adapter_send_from_the_same_dispatch_attempt(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        engineering_path = self.batch_dir / report["engineeringTaskEvidence"]["file"]
        engineering = json.loads(engineering_path.read_bytes())
        dispatch_ref = engineering["adapterSendDispatch"]
        dispatch_path = self.batch_dir / dispatch_ref["file"]
        dispatch = json.loads(dispatch_path.read_bytes())

        def attach(data):
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=self.write_attachment(engineering_path.name, data)))

        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        attach({key: value for key, value in engineering.items() if key != "adapterSendDispatch"})
        with self.assertRaisesRegex(ValueError, "requires an Adapter send dispatch"):
            self.score(["codex"])
        for path, replacement, error in (
            (("seq",), 12, "out-of-order Adapter send dispatch"),
            (("direction",), "from_adapter", "invalid or out-of-order Adapter send dispatch"),
            (("command", "operation"), {"steerTurn": {}}, "invalid or out-of-order Adapter send dispatch"),
            *((("command", field), "9" * 32, "Adapter send dispatch does not match")
              for field in ("commandId", "sessionId", "runtimeEpoch", "dispatchAttemptId", "assignedTurnId")),
        ):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, error):
                changed = copy.deepcopy(dispatch)
                target = changed if len(path) == 1 else changed["envelope"]["body"]["command"]
                target[path[-1]] = replacement
                ref = self.write_attachment(f"changed-{dispatch_path.name}", changed)
                attach(dict(engineering, adapterSendDispatch=ref))
                self.score(["codex"])
        attach(engineering)
        dispatch_path.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "Adapter send dispatch digest mismatch"):
            self.score(["codex"])

    def test_l2_requires_task_text_that_bridge_can_dispatch(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        engineering = json.loads((self.batch_dir / report["engineeringTaskEvidence"]["file"]).read_bytes())
        dispatch = json.loads((self.batch_dir / engineering["adapterSendDispatch"]["file"]).read_bytes())

        def score_payload(payload):
            dispatch["envelope"]["body"]["command"]["operation"]["sendMessage"] = payload
            dispatch_ref = self.write_attachment("send-task.json", dispatch)
            task_ref = self.write_attachment("reviewed-task.json", dict(engineering, adapterSendDispatch=dispatch_ref))
            self.write_evidence(receipt, dict(report, engineeringTaskEvidence=task_ref))
            return self.score(["codex"])

        at_limit = "\u754c" * (16 * 1024)
        self.assertEqual(score_payload({"text": at_limit})["passedL2AndM1"], 1)
        for label, payload in (
            ("missing", {}),
            ("empty", {"text": ""}),
            ("blank", {"text": " \t\u3000\n"}),
            ("not text", {"text": ["Fix invoice total"]}),
            ("over UTF-8 limit", {"text": at_limit + "x"}),
        ):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, "invalid engineering task text"):
                score_payload(payload)

    def test_m1_actual_model_attachment_must_match_the_reviewed_run_and_turn(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        model_path = self.batch_dir / report["actualModelEvidence"]["file"]
        model = json.loads(model_path.read_bytes())
        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        for key, value, error in (
            ("source", "requested_model", "native actual-model evidence"),
            ("actualModel", "NOT_REPORTED", "native actual-model evidence"),
            ("actualModel", " ", "native actual-model evidence"),
            ("productId", "claude", "actual-model evidence identity"),
            ("batchId", "earlier-batch", "actual-model evidence identity"),
            ("bridgeRunId", "earlier-run", "actual-model evidence identity"),
            ("executionTurnRef", "earlier-turn", "actual-model evidence identity"),
            ("upstreamIdentitySha256", "d" * 64, "actual-model evidence identity"),
        ):
            with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, error):
                reference = self.write_attachment(model_path.name, dict(model, **{key: value}))
                self.write_evidence(receipt, dict(report, actualModelEvidence=reference))
                self.score(["codex"])
        model_path.write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "actual-model evidence digest mismatch"):
            self.score(["codex"])

    def test_m1_requires_an_execution_turn_in_the_product_evidence(self):
        receipt = self.make_receipt("codex", l2=False)
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        report.pop("executionTurnRef")
        self.write_evidence(receipt, report)
        with self.assertRaisesRegex(ValueError, "requires a reviewed execution turn reference"):
            self.score()

    def test_m1_requires_bridge_execution_evidence_with_an_intact_upstream_source(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        model_path = self.batch_dir / report["actualModelEvidence"]["file"]
        model = json.loads(model_path.read_bytes())
        bridge_path = self.batch_dir / model["bridgeReport"]["file"]
        bridge = json.loads(bridge_path.read_bytes())

        def attach(data):
            reference = self.write_attachment(model_path.name, data)
            self.write_evidence(receipt, dict(report, actualModelEvidence=reference))

        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        for name in ("bridgeReport", "rawUpstreamReport"):
            with self.subTest(missing=name), self.assertRaisesRegex(ValueError, "requires a Bridge model report and its upstream source"):
                attach({key: value for key, value in model.items() if key != name})
                self.score(["codex"])
        for name, path, value, error in (
            ("not reported", ("report", "kind"), 1, "actual execution model"),
            ("route only", ("report", "kind"), 3, "actual execution model"),
            ("wrong model", ("report", "modelDisplayId"), "configured-only", "actual execution model"),
            ("wrong turn", ("turnId",), "3" * 32, "execution turn"),
            ("wrong source", ("sourceEvidenceDigest",), [0] * 32, "source digest"),
            ("mistyped digest", ("sourceEvidenceDigest",), [True] * 32, "source digest"),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, error):
                changed = copy.deepcopy(bridge)
                event = changed["message"]["runtimeEvents"]["events"][0]["event"]["turnModelReported"]
                for key in path[:-1]:
                    event = event[key]
                event[path[-1]] = value
                attach(dict(model, bridgeReport=self.write_attachment(bridge_path.name, changed)))
                self.score(["codex"])
        for key in ("sessionId", "runtimeEpoch"):
            with self.subTest(wrong=key), self.assertRaisesRegex(ValueError, "does not match the reviewed session and runtime"):
                changed = copy.deepcopy(bridge)
                changed["message"]["runtimeEvents"][key] = "3" * 32
                attach(dict(model, bridgeReport=self.write_attachment(bridge_path.name, changed)))
                self.score(["codex"])
        attach(dict(model, bridgeReport=self.write_attachment(bridge_path.name, bridge)))
        (self.batch_dir / model["rawUpstreamReport"]["file"]).write_bytes(b"different upstream output")
        with self.assertRaisesRegex(ValueError, "upstream model report digest mismatch"):
            self.score(["codex"])
        bridge_path.write_bytes(b"tampered Bridge report")
        with self.assertRaisesRegex(ValueError, "Bridge model report digest mismatch"):
            self.score(["codex"])

    def test_m1_requires_a_complete_bridge_runtime_batch_with_consistent_stream_positions(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        model = json.loads((self.batch_dir / report["actualModelEvidence"]["file"]).read_bytes())
        bridge = json.loads((self.batch_dir / model["bridgeReport"]["file"]).read_bytes())

        def attach(batch):
            bridge_ref = self.write_attachment("reviewed-bridge-model.json", {"message": {"runtimeEvents": batch}})
            model_ref = self.write_attachment("reviewed-model.json", dict(model, bridgeReport=bridge_ref))
            self.write_evidence(receipt, dict(report, actualModelEvidence=model_ref))

        live = bridge["message"]["runtimeEvents"]
        event, = live["events"]
        short_batch = {key: live[key] for key in ("sessionId", "runtimeEpoch")}
        short_batch["events"] = [{"event": event["event"]}]
        replay = dict(live, subscriptionId="a" * 32, requestNonce=[12] * 16, firstRuntimeSeq="8", events=[{
            "firstRuntimeSeq": "8", "runtimeSeq": "8", "controlRevision": "14",
            "event": {"activity": {"activityId": "test", "kind": 1, "displayLabel": "Test activity", "state": 3,
                                   "turnId": report["executionTurnRef"]}},
        }, event])
        for name, invalid in (
            ("partial summary", short_batch),
            ("wrong window", dict(live, lastRuntimeSeq="10")),
            ("numeric sequence", dict(live, events=[dict(event, runtimeSeq=9)])),
            ("missing revision", dict(live, events=[{key: event[key] for key in event if key != "controlRevision"}])),
            ("zero revision", dict(live, events=[dict(event, controlRevision="0")])),
            ("duplicate sequence", dict(replay, firstRuntimeSeq="9", events=[
                dict(replay["events"][0], runtimeSeq="9", firstRuntimeSeq="9"), event,
            ])),
            ("ranged model event", dict(live, firstRuntimeSeq="8", events=[dict(event, firstRuntimeSeq="8")])),
            ("missing replay nonce", dict(replay, requestNonce=[])),
        ):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "Bridge runtime batch"):
                attach(invalid)
                self.score(["codex"])

        for batch in (live, replay):
            with self.subTest(replayed=bool(batch["subscriptionId"])):
                attach(batch)
                self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)

    def test_m1_rejects_a_codex_reroute_as_the_native_execution_source(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        model = json.loads((self.batch_dir / report["actualModelEvidence"]["file"]).read_bytes())
        bridge = json.loads((self.batch_dir / model["bridgeReport"]["file"]).read_bytes())
        notice = {
            "method": "model/rerouted",
            "params": {"threadId": "fixture-thread", "turnId": "fixture-native-turn", "fromModel": "fixture-requested",
                       "toModel": model["actualModel"], "reason": "highRiskCyberActivity"},
        }
        for source in (notice, {"seq": 5, "direction": "from_upstream", "message": notice}):
            with self.subTest(wrapped="message" in source):
                upstream_ref = self.write_attachment("reviewed-native-source.json", source)
                event = bridge["message"]["runtimeEvents"]["events"][0]["event"]["turnModelReported"]
                event["sourceEvidenceDigest"] = list(bytes.fromhex(upstream_ref["sha256"]))
                bridge_ref = self.write_attachment("reviewed-bridge-model.json", bridge)
                model_ref = self.write_attachment("reviewed-model.json", dict(model, rawUpstreamReport=upstream_ref, bridgeReport=bridge_ref))
                self.write_evidence(receipt, dict(report, actualModelEvidence=model_ref))
                with self.assertRaisesRegex(ValueError, "Codex routing notification does not report an execution model"):
                    self.score(["codex"])

    def test_m1_distinguishes_codex_turn_records_from_an_explicit_model_report(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        model = json.loads((self.batch_dir / report["actualModelEvidence"]["file"]).read_bytes())
        bridge = json.loads((self.batch_dir / model["bridgeReport"]["file"]).read_bytes())
        requested = {"id": "fixture-send", "method": "turn/start", "params": {
            "threadId": "fixture-thread", "input": [], "effort": "high", "model": model["actualModel"],
        }}
        completed = {"method": "turn/completed", "params": {"threadId": "fixture-thread", "turn": {
            "id": "fixture-native-turn", "status": "completed", "items": [], "itemsView": "full",
            "startedAt": 1, "completedAt": 2, "durationMs": 1000, "error": None, "rootTurnId": None,
        }}}
        explicit = {"method": "fixture/modelReported", "params": {
            "threadId": "fixture-thread", "turnId": "fixture-native-turn", "actualModel": model["actualModel"],
        }}
        for message, direction, error in (
            (requested, "to_upstream", "outbound Codex trace"),
            (completed, "from_upstream", "Codex turn completion does not report an execution model"),
            (explicit, "from_upstream", None),
        ):
            trace = {"seq": 5, "direction": direction, "message": message}
            for source, expected in (
                (message, "Codex turn/start requests a model" if message is requested else error),
                (trace, error),
                (dict(trace, protocol="codex_stdio"), error),
            ):
                with self.subTest(method=message["method"], direction=source.get("direction"), protocol=source.get("protocol")):
                    upstream_ref = self.write_attachment("reviewed-native-source.json", source)
                    event = bridge["message"]["runtimeEvents"]["events"][0]["event"]["turnModelReported"]
                    event["sourceEvidenceDigest"] = list(bytes.fromhex(upstream_ref["sha256"]))
                    bridge_ref = self.write_attachment("reviewed-bridge-model.json", bridge)
                    model_ref = self.write_attachment("reviewed-model.json", dict(model, rawUpstreamReport=upstream_ref, bridgeReport=bridge_ref))
                    self.write_evidence(receipt, dict(report, actualModelEvidence=model_ref))
                    if expected is None:
                        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
                    else:
                        with self.assertRaisesRegex(ValueError, expected):
                            self.score(["codex"])

    def test_optional_adapter_startup_archive_is_bound_to_the_reviewed_run(self):
        receipt = self.make_receipt("codex")
        report = json.loads((self.batch_dir / receipt["evidence"]["file"]).read_bytes())
        report["adapterProfileId"] = "codex-reviewed-profile"
        report["adapterSessionId"] = report["bridgeSessionId"]
        report["adapterRuntimeEpoch"] = report["bridgeRuntimeEpoch"]
        capture = {
            "schema": "islemind.desktop-link.windows-adapter-startup-capture.v1",
            "source": "process_bound_adapter_image",
            "bridgeRunId": receipt["bridgeRunId"],
            "profileId": report["adapterProfileId"],
            "sessionId": report["adapterSessionId"],
            "runtimeEpoch": report["adapterRuntimeEpoch"],
            "createCommandId": "3" * 32,
            "dispatchAttemptId": "4" * 32,
            "adapterPid": 42,
            "imageSha256": "d" * 64,
        }
        create_receipt = {
            "commandId": capture["createCommandId"],
            "sessionId": capture["sessionId"],
            "operation": 1,
            "status": 5,
        }
        startup = {
            "schema": "islemind.desktop-link.adapter-startup-evidence.v1",
            "source": "process_bound_adapter_image",
            "productId": receipt["productId"],
            "batchId": receipt["batchId"],
            "bridgeRunId": receipt["bridgeRunId"],
            "adapterBuildSha256": "d" * 64,
            "capture": self.write_attachment("adapter-capture.json", capture),
            "createReceipt": self.write_attachment("create-receipt.json", create_receipt),
        }
        path = self.batch_dir / "adapter-startup.json"

        def attach(data):
            body = json.dumps(data).encode()
            path.write_bytes(body)
            self.write_evidence(receipt, dict(report, adapterStartupEvidence={
                "file": path.name, "sha256": hashlib.sha256(body).hexdigest(),
            }))

        attach(startup)
        self.assertEqual(self.score(["codex"])["passedL2AndM1"], 1)
        for key, value, error in (
            ("source", "configured_adapter_path", "process-bound Adapter startup evidence"),
            ("adapterBuildSha256", "unknown", "process-bound Adapter startup evidence"),
            ("productId", "claude", "Adapter startup evidence identity"),
            ("batchId", "earlier-batch", "Adapter startup evidence identity"),
            ("bridgeRunId", "earlier-run", "Adapter startup evidence identity"),
        ):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, error):
                attach(dict(startup, **{key: value}))
                self.score(["codex"])
        for field in ("capture", "createReceipt"):
            with self.subTest(missing=field), self.assertRaisesRegex(ValueError, "missing evidence file reference"):
                attach({key: value for key, value in startup.items() if key != field})
                self.score(["codex"])
        for key, wrong in (
            ("source", "configured_adapter_path"), ("bridgeRunId", "another-run"), ("profileId", "another-profile"),
            ("sessionId", "5" * 32), ("runtimeEpoch", "6" * 32), ("imageSha256", "e" * 64),
            ("adapterPid", True), ("dispatchAttemptId", ""),
        ):
            with self.subTest(capture=key), self.assertRaisesRegex(ValueError, "Adapter process capture"):
                ref = self.write_attachment("unrelated-capture.json", dict(capture, **{key: wrong}))
                attach(dict(startup, capture=ref))
                self.score(["codex"])
        for key, wrong in (("sessionId", "5" * 32), ("commandId", "7" * 32), ("operation", True), ("status", 9)):
            with self.subTest(create_receipt=key), self.assertRaisesRegex(ValueError, "Adapter session create receipt"):
                ref = self.write_attachment("unrelated-create.json", dict(create_receipt, **{key: wrong}))
                attach(dict(startup, createReceipt=ref))
                self.score(["codex"])
        for field, reason in (("capture", "Adapter process capture"), ("createReceipt", "Adapter session create receipt")):
            with self.subTest(tampered=field), self.assertRaisesRegex(ValueError, reason + " digest mismatch"):
                ref = self.write_attachment("tampered.json", {})
                attach(dict(startup, **{field: dict(ref, sha256="e" * 64)}))
                self.score(["codex"])
        attach(startup)
        path.write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "Adapter startup evidence digest mismatch"):
            self.score(["codex"])

    def test_rejects_modified_batch_and_evidence(self):
        receipt = self.make_receipt("codex")
        self.score(["codex"])
        batch_path = self.batch_dir / "batch.json"
        batch_path.write_bytes(batch_path.read_bytes() + b"\n")
        with self.assertRaisesRegex(ValueError, "batch digest mismatch"):
            self.verify_written_matrix()
        (self.batch_dir / receipt["evidence"]["file"]).write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "product evidence digest mismatch"):
            self.score(["codex"])

    def test_rejects_evidence_outside_package(self):
        receipt = self.make_receipt("codex")
        receipt["evidence"]["file"] = "../../../unrelated-file.json"
        with self.assertRaisesRegex(ValueError, "remain in its archive"):
            self.score(["codex"])


if __name__ == "__main__":
    unittest.main()
