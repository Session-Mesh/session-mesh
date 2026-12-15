# Ship gate — pin-order-review-followup

Mode: fast. Target: main. Label: semver: patch.
Branch: fix/pin-order-review-588.

The change preserves pin ordering across custom-transport redraws and reloads,
and immediately redraws an accepted shared re-pin after clearing its old rank.
It also corrects the historical Projects helper description and five bounded
test-fixture prerequisites, retaining their behavioral assertions.

Review cycle 2 is GO with no actionable findings. QA round 2 is GO: the complete
English local suite passes, including 9,317 Node successes, zero failures and
62 explicit skips, four additional refresh cases and five native Projects cases.
The focused ordering/transport suite passes 57 cases without skips; lint,
changelog validation and the public leak check pass.

The code was reviewed at 4f473a0e. Subsequent changes record validation results
and normalize commit subjects; the implementation remains unchanged. The base
is 88496e2210be14024a913700a06bce1b08c078f9.

The independent OpenCode pass was unavailable; its output was discarded and its
degradation is recorded in the review and QA artifacts. The store-lock fixtures
do not certify immediate reuse of a killed listener's TCP port.

Autonomous continuation was explicitly delegated. Publish the pull request,
handle review comments, require green CI and use the normal rebase merge queue.
No additional approval quiz is required; technical gates remain mandatory.
