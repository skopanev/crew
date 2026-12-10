"""Final assistant deliveries from the four structured CLI event formats.

Tool output and incomplete streaming deltas cannot supply a planning result.
"""
import json
import os
from pathlib import Path
import re

from common import require


def _trailing_object(message, starts):
    decoder = json.JSONDecoder()
    for start in reversed(starts):
        try:
            result, end = decoder.raw_decode(message, start)
        except json.JSONDecodeError:
            continue
        if not isinstance(result, dict) or end != len(message):
            continue
        prefix = re.sub(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}", "", message[:start])
        # Only identifier placeholders in inline code can precede a recovered result.
        # JSON literals, broken containers and earlier JSON results remain errors.
        prefix = re.sub(r"`\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}`",
                        lambda match: match[0] if match[1] in ("true", "false", "null") else "", prefix)
        if not re.search(r"[{}\[\]]", prefix):
            return result, end
    return None


def final_response(events, harness):
    if harness == "codex":
        messages = [e["item"].get("text", "") for e in events
                    if e.get("type") == "item.completed" and e.get("item", {}).get("type") == "agent_message"]
        require(messages, "no completed Codex response")
        message = messages[-1]
    elif harness == "claude-code":
        results = [e for e in events if e.get("type") == "result"]
        require(results and not results[-1].get("is_error"), "no successful Claude result")
        message = results[-1].get("result", "")
        if isinstance(message, dict):
            message = message.get("output", "")
    elif harness == "agy":
        results = [e.get("result", {}) for e in events if e.get("event") == "result"]
        require(results and results[-1].get("status") == "SUCCESS", "no successful Gemini result")
        message = results[-1].get("response", "")
    elif harness == "opencode":
        require(not any(e.get("type") == "error" for e in events), "OpenCode reported an error")
        parts = [e.get("part", {}) for e in events if e.get("type") == "text"]
        require(parts, "no OpenCode assistant text")
        key = parts[-1].get("messageID")
        # Group final assistant message parts; preceding tool/intermediate turns
        # cannot be mistaken for the final JSON delivery.
        message = "".join(p.get("text", "") for p in parts if p.get("messageID") == key) if key else parts[-1].get("text", "")
    else:
        raise ValueError(f"unsupported planning harness: {harness}")
    require(isinstance(message, str) and message.strip(),
            "empty assistant delivery; emit final JSON after tool reads")
    message = message.strip()
    if message.startswith("```json\n") and message.endswith("```"):
        message = message[8:-3].strip()
    # Read only the final delivery. Reject broken containers and multiple results.
    # Shell placeholders in prose are not JSON containers. Keep JSON text unchanged.
    tokens = list(re.finditer(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}|[{}\[\]]", message))
    starts = [token.start() for token in tokens if token.group() in ("{", "[")]
    require(starts, "agent response contains no JSON object")
    start = min(starts)
    require(not any(token.group() in ("}", "]") for token in tokens if token.start() < start),
            "agent response contains a broken JSON container")
    try:
        result, end = json.JSONDecoder().raw_decode(message, start)
    except json.JSONDecodeError:
        recovered = _trailing_object(message, starts)
        if recovered is None:
            raise
        result, end = recovered
    require(not any(token.group() in "{}[]" for token in tokens if token.start() >= end),
            "agent response contains more than one JSON result; put all fields inside one root JSON object")
    require(isinstance(result, dict), "agent response must be one JSON object")
    return result


def body_result():
    require(os.environ.get("MEDULLA_BODY_RC") == "0", "agent did not complete successfully")
    events = []
    for line in Path(os.environ["MEDULLA_ATTEMPT_LOG"]).read_text().splitlines():
        if line.startswith("[out] "):
            line = line[6:]
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    result = final_response(events, os.environ["MEDULLA_HARNESS"])
    return result, events
