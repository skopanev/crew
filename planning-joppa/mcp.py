"""Authenticated MCP calls for the separate Joppa planner."""
import json
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


from joppa_reads import DETAIL_FIELDS, MCPError, Maintenance, RPCError, Rejected, complete_object, detail_read, is_maintenance, maintenance_retry, normalize_detail, transient_read_error
from joppa_budget import pause, remaining


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, url):
        return None


class Joppa:
    def __init__(self, url, token_file=None, mcp_command=None):
        parsed = urlsplit(url)
        local = parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost", "::1")
        if not (parsed.scheme == "https" or local) or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise MCPError("Joppa needs HTTPS or loopback HTTP, without URL credentials")
        self.url, self.stdio, self.token, self.mcp_command = url, None, "", mcp_command
        if mcp_command is None:
            self.token = Path(token_file).expanduser().read_text().strip()
        if mcp_command is None and not self.token:
            raise MCPError("Joppa token file is empty")
        self.opener = build_opener(NoRedirect)
        self.sequence, self.session = 0, None
        self._retry("initialize", self._connect, reconnect=False)

    def _connect(self):
        if self.stdio:
            self.stdio.close()
            self.stdio = None
        remaining()
        self.session = None
        if self.mcp_command is not None:
            from stdio import StdioRPC
            self.stdio = StdioRPC(self.mcp_command)
        result = self.rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "contract_revision": 1,
                          "clientInfo": {"name": "crew-planning-joppa", "version": "1"}})
        self.protocol = result.get("protocolVersion", "2025-03-26")
        self.rpc("notifications/initialized", {}, notification=True)

    @maintenance_retry
    def rpc(self, method, params, notification=False):
        if self.stdio:
            return self.stdio.request(method, params, notification)
        self.sequence += 1
        payload = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            payload["id"] = self.sequence
        headers = {"Authorization": "Bearer " + self.token, "Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream"}
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        if hasattr(self, "protocol"):
            headers["MCP-Protocol-Version"] = self.protocol
        request = Request(self.url, data=json.dumps(payload).encode(), headers=headers)
        try:
            with self.opener.open(request, timeout=remaining(30)) as response:
                self.session = response.headers.get("Mcp-Session-Id", self.session)
                raw = response.read(8 * 1024 * 1024 + 1)
                content_type = response.headers.get("Content-Type", "")
            if len(raw) > 8 * 1024 * 1024:
                raise MCPError("Joppa response exceeds 8 MiB")
            if notification:
                return None
            if "text/event-stream" in content_type:
                messages = [json.loads("\n".join(line[5:].lstrip() for line in event.splitlines()
                            if line.startswith("data:"))) for event in raw.decode().replace("\r\n", "\n").split("\n\n")
                            if any(line.startswith("data:") for line in event.splitlines())]
                message = next((item for item in messages if isinstance(item, dict) and item.get("id") == self.sequence), None)
            else:
                message = json.loads(raw)
        except HTTPError as error:
            busy = error.code == 503 and error.headers and error.headers.get("Retry-After")
            raise (Maintenance if busy else MCPError)(f"Joppa MCP HTTP {error.code}") from None
        except (URLError, TimeoutError, OSError, UnicodeError, json.JSONDecodeError):
            raise MCPError("Joppa MCP transport failed") from None
        if not isinstance(message, dict) or message.get("id") != self.sequence:
            raise MCPError("Joppa returned a different MCP response")
        if "error" in message or "result" not in message:
            if is_maintenance(message.get("error")):
                raise Maintenance("Joppa is in maintenance")
            raise RPCError("Joppa rejected the MCP operation", message.get("error"))
        return message["result"]

    def tools(self):
        return self._read("tools/list", lambda: self.rpc("tools/list", {})).get("tools", [])

    def call(self, name, arguments):
        args = dict(arguments)
        if name == "joppa_objects" and detail_read(args):
            # A sparse default detail omits comments, files and references. Name the fields.
            args["fields"] = list(DETAIL_FIELDS)
        result = self.raw_call(name, args)
        if name == "joppa_objects" and args.get("address") and "," not in args["address"] and not args.get("history"):
            result = complete_object(self.raw_call, args, result)
        return result

    def raw_call(self, name, arguments):
        replay = name == "joppa_batch" and isinstance(arguments.get("request_id"), str) and arguments["request_id"].strip()
        if name not in READ_TOOLS and not replay:
            return self._raw_call(name, arguments)
        # Freeze the operation payload, including its idempotency key, before its first send.
        args = json.loads(json.dumps(arguments))
        return self._retry(name, lambda: self._raw_call(name, args))

    def _read(self, name, send):
        return self._retry(name, send)

    def _retry(self, name, send, reconnect=True):
        for attempt, delay in enumerate((0, 2, 5)):
            try:
                if delay:
                    pause(delay)
                    if reconnect:
                        self._connect()
                return send()
            except ValueError as error:
                transient = transient_read_error(error)
                if not transient:
                    raise
                if self.stdio:
                    self.stdio.close()
                if attempt == 2:
                    raise
                print(f"JOPPA_MCP_RETRY: {name}, attempt {attempt + 2} of 3; {error}", file=sys.stderr)

    def _raw_call(self, name, arguments):
        result = self.rpc("tools/call", {"name": name, "arguments": arguments})
        if not isinstance(result, dict):
            raise MCPError("Joppa returned an invalid tool result")
        structured = result.get("structuredContent")
        if not isinstance(structured, dict):
            texts = [item["text"] for item in result.get("content", []) if item.get("type") == "text"]
            try:
                structured = json.loads(texts[0]) if len(texts) == 1 else None
            except json.JSONDecodeError:
                structured = None
        if result.get("isError"):
            detail = structured.get("error") if isinstance(structured, dict) else None
            if isinstance(detail, dict):
                detail = detail.get("message") or detail.get("code")
            if not isinstance(detail, str):
                detail = " ".join(item.get("text", "") for item in result.get("content", [])
                                  if item.get("type") == "text") or "TOOL_ERROR"
            if self.token:
                detail = detail.replace(self.token, "[credential]")
            detail = detail.replace("\n", " ")[:2000]
            raise Rejected(f"Joppa {name}: {detail}")
        if not isinstance(structured, dict):
            raise MCPError(f"Joppa {name} returned no object")
        return structured




READ_TOOLS = frozenset(("joppa_search", "joppa_tree", "joppa_objects", "joppa_help"))


class Reader:
    """Expose workspace reads to agents. Keep publication in the workflow."""
    def __init__(self, api, workspace):
        self.api, self.workspace = api, workspace
        from reader_files import Files
        self.files = Files()

    def tools(self):
        tools = []
        for tool in self.api.tools():
            if tool["name"] not in READ_TOOLS:
                continue
            tool = dict(tool)
            tool["annotations"] = {**tool.get("annotations", {}), "readOnlyHint": True, "destructiveHint": False}
            schema = tool["inputSchema"]
            if "workspace" in schema.get("properties", {}):
                tool["inputSchema"] = {**schema, "properties": {**schema["properties"],
                    "workspace": {"type": "string", "default": self.workspace}}}
            tools.append(tool)
        if self.files.paths or self.files.roots:
            from reader_files import CONTEXT_TOOL, TOOL
            tools.extend((CONTEXT_TOOL, TOOL))
        from reader_files import ATTACHMENT_TOOL
        tools.append(ATTACHMENT_TOOL)
        return tools

    def call(self, name, arguments):
        if name == "read_context":
            return self.files.context(arguments, self.workspace)
        if name == "read_file":
            return self.files.read(arguments)
        if name == "read_attachment":
            from reader_files import read_attachment
            return read_attachment(self.api, self.workspace, arguments)
        if name not in READ_TOOLS:
            raise MCPError("The planning reader does not permit this tool")
        if not isinstance(arguments, dict):
            raise MCPError("Tool arguments must be an object")
        args = dict(arguments)
        args.pop("verbose", None)
        if name == "joppa_objects" and args.get("address") is not None:
            address = args["address"]
            if (not isinstance(address, str) or
                    any(not part.strip() or ":" not in part for part in address.split(","))):
                raise MCPError("Use full kind:id object addresses")
        if name == "joppa_search" or name == "joppa_objects" and not args.get("address"):
            limit = args.get("limit", 25)
            if type(limit) is not int or limit < 1:
                raise MCPError("Read limit must be a positive integer")
            args["limit"] = min(limit, 25)
        if name == "joppa_objects" and not args.get("address") and not args.get("relations_of"):
            args.setdefault("fields", ["title", "status"])
        if args.get("item_id"):
            raise MCPError("Use workspace and a full object address instead of item_id")
        args.setdefault("workspace", self.workspace)
        return getattr(self.api, "raw_call", self.api.call)(name, args)


from reader_server import serve


if __name__ == "__main__":
    import argparse
    from stdio import install_sigterm_exit
    install_sigterm_exit()
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "planning"))
    parser = argparse.ArgumentParser(description="Read the configured Joppa workspace through MCP stdio.")
    parser.add_argument("--url", required=True)
    parser.add_argument("--workspace", required=True)
    credentials = parser.add_mutually_exclusive_group(required=True)
    credentials.add_argument("--token-file")
    credentials.add_argument("--mcp-command", type=json.loads)
    args = parser.parse_args()
    try:
        serve(Reader(Joppa(args.url, args.token_file, args.mcp_command), args.workspace))
    except (MCPError, ValueError, OSError) as error:
        print("Joppa reader: " + str(error), file=sys.stderr)
        sys.exit(1)
