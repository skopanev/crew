"""Read and validate one configured batch before its native claim."""
from common import require
from context_reads import object_read
from flow_reads import contains, object_pages, pages, children, related_context
from flow_admission import admitted_rows
import flow_batch
import flow_urgent


def selection_rows(api, config, fields):
    selection = config['selection']
    if 'urgent_tag' not in config:
        # Joppa 0a9d540: selection.parent can be a list of domains, read natively.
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
    # Joppa 0a9d540: selection.parent can be a list of domains, one native scope.
    scopes = [scope]
    tiers = [{'data_any': {'tags': [config['urgent_tag']]}, **profile} for profile in profiles] + [{**one, **profile} for one in scopes for profile in profiles]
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
        # Owner, 4 Dec 2026: selection.parent can list several domains.
        if parent in (selection['parent'] if isinstance(selection.get('parent'), list) else [selection.get('parent')]):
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
            "parent": "*", "data_any": {"tags": [urgent_tag]}, "fields": ["data.tags"]})}
    anchor = {**selected, "revision": selected["current_revision"], "parent": selected["document"].get("parent")}
    if not claim and not admitted_rows(config, [anchor]):
        return {"workspace": workspace, "selected": selected, "skip_reason": "configured admission rejected the selected object"}
    fields = ["revision", *(["data.tags"] if config.get("exclude_tags") or "urgent_tag" in config else []), *([flow_batch.projection(batch[key]) for key in ("by", "unit_field", "age_field") if batch.get(key)] if batch else []),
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
                if anchor_urgent is None or not batch.get("wait_for_urgent") and urgent != anchor_urgent:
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
    if urgent_parents:
        assignment["urgent_parents"] = sorted(urgent_parents)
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
        require(flow_batch.ready(batch, items, urgent_tag, urgent_parents), "batch waits for its configured minimum, age or idle producer")
        assignment["items"] = items
        if batch.get("wait_for_urgent"):
            holder = next(iter(claims.claimed(claim).values()))[0] if claim else None
            if group in flow_urgent.busy_groups(api, config, holder):
                assignment["skip_reason"] = "URGENT_IN_PROGRESS: the batch group still has urgent work"
    return assignment
