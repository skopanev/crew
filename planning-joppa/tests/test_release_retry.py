"""A claim release that meets an unreachable Joppa waits and repeats instead of holding the panel."""
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "planning-joppa"), str(ROOT / "planning"), str(Path(__file__).parent)]
from common import digest, read, write
from joppa_reads import Maintenance, MCPError
from test_configured_flow import Tracker
import flow_stages
import flow_runtime

FAILURES = {"maintenance": lambda: Maintenance("Joppa is in maintenance"),
            "transport": lambda: MCPError("Joppa MCP transport failed"),
            "stdio disconnect": lambda: ValueError("Joppa MCP command disconnected"),
            "stdio timeout": lambda: ValueError("Joppa MCP command timed out")}


class ReleaseRetryTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.folder = self.root / "run"
        self.target = self.folder / "artifacts"
        self.api = Tracker()
        self.api.stdio = None
        self.config = {"workspace": "example", "url": self.api.url, "runs_folder": str(self.root),
            "workflow": str(ROOT / "writer/workflow.yaml"), "mcp_command": ["connector"],
            "selection": {"kind": "criterion"}, "children": {"kind": "work"}, "references": ["sources"],
            "publication": {"file": "operations.json", "allowed_operations": ["save_object", "note"],
                            "create_kinds": ["check"], "update_kinds": ["work"]}}
        self.live = self.root / "live.json"
        self.snapshot = self.root / "snapshot.json"
        write(self.live, self.config)
        write(self.snapshot, self.config)
        self.enterContext(patch.dict(os.environ, {"MEDULLA_RUN_DIR": str(self.folder),
            "PLANNING_JOPPA_CONFIG": str(self.live), "PLANNING_JOPPA_CONFIG_SNAPSHOT": str(self.snapshot),
            "PLANNING_JOPPA_CONFIG_DIGEST": digest(self.config), "PLANNING_JOPPA_ITEM": "criterion:a"}))
        self.enterContext(patch.object(flow_stages, "client", return_value=self.api))
        self.enterContext(patch.object(flow_runtime, "Joppa", return_value=self.api))
        flow_stages.prepare()
        self.enterContext(patch.object(flow_runtime, "RELEASE_RETRY_DELAYS", (0.0, 0.0, 0.0)))

    def break_calls(self, make, times):
        """Let the first `times` tracker calls fail; the rest answer normally."""
        calls = {"n": 0}
        original = self.api.call
        def call(tool, args):
            calls["n"] += 1
            if calls["n"] <= times:
                raise make()
            return original(tool, args)
        self.api.call = call
        return calls

    def test_each_transport_failure_waits_and_the_release_finishes(self):
        for kind, make in FAILURES.items():
            with self.subTest(kind=kind):
                self.setUp()
                self.break_calls(make, 1)
                flow_runtime.release(self.config, self.folder, "Interrupted", True)
                result = read(self.target / "result.json")
                self.assertTrue(result["claim_released"], kind)
                self.assertNotIn("needs_recovery", result)
                self.assertEqual(read(self.target / "release.json")["status"], "confirmed")

    def test_a_pending_marker_without_recovery_is_written_between_attempts(self):
        state = self.break_calls(FAILURES["maintenance"], 2)
        flow_runtime.release(self.config, self.folder, "Interrupted", True)
        self.assertGreaterEqual(state["n"], 3)
        self.assertNotIn("assignee", self.api.nodes["criterion:a"]["document"]["data"])
        result = read(self.target / "result.json")
        self.assertTrue(result["claim_released"])
        self.assertNotIn("needs_recovery", result)

    def test_an_uncertain_release_batch_is_sent_again_with_its_recorded_request(self):
        # The write of the claim release meets a maintenance window: the receipt stays uncertain, the batch raises.
        batches = {"n": 0}
        original = self.api.call
        def call(tool, args):
            if tool == "joppa_batch":
                batches["n"] += 1
                if batches["n"] == 1:
                    raise FAILURES["maintenance"]()
            return original(tool, args)
        self.api.call = call
        flow_runtime.release(self.config, self.folder, "Interrupted", True)
        receipt = read(self.target / "release.json")
        self.assertEqual(receipt["status"], "confirmed")
        self.assertEqual(batches["n"], 2, "the recorded batch is sent again")
        result = read(self.target / "result.json")
        self.assertTrue(result["claim_released"])
        self.assertNotIn("needs_recovery", result)
        self.assertNotIn("assignee", self.api.nodes["criterion:a"]["document"]["data"])
        self.assertIn("crew-planning-", receipt["arguments"]["request_id"])

    def test_a_second_transient_batch_failure_keeps_the_receipt_uncertain_and_raises(self):
        batches = {"n": 0}
        original = self.api.call
        def call(tool, args):
            if tool == "joppa_batch":
                batches["n"] += 1
                raise FAILURES["maintenance"]()
            return original(tool, args)
        self.api.call = call
        with patch.object(flow_runtime, "RELEASE_RETRY_DELAYS", (0.0,)):
            flow_runtime.release(self.config, self.folder, "Interrupted", True)
        receipt = read(self.target / "release.json")
        self.assertEqual(receipt["status"], "uncertain")
        self.assertGreater(batches["n"], 1)
        result = read(self.target / "result.json")
        self.assertTrue(result["needs_recovery"])
        self.assertFalse(result["claim_released"])

    def test_exhausted_waits_leave_the_run_for_recovery(self):
        self.api.call = lambda tool, args: (_ for _ in ()).throw(FAILURES["maintenance"]())
        with patch.object(flow_runtime, "RELEASE_RETRY_DELAYS", (0.0,)):
            flow_runtime.release(self.config, self.folder, "Interrupted", True)
        result = read(self.target / "result.json")
        self.assertTrue(result["needs_recovery"])
        self.assertFalse(result["claim_released"])
        self.assertIn("maintenance", result["release_error"].lower())

    def test_a_refused_release_never_waits(self):
        def call(tool, args):
            raise ValueError("publication needs receipt recovery; claim retained")
        self.api.call = call
        seen = []
        original = flow_runtime.release_once
        def once(config, target, reason):
            seen.append(1)
            return original(config, target, reason)
        with patch.object(flow_runtime, "release_once", once):
            flow_runtime.release(self.config, self.folder, "Interrupted", True)
        self.assertEqual(len(seen), 1)
        self.assertTrue(read(self.target / "result.json")["needs_recovery"])

    def test_a_server_rejection_never_waits(self):
        from mcp import Rejected
        self.api.call = lambda tool, args: (_ for _ in ()).throw(Rejected("Joppa joppa_batch: refused"))
        flow_runtime.release(self.config, self.folder, "Interrupted", True)
        result = read(self.target / "result.json")
        self.assertTrue(result["needs_recovery"])
        self.assertNotIn("release_pending", result)


if __name__ == "__main__":
    unittest.main()
