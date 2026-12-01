"""Release a configured flow claim after its Medulla process has stopped."""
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

STOP_SECONDS = 10
RELEASE_SECONDS = 30
# A Joppa deploy or outage can outlast one release attempt. A claim that waits for the release does not hold the panel.
RELEASE_RETRY_DELAYS = (5, 15, 30, 60, 120, 180, 240, 300)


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


def execute(command, env, cwd, config):
    child, folder, timer = None, None, None
    stopped, forced, finished = 0, False, False
    root = Path(config["runs_folder"]).resolve()
    selected_claim = env.get("PLANNING_JOPPA_CLAIM")

    def send(number):
        if child is not None:
            try:
                os.killpg(child.pid, number)
            except ProcessLookupError:
                pass

    def force():
        nonlocal forced
        forced = True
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
                print(line, end="", flush=True)
        code = child.wait()
        finished = True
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
            release(config, folder, reason, child is None or child.poll() is not None and not forced and not group_alive(child.pid))
