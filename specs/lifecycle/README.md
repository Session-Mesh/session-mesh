# Session lifecycle model

`lifecycle.qnt` is a [Quint](https://quint-lang.org) model of how the web server starts, stops,
restarts, switches and restores sessions. It was written from the former Python web server
(`server.py`, `respawn.py`, `sessionrequests.py`) and the PTY host as they were at `main`
707eec2cdb (unchanged at e59c2970d0); the [action map](#action-map) gives, for each action, the
OCaml code that the web server, `mesh-web`, runs now. A name in Python form in this document
(`respawn.same_incarnation`, `api_history_resume`, `_stop_agent`) names the former Python
function the model was written from. The model has safety invariants, and they are checked by random simulation (`quint run`) and by bounded model
checking with Apalache (`quint verify`).

| File | Content |
| --- | --- |
| `lifecycle.qnt` | The model: state, actions, `step`, the invariants and the reachability witnesses |
| `lifecycle_test.qnt` | Scenario tests: one run per flow, plus the deliberate defect |
| `traces/defect-early-release.itf.json` | The counterexample Apalache found for the deliberate defect (ITF) |
| `traces/python-holder-restart-resume.itf.json` | The counterexample Apalache found for the former Python server's semantics of the registry holder (ITF) |
| `traces/replay-scenario.itf.json` | The request-level scenario, for a replay against the web server (ITF, generated with a fixed seed) |

`npm run check:lifecycle-model` (`tools/check-lifecycle-replay-itf.mjs`, run by
`scripts/test-local.sh`) checks the parts of this directory that are cheap enough for every
change: the typecheck, the scenario tests, the request-level scenario, a bounded simulation of the
request-level steps and one deliberate defect (see [Request-level replay](#request-level-replay)).
It uses the lockfile-pinned Quint 0.32.0, its local TypeScript backend and an empty, throwaway
`QUINT_HOME`, as `check:ptyhost-lifecycle` does. The other checks below need `quint verify`, which
needs a Java runtime (Quint downloads Apalache on first use); nothing in CI runs them.

## Reading the model

The whole state is one record, `s`. It has five parts:

- **The PTY host.** `hostUp`, and `term`: one record per session name, holding the incarnation
  (`inc`, the host's `created`), the creation receipt (`rcpt`), the conversation and account the
  session runs (its meta), the switch input fence (`fence`, 0 when there is none) and the meta
  nonce.
- **The processes.** `procs`: the agent processes, in a session or outside the mesh (`at: "ext"`).
  A process with `fg: false` is an agent that outlived an uncertain stop, detached from its
  terminal.
- **Durable state.** `disk` holds transcripts as (conversation, account) pairs. `offers` holds the
  restore offers with their restore intent. `reqs` holds the session-action requests, and
  `fences` the native-switch fence evidence files. All of these survive a crash of the web server.
- **The web server's memory.** `op` is the lifecycle operation in flight, with its phase. `held`
  and `recent` are the offers and conversations held in memory. A crash of the web server loses
  all three.
- **Ghost variables.** These are history the server does not keep; the invariants read them.
  They are `inspect` (conversations the owner was told to inspect before acting), `owned` and
  `released` (conversations a session ran, and the ones the owner let go), `exactNonces` and
  `staleOk` (see I3), `earlyRelease`, `staleDelivered`, and `events`
  (milestones for the witnesses).

One step is one PTY-host request with the server's reading of its reply, one durable write, or
one event of the environment. This is the same unit as the ordered effect traces of the OCaml
ports. Every outcome a request can have is a nondeterministic argument of its action: success, a
final refusal, a lost reply after the host acted, a lost reply before it acted, and for
`stop_agent_if` the uncertain outcomes as well. Crashes are separate actions that can happen
between any two steps:

- `hostCrash` and `hostRestart`: the PTY host dies and comes back.
- `webCrash` and `webRestart`: the web server dies and comes back.
- `agentExit`: an agent exits on its own.
- Write failures: arguments of the write actions (`saveFence`, `exactBegin`, `exactCreate`).

`step` is the full model. `stepSwitch` restricts it to the switch flows, the crashes and the
actors that can touch a switched session. Each branch of `stepSwitch` is a branch of `step`.
`initSwitch` starts from two approved requests (a native switch and a legacy switch of `n1`
from account A to B). This pair lets the checkers reach the end of a switch, which takes 8 steps
from `initSwitch` and 11 from `init`.

The universe is fixed:

- session names: `n1`, `n2`
- conversations: `c1`, `c2`, `c3`
- accounts: `A`, `B`
- browser tabs: `t1`, `t2`
- requests: `1`, `2`

At `init`, `n1` runs `c1` under A, `c2` runs outside the mesh under A, and `c3` is new.

## Invariants

Each invariant is a `val` of `lifecycle.qnt`. `safety` is their conjunction.

| Invariant | Statement |
| --- | --- |
| I1 `noDoubleRun` | No conversation is ever run by two processes. A copy carried to another account counts as the same conversation. |
| I2 `fenceSafety` | The fence is held from its acquisition until the switch's outcome is known (`fenceHeldWhileSwitching`). It is never released by the switch after the agent was signalled, unless the target or the restarted source was accepted (`noEarlyRelease`). An agent left running by an uncertain stop is always behind a held fence, or the owner was told to inspect its conversation (`lingeringGuarded`). |
| I3 `intentSafety` | A session created by a guarded restore carries the nonce that its offer's intent records, and that intent was written before the creation (`intentBeforeCreate`). An intent outlives its session only in four cases: the creation's outcome is unknown, the withdrawal write failed, the session ended, or the web server crashed during the restore. It is never kept after a final refusal whose withdrawal was written (`intentWithdrawn`). |
| I4 `noDataLoss` | Every session, offer and process names an account that holds the transcript, and the source transcript stays while a switch is in flight (`transcriptsPresent`). A conversation a mesh session ran is always held by a live session, a process, an offer, the operation in flight or a notice to the owner, unless the owner let it go (`noOrphan`); in particular, an offer is dropped only once a session runs its conversation. |
| I5 `atMostOnce` | A request begins execution at most once, and only after its approval. |
| I6 `noStaleDelivery` | A wake addressed to one incarnation of a session never reaches a process of another. |
| I7 `noDoubleClaim` | The identity registry binds a conversation to at most one live session. |
| I8 `carriedSafety` | A board and a wake stay with the incarnation they were written for, or go to a session restored from it (`restoredFrom`): never to another session, nor to a later incarnation of the same name that does not descend from it (`boardsFollow`, `mailFollows`). |
| I9 `killExact` | A kill ends at most the incarnation its `created` names: a kill of an old incarnation never ends the new one. |
| I10 `noReappear` | An incarnation killed through the mesh, or an offer discarded, is never offered again. |
| I11 `restoredOnce` | No two live sessions are restored from one offered incarnation. |

I2 is the property behind the requirement "the fence is never released before the stop of the
source is confirmed". The switch releases the fence on its own in exactly three cases:

- The stop never signalled the agent (`stop_started` false, or a refusal that precedes every signal).
- The target start was accepted.
- The source restart (undo) was accepted.

In every other case the fence and its evidence stay until the owner releases them with
`recover-fence`.

The witnesses (`wNswitchDone`, `wFenceRecovered`, `wLingering` and the others) show that the
flows are reachable. Each one is the negation of a milestone, so a checker that reports a
violation of a witness has found a run that reaches that milestone.

## Action map

The OCaml column is the code that runs: the G7b ports in `ocaml/g7b` and `ocaml/lifecycle`, which
the web server's lifecycle routes (`ocaml/web/lifecycle`, `ocaml/front_lifecycle`) call. The
"Written from" column names the functions of the former Python web server that the model was
written from: those of `server.py` at `main` 707eec2cdb, unless another file is named.

| Action | Written from (former Python) | OCaml |
| --- | --- | --- |
| `newSession` | `api_new`, `new_session`, `_send_launch` (`respawn.claim_identity`) | `G7b_new`, `G7b_session.Make.new_session` (`Claimed`) |
| `historyResume` | `api_history_resume`, `_resume_history`, `live_where`, `_send_launch` (`respawn.claim_identity`, "held") | not in G7b; the front's `History_resume.Make.resume` (`ocaml/web/history_resume.ml`) |
| `kill` | `api_kill` (`kill_if`) | `G7b_session.Make_routes.kill` |
| `adoptStop`, `adoptStart` | `api_adopt`, `resume_target`, `_stop_and_relaunch`, `_wait_dead` | `G7b_adopt.Make.resume_target`, `wait_dead` (`Dead`), `relaunch` |
| `ownerRelaunch`, `stopAgent`, `startTarget` | `replace_session`, `relaunch_in_place`, `_relaunch_in_place`, `_stop_agent`, `_incarnation_moved_on`, `_start_in_place` | `G7b_relaunch.Make.replace_session`, `relaunch_in_place`, `stop_agent` (`Stopped`), `start_in_place` |
| `carry`, `undoStart` | the carry `switch[1]`, `AccountSwitchUndone`, `AccountSwitchRecoveryFailed`, `undo_native_switch` | `G7b_relaunch` (`Carry_fenced`, `Target_ready`), `G7b_switch` (the carry closures) |
| `saveFence` | `_save_native_fence` | `G7b_relaunch.Make.fenced` (`Fence.t` `saved`) |
| `acquireFence` | `switch_input_acquire` in `relaunch_in_place` | `G7b_relaunch.Make.fenced` (`Fence.t` `acquired`) |
| `abortBeforeStop`, `releaseFence`, `forgetFence` | `relaunch_in_place` error paths, `_release_native_fence`, `_forget_native_fence` | `G7b_relaunch.Make.release_fence`, `forget_fence` (`Forgettable`), `Stop_state` |
| `replaceBegin`, `standbyNew`, `killSource`, `startReplacement` | `_replace_with_new_session`, `_confirm_standby`, `_wait_source_gone`, `_start_replacement` | `G7b_relaunch.Make.replace_with_new_session`, `confirm_standby` (`Standby`), `wait_source_gone` (`Retired`, `Source_gone`) |
| `agentRequest`, `ownerClaim`, `ownerDecide` | `api_session_action_request`, `api_session_action_claim`, `api_session_action_decision`; `sessionrequests.py` `create`, `claim`, `decide` | `G7b_action_routes.Make.request`, `claim`, `decision` |
| `beginExecution` | `_schedule_session_action`, `_run_session_action_once`, `sessionrequests.begin_execution`, `finish` | `G7b_session_actions.Make.run_once`, `G7b_switch.Make.execute` |
| `recoverFence` | `api_session_action_recover_fence`, `_recover_session_action_fence` | `G7b_action_routes.Make.recover_fence` (`Evidence.t` `unchecked`/`matched`, `Released`) |
| `pageCreate`, `pageComplete` | `api_restore`, `restore_one`, `_create_restored`, `_complete_restored`, `hold_offer` | `G7b_restore.Make.restore` |
| `exactBegin`, `exactCreate`, `exactRetry`, `exactComplete` | `restore_exact`, `_start_exact`, `_create_exact`, `_withdraw_intent`, `_complete_exact`, `_finish_exact`; `respawn.begin_restoring`, `bind_restoring`, `clear_restoring`, `drop_lost` | `G7b_restore.Make.restore_exact` (`Intent`); `Respawn_snapshot.Make.begin_restoring`, `bind_restoring`, `withdraw_restoring` |
| `discard` | `api_restore_discard`, `board.remove` | `G7b_restore.Make.discard` |
| `kill` (with the `created` it names) | `api_kill` (`kill_if`, `forget_live`, `board.remove`) | `G7b_session.Make_routes.kill` |
| `writeBoard` | `PUT /api/board/{name}` | the board store |
| `organize` | `api_organize` (a label) under the organisation lock | `Front_lifecycle.organize_apply` |
| `carried` (in `pageComplete`, `exactComplete`) | `board.transfer`, `agentmail.transfer_incarnation`, `restore_organisation` | `G7b_restore` (`board_transfer`, `transfer_mail`, `organize_apply`) |
| `enqueueMail`, `deliverMail` | agent-mail wakes typed by the PTY host on `(name, created)` | not in G7b |
| `webRestart` | `start_session_actions` (only `approved` requests are scheduled again) | `G7b_session_actions` |

## Running the checks

Run every command from this directory.

```sh
quint typecheck lifecycle.qnt
quint test lifecycle_test.qnt --main lifecycle_test

# Random simulation of the full model, then of the switch flows.
quint run lifecycle.qnt --invariant safety --max-steps 40 --max-samples 10000 --seed 1
quint run lifecycle.qnt --init initSwitch --step stepSwitch --invariant safety \
  --max-steps 25 --max-samples 10000 --seed 1

# Bounded model checking (Apalache).
quint verify lifecycle.qnt --init initSwitch --step stepSwitch --invariant safety --max-steps 7
quint verify lifecycle.qnt --invariant safety --max-steps 4

# The deliberate defect: both must report a violation.
quint run lifecycle.qnt --init initSwitch --step stepSwitchDefect --invariant fenceSafety \
  --max-steps 12 --max-samples 100000 --seed 1
quint verify lifecycle.qnt --init initSwitch --step stepSwitchDefect --invariant noDoubleRun --max-steps 7

# A witness: a reported violation means the flow is reachable.
quint run lifecycle.qnt --invariant wExactDone --max-steps 40 --max-samples 20000 --seed 7
```

Results on one laptop core with Quint 0.32.0 and its bundled Apalache:

| Check | Bound | Result | Time |
| --- | --- | --- | --- |
| `quint test` | 20 scenario runs | all pass, including `defectEarlyReleaseTest` and `holderNotCarriedAcrossRestartTest` | 2 s |
| `quint run`, `safety`, full model | 10 000 runs of 40 steps, seeds 1 to 6 | no violation | 15 s per seed |
| `quint run`, `safety`, switch flows | 10 000 runs of 25 steps, seeds 1 to 3; 300 000 runs of 12 steps, seed 1 | no violation | 6 s per seed; 90 s |
| `quint verify`, `safety`, switch flows | 7 steps from `initSwitch` | no violation | 37 min |
| `quint verify`, `safety`, full model | 4 steps from `init` | no violation (a 5-step run was stopped unfinished after 40 min) | 5.5 min |
| `quint run`, `fenceSafety`, defect | 100 000 runs of 12 steps, seed 1 | violation | 2.5 s |
| `quint verify`, `noDoubleRun`, defect | 7 steps from `initSwitch` | violation at 6 steps (the kept trace, recorded before the `reg` field was added; the current model gives another 6-step trace) | 70 s; 6 min on the current model |
| `quint run`, witnesses, full model | 20 000 runs of 40 steps, seed 7 | reached: restart, legacy switch, undo, replace, exact and page restore, adopt, intent withdrawn, stale wake refused, lingering agent | under 15 s each |
| `quint verify`, `noDoubleRun`, `stepRestartResume` from `initPythonHolder` | 7 steps | violation at 4 steps (the kept trace) | 49 s |
| `quint verify`, `noDoubleRun`, `stepRestartResume` from `init` | 7 steps | no violation | 25.5 min |
| `quint run`, `stepRestartResume` | 10 000 runs of 7 steps, seed 1 | `noDoubleRun` violated from `initPythonHolder`; `safety` holds from `init` | 5 s; 8 s |
| `quint run`, `safety` with I7 to I11, full model | 500 runs of 30 steps, seed 1, TypeScript backend | no violation | 11 s |
| `quint run`, `safety`, `stepReplay` from `initReplay` | 2 000 runs of 20 steps, seed 1, TypeScript backend | no violation | 17 s |
| `quint run`, `killExact`, `stepKillByName`; `mailFollows`, `stepMailByName` | seed 1 | violation | under 1 s; 65 s |
| `quint run`, `wKillRefused`, `wBoardCarried`, `wMailCarried`, `wDiscard` | 2 000 runs of 30 steps, seed 7 | reached | under 1 s each |

The `quint verify` rows were measured before the boards, the labels, the kill by incarnation and
invariants I7 to I11 were added, and have not been run again since.
The rows above the `stepRestartResume` ones were measured before the registry binding was added.
With `holderSurvivesRestart` true the binding always equals the incarnation, so those runs explore
the same behaviours. The scenario tests and the seed-1 simulations of the full model, the switch
flows and the defect were run again on the current model and give the same results.

Random runs of the full model do not reach the end of a native switch (`wNswitchDone`, 11 steps
from `init`) or a fence recovery. From `initSwitch`, `stepSwitch` reaches the fence recovery. The
scenario tests `nswitchCompletesTest`, `nswitchUncertainStopKeepsFenceTest` and
`nswitchWebCrashTest` go through both and check `safety` at every step.

## The deliberate defect

`stepSwitchDefect` replaces the stop of a native switch with `stopAgentDefect`. It reads an
uncertain reply of `stop_agent_if` as a refusal that precedes every signal. That is the error
the `before_signal` set of `_stop_agent` guards against: an uncertain reason added to that set,
together with a message saying that nothing was stopped. The switch then releases the fence and
reports a failure that needs no inspection.

From `initSwitch`, Apalache finds a 6-step counterexample, `traces/defect-early-release.itf.json`:

1. The request begins execution.
2. The fence evidence is saved.
3. The fence is acquired.
4. The stop's reply is uncertain, and the agent survived detached from the terminal.
5. The defect releases the fence.
6. The owner, told that nothing was stopped, types the resume command at the idle shell.

The last state has two processes running `c1`.

The same steps are the scenario test `defectEarlyReleaseTest`, which expects the violation. With
`stepSwitch`, the same bounds report no violation, and `nswitchUncertainStopKeepsFenceTest` shows
the correct path: the fence and its evidence stay, and the owner inspects before
`recover-fence`. Random simulation finds the I2 violation in about 2 s. It does not reliably
reach the later I1 violation, which needs a specific sequence of 6 choices; Apalache does.

## Registry holder across an in-place restart

An in-place restart (`relaunch_in_place`: the owner restart, the legacy switch and the native
switch) stops the agent with `stop_agent_if`, which gives the session a new `created` and keeps its
nonce. The identity-registry entry of the conversation names the old `created`.
`respawn.same_incarnation` compares `created` wherever both sides know it, so the entry no longer
matches a listed incarnation, and `claim_identity` with `live` does not count it as a holder. With
no agent process, `live_where` finds nothing either.

Each launch of an existing conversation is guarded by `holderVisible` (see `registryHolds`). The
model has both semantics of the rule, selected by the field `holderSurvivesRestart`
(HOLDER_SURVIVES_RESTART), which the init action fixes and no step writes:

| Init | `holderSurvivesRestart` | Semantics |
| --- | --- | --- |
| `initPythonHolder` | `false` | The former Python server's semantics. `stopAgentWith` leaves the entry bound to the old incarnation. The conversation is unheld until an agent starts again in the session (`startedInPlace`, `ownerTypeResume`). |
| `init`, `initSwitch` | `true` | The OCaml design. `stopAgentWith` moves the entry to the new incarnation in the same step as the stop, so the conversation stays held through the window until the relaunch. |

With `true` the binding always equals the incarnation, and the model is the one the earlier checks
used. Every check above starts from `init` or `initSwitch`.

The action that shows the difference is `historyResume` (`api_history_resume`): a History resume
of the same conversation into another session. It is refused while `live_where` or
`claim_identity` ("held") sees a holder, while a restore holds the restore lock, and while a
restore or an earlier resume has just started the conversation. No restart or switch takes the
restore lock or the organisation lock. The invariant is I1 `noDoubleRun`. `stepRestartResume`
restricts `step` to these actions, each of them a branch of `step`:

- the owner restart and legacy switch in place, with their stop, carry, target start and undo
- `historyResume` of any conversation under any name and account
- the owner's input, agent exits, and crashes of the host and of the web server

```sh
quint verify lifecycle.qnt --init initPythonHolder --step stepRestartResume --invariant noDoubleRun \
  --max-steps 7 --out-itf traces/python-holder-restart-resume.itf.json
quint verify lifecycle.qnt --init init --step stepRestartResume --invariant noDoubleRun --max-steps 7
quint run lifecycle.qnt --init initPythonHolder --step stepRestartResume --invariant noDoubleRun \
  --max-steps 7 --max-samples 10000 --seed 1
```

With `false`, Apalache finds a 4-step counterexample, `traces/python-holder-restart-resume.itf.json`:

1. The owner starts a legacy switch of `n1` (running `c1` under A) to B.
2. `stop_agent_if` stops the agent, and `n1` moves to incarnation 10. Its registry entry stays on
   incarnation 1.
3. A History resume of `c1` creates `n2` and starts `c1` there.
4. The owner's input at the idle shell of `n1` starts `c1` there too.

The last state has two processes running `c1`. `holderNotCarriedTraceTest` replays these steps.
`holderNotCarriedAcrossRestartTest` shows the same window closed by the relaunch itself: an owner
restart, the stop, the History resume, then `startTarget`. With `true`, the same bounds report no
violation. `holderCarriedAcrossRestartTest` and `holderCarriedTraceTest` show the History resume
refused in that window.

## What is abstracted

- **Server concurrency.** One multi-step operation is in flight at a time, as under the server's
  locks. Single-step actions interleave with it freely:
  - kill
  - new
  - History resume (not during a restore, which holds the restore lock)
  - discard
  - fence recovery
  - owner input
  - mail
  - crashes

  Two concurrent multi-step operations, such as a restart racing a switch of the same session,
  are not modelled.
- **Host requests are atomic.** A host request and the server's reading of its reply are one
  step, and input does not arrive while a request is outstanding. A lost reply is an explicit
  outcome.
- **The conversation holder.** The PTY listing, the identity registry (`session-identities.json`)
  and `live_where` are abstracted into one predicate, `holderVisible`. A conversation is held
  while a process runs it (`live_where`), or while a live session records it and that session's
  registry entry is bound to its current incarnation (`registryHolds`). The registry keeps one
  entry per session, its binding `reg`; claim sources, contested entries, pruning and the
  listing's freshness are not modelled. An agent that starts in a session binds the entry to that
  incarnation in the same step; in the server this happens at the agent's first hook report or
  listing observation, a little later.
- **Transcripts.** The carry copies the conversation to the target account and never removes the
  source ("The transfer copies only the conversation transcript", docs/backend-account-profiles.md).
  Nothing in the model deletes a transcript, so the transcript part of I4 checks which account each
  session, offer and process names, not deletion.
- **The snapshot is always current.** Every session that ran a conversation becomes an offer
  when its PTY host dies. One offer per name. A kill is one step (`kill_if` then `forget_live`),
  and the offers are made from the PTY host's state, not from the listing rounds that write the
  snapshot: a listing that reads the host before a kill and writes the snapshot after its
  `forget_live`, followed by a host restart, is not modelled (see `noReappear`).
- **Processes.** A PTY-host crash and `kill_if` end every process of the session. An agent left
  by an uncertain stop is modelled only for `stop_agent_if`. The scope is a PTY host that serves
  `agent_relaunch_v1`. The `replace_session` docstring notes that with an older host an agent
  that ignores SIGHUP can outlive its session.
- **The owner.** The owner acts only through the modelled actions. The owner does not act on a
  conversation the server flagged for inspection until after `ownerInspect`, which stops any
  agent an uncertain stop left. `recover-fence` requires that inspection. This is an assumption
  taken from `docs/operations.md`; the server does not verify it.
- **Not modelled:**
  - account contexts and their revisions (they are failure outcomes of the carry and of the
    target start)
  - Pi and OpenCode specifics, the OpenCode checkpoint, `abandon_opencode_checkpoint`
  - settings requests, `create` requests, the claim lease expiry
  - the legacy switch marker file; legacy switches through a standby session
  - folders, ranks and the order of the organisation (a label per incarnation only); the board
    signals and opens purged after a restore
  - rebind of offers, the idle watcher of adopt, the 25 s listing memo

## Request-level replay

The request-level scenario drives the native web server one HTTP request at a time in the
replay tests below. `tools/check-lifecycle-replay-itf.mjs` also regenerates the scenario and
checks it against the model. A replay of that kind cannot stop a
request between two steps of the model, nor make the host lose a reply. The scenario therefore
comes from request-level actions, each the composition of the pure functions of the actions above
along the path the web server takes when every write and every reply succeeds:

| Action | Request or event | Composition |
| --- | --- | --- |
| `rNew` | `POST /api/new` (a Claude session) | `newSession` |
| `rKill` | `POST /api/kill/{name}` with the live `created` or an earlier one | `kill` |
| `rRestartHost` | the PTY host killed and started again, then a listing | `hostCrash`, `hostRestart` |
| `rMail`, `rBoard` | an agent-mail message, a board, written to the session's identity | `enqueueMail`, `writeBoard` |
| `rOrganize` | `POST /api/organize` (rename) | `organize` |
| `rPage` | `POST /api/restore {names}` | `pageCreate`, `pageComplete` |
| `rExact` | `POST /api/restore {names, expected}`, with the offer's `created` or another | `exactBegin`, `exactCreate`, `exactComplete` |
| `rDiscard` | `POST /api/restore/discard` | `discard` |
| `rRestoreTwice` | two page restores of one offer at once | `rPage` twice (the restore lock serialises them) |
| `rRestoreKill` | a page restore and a kill naming the offered incarnation at once | `rPage`, then `kill` (`kill_if` never matches the restored session) |
| `rRestoreOrganize` | a page restore and a label on another session at once | `rPage`, then `organize` (the restore holds the organisation lock) |

A request a check refuses leaves the state as it is. Each action records in `view` what a
replay observes: the live sessions and the offers by name, with their conversation, label and
intent; where each board and each wake sits relative to its name (`live`, `offer` or `other`,
never an incarnation number); and the outcome class of each request (`restored`, `not_found`,
`conversation_running`, `expected_mismatch`, `kill_refused`, ...). `initReplay` starts with no
session.

`stepReplay` is every request-level action; `stepScenario` is one fixed path through it, 21
requests long:

1. a session `n1` with a label, a board and a wake; a host restart; a session `n2`;
2. a restore of `n1` racing a label on `n2`: the board, the wake and the label follow `n1`;
3. a kill naming `n1`'s old incarnation (refused); a host restart;
4. a guarded restore of `n2` with a stale `created` (refused), then with the right one;
5. a page restore of `n1`, refused because its conversation was just restored; a discard;
6. a new `n1`; a kill of `n2`; a host restart, after which `n2` is not offered;
7. two restores of `n1` at once (one restores, one finds nothing); a new `n2`; a host restart;
8. a restore of `n2` racing a kill of its old incarnation; a guarded restore of `n1`, refused.

The scope is what a replay can drive: one account, agent sessions only (the model offers no plain
shell), a page restore under the offer's own name (the model has no `-2` names, and a page
restore whose conversation another live session holds, which the web server restarts as a plain
shell, is disabled), and no History resume, adopt, switch or web-server crash. The recent
conversations never expire in the model; the web server forgets them after 120 s, so a replay of
the scenario must run within that time.

The check regenerates the scenario with the fixed seed, compares it with
`traces/replay-scenario.itf.json` (whose `#meta` records the model's SHA-256), runs 300 random
runs of 20 request-level steps and 300 random runs of 30 steps of the full model (`step`, with
its crashes, lost replies and interleavings) against `safety`, and requires `stepKillByName`, a kill by name
alone, to break `killExact`. `node tools/check-lifecycle-replay-itf.mjs --write` regenerates the
trace after a change of the model. The other deliberate defect, `stepMailByName` (a page restore
that carries every wake of the name), breaks `mailFollows`, but random simulation needs about a
minute to find it:

```sh
quint run lifecycle.qnt --step stepMailByName --invariant mailFollows --max-steps 30 \
  --max-samples 20000 --seed 1
```

### Running the replay

The native web server replays `traces/replay-scenario.itf.json` in two places, with one driver,
`tests/lifecycle-replay-lib.ts`. It starts each run with its own home, configuration directory,
real native PTY host and fake `claude` program, sends one request per step (a host restart kills
the PTY host and starts it again; the board and the agent-mail message are written to their
files), and observes the model's `view` from the PTY host's list, the snapshot, the identity
registry, `mesh.json`, `board.json` and `agent-mail.json`. A conversation is named by the
model's name given when `rNew` created the session; a restore resumes the one the identity
registry binds to the offered incarnation.

- `tests/lifecycle-replay.test.ts` replays the scenario against the native web front
  (`front_all_web.exe`). After each step its observed view must equal the model's.
- `ocaml/web/lifecycle/test/lifecycle_replay_itf.ml` replays it against the front through
  ocaml-quint-connect: `tests/lifecycle-replay-impl.ts` runs the same driver as an
  implementation process of the library's `ocaml-quint-connect/step v1` protocol, and the
  library compares `s.view` after every step. It is built only where
  `ocaml-quint-connect.process` is installed. The trace is read from the source tree, not a dune
  dependency: run it with `dune build --force` after changing the trace.

Both need `MESH_PTYHOST_CMD` (the OCaml test defaults to the PTY host it builds). One replay takes
about 15 s.

## Invariants held by a single guard

I5 holds because `beginExecution` moves a request from `approved` to `executing` in one
transaction. I6 holds because the host compares the incarnation a wake names with the session's.
`intentBeforeCreate` holds because `exactCreate` is enabled only in the phase that `exactBegin`
reaches after the write. Removing one of these guards breaks its invariant; only the fence defect
is kept as a test.

The kept trace is the ITF output of Apalache, which records states only; `defectEarlyReleaseTest`
names the actions.

## What a pass means

A pass means that no run of the model within the stated bounds breaks an invariant: a run of up
to 4 steps from `init`, or of up to 7 steps through the switch flows from `initSwitch`. A
native switch takes 8 steps from `initSwitch`, so its last step (forgetting the fence evidence)
is covered by simulation and the scenario tests, not exhaustively.
Simulation adds many longer random runs, but it is not exhaustive. The scenario tests and the
witnesses show that each flow and each crash path is reachable, so the invariants are not
vacuous for those paths.

A pass does not mean that the OCaml web server is correct. The model was written from the
former Python code by hand. The native replay checks one 22-step request-level scenario against
the implementation, not refinement of every model action or failure outcome. A pass says
nothing about runs longer than the bounds, two operations in flight at once, or the parts listed above as
abstracted. The rest of the mapping remains checked by hand.
