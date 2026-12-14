# CI completion — reorder-pins

The requested completion condition is green CI, review comments addressed and PR #588 merged.
The branch remains under validation; this report does not override the existing QA NO-GO.

## macOS fixture

The informational job on `3102efb6` failed during `dune runtest`, before its frontend tests:
`test_default_root_listable` raised `ENAMETOOLONG` while creating a path in its fixture.
The original test assumed a 4096-byte path limit. Its source is identical on main `9547ca81`.
Evidence: [macOS job](https://github.com/Session-Mesh/session-mesh/actions/runs/47695702239/job/146228057297).

The fixture now creates a real transcript by its relative name and probes its absolute path
until the filesystem reports `ENAMETOOLONG`. Each directory step is shorter than the filename,
so the containing directory remains accessible. Both assertions remain: an empty, readable
long root is accepted; a transcript that cannot be inspected causes refusal.
The targeted executable and complete `launch_effects/test` suite pass on Linux, also in an
independent review run. Actual macOS execution is still required in CI.

## Projects fixture

Instrumented runs on the feature and exact main `9547ca81` produced the same sequence:

1. The intercepted native create request begins.
2. The uncertain-state button is visible while the disk still contains one project.
3. The native response arrives with HTTP 200 and the browser acknowledgement is dropped.

The assertion was checking the disk at step 2. The fixture now waits for step 3 before asserting
that two projects exist, retaining the actual native write and the lost-response scenario.
Raw diagnostic logs: `/tmp/reorder-pins-projects-diagnostic-feature.log` and
`/tmp/reorder-pins-projects-diagnostic-baseline.log`.

Once that race was corrected, Chromium's `Network.getResponseBody` failed for a settings
response despite HTTP 200, no request failure and the expected value saved on disk. The fixture
now captures the real native JSON through `route.fetch()` before forwarding the same response
with `route.fulfill({response})`. Assertions use the matching request identity; the browser's
patch and persisted metadata assertions remain in place. No fake success response was added.

The complete native Projects gate now passes **5/5, zero skips**, in 27.4 seconds:
`/tmp/reorder-pins-projects-fixture-fixed.log`. The earlier observation timeout did not recur
in either instrumented run or the corrected run. Its original cause remains unproven; no timer
or settled-state assertion was changed to conceal it.

Independent review found that an unbounded fixture promise could bypass teardown on the outer
test timeout. The checked-in implementation retains a deferred signal (Promise.withResolvers).
Its clickAndWait helper rejects that signal after 30 seconds, awaits the click and signal together,
and clears the timer in finally. The route still fetches and checks the real response before
aborting its acknowledgement. The historical failing-wait probe exercised an alternative bounded
Playwright requestfailed wait, not this helper. The separately reported full Projects file passed
5/5 with zero skips. Resolved-finding evidence is retained in
`reorder-pins-ci-review-resolved.json`.

## Environment qualification

A disposable Python 3.12 environment now matches the CI oracle's Unicode version. The pinned
gitleaks installer from the repository verified the downloaded binary's SHA-256. The public
worktree leak check with gitleaks reports zero findings; this supersedes the earlier check's
explicit limitation that secrets were not scanned.

With umask 022 and gitleaks, the selected release and leak tests pass 86/87. The remaining
release-workflow locale probe explicitly requests `en_US.UTF-8` while discarding the supplied
`LOCPATH`; that locale is absent from the host's default locale store. This is recorded as a
setup limitation, not a feature regression or a successful test.

## Roster state repair

The recovery validator rejected the existing review event's extra `note` field. It was renamed
to the schema's `reason` field without changing its text or event position. Both review and QA
recovery checks then passed within budget. The earlier repeated QA event merely reaffirmed
round 1; the recovery tool counts both events, and this report does not reset that history.

## Integration and review

The #530 peer was informed of the explicit merge objective and asked to confirm the status of
#573, which remains open. The planned integration order is still #573 before #588.
CodeRabbit review was explicitly requested on the draft. No merge or deployment has occurred.

The review subsequently requested four corrections: undefined theme feedback colors, stale
displayed order before pickup, assistive click activation and filtered no-op precedence.
New assertions reproduced the first three defects before fixing them; the filtered no-op
contract is now explicit, and the fixture verifies that hidden records actually disappear.
Independent spec verification also reproduced a storage error being overwritten when a
deferred active-session reorder redraws the list. Error feedback now runs after that redraw.
The ten final browser checks pass with no skips; independent re-review is in progress.

Additional native diagnostics with Python 3.12 and umask 022 pass 17/30. Two viewer failures
were caused by placing shared fixture documents under `/var/tmp`, outside the intentionally
allowed `/tmp` root; moving only the scratch location back to `/tmp` makes both pass. The
remaining 13 fail while preparing fake agents or discovering their conversations. A controlled
login-shell probe confirms `/bin/sh -l` discards the fake PATH when only `.bash_profile` is
provided; adding the same restoration to `.profile` selects the fixture correctly. #573 already
contains that fixture correction. These diagnostics do not claim a green complete local run.
