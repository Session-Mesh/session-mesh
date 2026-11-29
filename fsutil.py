# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

"""Small file helpers shared by the mesh's state files."""

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def atomic_write(path, text, mode=0o600, *, sync_dir=False):
    """Replace ``path`` with ``text`` in one step: written to a unique
    temporary file next to it, flushed, then renamed over it. A crash or a
    concurrent writer never leaves a half-written file. ``sync_dir``: also
    flush the directory, so the rename itself survives a power loss."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    if sync_dir:
        dir_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)


def atomic_create(path, text, mode=0o600):
    """Create ``path`` holding ``text`` in one step, only if nothing is there:
    written whole to a temporary file next to it, flushed, then linked under
    its name. The name never designates an empty or half-written file, and an
    existing file is left untouched. Returns whether this call created it."""
    path = Path(path)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(tmp, mode)
        try:
            os.link(tmp, path)
        except FileExistsError:
            return False
        return True
    finally:
        os.unlink(tmp)


def read_bounded(path, max_bytes):
    """The UTF-8 text of ``path`` (``~`` expanded), or None when it is longer
    than ``max_bytes``. One descriptor and ``max_bytes + 1`` bytes: no stat
    then read, so a file replaced meanwhile cannot exceed the bound. Raises
    OSError or UnicodeError like the reads it makes."""
    with Path(path).expanduser().open("rb") as handle:
        data = handle.read(max_bytes + 1)
    return None if len(data) > max_bytes else data.decode("utf-8")


def helper_command(program):
    """Resolve an installation-owned executable or its explicit absolute override."""
    import agentmcp

    if (explicit := os.environ.get(f"MESH_{program.upper().replace('-', '_')}_CMD")) is not None:
        return explicit if os.path.isabs(explicit) and os.path.isfile(explicit) else None
    dirs = [agentmcp.runtime_bin()] + ([] if os.environ.get("MESH_BIN_DIR") else [agentmcp.switch_bin()])
    return next((str(d / program) for d in dirs if (d / program).is_file()), None)


class ConversationRegistryUnreadable(RuntimeError):
    """The registry could not be decoded, and was left untouched."""


def _ocaml_int(value):
    """Match OCaml's tagged signed integer representation on this machine."""
    bits = sys.maxsize.bit_length()
    value &= (1 << bits) - 1
    return value - (1 << bits) if value >= 1 << (bits - 1) else value


def native_frame(flag, request, what, conf_dir):
    """Exchange one newline-terminated frame with ``mesh-history FLAG``; the decoded reply.

    A failed reply may follow a committed write. ``what`` names the protocol in error messages.
    """
    command = helper_command("mesh-history")
    if command is None:
        raise RuntimeError(f"mesh-history with {what} support is required")
    body = json.dumps(request, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    # The helper can be launched through a wrapper, so its immediate parent is
    # not necessarily this server. Only this process keeps the write end: EOF
    # tells the helper to abandon a pending mutation when the server dies.
    life_read, life_write = os.pipe()
    try:
        info = os.fstat(life_read)
        # OCaml's Unix.fstat represents device and inode numbers as tagged
        # machine ints. Darwin can return an unsigned inode wider than that.
        # Encode the same signed value that the native helper will observe.
        inode = _ocaml_int(info.st_ino)
        # No HOME, MESH_CACHE_DIR or MESH_HISTORY_DB: a helper too old for FLAG runs its history
        # protocol instead, which then exits before opening its database.
        run = subprocess.run([command, flag], input=body + b"\n", stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, cwd="/", pass_fds=(life_read,),
                             env={"PATH": "/usr/bin:/bin", "MESH_CONF_DIR": str(conf_dir),
                                  "MESH_CONVERSATION_LIFELINE": f"{life_read}:{_ocaml_int(info.st_dev)}:{inode}"})
    finally:
        try:
            os.close(life_read)
        finally:
            os.close(life_write)
    frame = run.stdout
    if run.returncode == 75:
        raise RuntimeError(f"mesh-history {what} lifetime signal unavailable")
    if run.returncode or not frame.endswith(b"\n") or frame.count(b"\n") != 1:
        raise RuntimeError(f"invalid mesh-history {what} response")
    try:
        response = json.loads(frame.decode())
    except ValueError:
        raise RuntimeError(f"invalid mesh-history {what} response") from None
    if (not isinstance(response, dict) or type(response.get("version")) is not int
            or response["version"] != 1):
        raise RuntimeError(f"incompatible mesh-history {what} response")
    return response


def conversation_request(op, **fields):
    """The conversation-name registry operation ``op`` on the native helper."""
    import meshpaths

    response = native_frame("--conversation-names", {"version": 1, "op": op, **fields},
                            "conversation-name", meshpaths.CONF_DIR)
    if response == {"version": 1, "error": "registry_unreadable"}:
        raise ConversationRegistryUnreadable("conversation-name registry unreadable")
    if set(response) != {"version", "result"}:
        raise RuntimeError("mesh-history conversation-name operation failed or helper is incompatible")
    return response["result"]


def conversation_optional(op, **fields):
    """Keep the primary operation working when a registry cannot be decoded.

    Other helper errors still propagate: a failed or uncertain write must not
    be mistaken for this deliberate, read-only degradation.
    """
    try:
        return conversation_request(op, **fields)
    except ConversationRegistryUnreadable:
        print(f"conversation names: registry unreadable; {op} skipped, file preserved", flush=True)
        if op == "observe" and fields.get("project", True):
            return [[] for _ in fields["sessions"]]
        return None
