"""Share the remaining Medulla process budget across MCP calls and retries."""
import os
import time

from joppa_reads import MCPError


def process_deadline():
    value = os.environ.get("MEDULLA_TIMEOUT_S")
    if not value:
        return float("inf")
    try:
        seconds = float(value)
    except ValueError:
        raise MCPError("MEDULLA_TIMEOUT_S must be a positive number") from None
    if not 0 < seconds < float("inf"):
        raise MCPError("MEDULLA_TIMEOUT_S must be a positive number")
    return time.monotonic() + max(0, seconds - 5)


DEADLINE = process_deadline()


def remaining(cap=120):
    seconds = min(cap, DEADLINE - time.monotonic())
    if seconds <= 0:
        raise MCPError("JOPPA_BUDGET_EXHAUSTED: no MCP time remains before the Medulla deadline")
    return seconds


def pause(seconds):
    remaining(seconds + 1)
    if DEADLINE - time.monotonic() <= seconds:
        raise MCPError("JOPPA_BUDGET_EXHAUSTED: no time remains for an MCP retry")
    time.sleep(seconds)
