"""Fixtures for the configured workflow and native Joppa saves."""
from copy import deepcopy


def item(address, parent=None, data=None, process=None, role=None):
    return {"address": address, "kind": address.split(":")[0], "id": address.split(":")[1],
            "current_revision": 3, "document": {"present": True, "data": data or {"title": address, "owner": "owner"},
             "parent": parent, "links": [], "revision": 3, "actor": "document-owner", "position": 10},
            "process": process or {}, "annotations": {"comments": []}, "files": [], "references": [],
            "position": 20, "historical": False,
            "status": {"tone": "orange", "label": "No tests"}}

CHECK_TYPE = {"role": "test", "parents": ["criterion"], "title_max_length": 400}

def native_field_rule(name, args):
    """Joppa reserves data.acceptance for process commands (objects_validate_links.rs). Earlier fakes accepted it.
    Joppa 05e8b4a removed assess, save_object links and question_checked, and requires a reason on save_object."""
    if name not in ("joppa_batch", "joppa_command"):
        return
    commands = [args["command"]] if "command" in args else [item["command"] for item in args.get("operations", [])]
    for number, command in enumerate(commands, 1):
        if command.get("op") == "assess":
            raise Rejected(f"operation {number}: assess was removed; use save_object with a typed field")
        if command.get("op") == "save_object" and "links" in command:
            raise Rejected(f"operation {number}: links was removed; use relations")
        if command.get("op") == "save_object" and not command.get("reason"):
            raise Rejected(f"operation {number}: missing field `reason`")
        if command.get("op") == "save_object" and "acceptance" in (command.get("data") or {}):
            raise Rejected(f"operation {number}: use process commands for acceptance")


def merged(stored, command):
    """The data Joppa keeps after a save: a create stores its data, an update merges it and null removes a field."""
    if not command["revision"]:
        return command["data"]
    result = deepcopy(stored)
    for key, value in command["data"].items():
        if value is None:
            result.pop(key, None)
        else:
            result[key] = value
    return result
