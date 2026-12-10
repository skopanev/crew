"""Hold criteria for planning with the generic data.assignee field of each AC."""
from pathlib import Path
import hashlib
import os
import re
import socket
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "planning"))
from common import read, require
from flow_batch import field
import context_reads

PREFIX = "crew-planning:"
MAX_BATCH = 100
# A failed release needs one claim release and one critic note per criterion in a single batch.
# The cap applies to new claims. An older claim of up to MAX_BATCH // 2 criteria still releases without notes.
RELEASE_OPERATIONS = 2
MAX_CLAIMED_CRITERIA = MAX_BATCH // RELEASE_OPERATIONS
KEEP = object()
# A Joppa identifier is ASCII [-_.A-Za-z0-9] of at most 120 bytes. note() appends "-" and 12 hex characters.
NOTE_ID = re.compile(r"[-_.A-Za-z0-9]+")
NOTE_ID_BASE = 120 - 13
NOTE_TEXT = 1000


class ClaimRefused(ValueError):
    def __init__(self, address):
        self.address = address
        super().__init__(f"Requirement already has an active planning run on {address}")


def run_id(target):
    """The run folder name of an artifacts folder."""
    return Path(target).resolve().parent.name


def marker(target):
    """One value per host and run: crew-planning:<host>:<run_id>."""
    return f"{PREFIX}{socket.gethostname()}:{run_id(target)}"


def address_of(command):
    return command.get("ac") or command.get("target") or command["kind"] + ":" + command["id"]


def assignee_of(object):
    return ((object.get("document") or object).get("data") or {}).get("assignee")


def save_command(object, assignee, reason, stage=KEEP):
    """A partial save at the read revision. Joppa merges data and keeps the parent and relations.
    Change data.assignee and stage only when the caller supplies them."""
    data = {}
    if assignee is not KEEP:
        data["assignee"] = assignee or None
    if stage is not KEEP:
        data["stage"] = stage
    return {"op": "save_object", "kind": object["kind"], "id": object["address"].split(":", 1)[1],
            "revision": object["current_revision"], "data": data, "reason": reason}


def note(target, notes):
    """A native Joppa note on one released AC. It adds no revision.
    A digest of the full target address makes the id unique for each AC."""
    suffix = hashlib.sha256(target.encode()).hexdigest()[:12]
    return {"op": "note", "target": target, "id": f"{notes['id']}-{suffix}", "text": notes["text"]}


def note_problem(notes):
    """None for a usable {"id", "text"} note, else the reason to release without notes."""
    if not isinstance(notes, dict):
        return "invalid note"
    if "dropped" in notes:
        return str(notes["dropped"])[:200] or "invalid note"
    valid = (set(notes) == {"id", "text"} and isinstance(notes["id"], str) and isinstance(notes["text"], str)
             and NOTE_ID.fullmatch(notes["id"]) is not None and len(notes["id"]) <= NOTE_ID_BASE
             and 0 < len(notes["text"]) <= NOTE_TEXT)
    return None if valid else "invalid note"


def claim_operations(assignment, criteria, assignee):
    """One save per AC at the revision read for this plan. A stale write refuses the batch."""
    objects = assignment["joppa"]["objects"]
    require(len(criteria) <= MAX_CLAIMED_CRITERIA,
            f"Requirement has {len(criteria)} criteria; a failed release needs {RELEASE_OPERATIONS} operations per "
            f"criterion in one batch of at most {MAX_BATCH}, so claim at most {MAX_CLAIMED_CRITERIA}; no claim was sent")
    operations = []
    for item in criteria:
        object = objects[item["id"]]
        require(object["current_revision"] == item["revision"], f"criterion changed before its claim: {item['id']}")
        if assignee_of(object) is not None:
            raise ClaimRefused(item["id"])
        operations.append({"command": save_command(object, assignee, "Take this criterion for Crew planning.")})
    return operations


def selection_receipt(api, config):
    """Adopt a dispatcher receipt only after Joppa confirms this run's holder and revisions."""
    source = os.environ.get("PLANNING_JOPPA_CLAIM")
    if not source:
        return None
    target = Path(os.environ["MEDULLA_RUN_DIR"]) / "artifacts"
    receipt = read(Path(source))
    require(receipt.get("server") == config["url"] and receipt["arguments"]["workspace"] == config["workspace"],
            "Selection claim workspace or server differs")
    owners = {owner for owner, _ in claimed(receipt).values()}
    require(len(owners) == 1 and next(iter(owners)).endswith(":" + run_id(target)), "Selection claim run differs")
    from common import write
    target.mkdir(parents=True, exist_ok=True)
    if (target / "claim.json").exists():
        require(read(target / "claim.json") == receipt, "Selection claim receipt differs")
    else:
        write(target / "claim.json", receipt)
    owned(api, config["workspace"], receipt)
    return receipt


def acquire(api, config, target, items):
    """Use the selected native claim, or claim a directly launched flow."""
    file = target / "claim.json"
    if os.environ.get("PLANNING_JOPPA_CLAIM"):
        receipt = read(file)
        require(claimed_revisions(receipt) == {item["address"]: item["current_revision"] for item in items},
                "Selected claim members or revisions differ")
        owned(api, config["workspace"], receipt)
        return receipt
    import publication
    rows = claim_operations({"joppa": {"objects": {item["address"]: item for item in items}}},
        [{"id": item["address"], "revision": item["current_revision"]} for item in items], marker(target))
    publication.mutate(api, file, "joppa_batch", {"workspace": config["workspace"], "operations": rows})
    receipt = read(file)
    owned(api, config["workspace"], receipt)
    return receipt


def require_fenced(operations):
    """Each note needs an earlier revision-checked save of the same target in the same batch."""
    saved = set()
    for operation in operations:
        command = operation["command"]
        if command["op"] == "save_object" and command.get("revision") and command.get("id"):
            saved.add(command["kind"] + ":" + command["id"])
        elif command["op"] == "note":
            require(command["target"] in saved,
                    f"{command['op']} {command['target']} needs an earlier save in its batch")
    return operations


def claimed_revisions(receipt):
    """The revision this run wrote: the saved object revision, or the read revision plus one."""
    results = receipt["result"].get("results", [receipt["result"]])
    revisions = {}
    for (address, (_, command)), result in zip(claimed(receipt).items(), results):
        saved = (result.get("object") or {}).get("revision") if isinstance(result, dict) else None
        revisions[address] = saved if type(saved) is int else command["revision"] + 1
    return revisions


def claimed(receipt):
    """Return {address: (assignee, claim command)} for a confirmed claim receipt."""
    require(receipt["status"] == "confirmed", "planning claim was not confirmed")
    args = receipt["arguments"]
    commands = [args["command"]] if "command" in args else [item["command"] for item in args["operations"]]
    results = receipt["result"].get("results", [receipt["result"]])
    require(len(results) == len(commands), "planning claim response is incomplete; inspect claim.json")
    result = {}
    for command in commands:
        assignee = (command.get("data") or {}).get("assignee")
        require(command.get("op") == "save_object" and isinstance(assignee, str) and assignee.startswith(PREFIX),
                "planning claim receipt has no Crew planning assignee; inspect claim.json")
        result[address_of(command)] = (assignee, command)
    return result


def owned(api, workspace, receipt):
    """Read each AC again. Require this run's exact assignee and the exact revision it wrote last."""
    revisions = {**claimed_revisions(receipt), **receipt.get("revisions", {})}
    result = {}
    for address, (assignee, _) in claimed(receipt).items():
        value = context_reads.object_read(api, workspace, address)
        require(assignee_of(value) == assignee, f"this run does not hold the planning claim {address}")
        revision = value.get("current_revision", value.get("revision"))
        require(revision == revisions[address],
                f"criterion {address} changed after this run claimed it: revision {revision}, "
                f"expected {revisions[address]}")
        result[address] = assignee
    return result


def current_assignees(api, workspace, addresses):
    """Report the holders after a refused claim. Do not retry."""
    result = {}
    for address in addresses:
        try:
            value = context_reads.object_read(api, workspace, address, optional=True)
            result[address] = assignee_of(value) if value else None
        except Exception as error:
            result[address] = f"unreadable: {error}"
    return result


def current_owned(api, workspace, target):
    """Read this run's current claims from Joppa without a local outcome receipt."""
    from flow_context import object_pages
    owner = marker(target)
    # A receipt identifies the run across host restarts. Its status never proves ownership.
    try:
        arguments = read(target / "claim.json").get("arguments", {})
        require(arguments.get("workspace", workspace) == workspace, "Claim workspace differs")
        commands = [arguments["command"]] if "command" in arguments else \
            [row["command"] for row in arguments.get("operations", [])]
        owners = {command.get("data", {}).get("assignee") for command in commands}
        owners.discard(None)
        require(not owners or len(owners) == 1 and all(isinstance(value, str) and value.startswith(PREFIX)
                and value.endswith(":" + run_id(target)) for value in owners), "Claim run identity differs")
        owner = next(iter(owners), owner)
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        owner = marker(target)
    result = {}
    for page in object_pages(api, workspace, {"parent": "*", "assignee": owner, "fields": ["revision", "data.assignee"],
                                            "status": ["red", "yellow", "orange", "blue", "green"]}):
        for row in page["items"]:
            assignee = field(row, "data.assignee") or row.get("assignee")
            require(assignee == owner and type(row.get("revision")) is int and row["revision"] > 0,
                    "Current claim metadata is incomplete")
            address = row["address"]
            result[address] = {"address": address, "kind": address.split(":", 1)[0],
                               "current_revision": row["revision"],
                               "document": {"present": True, "data": {"assignee": owner}}}
    return result


if __name__ == "__main__":
    from flow_launch import configuration
    from flow_runtime import release
    from mcp import Joppa
    from stdio import install_sigterm_exit
    from flow_batch import members
    import flow_context
    install_sigterm_exit()
    api, config, folder = None, None, Path(sys.argv[3]).resolve()
    try:
        config = configuration(Path(sys.argv[2]), input_index=int(os.environ.get("PLANNING_JOPPA_INPUT", "0")))
        if sys.argv[1] == "release":
            release(config, folder, "Selected worker did not start", True)
            require(not read(folder / "artifacts/result.json").get("needs_recovery"), "Selection claim needs recovery")
        else:
            require(sys.argv[1] == "acquire", "Use acquire or release")
            api = Joppa(config["url"], config.get("token_file"), config.get("mcp_command"))
            lean = {key: value for key, value in config.items() if key not in ("context", "references", "children", "related")}
            assignment = flow_context.load(api, lean, sys.argv[4])
            require(not assignment.get("skip_reason"), assignment.get("skip_reason", "Selection refused"))
            revision = int(sys.argv[5])
            require(not revision or assignment["selected"]["current_revision"] == revision, "Selected revision changed before claim")
            target = folder / "artifacts"
            target.mkdir(parents=True, exist_ok=True)
            acquire(api, config, target, members(assignment))
    except Exception as error:
        if config and (folder / "artifacts/claim.json").exists():
            release(config, folder, "Selection claim failed: " + str(error), True)
        print("planning-joppa: " + str(error), file=sys.stderr)
        sys.exit(2)
    finally:
        if api and api.stdio:
            api.stdio.close()
