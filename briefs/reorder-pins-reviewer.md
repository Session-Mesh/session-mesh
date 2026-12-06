# Reviewer — reorder-pins

**Status: VALIDATED**

Audit specs/reorder-pins.md, the implementation brief and the entire change against main. Main
risks: stale overlay membership, metadata/scope preservation, pinned vs session drag ambiguity,
focus loss through leaf morph, cancellation that steals deliberate navigation, capture-phase
drawer handlers, autoscroll teardown and untested supplemental ACs. Execute focused checks,
not just source inspection. Scope list is in the implementer brief/manifest.

## Model routing

Fresh independent agent using inherited model, actual identity/tier/cost unknown. No model
override. Report concrete findings and executed commands/exit codes. Existing Roster review
five-round cap/recovery applies. Expected 15/30/60 minutes, depending on test environment.
