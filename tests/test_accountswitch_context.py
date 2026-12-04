# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (c) 2026 Atacama <contact@atacama.tech>

import hashlib
import json
import os
import asyncio
import subprocess
import sys
from types import SimpleNamespace

import pytest
from aiohttp import web

import accountswitch
import respawn
import server


def test_account_signature_changes_when_configuration_directory_permissions_change(tmp_path, monkeypatch):
    conf = tmp_path / "mesh"
    conf.mkdir(mode=0o700)
    (conf / "backend-profiles.json").write_text("{}")
    monkeypatch.setattr(server, "CONF_DIR", conf)
    monkeypatch.setattr(server, "ACCOUNTS_FILE", conf / "accounts.json")
    before = server._accounts_signature()
    conf.chmod(0o770)
    assert server._accounts_signature() != before


async def test_account_cache_recovers_after_only_directory_permissions_are_repaired(tmp_path, monkeypatch):
    conf = tmp_path / "mesh"
    conf.mkdir(mode=0o770)
    conf.chmod(0o770)
    (conf / "backend-profiles.json").write_text("{}")
    monkeypatch.setattr(server, "CONF_DIR", conf)
    monkeypatch.setattr(server, "ACCOUNTS_FILE", conf / "accounts.json")
    monkeypatch.setattr(server, "_ACCOUNTS", {"signature": "not read yet", "accounts": [],
                                               "launch_profiles": None, "protected": None, "file": "absent"})
    monkeypatch.setattr(server, "_ACCOUNTS_REFRESH", (None, None))
    monkeypatch.setattr(server, "_protected_folders", lambda *_args: [])
    monkeypatch.setattr(server.view, "deny_account_files", lambda *_args: None)
    calls = []

    async def helper(*_args, **_kwargs):
        calls.append(conf.stat().st_mode & 0o777)
        if calls[-1] & 0o077:
            raise server.AccountsUnavailable("unsafe root", "unsafe-root")
        return {"accounts": [], "protected_roots": [], "launch_profiles": []}

    monkeypatch.setattr(server, "_accounts_program", helper)
    await server.declared_accounts()
    assert server._ACCOUNTS["file"] == "refused"
    conf.chmod(0o700)
    await server.declared_accounts()
    assert server._ACCOUNTS["file"] == "ok"
    assert calls == [0o770, 0o700]


def test_profiled_pi_is_refused_before_lookup_but_default_pi_is_unchanged(monkeypatch):
    monkeypatch.setattr(server, "_native_profile_mode", lambda: False)
    assert asyncio.run(server._profile_launch_context(None, "pi")) is None
    with pytest.raises(web.HTTPConflict) as launch:
        asyncio.run(server._profile_launch_context("work", "pi", "a" * 64))
    assert launch.value.text == server.PI_PROFILE_UNAVAILABLE
    with pytest.raises(web.HTTPConflict) as restart:
        asyncio.run(server._restart_profile_context({"meta": {}}, "work", "pi", None))
    assert restart.value.text == server.PI_PROFILE_UNAVAILABLE
    assert asyncio.run(server._restart_profile_context({"meta": {}}, None, "pi", None)) is None


def test_default_context_binds_actual_home():
    result = accountswitch.default_context("codex", {"HOME": "/tmp/alice"})
    assert result == {"root": "/tmp/alice/.codex", "context_revision": hashlib.sha256(
        b"mesh-default-v1\0codex\0/tmp/alice/.codex").hexdigest()}
    assert accountswitch.default_context("codex", {"HOME": "/tmp/alice", "CODEX_HOME": "/other"})["root"] == "/other"


@pytest.mark.parametrize("env", [
    {"HOME": "/tmp/alice", "CODEX_HOME": "relative"},
    {"HOME": "relative"},
    {"HOME": "/tmp/alice", "OPENAI_API_KEY": "secret"},
    {"HOME": "/tmp/alice", "CODEX_HOME": "/bad\0folder"},
])
def test_ambiguous_default_is_refused(env):
    with pytest.raises(accountswitch.UnboundDefault):
        accountswitch.default_context("codex", env)


def test_process_reads_only_selected_variables_and_refuses_duplicates(tmp_path):
    proc = tmp_path / "123"
    proc.mkdir()
    (proc / "stat").write_text("123 (codex test) " + " ".join(["S"] * 19 + ["1234"]))
    environment = proc / "environ"
    environment.write_bytes(b"HOME=/tmp/alice\0IRRELEVANT_SECRET=secret\0")
    result = accountswitch.process_default_context("codex", 123, tmp_path)
    assert result["root"] == "/tmp/alice/.codex"
    assert "secret" not in str(result)
    environment.write_bytes(b"HOME=/tmp/alice\0HOME=/tmp/bob\0")
    with pytest.raises(accountswitch.UnboundDefault):
        accountswitch.process_default_context("codex", 123, tmp_path)


def test_actual_process_home_is_observed():
    # The process environment seen via procfs is the environment at process start.
    if not os.path.isdir("/proc/self"):
        pytest.skip("procfs unavailable")
    try:
        result = accountswitch.process_default_context("codex", os.getpid())
    except accountswitch.UnboundDefault:
        pytest.skip("current process has an ambiguous account environment")
    assert result["root"].startswith("/")


def test_server_binds_default_to_linux_observed_agent(monkeypatch):
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="linux"))
    observed = {"type": "codex", "pid": 42, "foreground": True}
    selected = {**accountswitch.default_context("codex", {"HOME": "/tmp/alice"}),
                "process_pid": 42, "process_start": "1234"}
    monkeypatch.setattr(accountswitch, "process_default_context", lambda kind, pid: selected)
    context = asyncio.run(server._switch_profile_context("default", "codex", observed_agent=observed))
    assert context["env"] == {"CODEX_HOME": "/tmp/alice/.codex"}
    assert context["context_revision"] == selected["context_revision"]
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_profile_context("default", "codex", "0" * 64, observed))
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_profile_context("default", "codex", observed_agent={**observed, "foreground": False}))

def test_darwin_native_switch_qualifies_supported_agents(monkeypatch):
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", False)
    assert all(server._native_switch_platform_qualified(kind) for kind in ("codex", "claude", "pi"))
    assert not any(server._native_switch_platform_qualified(kind)
                   for kind in ("opencode", None))


@pytest.mark.parametrize("case", ["default_home", "wrong_terminal", "named_mismatch", "invalid_reply"])
def test_darwin_account_confirmation_is_bound_to_the_original_terminal(monkeypatch, case):
    calls = []
    observed = {"type": "codex", "pid": 42, "foreground": True}
    source = {"pid": 40}

    async def host(message):
        assert message == {"op": "processes", "pids": [42]}
        return {"version": 1, "complete": True, "errors": [],
                "processes": [{"pid": 42, "sid": 41 if case == "wrong_terminal" else 40, "incarnation": "1234"}]}

    async def accounts(*args, request):
        assert args == ("confirm-environment", "42", "1234")
        calls.append(request)
        return {"matches": "true" if case == "invalid_reply" else request["key"] == "HOME"}

    monkeypatch.setattr(server, "host", host)
    monkeypatch.setattr(server, "_accounts_program", accounts)

    async def observe():
        return await server._darwin_switch_observation(source, observed, "codex", "/tmp/account/.codex",
                                                       default_home=None if case == "named_mismatch" else "/tmp/account")

    if case != "default_home":
        error = web.HTTPConflict if case == "wrong_terminal" else accountswitch.UnboundDefault
        with pytest.raises(error):
            asyncio.run(observe())
        assert [request["key"] for request in calls] == ([] if case == "wrong_terminal" else ["CODEX_HOME"])
        return
    assert asyncio.run(observe()) == {"process_pid": 42, "process_start": "1234"}
    assert [(request["key"], request["expected"]) for request in calls] == [
        ("CODEX_HOME", "/tmp/account/.codex"), ("HOME", "/tmp/account")]
    assert "CODEX_HOME" in calls[1]["unset"]
    assert "OPENAI_API_KEY" in calls[0]["unset"] and "OPENAI_API_KEY" in calls[1]["unset"]



@pytest.mark.parametrize("agent,variable,directory", [
    ("codex", "CODEX_HOME", ".codex"),
    ("claude", "CLAUDE_CONFIG_DIR", ".claude"),
])
@pytest.mark.parametrize("matches_home", [True, False])
def test_darwin_default_switch_with_explicit_server_root(monkeypatch, agent, variable, directory, matches_home):
    home = "/tmp/owner"
    root = f"{home}/{directory}" if matches_home else "/tmp/other"
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setattr(server, "os", SimpleNamespace(environ={"HOME": home, variable: root}, path=os.path))

    async def observe(_source, _observed, kind, expected_root, *, default_home, configuration_only=False):
        assert kind == agent and expected_root == root
        assert default_home == (home if matches_home and agent == "codex" else None)
        if default_home is None:
            raise accountswitch.UnboundDefault("Agent account folder differs from the recorded profile")
        return {"process_pid": 42, "process_start": "1234"}

    monkeypatch.setattr(server, "_darwin_switch_observation", observe)
    observed = {"type": agent, "pid": 42, "foreground": True}
    if matches_home and agent == "codex":
        context = asyncio.run(server._switch_profile_context("default", agent, observed_agent=observed))
        assert context["roots"]["config"] == root
    else:
        with pytest.raises(web.HTTPConflict):
            asyncio.run(server._switch_profile_context("default", agent, observed_agent=observed))


def test_approved_native_switch_does_not_fall_back_when_registry_disappears(monkeypatch):
    events = []
    item = {"source": {"agent": "codex"}, "from_account": "default", "account": "work",
            "switch_binding": {"backend": "codex", "conversation": "12345678-abcd", "agent_pid": 123,
                               "agent_start": "1234", "source": {"id": "default", "context_revision": "a" * 64},
                               "target": {"id": "work", "context_revision": "b" * 64}}}
    raw = {"name": "synthetic", "created": 1, "cwd": "/tmp", "meta": {}}
    monkeypatch.setattr(server, "_native_profile_mode", lambda: False)

    async def replace(*args, **kwargs):
        events.append("stopped-or-carried")
        return "synthetic"

    monkeypatch.setattr(server, "replace_session", replace)
    monkeypatch.setattr(respawn, "forget_live", lambda *args: None)
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_session(item, raw, "synthetic-conversation", ["codex"]))
    assert events == []


def test_native_switch_preserves_http_refusal_without_legacy_phase(monkeypatch):
    monkeypatch.setattr(server, '_native_profile_mode', lambda: True)
    monkeypatch.setattr(server, 'NATIVE_SWITCH_QUALIFIED', True)
    monkeypatch.setattr(server, '_conversation_found_in_root', lambda *_args: True)
    async def context(name, *_args):
        return {'id': name, 'context_revision': 'a' * 64, 'process_pid': 123,
                'process_start': '456', 'roots': {'config': '/tmp'}}
    async def replace(*_args, **_kwargs):
        raise web.HTTPConflict(text='native source unchanged')
    monkeypatch.setattr(server, '_switch_profile_context', context)
    monkeypatch.setattr(server, 'replace_session', replace)
    binding = {'backend': 'codex', 'conversation': '12345678-abcd', 'agent_pid': 123, 'agent_start': '456',
               'source': {'id': 'default', 'context_revision': 'a' * 64},
               'target': {'id': 'work', 'context_revision': 'b' * 64}}
    item = {'id': 'request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work',
            'switch_binding': binding}
    raw = {'name': 'session', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert error.value.text == 'native source unchanged'


def test_helper_snapshot_works_without_python_311_file_digest(monkeypatch, tmp_path):
    path = tmp_path / 'helper'
    path.write_bytes(b'fixture')
    monkeypatch.delattr(server.hashlib, 'file_digest', raising=False)
    assert server._carry_helper_snapshot(str(path))[2] == server.hashlib.sha256(b'fixture').digest()


def test_helper_snapshot_rejects_oversized_file(tmp_path):
    path = tmp_path / 'helper'
    with path.open('wb') as output:
        output.truncate(128 * 1024 * 1024 + 1)
    with pytest.raises(server.AccountsUnavailable):
        server._carry_helper_snapshot(str(path))


def test_legacy_switch_marker_survives_process_death_and_blocks_reentry(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    code = ("import pathlib,sys,server; server.CONF_DIR=pathlib.Path(sys.argv[1]); "
            "server._legacy_switch_begin({'id':'crashed'}, {'name':'session','created':1}); "
            "print('ready',flush=True); input()")
    child = subprocess.Popen([sys.executable, '-c', code, str(tmp_path)], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, text=True)
    try:
        assert child.stdout.readline().strip() == 'ready'
        with pytest.raises(web.HTTPConflict):
            server._legacy_switch_begin({'id': 'next'}, {'name': 'session', 'created': 1})
        child.kill()
        child.wait(timeout=5)
        marker = tmp_path / '.backend-profiles.legacy-switch'
        assert marker.exists()
        with pytest.raises(web.HTTPConflict):
            server._legacy_switch_begin({'id': 'next'}, {'name': 'session', 'created': 1})
        marker.unlink()  # Explicit operator reconciliation in this fixture.
        lease = server._legacy_switch_begin({'id': 'next'}, {'name': 'session', 'created': 1})
        server._legacy_switch_end(lease, completed=True)
        assert not marker.exists()
    finally:
        if child.poll() is None:
            child.kill()
            child.wait(timeout=5)


def test_legacy_switch_keeps_marker_on_uncertain_outcome(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    lease = server._legacy_switch_begin({'id': 'uncertain'}, {'name': 'session', 'created': 1})
    server._legacy_switch_end(lease, completed=False)
    assert (tmp_path / '.backend-profiles.legacy-switch').exists()
    with pytest.raises(web.HTTPConflict):
        server._legacy_switch_begin({'id': 'next'}, {'name': 'session', 'created': 1})


def test_legacy_switch_excludes_real_migrator_during_and_after_uncertain_outcome(monkeypatch, tmp_path):
    profile = os.environ.get('MESH_PROFILE_CMD')
    if not profile:
        if os.environ.get('MESH_REQUIRE_MESH_PROFILE') == '1':
            pytest.fail('MESH_PROFILE_CMD is required')
        pytest.skip('MESH_PROFILE_CMD not configured')
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    env = {**os.environ, 'MESH_CONF_DIR': str(tmp_path)}
    lease = server._legacy_switch_begin({'id': 'request'}, {'name': 'session', 'created': 1})
    def migration():
        result = subprocess.run([profile, 'migrate'], env=env, capture_output=True, text=True, timeout=10)
        assert result.returncode != 0
        assert json.loads(result.stdout)['code'] == 'migration-busy'
    try:
        migration()
    finally:
        server._legacy_switch_end(lease, completed=False)
    migration()
    assert not (tmp_path / 'backend-profiles.json').exists()


def test_cancelled_legacy_switch_preserves_marker_without_replay(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    executable = tmp_path / 'helper'
    executable.write_bytes(b'fixture')
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    calls = []
    async def helper(*args, **kwargs):
        assert args == ('carry-capabilities',)
        return {'version': 1, 'legacy_only': True}
    async def replace(*args, **kwargs):
        calls.append('stop-outcome-unknown')
        raise asyncio.CancelledError()
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'session', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert calls == ['stop-outcome-unknown']
    assert (tmp_path / '.backend-profiles.legacy-switch').exists()
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert calls == ['stop-outcome-unknown']


def test_legacy_switch_removes_marker_on_proven_pre_stop_refusal(monkeypatch, tmp_path):
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    executable = tmp_path / 'helper'
    executable.write_bytes(b'fixture')
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    async def helper(*args, **kwargs): return {'version': 1, 'legacy_only': True}
    async def replace(*args, **kwargs): raise web.HTTPConflict(text='source unchanged')
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'session', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert not (tmp_path / '.backend-profiles.legacy-switch').exists()


def test_legacy_switch_detects_configuration_directory_replacement(monkeypatch, tmp_path):
    root = tmp_path / 'configuration'
    root.mkdir()
    monkeypatch.setattr(server, 'CONF_DIR', root)
    lease = server._legacy_switch_begin({'id': 'request'}, {'name': 'session', 'created': 1})
    old = tmp_path / 'old-configuration'
    root.rename(old)
    root.mkdir()
    try:
        with pytest.raises(OSError):
            server._legacy_verify_directory(lease[1], lease[2])
    finally:
        server._legacy_switch_end(lease, completed=False)
    assert (old / '.backend-profiles.legacy-switch').exists()


def test_legacy_switch_refuses_replaced_directory_after_helper_snapshot(monkeypatch, tmp_path):
    root, old = tmp_path / 'configuration', tmp_path / 'old-configuration'
    root.mkdir()
    monkeypatch.setattr(server, 'CONF_DIR', root)
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'work_command', lambda _name: '/fixture')
    observed = []
    async def helper(*args, **kwargs):
        observed.append(args[0])
        return {'version': 1, 'legacy_only': True}
    async def replace(*args, switch, **kwargs):
        server._LEGACY_SWITCH_PHASE.get()['effect_started'] = True
        await switch[1]()
    # Count snapshots separately from calls to the helper.
    snapshots = []
    def snapshot_counted(path):
        snapshots.append(path)
        if len(snapshots) == 2:
            root.rename(old)
            root.mkdir()
        return ('/fixture', 'identity', b'digest')
    monkeypatch.setattr(server, '_carry_helper_snapshot', snapshot_counted)
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'session', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert observed == ['carry-capabilities']
    assert (old / '.backend-profiles.legacy-switch').exists()


def test_legacy_start_refuses_directory_replaced_during_preparation(monkeypatch, tmp_path):
    root, old = tmp_path / 'configuration', tmp_path / 'old-configuration'
    root.mkdir()
    monkeypatch.setattr(server, 'CONF_DIR', root)
    lease = server._legacy_switch_begin({'id': 'request'}, {'name': 'session', 'created': 1})
    token = server._LEGACY_SWITCH_PHASE.set({'effect_started': True, 'directory': lease[1], 'identity': lease[2]})
    calls = []
    def clear(*_args):
        root.rename(old)
        root.mkdir()
    monkeypatch.setattr(server.claudewake, 'clear_socket', clear)
    monkeypatch.setattr(server.claudewake, 'launch_command', lambda *_args: 'claude')
    async def host(*_args, **_kwargs): calls.append('start')
    monkeypatch.setattr(server, 'host', host)
    try:
        with pytest.raises(web.HTTPConflict):
            asyncio.run(server._start_in_place({'name': 'session', 'meta': {}}, 2, '/tmp', 'claude',
                                               'claude', 'claude', None, None, None, {}))
        assert calls == []
    finally:
        server._LEGACY_SWITCH_PHASE.reset(token)
        server._legacy_switch_end(lease, completed=False)
    assert (old / '.backend-profiles.legacy-switch').exists()


def test_helper_snapshot_refuses_fifo_without_waiting(tmp_path):
    path = tmp_path / 'helper'
    os.mkfifo(path)
    with pytest.raises(server.AccountsUnavailable):
        server._carry_helper_snapshot(str(path))


def test_legacy_switch_requires_legacy_resolver_at_carry(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    executable = tmp_path / 'mesh-platform'
    executable.write_bytes(b'fixture')
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    monkeypatch.setattr(respawn, 'forget_live', lambda *args: None)
    async def helper(*args, **kwargs):
        calls.append(args)
        if args == ('carry-capabilities',):
            return {'version': 1, 'legacy_only': True}
        return {'carried': {'replaced': 0}}
    async def replace(*args, switch, **kwargs):
        await switch[1]()
        return 'synthetic'
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'test-request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'synthetic', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    assert asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))['account'] == 'work'
    assert calls[0] == ('carry-capabilities',)
    assert calls[1][0] == 'carry' and calls[1][-1] == '--legacy-only'


@pytest.mark.parametrize('reply', [None, {}, {'version': 1, 'legacy_only': False},
                                   {'version': True, 'legacy_only': True}])
def test_legacy_switch_refuses_old_or_invalid_helper_before_stop(monkeypatch, reply, tmp_path):
    calls = []
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    executable = tmp_path / 'mesh-platform'
    executable.write_bytes(b'fixture')
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    async def helper(*args, **kwargs):
        if reply is None:
            raise server.AccountsUnavailable('old helper')
        return reply
    async def replace(*args, **kwargs):
        calls.append('stopped')
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'test-request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'synthetic', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert 'nothing was stopped' in error.value.text
    assert calls == []


@pytest.mark.parametrize('replacement', ['rename', 'in_place'])
def test_legacy_switch_refuses_changed_helper_before_carry(monkeypatch, tmp_path, replacement):
    executable = tmp_path / 'mesh-platform'
    executable.write_bytes(b'new-helper')
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    calls = []
    async def helper(*args, **kwargs):
        calls.append(args)
        assert args == ('carry-capabilities',)
        return {'version': 1, 'legacy_only': True}
    async def replace(*args, switch, **kwargs):
        if replacement == 'rename':
            other = tmp_path / 'replacement'
            other.write_bytes(b'old-helper')
            other.replace(executable)
        else:
            executable.write_bytes(b'old-helper')
        await switch[1]()
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'test-request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'synthetic', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(server.AccountsUnavailable) as error:
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert error.value.code == 'profile-context-changed'
    assert calls == [('carry-capabilities',)]


def test_legacy_switch_keeps_versioned_helper_after_current_link_moves(monkeypatch, tmp_path):
    first, second, current = tmp_path / 'first', tmp_path / 'second', tmp_path / 'current'
    first.write_bytes(b'first-helper')
    second.write_bytes(b'second-helper')
    current.symlink_to(first)
    monkeypatch.setattr(server, 'work_command', lambda _name: str(current))
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    monkeypatch.setattr(respawn, 'forget_live', lambda *args: None)
    calls = []
    async def helper(*args, **kwargs):
        calls.append((args, kwargs['program']))
        if args == ('carry-capabilities',):
            current.unlink()
            current.symlink_to(second)
            return {'version': 1, 'legacy_only': True}
        return {'carried': {'replaced': 0}}
    async def replace(*args, switch, **kwargs):
        await switch[1]()
        return 'synthetic'
    monkeypatch.setattr(server, '_accounts_program', helper)
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'test-request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'synthetic', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert len(calls) == 2 and all(program == str(first) for _, program in calls)


def test_legacy_switch_never_runs_replaced_real_helper(monkeypatch, tmp_path):
    executable, marker = tmp_path / 'mesh-platform', tmp_path / 'ran-old'
    executable.write_text('#!/bin/sh\nprintf \'{"version":1,"legacy_only":true}\\n\'\n')
    executable.chmod(0o700)
    monkeypatch.setattr(server, 'work_command', lambda _name: str(executable))
    monkeypatch.setattr(server, '_native_profile_mode', lambda: False)
    monkeypatch.setattr(server, 'CONF_DIR', tmp_path)
    async def replace(*args, switch, **kwargs):
        old = tmp_path / 'old-helper'
        old.write_text(f'#!/bin/sh\nprintf ran > {marker}\n')
        old.chmod(0o700)
        old.replace(executable)
        await switch[1]()
    monkeypatch.setattr(server, 'replace_session', replace)
    item = {'id': 'test-request', 'source': {'agent': 'codex'}, 'from_account': 'default', 'account': 'work'}
    raw = {'name': 'synthetic', 'created': 1, 'cwd': '/tmp', 'meta': {}}
    with pytest.raises(server.AccountsUnavailable) as error:
        asyncio.run(server._switch_session(item, raw, '12345678-abcd', ['codex']))
    assert error.value.code == 'profile-context-changed'
    assert not marker.exists()


@pytest.mark.parametrize('scenario', ['carry_failure', 'carry_uncertain', 'target_refused', 'target_timeout'])
def test_legacy_carry_and_start_failures_keep_the_outcome(monkeypatch, scenario):
    async def no_context(*_args, **_kwargs): return None
    async def environment(*_args, **_kwargs): return {}
    async def prepared(_agent, command, _cwd, _context): return command, None, None
    async def no_op(*_args, **_kwargs): return None
    async def host(request):
        if request['op'] == 'list':
            return [{'name': 'standby', 'created': 2, 'meta': {'nonce': 'nonce'}}]
        return {'ok': True}
    calls = []
    async def new_session(*_args, **_kwargs):
        calls.append('new')
        if len(calls) == 1:
            return 'standby'
        raise web.HTTPServiceUnavailable(text='restart failed')
    async def carry():
        if scenario == 'carry_failure':
            raise server.AccountsUnavailable('original carry failure', 'carry_failed')
        if scenario == 'carry_uncertain':
            raise server.AccountsUnavailable('malformed carry reply', None)
    async def start(*_args, **_kwargs):
        if scenario == 'target_timeout':
            raise asyncio.TimeoutError()
        raise web.HTTPServiceUnavailable(text='target start refused')
    monkeypatch.setattr(server, '_restart_profile_context', no_context)
    monkeypatch.setattr(server, 'account_environment', environment)
    monkeypatch.setattr(server, '_prepared_launch', prepared)
    monkeypatch.setattr(server.sessiontoken, 'new_nonce', lambda: 'nonce')
    monkeypatch.setattr(server, 'new_session', new_session)
    monkeypatch.setattr(server, '_start_replacement', start)
    monkeypatch.setattr(server, 'host', host)
    for name in ('_confirm_standby', '_arrangement_of', '_carry_arrangement', '_wait_source_gone'):
        monkeypatch.setattr(server, name, no_op)
    expected = server.AccountSwitchRecoveryFailed if scenario in ('carry_failure', 'carry_uncertain') else server.AccountSwitchTargetStartUnconfirmed
    with pytest.raises(expected) as failure:
        asyncio.run(server._replace_with_new_session('original', 1, 'original', '/tmp', 'codex', 'codex',
                                                     'codex', None, ('work', carry), None))
    if scenario == 'carry_failure':
        assert failure.value.code == 'carry_failed'
        assert str(failure.value) == 'original carry failure'
        assert failure.value.target_copy_remains is False
        assert len(calls) == 2
    elif scenario == 'carry_uncertain':
        assert failure.value.target_copy_uncertain is True
        assert len(calls) == 1, 'uncertain carry must not restart the source'
    else:
        assert failure.value.name == 'standby'
        assert len(calls) == 1, 'do not automatically restart the source after an uncertain target start'


def test_legacy_in_place_uncertain_carry_never_restarts_source(monkeypatch):
    async def no_context(*_args, **_kwargs): return None
    async def environment(*_args, **_kwargs): return {}
    async def prepared(_agent, command, _cwd, _context): return command, None, None
    async def stop(*_args, **_kwargs): return 2
    async def no_op(*_args, **_kwargs): return None
    async def carry(): raise server.AccountsUnavailable('malformed carry reply', None)
    calls = []
    async def start(*_args, **_kwargs): calls.append('started')
    for name, value in [('_restart_profile_context', no_context), ('account_environment', environment),
                        ('_prepared_launch', prepared), ('_stop_agent', stop), ('_arrangement_of', no_op),
                        ('_carry_arrangement', no_op), ('_start_in_place', start)]:
        monkeypatch.setattr(server, name, value)
    source = {'name': 'session', 'created': 1}
    with pytest.raises(server.AccountSwitchRecoveryFailed) as error:
        asyncio.run(server._relaunch_in_place(source, '/tmp', 'codex', 'codex', 'codex', switch=('work', carry)))
    assert error.value.target_copy_uncertain is True
    assert calls == []


@pytest.mark.parametrize("scenario", ["success", "carry_failure", "target_changed", "source_changed", "target_changed_during_launch", "restart_fails_after_carry_failure", "restart_fails_after_copy", "uncertain_carry", "uncertain_carry_restart_fails", "target_start_refused", "target_start_timeout"])
def test_in_place_switch_starts_only_bound_target_or_bound_source(monkeypatch, scenario):
    source_context = {"id": "default", "env": {"CODEX_HOME": "/tmp/source"}, "context_revision": "a" * 64,
                      "process_pid": 123, "process_start": "456"}
    target_context = {"id": "work", "env": {"CODEX_HOME": "/tmp/target"}, "context_revision": "b" * 64}
    source = {"name": "session", "created": 1, "meta": {}, "pty_capabilities": ["agent_relaunch_bound_v1"]}
    events = []

    async def validate(*_args):
        events.append("validate")

    async def prepared(_agent, command, _cwd, _context):
        return command, None, None

    async def arrangement(*_args):
        return None

    async def stop(*_args, **_kwargs):
        events.append("stop")
        return 2

    async def carry():
        events.append("carry")
        if scenario in ("carry_failure", "restart_fails_after_carry_failure"):
            raise server.AccountsUnavailable("failed", "carry_failed")
        if scenario in ("uncertain_carry", "uncertain_carry_restart_fails"):
            raise server.AccountsUnavailable("invalid helper reply", None)

    async def context(*_args):
        events.append("target-check")
        if scenario in ("target_changed", "restart_fails_after_copy"):
            raise web.HTTPConflict(text="changed")
        return target_context

    async def start(*_args, context=None, expected_identity=None, validate_default_target=False, **_kwargs):
        events.append(("start", context["id"], context["env"]["CODEX_HOME"]))
        if scenario in ("restart_fails_after_carry_failure", "restart_fails_after_copy", "uncertain_carry_restart_fails") and context["id"] == "default":
            raise web.HTTPServiceUnavailable(text="restart unavailable")
        if scenario == "target_changed_during_launch" and context["id"] == "work":
            raise server.AccountContextChanged()
        if scenario == 'target_start_refused' and context['id'] == 'work':
            raise web.HTTPServiceUnavailable(text='host refused')
        if scenario == 'target_start_timeout' and context['id'] == 'work':
            raise asyncio.TimeoutError()

    monkeypatch.setattr(server, "_validate_native_switch", validate)
    identities = {"default": 0, "work": 0}

    def identity(context):
        key = context["id"]
        identities[key] += 1
        return "replaced" if scenario == "source_changed" and key == "default" and identities[key] > 1 else key

    monkeypatch.setattr(server, "_switch_root_identity", identity)
    monkeypatch.setattr(server, "_prepared_launch", prepared)
    monkeypatch.setattr(server, "_arrangement_of", arrangement)
    monkeypatch.setattr(server, "_carry_arrangement", arrangement)
    monkeypatch.setattr(server, "_stop_agent", stop)
    monkeypatch.setattr(server, "_switch_profile_context", context)
    monkeypatch.setattr(server, "_start_in_place", start)
    switch = ("work", carry, source_context, target_context)
    if scenario in ('target_start_refused', 'target_start_timeout'):
        with pytest.raises(server.AccountSwitchTargetStartUnconfirmed):
            asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch))
        assert events == ['validate', 'stop', 'carry', 'target-check', ('start', 'work', '/tmp/target')]
    elif scenario == "source_changed":
        with pytest.raises(server.AccountSwitchRecoveryFailed) as error:
            asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch))
        assert error.value.code == 'profile-context-changed'
        assert events == ["validate", "stop"]
    elif scenario in ('uncertain_carry', 'uncertain_carry_restart_fails'):
        with pytest.raises(server.AccountSwitchRecoveryFailed) as error:
            asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch))
        assert error.value.target_copy_uncertain is True and error.value.target_copy_remains is True
        assert events == ['validate', 'stop', 'carry'], 'an uncertain carry must not trigger a source or target launch'
    elif scenario in ("restart_fails_after_carry_failure", "restart_fails_after_copy"):
        with pytest.raises(server.AccountSwitchRecoveryFailed) as error:
            asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch))
        assert error.value.code == ('profile-context-changed' if scenario == 'restart_fails_after_copy' else 'carry_failed')
        assert error.value.target_copy_remains is (scenario != 'restart_fails_after_carry_failure')
        assert error.value.target_copy_uncertain is False
        assert ('start', 'default', '/tmp/source') in events
    elif scenario != "success":
        with pytest.raises(server.AccountSwitchUndone) as error:
            asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch))
        assert error.value.target_copy_remains is (scenario in ("target_changed", "target_changed_during_launch"))
        if error.value.target_copy_remains:
            assert "target copy remains" in server._switch_undone_text("default", error.value)
        assert events == ["validate", "stop", "carry", *(["target-check"] if scenario in ("target_changed", "target_changed_during_launch") else []),
                          *([("start", "work", "/tmp/target")] if scenario == "target_changed_during_launch" else []),
                          ("start", "default", "/tmp/source")]
    else:
        assert asyncio.run(server._relaunch_in_place(source, "/tmp", "codex", "codex", "codex", None, switch)) == "session"
        assert events == ["validate", "stop", "carry", "target-check", ("start", "work", "/tmp/target")]


def test_default_context_survives_snapshot_and_refuses_changed_default(monkeypatch):
    monkeypatch.setenv("HOME", "/tmp/account-one")
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    revision = accountswitch.default_context("codex", os.environ)["context_revision"]
    fields = server._account_fields({"meta": {"known_agent": "codex", "account_context_revision": revision}})
    assert fields == {"default_context_revision": revision}
    agent = {"type": "codex", "session_id": "0a1b2c3d-1111-2222-3333-444444444444", "argv": ["codex"]}
    session = {"name": "sample", "cwd": "/tmp", "created": 1, "agent": agent, **fields}
    snapshot = respawn.entry_of(session)
    assert snapshot["default_context_revision"] == revision
    assert snapshot["agent"]["session_id"] == agent["session_id"]
    assert respawn.valid_entry({**snapshot, "default_context_revision": "invalid"}) is None
    assert respawn.valid_entry({**snapshot, "account": "work"}) is None
    entry = snapshot
    assert asyncio.run(server._restore_launch_context(entry)) is None
    monkeypatch.setenv("HOME", "/tmp/account-two")
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._restore_launch_context(entry))
    assert "Default account context changed" in error.value.text


@pytest.mark.parametrize("change_before_send", [False, True])
def test_restored_default_is_pinned_and_rechecked_before_launch(monkeypatch, change_before_send):
    monkeypatch.setenv("HOME", "/tmp/account-one")
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    revision = accountswitch.default_context("codex", os.environ)["context_revision"]
    sent = []

    async def unique(*_args):
        if change_before_send:
            monkeypatch.setenv("HOME", "/tmp/account-two")
        return "sample"

    async def send(request, _conversation):
        sent.append(request)

    monkeypatch.setattr(server, "LAUNCH_SETTINGS", SimpleNamespace(allows_cwd=lambda _cwd: True))
    monkeypatch.setattr(server, "unique_name", unique)
    monkeypatch.setattr(server, "_send_launch", send)
    monkeypatch.setattr(server, "_mesh_reach_env", lambda: {})
    monkeypatch.setattr(server.sessiontoken, "issue", lambda *_args: "synthetic")
    args = ("sample", "/tmp", "codex", "codex", "codex")
    if change_before_send:
        with pytest.raises(web.HTTPConflict):
            asyncio.run(server.new_session(*args, default_context_revision=revision))
        assert sent == []
    else:
        assert asyncio.run(server.new_session(*args, default_context_revision=revision)) == "sample"
        assert sent[0]["meta"]["account_context_revision"] == revision
        assert "/tmp/account-one/.codex" in sent[0]["command"]


def test_profile_restart_revalidates_the_identity_captured_before_stop(monkeypatch):
    context = {"id": "work", "context_revision": "a" * 64, "env": {"CODEX_HOME": "/tmp/work"}}
    events = []

    async def restart_context(*_args):
        return context

    async def profile(*_args):
        return context

    async def prepared(_agent, command, _cwd, _context):
        return command, None, None

    async def arrangement(*_args):
        return None

    async def stop(*_args, **_kwargs):
        events.append("stop")
        return 2

    async def start(*_args, expected_identity=None, **_kwargs):
        events.append(("start", expected_identity))
        raise server.AccountContextChanged()

    monkeypatch.setattr(server, "_restart_profile_context", restart_context)
    monkeypatch.setattr(server, "_profile_launch_context", profile)
    monkeypatch.setattr(server, "_switch_root_identity", lambda _context: (1, 2))
    monkeypatch.setattr(server, "_prepared_launch", prepared)
    monkeypatch.setattr(server, "_arrangement_of", arrangement)
    monkeypatch.setattr(server, "_carry_arrangement", arrangement)
    monkeypatch.setattr(server, "_stop_agent", stop)
    monkeypatch.setattr(server, "_start_in_place", start)
    with pytest.raises(web.HTTPServiceUnavailable) as error:
        asyncio.run(server.relaunch_in_place({"name": "session", "created": 1}, "/tmp", "codex",
                                             "codex", "codex", "work"))
    assert "could not be started again" in error.value.text
    assert events == ["stop", ("start", (1, 2))]


def test_approval_refuses_another_conversation(monkeypatch):
    monkeypatch.setattr(server, "_native_profile_mode", lambda: True)
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", True)
    item = {"source": {"agent": "codex"}, "from_account": "default", "account": "work",
            "switch_binding": {"backend": "codex", "conversation": "12345678-abcd", "agent_pid": 10,
                "agent_start": "1", "source": {"id": "default", "context_revision": "a" * 64},
                "target": {"id": "work", "context_revision": "b" * 64}}}
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._switch_session(item, {"meta": {}}, "87654321-abcd", ["codex"]))
    assert "Conversation changed" in error.value.text


@pytest.mark.parametrize('reason', ['agent_stop_uncertain', 'agent_still_running', 'stale_incarnation'])
def test_partial_stop_is_reported_as_uncertain(monkeypatch, reason):
    async def host(*_args, **_kwargs):
        return {"ok": False, "reason": reason}
    monkeypatch.setattr(server, "host", host)
    with pytest.raises(web.HTTPServiceUnavailable) as error:
        asyncio.run(server._stop_agent({"name": "session", "created": 1}, "codex"))
    assert "uncertain" in error.value.text


def test_launch_rechecks_profile_revision_after_preparation(monkeypatch):
    calls = []
    async def changed(*_args):
        calls.append("revision")
        raise web.HTTPConflict(text="changed")
    async def host(*_args, **_kwargs):
        calls.append("host")
        return {"ok": True}
    monkeypatch.setattr(server, "_switch_profile_context", changed)
    monkeypatch.setattr(server, "host", host)
    context = {"id": "work", "context_revision": "a" * 64, "env": {"CODEX_HOME": "/tmp/work"},
               "roots": {"config": "/tmp/work"}, "unset": []}
    with pytest.raises(server.AccountContextChanged):
        asyncio.run(server._start_in_place({"name": "session", "meta": {}}, 2, "/tmp", "codex",
                    "codex", "codex", None, None, "work", context["env"], context=context,
                    expected_identity=(1, 2), validate_default_target=True))
    assert calls == ["revision"]


def test_named_source_home_must_match_process(monkeypatch):
    selected = {"root": "/tmp/other", "process_pid": 42, "process_start": "1234"}
    monkeypatch.setattr(accountswitch, "process_default_context", lambda *_args: selected)

    async def launch(*_args):
        return {"roots": {"config": "/tmp/work"}, "context_revision": "a" * 64}

    monkeypatch.setattr(server, "_profile_launch_context", launch)
    with pytest.raises(web.HTTPConflict):
        asyncio.run(server._switch_profile_context("work", "codex", "a" * 64,
                     {"type": "codex", "pid": 42, "foreground": True}))


def test_last_check_refuses_changed_conversation(monkeypatch):
    raw = {"name": "session", "created": 1}
    observed = {"type": "codex", "pid": 42, "foreground": True}
    monkeypatch.setattr(server, "_describe_with_hooks", lambda _items, _prune=True: {
        "mesh": [{"id": "session", "created": 1, "agent": observed}]})
    monkeypatch.setattr(server, "_switch_conversation", lambda *_args: "another-conversation")
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._validate_native_switch(raw, "codex", {"conversation": "original"}, {}))
    assert "Conversation changed" in error.value.text


@pytest.mark.parametrize("agent,capabilities,expected", [
    ("codex", ["agent_relaunch_v1", "agent_relaunch_bound_v1"], True),
    ("claude", ["agent_relaunch_v1", "agent_relaunch_bound_v1"], True),
    ("codex", ["agent_relaunch_v1"], False),
    ("codex", [], False),
    ("pi", ["agent_relaunch_v1", "agent_relaunch_bound_v1"], False),
    ("opencode", ["agent_relaunch_v1", "agent_relaunch_bound_v1"], False),
])
def test_switch_qualification_requires_supported_agent_and_bound_host(monkeypatch, agent, capabilities, expected):
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", True)
    monkeypatch.setattr(server, "_native_profile_mode", lambda: True)
    assert server._native_switch_available(agent, {"meta": {}, "pty_capabilities": capabilities}) is expected


def test_unqualified_platform_refuses_even_a_capable_host(monkeypatch):
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="unsupported"))
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", False)
    monkeypatch.setattr(server, "_native_profile_mode", lambda: True)
    raw = {"meta": {}, "pty_capabilities": ["agent_relaunch_v1", "agent_relaunch_bound_v1"]}
    assert server._native_switch_available("codex", raw) is False
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", True)
    assert server._native_switch_available("codex", raw) is True


def test_profile_qualification_uses_live_host_and_supported_backend(monkeypatch):
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", True)
    monkeypatch.setattr(server, "_native_profile_mode", lambda: True)
    profiles = [{"backend": backend, "enabled": enabled, "switch_qualified": False}
                for backend, enabled in (("codex", True), ("codex", False), ("pi", True), ("claude", True))]
    base = {"name": "s", "pid": 42, "cwd": "/tmp", "created": 1, "activity": 1, "attached": 0}
    sessions = [{**base, "meta": {"known_agent": "codex"},
                 "pty_capabilities": ["agent_relaunch_v1", "agent_relaunch_bound_v1"]},
                {**base, "meta": {"known_agent": "pi"},
                 "pty_capabilities": ["agent_relaunch_v1", "agent_relaunch_bound_v1"]},
                {**base, "meta": {"known_agent": "claude"}, "pty_capabilities": ["agent_relaunch_v1"]}]
    assert [p["switch_qualified"] for p in server._qualify_profiles(profiles, sessions)] == [True, False, False, False]

@pytest.mark.parametrize("state,native,available", [
    ("refused", False, False), ("refused", True, False), ("absent", True, False),
    ("absent", False, True), ("ok", True, True),
])
async def test_config_reports_inventory_availability_without_hiding_other_config(monkeypatch, state, native, available):
    from types import SimpleNamespace
    async def no_accounts():
        return []
    async def config_host():
        return {}
    monkeypatch.setattr(server, "_require_owner_cookie", lambda _request: None)
    monkeypatch.setattr(server, "public_origin", lambda _request: "http://localhost")
    monkeypatch.setattr(server, "_config_host", config_host)
    monkeypatch.setattr(server, "config_report", lambda *_args: {"sentinel": "present"})
    monkeypatch.setattr(server, "declared_accounts", no_accounts)
    monkeypatch.setattr(server, "_native_profile_mode", lambda: native)
    monkeypatch.setattr(server, "_ACCOUNTS", {"file": state, "accounts": [], "launch_profiles": None})
    monkeypatch.setattr(server, "elevation_seconds_left", lambda _request: 0)
    response = await server.api_config(SimpleNamespace(query={}))
    body = json.loads(response.body)
    assert response.status == 200 and body["sentinel"] == "present"
    assert body["accounts"] == [] and body["accounts_available"] is available


def test_opencode_carry_requires_a_matching_receipt(monkeypatch):
    request = {"logical_id": "logical", "epoch": 1, "from_account": "one",
               "to_account": "two", "conversation": "ses_source"}
    receipt = {"logical_id": "logical", "epoch": 1, "source_profile": "one",
               "target_profile": "two", "parent_native_id": "ses_source", "native_id": "ses_target"}
    response = {"lineage": receipt.copy()}
    error = None

    async def helper(*args, **kwargs):
        assert args == ("carry-opencode", str(server.ACCOUNTS_FILE))
        assert kwargs["request"] is request
        assert kwargs["program"] == "/test/mesh-platform"
        if error is not None:
            raise server.AccountsUnavailable("test refusal", error)
        return response

    monkeypatch.setattr(server, "_accounts_program", helper)

    def run():
        return asyncio.run(server._carry_opencode_request(request, program="/test/mesh-platform", env={}))

    assert run() == "ses_target"
    for key, value in (("epoch", True), ("epoch", 2), ("target_profile", "other"),
                       ("parent_native_id", "ses_other"), ("native_id", "ses_source")):
        response["lineage"] = {**receipt, key: value}
        with pytest.raises(server.AccountsUnavailable) as refused:
            run()
        assert refused.value.code == "transfer_uncertain"

    for error, expected in (("helper-unavailable", "transfer_uncertain"),
                            ("profile-context-changed", "profile-context-changed"),
                            ("transfer_pending", "transfer_pending")):
        with pytest.raises(server.AccountsUnavailable) as refused:
            run()
        assert refused.value.code == expected


def test_fenced_opencode_carry_uses_distinct_runtime_and_durable_receipts(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "CONF_DIR", tmp_path)
    origin = {"id": "a", "context_revision": "revision-a", "conversation": "ses_a",
              "roots": {"data": str(tmp_path / "a")}}
    target = {"id": "b", "context_revision": "revision-b", "roots": {"data": str(tmp_path / "b")}}
    monkeypatch.setattr(accountswitch, "opencode_profiles_idle", lambda _: True)

    async def carry(request, *, program, env):
        assert program == "/bin/mesh-platform"
        assert request["conversation"] == "ses_a"
        assert (request["source_revision"], request["target_revision"]) == ("revision-a", "revision-b")
        assert os.stat(request["receipt_directory"]).st_mode & 0o777 == 0o700
        assert not os.path.samefile(request["source_runtime"], request["target_runtime"])
        return "ses_b"

    async def checkpoint(receipt, profile, native_id, *, program):
        assert (receipt, profile, native_id, program) == ("pty", "a", "ses_a", "/bin/mesh-platform")
        return "test-logical-id", 1

    monkeypatch.setattr(server, "_opencode_next_epoch", checkpoint)
    monkeypatch.setattr(server, "_carry_opencode_request", carry)
    request, native_id = asyncio.run(server._carry_fenced_opencode(
        {"cwd": str(tmp_path)}, origin, target, "operation", {"creation_receipt": "pty"},
        binary="/bin/opencode", program="/bin/mesh-platform", home=str(tmp_path)))
    assert native_id == "ses_b"
    assert (request["logical_id"], request["epoch"]) == ("test-logical-id", 1)
    assert not os.path.exists(request["source_runtime"])
    assert os.path.isdir(request["receipt_directory"])
    os.chmod(request["receipt_directory"], 0o755)
    with pytest.raises(server.AccountsUnavailable) as refused:
        asyncio.run(server._carry_fenced_opencode(
            {"cwd": str(tmp_path)}, origin, target, "operation", {"creation_receipt": "pty"},
            binary="/bin/opencode", program="/bin/mesh-platform", home=str(tmp_path)))
    assert refused.value.code == "opencode-transfer-preflight"
    assert not server._carry_copy_uncertain(refused.value.code)

    async def unavailable_checkpoint(*_args, **_kwargs):
        raise server.AccountsUnavailable("lineage unavailable", "transfer_uncertain")

    monkeypatch.setattr(server, "_opencode_next_epoch", unavailable_checkpoint)
    with pytest.raises(server.AccountsUnavailable) as lookup:
        asyncio.run(server._carry_fenced_opencode(
            {"cwd": str(tmp_path)}, origin, target, "operation", {"creation_receipt": "pty"},
            binary="/bin/opencode", program="/bin/mesh-platform", home=str(tmp_path)))
    assert lookup.value.code == "opencode-transfer-preflight"
    assert not server._carry_copy_uncertain(lookup.value.code)

def test_opencode_writer_observation_detects_shared_store_and_overrides(tmp_path, monkeypatch):
    proc = tmp_path / "proc"
    owned = proc / "42"
    selected, unrelated, alias = tmp_path / "selected", tmp_path / "unrelated", tmp_path / "alias"
    owned.mkdir(parents=True)
    selected.mkdir()
    unrelated.mkdir()
    alias.symlink_to(selected, target_is_directory=True)
    (owned / "comm").write_text("opencode\n")
    values = {"XDG_DATA_HOME": str(unrelated)}
    monkeypatch.setattr(accountswitch, "process_environment", lambda *_: (values, {}))

    assert accountswitch.opencode_profiles_idle([selected], proc)
    values["XDG_DATA_HOME"] = str(tmp_path / "removed-store")
    assert accountswitch.opencode_profiles_idle([selected], proc)
    values["XDG_DATA_HOME"] = str(alias)
    assert not accountswitch.opencode_profiles_idle([selected], proc)
    values.update(XDG_DATA_HOME=str(unrelated), OPENCODE_DB=str(selected / "opencode.db"))
    assert not accountswitch.opencode_profiles_idle([selected], proc)
    (owned / "comm").write_text("unrelated\n")
    assert accountswitch.opencode_profiles_idle([selected], proc)
    (owned / "comm").write_text("opencode\n")

    def unreadable(*_):
        raise accountswitch.UnboundDefault("unreadable")

    monkeypatch.setattr(accountswitch, "process_environment", unreadable)
    assert not accountswitch.opencode_profiles_idle([selected], proc)

    proc_stat = owned / "stat"
    proc_stat.write_text("42 (opencode) Z 1")
    assert accountswitch.opencode_profiles_idle([selected], proc)
    monkeypatch.setattr(accountswitch, "process_environment", lambda *_: ({}, {}))
    assert accountswitch.opencode_profiles_idle([selected], proc)
    proc_stat.write_text("42 (opencode) S 1")
    assert not accountswitch.opencode_profiles_idle([selected], proc)

    def exited(*_):
        (owned / "comm").unlink()
        proc_stat.unlink()
        owned.rmdir()
        raise accountswitch.UnboundDefault("exited")

    monkeypatch.setattr(accountswitch, "process_environment", exited)
    assert accountswitch.opencode_profiles_idle([selected], proc)


@pytest.mark.asyncio
async def test_opencode_carry_refuses_replaced_executable_before_transfer(monkeypatch):
    versions = {"/test/opencode": 1, "/test/mesh-platform": 1}
    native_version = "2.4.2-next"
    monkeypatch.setattr(server.agentmcp, "opencode_version", lambda *_: native_version)
    monkeypatch.setattr(server, "_profile_environ", lambda *_: {})
    monkeypatch.setattr(server.agentmcp, "opencode_resolved", lambda _: ("/test/opencode", 2))
    monkeypatch.setattr(server, "work_command", lambda _: "/test/mesh-platform")
    monkeypatch.setattr(server, "_carry_helper_snapshot", lambda path, **_: (path, versions[path]))

    async def capability(*args, program):
        assert (args, program) == (("carry-capabilities", "opencode"), "/test/mesh-platform")
        return {"version": 1, "revision_bound": True, "opencode_versions": ["2.4.2"]}

    async def unexpected(*_args, **_kwargs):
        pytest.fail("transfer started with a replaced executable")

    monkeypatch.setattr(server, "_accounts_program", capability)
    monkeypatch.setattr(server, "_carry_fenced_opencode", unexpected)
    target = {"roots": {"data": "/target/data"}}
    monkeypatch.setattr(accountswitch, "opencode_profiles_idle", lambda roots: roots != ("/target/data",))
    with pytest.raises(web.HTTPConflict) as busy:
        await server._prepare_opencode_carry({}, {}, {}, target)
    assert "target OpenCode profile" in busy.value.text
    monkeypatch.setattr(accountswitch, "opencode_profiles_idle", lambda _: True)
    with pytest.raises(web.HTTPConflict) as unsupported:
        await server._prepare_opencode_carry({}, {}, {}, target)
    assert "nothing was stopped" in unsupported.value.text
    native_version = "2.4.2"
    carry = await server._prepare_opencode_carry({}, {}, {}, target)
    versions["/test/opencode"] += 1
    with pytest.raises(server.AccountsUnavailable) as refused:
        await carry({"creation_receipt": "pty"})
    assert refused.value.code == "profile-context-changed"

    def missing(*_args, **_kwargs):
        raise server.AccountsUnavailable("fixture helper removed", "helper-unavailable")

    monkeypatch.setattr(server, "_carry_helper_snapshot", missing)
    with pytest.raises(server.AccountsUnavailable) as refused:
        await carry({"creation_receipt": "pty"})
    assert refused.value.code == "profile-context-changed"
    assert not server._carry_copy_uncertain(refused.value.code)


def test_opencode_switch_binding_requires_named_profiles_and_native_session():
    check = server.sessionrequests.Requests._switch_binding
    source = {"agent": "opencode"}
    binding = {"backend": "opencode", "conversation": "ses_native", "agent_pid": 42, "agent_start": "10",
               "source": {"id": "a", "context_revision": "a" * 64},
               "target": {"id": "b", "context_revision": "b" * 64}}
    assert check(binding, source, "a", "b") == binding
    with pytest.raises(ValueError):
        check({**binding, "conversation": "not-native"}, source, "a", "b")
    with pytest.raises(ValueError):
        check({**binding, "target": {**binding["target"], "id": "default"}}, source, "a", "default")


def test_opencode_switch_checks_the_selected_store(monkeypatch):
    context = {"env": {"XDG_DATA_HOME": "/selected"}, "unset": ["OPENCODE_DB"]}
    calls = []

    def exists(sid, env):
        calls.append((sid, env["XDG_DATA_HOME"], "OPENCODE_DB" in env))
        return True

    monkeypatch.setenv("OPENCODE_DB", "wrong.db")
    monkeypatch.setattr(server.discover, "opencode_session_exists", exists)
    assert server._native_switch_has_conversation("opencode", "ses_native", context)
    assert calls == [("ses_native", "/selected", False)]


@pytest.mark.asyncio
async def test_opencode_switch_target_uses_native_backend_names(monkeypatch):
    monkeypatch.setitem(server._ACCOUNTS, "file", "ok")

    async def resolve(*args):
        assert args == ("resolve", str(server.ACCOUNTS_FILE), "opencode-v2", "Work")
        return {"account": {"id": "work", "label": "Work", "backend": "opencode-v2"}}

    monkeypatch.setattr(server, "_accounts_program", resolve)
    assert await server._switch_target("Work", "opencode") == {"id": "work", "label": "Work"}
    with pytest.raises(web.HTTPException):
        await server._switch_target("default", "opencode")


def test_opencode_switch_qualification_requires_linux_bound_named_profile(monkeypatch):
    monkeypatch.setattr(server, "_native_profile_mode", lambda: True)
    monkeypatch.setattr(server, "NATIVE_SWITCH_QUALIFIED", True)
    monkeypatch.setattr(server.sys, "platform", "linux")
    raw = {"name": "source", "pid": 42, "cwd": "/tmp", "created": 1, "activity": 1, "attached": 0,
           "meta": {"known_agent": "opencode", "account": "work", "account_context_revision": "a" * 64},
           "pty_capabilities": ["agent_relaunch_v1", "agent_relaunch_bound_v1"]}
    profile = {"backend": "opencode-v2", "enabled": True}
    monkeypatch.setattr(server, "OPENCODE_SWITCH_QUALIFIED", False)
    assert not server._native_switch_available("opencode", raw)
    monkeypatch.setattr(server, "OPENCODE_SWITCH_QUALIFIED", True)
    assert server._native_switch_available("opencode", raw)
    assert server._qualify_profiles([profile], [raw])[0]["switch_qualified"]
    assert not server._native_switch_available("opencode", {**raw, "meta": {"account": "default"}})
    assert not server._native_switch_available("opencode", {**raw, "pty_capabilities": ["agent_relaunch_v1"]})
    monkeypatch.setattr(server.sys, "platform", "darwin")
    assert not server._native_switch_available("opencode", raw)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux Unix peer credentials")
def test_opencode_route_is_bound_to_private_socket_peer_and_incarnation(tmp_path):
    import socket
    import threading

    address = str(tmp_path / "route.sock")
    _, identity = accountswitch.process_environment(os.getpid(), ())
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(address)
        listener.listen()

        def read(wire, expected):
            def reply():
                with listener.accept()[0] as client:
                    try:
                        client.sendall(wire)
                    except BrokenPipeError:
                        pass

            peer = threading.Thread(target=reply)
            peer.start()
            try:
                return accountswitch.read_opencode_route(address, expected)
            finally:
                peer.join(2)
                assert not peer.is_alive()

        assert read(b'{"session":"ses_bound","activity":"idle"}\n', identity) == ("ses_bound", "idle")
        assert read(b'{"session":"ses_bound","activity":"idle"}\n', {**identity, "process_pid": os.getpid() + 1}) is None
        assert read(b'{"session":"ses_bound","activity":"idle"}\n', {**identity, "process_start": "0"}) is None
        assert read(b'{"session":null,"activity":null}\n', identity) is None
        assert read(b"x" * 256, identity) is None
        tmp_path.chmod(0o755)
        assert accountswitch.read_opencode_route(address, identity) is None
        assert accountswitch.read_opencode_route("@mesh-oc-" + "1" * 24, identity) is None


def test_opencode_route_replaces_or_clears_older_hook_identity(monkeypatch):
    monkeypatch.setattr(server, "OPENCODE_SWITCH_QUALIFIED", True)
    monkeypatch.setattr(server.sys, "platform", "linux")
    agent = {"type": "opencode", "foreground": True, "pid": 42, "status": "busy",
             "session_id": "ses_previous", "identity_source": "opencode_hook"}
    entry = {"switch_qualified": True, "agent": agent}
    identity = {"process_pid": 42, "process_start": "1"}
    monkeypatch.setattr(accountswitch, "process_environment",
                        lambda *_: ({"MESH_OPENCODE_ROUTE_SOCKET": "@mesh-oc-" + "1" * 24}, identity))
    monkeypatch.setattr(accountswitch, "read_opencode_route", lambda *_: ("ses_current", "idle"))
    server._apply_opencode_routes([entry])
    assert (agent["session_id"], agent["identity_source"], agent["status"]) == ("ses_current", "opencode_route", "busy")
    monkeypatch.setattr(accountswitch, "read_opencode_route", lambda *_: None)
    server._apply_opencode_routes([entry])
    assert "session_id" not in agent and "identity_source" not in agent
    assert agent["status"] == "busy"


@pytest.mark.parametrize("status,waiting", [("busy", None), ("idle", "opencode_inbox"), (None, None)])
@pytest.mark.asyncio
async def test_bound_opencode_stop_refuses_busy_pending_or_unproven_idle(monkeypatch, status, waiting):
    raw = {"name": "terminal", "created": 1}
    described = {"mesh": [{"id": "terminal", "created": 1, "switch_waiting_for": waiting,
                          "agent": {"type": "opencode", "foreground": True, "status": status}}]}
    monkeypatch.setattr(server, "_describe_with_hooks", lambda *_: described)

    async def unexpected(*_args):
        pytest.fail("an unready OpenCode reached profile validation")

    monkeypatch.setattr(server, "_switch_profile_context", unexpected)
    with pytest.raises(web.HTTPConflict) as refused:
        await server._validate_native_switch(raw, "opencode", {}, {})
    assert "nothing was stopped" in refused.value.text


def test_listed_default_session_requires_a_recorded_revision(monkeypatch):
    monkeypatch.setenv("HOME", "/tmp/account-one")
    for name in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", *accountswitch._OVERRIDES["codex"], *accountswitch._OVERRIDES["claude"]):
        monkeypatch.delenv(name, raising=False)
    for kind in ("claude", "codex"):
        assert server._account_fields({"meta": {"known_agent": kind}}) == {}
    stored = "b" * 64
    assert server._account_fields({"meta": {"known_agent": "claude", "account_context_revision": stored}}) == {
        "default_context_revision": stored}
    aliased = server._account_fields({"meta": {"known_agent": "claude", "account": "work", "account_context_revision": stored}})
    assert aliased["account"] == "work" and aliased["account_context_revision"] == stored
    assert "default_context_revision" not in aliased
    for kind in ("pi", "opencode", "shell", None):
        assert server._account_fields({"meta": {"known_agent": kind}}) == {}
    monkeypatch.setenv("ANTHROPIC_API_KEY", "x")
    assert server._account_fields({"meta": {"known_agent": "claude"}}) == {}
    assert server._account_fields({"meta": {"known_agent": "codex"}}) == {}


def test_listed_revision_of_another_config_dir_refuses_the_switch(monkeypatch):
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setenv("HOME", "/tmp/account-one")
    for name in ("CODEX_HOME", *accountswitch._OVERRIDES["codex"]):
        monkeypatch.delenv(name, raising=False)
    revision = accountswitch.default_context("codex", os.environ)["context_revision"]
    listed = server._account_fields({"meta": {"known_agent": "codex", "account_context_revision": revision}})["default_context_revision"]
    observed = {"type": "codex", "pid": 42, "foreground": True}
    # the agent process was started under another configuration folder than the server's
    selected = {**accountswitch.default_context("codex", {"HOME": "/tmp/account-two"}),
                "process_pid": 42, "process_start": "1234"}
    monkeypatch.setattr(accountswitch, "process_default_context", lambda kind, pid: selected)
    with pytest.raises(web.HTTPConflict) as error:
        asyncio.run(server._switch_profile_context("default", "codex", listed, observed))
    assert "Account profile context changed" in error.value.text
    same = {**accountswitch.default_context("codex", os.environ), "process_pid": 42, "process_start": "1234"}
    monkeypatch.setattr(accountswitch, "process_default_context", lambda kind, pid: same)
    assert asyncio.run(server._switch_profile_context("default", "codex", listed, observed))["context_revision"] == listed
