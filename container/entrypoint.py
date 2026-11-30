#!/usr/bin/env python3
"""Control plane in front of signal-cli's HTTP JSON-RPC daemon.

The Worker restores an encrypted snapshot, then this process starts signal-cli.
Disk is ephemeral, so the Worker pulls a new archive after every mutating cycle.
"""

from __future__ import annotations

import hashlib
import http.client
import io
import json
import os
import shutil
import signal
import subprocess
import tarfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DATA_DIR = Path(os.environ.get("SIGNAL_DATA_DIR", "/var/lib/signal-cli"))
SIGNAL_CLI = os.environ.get("SIGNAL_CLI", "signal-cli")
RPC_HOST = "127.0.0.1"
RPC_PORT = 8081
LISTEN_PORT = int(os.environ.get("PORT", "8080"))
MAX_BODY = 32 * 1024 * 1024
EXCLUDED_PARTS = {"attachments", "avatars", "stickers", "sticker-packs"}

PHASES = ("needs-state", "ready", "linking", "link-error", "daemon-exited")


class Spool:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()

    def append(self, params: dict[str, Any]) -> str:
        raw = json.dumps(params, sort_keys=True, separators=(",", ":")).encode()
        digest = hashlib.sha256(raw).hexdigest()
        with self._lock:
            items = self._read()
            if any(item.get("id") == digest for item in items):
                return digest
            items.append({"id": digest, "params": params})
            if len(items) > 5000:
                items = items[-5000:]
            self._write(items)
        return digest

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return self._read()

    def ack(self, ids: set[str]) -> int:
        with self._lock:
            items = self._read()
            kept = [item for item in items if item.get("id") not in ids]
            self._write(kept)
            return len(items) - len(kept)

    def _read(self) -> list[dict[str, Any]]:
        if not self.path.exists():
            return []
        items: list[dict[str, Any]] = []
        for line in self.path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict) and isinstance(parsed.get("id"), str):
                items.append(parsed)
        return items

    def _write(self, items: list[dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = "".join(json.dumps(item, separators=(",", ":")) + "\n" for item in items)
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(payload, encoding="utf-8")
        temporary.replace(self.path)


def included_path(path: Path, root: Path) -> bool:
    try:
        relative = path.relative_to(root)
    except ValueError:
        return False
    return not any(part in EXCLUDED_PARTS for part in relative.parts)


def build_archive(root: Path) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        if root.exists():
            for path in sorted(root.rglob("*")):
                if not path.is_file() or not included_path(path, root):
                    continue
                archive.add(path, arcname=str(path.relative_to(root)), recursive=False)
    return buffer.getvalue()


def extract_archive(blob: bytes, root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as archive:
        for member in archive.getmembers():
            if not safe_member(member):
                continue
            archive.extract(member, path=root, filter="data")


def safe_member(member: tarfile.TarInfo) -> bool:
    parts = Path(member.name).parts
    if not parts or member.name.startswith("/") or ".." in parts:
        return False
    return member.isfile() or member.isdir()


class Bridge:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.spool = Spool(data_dir / "spool" / "events.jsonl")
        self.lock = threading.Lock()
        self.proc: subprocess.Popen[bytes] | None = None
        self.phase = "needs-state"
        self.dirty = False
        self.generation = 0
        self.account: str | None = None
        self.link_uri: str | None = None
        self.link_error: str | None = None
        self.stop_sse = False
        self._sse_started = False
        self._watcher_started = False
        self.log_path = Path("/tmp/signal-cli.log")

    def health(self) -> dict[str, Any]:
        with self.lock:
            return {
                "phase": self.phase,
                "dirty": self.dirty,
                "generation": self.generation,
                "account": self.account,
                "linkUri": self.link_uri,
                "linkError": self.link_error,
                "spool": len(self.spool.list()),
                "daemon": self.daemon_alive(),
            }

    def daemon_alive(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def init_empty(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.start_daemon()
        self.refresh_account()
        with self.lock:
            self.phase = "ready"
            self.dirty = False
            self.generation = 0

    def start_existing(self) -> None:
        if not self.data_dir.exists():
            raise RuntimeError("No Signal data directory to start")
        self.start_daemon()
        self.refresh_account()
        with self.lock:
            if self.phase == "daemon-exited":
                self.phase = "ready"

    def restore(self, blob: bytes, generation: int) -> None:
        self.stop_daemon()
        if self.data_dir.exists():
            shutil.rmtree(self.data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        extract_archive(blob, self.data_dir)
        self.start_daemon()
        self.refresh_account()
        with self.lock:
            self.generation = generation
            self.dirty = False
            self.phase = "ready"
            self.link_uri = None
            self.link_error = None

    def snapshot(self) -> bytes:
        pid = self.proc.pid if self.daemon_alive() and self.proc else None
        if pid:
            os.kill(pid, signal.SIGSTOP)
        try:
            return build_archive(self.data_dir)
        finally:
            if pid:
                try:
                    os.kill(pid, signal.SIGCONT)
                except ProcessLookupError:
                    pass

    def mark_clean(self, generation: int) -> None:
        with self.lock:
            self.generation = generation
            self.dirty = False

    def ack(self, ids: set[str]) -> int:
        return self.spool.ack(ids)

    def drain(self, wait: float) -> list[dict[str, Any]]:
        deadline = time.time() + wait
        quiet = 0.0
        last = -1
        while time.time() < deadline:
            count = len(self.spool.list())
            warmed = time.time() > deadline - wait + 5
            if count == last and (count > 0 or warmed):
                quiet += 0.4
                if quiet >= 2.5:
                    break
            else:
                quiet = 0.0
                last = count
            time.sleep(0.4)
        return self.spool.list()

    def start_link(self, device_name: str) -> str:
        with self.lock:
            if self.account:
                raise RuntimeError("This server is already linked to a Signal account")
            if self.phase == "linking" and self.link_uri:
                return self.link_uri
            failed = self.phase == "link-error"
        if failed:
            self.reset_unlinked()
        if not self.daemon_alive():
            self.init_empty()
        result = self.signal_rpc("startLink", {})
        uri = result.get("deviceLinkUri") if isinstance(result, dict) else None
        if not isinstance(uri, str) or not uri.startswith("sgnl:"):
            raise RuntimeError("startLink did not return a sgnl URI")
        with self.lock:
            self.phase = "linking"
            self.link_uri = uri
            self.link_error = None
            self.dirty = True
        threading.Thread(target=self.finish_link, args=(uri, device_name), daemon=True).start()
        return uri

    def finish_link(self, uri: str, device_name: str) -> None:
        try:
            result = self.signal_rpc(
                "finishLink",
                {"deviceLinkUri": uri, "deviceName": device_name},
                timeout=240,
            )
        except Exception as error:
            message = str(error)[:300]
            with self.lock:
                self.dirty = False
                self.link_uri = None
            if not self.account:
                try:
                    self.reset_unlinked()
                except Exception:
                    pass
            with self.lock:
                self.phase = "link-error"
                self.link_error = message
                self.dirty = False
                self.link_uri = None
            return
        account = None
        if isinstance(result, dict):
            raw = result.get("aci") or result.get("number")
            if isinstance(raw, str):
                account = raw
        self.refresh_account()
        with self.lock:
            if account and not self.account:
                self.account = account
            self.phase = "ready"
            self.dirty = True
            self.link_uri = None
            self.link_error = None

    def reset_unlinked(self) -> None:
        with self.lock:
            if self.account:
                raise RuntimeError("Refusing to wipe a linked account")
        self.stop_daemon()
        if self.data_dir.exists():
            shutil.rmtree(self.data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        with self.lock:
            self.phase = "needs-state"
            self.dirty = False
            self.link_uri = None
            self.link_error = None

    def forward_rpc(self, payload: dict[str, Any]) -> dict[str, Any]:
        method = payload.get("method")
        params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
        if isinstance(method, str) and self.account and "account" not in params and method not in {
            "listAccounts",
            "startLink",
            "finishLink",
            "version",
            "register",
        }:
            params = {"account": self.account, **params}
        body = {
            "jsonrpc": "2.0",
            "id": payload.get("id") or str(uuid.uuid4()),
            "method": method,
            "params": params,
        }
        result = self.signal_rpc_raw(body, timeout=45)
        readonly = {
            "listAccounts",
            "listContacts",
            "listGroups",
            "listIdentities",
            "listDevices",
            "version",
            "getUserStatus",
        }
        if isinstance(method, str) and method not in readonly and "error" not in result:
            with self.lock:
                self.dirty = True
        return result

    def start_daemon(self) -> None:
        if self.daemon_alive():
            self.ensure_background_threads()
            return
        self.data_dir.mkdir(parents=True, exist_ok=True)
        log = self.log_path.open("ab")
        self.proc = subprocess.Popen(
            [
                SIGNAL_CLI,
                "--data-dir",
                str(self.data_dir),
                "daemon",
                "--http",
                f"{RPC_HOST}:{RPC_PORT}",
                "--receive-mode",
                "on-start",
                "--no-receive-stdout",
                "--ignore-attachments",
                "--ignore-stories",
                "--ignore-avatars",
                "--ignore-stickers",
            ],
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            self.wait_until_ready()
        except Exception:
            self.stop_daemon()
            raise
        self.ensure_background_threads()

    def stop_daemon(self) -> None:
        proc = self.proc
        self.proc = None
        if proc and proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()

    def wait_until_ready(self) -> None:
        deadline = time.time() + 90
        while time.time() < deadline:
            if self.proc and self.proc.poll() is not None:
                raise RuntimeError(f"signal-cli exited with status {self.proc.returncode}")
            try:
                with urllib.request.urlopen(f"http://{RPC_HOST}:{RPC_PORT}/api/v1/check", timeout=2) as response:
                    if response.status == 200:
                        return
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                time.sleep(0.3)
        raise RuntimeError("signal-cli daemon did not become ready")

    def refresh_account(self) -> None:
        try:
            result = self.signal_rpc("listAccounts", {})
        except Exception:
            return
        if not isinstance(result, list) or not result:
            return
        first = result[0]
        if not isinstance(first, dict):
            return
        account = first.get("aci") or first.get("number")
        if isinstance(account, str) and account:
            with self.lock:
                self.account = account

    def signal_rpc(self, method: str, params: dict[str, Any], timeout: float = 45) -> Any:
        body = self.signal_rpc_raw(
            {"jsonrpc": "2.0", "id": str(uuid.uuid4()), "method": method, "params": params},
            timeout,
        )
        if body.get("error"):
            error = body["error"]
            message = error.get("message") if isinstance(error, dict) else "signal-cli error"
            raise RuntimeError(str(message)[:300])
        return body.get("result")

    def signal_rpc_raw(self, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        request = urllib.request.Request(
            f"http://{RPC_HOST}:{RPC_PORT}/api/v1/rpc",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=timeout) as response:
            parsed = json.loads(response.read().decode())
        if not isinstance(parsed, dict):
            raise RuntimeError("signal-cli returned a non-object response")
        return parsed

    def ensure_background_threads(self) -> None:
        if not self._sse_started:
            self._sse_started = True
            threading.Thread(target=self.sse_loop, daemon=True).start()
        if not self._watcher_started:
            self._watcher_started = True
            threading.Thread(target=self.watch_daemon, daemon=True).start()

    def watch_daemon(self) -> None:
        while not self.stop_sse:
            proc = self.proc
            if proc is None:
                time.sleep(0.3)
                continue
            code = proc.wait()
            with self.lock:
                if self.proc is proc:
                    self.proc = None
                    if self.phase != "needs-state":
                        self.phase = "daemon-exited"
                        self.link_error = f"signal-cli exited ({code})"
            time.sleep(0.2)

    def sse_loop(self) -> None:
        while not self.stop_sse:
            if not self.daemon_alive():
                time.sleep(0.4)
                continue
            try:
                connection = http.client.HTTPConnection(RPC_HOST, RPC_PORT, timeout=60)
                connection.request("GET", "/api/v1/events")
                response = connection.getresponse()
                data_lines: list[str] = []
                while not self.stop_sse:
                    line = response.fp.readline()
                    if not line:
                        break
                    text = line.decode(errors="replace").rstrip("\r\n")
                    if text.startswith("data:"):
                        data_lines.append(text[5:].lstrip())
                    elif text == "" and data_lines:
                        self.ingest_sse("\n".join(data_lines))
                        data_lines = []
                connection.close()
            except Exception:
                time.sleep(1)

    def ingest_sse(self, raw: str) -> None:
        try:
            event = json.loads(raw)
        except json.JSONDecodeError:
            return
        if not isinstance(event, dict) or event.get("method") != "receive":
            return
        params = event.get("params")
        if not isinstance(params, dict):
            return
        self.spool.append(params)
        with self.lock:
            self.dirty = True


class Handler(BaseHTTPRequestHandler):
    bridge: Bridge

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self.respond_json(self.bridge.health())
            return
        self.respond_text("Not found", 404)

    def do_POST(self) -> None:
        path, _, query = self.path.partition("?")
        try:
            if path == "/admin/init":
                self.bridge.init_empty()
                self.respond_json(self.bridge.health())
            elif path == "/admin/start":
                self.bridge.start_existing()
                self.respond_json(self.bridge.health())
            elif path == "/admin/restore":
                generation = int(self.headers.get("X-Signal-Generation", "0"))
                self.bridge.restore(self.read_body(), generation)
                self.respond_json(self.bridge.health())
            elif path == "/admin/snapshot":
                blob = self.bridge.snapshot()
                self.respond_bytes(blob, "application/gzip")
            elif path == "/admin/mark-clean":
                payload = self.read_json()
                generation = payload.get("generation")
                if not isinstance(generation, int):
                    raise RuntimeError("generation is required")
                self.bridge.mark_clean(generation)
                self.respond_json({"ok": True})
            elif path == "/admin/ack":
                payload = self.read_json()
                ids = payload.get("ids")
                if not isinstance(ids, list):
                    raise RuntimeError("ids must be a list")
                removed = self.bridge.ack({str(item) for item in ids})
                self.respond_json({"removed": removed})
            elif path == "/admin/drain":
                wait = 20.0
                for part in query.split("&"):
                    if part.startswith("wait="):
                        wait = max(1.0, min(60.0, float(part[5:])))
                events = self.bridge.drain(wait)
                self.respond_json({"events": events})
            elif path == "/admin/link/start":
                payload = self.read_json()
                name = payload.get("deviceName")
                device_name = name if isinstance(name, str) and name.strip() else "signal-mcp"
                uri = self.bridge.start_link(device_name.strip()[:60])
                self.respond_json({"deviceLinkUri": uri})
            elif path == "/rpc":
                payload = self.read_json()
                self.respond_json(self.bridge.forward_rpc(payload))
            else:
                self.respond_text("Not found", 404)
        except Exception as error:
            self.respond_text(str(error)[:300], 500)

    def log_message(self, format: str, *args: object) -> None:
        return

    def read_body(self) -> bytes:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length < 0 or length > MAX_BODY:
            raise RuntimeError("Request body is too large")
        return self.rfile.read(length) if length else b""

    def read_json(self) -> dict[str, Any]:
        if not self.headers.get("Content-Length"):
            return {}
        parsed = json.loads(self.read_body().decode() or "{}")
        if not isinstance(parsed, dict):
            raise RuntimeError("Expected a JSON object")
        return parsed

    def respond_json(self, payload: dict[str, Any], status: int = 200) -> None:
        body = json.dumps(payload).encode()
        self.respond_bytes(body, "application/json", status)

    def respond_text(self, message: str, status: int) -> None:
        self.respond_bytes(message.encode(), "text/plain; charset=utf-8", status)

    def respond_bytes(self, body: bytes, content_type: str, status: int = 200) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    Handler.bridge = Bridge(DATA_DIR)
    server = ThreadingHTTPServer(("0.0.0.0", LISTEN_PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
