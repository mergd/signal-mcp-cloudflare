#!/usr/bin/env python3
"""HTTP supervisor in front of signal-cli.

The container disk is ephemeral. This process packs and restores the data
directory, and it keeps received events until the Worker has stored them.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

CLI_PORT = 8081
SUPERVISOR_PORT = 8080
MAX_STATE_BYTES = 64 * 1024 * 1024
EVENT_CAP = 5000
EXCLUDE_DIRS = {"attachments", "stickers"}
LINK_URI = re.compile(r"sgnl://\S+", re.IGNORECASE)


class RequestError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def public_error(error: BaseException) -> str:
    return LINK_URI.sub("[link uri]", str(error))[:500] or "request failed"


class EventBuffer:
    def __init__(self, cap: int = EVENT_CAP) -> None:
        self._lock = threading.Lock()
        self._events: list[dict[str, Any]] = []
        self._seq = 0
        self.overflow = False
        self.cap = cap

    def append(self, payload: Any) -> None:
        with self._lock:
            if len(self._events) >= self.cap:
                self.overflow = True
                return
            self._seq += 1
            self._events.append({"seq": self._seq, "payload": payload})

    def peek(self) -> tuple[list[dict[str, Any]], int | None, bool]:
        with self._lock:
            events = list(self._events)
            through = events[-1]["seq"] if events else None
            return events, through, self.overflow

    def ack(self, through: int) -> None:
        with self._lock:
            self._events = [event for event in self._events if event["seq"] > through]
            if len(self._events) < self.cap:
                self.overflow = False

    def count(self) -> int:
        with self._lock:
            return len(self._events)


class Supervisor:
    def __init__(self, data_dir: Path, binary: str) -> None:
        self.data_dir = data_dir
        self.binary = binary
        self.boot_id = uuid.uuid4().hex
        self.buffer = EventBuffer()
        self._proc: subprocess.Popen[str] | None = None
        self._proc_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._log_lock = threading.Lock()
        self._log_tail: deque[str] = deque(maxlen=20)
        self._ready = threading.Event()
        self._daemon_gen = 0
        self._link_gen = 0
        self._rpc_ids = 0
        self._rpc_lock = threading.Lock()
        self.link_phase = "idle"
        self.link_uri: str | None = None
        self.link_error: str | None = None
        self.account: str | None = None
        self.account_number: str | None = None
        self.account_aci: str | None = None
        self.staged: Path | None = None
        self.pack_path = Path("/tmp/signal-pack.tar.gz")

    def health(self) -> dict[str, Any]:
        with self._state_lock:
            running = self._proc is not None and self._proc.poll() is None
            return {
                "ok": True,
                "boot_id": self.boot_id,
                "daemon": "running" if running else "stopped",
                "account": self.account,
                "account_number": self.account_number,
                "account_aci": self.account_aci,
                "link_phase": self.link_phase,
                "link_error": self.link_error,
                "device_link_uri": self.link_uri if self.link_phase == "pending" else None,
            }

    def start_daemon(self) -> None:
        should_launch = False
        gen = self._daemon_gen
        with self._proc_lock:
            if self._proc is None or self._proc.poll() is not None:
                should_launch = True
                self._ready.clear()
                self._daemon_gen += 1
                gen = self._daemon_gen
                self.data_dir.mkdir(parents=True, exist_ok=True)
                proc = subprocess.Popen(
                    [
                        self.binary,
                        "--data-dir",
                        str(self.data_dir),
                        "daemon",
                        "--http",
                        f"127.0.0.1:{CLI_PORT}",
                        "--receive-mode",
                        "on-start",
                        "--ignore-attachments",
                        "--ignore-stories",
                        "--ignore-stickers",
                        "--ignore-avatars",
                        "--no-receive-stdout",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                    text=True,
                    bufsize=1,
                )
                self._proc = proc
                threading.Thread(target=self._pipe_logs, args=(proc, gen), daemon=True).start()
            else:
                gen = self._daemon_gen
        if should_launch:
            try:
                self._wait_until_ready(gen)
            except Exception:
                self.stop_daemon()
                raise
            self._ready.set()
            threading.Thread(target=self._sse_loop, args=(gen,), daemon=True).start()
            self.refresh_accounts()
            return
        if not self._ready.wait(60):
            raise RuntimeError(f"signal-cli did not become ready{self._failure_hint()}")

    def stop_daemon(self) -> None:
        with self._proc_lock:
            proc = self._proc
            self._proc = None
            self._ready.clear()
            self._daemon_gen += 1
        if proc is None or proc.poll() is not None:
            return
        self._signal_proc(proc, signal.SIGTERM)
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self._signal_proc(proc, signal.SIGKILL)
            proc.wait(timeout=5)

    def rpc(self, method: str, params: dict[str, Any], timeout: int) -> Any:
        with self._rpc_lock:
            self._rpc_ids += 1
            rpc_id = str(self._rpc_ids)
        payload = json.dumps(
            {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params}
        ).encode()
        request = urllib.request.Request(
            f"http://127.0.0.1:{CLI_PORT}/api/v1/rpc",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                parsed = json.loads(response.read().decode())
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", "replace")[:300]
            raise RuntimeError(f"signal-cli HTTP {error.code}: {detail}") from None
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            raise RuntimeError(f"signal-cli {method} failed: {error}") from None
        if not isinstance(parsed, dict):
            raise RuntimeError("signal-cli returned a non-object response")
        if "error" in parsed:
            err = parsed["error"]
            message = err.get("message") if isinstance(err, dict) else "signal-cli error"
            raise RuntimeError(str(message)[:500])
        return parsed.get("result")

    def refresh_accounts(self) -> None:
        try:
            result = self.rpc("listAccounts", {}, timeout=30)
        except Exception:
            return
        accounts = result if isinstance(result, list) else []
        number = None
        aci = None
        if accounts and isinstance(accounts[0], dict):
            raw_number = accounts[0].get("number")
            raw_aci = accounts[0].get("aci") or accounts[0].get("uuid")
            number = raw_number if isinstance(raw_number, str) else None
            aci = raw_aci if isinstance(raw_aci, str) else None
        with self._state_lock:
            if number or aci or self.link_phase != "linked":
                self.account_number = number
                self.account_aci = aci
                self.account = number or aci

    def start_link(self, device_name: str) -> str:
        with self._state_lock:
            self._link_gen += 1
            gen = self._link_gen
            self.link_phase = "idle"
            self.link_uri = None
            self.link_error = None
        self.stop_daemon()
        self.start_daemon()
        result = self.rpc("startLink", {}, timeout=90)
        if not isinstance(result, dict) or not isinstance(result.get("deviceLinkUri"), str):
            raise RuntimeError("startLink did not return a device link URI")
        uri = result["deviceLinkUri"]
        with self._state_lock:
            if gen != self._link_gen:
                return uri
            self.link_phase = "pending"
            self.link_uri = uri
            self.link_error = None
        threading.Thread(
            target=self._finish_link, args=(uri, device_name, gen), daemon=True
        ).start()
        return uri

    def drain(self, min_ms: int, idle_ms: int, max_ms: int) -> tuple[list[dict[str, Any]], int | None, bool]:
        start = time.monotonic()
        last_change = start
        last_count = self.buffer.count()
        deadline = start + max_ms / 1000
        min_deadline = start + min_ms / 1000
        while True:
            now = time.monotonic()
            count = self.buffer.count()
            if count != last_count:
                last_count = count
                last_change = now
            idle = (now - last_change) * 1000 >= idle_ms
            if now >= min_deadline and idle:
                break
            if now >= deadline:
                break
            time.sleep(0.1)
        return self.buffer.peek()

    def init_empty(self) -> None:
        self.stop_daemon()
        if self.data_dir.exists():
            shutil.rmtree(self.data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        with self._state_lock:
            self.link_phase = "idle"
            self.link_uri = None
            self.link_error = None
            self.account = None
            self.account_number = None
            self.account_aci = None
        self.start_daemon()

    def accept_staged(self, path: Path) -> None:
        self.staged = path

    def commit(self) -> None:
        if self.staged is None or not self.staged.exists():
            raise RuntimeError("no staged state")
        install_archive(self.staged, self.data_dir, self.stop_daemon)
        self.start_daemon()

    def pack(self) -> tuple[str, int]:
        self.stop_daemon()
        digest, size = write_archive(self.data_dir, self.pack_path)
        return digest, size

    def _finish_link(self, uri: str, device_name: str, gen: int) -> None:
        try:
            result = self.rpc(
                "finishLink",
                {"deviceLinkUri": uri, "deviceName": device_name},
                timeout=540,
            )
        except Exception as error:
            with self._state_lock:
                if gen != self._link_gen:
                    return
                self.link_phase = "error"
                self.link_error = public_error(error)
                self.link_uri = None
            return
        number = None
        aci = None
        if isinstance(result, dict):
            raw_number = result.get("number")
            raw_aci = result.get("aci") or result.get("uuid")
            number = raw_number if isinstance(raw_number, str) else None
            aci = raw_aci if isinstance(raw_aci, str) else None
        with self._state_lock:
            if gen != self._link_gen:
                return
            self.link_phase = "linked"
            self.link_uri = None
            self.link_error = None
            self.account_number = number
            self.account_aci = aci
            self.account = number or aci
        self.refresh_accounts()

    def _wait_until_ready(self, gen: int) -> None:
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if gen != self._daemon_gen:
                raise RuntimeError("signal-cli start was cancelled")
            proc = self._proc
            if proc is None or proc.poll() is not None:
                code = proc.poll() if proc else "none"
                raise RuntimeError(f"signal-cli exited ({code}){self._failure_hint()}")
            if self._check():
                return
            time.sleep(0.3)
        raise RuntimeError(f"signal-cli did not open its HTTP port{self._failure_hint()}")

    def _check(self) -> bool:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{CLI_PORT}/api/v1/check", timeout=2
            ) as response:
                return response.status == 200
        except Exception:
            return False

    def _sse_loop(self, gen: int) -> None:
        while gen == self._daemon_gen:
            try:
                request = urllib.request.Request(
                    f"http://127.0.0.1:{CLI_PORT}/api/v1/events",
                    headers={"Accept": "text/event-stream"},
                )
                with urllib.request.urlopen(request, timeout=70) as response:
                    self._read_sse(response, gen)
            except Exception:
                if gen != self._daemon_gen:
                    return
                time.sleep(1)

    def _read_sse(self, response: Any, gen: int) -> None:
        buffer = ""
        while gen == self._daemon_gen:
            chunk = response.read(4096)
            if not chunk:
                return
            if isinstance(chunk, bytes):
                buffer += chunk.decode("utf-8", "replace")
            else:
                buffer += chunk
            while "\n\n" in buffer:
                raw, buffer = buffer.split("\n\n", 1)
                self._consume_event(raw)

    def _consume_event(self, raw: str) -> None:
        data_lines: list[str] = []
        for line in raw.split("\n"):
            if line.startswith(":"):
                continue
            if line.startswith("data:"):
                value = line[5:]
                if value.startswith(" "):
                    value = value[1:]
                data_lines.append(value)
        if not data_lines:
            return
        try:
            payload = json.loads("\n".join(data_lines))
        except json.JSONDecodeError:
            return
        self.buffer.append(payload)

    def _pipe_logs(self, proc: subprocess.Popen[str], gen: int) -> None:
        if proc.stdout is None:
            return
        for line in proc.stdout:
            text = line.strip()
            if text:
                with self._log_lock:
                    self._log_tail.append(text[:180])
            if gen != self._daemon_gen and proc.poll() is not None:
                break

    def _failure_hint(self) -> str:
        with self._log_lock:
            if not self._log_tail:
                return ""
            line = self._log_tail[-1]
        return f": {line}"

    def _signal_proc(self, proc: subprocess.Popen[str], sig: int) -> None:
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            proc.send_signal(sig)


def iter_files(root: Path):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [name for name in dirnames if name not in EXCLUDE_DIRS]
        for name in filenames:
            yield Path(dirpath) / name


def write_archive(root: Path, dest: Path) -> tuple[str, int]:
    if dest.exists():
        dest.unlink()
    with dest.open("wb") as raw:
        with tarfile.open(fileobj=raw, mode="w:gz") as tar:
            if root.exists():
                for path in iter_files(root):
                    tar.add(path, arcname=path.relative_to(root).as_posix(), recursive=False)
    hasher = hashlib.sha256()
    size = 0
    with dest.open("rb") as raw:
        while True:
            chunk = raw.read(1024 * 1024)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_STATE_BYTES:
                dest.unlink(missing_ok=True)
                raise RuntimeError(
                    f"state archive is over the {MAX_STATE_BYTES} byte limit"
                )
            hasher.update(chunk)
    return hasher.hexdigest(), size


def extract_archive(archive: Path, dest: Path) -> None:
    dest_resolved = dest.resolve()
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        for member in members:
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise RuntimeError(f"refusing special file {member.name}")
            relative = Path(member.name)
            if relative.is_absolute() or ".." in relative.parts:
                raise RuntimeError(f"refusing path {member.name}")
            target = (dest_resolved / relative).resolve()
            if target != dest_resolved and dest_resolved not in target.parents:
                raise RuntimeError(f"refusing path {member.name}")
        tar.extractall(dest, members=members)


def install_archive(archive: Path, data_dir: Path, stop: Any) -> None:
    stop()
    parent = data_dir.parent
    parent.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    fresh = parent / f".signal-new-{token}"
    backup = parent / f".signal-old-{token}"
    fresh.mkdir()
    try:
        extract_archive(archive, fresh)
        if data_dir.exists():
            data_dir.rename(backup)
        try:
            fresh.rename(data_dir)
        except Exception:
            if backup.exists() and not data_dir.exists():
                backup.rename(data_dir)
            raise
    finally:
        if fresh.exists():
            shutil.rmtree(fresh, ignore_errors=True)
    if backup.exists():
        shutil.rmtree(backup, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    server: SupervisorServer

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[supervisor] " + (fmt % args) + "\n")

    def do_GET(self) -> None:
        self._guard(self._get)

    def do_POST(self) -> None:
        self._guard(self._post)

    def _get(self) -> None:
        path = self.path.split("?", 1)[0]
        supervisor = self.server.supervisor
        if path == "/health" or path == "/v1/link":
            self._json(200, supervisor.health())
            return
        if path == "/v1/state/pack.bin":
            self._send_pack()
            return
        raise RequestError("not found", 404)

    def _post(self) -> None:
        path = self.path.split("?", 1)[0]
        supervisor = self.server.supervisor
        if path == "/v1/state/stage":
            self._stage()
            return
        body = self._read_json()
        if path == "/v1/daemon/start":
            supervisor.start_daemon()
            self._json(200, {"ok": True})
            return
        if path == "/v1/daemon/stop":
            supervisor.stop_daemon()
            self._json(200, {"ok": True})
            return
        if path == "/v1/rpc":
            method = body.get("method")
            params = body.get("params") or {}
            timeout_s = body.get("timeout_s") or 60
            if not isinstance(method, str) or not isinstance(params, dict):
                raise RequestError("method and params are required")
            timeout = max(1, min(int(timeout_s), 120))
            result = supervisor.rpc(method, params, timeout)
            self._json(200, {"result": result})
            return
        if path == "/v1/drain":
            min_ms = max(0, min(int(body.get("min_ms") or 0), 60_000))
            idle_ms = max(100, min(int(body.get("idle_ms") or 1000), 60_000))
            max_ms = max(min_ms, min(int(body.get("max_ms") or 20_000), 120_000))
            events, through, overflow = supervisor.drain(min_ms, idle_ms, max_ms)
            self._json(200, {"events": events, "through_seq": through, "overflow": overflow})
            return
        if path == "/v1/drain/ack":
            through = body.get("through_seq")
            if not isinstance(through, int):
                raise RequestError("through_seq is required")
            supervisor.buffer.ack(through)
            self._json(200, {"ok": True})
            return
        if path == "/v1/link/start":
            device_name = body.get("device_name")
            if not isinstance(device_name, str) or not device_name.strip():
                raise RequestError("device_name is required")
            uri = supervisor.start_link(device_name.strip()[:40])
            self._json(200, {"device_link_uri": uri})
            return
        if path == "/v1/state/init":
            supervisor.init_empty()
            self._json(200, {"ok": True})
            return
        if path == "/v1/state/commit":
            supervisor.commit()
            self._json(200, {"ok": True})
            return
        if path == "/v1/state/pack":
            digest, size = supervisor.pack()
            self._json(200, {"sha256": digest, "bytes": size})
            return
        raise RequestError("not found", 404)

    def _stage(self) -> None:
        dest = Path("/tmp/signal-staged.tar.gz")
        digest, size = self._write_body(dest, MAX_STATE_BYTES)
        self.server.supervisor.accept_staged(dest)
        self._json(200, {"sha256": digest, "bytes": size})

    def _send_pack(self) -> None:
        path = self.server.supervisor.pack_path
        if not path.exists():
            self._json(404, {"error": "no packed state"})
            return
        size = path.stat().st_size
        self.send_response(200)
        self.send_header("Content-Type", "application/gzip")
        self.send_header("Content-Length", str(size))
        self.end_headers()
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(1024 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def _write_body(self, dest: Path, limit: int) -> tuple[str, int]:
        header = self.headers.get("Content-Length")
        if header is None:
            raise RequestError("Content-Length is required")
        length = int(header)
        if length < 0 or length > limit:
            raise RequestError("request body is too large", 413)
        hasher = hashlib.sha256()
        remaining = length
        with dest.open("wb") as handle:
            while remaining:
                chunk = self.rfile.read(min(1024 * 1024, remaining))
                if not chunk:
                    raise RequestError("truncated body")
                remaining -= len(chunk)
                hasher.update(chunk)
                handle.write(chunk)
        return hasher.hexdigest(), length

    def _read_json(self) -> dict[str, Any]:
        raw = self._read_limited(256 * 1024)
        if not raw:
            return {}
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as error:
            raise RequestError("invalid JSON") from error
        if not isinstance(parsed, dict):
            raise RequestError("JSON object required")
        return parsed

    def _read_limited(self, limit: int) -> bytes:
        header = self.headers.get("Content-Length")
        if header is None:
            raise RequestError("Content-Length is required")
        length = int(header)
        if length < 0 or length > limit:
            raise RequestError("request body is too large", 413)
        data = self.rfile.read(length) if length else b""
        if len(data) != length:
            raise RequestError("truncated body")
        return data

    def _json(self, status: int, payload: dict[str, Any]) -> None:
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _guard(self, fn: Any) -> None:
        try:
            fn()
        except Exception as error:
            status = error.status if isinstance(error, RequestError) else 500
            message = public_error(error)
            sys.stderr.write(f"[supervisor] {self.command} {self.path} failed: {message}\n")
            try:
                self._json(status, {"error": message})
            except Exception:
                return


class SupervisorServer(ThreadingHTTPServer):
    def __init__(self, supervisor: Supervisor) -> None:
        super().__init__(("0.0.0.0", SUPERVISOR_PORT), Handler)
        self.supervisor = supervisor


def main() -> None:
    data_dir = Path(os.environ.get("SIGNAL_DATA_DIR", "/var/lib/signal-cli"))
    binary = os.environ.get("SIGNAL_CLI_BIN", "signal-cli")
    supervisor = Supervisor(data_dir, binary)
    server = SupervisorServer(supervisor)

    def handle_signal(_signum: int, _frame: Any) -> None:
        supervisor.stop_daemon()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    print("[supervisor] listening on 8080", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
