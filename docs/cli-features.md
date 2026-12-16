# CLI feature matrix

This matrix describes Mesh integrations, including their limits. An agent's own
feature is not automatically a Mesh feature. The [client contract](../ocaml/clients/client_intf.ml)
requires each declaration to provide the operations; unsupported operations and
channels remain explicit.

**Supported** means Mesh implements the feature. **Partial** names a limitation.
**Unavailable** means Mesh provides no implementation. **In progress** is not a
released integration. Version-specific qualification is separate from support.

## Features

| CLI | Launch and Mesh MCP tools | Working / idle state | Resume | History and pins | Named account profiles | Automatic mail wake |
|---|---|---|---|---|---|---|
| Claude Code | Supported | Supported: hooks | Supported | Supported | Supported | Native socket when available; idle-gated terminal fallback |
| Codex | Supported | Supported: rollout inspection | Supported | Supported | Supported | Native queue for an exact conversation, after the current turn |
| Pi | Supported: Pi 1.3 or later | Supported: extension activity | Supported: transcript path | Supported | Supported | Native extension with acknowledgment |
| OpenCode | Supported | Supported: plugin events | Supported | Supported | Partial: OpenCode 2 native profiles | Idle-gated terminal fallback |
| Gemini CLI | Supported | Supported: hooks | Partial: some chats offer a command to run | Supported | Unavailable | Idle-gated terminal fallback |
| Antigravity | Partial: requires the Mesh plugin | Supported: plugin events | Partial: non-latest workspace conversations offer a command | Supported | Unavailable | Unavailable: manual inbox check |
| Copilot CLI | Supported | Supported: plugin hooks | Supported | Supported | Unavailable | Unavailable: manual inbox check |
| Mistral Vibe | Supported | Supported: hooks | Supported | Supported | Unavailable | Idle-gated terminal fallback |
| Qwen Code | In progress | In progress | In progress | In progress | In progress | Native channel under qualification; not yet connected to Mesh mail |

Working / idle support does not imply that every question or permission dialog
is observable. State support describes sessions launched with Mesh's hooks or
extension; external-process idle detection is narrower. Copilot and Vibe started
outside Mesh have no reliable idle observation, and an interrupted Vibe turn can
remain marked working. Codex wake readiness is checked against its exact rollout and
does not infer permission from a quiet terminal. See [agent hooks](agent-hooks.md)
and [supported agents](agents.md) for per-client details.

History deletion is supported for Claude Code, Codex, Pi and Gemini CLI. Mesh does
not delete the OpenCode, Antigravity, Copilot or Vibe stores. Profile support does
not mean every source/target account combination can be switched: the supported
paths and required confirmations are described in [account profiles](operations.md#account-aliases-separate-claude-and-codex-accounts).
Named-profile launches and live account switching have separate requirements:
Pi switching needs two named profiles and revision-bound transfer support;
on macOS, foreground identity and the selected profile overlay are checked through
native process inspection. The [real Pi switch tests](../tests/pi-native-switch-real.test.ts)
cover agent and operator switches while retaining the shell and conversation.
OpenCode switching is qualified for versions 2.3.2 and 2.4.2 on Linux. See the
[backend profile qualification](backend-account-profiles.md).

## Signal reception

Mail storage, transport submission, CLI reception and handled mail are different
facts. A positive queue-process exit or a successful PTY write establishes a
submission, not an independently confirmed reception.

| CLI | Current transport | Reception evidence | Fallback / limitation |
|---|---|---|---|
| Claude Code | Per-session messaging socket | The current implementation confirms when the agent reads its inbox | Terminal fallback only if no socket line could have been sent; a possible native write stays unconfirmed |
| Codex | `codex queue` under the target account | Exit zero confirms queue submission | No typed fallback; uncertain attempts are retained without replay |
| Pi | Extension wake stream | Extension acknowledgment after the notice is persisted | Disconnected or unacknowledged notices remain pending |
| OpenCode | Atomic PTY notification | Host acceptance of the submitted notice | Waits for an idle event and a clean human-input lease |
| Gemini CLI | Atomic PTY notification | Host acceptance of the submitted notice | Waits for an idle event and a clean human-input lease |
| Mistral Vibe | Atomic PTY notification | Host acceptance of the submitted notice | Waits for an idle event and a clean human-input lease |
| Antigravity | None | None | An existing pending message does not wake the agent |
| Copilot CLI | None | None | An existing pending message does not wake the agent |
| Qwen Code | Candidate native session messaging / embedding input channel | Laboratory qualification is separate from the pending Mesh integration | Respect inbound policy, exact session identity, duplicate handling and the distinction between input submission and reception |

The Qwen integration's evaluation target is Qwen Code **0.30.0**. Its native
interfaces are documented in the [cross-session protocol](https://qwenlm.github.io/qwen-code-docs/en/users/features/cross-session-protocol/)
and [dual-output embedding channel](https://qwenlm.github.io/qwen-code-docs/en/users/features/dual-output/).
Neither the vendor protocol nor a laboratory trial alone makes the client a
built-in Mesh integration.

## Checks and maintenance

The common [contract tests](../ocaml/clients/test/client_contract_test.ml) cover
all declarations, registry completeness, explicit unavailable channels and safe
fallback behavior. Preparation tests cover selected account environments,
transcript confinement, executable trust, private caches and hook metadata.
Conversation checks separately cover exact account roots, Pi symlink confinement
and duplicate transcripts, and OpenCode's selected profile database. Settings
checks exercise the platform CLI, including preserved permission arguments and
explicit refusal of unsupported clients.
Process-discovery tests exercise a registered extension through the real listing,
nested-helper exclusion, foreground priority and the shared command-line cache.
Activity checks preserve idle thresholds and the limited resource-metrics policy.
Account checks distinguish service, observed-source and target roots, preserve
source revision and process binding, and refuse uncertain writer observations.
Host checks cover each declared client, lazy argument inspection and conflicting
kernel identities. An injected-client regression preserves incarnation selection,
bound-stop requirements, input eligibility and strict host request schemas.
The route regression checks the registry, listing and switch against the same
owned socket, including refusal of a stale process incarnation.
Lifecycle extension tests use custom names for prepared resume, receipt reports
and standby activation, retaining stop/start proofs and checkpoint ordering.
They also cover approved creation, settings admission, native profile gates and
operator selection with strict request schemas. The launch catalogue accepts
registered presets without an additional legacy enum member. Registry-derived
defaults and stored configuration select the same extension; unknown presets,
invalid options, escaping folders and stale revisions remain refused.
Separate compilation tests reject a client without its required `Signal` or
`Preparation` module. `fixture-cli` is a fictional ninth client used to test
extension and private state types; it is not a product integration.

| CLI | Existing integration checks |
|---|---|
| Claude Code | CLI doubles: [socket wake](../tests/claude-socket-wake.test.ts), [idle gate](../tests/wake-idle-gate.test.ts) |
| Codex | CLI doubles: [launch presets](../tests/codex-presets.test.ts), [queue wake and late discovery](../tests/codex-queue-wake.test.ts), [account binding](../tests/web-front-codex-wake-account.test.ts) |
| Pi | Real CLI, MCP catalogue only: [catalogue](../tests/pi-mcp-real.test.ts); extension transport: [wake retry](../tests/pi-wake-retry.test.ts) |
| OpenCode | [Presets](../tests/opencode-presets.test.ts), [v2 presets](../tests/opencode-v2-presets.test.ts), [real v2](../tests/opencode-v2-real.test.ts) |
| Gemini CLI | [Presets and notifications](../tests/gemini-presets.test.ts) |
| Antigravity | [Presets](../tests/agy-presets.test.ts), [native plugin](../tests/agy-plugin-native.test.ts) |
| Copilot CLI | [Presets](../tests/copilot-presets.test.ts), [real CLI](../tests/copilot-real.test.ts) |
| Mistral Vibe | [Presets](../tests/vibe-presets.test.ts), [real CLI](../tests/vibe-real.test.ts) |
| Qwen Code | Mesh integration checks are in progress |

Tests with CLI doubles establish the transport contract. Real-client checks
must name the tested CLI version and cover idle, active-turn and permission
states in an isolated session. A skipped or unavailable real-client check is
not a qualification pass. Follow the [integration protocol](agent-integration.md)
when adding a client or updating its status, and update this matrix, its tests
and the home page together when an integration becomes available.
