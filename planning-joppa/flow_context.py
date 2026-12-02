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


def selected_matches(api, config, selected, assignee=None):
    selection, data = config['selection'], selected['document']['data']
    if not matches_data(data, selection) or data.get('assignee') != assignee:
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
    import planning_claims as claims
    claim = claims.selection_receipt(api, config)
    schema = api.call("joppa_tree", {"workspace": workspace})["schema"]
    selected = object_read(api, workspace, address)
    require(matches_data(selected["document"]["data"], config["selection"]),
            "selected object data differs from the configured filter")
    require(not any(tag in (selected["document"]["data"].get("tags") or []) for tag in config.get("exclude_tags", [])),
            "selected object has an excluded tag")
    if config.get("exclude_children") is not None and children(api, config, selected, config["exclude_children"], excluding=True):
        return {"workspace": workspace, "selected": selected, "skip_reason": "selected object has excluded children"}
    batch = flow_batch.settings(config)
    urgent_tag = config.get("urgent_tag")
    urgent_parents = set()
    if batch and batch.get("wait_for_urgent") and urgent_tag:
        urgent_parents = {row["address"] for row in pages(api, workspace, {
            "kind": "ac", "parent": "*", "data_any": {"tags": [urgent_tag]}, "fields": ["data.tags"]})}

    anchor = {**selected, "revision": selected["current_revision"], "parent": selected["document"].get("parent")}
    if not claim and not admitted_rows(config, [anchor]):
        return {"workspace": workspace, "selected": selected, "skip_reason": "configured admission rejected the selected object"}
    fields = ["revision", *(["data.tags"] if config.get("exclude_tags") or "urgent_tag" in config else []), *([flow_batch.projection(batch[key]) for key in ("by", "unit_field") if batch.get(key)] if batch else []),
              *[item["field"] for item in config.get("order", [])]]
    if config.get("admission_module"):
        fields.extend(["title", "kind", "parent"])
    elif urgent_parents:
        fields.append("parent")
    if claim:
        require(address in claims.claimed(claim), "Selected object is outside the dispatcher claim")
        owner = claims.claimed(claim)[address][0]
        require(selected_matches(api, config, selected, owner), "Claimed object no longer matches the configured filter")
        row = anchor
        candidates = []
        for member, revision in claims.claimed_revisions(claim).items():
            node = selected if member == address else object_read(api, workspace, member)
            require(node['current_revision'] == revision and selected_matches(api, config, node, owner),
                    "Claimed member changed after selection")
            candidates.append({**node, 'revision': revision, 'parent': node['document'].get('parent')})
        require(batch or len(candidates) == 1, "A single flow received a batch claim")
    elif 'urgent_tag' in config:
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
                if anchor_unit and not permitted:
                    return {"workspace": workspace, "selected": selected, "skip_reason": "configured admission rejected the anchor unit"}
                if not permitted:
                    continue
                urgent = any(flow_batch.is_urgent(item, urgent_tag, urgent_parents) for item in members)
                if anchor_unit:
                    anchor_urgent = urgent
                if anchor_urgent is None or urgent != anchor_urgent:
                    continue
                if batch.get('by') and any(flow_batch.field(item, batch['by']) != selected_group for item in members):
                    continue
                candidates.extend(members)
                packed = flow_batch.select(batch, candidates, urgent_tag, urgent_parents)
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
    help = api.call("joppa_help", {"workspace": workspace, "op": "save_object"})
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
            packed = flow_batch.select(batch, candidates, urgent_tag, urgent_parents)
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
            if batch.get('unit_field') and flow_batch.field(selected, batch['unit_field']) in excluded_units:
                return {"workspace": workspace, "selected": selected, "skip_reason": "selected unit has excluded children"}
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
        require(flow_batch.ready(batch, items, urgent_tag, urgent_parents), "batch waits for its configured minimum or manual request")
        assignment["items"] = items
        if urgent_parents:
            assignment["urgent_parents"] = sorted(urgent_parents)
    return assignment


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


def objects(assignment):
    context = assignment.get("context", {})
    return {item["address"]: item for item in [*flow_batch.members(assignment), *assignment["children"],
            *(item for rows in assignment["references"].values() for item in rows),
            *([context["parent"]] if context else []), *context.get("children", []), *context.get("incoming", []),
            *(item for rows in context.get("references", {}).values() for item in rows)]}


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
