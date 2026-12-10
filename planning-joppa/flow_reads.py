"""Read only the objects and reference fields named by a flow config."""
from common import read, require, write
from context_reads import object_read
import flow_batch
from flow_admission import admitted_rows


def contains(actual, expected):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(key in actual and contains(actual[key], value)
                                               for key, value in expected.items())
    if isinstance(expected, list):
        return isinstance(actual, list) and all(any(contains(item, value) for item in actual) for value in expected)
    if isinstance(actual, bool) or isinstance(expected, bool):
        return type(actual) is type(expected) and actual == expected
    return actual == expected


def object_pages(api, workspace, query, initial_limit=25):
    cursor, seen, emitted, restarts, limit = None, set(), set(), 0, initial_limit
    while True:
        args = {**query, "workspace": workspace, "limit": limit}
        if cursor:
            args["cursor"] = cursor
        try:
            page = api.call("joppa_objects", args)
        except Exception as error:
            if not cursor or "object list changed, start again without cursor" not in str(error) or restarts >= 5:
                raise
            cursor, seen, limit = None, set(), 25
            restarts += 1
            continue
        require(isinstance(page.get("items"), list), "object query returned no items")
        items = [row for row in page["items"] if row.get("address") not in emitted]
        emitted.update(row.get("address") for row in items)
        yield {**page, "items": items}
        cursor = page.get("next_cursor")
        if not cursor:
            return
        require(cursor not in seen, "object pagination did not advance")
        seen.add(cursor)
        limit = 25


def pages(api, workspace, query):
    for page in object_pages(api, workspace, query):
        yield from page["items"]


def children(api, config, selected, query, *, excluding=False):
    if isinstance(query, list):
        return sorted({item["address"]: item for child_filter in query
                       for item in children(api, config, selected, child_filter, excluding=excluding)}.values(), key=lambda item: item["address"])
    query = dict(query)
    query.setdefault("status", ["red", "yellow", "orange", "blue", "green"])
    unless = query.pop('unless', None) if excluding else None
    if unless and children(api, config, selected, unless):
        return []
    except_tag = query.pop("except_pending_tag", None) if excluding else None
    rows = pages(api, config["workspace"], {**query, "parent": selected["address"], "depth": 1,
                                         "fields": ["parent", "revision", *(["data.tags", "data.delivery"] if except_tag else [])]})
    result = []
    for row in rows:
        if row.get("parent") != selected["address"]:
            continue
        item = object_read(api, config["workspace"], row["address"], optional=True)
        if item is None:
            continue
        require(item["document"].get("parent") == selected["address"], "child moved during its read")
        require(item["current_revision"] == row["revision"], "child changed during selection")
        data = item["document"]["data"]
        if except_tag and not data.get("assignee") and isinstance(data.get("tags"), list) and except_tag in data["tags"] and \
                isinstance(data.get("delivery"), dict) and data["delivery"].get("state") == "pending":
            continue
        result.append(item)
    return sorted(result, key=lambda item: item["address"])


def related_context(api, config, selected, schema):
    spec, cached = config["related"], {}
    def full(address):
        require(isinstance(address, str) and ":" in address, "related object needs a full address")
        if address not in cached:
            require(len(cached) < spec["limit"], "related context exceeds its limit")
            cached[address] = object_read(api, config["workspace"], address)
        return cached[address]
    parent = full(selected["document"].get("parent"))
    guard = spec["parent"]
    require(parent["kind"] in ([guard["kind"]] if isinstance(guard["kind"], str) else guard["kind"]), "related parent kind differs")
    require(not parent["document"]["data"].get("assignee") and
            not set(parent["document"]["data"].get("tags") or []) & set(guard.get("exclude_tags", [])), "related parent is held or excluded")
    context = {"parent": parent, "children": [], "references": {}, "incoming": []}
    if guard.get("children"):
        context["children"] = children(api, config, parent, guard["children"])
    for name in guard.get("references", []):
        target = schema["types"][parent["kind"]]["references"][name]["target"]
        values = parent["document"]["data"].get(name, [])
        values = values if isinstance(values, list) else [values] if values else []
        require(all(isinstance(value, str) and value for value in values), "invalid related reference")
        context["references"][name] = [full(value if ":" in value else target + ":" + value) for value in values]
    incoming = spec.get("incoming")
    if incoming:
        query = {"relations_of": selected["address"], "direction": "incoming", "relation": incoming["relation"],
                 "status": ["red", "yellow", "orange", "blue", "green"]}
        for row in pages(api, config["workspace"], query):
            if row["kind"] not in ([incoming["kind"]] if isinstance(incoming["kind"], str) else incoming["kind"]):
                continue
            node = full(row["address"])
            if node["document"]["present"] is False:
                continue
            require(not node["document"]["data"].get("assignee"), "related consumer is held")
            require(any(edge.get("to") == selected["address"] for edge in
                        node.get("relations", {}).get(incoming["relation"], {}).get("edges", [])), "incoming relation changed")
            if node not in context["incoming"]:
                context["incoming"].append(node)
    return context


def objects(assignment):
    context = assignment.get("context", {})
    return {item["address"]: item for item in [*flow_batch.members(assignment), *assignment["children"],
            *(item for rows in assignment["references"].values() for item in rows),
            *([context["parent"]] if context else []), *context.get("children", []), *context.get("incoming", []),
            *(item for rows in context.get("references", {}).values() for item in rows)]}
