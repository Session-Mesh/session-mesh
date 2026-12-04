# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

"""Bind a default account to its observed agent environment, without retaining secrets."""

import asyncio
import contextlib
import hashlib
import json
import os
import re
import socket
import stat
import struct
import tempfile
import time
from pathlib import Path


class UnboundDefault(ValueError):
    """The effective default account cannot be established safely."""


_KINDS = {"codex": ("CODEX_HOME", ".codex"), "claude": ("CLAUDE_CONFIG_DIR", ".claude")}
_OVERRIDES = {
    "codex": ("OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"),
    "claude": ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
               "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
               "CLAUDE_CODE_USE_FOUNDRY", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY",
               "ANTHROPIC_BASE_URL"),
}


def profile_environment_keys(kind):
    """Return the environment variable for the account root and conflicting overrides."""
    if kind not in _KINDS:
        raise UnboundDefault("Agent process is unavailable")
    return _KINDS[kind][0], _OVERRIDES[kind]


def default_context(kind, environ):
    """Return only the root and its interoperable carry revision, or fail closed."""
    if kind not in _KINDS or any(environ.get(name) for name in _OVERRIDES[kind]):
        raise UnboundDefault("Default account environment is not identifiable")
    variable, directory = _KINDS[kind]
    home = environ.get("HOME", "")
    value = environ.get(variable, "")
    if value and not os.path.isabs(value):
        raise UnboundDefault("Default account folder is not absolute")
    if not value and not os.path.isabs(home):
        raise UnboundDefault("Default home folder is not absolute")
    root = value or os.path.join(home, directory)
    if "\x00" in root:
        raise UnboundDefault("Invalid default account folder")
    # Claude's implicit global file is beside .claude, not inside it. A directory
    # alone cannot identify its configuration. Old v1 snapshots are ambiguous.
    identity = (f"mesh-default-v2\0claude\0{root}\0{'explicit' if value else 'implicit'}"
                if kind == "claude" else f"mesh-default-v1\0{kind}\0{root}")
    digest = hashlib.sha256(identity.encode()).hexdigest()
    return {"root": root, "context_revision": digest,
            **({"claude_home": home} if kind == "claude" and not value else {})}


def process_default_context(kind, pid, proc_root=Path("/proc"), *, configuration_only=False):
    """Read an owned Linux process's startup environment and bind its process identity.

    Refuse a disappearing/reused process, inaccessible procfs or duplicated relevant variables.
    The caller must independently establish that this PID is the session's foreground agent.
    """
    if kind not in _KINDS:
        raise UnboundDefault("Agent process is unavailable")
    keys = {"HOME", _KINDS[kind][0], *(() if configuration_only else _OVERRIDES[kind])}
    values, binding = process_environment(pid, keys, proc_root)
    return {**default_context(kind, values), **binding}


def process_environment(pid, selected, proc_root=Path("/proc")):
    """Read only the requested keys and the incarnation of an owned process."""
    if type(pid) is not int or pid <= 0:
        raise UnboundDefault("Agent process is unavailable")
    folder = proc_root / str(pid)
    try:
        if folder.stat().st_uid != os.geteuid():
            raise UnboundDefault("Agent process has a different owner")
        def start_time():
            # comm is parenthesized and may itself contain spaces or parentheses.
            fields = (folder / "stat").read_bytes().rsplit(b")", 1)[1].split()
            return fields[19]

        started = start_time()
        with (folder / "environ").open("rb") as environment:
            raw = environment.read(2_000_001)
        if len(raw) > 2_000_000 or started != start_time() or folder.stat().st_uid != os.geteuid():
            raise UnboundDefault("Agent process identity changed")
        values = {}
        for part in raw.split(b"\0"):
            key, separator, value = part.partition(b"=")
            if not separator:
                continue
            name = os.fsdecode(key)
            if name in selected:
                if name in values:
                    raise UnboundDefault("Agent environment has duplicate keys")
                values[name] = os.fsdecode(value)
        return values, {"process_pid": pid, "process_start": started.decode("ascii")}
    except (OSError, UnicodeError, IndexError) as exc:
        raise UnboundDefault("Agent environment is unavailable") from exc


def _opencode_process_exited(process):
    try:
        state = (process / "stat").read_bytes().rsplit(b")", 1)[-1].split()[:1]
        return state in ([b"Z"], [b"X"])
    except FileNotFoundError:
        try:
            process.stat()
        except FileNotFoundError:
            return True
        return False


def opencode_profiles_idle(roots, proc_root=Path("/proc")):
    """Detect a visible OpenCode writer on a selected store, including outside Mesh.

    This observation does not serialize new process launches.
    """
    try:
        root_stats = [os.stat(root) for root in roots]
        identities = {(info.st_dev, info.st_ino) for info in root_stats}
        for process in proc_root.iterdir():
            if not process.name.isascii() or not process.name.isdecimal():
                continue
            try:
                if process.stat().st_uid != os.geteuid() or (process / "comm").read_bytes().strip() != b"opencode":
                    continue
            except FileNotFoundError:
                continue
            try:
                values, _ = process_environment(int(process.name), {"XDG_DATA_HOME", "HOME", "OPENCODE_DB"}, proc_root)
            except UnboundDefault:
                # A process can exit between reading its name and environment.
                # Unreadable live processes still make the observation inconclusive.
                if _opencode_process_exited(process):
                    continue
                raise
            # A database override can name any store.
            if values.get("OPENCODE_DB"):
                return False
            home = values.get("HOME", "")
            root = values.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
            if not os.path.isabs(root):
                if _opencode_process_exited(process):
                    continue
                return False
            try:
                info = os.stat(root)
            except FileNotFoundError:
                # A removed unrelated store cannot alias either existing selected root.
                continue
            if not stat.S_ISDIR(info.st_mode) or (info.st_dev, info.st_ino) in identities:
                return False
        return True
    except (OSError, UnboundDefault):
        return False


def read_opencode_route(address, identity):
    """Read a bounded live route from the exact Linux process, or refuse."""
    if not isinstance(address, str) or not os.path.isabs(address):
        return None
    try:
        directory = os.lstat(os.path.dirname(address))
        endpoint = os.lstat(address)
        if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid() or directory.st_mode & 0o077
                or not stat.S_ISSOCK(endpoint.st_mode) or endpoint.st_uid != os.geteuid()):
            return None
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            deadline = time.monotonic() + 0.5
            connection.settimeout(0.5)
            connection.connect(address)
            credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            pid, uid, _ = struct.unpack("3i", credentials)
            if uid != os.geteuid() or pid != identity["process_pid"]:
                return None
            wire = bytearray()
            while len(wire) < 256 and not wire.endswith(b"\n"):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                connection.settimeout(remaining)
                if not (chunk := connection.recv(256 - len(wire))):
                    return None
                wire.extend(chunk)
        _, observed = process_environment(pid, ())
        if observed != identity or not wire.endswith(b"\n"):
            return None
        report = json.loads(wire)
        if isinstance(report, dict) and set(report) == {"session", "activity"}:
            session = report["session"]
            activity = report["activity"]
            if (isinstance(session, str) and re.fullmatch(r"ses_[A-Za-z0-9]{1,96}", session)
                    and activity in (None, "idle", "running", "pending")):
                return session, activity
    except (AttributeError, OSError, ValueError, UnboundDefault):
        pass
    return None


async def read_opencode_resume_report(reader, writer, operation, conversation):
    """Return the Linux peer incarnation of a matching bounded composer report.

    The caller must compare this identity with the observed foreground agent
    of the expected PTY and verify its profile before releasing any input.
    """
    try:
        sock = writer.get_extra_info("socket")
        credentials = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        pid, uid, _gid = struct.unpack("3i", credentials)
        if uid != os.geteuid() or pid <= 0:
            return None
        wire = await asyncio.wait_for(reader.readuntil(b"\n"), 1.5)
        if len(wire) > 512 or json.loads(wire) != {"operation": operation, "session": conversation}:
            return None
        _, identity = await asyncio.to_thread(process_environment, pid, ())
        return identity
    except (AttributeError, OSError, ValueError, asyncio.IncompleteReadError,
            asyncio.LimitOverrunError, asyncio.TimeoutError):
        return None


def opencode_resume_peer_matches(identity, observed, shell_pid, profile_environment, unset):
    """Verify the resume reporter against the native foreground observation and selected profile."""
    pid = identity["process_pid"]
    if (observed.get("pid") != pid or observed.get("sid") != shell_pid
            or observed.get("comm") != "opencode"
            or type(observed.get("pgrp")) is not int or observed["pgrp"] <= 0
            or observed["pgrp"] != observed.get("tpgid")
            or observed.get("incarnation") != identity["process_start"]):
        return False
    try:
        values, current = process_environment(pid, {*profile_environment, *unset})
    except UnboundDefault:
        return False
    return (current == identity
            and all(values.get(key) == value for key, value in profile_environment.items())
            and not any(values.get(key) for key in unset))


@contextlib.asynccontextmanager
async def opencode_resume_listener(operation, conversation, verify_peer):
    """Observe one verified composer report on a fresh private socket."""
    loop = asyncio.get_running_loop()
    report = loop.create_future()
    readers = set()
    checking = asyncio.Lock()

    async def receive(reader, writer):
        task = asyncio.current_task()
        readers.add(task)
        try:
            identity = await read_opencode_resume_report(reader, writer, operation, conversation)
            if identity is None:
                return
            async with checking:
                if not report.done() and await verify_peer(identity) and not report.done():
                    writer.write(b"ok\n")
                    report.set_result(identity)
        finally:
            writer.close()
            readers.discard(task)

    with tempfile.TemporaryDirectory(prefix="mesh-oc-") as directory:
        address = str(Path(directory) / "resume.sock")
        async with await asyncio.start_unix_server(receive, path=address, limit=512) as server:
            os.chmod(address, 0o600)
            try:
                yield address, report
            finally:
                server.close()
                if not report.done():
                    report.cancel()
                for task in tuple(readers):
                    task.cancel()
                await asyncio.gather(*readers, return_exceptions=True)
