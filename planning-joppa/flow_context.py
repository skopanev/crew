"""Read only the objects and reference fields named by a flow config."""
from common import require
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
    except_tag = query.pop("except_pending_tag", None) if excluding else None
    rows = pages(api, config["workspace"], {**query, "parent": selected["address"], "depth": 1,
                                         "fields": ["parent", "revision", *(["data.tags", "data.delivery"] if except_tag else [])]})
    result = []
    for row in rows:
        if row.get("parent") != selected["address"]:
            continue
        item = object_read(api, config["workspace"], row["address"])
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
    def full(address, allow_archived=False):
        require(isinstance(address, str) and ":" in address, "related object needs a full address")
        if address not in cached:
            require(len(cached) < spec["limit"], "related context exceeds its limit")
            cached[address] = object_read(api, config["workspace"], address, allow_archived=allow_archived)
        return cached[address]
    parent = full(selected["document"].get("parent"))
    guard = spec["parent"]
    require(parent["kind"] in ([guard["kind"]] if isinstance(guard["kind"], str) else guard["kind"]), "related parent kind differs")
    require(not parent["document"]["data"].get("assignee") and
            not set(parent["document"]["data"].get("tags") or []) & set(guard.get("exclude_tags", [])), "related parent is held or excluded")
    context = {"parent": parent, "children": [], "references": {}, "incoming": []}
    if guard.get("children"):
        for row in pages(api, config["workspace"], {**guard["children"], "parent": parent["address"], "depth": 1, "fields": ["parent", "revision"]}):
            node = full(row["address"])
            require(node["document"]["parent"] == parent["address"] and node["current_revision"] == row["revision"], "related child changed")
            context["children"].append(node)
    for name in guard.get("references", []):
        target = schema["types"][parent["kind"]]["references"][name]["target"]
        values = parent["document"]["data"].get(name, [])
        values = values if isinstance(values, list) else [values] if values else []
        require(all(isinstance(value, str) and value for value in values), "invalid related reference")
        context["references"][name] = [full(value if ":" in value else target + ":" + value) for value in values]
    incoming = spec.get("incoming")
    if incoming:
        query = {"relations_of": selected["address"], "direction": "incoming", "relation": incoming["relation"]}
        for row in pages(api, config["workspace"], query):
            if row["kind"] not in ([incoming["kind"]] if isinstance(incoming["kind"], str) else incoming["kind"]):
                continue
            node = full(row["address"], allow_archived=True)
            if node["document"]["present"] is False:
                continue
            require(not node["document"]["data"].get("assignee"), "related consumer is held")
            require(any(edge.get("to") == selected["address"] for edge in
                        node.get("relations", {}).get(incoming["relation"], {}).get("edges", [])), "incoming relation changed")
            if node not in context["incoming"]:
                context["incoming"].append(node)
    return context


def selection_rows(api, config, fields):
    selection = config['selection']
    if 'urgent_tag' not in config:
        yield from pages(api, config['workspace'], {**selection, 'fields': fields})
        return
    scope = {'parent': selection.get('parent', '*'), **({'depth': selection['depth']} if 'depth' in selection else {})} if any(key in selection for key in ('parent', 'depth')) else {}
    query = {key: value for key, value in selection.items() if key not in ('parent', 'depth')}
    excluded_tags = list(config.get('exclude_tags', []))
    order = [item['field'] + ' ' + item['direction'] for item in config.get('order', [])] or ['age asc']
    stages = [{'data': {'stage': stage}} for stage in config.get('urgent_stages', [])] or [{}]
    status_order = next((item for item in config.get('order', []) if item['field'] == 'status' and item.get('values')), None)
    statuses = ([{'status': value} for value in (list(reversed(status_order['values'])) if status_order['direction'] == 'desc' else status_order['values'])] + [{}]) if status_order else [{}]
    profiles = [{**stage, **status} for stage in stages for status in statuses]
    tiers = [{'data_any': {'tags': [config['urgent_tag']]}, **profile} for profile in profiles] + [{**scope, **profile} for profile in profiles]
    query = {**query, 'parent': '*', 'assignee': '', 'fields': fields, 'order': order, 'tiers': tiers,
             **({'data_none': {'tags': excluded_tags}} if excluded_tags else {})}
    for page in object_pages(api, config['workspace'], query, max(1, config.get('concurrency', 1))):
        yield from page['items']


def selection_units(api, config, fields, anchor):
    unit_field = config['batch']['unit_field']
    membership = {key: value for key, value in config['selection'].items() if key not in ('parent', 'depth')}
    membership = {**membership, 'parent': '*', 'assignee': '', 'fields': fields,
                  **({'data_none': {'tags': config['exclude_tags']}} if config.get('exclude_tags') else {})}
    def candidates():
        yield {**anchor, 'revision': anchor['current_revision']}
        yield from selection_rows(api, config, fields)
    seen = set()
    for candidate in candidates():
        unit = flow_batch.field(candidate, unit_field)
        require(isinstance(unit, str) and unit, 'batch item lacks its unit field')
        if unit in seen:
            continue
        seen.add(unit)
        query = {**membership, 'data_any': {**membership.get('data_any', {}), unit_field[5:]: [unit]}} if unit_field.startswith('data.') else membership
        members = [row for row in pages(api, config['workspace'], query) if flow_batch.field(row, unit_field) == unit]
        head = next((row for row in members if row['address'] == candidate['address'] and row.get('revision') == candidate['revision']), None)
        if head:
            yield [head, *[row for row in members if row is not head]]


def matches_data(data, selection):
    if not contains(data, selection.get('data', {})):
        return False
    for name, values in selection.get('data_any', {}).items():
        actual = flow_batch.field({'data': data}, 'data.' + name)
        actual = actual if isinstance(actual, list) else [actual]
        if not any(contains(actual, [value]) for value in values):
            return False
    return True


def selected_matches(api, config, selected):
    selection, data = config['selection'], selected['document']['data']
    if not matches_data(data, selection) or data.get('assignee'):
        return False
    kinds = selection['kind'] if isinstance(selection['kind'], list) else [selection['kind']]
    if selected['kind'] not in kinds or selection.get('owner', data.get('owner')) != data.get('owner'):
        return False
    status = selected.get('status')
    status = status.get('tone') if isinstance(status, dict) else status
    if 'status' in selection and status not in ([selection['status']] if isinstance(selection['status'], str) else selection['status']):
        return False
    if config.get('urgent_tag') in (data.get('tags') or []):
        return True
    if 'parent' not in selection and 'depth' not in selection:
        return True
    parent, depth, seen = selected['document'].get('parent'), 1, {selected['address']}
    while parent:
        if depth > selection.get('depth', float('inf')):
            return False
        if parent == selection.get('parent'):
            return True
        require(parent not in seen, 'selected parent chain contains a cycle')
        seen.add(parent)
        parent = object_read(api, config['workspace'], parent)['document'].get('parent')
        depth += 1
    return selection.get('parent', '*') == '*'


def load(api, config, address):
    workspace = config["workspace"]
    schema = api.call("joppa_tree", {"workspace": workspace})["schema"]
    help = api.call("joppa_help", {"workspace": workspace, "op": "save_object"})
    selected = object_read(api, workspace, address)
    require(matches_data(selected["document"]["data"], config["selection"]),
            "selected object data differs from the configured filter")
    require(not any(tag in (selected["document"]["data"].get("tags") or []) for tag in config.get("exclude_tags", [])),
            "selected object has an excluded tag")
    batch = flow_batch.settings(config)
    fields = ["revision", *(["data.tags"] if config.get("exclude_tags") or "urgent_tag" in config else []), *([flow_batch.projection(batch[key]) for key in ("by", "unit_field", "age_field") if batch.get(key)] if batch else []),
              *[item["field"] for item in config.get("order", [])]]
    if config.get("admission_module"):
        fields.extend(["title", "kind", "parent"])
    if 'urgent_tag' in config:
        require(selected_matches(api, config, selected), "selected object no longer matches the configured filter")
        row = {**selected, 'revision': selected['current_revision'], 'parent': selected['document'].get('parent')}
        if batch and batch.get('unit_field'):
            candidates, anchor_urgent = [], None
            selected_group = flow_batch.field(selected, batch['by']) if batch.get('by') else None
            for members in selection_units(api, config, list(dict.fromkeys(fields)), selected):
                anchor_unit = any(item['address'] == address for item in members)
                admitted = admitted_rows(config, members)
                permitted = len(admitted) == len(members)
                if permitted and config.get('exclude_children') is not None:
                    permitted = all(not children(api, config, item, config['exclude_children'], excluding=True) for item in members)
                require(not anchor_unit or permitted, 'configured admission rejected the anchor unit')
                if not permitted:
                    continue
                urgent = any(config['urgent_tag'] in (flow_batch.field(item, 'data.tags') or []) for item in members)
                if anchor_unit:
                    anchor_urgent = urgent
                if anchor_urgent is None or urgent != anchor_urgent:
                    continue
                if batch.get('by') and any(flow_batch.field(item, batch['by']) != selected_group for item in members):
                    continue
                candidates.extend(members)
                packed = flow_batch.select(batch, candidates, config.get('urgent_tag'))
                if len({flow_batch.field(item, batch['unit_field']) for item in packed}) >= batch['size']:
                    break
            require(any(item['address'] == address for item in candidates), 'selected unit no longer matches the configured filter')
            listed = next(item for item in candidates if item['address'] == address)
            require(listed['revision'] == selected['current_revision'], 'selected unit changed during selection')
            candidates = [row, *[item for item in candidates if item['address'] != address]]
        elif batch:
            candidates = admitted_rows(config, list(selection_rows(api, config, list(dict.fromkeys(fields)))))
            candidates = [row, *[item for item in candidates if item['address'] != address]]
    else:
        rows = selection_rows(api, config, list(dict.fromkeys(fields)) if batch or config.get("admission_module") else ["revision"])
        rows = (item for item in rows if not any(tag in (flow_batch.field(item, "data.tags") or []) for tag in config.get("exclude_tags", [])))
        candidates = admitted_rows(config, list(rows)) if batch else None
        row = next((item for item in candidates if item.get("address") == address), None) if batch else \
              next((item for item in rows if item.get("address") == address), None)
    require(row and row.get("revision") == selected["current_revision"], "selected object no longer matches the configured filter")
    require(batch and "urgent_tag" not in config or admitted_rows(config, [row]), "configured admission rejected the selected object")
    if config.get("exclude_children") is not None:
        require(not children(api, config, selected, config["exclude_children"], excluding=True), "selected object has excluded children")
    refs = {}
    for field in config.get("references", []):
        spec = schema["types"][selected["kind"]].get("references", {}).get(field)
        require(isinstance(spec, dict) and spec.get("target"), "unknown selected reference field: " + field)
        values = selected["document"]["data"].get(field, [])
        values = values if isinstance(values, list) else [values] if values else []
        require(all(isinstance(value, str) and value for value in values), "reference values must be object addresses")
        addresses = [value if ":" in value else spec["target"] + ":" + value for value in values]
        refs[field] = [object_read(api, workspace, value) for value in sorted(set(addresses))]
    assignment = {"workspace": workspace, "selected": selected, "schema": schema, "help": help,
            "references": refs,
            "children": children(api, config, selected, config["children"]) if config.get("children") else []}
    if "input" in config:
        assignment["input"] = config["input"]
    if "slot" in config:
        assignment["slot"] = config["slot"]
    if config.get("related"):
        assignment["context"] = related_context(api, config, selected, schema)
    if batch:
        group = flow_batch.field(selected, batch["by"]) if batch.get("by") else None
        require(not batch.get("by") or group is not None, "selected item lacks batch.by field")
        candidates = [row, *[candidate for candidate in flow_batch.ordered(candidates, config)
            if candidate["address"] != address and (not batch.get("by") or flow_batch.field(candidate, batch["by"]) == group)]]
        checked = {address}
        while True:
            packed = flow_batch.select(batch, candidates, config.get("urgent_tag"))
            excluded = set()
            if config.get("exclude_children") is not None:
                for candidate in packed:
                    if candidate["address"] not in checked and children(api, config, candidate, config["exclude_children"], excluding=True):
                        excluded.add(candidate["address"])
                    checked.add(candidate["address"])
            if not excluded:
                break
            excluded_units = {flow_batch.field(candidate, batch['unit_field']) for candidate in candidates
                              if candidate['address'] in excluded} if batch.get('unit_field') else set()
            require(not batch.get('unit_field') or flow_batch.field(selected, batch['unit_field']) not in excluded_units,
                    'selected unit has excluded children')
            candidates = [candidate for candidate in candidates if candidate["address"] not in excluded and
                          (not batch.get('unit_field') or flow_batch.field(candidate, batch['unit_field']) not in excluded_units)]
        items = []
        for candidate in packed:
            item = selected if candidate["address"] == address else object_read(api, workspace, candidate["address"])
            require(matches_data(item["document"]["data"], config["selection"]),
                    "batch object data differs from the configured filter")
            require(item["current_revision"] == candidate["revision"], "batch item changed during selection")
            require(not batch.get("by") or flow_batch.field(item, batch["by"]) == group,
                    "batch grouping changed during selection")
            require(not batch.get("unit_field") or flow_batch.field(item, batch["unit_field"]) ==
                    flow_batch.field(candidate, batch["unit_field"]), "batch unit changed during selection")
            items.append(item)
        require(flow_batch.ready(batch, items, config.get("urgent_tag")), "batch waits for its configured minimum or age")
        assignment["items"] = items
    return assignment


def objects(assignment):
    context = assignment.get("context", {})
    return {item["address"]: item for item in [*flow_batch.members(assignment), *assignment["children"],
            *(item for rows in assignment["references"].values() for item in rows),
            *([context["parent"]] if context else []), *context.get("children", []), *context.get("incoming", []),
            *(item for rows in context.get("references", {}).values() for item in rows)]}


def verify(api, config, assignment, claim):
    from planning_claims import owned, claimed_revisions
    owned(api, config["workspace"], claim)
    expected = claimed_revisions(claim)
    for address, before in objects(assignment).items():
        current = object_read(api, config["workspace"], address)
        revision = expected.get(address, before["current_revision"])
        require(current["current_revision"] == revision, "flow input changed: " + address)
    schema = api.call("joppa_tree", {"workspace": config["workspace"]})["schema"]
    require(schema == assignment["schema"], "workspace schema changed during the flow")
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
