# session-mesh documentation

| Page | For |
|---|---|
| [install.md](install.md) | Requirements, installing a release or from a clone, reaching the interface from other devices (SSH tunnel, Tailscale, a VPN with HTTPS), uninstalling |
| [configuration.md](configuration.md) | The command-line tools and the web server's environment variables |
| [agents.md](agents.md) | The eight supported agents and what the mesh does with each |
| [features.md](features.md) | The interface, by task: sessions, history, documents, whiteboard, messages, notifications, phone |
| [projects.md](projects.md) | The Projects mode: project settings, and what the native host observes |
| [operations.md](operations.md) | Upgrades and rollback, restoring sessions, macOS, HTTPS through a reverse proxy, replacing the PTY host, complete removal |
| [pair-cutover-runbook.md](pair-cutover-runbook.md) | Switching the web server from `server.py` on its own to `mesh-web` with `server.py` behind it, and back: drain, ownership checks, rollback |
| [binary-bundles.md](binary-bundles.md) | The contents of a release bundle and how it is built |
| [development.md](development.md) | Running the test suite and preparing a development machine |
| [transport-adapter.md](transport-adapter.md) | The transport adapter through which the web interface reaches the mesh: `MeshUI.start`, requests, terminal channels, document modes, limits and conformance tests |
| [sessions-api.md](sessions-api.md) | The `GET /api/sessions` contract: background rounds, `since`, `generation`, skeleton rows |
| [changelog-fragments.md](changelog-fragments.md) | Changelog entries as one file per pull request, and how a release is cut |
| [agent-integration.md](agent-integration.md) | Adding support for another agent |
| [agent-hooks.md](agent-hooks.md) | The agent hook model: generic events, consumers, one source per agent, and what each agent receives |
| [sessions-protocol.md](sessions-protocol.md) | `mesh-sessions`, the native program that describes sessions for the session list, and its protocol (not wired into the web server yet) |
| [local-extension.md](local-extension.md) | The local session extension: a read-only, permission-scoped interface for local clients to list sessions and read their output (contract, conformance examples and client; off by default) |
| [agent-wake-mechanisms.md](agent-wake-mechanisms.md) | What each agent offers natively for receiving an external message, and what the mesh does with it |
| [demo-scene-v0.md](demo-scene-v0.md), [demo-scene-v1.md](demo-scene-v1.md), [demo-scene-v2.md](demo-scene-v2.md) | The declarative demo formats `mesh-scene-v0` (static scene), `v1` (states and choices) and `v2` (adds gears) |
| [agent-guide.md](agent-guide.md) | The guide that agents in a mesh session read through `mesh-board` |
| [../SECURITY.md](../SECURITY.md) | The threat model, its limits, and how to report a vulnerability |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Contribution rules and the contributor license agreement |
| [../CHANGELOG.md](../CHANGELOG.md) | Changes per release |
