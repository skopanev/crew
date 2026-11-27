"""A Joppa deploy changes the workspace schema while a configured flow runs."""
from pathlib import Path
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "planning-joppa"), str(ROOT / "planning")]
from common import read, write
import flow_context
import flow_publication
import flow_stages
from test_configured_flow import Tracker

STOPPED = "workspace schema changed during the flow. Lost or tightened: "


class SchemaChangeTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.target = self.folder / "run" / "artifacts"
        self.api = Tracker()
        self.api.schema["types"]["work"].update({"role": "task", "fields": {"stage": {"type": "string", "values": ["waiting", "ready"]},
                                                                            "deadline": {"type": "string"}}})
        self.api.schema["types"]["work"]["title_max_length"] = 120
        self.api.schema["types"]["check"].update({"root": True, "parents": ["criterion"], "required_fields": {"title": "A check needs a title."}})
        self.api.schema["relations"] = {"depends_on": {"title": "Depends on", "system": True}}
        self.api.schema["test_results"] = {"max_tests": 200, "max_results": 1000, "fields": [{"name": "message", "type": "text", "max_length": 8192}]}
        self.api.schema["types"]["source"] = {"root": True}
        self.api.schema["types"]["note"] = {"role": "document"}
        self.config = {"workspace": "example", "url": self.api.url, "runs_folder": str(self.folder),
            "selection": {"kind": "criterion"}, "exclude_children": {"kind": "check"},
            "references": ["sources"], "children": [{"kind": "work"}, {"kind": "note"}],
            "ac_completion": {"kind": "criterion", "task_kinds": ["work"], "test_kinds": ["check"]},
            "publication": {"file": "operations.json", "allowed_operations": ["save_object", "note"],
                            "create_kinds": ["check"], "update_kinds": ["work"]}}
        self.enterContext(patch.dict(os.environ, {"MEDULLA_RUN_DIR": str(self.target.parent), "PLANNING_JOPPA_ITEM": "criterion:a",
                                                  "FLOW_ASSIGNMENT_INLINE": "false"}))
        self.enterContext(patch.object(flow_stages, "settings", return_value=self.config))
        self.enterContext(patch.object(flow_stages, "client", return_value=self.api))
        flow_stages.prepare()
        self.saved = read(self.target / "input.json")

    def verify_stage(self):
        with patch.object(sys, "argv", ["flow_stages.py", "verify"]):
            return flow_stages.main()

    def verify(self):
        return flow_context.verify(self.api, self.config, read(self.target / "input.json"), read(self.target / "claim.json"))

    def output(self):
        return {"operations": [{"command": {"op": "save_object", "kind": "check", "revision": 0,
            "parent": "criterion:a", "data": {"title": "Unsafe input causes no change"}, "reason": "Publish reviewed test text."}},
            {"command": {"op": "save_object", "kind": "work", "id": "t", "revision": 3,
             "data": {"stage": "ready"}, "reason": "Independent test text is ready."}}]}

    def test_additions_keep_the_flow_and_replace_the_saved_schema(self):
        self.api.schema["revision"] = 61
        self.api.schema["types"]["memo"] = {"fields": {}}
        self.api.schema["types"]["work"]["fields"]["priority"] = {"type": "string"}
        self.api.schema["types"]["work"]["fields"]["stage"]["values"].append("in_progress")
        self.api.schema["types"]["work"]["title_max_length"] = 240
        self.api.schema["types"]["work"]["question"] = "Another text for authors."
        self.api.schema["relations"]["related"] = {"title": "Related"}
        self.api.schema["test_results"]["max_tests"] = 300
        self.api.schema["test_results"]["max_results"] = 2000
        self.api.schema["types"]["work"]["fields"]["deadline"]["key_write"] = False
        self.assertEqual(self.verify_stage(), 0)
        self.assertEqual(read(self.target / "input.json")["schema"], self.api.schema)
        self.assertEqual(read(self.target / "joppa-snapshot.json")["schema"], self.api.schema)
        write(self.target / "operations.json", self.output())
        flow_publication.publish(self.api, self.config, self.target)
        self.assertEqual(read(self.target / "result.json")["status"], "published")
        self.assertEqual(read(self.target / "input.json")["schema"], self.api.schema)

    def test_an_unchanged_schema_leaves_the_saved_inputs_as_they_are(self):
        self.assertFalse(self.verify())
        self.assertEqual(self.verify_stage(), 0)
        self.assertEqual(read(self.target / "input.json"), self.saved)

    def test_a_changed_schema_replaces_the_saved_one_in_the_verify(self):
        self.api.schema["types"]["memo"] = {}
        self.assertTrue(self.verify())

    def assert_stops(self, *losses, stage=True):
        # The stage releases the claim at its stop. A second case in one test checks the verify only.
        with self.assertRaisesRegex(ValueError, "^" + STOPPED + ", ".join(losses) + "$"):
            self.verify()
        if stage:
            self.assertEqual(self.verify_stage(), 1)
            self.assertEqual(read(self.target / "input.json"), self.saved)

    def test_a_lost_type_stops_the_flow_with_its_name(self):
        del self.api.schema["types"]["check"]
        self.assert_stops("type check")

    def test_a_lost_field_stops_the_flow_with_its_name(self):
        del self.api.schema["types"]["work"]["fields"]["stage"]
        self.assert_stops("work.fields.stage")

    def test_a_field_that_no_object_uses_is_protected_the_same_way(self):
        del self.api.schema["types"]["work"]["fields"]["deadline"]
        self.assert_stops("work.fields.deadline")

    def test_a_retyped_or_computed_field_stops_the_flow(self):
        self.api.schema["types"]["work"]["fields"]["stage"]["type"] = "number"
        self.assert_stops("work.fields.stage.type", stage=False)
        self.api.schema["types"]["work"]["fields"]["stage"]["type"] = "string"
        self.api.schema["types"]["work"]["fields"]["stage"]["from"] = "children"
        self.assert_stops("work.fields.stage.from", stage=False)

    def test_a_removed_stage_value_stops_the_flow(self):
        self.api.schema["types"]["work"]["fields"]["stage"]["values"].remove("ready")
        self.assert_stops("work.fields.stage.values: ready is gone")

    def test_a_changed_role_of_a_used_type_stops_the_flow(self):
        self.api.schema["types"]["work"]["role"] = "document"
        self.assert_stops("work.role")

    def test_a_lost_reference_target_stops_the_flow(self):
        self.api.schema["types"]["criterion"]["references"]["sources"]["target"] = "work"
        self.assert_stops("criterion.references.sources.target")

    def test_a_new_required_field_or_a_narrower_parent_list_stops_the_flow(self):
        self.api.schema["types"]["check"]["required_fields"]["body"] = "A check needs a body."
        self.assert_stops("check: new required field body", stage=False)
        self.api.schema["types"]["check"]["required_fields"].pop("body")
        self.api.schema["types"]["check"]["parents"] = []
        self.assert_stops("check.parents: criterion is gone", stage=False)
        self.api.schema["types"]["check"]["parents"] = ["criterion"]
        self.api.schema["types"]["work"]["fields"]["deadline"]["values"] = ["today"]
        self.assert_stops("work.fields.deadline.values", stage=False)

    def test_a_shrunk_limit_stops_the_flow_and_the_test_results_too(self):
        self.api.schema["types"]["work"]["title_max_length"] = 100
        self.assert_stops("work.title_max_length", stage=False)
        self.api.schema["types"]["work"]["title_max_length"] = 120
        self.api.schema["test_results"]["max_tests"] = 100
        self.assert_stops("test_results.max_tests", stage=False)

    def test_a_new_required_field_on_a_type_without_one_stops_the_flow(self):
        self.api.schema["types"]["source"]["required_fields"] = {"body": "A Source needs a body."}
        self.assert_stops("source: new required field body", stage=False)
        del self.api.schema["types"]["source"]["required_fields"]
        self.api.schema["types"]["work"]["fields"]["deadline"]["key_write"] = True
        self.assert_stops("work.fields.deadline.key_write", stage=False)
        self.api.schema["types"]["work"]["fields"]["deadline"].pop("key_write")
        self.api.schema["test_results"]["fields"][0]["required"] = True
        self.assert_stops("test_results.fields.message.required", stage=False)
        self.api.schema["test_results"]["fields"][0].pop("required")
        self.api.schema["test_results"]["max_results"] = 500
        self.assert_stops("test_results.max_results", stage=False)

    def test_a_kind_of_the_config_without_an_object_is_protected(self):
        del self.api.schema["types"]["note"]
        self.assert_stops("type note", stage=False)
        self.api.schema["types"]["note"] = {"role": "document"}
        self.api.schema["types"]["work"]["parents"] = []
        self.assert_stops("work.parents", stage=False)

    def test_a_lost_relation_stops_the_flow(self):
        del self.api.schema["relations"]["depends_on"]
        self.assert_stops("relation depends_on")


if __name__ == "__main__":
    unittest.main()
