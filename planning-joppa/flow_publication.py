"""Fence configured native operations with the existing planner claim and receipt."""
from copy import deepcopy
import json
from pathlib import Path

from common import digest, read, require, run, write
from context_reads import object_read
import planning_claims as claims
import publication
import flow_context
from flow_context import validate_parent_update
from flow_batch import members


def structure_permissions(config, assignment, rows, api=None):
    value = {"config": config, "assignment": assignment, "rows": rows}
    if api is not None:
        owned = {item["address"] for item in members(assignment)}
        pending = [row["command"]["parent"] for row in rows
                   if isinstance(row, dict) and isinstance(row.get("command"), dict) and
                   isinstance(row["command"].get("parent"), str) and row["command"]["parent"] not in owned]
        if pending:
            scope = config["selection"].get("parent")
            pending += [name for name in (scope if isinstance(scope, list) else [scope])
                        if isinstance(name, str) and name != '*' and ':' not in name]
            parent = assignment["selected"]["document"].get("parent")
            if parent and config.get("urgent_tag") in assignment["selected"]["document"]["data"].get("tags", []):
                pending.append(parent)
        fresh = {}
        while pending:
            address = pending.pop()
            if address in fresh:
                continue
            require(len(fresh) < 256, "The structural parent path exceeds 256 objects")
            node = object_read(api, config["workspace"], address,
                               fields=["revision", "parent", "present", "data"])
            fresh[address] = node
            fresh[node["address"]] = node
            parent = node["document"].get("parent")
            if parent and parent not in fresh:
                pending.append(parent)
        value["fresh_parents"] = fresh
    return json.loads(run(["bun", str(Path(__file__).with_name("structure-permissions.mjs"))], input=json.dumps(value)))


def operations(config, assignment, claim, value, api=None):
    policy = config["publication"]
    require(isinstance(value, dict) and set(value) <= {"operations", "outcome"}, "invalid flow publication envelope")
    rows = value["operations"]
    require(isinstance(rows, list) and len(rows) <= 100, "flow output exceeds the native operation limit")
    permissions = structure_permissions(config, assignment, rows, api) if policy.get("structure") else {}
    selected = assignment["selected"]
    items = {item["address"]: item for item in members(assignment)}
    editable = {item["address"]: item for item in [*items.values(), *assignment["children"]]}
    context = assignment.get("context", {})
    parent = context.get("parent", {}).get("address")
    related = {item["address"]: item for item in [*([context["parent"]] if parent else []), *context.get("incoming", [])]}
    require(not any(item["document"]["data"].get("assignee") for item in related.values()), "related node is held")
    editable.update(related)
    revisions = {key: item["current_revision"] for key, item in editable.items()}
    owned = claims.claimed_revisions(claim)
    require(set(owned) == set(items), "claim does not match the configured batch")
    revisions.update(owned)
    result, parent_updates, root_creates, refs, modified, updates, archived = [], [], [], set(), set(), {}, set()
    release_refs = {address: "flow_release" + ("_" + str(index) if index else "")
                    for index, address in enumerate(items)}
    for index, row in enumerate(deepcopy(rows)):
        require(isinstance(row, dict) and set(row) <= {"ref", "command"}, "invalid native operation envelope")
        cmd = row.get("command")
        require(isinstance(cmd, dict) and cmd.get("op") in policy.get("allowed_operations", []),
                "operation is outside config.publication.allowed_operations")
        ref = row.get("ref")
        require(ref is None or isinstance(ref, str) and ref and ref not in refs and not ref.startswith("flow_release"),
                "duplicate or reserved publication ref")
        if ref:
            refs.add(ref)
        op = cmd["op"]
        root_create = False
        if op == "save_object" and cmd.get("revision") == 0:
            require(cmd.get("kind") in policy.get("create_kinds", []) and "id" not in cmd,
                    "creation kind or explicit id is outside the publication policy")
            root_create = "parent" in cmd and cmd["parent"] is None and \
                assignment["schema"]["types"].get(cmd["kind"], {}).get("root") is True
            require(root_create or index in permissions.get("creates", []) or
                    isinstance(cmd.get("parent"), str) and cmd["parent"] in items,
                    "new objects need a claimed parent or an explicitly permitted schema root")
        elif op == "note" and index in permissions.get("notes", []):
            pass
        else:
            address = cmd.get("target") if op == "note" else cmd.get("ac") or cmd.get("target")
            address = address or str(cmd.get("kind")) + ":" + str(cmd.get("id"))
            permission = policy.get("related_updates", {})
            if address in related and not (op == "note" and address == parent and address in modified and "stage" in permission.get("parent", [])):
                require(op == "save_object" and set(cmd) <= {"op", "kind", "id", "revision", "data", "relations", "reason"},
                        "related update must be a scoped save")
                if address == parent:
                    validate_parent_update(config, assignment, related[address], cmd)
                else:
                    require(permission.get("incoming") == "remove_selected_edge" and not cmd.get("data") and any(
                        row["command"].get("op") == "archive_object" and claims.address_of(row["command"]) == selected["address"]
                        for row in rows), "consumer edge removal requires the selected archive")
                    key = config["related"]["incoming"]["relation"]
                    group = deepcopy(related[address]["relations"][key])
                    group["edges"] = [edge for edge in group["edges"] if edge.get("to") != selected["address"]]
                    require(cmd.get("relations") == {key: group}, "consumer update must preserve relation metadata and other edges")
            require(address in editable and editable[address]["kind"] in policy.get("update_kinds", []),
                    "update is outside the configured claimed objects and direct children")
            if op != "note":
                require(address not in modified or op == "archive_object" and address in owned
                        and address in updates and address not in archived,
                        "one guarded save followed by one archive is permitted for a claimed object")
                require(cmd.get("revision") == revisions[address], "operation has a stale revision: " + address)
                modified.add(address)
                if op == "archive_object":
                    archived.add(address)
            else:
                # A note needs a revision-checked save in this same batch.
                require(address in modified or address in owned or any(
                    row['command'].get('op') == 'archive_object' and row['command'].get('target') == address and
                    row['command'].get('revision') == revisions[address] for row in rows),
                    "note needs a guarded update or archive in the same batch")
        require(not any(key in cmd for key in ("workspace", "request_id", "clean")), "flow command overrides a host field")
        require("parent" not in cmd or cmd.get("revision") == 0 and
                (root_create or index in permissions.get("creates", []) or cmd["parent"] in items) or index in permissions.get("moves", []),
                "flow cannot move existing objects")
        require("assignee" not in (cmd.get("data") or {}), "flow cannot change an execution claim")
        if op == "save_object" and cmd.get("revision") != 0 and address == parent:
            parent_updates.append(row)
            continue
        if op != "note" and cmd.get("revision") != 0 and address in owned:
            require(ref is None, "a claimed-object change uses the host release ref")
            if op == "save_object":
                updates[address] = cmd
                continue
            cmd["revision"] = {"$ref": release_refs[address] + "/saved_revision"}
        early = index in permissions["early"] if policy.get("structure") else root_create
        (root_creates if early else result).append(row)
    releases = []
    for address, item in items.items():
        cmd = updates.get(address) or claims.save_command({**item, "current_revision": owned[address]}, None,
                                   "Publish the configured workflow result and release its claim.")
        cmd["data"] = {**cmd.get("data", {}), "assignee": None}
        releases.append({"ref": release_refs[address], "command": cmd})
    require(len(parent_updates) + len(root_creates) + len(releases) + len(result) <= 100,
            "publication and claim releases exceed one native batch")
    return [*parent_updates, *root_creates, *releases, *result]


def publish(api, config, target):
    assignment, claim = flow_context.read_assignment(target, config), read(target / "claim.json")
    if flow_context.verify(api, config, assignment, claim):
        # The schema changed and the flow continues: the saved inputs name the schema that the publication used.
        flow_context.write_assignment(target, config, assignment)
        flow_context.write_snapshot(target, config, assignment)
    if flow_context.lander_exchange(config):
        output = flow_context.read_lander_exchange(target, config).get("output")
        require(isinstance(output, dict), "Lander exchange has no publication output")
    else:
        output = read(target / config["publication"]["file"])
    outcome = output.get("outcome", {"status": "published"})
    require(isinstance(outcome, dict) and set(outcome) <= {"status", "reason", "reason_code"} and
            outcome.get("status") in ("published", "blocked") and
            all(isinstance(outcome[key], str) for key in outcome), "invalid flow outcome")
    batch = operations(config, assignment, claim, output, api)
    result = publication.mutate(api, target / "publication.json", "joppa_batch",
                                {"workspace": config["workspace"], "operations": batch})
    require(len(result.get("results", [])) == len(batch), "publication response is incomplete; inspect its receipt")
    indices = [index for index, row in enumerate(batch) if str(row.get("ref", "")).startswith("flow_release")]
    revisions = {item["address"]: saved_revision(result, batch[indices[index]]["command"], indices[index])
                 for index, item in enumerate(members(assignment))}
    value = {**outcome, "selected_revision": revisions[assignment["selected"]["address"]],
             "item_revisions": revisions, "claim_released": True, "acceptance_verified": False}
    write(target / "result.json", value)


def saved_revision(result, command, index=0):
    first = result.get("results", [result])[index]
    return (first.get("object") or {}).get("revision", command["revision"] + 1)


def fail(api, config, target, reason, refused=None):
    held = claims.current_owned(api, config["workspace"], target)
    result_file = target / "result.json"
    if not held:
        try:
            prior = read(result_file)
        except (OSError, ValueError):
            prior = {}
        if not isinstance(prior, dict):
            prior = {}
        value = {**prior, "status": prior.get("status", "blocked"), "reason": prior.get("reason", reason),
                 "claim_released": True, "needs_recovery": False, "release_pending": False,
                 "acceptance_verified": False}
        if refused:
            assignment = flow_context.read_assignment(target, config)
            item = next((item for item in members(assignment) if item["address"] == refused), None)
            require(item, "claim refusal lacks its selected object")
            value.update(reason_code="CLAIM_REFUSED", claim_refused=refused,
                         selected_revision=item["current_revision"], item_revisions={refused: item["current_revision"]})
        write(result_file, value)
        return
    batch = []
    for address, selected in held.items():
        policy = config.get("failure_escalation") or {}
        if policy.get("counter"):
            current = object_read(api, config["workspace"], address)
            require(claims.assignee_of(current) == claims.assignee_of(selected),
                    "The failure counter holder changed before release")
            selected = current
        command = claims.save_command(selected, None, "Release the failed configured workflow claim.")
        if policy.get("counter"):
            field, limit, tag = policy["counter"], policy["after"], policy["tag"]
            previous = selected["document"]["data"].get(field, 0)
            require(type(previous) is int and previous >= 0, "The failure counter must be a nonnegative integer")
            count = previous + 1
            command["data"][field] = count
            if count >= limit:
                command["data"]["tags"] = list(dict.fromkeys([*selected["document"]["data"].get("tags", []), tag]))
            command["reason"] = (reason + f" Failure count: {count}/{limit}." +
                                 (f" Resolve the cause before removing {tag}." if count >= limit else ""))[:1000]
        batch.append({"command": command})
        if config.get("failure_notes", True):
            batch.append({"command": claims.note(address, {"id": "flow-" + claims.run_id(target)[:40], "text": reason[:1000]})})
    require(len(batch) <= 100, "failed release exceeds the native operation limit")
    arguments = {"workspace": config["workspace"], "operations": batch,
                 "request_id": "crew-release-" + claims.run_id(target)[:40] + "-" + digest(batch)[:32]}
    record = {"tool": "joppa_batch", "arguments": arguments, "server": config["url"]}
    try:
        result = api.call("joppa_batch", arguments)
    except Exception as error:
        write(target / "release.json", {**record, "status": "uncertain", "error": str(error)})
        raise
    write(target / "release.json", {**record, "status": "confirmed", "result": result})
    require(len(result.get("results", [])) == len(batch), "release response is incomplete")
    require(not claims.current_owned(api, config["workspace"], target), "Joppa still shows this run's claim after release")
    step = 2 if config.get("failure_notes", True) else 1
    revisions = {address: saved_revision(result, batch[index * step]["command"], index * step)
                 for index, address in enumerate(held)}
    value = {"status": "blocked", "reason": reason, "claim_released": True, "needs_recovery": False,
             "selected_revision": next(iter(revisions.values())), "item_revisions": revisions,
             "acceptance_verified": False}
    value["reason_code"] = "FLOW_FAILED"
    write(result_file, value)
