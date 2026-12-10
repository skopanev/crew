"""Persist completed command evidence. Resume only an unchanged candidate and an identical plan."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import time
import test_report


def sha(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def atomic(file, value):
    temporary = file.with_name(file.name + "." + str(os.getpid()) + ".tmp")
    try:
        temporary.write_text(json.dumps(value))
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def timeouts(commands, default):
    values = json.loads(os.environ.get("gate_timeouts") or "[]")
    if not values:
        return [default] * len(commands)
    if not isinstance(values, list) or len(values) != len(commands) or any(type(value) is not int or value < 1 for value in values):
        raise ValueError("gate_timeouts must give one positive timeout for each command")
    return values


def restore(receipt, folder):
    source = os.environ.get("GATE_RESUME_RECEIPT")
    if not source:
        return None
    source = Path(source).resolve()
    old = json.loads(source.read_text())
    if old.get("unchanged") is not True:
        raise ValueError("gate resume candidate changed during its earlier checks")
    if any(old.get(key) != receipt.get(key) for key in ("base", "tree", "commands", "command_timeouts")):
        raise ValueError("gate resume candidate or plan differs")
    prefix = []
    for index, check in enumerate(old.get("checks", [])):
        if check.get("exit_code") != 0 or check.get("timed_out") or check.get("stdout_matches") is not True:
            break
        if index >= len(receipt["commands"]) or check.get("command") != receipt["commands"][index]:
            raise ValueError("gate resume command order differs")
        log = Path(check["log"]).resolve()
        if not log.is_relative_to(source.parent) or sha(log) != check["sha256"]:
            raise ValueError("gate resume log changed or leaves its checkpoint")
        target = folder / f"{index + 1}.log"
        shutil.copy2(log, target)
        prefix.append({**check, "log": str(target), "reused_from": str(source)})
    receipt["checks"] = prefix
    receipt["resumed_from"] = {"receipt": str(source), "sha256": sha(source), "commands": len(prefix)}
    return source.parent


def report_state(folder, config, source):
    if source is None:
        return None
    directory = folder / "test-report"
    directory.mkdir()
    if config:
        old = source / "test-report" / config["path"]
        if old.exists():
            if not old.resolve().is_relative_to(source):
                raise ValueError("gate resume report leaves its checkpoint")
            proof = json.loads((source / "receipt.json").read_text()).get("test_report", {})
            if proof.get("sha256") != sha(old):
                raise ValueError("gate resume report digest changed")
            target = directory / config["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(old, target)
        os.environ["CREW_TEST_REPORT_DIR"] = str(directory)
        return {"settings": config, "directory": directory}
    return None


def persist(receipt, folder, report):
    previous = receipt.get("test_report") or {}
    file = report["directory"] / report["settings"]["path"] if report and "directory" in report else None
    if not (file and file.is_file() and file.resolve().is_relative_to(report["directory"].resolve()) and previous.get("sha256") == sha(file)):
        value = test_report.finish(report, min((check["started_at"] for check in receipt["checks"]), default=time.time()))
        if value is not None:
            receipt["test_report"] = value
    atomic(folder / "receipt.json", receipt)
    target = os.environ.get("GATE_CHECKPOINT_DIR")
    if not target:
        return
    target = Path(target)
    target.mkdir(parents=True, exist_ok=True)
    saved = {**receipt, "checks": []}
    for index, check in enumerate(receipt["checks"]):
        log = Path(check["log"])
        if not log.resolve().is_relative_to(folder.resolve()) or sha(log) != check["sha256"]:
            raise ValueError("gate checkpoint log changed or leaves its run")
        copy = target / f"{index + 1}.log"
        shutil.copy2(log, copy)
        saved["checks"].append({**check, "log": str(copy)})
    if report and "directory" in report:
        source = report["directory"] / report["settings"]["path"]
        if source.is_file() and source.resolve().is_relative_to(report["directory"].resolve()):
            copy = target / "test-report" / report["settings"]["path"]
            copy.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, copy)
    atomic(target / "receipt.json", saved)
