"""Keep a compact Lander record outside the removable run folders."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import os


def load(file):
    try:
        value = json.loads(file.read_text())
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def record_history(config, folder, finished=False):
    folder = Path(folder)
    artifacts = folder / "artifacts"
    state = load(artifacts / "lander.json")
    if not state:
        return
    runs = Path(config["runs_folder"])
    history = Path(config.get("history_folder") or runs.with_name(runs.name + "-history"))
    if not history.is_absolute() or history == runs or runs in history.parents:
        raise ValueError("history_folder must be absolute and outside runs_folder")
    history.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = history / (folder.name + ".json")
    old = load(target)
    assignment = load(artifacts / "input.json")
    items = assignment.get("items") or ([assignment["selected"]] if assignment.get("selected") else [])
    result = load(artifacts / "result.json")
    outcome = load(folder / "outcome.json")
    runtime = load(folder / "runtime.json")
    publication = load(artifacts / "publication.json")
    confirmed = publication.get("status") == "confirmed" and result.get("claim_released") is True and not result.get("needs_recovery")
    archived = {row.get("command", {}).get("target") for row in publication.get("arguments", {}).get("operations", [])
                if row.get("command", {}).get("op") == "archive_object"} if confirmed else set()
    tasks = [item["address"] for item in items]
    landed = [address for address in tasks if address in archived]
    now = datetime.now(timezone.utc).isoformat()
    try:
        stamp = datetime.strptime(folder.name[:19], "%Y-%m-%d_%H-%M-%S").astimezone().isoformat()
    except ValueError:
        stamp = now
    started = old.get("started_at") or stamp
    ended = now if finished else old.get("ended_at")
    elapsed = outcome.get("duration_s")
    if not isinstance(elapsed, (int, float)):
        elapsed = max(0, (datetime.fromisoformat(ended or now) - datetime.fromisoformat(started)).total_seconds())
    checked = state.get("checked") or {}
    compiler = checked.get("compilerFailure") or {}
    error = outcome.get("error") or {}
    first = old.get("first_error") or next((row.get("message") for row in compiler.get("diagnostics", []) if row.get("message")), None)
    prior_checks = [*state.get("fullCheckHistory", []), *state.get("redFullChecks", {}).values(), *state.get("branchChecks", [])]
    first = first or next((check.get("error") for check in prior_checks if check and check.get("error")), None)
    first = first or checked.get("error") or error.get("message") or (result.get("reason") if result.get("status") == "blocked" else None)
    cloud = []
    for file in artifacts.glob("checks/**/gate-metadata.json"):
        value = load(file)
        if value:
            cloud.append({"attempt": str(file.parent.relative_to(artifacts)),
                          **{key: value[key] for key in ("operation_id", "operations", "phases", "provider") if key in value}})
    code = "TIMEOUT" if error.get("code") == "E_DEADLINE" else result.get("reason_code") or state.get("pending")
    value = {"schema": 1, "source": "lander", "run_id": folder.name, "engine": runtime.get("engine"),
             "workspace": config["workspace"], "server": config["url"],
             "selected": assignment.get("selected", {}).get("address"), "item_revisions": result.get("item_revisions", {}),
             "repository": state.get("repository"), "tasks": tasks, "batch_size": len(tasks),
             "landed_tasks": landed, "landed_count": len(landed), "failed_tasks": state.get("failed", {}),
             "failed_task": next(iter(state.get("failed", {})), None),
             "minutes": round(elapsed / 60, 2), "started_at": started, "ended_at": ended,
             "reason_code": code, "publication_confirmed": confirmed, "first_error": first,
             "compiler_failure": compiler or None, "cloud": cloud, "delivery": {"head": state.get("landed")},
             "candidate": state.get("checkpoint"), "merge_order": state.get("mergeOrder", []),
             "batch_interaction": state.get("batchInteraction"),
             "updated_at": now}
    temporary = target.with_name(target.name + "." + str(os.getpid()) + ".tmp")
    try:
        with temporary.open("x") as output:
            os.chmod(temporary, 0o600)
            json.dump(value, output, ensure_ascii=False)
            output.write("\n")
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--run", required=True)
    parser.add_argument("--finished", action="store_true")
    args = parser.parse_args()
    record_history(load(Path(args.config)), Path(args.run), args.finished)
