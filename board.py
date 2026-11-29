# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

"""Private, versioned Excalidraw documents bound to mesh session identities.

The ptyhost can reuse a name.  A document is consequently keyed by the pair
``(name, created)`` rather than by the human-visible name alone.  The store
(validation, compare-and-swap, history, restore, migration, locking and
quarantine of an unreadable file) is the native ``mesh-history --board-store``
program; this module sends it one request per call, with the live session list,
and maps its replies to the exceptions the server handles.  It does no network
I/O and deliberately does not publish updates: a later change can consume
:func:`updated_envelope` without learning document contents.
"""

import json
import math
import time

import fsutil
import meshpaths

FILE = meshpaths.CONF_DIR / "board.json"


class BoardNotLive(Exception):
    """The requested name is not a current ptyhost session."""


class BoardConflict(Exception):
    """A compare-and-swap version did not match the stored document."""


class BoardStorageError(Exception):
    """The private board store could not be safely locked or preserved."""


def _live(sessions):
    return {entry["name"]: entry["created"] for entry in sessions
            if isinstance(entry, dict) and isinstance(entry.get("name"), str)
            and isinstance(entry.get("created"), (int, float))
            and not isinstance(entry.get("created"), bool) and math.isfinite(entry["created"])}


def _sessions(sessions):
    return [{"name": name, "created": created} for name, created in _live(sessions).items()]


def _number(value):
    """A finite number as is, anything else as null: the native side refuses it with the right message."""
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return value
    return None


def _json_safe(value):
    """The value if it is strict JSON, else null (the native side refuses a null argument)."""
    try:
        json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, RecursionError):
        return None
    return value


def _request(op, **fields):
    if FILE.name != "board.json":
        raise BoardStorageError("Whiteboard storage unavailable")
    try:
        response = fsutil.native_frame("--board-store", {"version": 1, "op": op, **fields},
                                       "board-store", FILE.parent)
    except (RuntimeError, OSError):
        raise BoardStorageError("Whiteboard storage unavailable") from None
    error = response.get("error")
    if set(response) == {"version", "result"}:
        return response["result"]
    if set(response) != {"version", "error"} or not isinstance(error, dict):
        raise BoardStorageError("Whiteboard storage unavailable")
    kind, message = error.get("kind"), error.get("message")
    if kind == "not_live":
        raise BoardNotLive()
    if kind == "conflict":
        raise BoardConflict()
    if kind == "value" and isinstance(message, str):
        raise ValueError(message)
    if kind == "storage" and isinstance(message, str):
        raise BoardStorageError(message)
    raise BoardStorageError("Whiteboard storage unavailable")


def get(name, sessions):
    return _request("get", name=name, sessions=_sessions(sessions))


def replace(name, document, sessions, provenance="owner", at=None):
    """CAS-write a validated document and return its incremented copy."""
    if _json_safe(document) is None:
        raise ValueError("Invalid Excalidraw document")
    at = time.time() if at is None else at
    return _request("replace", name=name, document=document, provenance=_json_safe(provenance),
                    at=_number(at), sessions=_sessions(sessions))


def transfer(old_name, old_created, new_name, new_created):
    """Move an offered lost board to exactly the session just recreated."""
    return _request("transfer", old_name=old_name, old_created=_number(old_created),
                    new_name=new_name, new_created=_number(new_created))


def revisions(name, sessions):
    """Safe metadata for historical documents and the current document."""
    return _request("revisions", name=name, sessions=_sessions(sessions))


def revision(name, version, sessions):
    """Return only safe summary metadata for one retained revision."""
    return _request("revision", name=name, revision=_json_safe(version), sessions=_sessions(sessions))


def revision_diff(name, before_version, after_version, sessions):
    return _request("revision_diff", name=name, before=_json_safe(before_version),
                    after=_json_safe(after_version), sessions=_sessions(sessions))


def latest_change(name, sessions):
    """Return the newest retained structural transition, never board content.

    This is intentionally one fixed self-scoped read for an agent that was
    explicitly asked to inspect a human change.  A missing predecessor or an
    ambiguous structural comparison is unavailable rather than guessed.
    """
    return _request("latest_change", name=name, sessions=_sessions(sessions))


def restore(name, version, expected_version, sessions, provenance="mcp-session", at=None):
    """CAS-restore one retained snapshot as a new current revision.

    The restored document never leaves the store.  It is copied into a new
    version, so a later restore cannot silently overwrite an intervening draw.
    """
    at = time.time() if at is None else at
    return _request("restore", name=name, revision=_json_safe(version),
                    expected_revision=_json_safe(expected_version), provenance=_json_safe(provenance),
                    at=_number(at), sessions=_sessions(sessions))


def remove(name, created):
    """Forget one identity after an explicit kill or discarded restore offer."""
    return _request("remove", name=name, created=_number(created))


def updated_envelope(name, version, at):
    """A content-free reference for the future event/MCP integration."""
    return {"v": 0, "type": "board.updated", "source": name,
            "object": {"kind": "board", "id": name, "version": version}, "at": at}
