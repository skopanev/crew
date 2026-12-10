"""Run a configured Medulla workflow through the existing planner launcher."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

from common import digest, require, text
from flow_batch import settings as batch_settings
from contextlib import ExitStack


def configuration(path, raw=None, input_index=None):
    config = json.loads(raw if raw is not None else Path(path).read_bytes())
    if "slots" in config or "urgent_tag" in config:
        normalized = subprocess.run([os.environ.get("NODE_BIN", "node"), str(Path(__file__).with_name("slots.mjs"))],
                                    input=json.dumps(config), text=True, capture_output=True, timeout=10)
        require(normalized.returncode == 0, "invalid slot configuration: " + normalized.stderr.strip()[:300])
        config = json.loads(normalized.stdout)
    if "inputs" in config:
        profiles = config["inputs"]
        keys = {"selection", "order", "exclude_tags", "exclude_children", "children", "references", "related", "publication", "wait_for_dependencies", "slot", "batch", "symbol"}
        require(isinstance(profiles, list) and profiles and all(isinstance(p, dict) and isinstance(p.get("selection"), dict) and
                set(p) <= keys and ("slot" not in p or isinstance(p["slot"], str) and p["slot"].strip())
                for p in profiles), "inputs needs ordered native selection profiles")
        base = {key: value for key, value in config.items() if key != "inputs"}
        variants = [configuration(path, json.dumps({**base, **profile, "input": index})) for index, profile in enumerate(profiles)]
        if input_index is None:
            return config
        require(type(input_index) is int and 0 <= input_index < len(variants), "invalid input index")
        return variants[input_index]
    for key in ("workspace", "url", "runs_folder", "workflow"):
        text(config.get(key), "config." + key)
    symbol = config.get("symbol")
    require("symbol" not in config or isinstance(symbol, str) and len(symbol) <= 8 and
            not re.search(r"[\x00-\x1f\x7f]", symbol), "symbol must contain at most eight printable characters")
    require(Path(config["workflow"]).is_absolute() and Path(config["workflow"]).is_file(),
            "config.workflow must name an existing absolute workflow path")
    require(Path(config["runs_folder"]).is_absolute(), "config.runs_folder must be absolute")
    require(isinstance(config.get("selection"), dict) and config["selection"].get("kind"),
            "config.selection needs a native kind filter")
    require(config.get("mcp_command"), "configure the Joppa OAuth mcp_command")
    require(isinstance(config.get("vars", {}), dict), "config.vars must be an object")
    cleanup = config.get("after_run")
    require(cleanup is None or isinstance(cleanup, list) and cleanup and all(
        isinstance(arg, str) and arg.strip() and "\0" not in arg for arg in cleanup),
        "after_run must be a nonempty command array")
    deadline = config.get("workflow_timeout_seconds")
    require(deadline is None or type(deadline) is int and deadline > 0,
            "workflow_timeout_seconds must be a positive integer")
    require(type(config.get("wait_for_dependencies", False)) is bool, "config.wait_for_dependencies must be boolean")
    require(isinstance(config.get("exclude_tags", []), list) and
            all(isinstance(tag, str) and tag.strip() for tag in config.get("exclude_tags", [])),
            "exclude_tags must be a list of nonempty tags")
    excluded = config.get("exclude_children")
    for child_filter in excluded if isinstance(excluded, list) else [excluded] if excluded is not None else []:
        require(isinstance(child_filter, dict), "exclude_children needs native child filters")
        if "except_pending_tag" in child_filter:
            tag = child_filter["except_pending_tag"]
            require(set(child_filter) <= {"kind", "data", "except_pending_tag"}, "A child exception supports kind and data filters")
            require(isinstance(tag, str) and tag and tag.strip() == tag,
                    "exclude_children.except_pending_tag needs a nonempty tag without surrounding spaces")
    for name in config.get("vars", {}):
        require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) and
                name != "AGY_PROFILE_HOME" and not name.startswith(("PLANNING_", "CREW_FLOW_", "MEDULLA_")), "reserved workflow variable: " + name)
    publication = config.get("publication")
    require(isinstance(publication, dict), "config.publication is required")
    filename = text(publication.get("file"), "publication.file")
    require(Path(filename).name == filename and filename.endswith(".json"), "publication.file must be a JSON basename")
    require(filename not in ("claim.json", "input.json", "publication.json", "release.json", "result.json", "joppa-snapshot.json"),
            "publication.file names a reserved run artifact")
    for key in ("allowed_operations", "create_kinds", "update_kinds"):
        value = publication.get(key, [])
        require(isinstance(value, list) and all(isinstance(item, str) and item for item in value),
                "publication." + key + " must be a string list")
    require(set(publication.get("allowed_operations", [])) <= {"save_object", "archive_object", "note"},
            "publication contains an unsupported scoped operation")
    structure = publication.get("structure")
    if structure is not None:
        require(isinstance(structure, dict) and set(structure) <= {"create", "move", "note_created"},
                "publication.structure has unsupported permissions")
        for operation, permitted in (("create", publication.get("create_kinds", [])),
                                     ("move", publication.get("update_kinds", []))):
            kinds = structure.get(operation, {})
            require(isinstance(kinds, dict) and all(kind in permitted and isinstance(scopes, list) and scopes and
                    set(scopes) <= {"context_parent", "fresh_parent", "created"} for kind, scopes in kinds.items()),
                    "structural permissions need permitted kinds and parent scopes")
        require(type(structure.get("note_created", False)) is bool and
                (not structure.get("note_created") or "note" in publication.get("allowed_operations", [])),
                "structural notes need note permission")
    require(isinstance(config.get("references", []), list) and
            all(isinstance(item, str) and item for item in config.get("references", [])), "references must be field names")
    batch_settings(config)
    related = config.get("related")
    if related is not None:
        require(isinstance(related, dict) and set(related) <= {"limit", "parent", "incoming"} and
                type(related.get("limit")) is int and 1 <= related["limit"] < 100 and isinstance(related.get("parent"), dict) and
                related["parent"].get("kind"), "related needs a parent kind and limit 1..99")
        require(not config.get("batch"), "related context does not support batches")
        parent, incoming = related["parent"], related.get("incoming")
        require(set(parent) <= {"kind", "exclude_tags", "children", "references"}, "unsupported related parent query")
        require(incoming is None or isinstance(incoming, dict) and set(incoming) == {"kind", "relation"} and
                incoming["kind"] and isinstance(incoming["relation"], str) and incoming["relation"], "invalid incoming query")
    permission = publication.get("related_updates", {})
    require(isinstance(permission, dict) and set(permission) <= {"parent", "incoming"} and
            ("parent" not in permission or permission["parent"] in (["stage"], ["stage", "returns"], ["stage", "returns", "tags"])) and
            ("incoming" not in permission or permission["incoming"] == "remove_selected_edge") and
            (not permission or related is not None), "invalid related write permissions")
    require(type(config.get("repeat", False)) is bool, "config.repeat must be boolean")
    require(config.get("retry", "on_revision") in ("always", "on_revision", "never"),
            "config.retry must be always, on_revision or never")
    require(type(config.get("failure_notes", True)) is bool, "config.failure_notes must be boolean")
    failure = config.get("failure_escalation")
    if isinstance(failure, dict) and "counter" in failure:
        require(set(failure) == {"after", "tag", "counter"} and type(failure["after"]) is int and failure["after"] > 0 and
                isinstance(failure["counter"], str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", failure["counter"]) and
                failure["counter"] not in ("stage", "tags", "assignee") and failure["tag"] in config.get("exclude_tags", []),
                "failure_escalation needs a counter, a positive after and an excluded tag")
    return config


def launch(path, raw, item, dry_run):
    profiled = any(key in json.loads(raw) for key in ("inputs", "slots"))
    config = configuration(path, raw, int(os.environ.get("PLANNING_JOPPA_INPUT", "0")))
    if profiled:
        raw = json.dumps(config)
    require(isinstance(item, str) and ":" in item, "configured workflows need a full object address")
    executable = os.environ.get("MEDULLA_BIN", "medulla")
    variables = {**config.get("vars", {}), "PLANNING_JOPPA_CONFIG": str(path),
        "PLANNING_JOPPA_CONFIG_DIGEST": digest(config), "PLANNING_JOPPA_ITEM": item,
        "PLANNING_PYTHON": sys.executable,
        "CREW_FLOW_WORKFLOW_DIR": str(Path(config["workflow"]).parent),
        "CREW_FLOW_STAGES": str(Path(__file__).with_name("flow_stages.py").resolve()),
        "FLOW_PUBLICATION": config["publication"]}
    if config.get("after_run"):
        variables["CREW_FLOW_HOST_CLEANUP"] = "1"
    claim = os.environ.get("PLANNING_JOPPA_CLAIM")
    if claim:
        variables["PLANNING_JOPPA_CLAIM"] = claim
    if "urgent_tag" in config:
        variables["URGENT_TAG"] = config["urgent_tag"]
    command = [executable, "-w", config["workflow"], "--runs-folder", config["runs_folder"], "--print-run-dir"]
    if dry_run:
        print("ITEM: " + item)
        print("Workflow: " + config["workflow"])
        print("Publication: " + json.dumps(config["publication"]))
        print("Dry run: no MCP calls, claims, agents, or writes")
        return 0
    from flow_admission import admitted_rows
    if not claim and not admitted_rows(config, [{"address": item}], full=True):
        print("SKIPPED: configured admission refused " + item)
        return 0
    startup = ExitStack()
    if claim:
        from flow_runtime import release
        startup.callback(release, config, Path(claim).parent.parent, "Selected worker stopped before Medulla startup", True)
    with startup, tempfile.TemporaryDirectory(prefix="crew-planner-memory-") as memory, \
            tempfile.TemporaryDirectory(prefix="crew-planner-agy-") as agy:
        require(shutil.which(executable), "required executable missing: " + executable)
        if config.get("workflow_timeout_seconds") is not None:
            source = Path(config["workflow"]).read_text()
            require(re.search(r"(?m)^  CONFIGURED_TIMEOUT_PROTOCOL: ['\"]?1['\"]?[ \t]*$", source),
                    "Workflow must declare CONFIGURED_TIMEOUT_PROTOCOL: '1' before configuring its timeout")
            rendered, count = re.subn(r"(?m)^(timeout:[ \t]*(?:&[\w-]+[ \t]+)?)[0-9]+([ \t]*(?:#.*)?)$",
                lambda match: match[1] + str(config["workflow_timeout_seconds"]) + match[2], source)
            require(count == 1, "Configured workflow timeout needs one top-level integer timeout")
            if rendered != source:
                definition = Path(memory) / Path(config["workflow"]).parent.name
                shutil.copytree(Path(config["workflow"]).parent, definition)
                workflow = definition / "workflow.yaml"
                workflow.write_text(rendered)
                command[2] = str(workflow)
        command.extend(["--var", "AGY_PROFILE_HOME=" + agy])
        snapshot = Path(memory) / "config.json"
        snapshot.write_bytes(raw.encode() if isinstance(raw, str) else raw)
        snapshot.chmod(0o600)
        variables["PLANNING_JOPPA_CONFIG_SNAPSHOT"] = str(snapshot)
        variables["PLANNING_JOPPA_CONFIG"] = str(snapshot)
        for name, value in variables.items():
            command.extend(["--var", name + "=" + (value if isinstance(value, str) else json.dumps(value))])
        working = Path(os.environ["CREW_ENGINE_ROOT"]) if os.environ.get("CREW_ENGINE_ROOT") else Path(memory) / "work"
        working.mkdir(exist_ok=True)
        env = dict(os.environ)
        env["CREW_CONFIG_SNAPSHOT"] = str(path)
        env["LANE_MEMORY_CONFIG"] = ""
        if config.get("context"):
            target = Path(memory) / "context.json"
            target.write_text(json.dumps(config["context"]))
            target.chmod(0o600)
            env["LANE_MEMORY_CONFIG"] = str(target)
        from flow_runtime import execute
        startup.pop_all()
        code = execute(command, env, working, config)
        return 1 if code == 75 else code
