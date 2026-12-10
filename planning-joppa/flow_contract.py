"""Keep the configured input and schema checks for a running flow."""
from common import require
from context_reads import object_read
from flow_reads import objects, children, related_context
import flow_batch


AUTHOR_TEXT = ("title", "question")
LIMITS = ("max_length", "max_tests", "max_results", "title_max_length", "title_preview_length", "field_max_length")
# A key that the old definition did not have makes the new definition narrower when it appears.
TIGHTENING = ("from", "values", "parents", "role", "done", *LIMITS)
# The schema omits these flags when they are false.
FLAGS = ("required", "key_write")


def definition_losses(was, now, path, lost):
    """The old definition must survive in the new one. Text for authors may change. A limit may grow. A list may grow."""
    if isinstance(was, dict):
        if not isinstance(now, dict):
            lost.add(path)
            return
        for key, value in was.items():
            if key in AUTHOR_TEXT:
                continue
            if key == "required_fields":
                if key not in now:
                    lost.add(path + ".required_fields")
                continue
            if key not in now:
                lost.add(path + "." + key)
                continue
            definition_losses(value, now[key], path + "." + key, lost)
        if "required_fields" in now:
            required = now["required_fields"]
            if not isinstance(required, dict):
                lost.add(path + ".required_fields")
            else:
                known = was.get("required_fields") if isinstance(was.get("required_fields"), dict) else {}
                lost.update(path + ": new required field " + name for name in set(required) - set(known))
        lost.update(path + "." + flag for flag in FLAGS if now.get(flag) is True and was.get(flag) is not True)
        lost.update(path + "." + key for key in TIGHTENING if key not in was and key in now)
        references = now.get("references") if isinstance(now.get("references"), dict) else {}
        before = was.get("references") if isinstance(was.get("references"), dict) else {}
        lost.update(path + ".references." + name + ".required" for name, reference in references.items()
                    if isinstance(reference, dict) and reference.get("required") is True and not (before.get(name) or {}).get("required"))
        return
    if isinstance(was, list):
        if not isinstance(now, list):
            lost.add(path)
            return
        for item in was:
            if isinstance(item, dict) and "name" in item:
                match = next((other for other in now if isinstance(other, dict) and other.get("name") == item["name"]), None)
                if match is None:
                    lost.add(path + ": " + str(item["name"]) + " is gone")
                else:
                    definition_losses(item, match, path + "." + str(item["name"]), lost)
            elif item not in now:
                lost.add(path + ": " + str(item) + " is gone")
        return
    if isinstance(was, bool) or isinstance(now, bool):
        if was != now:
            lost.add(path)
        return
    if isinstance(was, (int, float)) and isinstance(now, (int, float)):
        if (now < was) if path.rsplit(".", 1)[-1] in LIMITS else (now != was):
            lost.add(path)
        return
    if was != now:
        lost.add(path)


def _kinds_of(spec):
    """The kinds of a child filter: one dict or a list of dicts."""
    if isinstance(spec, dict):
        return [spec["kind"]] if isinstance(spec.get("kind"), str) else []
    if isinstance(spec, list):
        return [kind for item in spec for kind in _kinds_of(item)]
    return []


def schema_losses(config, assignment, schema):
    """Name what a new workspace schema removed or tightened on the types that this flow uses. An empty list lets the flow continue."""
    before = assignment["schema"]
    was, types = before.get("types", {}), schema.get("types", {})
    publication = config.get("publication") or {}
    related = config.get("related") or {}
    guard = related.get("parent") or {}
    completion = config.get("ac_completion") or {}
    kinds = {item.get("kind") for item in objects(assignment).values()}
    kinds.update(publication.get("create_kinds") or [])
    kinds.update(publication.get("update_kinds") or [])
    kinds.update([guard["kind"]] if isinstance(guard.get("kind"), str) else guard.get("kind") or [])
    # A kind that the config names can have no object at the prepare step. The verify step protects it the same way.
    for spec in (config.get("exclude_children"), config.get("children"), related.get("children"), related.get("incoming")):
        kinds.update(_kinds_of(spec))
    kinds.update([completion["kind"]] if isinstance(completion.get("kind"), str) else [])
    kinds.update(completion.get("task_kinds") or [])
    kinds.update(completion.get("test_kinds") or [])
    lost = set()
    for kind in sorted(str(kind) for kind in kinds):
        if kind not in was:
            continue
        if kind not in types:
            lost.add("type " + kind)
            continue
        definition_losses(was[kind], types[kind], kind, lost)
    lost.update("relation " + name for name in before.get("relations", {}) if name not in schema.get("relations", {}))
    definition_losses(before.get("test_results") or {}, schema.get("test_results") or {}, "test_results", lost)
    if schema.get("status_required") and not before.get("status_required"):
        lost.add("status_required")
    return sorted(lost)


def verify(api, config, assignment, claim):
    """Check the claimed inputs. Returns True when a changed workspace schema replaced the saved one."""
    from planning_claims import owned, claimed_revisions
    owned(api, config["workspace"], claim)
    expected = claimed_revisions(claim)
    for address, before in objects(assignment).items():
        current = object_read(api, config["workspace"], address)
        revision = expected.get(address, before["current_revision"])
        require(current["current_revision"] == revision, "flow input changed: " + address)
    schema = api.call("joppa_tree", {"workspace": config["workspace"]})["schema"]
    # A Joppa deploy can change the schema while a flow runs. The flow continues when the new schema keeps all that it uses.
    changed = schema != assignment["schema"]
    lost = schema_losses(config, assignment, schema) if changed else []
    require(not lost, "workspace schema changed during the flow. Lost or tightened: " + ", ".join(lost))
    assignment["schema"] = schema
    # Re-read query membership. A new child can invalidate a no-child selection without editing its parent.
    selected = assignment["selected"]
    if config.get("exclude_children") is not None:
        for item in flow_batch.members(assignment):
            require(not children(api, config, item, config["exclude_children"], excluding=True), "excluded children appeared during the flow")
    if config.get("children"):
        current = children(api, config, selected, config["children"])
        require([(item["address"], item["current_revision"]) for item in current] ==
                [(item["address"], item["current_revision"]) for item in assignment["children"]],
                "configured children changed during the flow")
    if config.get("related"):
        current = related_context(api, config, selected, schema)
        require(objects({**assignment, "context": current}).keys() == objects(assignment).keys(), "related membership changed")
        require({item["address"] for item in current["incoming"]} ==
                {item["address"] for item in assignment["context"]["incoming"]}, "incoming membership changed")
    return changed
