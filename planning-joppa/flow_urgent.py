"""Hold configured batch groups while urgent work remains active."""
from common import require


def settings(config):
    batch = config.get("batch") or {}
    if not batch.get("wait_for_urgent"):
        return
    query = batch.get("urgent_in_progress")
    require(config.get("urgent_tag") and batch.get("by") and isinstance(query, dict) and query,
            "batch.wait_for_urgent requires urgent_tag, batch.by and a native batch.urgent_in_progress filter")
    require(set(query) <= {"data", "data_any", "parent", "depth", "status", "owner", "assignee", "has_parent", "no_parent"},
            "batch.urgent_in_progress must contain native node filters")
    require(all(key not in query or isinstance(query[key], dict) for key in ("data", "data_any")),
            "batch.urgent_in_progress data filters must be objects")


def work_queries(config, ignore_assignee=None):
    settings(config)
    batch, tag = config["batch"], config["urgent_tag"]
    base = {"kind": config["selection"]["kind"], "parent": "*", "group_by": [batch["by"]],
            "tiers": [{"data_all": {"tags": [tag]}}, {"has_parent": {"data_any": {"tags": [tag]}}}]}
    if config.get("exclude_tags"):
        base["data_none"] = {"tags": config["exclude_tags"]}
    if ignore_assignee:
        base["not_data"] = {"assignee": ignore_assignee}
    return [{**base, "filled": ["assignee"]}, {**base, **batch["urgent_in_progress"]}]


def busy_groups(api, config, ignore_assignee=None):
    from flow_batch import field
    result, name = set(), config["batch"]["by"]
    for query in work_queries(config, ignore_assignee):
        reply = api.call("joppa_objects", {**query, "workspace": config["workspace"]})
        groups, total = reply.get("groups"), reply.get("total")
        require(isinstance(groups, list) and type(total) is int and total >= 0 and
                all(type(row.get("count")) is int and row["count"] > 0 for row in groups) and
                sum(row["count"] for row in groups) == total, "Joppa returned incomplete urgent work counts")
        for row in groups:
            value = field(row, name)
            if value is None:
                value = row.get(name.removeprefix("data."))
            require(value is not None and type(value) in (str, int, float, bool),
                    "Urgent work lacks its configured batch group")
            result.add(value)
    return result
