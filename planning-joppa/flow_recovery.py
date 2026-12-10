"""Observe an external claim release without sending a tracker write."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "planning"))
from common import read, require
from mcp import Joppa
import planning_claims as claims


def observe_release(api, config, target, apply=True):
    if claims.current_owned(api, config["workspace"], target):
        return None
    proof = {"method": "observed_no_owned_claims", "run": claims.run_id(target),
             "observed_at": datetime.now(timezone.utc).isoformat()}
    if apply:
        file = target / "result.json"
        try:
            prior = read(file)
        except (OSError, ValueError):
            prior = {}
        if not isinstance(prior, dict):
            prior = {}
        value = {**prior, "status": prior.get("status", "blocked"),
                 "reason": prior.get("reason", "This finished run no longer owns its claim."),
                 "claim_released": True, "needs_recovery": False, "release_pending": False, "claim_resolution": proof,
                 "acceptance_verified": False}
        temporary = file.with_name(file.name + ".recovery-" + str(os.getpid()))
        try:
            with temporary.open("x") as output:
                os.chmod(temporary, 0o600)
                json.dump(value, output)
                output.write("\n")
            temporary.replace(file)
        finally:
            temporary.unlink(missing_ok=True)
    return proof


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--run", required=True, help="The finished detached launch folder")
    parser.add_argument("--apply", action="store_true", help="Update local result.json after the read-only check")
    args = parser.parse_args()
    config, folder = read(Path(args.config)), Path(args.run).resolve()
    root = Path(config["runs_folder"]).resolve()
    require(folder.parent == root, "Recovery run is outside runs_folder")
    launch = read(folder / "launch.json")
    pid = launch.get("worker", {}).get("pid")
    if type(pid) is int and pid > 0:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            pass
        else:
            raise ValueError("The detached worker PID is still alive")
    native = Path(launch["medullaRun"]).resolve()
    require(native.parent == root, "Medulla run is outside runs_folder")
    api = Joppa(config["url"], config.get("token_file"), config.get("mcp_command"))
    try:
        proof = observe_release(api, config, native / "artifacts", apply=args.apply)
        require(proof, "Joppa still shows this run's claim; no local change")
        print(json.dumps({"resolved": args.apply, "tracker_writes": 0, **proof}))
    finally:
        if api.stdio:
            api.stdio.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("flow recovery: " + str(error), file=sys.stderr)
        sys.exit(2)
