"""Release a configured flow claim after its Medulla process has stopped."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

from common import read, write
from stdio import group_alive
from mcp import Joppa
import flow_publication
from flow_recovery import observe_release
from joppa_reads import Maintenance
from run_history import record_history

STOP_SECONDS = 10
RELEASE_SECONDS = 30
# A Joppa deploy or outage can outlast one release attempt. A claim that waits for the release does not hold the panel.
RELEASE_RETRY_DELAYS = (5, 15, 30, 60, 120, 180, 240, 300)


def timeout_diagnosis(folder):
    """Use the final engine outcome, not the last successful node message."""
    try:
        outcome = read(folder / "outcome.json")
    except (OSError, ValueError):
        return None
    if not isinstance(outcome, dict):
        return None
    error = outcome.get("error") if isinstance(outcome.get("error"), dict) else {}
    if error.get("code") != "E_DEADLINE" and outcome.get("outcome") != "timed_out":
        return None
    return {"status": "blocked", "reason_code": "TIMEOUT", "error": error,
            "reason": error.get("message") or "The configured workflow exceeded its time limit"}


def transient(error):
    """Joppa is unreachable or in maintenance: the release can be sent again after a wait."""
    if isinstance(error, (Maintenance, TimeoutError)):
        return True
    text = str(error)
    return "transport failed" in text or "disconnected" in text or "timed out" in text


def release_once(config, target, reason):
    """One guarded release attempt. Receipt safety is re-checked inside on every attempt."""
    def timeout(number, frame):
        raise TimeoutError("Flow claim release exceeded its 30 s budget")
    previous = signal.signal(signal.SIGALRM, timeout)
    signal.alarm(RELEASE_SECONDS)
    try:
        api = Joppa(config["url"], config.get("token_file"), config.get("mcp_command"))
        try:
            if not observe_release(api, config, target):
                flow_publication.fail(api, config, target, reason)
        finally:
            if api.stdio:
                api.stdio.close()
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def release(config, folder, reason, stopped):
    target = folder / "artifacts"
    result_file = target / "result.json"
    try:
        if not stopped:
            raise ValueError("Medulla shutdown was not confirmed; claim retained")
        for attempt, delay in enumerate((0, *RELEASE_RETRY_DELAYS)):
            if delay:
                print(f"flow claim release waits {delay} s for Joppa to answer "
                      f"({attempt} of {len(RELEASE_RETRY_DELAYS)})", file=sys.stderr)
                time.sleep(delay)
            try:
                release_once(config, target, reason)
                return
            except Exception as error:
                # A refused or uncertain release never waits. Only an unreachable Joppa does.
                if not transient(error) or attempt == len(RELEASE_RETRY_DELAYS):
                    raise
                write(result_file, {"status": "blocked", "reason": reason, "release_error": str(error),
                      "claim_released": False, "release_pending": True, "acceptance_verified": False})
    except Exception as error:
        write(result_file, {"status": "blocked", "reason": reason, "release_error": str(error),
              "claim_released": False, "needs_recovery": True, "acceptance_verified": False})
        print("flow claim needs recovery: " + str(error), file=sys.stderr)


def cleanup(config, folder, stopped):
    """Call the configured host cleanup after a terminal run and claim resolution."""
    command = config.get("after_run")
    if not command or not stopped:
        return
    try:
        outcome = read(folder / "outcome.json")
        result = read(folder / "artifacts/result.json")
        if not isinstance(outcome, dict) or not isinstance(result, dict):
            return
        if (outcome.get("outcome") not in ("succeeded", "failed") or result.get("needs_recovery") or
                result.get("release_pending") or result.get("claim_released") is not True or
                result.get("retain_failed_delivery") or config.get("retain_failed_delivery")):
            return
        subprocess.run(command, input=json.dumps({"run_dir": str(folder), "config": config,
                       "result": result, "outcome": outcome}), text=True, check=True, timeout=60)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
        print("Flow cleanup retained resources: " + str(error), file=sys.stderr)


def execute(command, env, cwd, config):
    child, folder, timer = None, None, None
    stopped, finished = 0, False
    root = Path(config["runs_folder"]).resolve()
    selected_claim = env.get("PLANNING_JOPPA_CLAIM")

    def send(number):
        if child is not None:
            try:
                os.killpg(child.pid, number)
            except ProcessLookupError:
                pass

    def force():
        send(signal.SIGKILL)

    def stop(number, frame):
        nonlocal stopped, timer
        if stopped:
            return
        stopped = number
        if finished:
            return
        send(signal.SIGTERM)
        timer = threading.Timer(STOP_SECONDS, force)
        timer.daemon = True
        timer.start()

    previous = {number: signal.signal(number, stop) for number in (signal.SIGINT, signal.SIGTERM)}
    try:
        child = subprocess.Popen(command, env=env, cwd=cwd, stdout=subprocess.PIPE,
                                 text=True, start_new_session=True)
        if stopped:
            send(signal.SIGTERM)
        with child.stdout:
            for line in child.stdout:
                if folder is None:
                    candidate = Path(line.strip())
                    if candidate.is_absolute() and candidate.is_dir() and candidate.resolve().parent == root:
                        folder = candidate.resolve()
                        pinned = {}
                        try:
                            pinned = read(Path(env["CREW_CONFIG_SNAPSHOT"]).parent / "runtime.json")
                        except (KeyError, OSError, ValueError):
                            pass
                        write(folder / "runtime.json", {"engine": {"root": env.get("CREW_ENGINE_ROOT"),
                              "version": env.get("CREW_ENGINE_VERSION")}, "workflow_hash": env.get("CREW_WORKFLOW_HASH"),
                              "workflow": pinned.get("workflow") or {"root": env.get("CREW_WORKFLOW_ROOT")}})
                        write(folder / ".retention-owner.json", {"pid": os.getpid(),
                              "config_snapshot": env.get("CREW_CONFIG_SNAPSHOT")})
                print(line, end="", flush=True)
        code = child.wait()
        finished = True
        if code and folder:
            try:
                lines = (folder / "journal.jsonl").read_text().splitlines()
            except OSError:
                lines = []
            for line in lines:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict) and entry.get("signal") == "__failed__" and entry.get("message"):
                    print(f"Configured workflow {entry.get('node', '?')}: {entry['message']}", file=sys.stderr, flush=True)
        if timer:
            timer.cancel()
            timer.join()
        return (128 + stopped) if stopped else code
    finally:
        if timer:
            timer.cancel()
        for number, handler in previous.items():
            signal.signal(number, handler)
        folder = folder or (Path(selected_claim).parent.parent if selected_claim else None)
        if folder:
            if selected_claim and not (folder / "artifacts/claim.json").exists():
                write(folder / "artifacts/claim.json", read(Path(selected_claim)))
            reason = "Configured workflow interrupted" if stopped else "Configured workflow stopped before it confirmed claim release"
            diagnosis = timeout_diagnosis(folder)
            if diagnosis:
                reason = diagnosis["reason"]
            try:
                record_history(config, folder, finished=True)
            except (OSError, ValueError, TypeError) as error:
                print("Workflow history could not be saved before claim release: " + str(error), file=sys.stderr)
            release(config, folder, reason, child is None or child.poll() is not None and not group_alive(child.pid))
            if diagnosis:
                result_file = folder / "artifacts/result.json"
                try:
                    result = read(result_file) if result_file.exists() else {}
                    write(result_file, {**result, **diagnosis})
                except (OSError, ValueError, TypeError) as error:
                    print("Workflow timeout diagnosis could not be saved: " + str(error), file=sys.stderr)
            try:
                record_history(config, folder, finished=True)
            except (OSError, ValueError, TypeError) as error:
                print("Workflow history could not be saved: " + str(error), file=sys.stderr)
            cleanup(config, folder, child is not None and child.poll() is not None and not group_alive(child.pid))
            helper = Path(__file__).resolve().parent.parent / "lane-launcher/run-retention.mjs"
            try:
                janitor = subprocess.Popen(["node", str(helper), "--stdin"], stdin=subprocess.PIPE,
                                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
                janitor.stdin.write(json.dumps(config).encode())
                janitor.stdin.close()
            except OSError as error:
                print("Retention could not finish: " + str(error), file=sys.stderr)
