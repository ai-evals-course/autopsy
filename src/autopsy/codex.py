"""Stream local Codex App Server turns using the CLI's existing ChatGPT login."""

import asyncio
import json
import os
import shutil
import tempfile
from contextlib import suppress


def command(binary, mcp):
    # Use the local CLI configuration and pass only the active dataset settings to MCP.
    values = ", ".join(f"{key}={json.dumps(value)}" for key, value in mcp["env"].items())
    server = (
        f"command={json.dumps(mcp['command'])}, args={json.dumps(mcp['args'])}, "
        f"env={{ {values} }}, required=true, startup_timeout_sec=45"
    )
    return [
        binary,
        "app-server",
        "-c",
        f"mcp_servers={{ autopsy={{ {server} }} }}",
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.multi_agent=false",
        "-c",
        'web_search="disabled"',
    ]


class Connection:
    def __init__(self, process):
        self.process = process
        self.sequence = 0

    async def send(self, **packet):
        self.process.stdin.write(json.dumps(packet).encode() + b"\n")
        await self.process.stdin.drain()

    async def receive(self):
        while True:
            line = await self.process.stdout.readline()
            if not line:
                raise RuntimeError(
                    "Codex disconnected. Check the installed CLI and run codex login status."
                )
            packet = json.loads(line)
            if "id" not in packet or "method" not in packet:
                return packet
            await self.send(
                id=packet["id"], error={"code": -32601, "message": "Interactive access disabled"}
            )

    async def request(self, method, **params):
        self.sequence += 1
        await self.send(id=self.sequence, method=method, params=params)
        async with asyncio.timeout(90):
            while True:
                packet = await self.receive()
                if packet.get("id") != self.sequence:
                    continue
                if "error" in packet:
                    raise RuntimeError(packet["error"]["message"])
                return packet["result"]

    async def initialize(self):
        await self.request(
            "initialize", clientInfo={"name": "autopsy", "title": "Autopsy", "version": "0.1.0"}
        )
        await self.send(method="initialized")

    async def events(self, turn_id):
        streamed = set()
        while True:
            packet = await self.receive()
            method, params = packet.get("method"), packet.get("params") or {}
            if params.get("turnId", turn_id) != turn_id:
                continue
            item = params.get("item") or {}
            if method == "item/agentMessage/delta":
                streamed.add(params["itemId"])
                yield {"type": "delta", "text": params["delta"]}
            elif method == "item/completed" and item.get("type") == "agentMessage":
                if item["id"] not in streamed:
                    yield {"type": "delta", "text": item.get("text", "")}
                yield {"type": "delta", "text": "\n\n"}
            elif method == "item/started" and item.get("type") == "mcpToolCall":
                name = item["tool"]
                yield {"type": "tool", "name": name}
                yield {"type": "status", "status": f"Running {name}…"}
                args = item.get("arguments")
                if isinstance(args, dict) and args.get("sql"):
                    yield {"type": "tool_sql", "name": name, "sql": args["sql"]}
            elif method == "error" and not params.get("willRetry"):
                raise RuntimeError(params["error"]["message"])
            elif method == "turn/completed" and params["turn"]["id"] == turn_id:
                turn = params["turn"]
                if turn["status"] != "completed":
                    raise RuntimeError((turn.get("error") or {}).get("message") or turn["status"])
                return


async def chat(mcp, context, message, session_id):
    binary = shutil.which("codex")
    if not binary:
        raise RuntimeError("Install the Codex CLI locally and sign in with codex login.")
    yield {"type": "status", "status": "Checking local Codex login…"}
    env = {
        k: v
        for k, v in os.environ.items()
        if k
        in (
            "PATH",
            "HOME",
            "USER",
            "CODEX_HOME",
            "LANG",
            "SYSTEMROOT",
            "USERPROFILE",
            "APPDATA",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "NO_PROXY",
            "SSL_CERT_FILE",
        )
    }
    with tempfile.TemporaryDirectory() as cwd:
        process = await asyncio.create_subprocess_exec(
            *command(binary, mcp),
            cwd=cwd,
            env=env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=16 * 1024 * 1024,
        )
        rpc = Connection(process)
        turn_id = None
        try:
            await rpc.initialize()
            account = (await rpc.request("account/read", refreshToken=False)).get("account")
            if not account or account.get("type") != "chatgpt":
                raise RuntimeError(
                    "Codex requires a local ChatGPT login. Run codex login and choose ChatGPT. No API key fallback."
                )
            yield {"type": "status", "status": "Using ChatGPT plan · starting Codex…"}
            options = dict(
                cwd=cwd, approvalPolicy="never", sandbox="read-only", developerInstructions=context
            )
            if session_id:
                result = await rpc.request("thread/resume", threadId=session_id, **options)
            else:
                result = await rpc.request("thread/start", **options)
            thread = result["thread"]["id"]
            yield {"type": "session", "session_id": thread}
            result = await rpc.request(
                "turn/start", threadId=thread, input=[{"type": "text", "text": message}]
            )
            turn_id = result["turn"]["id"]
            async for event in rpc.events(turn_id):
                yield event
            turn_id = None
            yield {"type": "done", "session_id": thread}
        finally:
            if turn_id and process.returncode is None:
                with suppress(BrokenPipeError, ConnectionError):
                    await rpc.send(
                        method="turn/interrupt",
                        id=rpc.sequence + 1,
                        params={"threadId": thread, "turnId": turn_id},
                    )
            process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), 2)
            except TimeoutError:
                process.kill()
                await process.wait()
