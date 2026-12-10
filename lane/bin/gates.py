#!/usr/bin/env python3
"""Run declared checks and bind receipts to the candidate Git tree."""

import hashlib
import json
import os
from pathlib import Path
import platform
import re
import signal
import shlex
import subprocess
import sys
import tempfile
import time
import uuid

import no_new_red
import test_bindings
import test_report
import test_retry
import gate_resume
from gate_existing import acceptance_check, existing


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def plan():
    commands = json.loads(os.environ.get("gate_commands", "[]"))
    if not isinstance(commands, list) or not commands or any(
        not isinstance(command, str) or not command.strip() for command in commands
    ):
        raise ValueError("no valid gate commands declared by the launcher")
    if os.environ.get("VERIFY_ONLY") == "true":
        tests = json.loads((Path(os.environ["MEDULLA_RUN_DIR"]) / "artifacts/ticket-checks.json").read_text())
        if not isinstance(tests, list) or not tests:
            raise ValueError("verification requires checks in ticket-checks.json")
        root = Path.cwd().resolve()
        paths, checks = [], []
        for test in tests:
            if isinstance(test, dict):
                checks.append(acceptance_check(test))
                continue
            if not isinstance(test, str) or not test.strip():
                raise ValueError("verification requires test paths or acceptance checks")
            path = Path(test)
            if path.is_absolute() or not path.is_file() or not path.resolve().is_relative_to(root):
                raise ValueError(f"test must be an existing file inside this checkout: {test}")
            paths.append("./" + str(path.resolve().relative_to(root)))
        if paths:
            runner = json.loads(os.environ.get("ticket_test_command", "[]"))
            if not isinstance(runner, list) or not runner or any(
                not isinstance(arg, str) or not arg.strip() for arg in runner
            ):
                raise ValueError("verification requires testCommand in dispatcher config")
            checks.insert(0, shlex.join([*runner, *dict.fromkeys(paths)]))
        # Ticket evidence supplements the required repository gates.
        commands += checks
    unique = []
    for command in commands:
        if command not in unique:
            unique.append(command)
    return unique


def identity():
    return {"task": os.environ["ticket_id"],
            "run": str(Path(os.environ["MEDULLA_RUN_DIR"]).resolve()),
            "repository": os.environ["project_dir"],
            "module": os.environ["module_name"],
            "cwd": str(Path.cwd().resolve())}


def unchanged(tree):
    return (git("write-tree") == tree
            and not git("diff", "--name-only")
            and not git("ls-files", "--others", "--exclude-standard"))


def report_green(path, receipt):
    if os.environ.get("NOT_REPRODUCED", "").strip():
        try:
            return "fail" not in no_new_red.load(path, receipt)[1].values()
        except (OSError, ValueError, KeyError, TypeError):
            return False
    return no_new_red.green(path, receipt)


def stop_group(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return True
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        process.poll()
        try:
            os.killpg(process.pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    return False


def run(root):
    # Invalidate the old pass before parsing the new plan or invoking any check.
    current = root / "current.json"
    current.unlink(missing_ok=True)
    test_bindings.invalidate(root)
    commands = plan()
    timeout_text = os.environ.get("gate_timeout_seconds", "900")
    if not re.fullmatch(r"[1-9][0-9]*", timeout_text):
        raise ValueError("gate_timeout_seconds must be a positive integer")
    timeout_seconds = int(timeout_text)
    command_timeouts = gate_resume.timeouts(commands, timeout_seconds)
    who = identity()
    tree, base = git("write-tree"), git("rev-parse", "HEAD")
    if not unchanged(tree):
        raise ValueError("candidate has unstaged or untracked changes")
    # A real Git object identifies the staged candidate without moving HEAD.
    candidate = git("-c", "user.name=lane", "-c", "user.email=lane@local",
                    "commit-tree", tree, "-p", base, "-m", "Lane gate candidate")
    folder = root / uuid.uuid4().hex
    folder.mkdir()
    receipt = {"schema": 1, **who, "tree": tree, "base": base,
               "candidate_sha": candidate, "commands": commands,
               "timeout_seconds": timeout_seconds,
               "command_timeouts": command_timeouts, "execution_finished": False,
               "toolchain": {"python": platform.python_version(),
                             "platform": platform.platform(),
                             "git": git("--version"),
                             "bash": subprocess.check_output(
                                 ["bash", "--version"], text=True).splitlines()[0]},
               "checks": [], "passed": False}
    # Opt-in: commands write the configured JUnit report into a fresh folder.
    source = gate_resume.restore(receipt, folder)
    report_state = gate_resume.report_state(folder, test_report.config(), source) if source else test_report.begin(folder)
    gate_resume.persist(receipt, folder, report_state)
    active = None
    def interrupted(signum, _frame):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        if active is not None:
            receipt["termination_confirmed"] = stop_group(active)
        else:
            receipt["termination_confirmed"] = True
        test_retry.stop()
        receipt["interrupted"] = True
        receipt["unchanged"] = unchanged(tree) and git("rev-parse", "HEAD") == base
        gate_resume.persist(receipt, folder, report_state)
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    for index, command in enumerate(commands):
        if index < len(receipt["checks"]):
            print(f"gate {index + 1}: reused confirmed command from {source}", file=sys.stderr)
            continue
        log = folder / f"{index + 1}.log"
        started = time.time()
        timed_out, terminated = False, None
        structured = isinstance(command, dict)
        stdout_matches = True
        argv = command["argv"] if structured else ["bash", "-euo", "pipefail", "-c", command]
        with log.open("xb") as output, tempfile.TemporaryFile() as errors:
            process = subprocess.Popen(argv,
                                       env={**os.environ, "GIT_LITERAL_PATHSPECS": "1"} if structured else None,
                                       stdout=output, stderr=errors if structured else subprocess.STDOUT,
                                       start_new_session=True)
            active = process
            try:
                rc = process.wait(timeout=command_timeouts[index])
            except subprocess.TimeoutExpired:
                active = None
                terminated = stop_group(process)
                process.wait()
                timed_out, rc = True, 124
            finally:
                active = None
            if structured:
                output.flush()
                if "stdout" in command:
                    stdout_matches = log.read_bytes() == command["stdout"].encode("utf-8")
                errors.seek(0)
                output.write(errors.read())
        receipt["checks"].append({"command": command, "cwd": who["cwd"],
                                  "exit_code": rc, "timed_out": timed_out,
                                  "timeout_seconds": command_timeouts[index],
                                  "termination_confirmed": terminated and process.returncode not in (125, -9),
                                  "stdout_matches": stdout_matches,
                                  "started_at": started, "finished_at": time.time(),
                                  "log": str(log), "sha256": digest(log)})
        receipt["unchanged"] = unchanged(tree) and git("rev-parse", "HEAD") == base
        gate_resume.persist(receipt, folder, report_state)
        print(f"gate {index + 1}: rc={rc} stdout_matches={stdout_matches} log={log}", file=sys.stderr)
        if rc != 0 or not stdout_matches:
            break
    # no_new_red reads this flag for a receipt whose last test command failed.
    receipt["unchanged"] = unchanged(tree) and git("rev-parse", "HEAD") == base
    recovery = test_retry.run(folder / "receipt.json", receipt)
    if recovery is not None:
        receipt["not_reproduced"] = recovery
    recovered = test_retry.verify(folder / "receipt.json", receipt)
    receipt["passed"] = (len(receipt["checks"]) == len(commands) and receipt["unchanged"]
                         and (recovered or all(c["exit_code"] == 0 and c["stdout_matches"] for c in receipt["checks"]))
                         and (recovered or report_green(folder / "receipt.json", receipt)))
    receipt["execution_finished"] = True
    path = folder / "receipt.json"
    gate_resume.persist(receipt, folder, report_state)
    print(path)
    if not receipt["passed"]:
        raise ValueError(f"checks failed or changed the candidate; receipt: {path}")
    # Bind the test names to this receipt before it becomes current. A refusal leaves no current receipt.
    test_bindings.bind(root, path)
    temporary = root / "current.tmp"
    temporary.write_text(json.dumps({"receipt": str(path), "sha256": digest(path)}))
    temporary.replace(current)


def verify(root):
    # Without a passing receipt, an opted-in Lander push may present a checked no-new-red proof.
    pointer, proof = no_new_red.pointer(root, test_report.config())
    path = Path(pointer["receipt"]).resolve()
    if not path.is_relative_to(root.resolve()) or digest(path) != pointer["sha256"]:
        raise ValueError("gate receipt is outside this run or has changed")
    receipt = json.loads(path.read_text())
    recovered = test_retry.verify(path, receipt)
    if not (proof or receipt["passed"] and (recovered or report_green(path, receipt))) or receipt["commands"] != plan():
        raise ValueError("no passing receipt for the declared gate plan")
    if any(receipt.get(key) != value for key, value in identity().items()):
        raise ValueError("gate receipt belongs to another task, run, or repository scope")
    if not unchanged(receipt["tree"]):
        raise ValueError("candidate changed after gate execution")
    head = git("rev-parse", "HEAD")
    if head != receipt["base"] and (
        git("show", "-s", "--format=%P", "HEAD") != receipt["base"]
        or git("rev-parse", "HEAD^{tree}") != receipt["tree"]
    ):
        raise ValueError("candidate history changed after gate execution")
    if git("rev-parse", receipt["candidate_sha"] + "^{tree}") != receipt["tree"]:
        raise ValueError("candidate SHA does not identify the checked tree")
    if len(receipt["checks"]) != len(receipt["commands"]):
        raise ValueError("missing gate results")
    for command, check in zip(receipt["commands"], receipt["checks"]):
        log = Path(check["log"]).resolve()
        if (check["command"] != command or check["exit_code"] not in ((0, 1) if (proof or recovered) and check is receipt["checks"][-1] else (0,))
                or (isinstance(command, dict) and check.get("stdout_matches") is not True)
                or not log.is_relative_to(path.parent) or digest(log) != check["sha256"]):
            raise ValueError("gate result or log does not match the receipt")
    print(path)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("run", "verify", "bindings", "existing"):
        raise ValueError("usage: gates.py run|verify|bindings|existing")
    root = Path(os.environ["MEDULLA_RUN_DIR"]).resolve() / "artifacts/gates"
    root.mkdir(parents=True, exist_ok=True)
    # bindings reads the receipt that run wrote. It never runs a check again.
    {"run": run, "verify": verify, "bindings": test_bindings.bind, "existing": existing}[sys.argv[1]](root)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"gate refused: {error}", file=sys.stderr)
        sys.exit(1)
