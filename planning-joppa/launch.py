"""Launch one configured Joppa workflow."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "planning"))
from common import require
HANDOFF_CHANGED = 75


def main():
    parser = argparse.ArgumentParser(description="Run one configured Joppa workflow.")
    parser.add_argument("--config", required=True)
    scope = parser.add_mutually_exclusive_group(required=True)
    scope.add_argument("--ac-id", "--item-id", dest="ac_id", help="selected object address or criterion ID")
    parser.add_argument("--dry-run", action="store_true", help="validate the config and show the command without MCP, agents or writes")
    args = parser.parse_args()
    path = Path(args.config).expanduser().resolve()
    raw = path.read_bytes()
    # The dispatcher validated these exact bytes. A file edited after its selection is refused before any claim.
    handoff = os.environ.get("PLANNING_JOPPA_HANDOFF_DIGEST")
    if handoff is not None and hashlib.sha256(raw).hexdigest() != handoff:
        print("planning-joppa: planner config changed after the dispatcher selected this pass; "
              "no claim was made, the next check reloads it", file=sys.stderr)
        return HANDOFF_CHANGED
    require(json.loads(raw).get("workflow"), "config.workflow is required")
    from flow_launch import launch
    return launch(path, raw, args.ac_id, args.dry_run)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, KeyError) as error:
        print(f"planning-joppa: {error}", file=sys.stderr)
        sys.exit(2)
