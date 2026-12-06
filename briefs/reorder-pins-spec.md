# Spec Brief — reorder-pins
**Date:** 2026-12-06
**Status: VALIDATED**
**Spec file:** specs/reorder-pins.md
**User stories:** 3
**Clarifications:** 8
**Challenges resolved:** 4/4
**Functional requirements:** 41
**ACs:** 15
**Runnable checks:** 7 automated direct runners plus supplemental scenarios to automate

User decisions: filtered moves insert in the complete list; Escape retains the initial order;
reordering a device pin does not share it. The user explicitly delegated the remainder of the
pipeline in autonomy, superseding further human quizzes/confirmation gates, not technical checks.
