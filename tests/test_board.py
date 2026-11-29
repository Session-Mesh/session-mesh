# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

"""The Python side of the whiteboard store: the request it sends and how it maps the replies.

The store itself (validation, compare-and-swap, history, restore, migration, locking and
quarantine) is the native ``mesh-history --board-store``, tested in ocaml/board_store.
"""

import pytest

import board
import fsutil


@pytest.fixture
def sent(tmp_path, monkeypatch):
    monkeypatch.setattr(board, "FILE", tmp_path / "conf" / "board.json")
    calls = []
    replies = []

    def native_frame(flag, request, what, conf_dir):
        calls.append((flag, request, what, conf_dir))
        reply = replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(fsutil, "native_frame", native_frame)
    return calls, replies, tmp_path / "conf"


def live(name="alpha", created=1.0):
    return [{"name": name, "created": created, "cwd": "/somewhere"}]


def document(version=0):
    return {"elements": [], "appState": {}, "files": {}, "version": version}


def test_request_carries_only_the_live_identities_and_the_store_directory(sent):
    calls, replies, conf = sent
    replies.append({"version": 1, "result": document()})
    junk = [{"name": True}, {"name": "x", "created": True}, {"name": "y", "created": float("nan")}, "text"]
    assert board.get("alpha", live() + junk) == document()
    flag, request, what, conf_dir = calls[0]
    assert (flag, what, conf_dir) == ("--board-store", "board-store", conf)
    assert request == {"version": 1, "op": "get", "name": "alpha",
                       "sessions": [{"name": "alpha", "created": 1.0}]}


@pytest.mark.parametrize("error,exception", [
    ({"kind": "not_live", "message": ""}, board.BoardNotLive),
    ({"kind": "conflict", "message": ""}, board.BoardConflict),
    ({"kind": "storage", "message": "Could not save the whiteboard"}, board.BoardStorageError),
    ({"kind": "value", "message": "Invalid Excalidraw document"}, ValueError),
])
def test_errors_map_to_the_exceptions_the_server_handles(sent, error, exception):
    _, replies, _ = sent
    replies.append({"version": 1, "error": error})
    with pytest.raises(exception) as raised:
        board.get("alpha", live())
    if error["message"]:
        assert str(raised.value) == error["message"]


@pytest.mark.parametrize("reply", [
    RuntimeError("helper missing"),
    OSError("exec"),
    {"version": 1},
    {"version": 1, "error": "registry_unreadable"},
    {"version": 1, "error": {"kind": "mystery", "message": "x"}},
    {"version": 1, "result": 1, "extra": 2},
])
def test_an_unusable_helper_is_a_storage_error_not_an_empty_board(sent, reply):
    _, replies, _ = sent
    replies.append(reply)
    with pytest.raises(board.BoardStorageError, match="Whiteboard storage unavailable"):
        board.get("alpha", live())


def test_arguments_the_store_cannot_read_are_sent_as_null_and_refused_there(sent):
    calls, replies, _ = sent
    replies.extend([{"version": 1, "error": {"kind": "value", "message": "Invalid whiteboard date"}}] * 3)
    for call in (lambda: board.replace("alpha", document(), live(), at=float("nan")),
                 lambda: board.replace("alpha", document(), live(), at=True),
                 lambda: board.restore("alpha", 1, 2, live(), at="soon")):
        with pytest.raises(ValueError, match="Invalid whiteboard date"):
            call()
    assert [request["at"] for _, request, _, _ in calls] == [None, None, None]


def test_a_document_that_is_not_strict_json_is_refused_without_calling_the_helper(sent):
    calls, _, _ = sent
    for bad in ({"n": float("nan")}, {"s": "\ud800"}, object()):
        with pytest.raises(ValueError, match="Invalid Excalidraw document"):
            board.replace("alpha", bad, live())
    assert calls == []


def test_a_store_that_is_not_board_json_is_refused(sent, tmp_path, monkeypatch):
    monkeypatch.setattr(board, "FILE", tmp_path / "other.json")
    with pytest.raises(board.BoardStorageError):
        board.get("alpha", live())


def test_updated_reference_contains_no_document_data():
    assert board.updated_envelope("alpha", 7, 1.5) == {
        "v": 0, "type": "board.updated", "source": "alpha",
        "object": {"kind": "board", "id": "alpha", "version": 7}, "at": 1.5,
    }
