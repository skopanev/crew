"""Configured grouping and ordering for one atomic flow claim."""
from functools import cmp_to_key
from pathlib import Path
from stat import S_ISREG
import re

from common import require


def settings(config):
    batch = config.get("batch")
    if batch is None:
        return None
    require(isinstance(batch, dict) and set(batch) <= {"size", "by", "unit_field", "min_size", "manual_start_file", "wait_for_urgent"},
            "batch has unsupported fields")
    require(type(batch.get("size")) is int and 1 <= batch["size"] <= 50, "batch.size must be 1..50")
    require(batch.get("by") is None or isinstance(batch["by"], str) and
            re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,127}", batch["by"]), "batch.by must name a field")
    require("unit_field" not in batch or isinstance(batch["unit_field"], str) and
            re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,127}", batch["unit_field"]), "batch.unit_field must name a field")
    require(type(batch.get("min_size", 1)) is int and 1 <= batch.get("min_size", 1) <= batch["size"],
            "batch.min_size must be 1..size")
    require(type(batch.get("wait_for_urgent", False)) is bool, "batch.wait_for_urgent must be boolean")
    require("manual_start_file" not in batch or isinstance(batch["manual_start_file"], str) and
            Path(batch["manual_start_file"]).is_absolute(), "batch.manual_start_file must be absolute")
    return batch


def field(item, name):
    if name in item:
        return item[name]
    parts = name.split(".")
    prefix = ".".join(parts[:2])
    if prefix in item:
        current = item[prefix]
        for part in parts[2:]:
            current = current.get(part) if isinstance(current, dict) else None
        return current
    current = item.get("document", item)
    for part in name.split("."):
        if not isinstance(current, dict):
            return None
        current = current.get(part)
    return current


def projection(name):
    return ".".join(name.split(".")[:2]) if name.startswith("data.") else name


def ordered(rows, config):
    if 'urgent_tag' in config:
        return rows
    def compare(left, right):
        for order in config.get("order", []):
            a, b = field(left, order["field"]), field(right, order["field"])
            if a == b:
                continue
            if a is None or b is None:
                return 1 if a is None else -1
            if "values" in order:
                values = order["values"]
                a, b = (values.index(value) if value in values else len(values) for value in (a, b))
            if not (type(a) in (int, float) and type(b) in (int, float)):
                a, b = str(a), str(b)
            result = (a > b) - (a < b)
            if result:
                return -result if order["direction"] == "desc" else result
        return (left["address"] > right["address"]) - (left["address"] < right["address"])
    return sorted(rows, key=cmp_to_key(compare))


def members(assignment):
    return assignment.get("items") or [assignment["selected"]]


def is_urgent(row, tag, parents=()):
    return bool(tag and (tag in (field(row, "data.tags") or []) or field(row, "parent") in parents))


def select(batch, rows, urgent_tag=None, urgent_parents=()):
    if not batch.get("unit_field"):
        if rows and urgent_tag:
            urgent = is_urgent(rows[0], urgent_tag, urgent_parents)
            rows = [row for row in rows if (is_urgent(row, urgent_tag, urgent_parents)) == urgent]
        return rows[:batch["size"]]
    units = {}
    for row in rows:
        unit = field(row, batch["unit_field"])
        require(isinstance(unit, str) and unit, "batch item lacks its unit field")
        units.setdefault(unit, []).append(row)
    selected, count = [], 0
    urgent = lambda members: any(is_urgent(row, urgent_tag, urgent_parents) for row in members)
    anchor_urgent = urgent(units[field(rows[0], batch['unit_field'])]) if urgent_tag and rows else None
    for items in units.values():
        if anchor_urgent is not None and urgent(items) != anchor_urgent:
            continue
        require(count or len(items) <= 50, "batch anchor unit exceeds the native 50-item claim limit")
        if count == batch["size"]:
            break
        if len(selected) + len(items) > 50:
            continue
        selected.extend(items)
        count += 1
    return selected


def ready(batch, rows, urgent_tag=None, urgent_parents=(), *, consume=False):
    if not rows:
        return False
    urgent = urgent_tag and any(is_urgent(row, urgent_tag, urgent_parents) for row in rows)
    size = len({field(row, batch["unit_field"]) for row in rows}) if batch.get("unit_field") else len(rows)
    normal = bool(urgent) or size >= batch.get("min_size", 1)
    if not batch.get("manual_start_file") or normal and not consume:
        return normal
    flag = Path(batch["manual_start_file"])
    try:
        info = flag.lstat()
        if not S_ISREG(info.st_mode) or info.st_size:
            return normal
        if consume:
            flag.unlink()
        return True
    except FileNotFoundError:
        return normal
