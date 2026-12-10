"""Call the configured host MCP command without reading its credentials."""
import atexit
import json
import os
import selectors
import signal
import subprocess
import sys
import time

from joppa_reads import Maintenance, RPCError, is_maintenance
from joppa_budget import remaining


def validate_command(command):
    if not isinstance(command, list) or not command or any(
            not isinstance(part, str) or not part.strip() or "\x00" in part for part in command):
        raise ValueError("mcp_command must contain an executable and its arguments")
    return command


def install_sigterm_exit():
    """Let CLI shutdown run the registered MCP cleanup handlers."""
    signal.signal(signal.SIGTERM, lambda number, frame: sys.exit(128 + number))


def group_alive(pgid):
    try:
        rows = subprocess.check_output(["ps", "-axo", "pgid=,stat="], text=True, timeout=2)
    except (OSError, subprocess.SubprocessError):
        return True
    return any(int(fields[0]) == pgid and not fields[1].startswith("Z")
               for row in rows.splitlines() if len(fields := row.split()) == 2)


class StdioRPC:
    def __init__(self, command):
        self.process = subprocess.Popen(validate_command(command), stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, start_new_session=True)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.process.stdout, selectors.EVENT_READ)
        self.buffer = b""
        self.sequence = 0
        self.expired = set()
        self.closed = False
        atexit.register(self.close)

    def request(self, method, params, notification=False):
        deadline = time.monotonic() + remaining()
        self.sequence += 1
        request = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            request["id"] = self.sequence
        try:
            self.process.stdin.write((json.dumps(request) + "\n").encode())
            self.process.stdin.flush()
        except (BrokenPipeError, OSError):
            raise ValueError("Joppa MCP command disconnected") from None
        if notification:
            return None
        while True:
            while b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    message = json.loads(line)
                except (ValueError, UnicodeError):
                    raise ValueError("Joppa MCP command returned invalid JSON") from None
                if not isinstance(message, dict):
                    raise ValueError("Joppa MCP command returned an invalid response")
                response_id = message.get("id")
                if "method" not in message and type(response_id) is int and response_id in self.expired:
                    self.expired.remove(response_id)
                    continue
                if "method" not in message and response_id != self.sequence:
                    raise ValueError("Joppa returned a different MCP response "
                                     f"(expected {self.sequence}, received {response_id!r})")
                if message.get("id") == self.sequence and "method" not in message:
                    if is_maintenance(message.get("error")):
                        raise Maintenance("Joppa is in maintenance")
                    if "error" in message or "result" not in message:
                        raise RPCError("Joppa rejected the MCP operation", message.get("error"))
                    return message["result"]
                if "method" in message and "id" in message:
                    reply = {"jsonrpc": "2.0", "id": message["id"]}
                    if message["method"] == "ping":
                        reply["result"] = {}
                    else:
                        reply["error"] = {"code": -32601, "message": "Client method is not supported"}
                    self.process.stdin.write((json.dumps(reply) + "\n").encode())
                    self.process.stdin.flush()
            left = deadline - time.monotonic()
            if left <= 0 or not self.selector.select(left):
                self.expired.add(self.sequence)
                raise ValueError("Joppa MCP command timed out")
            part = os.read(self.process.stdout.fileno(), 65536)
            if not part:
                raise ValueError("Joppa MCP command disconnected")
            self.buffer += part
            if len(self.buffer) > 8 * 1024 * 1024:
                raise ValueError("Joppa response exceeds 8 MiB")

    def close(self):
        if self.closed:
            return
        self.closed = True
        # Keep the leader unreaped until all signals finish, so its PID cannot be reused.
        for action in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(self.process.pid, action)
            except (ProcessLookupError, PermissionError):
                break
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                if not group_alive(self.process.pid):
                    break
                time.sleep(0.1)
            else:
                continue
            break
        self.process.wait(timeout=2)
        self.selector.close()
        try:
            self.process.stdin.close()
        except OSError:
            pass
        self.process.stdout.close()
