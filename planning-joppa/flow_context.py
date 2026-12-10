"""Compatible entrypoints for configured flow context and checks."""
from common import read, require, write
from context_reads import object_read
from flow_admission import admitted_rows
import flow_batch
from flow_reads import contains, object_pages, pages, children, related_context, objects
from flow_selection import selection_rows, selection_units, matches_data, selected_matches, load
from flow_contract import AUTHOR_TEXT, LIMITS, TIGHTENING, FLAGS, definition_losses, _kinds_of, schema_losses, verify


def saves_context_files(config):
    # A Lander repository run has no agent that reads context files.
    return not (config.get("repositories") and config.get("vars", {}).get("WORKTREE_ROOT")
                and not config.get("context"))



def lander_exchange(config):
    if not config.get("vars", {}).get("LANDER_FLOW_HOST"):
        return False
    require(not saves_context_files(config) and config["publication"]["file"] == "exchange.json",
            "The Lander host needs exchange.json and no agent context")
    return True


def read_lander_exchange(target, config):
    value = read(target / "exchange.json")
    require(isinstance(value, dict) and value.get("kind") == "lander_batch" and value.get("version") == 1,
            "Invalid Lander exchange")
    assignment = value.get("assignment")
    require(isinstance(assignment, dict) and assignment.get("workspace") == config["workspace"] and
            isinstance(assignment.get("selected"), dict), "Invalid Lander assignment")
    require("skip_reason" in assignment or isinstance(assignment.get("schema"), dict) and
            ("items" not in assignment or isinstance(assignment["items"], list) and assignment["items"]),
            "Invalid Lander batch")
    return value


def read_assignment(target, config):
    return read_lander_exchange(target, config)["assignment"] if lander_exchange(config) else read(target / "input.json")


def write_assignment(target, config, assignment):
    if not lander_exchange(config):
        write(target / "input.json", assignment)
        return
    file = target / "exchange.json"
    value = read_lander_exchange(target, config) if file.is_file() else {"kind": "lander_batch", "version": 1}
    write(file, {**value, "assignment": assignment})


def write_snapshot(target, config, assignment):
    if saves_context_files(config):
        write(target / "joppa-snapshot.json", {"schema": assignment["schema"], "objects": objects(assignment)})


def validate_parent_update(config, assignment, parent, cmd):
    fields, update = config["publication"].get("related_updates", {}).get("parent"), cmd.get("data") or {}
    require(fields in (["stage"], ["stage", "returns"], ["stage", "returns", "tags"]) and
            isinstance(update, dict) and "stage" in update and set(update) <= set(fields) and
            isinstance(update["stage"], str) and update["stage"] and not cmd.get("relations"),
            "parent update exceeds the configured fields")
    if "returns" in update:
        types = assignment["schema"]["types"]
        field = types[parent["kind"]].get("fields", {}).get("returns", {})
        previous = parent["document"]["data"].get("returns", 0)
        require(types[assignment["selected"]["kind"]].get("role") == "task" and
                types[parent["kind"]].get("role") == "ac" and
                field.get("type") == "number" and field.get("from", "own") == "own" and
                type(previous) is int and previous >= 0 and type(update["returns"]) is int and
                update["returns"] == previous + 1, "parent returns permits one guarded increment only")
    if "tags" in update:
        variables = config.get("vars", {})
        limit = str(variables.get("TASKER_RETURN_LIMIT", ""))
        tag = variables.get("STUCK_TAG")
        tags = parent["document"]["data"].get("tags", [])
        field = assignment["schema"]["types"][parent["kind"]].get("fields", {}).get("tags", {})
        require("returns" in update and limit.isascii() and limit.isdecimal() and int(limit) > 0 and
                update["returns"] >= int(limit) and isinstance(tag, str) and tag.strip() == tag and bool(tag) and
                isinstance(tags, list) and all(isinstance(item, str) for item in tags) and
                field.get("type") == "list" and field.get("from", "own") == "own" and
                update["tags"] == (tags if tag in tags else [*tags, tag]),
                "parent tags permits the configured stuck addition at the return limit only")
