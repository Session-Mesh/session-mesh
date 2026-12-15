# Ship gate — pin-order-review-followup

Mode: fast. Target: main. Label: semver: patch.
Branch: fix/pin-order-review-588. Pull request: #722.

The change preserves pin ordering across custom-transport redraws and reloads,
immediately redraws an accepted shared re-pin, and retains custom rank cleanup
in the current page when its storage write fails. A successful write or an
external rank notification supersedes that fallback. Failed explicit reorders
retain their initial effective order. Membership and touch gestures are unchanged.

Review cycle 3 is GO with no actionable findings. Reviewer executed 70 focused
tests and two external-update probes; architect executed 65 focused tests. Both
independently checked the build and current source. Their global-suite omissions
are recorded in the review report. QA cycle 2, round 1 is GO: 9,323 main tests
passed, zero failed, 62 explicitly skipped; separate refresh 4 and native Projects
5 passed. The focused ordering/transport suite passed 63 cases with no skips.
Preflight, progress build, lint, changelog and public leak checks passed.

Reviewed source commit: 073228afdce661b991ecc2583cb9b7e079cc40ea. The validation
commit changes reports only. Base: 88496e2210be14024a913700a06bce1b08c078f9.

OpenCode was unavailable because its service usage limit stopped the probe; its
output was discarded and QA honored the shared breaker. The store-lock fixtures
do not certify immediate reuse of a killed listener's TCP port. Failed cleanup
is page-local until storage recovers; it makes no durable-write claim.

The previously published head has one failed informational macOS job: an HTTP
response timeout in the unchanged native History search fixture. The workflow's
aggregate success masked that job failure; the check itself is tracked. The PR
description explains the unrelated scope. Current-head CI must be checked after
publishing, including the actual macOS job result, before the normal merge queue.

Autonomous continuation was explicitly delegated. Publish the correction, handle
review comments and use the normal rebase merge queue after required CI is green.
No additional approval quiz is required; technical gates remain mandatory.
