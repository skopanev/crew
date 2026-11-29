"""Preserve claim recovery and durable mutation receipts for configured flows."""
from copy import deepcopy
from pathlib import Path
from uuid import uuid4
from common import read, require, write
from mcp import Rejected
from flow_recovery import resolved_release
from planning_claims import address_of


def ensure_recovered(root, current, server, workspace, ac):
    """Refuse another claim while an earlier run needs receipt recovery."""
    for claim_file in Path(root).glob("*/artifacts/claim.json"):
        target = claim_file.parent
        if target.resolve() == current.resolve():
            continue
        claim = read(claim_file)
        args = claim.get("arguments", {})
        commands = [args["command"]] if "command" in args else [item["command"] for item in args.get("operations", [])]
        if args.get("workspace") != workspace or ac not in {address_of(item) for item in commands}:
            continue
        if claim.get("server") and claim["server"] != server:
            continue
        receipts = [read(target / name) for name in ("claim.json", "publication.json", "release.json")
                    if (target / name).exists()]
        require(not any(item.get("status") in ("pending", "uncertain") for item in receipts),
                f"earlier run needs receipt recovery: {target}")
        if claim.get("status") == "confirmed":
            release = read(target / "release.json") if (target / "release.json").exists() else {}
            released = release.get("status") == "confirmed" and not any(
                item.get("ac") == ac and item.get("unknown") for item in release.get("skipped_claims", []))
            result = read(target / "result.json") if (target / "result.json").exists() else {}
            confirmed = (target / "publication.json").exists() and read(target / "publication.json").get("status") == "confirmed"
            finished = result.get("status") == "published" or result.get("claim_released") is True and confirmed
            require(released or finished or resolved_release(result, claim, ac),
                    f"earlier claim or publication needs recovery: {target}")


def mutate(api, target, name, arguments, *, retain_claim=False):
    """Record each request before its only attempt. Retain uncertain results."""
    require(not target.exists(), f"mutation already attempted: inspect {target.name}; no automatic retry")
    args = deepcopy(arguments)
    args["request_id"] = "crew-planning-" + str(uuid4())
    record = {"tool": name, "arguments": args, "status": "pending", "server": getattr(api, "url", None)}
    if retain_claim:
        record["retain_claim"] = True
    write(target, record)
    try:
        result = api.call(name, args)
    except Rejected as error:
        write(target, {**record, "status": "rejected", "error": str(error)})
        raise
    except Exception as error:
        write(target, {**record, "status": "uncertain", "error": str(error)})
        raise
    write(target, {**record, "status": "confirmed", "result": result})
    return result
