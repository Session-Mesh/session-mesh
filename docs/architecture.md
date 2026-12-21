# Native architecture

This inventory describes `c3e0baf3`. The placement and rename tables are
proposals. Keep installed names, paths, flags and configuration unchanged
until their respective decisions. The dependency list describes today's
graph, including edges that must change before enforcing the proposed layers.

## Layer direction

| Layer | Responsibility | Permitted lower layers |
| --- | --- | --- |
| base | Values, codecs, bounded helpers and wire formats | none |
| store | Files, SQLite and migrations | base |
| pty | Process control, terminal channel and PTY host | base, store |
| sessions | Agents, discovery, accounts, history and lifecycle | base, store, pty |
| server | HTTP, WebSocket upgrade, routes, authentication and viewer | base, store, pty, sessions |
| cli | Argument parsing and command entry points | all lower layers |

Keep test fixtures outside the production layers. Keep same-layer dependencies
acyclic. The narrow reading of the first three rows also excludes dependencies
between libraries at the same level. Under that reading, combine related units
behind internal modules before enforcing the rule. In particular group the
registry model with its codec, mutations and names, wire with runner targets,
JSON lines with RPC and mail IDs with the watch API. Group transcript tail
reads, history indexing and SQLite adapters, project store and observation,
and the board, demo and conversation persistence chain within their respective
store units. Group PTY consumers of shared support under a common internal
interface. Keep the WebSocket framing core independent of the HTTP upgrade.

## Executable key

Run `dune describe workspace --format=csexp` under ocaml/. Numbers below index
the 51 executable groups in that snapshot, including test drivers and plugins.
The last column of the library table follows requires by UID transitively.
A dash means no path from a listed executable. This is build linkage, not
evidence of runtime invocation. Direct dependencies include external libraries.
Lines count newlines in source .ml implementations assigned by Dune, excluding
generated aliases, copied fault-injection sources, generated guide text and
selected backend shims. Zero means no original implementation in that stanza.
Review flags identify libraries to inspect for access decisions or privileged
effects. Indirect consumers still need review if an edit moves policy into them.

| ID | Executable |
| --- | --- |
| 1 | ws_echo |
| 2 | term_relay_server |
| 3 | front_signin_web |
| 4 | front_push_web |
| 5 | front_wake_web |
| 6 | front_pi_closing_web |
| 7 | front_state_web |
| 8 | front_listing_web |
| 9 | front_history_web |
| 10 | front_history_resume_web |
| 11 | front_files_probe |
| 12 | front_config_web |
| 13 | front_dictation_web |
| 14 | dictation_worker_stub |
| 15 | front_lifecycle_web |
| 16 | front_all_web |
| 17 | operator_restart_test_agent |
| 18 | front_production_web |
| 19 | front_forward_web |
| 20 | resume_client |
| 21 | view_probe |
| 22 | mesh_mcp_trace_plugin |
| 23 | mesh_profile_main |
| 24 | codex_test_sleeper |
| 25 | project_test_host |
| 26 | mesh_trace_plugin_fixture |
| 27 | mesh_runner_main |
| 28 | pty_client_probe |
| 29 | demo_scene_test |
| 30 | demo_artifact_fixture |
| 31 | pty_capability_child |
| 32 | ptyhost_harness |
| 33 | describe_probe |
| 34 | lx_vectors_gen |
| 35 | lh_probe |
| 36 | launch_effects_probe |
| 37 | restore_launch_probe |
| 38 | launch_settings_probe |
| 39 | launch_args_probe |
| 40 | agy_plugin_probe |
| 41 | idle_watch_probe |
| 42 | history_sqlite_probe |
| 43 | history_probe |
| 44 | dependency_guard |
| 45 | open_queue_probe |
| 46 | routes_probe |
| 47 | hook_driver |
| 48 | identity_driver |
| 49 | compare_printed |
| 50 | mesh_client_main |
| 51 | opencode_lineage_driver |

## Library adjacency list

| Library | Purpose | Lines | Proposed | Boundary | Direct dependencies | Linked by |
| --- | --- | ---: | --- | --- | --- | --- |
| carry_fixture | Account carry fixtures | 228 | test | fixture | alcotest, mesh_accounts_carry, unix | — |
| conversation_codec | Conversation registry encoding | 157 | base | indirect | conversation_registry_model, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| conversation_mutations | Registry mutation rules | 169 | base | indirect | conversation_registry_model | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| conversation_protocol | Conversation command dispatch | 390 | sessions | indirect | conversation_codec, conversation_mutations, conversation_registry_model, mesh_conversation_names, mesh_conversation_store, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| conversation_registry_model | Registry values | 75 | base | indirect | yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| generic_guard | Shared library dependency checks | 179 | test | fixture | — | 44 |
| generic_test_support | Generic test helpers | 30 | test | fixture | qcheck-core, unix | — |
| hooked_agent_mail | Mail fault injection | 0 | test | fixture | digestif, mesh_jsonl, session_mesh.worklog, threads.posix, unix, yojson | — |
| hooked_trace_journal | Journal fault injection | 0 | test | fixture | digestif, mcp-kit, threads, unix, yojson | — |
| lx_vectors | Extension protocol vectors | 370 | test | fixture | mesh_jsonl, mesh_jsonl_rpc, mesh_local_extension, yojson | 34 |
| mesh_account_resolver | Resolve account folders | 608 | sessions | review | mesh_accounts, mesh_backend_profile, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50, 51 |
| mesh_accounts | Account records | 295 | store | review | mesh_safe_file, unix, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50, 51 |
| mesh_accounts_carry | Transfer provider state | 2176 | sessions | review | digestif, mesh_account_resolver, mesh_accounts, mesh_lifecycle, mesh_opencode_transfer, mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50, 51 |
| mesh_agent | Agent process identification | 302 | sessions | indirect | mesh_jsonl, mesh_platform, mesh_pty_processes, mesh_python_text, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_agent_claude | Claude session adapter | 428 | sessions | indirect | mesh_agent, mesh_jsonl, mesh_jsonl_tail, mesh_lru, mesh_python_text, mesh_safe_file, threads.posix, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_agent_codex | Codex session adapter | 857 | sessions | indirect | mesh_agent, mesh_agent_transcripts, mesh_jsonl, mesh_jsonl_tail, mesh_platform, mesh_python_text, mesh_safe_file, mesh_session_checks, threads.posix, unix, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_agent_discover | Combine agent discovery sources | 1360 | sessions | indirect | mesh_agent, mesh_agent_codex, mesh_discover, mesh_history_index, mesh_jsonl, mesh_platform, mesh_py_json, mesh_python_text, sqlite3, threads.posix, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 41, 46 |
| mesh_agent_guide | Embedded agent guide | 38 | base | indirect | mcp-kit | 27 |
| mesh_agent_mail | Agent delivery and wakeups | 2697 | sessions | review | digestif, mesh_jsonl, mesh_mail_ids, session_mesh.worklog, threads.posix, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_agent_resume_preset | Select resume commands | 365 | sessions | indirect | digestif, eio, mesh_resume_profile, session_mesh.runner-target, unix, yojson | 25, 27 |
| mesh_agent_settings | Agent execution settings | 136 | sessions | indirect | — | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_agent_transcripts | Transcript tail cache | 56 | store | indirect | mesh_jsonl_tail, mesh_lru, threads.posix, unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_artifact_lifecycle | Artifact lifetime management | 43 | sessions | review | eio, eio.unix, mesh_session_artifacts, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_artifacts_worker | Artifact processing | 131 | sessions | review | mesh_artifact_lifecycle, mesh_notes_connector, mesh_session_artifacts, mesh_work_tools, unix, yojson | 27 |
| mesh_backend_consent | Backend consent decisions | 266 | sessions | review | mesh_backend_profile, yojson | 23, 27 |
| mesh_backend_profile | Select backend profiles | 402 | sessions | review | digestif, mesh_accounts, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50, 51 |
| mesh_backend_store | Persist backend choices | 485 | sessions | review | caqti, caqti-driver-sqlite3, caqti.blocking, caqti.classic, mesh_backend_consent, mesh_backend_profile, threads, unix, uri, yojson | 23, 27 |
| mesh_board_mcp | Board and mailbox MCP dispatch | 2356 | server | review | cohttp-lwt-unix, lwt, lwt.unix, mcp-kit, mcp-kit.stdio, mesh_agent_guide, mesh_agent_settings, mesh_demo_scene, mesh_forge_watch_api, unix, yojson | 27 |
| mesh_board_store | Board persistence | 785 | store | indirect | mesh_conversation_store, mesh_jsonl, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_claude_wake | Claude wake delivery | 1987 | sessions | review | digestif, mesh_jsonl, mesh_platform, mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 41, 46 |
| mesh_cli | Paths, credentials, migration and local HTTP | 2445 | sessions | review | base64, cohttp, digestif, http, mesh_accounts, mesh_accounts_carry, mesh_backend_profile, mesh_python_text, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50 |
| mesh_client_transports | Client transport adapters | 1247 | sessions | review | mesh_agent_mail, mesh_claude_wake, mesh_discover, mesh_g7b_core, mesh_jsonl, mesh_lifecycle, mesh_platform, mesh_py_json, mtime, mtime.clock, mtime.clock.os, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_client_transports_eio | Eio transport effects | 229 | sessions | review | eio, eio.unix, mesh_client_transports, mesh_g7b_core, mesh_launch_effects, mesh_lifecycle, unix, yojson | 15, 16, 18, 19, 27 |
| mesh_clients | Client coordination | 2067 | sessions | review | mesh_agent, mesh_agent_claude, mesh_agent_codex, mesh_agent_discover, mesh_agent_mail, mesh_agent_settings, mesh_claude_wake, mesh_client_transports, mesh_g7b_core, mesh_history_index, mesh_launch, mesh_launch_effects, mesh_launch_helpers, mesh_lifecycle, mesh_pty_client, mesh_pty_support, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_connector_host | Connector execution | 291 | sessions | review | digestif, eio, mesh_connector_registry, mesh_mail_ids, threads, unix, uri, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_connector_registry | Connector descriptions | 171 | base | review | yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_conversation_names | Conversation naming rules | 59 | base | indirect | conversation_registry_model, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| mesh_conversation_store | Conversation persistence | 138 | store | indirect | session_mesh.worklog, unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| mesh_deadline_pool | Bound concurrent work | 107 | base | indirect | eio, threads.posix | 27 |
| mesh_demo_artifact | Demo artifact handling | 153 | sessions | review | base64, digestif, session_mesh.runner-target, yojson | 30 |
| mesh_demo_input_schema | Demo input validation | 137 | base | review | uucp, uutf, yojson | — |
| mesh_demo_runtime_admission | Runtime admission rules | 394 | sessions | review | session_mesh.runner-target, yojson | — |
| mesh_demo_runtime_catalog | Runtime selection | 38 | sessions | review | mesh_demo_runtime_admission | — |
| mesh_demo_scene | Scene rendering and validation | 265 | sessions | review | uucp, uutf, yojson | 27, 29 |
| mesh_demo_store | Scene persistence | 1639 | store | review | base64, digestif, mesh_board_store, mesh_jsonl, mesh_safe_file, session_mesh.worklog, unix, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_discover | Session discovery | 682 | sessions | indirect | mesh_jsonl, mesh_py_json, mesh_python_text, uutf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 41, 46 |
| mesh_flow | Flow commands | 173 | cli | indirect | unix, yojson | 27 |
| mesh_forge_notices | Forge notification formatting | 21 | sessions | indirect | mesh_forge_reads, mesh_watch_store | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_forge_reads | Read forge status | 413 | sessions | indirect | mesh_forge_signals, ocaml-github, ocaml-gitlab, ptime, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_forge_signals | Forge signal types | 87 | base | indirect | yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_forge_watch_api | Watch request interface | 61 | base | indirect | mesh_mail_ids, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_front_config | Configuration route owner | 237 | server | review | eio, mesh_g5_routes, mesh_launch, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_front_history | HTTP history coordination | 657 | server | review | cstruct, eio, eio.unix, mesh_clients, mesh_history, mesh_history_db_sync, mesh_history_index, threads.posix, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_front_lifecycle | Lifecycle effect wiring | 2243 | server | review | conversation_protocol, digestif, eio, eio.unix, eqaf, mesh_artifact_lifecycle, mesh_board_store, mesh_cli, mesh_clients, mesh_front_state, mesh_g7b_core, mesh_g7b_lifecycle, mesh_g7b_restore, mesh_g7b_session_actions, mesh_identity, mesh_lifecycle, mesh_pty_client, mesh_py_json, mesh_server_auth, session_mesh.worklog, sqlite3, threads.posix, unix, yojson | 15, 16, 18, 19, 27 |
| mesh_front_listing | Assemble session listings | 2893 | server | review | conversation_protocol, digestif, eio, eio.unix, mesh_agent, mesh_agent_discover, mesh_client_transports, mesh_clients, mesh_discover, mesh_front_state, mesh_identity, mesh_lifecycle, mesh_platform, mesh_project_reads, mesh_pty_client, mesh_py_json, mesh_safe_file, mesh_server_state, mesh_session_state, session_mesh.worklog, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| mesh_front_state | Web state hub | 654 | server | review | eio, mesh_pty_client, mesh_server_state, mesh_session_state, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 45, 46 |
| mesh_g5_routes | Account and configuration endpoints | 2253 | server | review | digestif, mesh_jsonl, mesh_python_text, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 41, 46 |
| mesh_g7b_core | Lifecycle decisions | 797 | sessions | indirect | mesh_jsonl, mesh_lifecycle, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 41, 46 |
| mesh_g7b_lifecycle | Session transitions | 910 | sessions | indirect | mesh_g7b_core, yojson | 15, 16, 18, 19, 27 |
| mesh_g7b_relaunch | Relaunch decisions | 1656 | sessions | review | digestif, mesh_g7b_core, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_g7b_restore | Restore decisions | 984 | sessions | indirect | digestif, mesh_g7b_core, yojson | 15, 16, 18, 19, 27 |
| mesh_g7b_session_actions | Session action planning | 2372 | sessions | indirect | digestif, mesh_agent_settings, mesh_g7b_core, mesh_g7b_relaunch, mesh_launch, mesh_lifecycle, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_history | History queries and persistence | 901 | store | indirect | caqti, caqti-driver-sqlite3, caqti.blocking, caqti.classic, unix, uri, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_history_db_sync | Synchronize history index | 1037 | store | indirect | mesh_history_index, mesh_jsonl, mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 43 |
| mesh_history_index | Index session histories | 5025 | store | indirect | digestif.c, mesh_jsonl, mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 41, 42, 43, 46 |
| mesh_history_sqlite | SQLite history adapter | 321 | store | indirect | mesh_history_index, mtime, mtime.clock, mtime.clock.os, sqlite3, unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 42 |
| mesh_identity | Persistent session identities | 541 | store | review | mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 25, 27, 33, 35, 36, 37, 41, 46, 50, 51 |
| mesh_idle_watch | Idle session monitoring | 499 | sessions | indirect | eio, mesh_clients, mesh_jsonl, mesh_py_json, unix, yojson | 41 |
| mesh_jsonl | JSON line framing | 283 | base | indirect | yojson | 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 21, 23, 25, 27, 28, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 45, 46, 50, 51 |
| mesh_jsonl_rpc | JSON line request protocol | 308 | base | indirect | cstruct, eio, mesh_jsonl, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 34 |
| mesh_jsonl_tail | Incremental file reads | 207 | store | indirect | mesh_jsonl, mesh_safe_file, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_launch | Construct launch commands | 6265 | sessions | review | digestif, mesh_agent_codex, mesh_python_text, mesh_resume_profile, unix, uucp, uunf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_launch_effects | Apply launch decisions | 910 | sessions | review | mesh_claude_wake, mesh_g5_routes, mesh_g7b_core, mesh_jsonl, mesh_launch, mesh_launch_helpers, mesh_lifecycle, mesh_python_text, unix, uucp, uutf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 41, 46 |
| mesh_launch_helpers | Launch preparation | 2261 | sessions | review | mesh_launch, mesh_py_json, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 41, 46 |
| mesh_lifecycle | Session lifecycle model | 2511 | sessions | indirect | digestif, mesh_identity, mesh_jsonl, mesh_python_text, uutf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 25, 27, 33, 35, 36, 37, 41, 46, 50, 51 |
| mesh_local_extension | Extension protocol handling | 900 | sessions | review | base64, mesh_jsonl, mesh_jsonl_rpc, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 34 |
| mesh_local_extension_server | Extension listener | 1815 | server | review | base64, digestif, eio, eio.unix, eqaf, mesh_jsonl, mesh_jsonl_rpc, mesh_local_extension, mesh_platform, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_logout_all | Sign out local clients | 131 | cli | review | mesh_cli, unix, yojson | 27 |
| mesh_lru | Bounded eviction cache | 167 | base | indirect | — | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_mail_ids | Mail identifiers | 119 | base | review | yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| mesh_mod_descriptor | Extension descriptors | 94 | base | indirect | yojson | — |
| mesh_notes_connector | Notes integration | 330 | sessions | review | cohttp-lwt-unix, lwt.unix, mesh_session_artifacts, unix, uri, yojson | 27 |
| mesh_opencode_transfer | OpenCode state transfer | 1518 | sessions | review | mesh_accounts, mesh_platform, mtime, mtime.clock, mtime.clock.os, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 27, 33, 50, 51 |
| mesh_platform | OS abstractions | 1068 | base | review | unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 25, 27, 32, 33, 35, 36, 37, 38, 39, 40, 41, 46, 50, 51 |
| mesh_priority | Work ordering | 144 | base | indirect | — | 27 |
| mesh_project_codec | Project data encoding | 719 | base | indirect | digestif, uri, yojson | 25, 27 |
| mesh_project_observation | Project validator process | 459 | store | review | base64, mesh_project_codec, mesh_project_store, mtime, mtime.clock, mtime.clock.os, threads, unix, yojson | 25, 27 |
| mesh_project_reads | Project read model | 1993 | store | indirect | base64, digestif, eio, eio.unix, mesh_jsonl, ptime, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 46 |
| mesh_project_store | Project persistence | 860 | store | indirect | mesh_project_codec, mtime, mtime.clock, mtime.clock.os, threads, unix, yojson | 25, 27 |
| mesh_pty_agent_stop | Stop terminal agents | 139 | pty | review | mesh_platform | 25, 27 |
| mesh_pty_client | PTY host client | 660 | pty | review | eio, mesh_jsonl, mesh_pty_support, mesh_py_json, mesh_terminal_session, session_mesh.wire, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 41, 45, 46 |
| mesh_pty_processes | Process inspection | 229 | pty | review | mesh_platform, session_mesh.wire, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_pty_support | PTY protocol helpers | 1524 | pty | review | eio, mtime, session_mesh.wire, unix, yojson | 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 41, 45, 46 |
| mesh_ptyhost | PTY host loop | 3289 | pty | review | eio, eio_main, mesh_agent_resume_preset, mesh_platform, mesh_project_observation, mesh_project_store, mesh_pty_agent_stop, mesh_pty_processes, mesh_pty_support, mesh_update_host, session_mesh.wire, unix, yojson | 27 |
| mesh_py_json | Compatible JSON encoding | 129 | base | indirect | uutf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 33, 35, 36, 37, 41, 45, 46, 50 |
| mesh_python_text | Compatible text operations | 192 | base | indirect | — | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46, 50, 51 |
| mesh_read | Session read command | 516 | cli | indirect | mcp-kit, mcp-kit.stdio, unix, yojson | 27 |
| mesh_resume_profile | Resume metadata | 116 | base | indirect | digestif, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_runner_commands | Runner command dispatch | 1909 | cli | review | conversation_protocol, eio, eio_main, eio_posix, mcp-kit.stdio, mcp-kit.trace-plugin, mesh_account_resolver, mesh_accounts, mesh_accounts_carry, mesh_agent, mesh_agent_claude, mesh_agent_codex, mesh_agent_settings, mesh_artifacts_worker, mesh_backend_consent, mesh_backend_profile, mesh_backend_store, mesh_board_mcp, mesh_board_store, mesh_claude_wake, mesh_cli, mesh_clients, mesh_demo_store, mesh_flow, mesh_history, mesh_launch, mesh_opencode_transfer, mesh_platform, mesh_pty_processes, mesh_pty_support, mesh_ptyhost, mesh_python_text, mesh_session_cli, mesh_sessions, mesh_trace_journal, mesh_update, mesh_web_front, mesh_web_lifecycle, session_mesh.wire, unix, yojson | 27 |
| mesh_safe_file | File safety primitives | 67 | base | review | unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 23, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 42, 43, 46, 50, 51 |
| mesh_server_auth | Authentication and route policy | 1978 | server | review | digestif, eqaf, mesh_cli, mesh_python_text, session_mesh.wire, unix | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_server_state | Server state model | 1916 | sessions | indirect | uutf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 45, 46 |
| mesh_session_artifacts | Session artifact access | 661 | sessions | review | mesh_accounts_carry, mtime, mtime.clock, mtime.clock.os, unix, uri, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_session_checks | Session validation | 58 | base | indirect | — | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 33, 35, 36, 37, 38, 39, 40, 41, 46 |
| mesh_session_cli | Attach, event and rename commands | 2270 | cli | review | digestif, mesh_cli, mesh_jsonl, mesh_lifecycle, mesh_platform, mesh_py_json, mesh_python_text, session_mesh.wire, unix, yojson | 27, 50 |
| mesh_session_state | Session state model | 922 | sessions | indirect | mesh_jsonl, mesh_py_json, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27, 45, 46 |
| mesh_sessions | Session aggregation | 733 | sessions | indirect | eio, mesh_agent, mesh_deadline_pool, mesh_jsonl, mesh_jsonl_rpc, mesh_platform, mesh_priority, mesh_pty_processes, mesh_python_text, unix, yojson | 27 |
| mesh_sessions_codex_test_support | Codex discovery fixtures | 186 | test | fixture | mesh_agent_codex, mesh_platform, mesh_pty_processes, unix, yojson | — |
| mesh_sessions_round_support | Discovery round fixtures | 64 | test | fixture | eio, eio_main, mesh_agent, mesh_sessions, mesh_sessions_test_support, yojson | — |
| mesh_sessions_test_support | Session fixtures | 98 | test | fixture | mesh_agent, mesh_agent_claude, mesh_platform, mesh_pty_processes, unix, yojson | — |
| mesh_terminal_session | Terminal channel implementation | 247 | pty | review | eio, mesh_pty_support, mesh_terminal_ws, mesh_websocket, session_mesh.wire | 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 41, 45, 46 |
| mesh_terminal_ws | Terminal WebSocket framing | 1000 | pty | review | mesh_jsonl, session_mesh.wire, yojson | 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 41, 45, 46 |
| mesh_trace_journal | Trace persistence | 145 | store | indirect | digestif, mcp-kit, threads, unix, yojson | 22, 27 |
| mesh_update | Update checks | 1516 | sessions | indirect | unix, yojson | 25, 27 |
| mesh_update_host | Host update adapter | 168 | pty | review | eio, eio.unix, mesh_update, unix, yojson | 25, 27 |
| mesh_view | Viewer policy and rendering | 2335 | server | review | mesh_jsonl, unix, uucp, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 21, 27 |
| mesh_watch_dispatch | Dispatch watch notifications | 121 | sessions | review | mesh_agent_mail, mesh_forge_signals, mesh_watch_store | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_watch_store | Store watches and deliver mail | 1322 | sessions | indirect | digestif, mesh_agent_mail, mesh_forge_signals, mesh_forge_watch_api, sqlite3, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_web_front | HTTP front and wiring | 16999 | server | review | ca-certs, cohttp-eio, conversation_protocol, cstruct, digestif, domain-name, eio, eio.unix, eio_main, http, mesh_agent, mesh_agent_mail, mesh_artifact_lifecycle, mesh_board_store, mesh_claude_wake, mesh_cli, mesh_client_transports, mesh_clients, mesh_connector_host, mesh_demo_store, mesh_discover, mesh_forge_notices, mesh_forge_reads, mesh_forge_signals, mesh_forge_watch_api, mesh_front_config, mesh_front_history, mesh_front_listing, mesh_front_state, mesh_g5_routes, mesh_g7b_session_actions, mesh_history_index, mesh_history_sqlite, mesh_jsonl, mesh_launch, mesh_local_extension, mesh_local_extension_server, mesh_platform, mesh_project_reads, mesh_pty_client, mesh_pty_processes, mesh_py_json, mesh_server_auth, mesh_server_state, mesh_session_artifacts, mesh_session_state, mesh_terminal_session, mesh_terminal_ws, mesh_view, mesh_watch_dispatch, mesh_watch_store, mesh_webpush, mesh_websocket_http, mesh_work_api, mirage-crypto-rng.unix, mtime, mtime.clock, mtime.clock.os, optint, ptime, ptime.clock, ptime.clock.os, session_mesh.wire, tls, tls-eio, unix, uri, uucp, uunf, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_web_lifecycle | HTTP lifecycle routes | 3244 | server | review | eio, eio.unix, http, mesh_agent_discover, mesh_agent_mail, mesh_artifact_lifecycle, mesh_claude_wake, mesh_client_transports_eio, mesh_clients, mesh_discover, mesh_front_history, mesh_front_lifecycle, mesh_front_listing, mesh_g7b_core, mesh_g7b_lifecycle, mesh_g7b_session_actions, mesh_launch, mesh_launch_effects, mesh_launch_helpers, mesh_lifecycle, mesh_pty_client, mesh_py_json, mesh_server_auth, mesh_terminal_ws, mesh_web_front, mesh_websocket_http, mtime, mtime.clock, mtime.clock.os | 15, 16, 18, 19, 27 |
| mesh_webpush | Browser push delivery | 653 | server | review | base64, digestif, mesh_jsonl, mesh_py_json, mirage-crypto, mirage-crypto-ec, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_websocket | WebSocket framing and transport | 773 | pty | review | base64, cstruct, digestif, eio, http | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 41, 45, 46 |
| mesh_websocket_http | HTTP upgrade handling | 1045 | server | review | cohttp, cohttp-eio, cstruct, eio, http, mesh_websocket | 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_work_api | Work endpoints | 320 | server | review | eio, eio.unix, mesh_jsonl, mesh_project_reads, unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 27 |
| mesh_work_tools | Work artifact tools | 284 | sessions | indirect | digestif, mesh_session_artifacts, unix, work_read, yojson | 27 |
| project_reads_vectors | Project read vectors | 142 | test | fixture | alcotest, digestif, mesh_project_reads, unix, yojson | — |
| ptyhost_blackbox | PTY black-box harness | 149 | test | fixture | unix, yojson | 32 |
| runner_console | Runner console | 156 | cli | indirect | miaou-core.helpers, miaou-core.widgets.input, qrc, yojson | 27 |
| session_mesh.runner-target | Runner destination model | 153 | base | indirect | session_mesh.wire, yojson | 25, 27, 30 |
| session_mesh.wire | Native wire types | 92 | base | review | digestif | 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 28, 30, 33, 35, 36, 37, 38, 39, 40, 41, 45, 46, 50 |
| session_mesh.worklog | Work records and Git operations | 4314 | store | review | unix, yojson | 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 18, 19, 25, 27, 41, 46 |
| test_scratch | Temporary test roots | 83 | test | fixture | unix | 32 |
| web_spike | HTTP integration probes | 464 | test | fixture | base64, cohttp-eio, digestif, eio, eqaf, http, mesh_terminal_session, mesh_terminal_ws, mesh_websocket, mesh_websocket_http, session_mesh.wire, uri, yojson | — |
| work_mcp | Work MCP operations | 2885 | sessions | indirect | mcp-kit, mcp-kit.stdio, session_mesh.worklog, unix, yojson | 27 |
| work_read | Work queries | 2019 | sessions | indirect | session_mesh.worklog, unix, work_mcp, yojson | 27 |
| work_write | Work mutations | 165 | sessions | indirect | session_mesh.worklog, unix, work_mcp, work_read, yojson | 27 |
| ws_test_support | WebSocket fixtures | 61 | test | fixture | alcotest, base64, qcheck-core | — |

## Crossing edges and responsibility splits

- `mesh_launch_effects` calls G5_env. Separate account environment projection
  into sessions and keep G5 HTTP inputs and responses in server.
- `mesh_ptyhost` consumes resume presets. Put validated preset data and wire
  identifiers below pty, keep lookup and revalidation in a store adapter,
  and keep the agent command choice outside the PTY loop. Keep validation
  at the same point relative to launch.
- `mesh_update_host` consumes mesh_update. Split the update check values and
  comparison logic into base and inject the service effect at composition.
- `mesh_cli` combines paths, secrets, generation, local HTTP and migration.
  Put path values in base, secret files and migration in store, local HTTP in
  a sessions client and argument handling in cli. Authentication must not
  import a command parser. Split the history protocol into base and retain
  queries and SQLite in store. Extract the event and terminal codecs from
  session_cli into base before moving command entry points to cli.
- Separate policy from web_front wiring. Route and token decisions, viewer
  checks and HTTP limits stay in server. PTY peer validation stays in pty.
  Keep board MCP transport dispatch distinct from session operations.

### Large implementation units

For each row keep an entry module responsible for effect order. Extract the
listed responsibilities behind small interfaces without new global state.

| Implementation | Lines | Seams |
| --- | ---: | --- |
| mesh_ptyhost | 3289 | peer checks, session registry, PTY I/O, replay and dispatch |
| mesh_board_mcp | 2356 | schemas, mailbox handlers, board handlers and transport |
| mesh_agent_mail | 1784 | addressing, persistence, approval and delivery |
| mesh_backend_migration | 1727 | discovery, migration plan, writes and recovery |
| g7b_relaunch | 1656 | input normalization, command plan and effect results |
| mesh_history_word | 1567 | word tables, classification and segmentation |
| lx_server | 1565 | listener, peer handling and extension dispatch |
| mesh_opencode_transfer | 1518 | account paths, transfer planning and file effects |
| mesh_watch_store | 1322 | serialization, watch transitions and notifications |
| g7b_switch | 1319 | account selection, transition plan and recovery |
| launch_settings | 1315 | parsing, provider validation and projection |
| mesh_history_index | 1273 | discovery, index updates and queries |
| view_policy | 1175 | path rules, format decisions and refusals |
| session_requests | 1122 | validation, lease transitions and result storage |
| respawn_snapshot | 1086 | snapshot codec, checks and reconstruction |
| ws_http | 1045 | parsing, bounds and upgrade decisions |
| mesh_history_db_sync | 1037 | change detection, transaction plan and writes |

### Proposed internal renames

| Current | Proposed | Scope |
| --- | --- | --- |
| g5_routes, G5_* | account_config_routes, Account_config_* | HTTP adapters after extracting environment projection |
| g7b, G7b_* | session_lifecycle, Session_lifecycle_* | lifecycle decisions and actions |
| web_spike | web_integration_support | test harness |
| py_json, Mesh_py_json | compatible_json, Mesh_compatible_json | persisted JSON semantics |
| Mesh_python_text | Mesh_compatible_text | text compatibility |
| generic | shared primitives grouped by purpose in base | keep individual module names |
| lib | distribute by library table | no installed name changes |

## Installed command names

The bundle branch of scripts/bundle-native-aliases.sh installs **14** Runner
aliases and one Client alias, mesh-event. Source mode adds mesh-sessions and
mesh-claude-wake to the Runner list. The 16 Runner names are therefore a
source-mode count. The two canonical images are separate. Do not remove any
alias based on a missing text match. External callers and generated names are
outside this inventory.

Literal references below include installation and packaging checks as well as
direct launches. Paths under scripts/ and docs/ omit that prefix. The third
column includes unit templates and native launch configuration writers.
The common alias script, changelogs and test fixtures are excluded.

| Alias | Installer, wrappers and scripts | Units and agent setup | Documentation |
| --- | --- | --- | --- |
| mesh-board-mcp | install.sh, bootstrap.sh, build-bundle.sh, bundle/mesh, install-common.sh, install-linux.sh, install-macos-release.sh, release-smoke.sh, smoke-bundle.sh | ocaml/launch/launch_codex_config.ml, ocaml/launch/launch_install.ml | agent-guide.md, agents.md, binary-bundles.md, configuration.md, features.md, install.md, operations.md, session-artifacts.md, work-mcp.md, work-read.md |
| mesh-read | install.sh, bootstrap.sh, build-bundle.sh, release-smoke.sh, smoke-bundle.sh | — | binary-bundles.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-platform | install.sh, agy-setup.sh, bootstrap.sh, build-bundle.sh, bundle/mesh, release-smoke.sh, smoke-bundle.sh | ocaml/launch/launch_agy_plugin.mli | backend-account-profiles.md, binary-bundles.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-history | install.sh, bootstrap.sh, build-bundle.sh, build-sqlite.sh, bundle-licenses.mjs, bundle/licence-policy.mjs, release-build-bundle-linux.sh, release-smoke.sh, smoke-bundle.sh, smoke-history.sh | — | binary-bundles.md, development.md, features.md, install.md, operations.md, sessions-protocol.md, work-mcp.md, work-read.md |
| mesh-logout-all | install.sh, build-bundle.sh, install-linux-units.sh, install-linux.sh, install-macos-release.sh, install-macos.sh, release-smoke.sh, smoke-bundle.sh | — | binary-bundles.md, configuration.md, install.md, local-extension.md, operations.md, work-mcp.md, work-read.md |
| mesh-open | install.sh, build-bundle.sh, install-linux-units.sh, install-linux.sh, install-macos-release.sh, install-macos.sh, release-smoke.sh, smoke-bundle.sh | — | README.md, agent-guide.md, binary-bundles.md, configuration.md, development.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-profile | install.sh, build-bundle.sh, release-smoke.sh, smoke-bundle.sh, smoke-profile.sh | — | backend-account-profiles.md, binary-bundles.md, install.md, operations.md, work-mcp.md, work-read.md |
| work-read | install.sh, build-bundle.sh, bundle/mesh, release-smoke.sh, smoke-bundle.sh | ocaml/launch/launch_codex_config.ml, ocaml/launch/launch_resume.ml | agent-hooks.md, binary-bundles.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| work-mcp | install.sh, build-bundle.sh, release-smoke.sh, smoke-bundle.sh | ocaml/launch/launch_install.ml | agent-guide.md, agent-integration.md, binary-bundles.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| work-write | install.sh, build-bundle.sh, bundle/mesh, release-smoke.sh, smoke-bundle.sh | — | binary-bundles.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-attach | install.sh, build-bundle.sh, install-linux-units.sh, install-linux.sh, install-macos-release.sh, install-macos.sh, smoke-bundle.sh | — | binary-bundles.md, configuration.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-rename | install.sh, build-bundle.sh, install-linux-units.sh, install-linux.sh, install-macos-release.sh, install-macos.sh, smoke-bundle.sh | — | binary-bundles.md, configuration.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |
| mesh-ptyhost | install.sh, bootstrap.sh, build-bundle.sh, bundle/mesh, bundle/mesh-ptyhost, bundle/mesh-web, install-common.sh, install-linux-units.sh, install-linux.sh, install-macos-release.sh, install-macos.sh, install-release.sh, preprod.sh, release-smoke.sh, smoke-bundle.sh | — | binary-bundles.md, development.md, install.md, operations.md, projects.md, work-mcp.md, work-read.md |
| mesh-web | install.sh, bootstrap.sh, build-bundle.sh, build-gmp.sh, bundle-licenses.mjs, bundle/licence-policy.mjs, bundle/mesh, bundle/mesh-web, install-common.sh, install-linux-pair.sh, install-linux-units.sh, install-linux.sh, install-macos-pair.sh, install-macos-release.sh, install-macos.sh, preprod.sh, release-build-bundle-linux.sh, release-smoke.sh, smoke-bundle.sh, smoke-web.sh | systemd/session-mesh-web.service.in, systemd/session-mesh.service.in | binary-bundles.md, configuration.md, development.md, install.md, local-extension.md, operations.md, projects.md, public-account-auth-integration.md, work-mcp.md, work-read.md |
| mesh-sessions | — | — | README.md, binary-bundles.md, sessions-protocol.md, work-read.md |
| mesh-claude-wake | — | — | agent-integration.md, binary-bundles.md, work-read.md |
| mesh-event | install.sh, build-bundle.sh, bundle/mesh, install-common.sh, install-linux.sh, smoke-bundle.sh | ocaml/launch/launch_install.ml, ocaml/launch/launch_install.mli | agent-hooks.md, binary-bundles.md, features.md, install.md, operations.md, work-mcp.md, work-read.md |

## Environment differences requiring a decision

Paths in this section are relative to ocaml/. Keep distinct parsing policies
until a decision is recorded. Do not replace these with a single fallback.

| Variable | Reader | Current behavior |
| --- | --- | --- |
| MESH_CONF_DIR | flow/mesh_flow_cli.ml:7 | Required directory. Reject relative paths. |
| MESH_CONF_DIR | lib/mesh_artifacts_worker.ml:62 | Required raw value passed to the selected operation. |
| MESH_CONF_DIR | lib/mesh_project_store_io.ml:62 | Nonempty override, otherwise effective user's passwd home plus .config/session-mesh, empty on lookup failure. |
| MESH_CONF_DIR | runner_commands/history_native.ml:49 | Nonempty absolute override for registry, otherwise HOME or real user's passwd home. |
| MESH_CONF_DIR | runner_commands/history_native.ml:94 | Board path accepts a nonempty override without the registry's absolute check. |
| MESH_SESSION_TOKEN | lib/mesh_board_mcp.ml:28 | Empty or missing prevents client setup. |
| MESH_SESSION_TOKEN | trace/mesh_trace_journal.ml:137 | Empty or missing disables the observer. |
| MESH_PORT | lib/mesh_paths.ml:54 | Empty or missing selects 7690. At most five ASCII digits, range 1–65535. |
| MESH_PORT | lib/mesh_board_mcp.ml:31 | Missing selects 7690. Present values use int_of_string_opt then config validation. Empty is invalid. |
| MESH_PORT | web/front_env.ml:114 | Missing selects 7690. Present values go through Port.of_string. |
| MESH_CONF_DIR | lib/mesh_paths.ml:42 | Nonempty overrides must be absolute. Normalize separators and dot components. Otherwise resolve HOME or passwd. |
| MESH_CONF_DIR | history/mesh_history_index.ml:56 | Empty uses the home-derived path. Reject relative overrides without normalizing absolute ones. |
| MESH_CONF_DIR | lib/mesh_update_report.ml:98 | Ignore relative overrides, try absolute HOME, otherwise no settings path. |
| MESH_CACHE_DIR | lib/mesh_paths.ml:45 | Same absolute requirement and normalization as conf_dir. |
| MESH_CACHE_DIR | history/mesh_history_index.ml:57 | Nonempty absolute path or home-derived cache. Relative paths raise. |
| MESH_CACHE_DIR | runner_commands/history_native.ml:13 | Accept any nonempty override. Otherwise require nonempty HOME or exit 78. |
| MESH_CACHE_DIR | lib/mesh_update_report.ml:69 | Ignore relative overrides and fall back to absolute HOME or no cache. |
| HOME | lib/mesh_read.ml:19 | Required absolute path longer than one character. |
| HOME | lib/mesh_paths.ml:19 | Empty or missing triggers real-user passwd lookup. |
| HOME | web/front_main.ml:458 | Only missing triggers real-user passwd lookup. Empty survives. |
| HOME | clients/transports/codex_wake.ml:51 | Missing uses passwd, then the filesystem root on lookup failure. |
| MESH_SESSION_TOKEN | session_cli/event_cli.ml:107 | Missing becomes empty, present values are stripped of surrounding Unicode whitespace. |
| MESH_RUNTIME_DIR and XDG_RUNTIME_DIR | platform/runtime_dir.ml:184 and platform/mesh_platform.ml:71 | Both prefer the Mesh override. Server validates ownership and platform fallback. Client constructs a socket path without the same validation. |
| MESH_MCP_TRACE_JOURNAL | runner_commands/board_mcp_native.ml:11 and runner/bin/mesh_runner_main.ml:57 | Board selects the observer on a nonempty value, work requires an absolute path. The observer separately checks absolute paths at trace/mesh_trace_journal.ml:99. |

### Environment access points

The [typed settings reference](../ocaml/base/environment/environment.reference.md)
is generated from the registry. Run `dune runtest base/environment` inside
`ocaml/` to check it. The migration list in `tests/ocaml-environment-readers.txt`
must remain empty. The direct access table below records the original inventory.

Direct process access and injected lookups are separate. A callback passed at
startup can still read on every use. The first table identifies direct reads,
callbacks and environment snapshots by line. The second tracks literal keys,
including forwarding and child-only assignments. A documentation match means
a whole-name mention in README.md or docs at the source revision, without this
map. Timing refers to when the owning component is created (start), the first
forced value (lazy), an individual operation (use) or constructing a child
environment (child). Mixed readers retain their individual policies.

| File | Direct process access lines |
| --- | --- |
| accounts/carry/mesh_accounts_carry.ml | 531 |
| claude_wake/mesh_claude_policy.ml | 40 |
| client/bin/mesh_client_main.ml | 63 |
| conversation_protocol/mesh_native_frame.ml | 144, 159 |
| conversation_store/mesh_conversation_store.ml | 23 |
| flow/mesh_flow_cli.ml | 7 |
| front_history/history_db_process.ml | 48 |
| history/mesh_history_index.ml | 30, 38, 52, 65 |
| lib/mesh_artifacts_worker.ml | 62 |
| lib/mesh_board_mcp.ml | 28, 31 |
| lib/mesh_notes_connector.ml | 39, 42 |
| lib/mesh_project_observation.ml | 100 |
| lib/mesh_project_store_io.ml | 62 |
| lib/mesh_pty_agent_stop.ml | 102 |
| lib/mesh_ptyhost.ml | 116, 260, 458, 1612, 3280 |
| lib/mesh_read.ml | 19 |
| lib/mesh_update_host.ml | 151 |
| platform/mesh_platform.ml | 63, 68 |
| runner/bin/mesh_runner_main.ml | 57, 91 |
| runner_commands/board_mcp_native.ml | 9, 11 |
| runner_commands/demo_maintain_native.ml | 29 |
| runner_commands/history_native.ml | 13, 16, 24, 49, 54, 94, 97 |
| runner_commands/open_native.ml | 97 |
| runner_commands/platform_native.ml | 281, 294, 449, 579, 667 |
| runner_commands/profile_native.ml | 490 |
| runner_commands/sessions_native.ml | 21 |
| session_cli/attach_native.ml | 11, 62 |
| session_cli/rename_native.ml | 11, 44 |
| trace/mesh_trace_journal.ml | 99, 137 |
| web/files_routes.ml | 165 |
| web/front_main.ml | 39, 73, 104, 124, 143, 161, 255, 354, 417, 430, 458, 464, 490, 496, 519, 614, 670, 698, 709, 712, 714, 739, 740 |
| web/history_resume.ml | 422 |
| web/lifecycle/lifecycle_routes.ml | 109, 116 |
| web/session_artifact_routes.ml | 19 |
| work_mcp/lib/work_err.ml | 125 |
| work_mcp/lib/work_identity.ml | 50 |
| work_mcp/lib/work_render.ml | 75 |
| work_mcp/lib/work_repo.ml | 101 |
| work_mcp/lib/work_tools_read.ml | 66 |
| work_read/lib/wr_attachment.ml | 10, 90, 117 |
| work_read/lib/wr_context.ml | 295, 392 |
| work_read/lib/wr_load.ml | 27 |
| work_write/lib/ww_cmd.ml | 57, 72 |
| worklog/lib/ctx.ml | 117 |
| worklog/lib/gitrun.ml | 26 |
| worklog/lib/session.ml | 63 |

| Key | Timing | Interpretation | Mentioned | References |
| --- | --- | --- | --- | --- |
| CODEX_HOME | use | Provider directory override, otherwise home-based discovery | yes | clients/transports/codex_wake.ml:282 · web/codex_wake.ml:278 |
| COPILOT_HOME | use | Optional history root override | yes | history/mesh_history_index.ml:239 |
| GEMINI_CLI_HOME | use | Optional provider home override | yes | history/mesh_history_index.ml:230 |
| HOME | mixed | Home path, nonempty checks and passwd fallback vary by reader | yes | accounts/carry/mesh_accounts_carry.ml:87,393 · accounts/resolver/mesh_account_resolver.ml:518 · claude_wake/mesh_pycompat.ml:80 · clients/transports/codex_wake.ml:51,288 · history/mesh_history_index.ml:52 · history_sqlite/mesh_history_sqlite.ml:168 · lib/mesh_paths.ml:19 · lib/mesh_read.ml:19 · lib/mesh_update_host.ml:30 · lib/mesh_update_report.ml:69,98 · lifecycle/account_context.ml:71 · mesh_sessions/agent/mesh_agent_roots.ml:13 · runner_commands/history_native.ml:16,54,97 · runner_commands/platform_native.ml:294 · web/codex_wake.ml:47,284 · web/config_routes.ml:777 · web/front_listing_wiring.ml:86 · web/front_main.ml:458 · web/g1_routes.ml:146 · web/g3_wiring.ml:33 · web/g6_routes.ml:197 · web/g7a_routes.ml:270 · web/history_resume.ml:424 · web/lifecycle/lifecycle_routes.ml:163 · web/lifecycle/session_action_routes.ml:136 · work_mcp/lib/work_render.ml:75 · work_mcp/lib/work_repo.ml:29 · work_mcp/lib/work_tools_read.ml:66 · work_read/lib/wr_context.ml:133,271 · worklog/lib/ctx.ml:72 |
| MESH_AGY_QUIET_SECONDS | start | Decimal quiet interval, 30 seconds on missing or invalid input | yes | web/front_listing_wiring.ml:163 |
| MESH_ALLOW_NON_LOOPBACK | start | Only 1 enables non-loopback hosts | yes | web/front_env.ml:119 |
| MESH_ANSWER_BUTTONS | start | Only 1 enables buttons | yes | web/push_owner.ml:33 |
| MESH_ARTIFACTS_CMD | use | Command path, otherwise board MCP command selection | yes | web/session_artifact_routes.ml:21 |
| MESH_BIN_DIR | use | Optional executable directory before installation lookup | yes | launch/launch_install.ml:128,135 · work_api/mesh_work_api.ml:83,117 |
| MESH_BOARD_MCP_CMD | use | Command path, otherwise installed executable lookup | no | web/session_artifact_routes.ml:25 |
| MESH_CACHE_DIR | mixed | Cache path override, otherwise home-derived cache | yes | history/mesh_history_index.ml:57 · lib/mesh_paths.ml:45 · lib/mesh_update_report.ml:69 · runner_commands/history_native.ml:13 · web/g7a_routes.ml:312 |
| MESH_CLAUDE_TUI | use | Only default selects default, otherwise fullscreen | yes | launch/launch_install.ml:241 |
| MESH_CLAUDE_WAKE_CONFIRM_SECONDS | start | Trimmed decimal seconds 1–300, default 20 | no | clients/transports/claude_poster.ml:83 · web/claude_poster.ml:83 |
| MESH_CODEX_QUEUE_MAX_TRACKED | use | Trimmed integer 1–1024, default 1024 | yes | agent_mail/mesh_agent_wake.ml:266 |
| MESH_CODEX_QUEUE_TIMEOUT_SECONDS | use | Trimmed float seconds 1–60, default 15 | yes | agent_mail/mesh_agent_wake.ml:258 |
| MESH_CODEX_QUEUE_WAKE | use | Enabled unless 0 | yes | agent_mail/mesh_agent_wake.ml:273 |
| MESH_CONF_DIR | mixed | Directory, divergent requirements above | yes | flow/mesh_flow_cli.ml:7 · history/mesh_history_index.ml:56 · launch_helpers/lh_common.ml:20 · lib/mesh_artifacts_worker.ml:62 · lib/mesh_paths.ml:42 · lib/mesh_project_store_io.ml:62 · lib/mesh_update_report.ml:98 · runner_commands/history_native.ml:49,94 · web/g5_accounts_front.ml:157 · web/g7a_routes.ml:292 · web/lifecycle/lifecycle_routes.ml:146 · web/session_artifact_routes.ml:54 |
| MESH_CONVERSATION_LIFELINE | use | Colon-separated descriptor, device and inode, absent disables check | no | conversation_store/mesh_conversation_store.ml:23 |
| MESH_EVENT_BIN | child | Event executable path exported by launcher | yes | launch/launch_resume.ml:388 |
| MESH_EVENT_DEBUG | use | Only 1 enables event diagnostics | yes | session_cli/event_cli.ml:155,159 |
| MESH_FORGE_WATCH_AUTO_APPROVE | start | Comma-separated approval settings, absent off | yes | web/forge_watch_runtime.ml:931 |
| MESH_FORGE_WATCH_CONFIG | start | Optional configuration override | yes | web/forge_watch_runtime.ml:915 |
| MESH_HISTORY_CMD | use | Nonempty command override, empty treated as absent | yes | front_history/history_db_local.ml:24 · front_history/history_db_process.ml:9 |
| MESH_HISTORY_DB | use | Override path, otherwise history.sqlite under the cache directory | yes | runner_commands/history_native.ml:24 |
| MESH_HISTORY_DB_DISABLE | use | Nonempty setting disables database | no | front_history/history_db_local.ml:21 |
| MESH_HISTORY_RESUME_GRACE | start | Trimmed seconds, default 20, bounds 1–60 | yes | web/history_resume.ml:442 |
| MESH_HOST | start | Bind address, default 127.0.0.1, loopback check | yes | web/config_report.ml:51 · web/front_env.ml:120 |
| MESH_LAUNCH_SETTINGS | use | Optional physical absolute settings file, read through env_name at line 694 | yes | launch/launch_settings.ml:63 |
| MESH_LOCAL_EXTENSION | start | Only 1 enables extension | yes | web/front_env.ml:139 |
| MESH_MCP_TRACE_JOURNAL | start | Absolute journal path, absent disables journal | yes | launch/launch_install.ml:259,260,269,270 · launch_helpers/lh_common.ml:28,81,82 · runner/bin/mesh_runner_main.ml:57 · runner_commands/board_mcp_native.ml:11 · trace/mesh_trace_journal.ml:99 |
| MESH_MCP_TRACE_PLUGIN | start | Nonempty plugin path, otherwise journal selection | yes | launch/launch_install.ml:263,264 · launch_helpers/lh_common.ml:28 · runner_commands/board_mcp_native.ml:9 |
| MESH_MESH_HISTORY_CMD | use | Optional native history executable override | yes | conversation_protocol/mesh_native_frame.ml:13 |
| MESH_NODE | use | Dictation executable, default node, explicit path must be absolute | yes | web/dictation_worker.ml:239 |
| MESH_NOTES_ADAPTER | use | Only 1 enables notes | yes | launch/launch_install.ml:255 |
| MESH_NOTES_MCP_URL | use | Required URL for notes connector | yes | lib/mesh_notes_connector.ml:39 · web/session_artifact_routes.ml:47 |
| MESH_NOTES_TOKEN_FILE | use | Required credential file for notes connector | yes | lib/mesh_notes_connector.ml:42 · web/session_artifact_routes.ml:48 |
| MESH_OPAM_SWITCH | use | Optional switch selector for tool resolution | yes | launch/launch_install.ml:95 · work_api/mesh_work_api.ml:93 |
| MESH_OPENCODE_RESUME_OPERATION | child | Resume operation string | no | g7b/relaunch/g7b_relaunch.ml:1011 |
| MESH_OPENCODE_RESUME_SESSION | child | Resume session identifier | no | g7b/relaunch/g7b_relaunch.ml:1010 |
| MESH_OPENCODE_RESUME_SOCKET | child | Resume socket path | no | g7b/relaunch/g7b_relaunch.ml:1010 |
| MESH_OPENCODE_ROUTE_SOCKET | child | Route socket path | no | front_listing/listing_routes.ml:54,57 · g7b/relaunch/g7b_relaunch.ml:892 · web/lifecycle/session_relaunch.ml:309,385 |
| MESH_PORT | mixed | TCP port, divergent policies above | yes | launch/launch_install.ml:258 · launch_helpers/lh_common.ml:21 · lib/mesh_board_mcp.ml:31 · lib/mesh_paths.ml:54 · web/front_env.ml:114 |
| MESH_PROJECT_OBSERVATION_ENTRY | start | Absolute entry and runtime required together, otherwise no runtime | yes | lib/mesh_project_observation.ml:100 |
| MESH_PROJECT_OBSERVATION_RUNTIME | start | Absolute executable and entry required together, otherwise no runtime | yes | lib/mesh_project_observation.ml:100 |
| MESH_PROJECT_ROSTER_CLI | use | Optional roster executable override | yes | project_reads/project_artifacts.ml:193 |
| MESH_PROJECT_ROSTER_PIPELINE_CLI | use | Optional roster pipeline executable override | yes | project_reads/project_artifacts.ml:279 |
| MESH_PTYHOST_AGENT_STOP_GRACE | start | Trimmed finite float seconds 0–3, default 3 | no | lib/mesh_pty_agent_stop.ml:102 |
| MESH_PTYHOST_HUMAN_LEASE_GRACE | lazy | Trimmed finite nonnegative float seconds, default 600 | no | lib/mesh_ptyhost.ml:458 |
| MESH_PTY_AGENT_UID | start | Optional isolated numeric user ID, checked against process identity | no | lib/mesh_ptyhost.ml:116 |
| MESH_PTY_OBSERVE_BASENAME | start | Optional sink basename, absent disables observation | no | lib/mesh_ptyhost.ml:3280 |
| MESH_PUSH | start | Enabled unless 0 | yes | web/push_owner.ml:32 |
| MESH_RUNNER_DEMO_CAP | child | Demo capability forwarded by launch | no | launch/launch_install.ml:258 · lib/mesh_ptyhost.ml:105 |
| MESH_RUNNER_LOCAL_CLIENT_ID | start | Optional lx- identifier, 4–64 ASCII letters, digits, hyphens or underscores | yes | web/front_main.ml:614 |
| MESH_RUNTIME_DIR | mixed | Runtime directory override, otherwise platform lookup | yes | clients/transports/codex_wake.ml:39 · lib/mesh_ptyhost.ml:78,159 · platform/mesh_platform.ml:71 · platform/runtime_dir.ml:184,188 · web/codex_wake.ml:35 |
| MESH_SESSION | mixed | Session name forwarded by launcher, required by session commands | yes | g7b/lifecycle/g7b_session.ml:357 · launch/launch_install.ml:267 · launch_helpers/lh_common.ml:84 · runner_commands/open_native.ml:217 · session_cli/attach_cli.ml:53,141 · session_cli/rename_cli.ml:121 · work_mcp/lib/work_identity.ml:34,46 · work_read/lib/wr_context.ml:152 · work_write/lib/ww_cmd.ml:17 |
| MESH_SESSIONS_WAIT | start | Decimal wait in seconds, default 2 | yes | web/front_listing_wiring.ml:243 |
| MESH_SESSION_TOKEN | mixed | Credential, required by some readers and optional for tracing | yes | g7b/lifecycle/g7b_session.ml:357 · launch/launch_install.ml:258 · launch_helpers/lh_common.ml:65,70 · lib/mesh_board_mcp.ml:28 · runner_commands/open_native.ml:211 · session_cli/attach_cli.ml:54 · session_cli/event_cli.ml:107 · trace/mesh_trace_journal.ml:137 · work_mcp/lib/work_identity.ml:75 · work_write/lib/ww_cmd.ml:18 |
| MESH_TEST_INSTANCE | use | Marker inspected in another process environment | no | front_listing/listing_describe.ml:30,124,143 |
| MESH_TEST_SESSIONS_COMPLETE | start | Only 1 enables complete listing wait | yes | web/front_listing_wiring.ml:244 |
| MESH_TEST_TERMINAL_PARENT | use | Test process marker | no | front_listing/listing_describe.ml:31 |
| MESH_TRUST_PROXY | start | Only 1 enables forwarded address trust | yes | web/front_env.ml:137 |
| MESH_UPDATE_CHECK | use | Disabled by 0 or notice level off | yes | lib/mesh_update_report.ml:207,214 |
| MESH_UPDATE_DEBUG | use | Only 1 enables diagnostics | yes | lib/mesh_update_host.ml:28 |
| MESH_UPDATE_IMAGE_TEST_HOSTS | use | Optional host override for image checks | no | lib/mesh_update_image.ml:320 · web/g7a_routes.ml:312 |
| MESH_UPDATE_NOTICE | use | Notice level, default all on unknown input | yes | lib/mesh_update_report.ml:80,208 |
| MESH_WHISPER_ | child | Prefix for forwarded settings, not a standalone option | no | web/dictation_worker.ml:248 |
| MESH_WHISPER_URL | use | Nonempty endpoint enables worker, absent or empty disables it | yes | web/dictation_worker.ml:221 |
| MESH_WORK_INSTANCE_REGISTRATION | mixed | Optional registration path for work operations | yes | web/session_artifact_routes.ml:43 · work_api/mesh_work_api.ml:59,60 · work_read/lib/wr_attachment.ml:12 |
| MESH_WORK_READ_TIMEOUT | use | Positive decimal seconds, default 5 | yes | work_api/mesh_work_api.ml:143 |
| OPAMROOT | use | Optional opam root path | yes | work_api/mesh_work_api.ml:104 |
| OPAM_SWITCH_PREFIX | use | Optional installation prefix | yes | work_api/mesh_work_api.ml:95 |
| OPENCODE_DB | use | Optional database location | yes | history_sqlite/mesh_history_sqlite.ml:174 |
| PATH | mixed | Executable search path, inherited or supplied by the caller | yes | history/mesh_history_index.ml:38 · project_reads/project_issues.ml:361 · web/config_report.ml:88 · web/files_routes.ml:142 · work_api/mesh_work_api.ml:51 |
| PI_CODING_AGENT_DIR | mixed | Optional agent state directory | yes | history/mesh_history_index.ml:222 · launch_effects/restore_launch.ml:177 |
| SHELL | use | Optional shell executable | yes | lib/mesh_ptyhost.ml:1612 |
| VIBE_HOME | use | Optional provider state directory | yes | history/mesh_history_index.ml:250 |
| WL_AGENT | use | Optional work agent identifier | yes | work_mcp/lib/work_identity.ml:21 · worklog/lib/session.ml:75 |
| WL_HOME | use | Work repository override, otherwise home-derived | yes | work_mcp/lib/work_repo.ml:43 · worklog/lib/ctx.ml:84 |
| WL_HOST | use | Optional host label | yes | worklog/lib/ctx.ml:123 |
| WL_LOCK_TIMEOUT | use | Float seconds, default 30, clamp negative to zero | yes | worklog/lib/ctx.ml:113 |
| WL_NOW | use | Optional work clock override | yes | worklog/lib/ctx.ml:105 |
| WL_SESSION | use | Optional session identifier | yes | worklog/lib/session.ml:65 |
| WORK_MCP_DEBUG | use | Presence enables diagnostics, including empty | yes | work_mcp/lib/work_err.ml:125 |
| XDG_DATA_HOME | use | Optional data root, checked during carry | yes | accounts/carry/mesh_accounts_carry.ml:531 · history_sqlite/mesh_history_sqlite.ml:164 |
| XDG_RUNTIME_DIR | use | Optional runtime directory | yes | platform/runtime_dir.ml:185 |

### Indirect keys and child environments

The account resolver (accounts/resolver/mesh_account_resolver.ml:518) and
carry path (accounts/carry/mesh_accounts_carry.ml:87) select CLAUDE_CONFIG_DIR
or CODEX_HOME by provider at use time. Require an absolute override, otherwise
use .claude or .codex under absolute HOME. Refuse when neither is available.

The PTY host (lib/mesh_ptyhost.ml:67–86,260) and Codex wake paths
(clients/transports/codex_wake.ml:36–45 and web/codex_wake.ml:32–41)
copy present strings when constructing a child environment. Missing values
are omitted. The keys are HOME, USER, LOGNAME, PATH, SHELL, LANG, LC_ALL,
LC_CTYPE, XDG_RUNTIME_DIR, MESH_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME,
DBUS_SESSION_BUS_ADDRESS, DISPLAY, WAYLAND_DISPLAY, SSH_AUTH_SOCK, EDITOR and
VISUAL. Preserve the separate isolated-agent environment at lib/mesh_ptyhost.ml:151.
Codex wake sets TERM and COLORTERM and adjusts PATH. The queue wake filter
(agent_mail/mesh_agent_wake.ml:240) retains HOME, USER, LOGNAME, PATH, LANG,
LC_ALL, LC_CTYPE, TMPDIR, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME
and CODEX_HOME from a supplied environment. These are forwarding rules,
independent of how the same names are parsed for local use.

### Test-only names

These additional quoted MESH names occur only in test or fixture sources.
Keep them out of the operator configuration API.

| Key | Test references |
| --- | --- |
| MESH_DEMO_ADMISSION_VECTORS | mesh_wire/test/demo_runtime_admission_test.ml:47 |
| MESH_DEMO_CATALOG_VECTORS | mesh_wire/test/demo_runtime_catalog_test.ml:28 |
| MESH_DEMO_INPUT_SCHEMA_VECTORS | mesh_wire/test/demo_input_schema_test.ml:9 |
| MESH_OC_TRANSFER_BINARY | accounts/carry/test/test_opencode_transfer.ml:1340 |
| MESH_OC_TRANSFER_EXPECTED | accounts/carry/test/test_opencode_transfer.ml:1347 |
| MESH_OC_TRANSFER_ID | accounts/carry/test/test_opencode_transfer.ml:1343 |
| MESH_OC_TRANSFER_SOURCE | accounts/carry/test/test_opencode_transfer.ml:1341 |
| MESH_OC_TRANSFER_WORKSPACE | accounts/carry/test/test_opencode_transfer.ml:1342 |
| MESH_PARENT_ONLY | mesh_wire/test/ptyhost_harness.ml:48 · test/ptyhost_env_input_test.ml:176 |
| MESH_PROJECT_HOOKS | clients/test/client_contract_test.ml:55 · launch/test/args/test_launch_args.ml:24 · launch_helpers/test/test_launch_helpers.ml:19 · web/test/forge_watch_route_test.ml:1245 |
| MESH_PROJECT_VALIDATOR_ENTRY | test/project_fd_ownership_test.ml:19 · test/project_host_test.ml:482 · test/project_observation_test.ml:93 |
| MESH_PTYHOST_CMD | mesh_wire/test/ptyhost_harness.ml:22 · mesh_wire/test/ptyhost_harness_cleanup_test.ml:103 · mesh_wire/test/ptyhost_harness_cleanup_test.ml:332 · mesh_wire/test/ptyhost_interop.ml:238 · web/lifecycle/test/lifecycle_replay_itf.ml:98 · web/lifecycle/test/lifecycle_replay_itf.ml:101 |
| MESH_SCENE_V1_VECTORS | mesh_wire/test/demo_scene_test.ml:55 |
| MESH_SCENE_V2_VECTORS | mesh_wire/test/demo_scene_test.ml:56 |
| MESH_SCENE_VECTORS | mesh_wire/test/demo_scene_test.ml:54 |
| MESH_T44_OUT | mesh_wire/test/ptyhost_lifecycle_itf.ml:436 · mesh_wire/test/ptyhost_lifecycle_itf.ml:1156 |
| MESH_TEST_ABSENT | platform/test/test_live_darwin.ml:105 |
| MESH_TEST_BIND_ROOTS | accounts/carry/test/test_native_source.ml:371 |
| MESH_TEST_EMPTY | platform/test/test_live_darwin.ml:105 · platform/test/test_live_darwin.ml:111 |
| MESH_TEST_MAIL_THROW | web/test/front_wake_web.ml:68 |
| MESH_TEST_OPENCODE_SOURCE_REVISION | accounts/carry/test/opencode_lineage_driver.ml:37 |
| MESH_TEST_OVERRIDE | platform/test/test_live_darwin.ml:102 · platform/test/test_live_darwin.ml:117 |
| MESH_TEST_PROFILE_ROOT | platform/test/test_live_darwin.ml:79 |
| MESH_TEST_PUSH_LISTING | web/test/front_push_web.ml:26 |
| MESH_TEST_RESTART_EXIT_EARLY | web/lifecycle/test/operator_restart_test_agent.ml:8 |
| MESH_TEST_SESSION_INFO_FLAG | web/lifecycle/test/front_all_web.ml:22 |
| MESH_TEST_TRACE_OUTPUT | test/mesh_trace_plugin_fixture.ml:15 |
| MESH_UNRELATED | web/test/dictation_worker_stub.ml:132 |
| MESH_WHISPER_UNIT_INVALID | web/test/dictation_worker_stub.ml:133 |
| MESH_WHISPER_UNIT_TEST | web/test/dictation_worker_stub.ml:131 |
| MESH_X | agent_mail/test/test_agent_mail.ml:432 · agent_mail/test/test_agent_mail.ml:941 |
