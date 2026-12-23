# Intake Brief — session-ui-links

**Date:** 2026-12-23
**Status:** VALIDATED
**Type:** feature

## Goal

Extend the terminal session links introduced for #591 to the rest of the Mesh interface, especially Projects. The reader can activate a `mesh://<session-id>` reference wherever Mesh presents ordinary readable content and navigate to the corresponding live session. Apply the same exact, case-sensitive bare-name recognition and name-plus-creation-time binding as the terminal. An unresolvable explicit URI displays the existing unavailable feedback when activated, and inactive, unknown or ambiguous bare names stay plain text.

Reserve bare tracker-shaped identifiers for tracker references throughout the interface. An explicit `mesh://` URI can refer to an active session whose name happens to match a tracker identifier.

Make the behavior available in both Projects presentations, including task and question text, notes, answers, logs, blockers, links, README and issue/artifact Markdown, and in the Sessions/History interface, including past-conversation recaps, last exchanges, summaries and other app-rendered free text such as agent mail. Structurally recorded session identities (including Flow and saved participation records) and approval controls remain governed by their own exact identity and approval semantics. Cover rendered Markdown in document panes, including the Projects document panel. Each activation must validate the exact observed incarnation against a fresh listing and use the guarded session opening behavior from #591. Existing web/document links, card actions, keyboard access, mobile navigation, focus and Projects return state remain usable.

## Scope Boundary

- The changes belong in a separate follow-up PR after the terminal feature. While the terminal PR is open, target its branch in a native GitHub stack. The lower layer remains dedicated to #591. Both feature layers target main in succession and each carries its own `semver: minor` label and changelog fragment.
- Exclude editable values, input fields, shell commands shown for copying, source-code viewers, raw JSON and diff/source text, drawing canvases, and arbitrary embedded web or HTML content. A displayed identifier within an existing navigation control must not create invalid nested interactive markup. Where the title or snippet is a reference in a selectable card, expose an independent activation target without taking over the card's action.
- Preserve existing trust boundaries. A Markdown viewer may support session links through an authenticated, load-scoped message protocol. The untrusted HTML document, scriptable demo, PDF, externally hosted page and transport document modes that disallow scripting remain isolated. Do not expose the active inventory or a direct session-opening capability to those frames, enable a new frame permission, load remote resources, or interpret arbitrary HTML as application controls.
- No changes to session creation/resume, identity protocol, registry semantics, transport capabilities, tracker records or stored documents. No separate per-link inventory network traffic during rendering or polling. Do not change the behavior of #591 except to extract reusable logic or correct a regression caused by that extraction.

## Relevant Files

| File | Role | Key snippet |
|---|---|---|
| `static/terminal-links.ts` | Existing whole-token parsing and incarnation result | `sessionLinksOnRow`; name grammar `[A-Za-z0-9_-]{1,48}`; session target `{ name, created }` |
| `static/app.js` | Authoritative inventory, fresh click resolution and guarded opening | `activeTerminalSessions`, `activeTerminalSession`, `followSessionLink`, `openSession(id, {sessionLink: true})`, `pendingSessionLinks`; `histCardHtml`, `setProjects`, `loadWorkView`, `loadProjectsModule`, frame message listener |
| `static/work-linkify.ts` | Strict text-node linkification in default Projects | `findReferences`, `linkText(t, text)` produce a `DocumentFragment`, bounded references, non-overlapping HTTPS/document paths |
| `static/work-detail-view.ts`, `static/work-questions-view.ts`, `static/work-question-sheet.ts`, `static/work-questions-triage-view.ts`, `static/work-reprise-view.ts` | Existing prose surfaces using `linkText` | Question, answer, log, blocker, notes and links |
| `static/work-task-card.ts`, `static/work-dom.ts`, `static/work-view-options.ts` | Card/snippet markup and explicit UI ports | `taskCard` currently returns one `HTMLButtonElement`; `ViewContext`; `WorkViewOptions` |
| `static/project-workspace.ts`, `static/projects.ts`, `static/project-catalog-view.ts`, `static/project-markdown.ts` | Legacy/native Projects workspace and observed catalogue content | `WorkspaceOptions`, `mountProjects`, `ProjectDom.element`, `renderProjectMarkdown` after DOMPurify |
| `static/project-issue-view.ts`, `static/project-artifact-view.ts`, `static/project-artifact-document.ts` | Issue descriptions and artifact displays | `renderProjectMarkdown`, `artifactDocument` (Markdown and paginated source variants) |
| `static/mailbox-panel.ts`, `static/session-artifacts.ts` | Sessions panels with data-derived labels and message text | `renderMailbox` and `messageRow`; session artifact titles via `textContent` |
| `static/markdown.html`, `static/work-doc-panel.ts`, `ocaml/view/view_policy.ml`, `SECURITY.md` | Rendered document links and trust boundaries | `goto-session` bridge for past conversations; `viewerNode`; `opens_sessions`; opaque-origin sandbox policy |
| `static/style.css`, `static/i18n/en.json`, `static/i18n/fr.json` | Accessible link style and localized messages | `.work-link`, `.work-doc-link`, existing `terminal.sessionUnavailable` |
| `docs/agent-guide.md`, `ocaml/lib/agent-guide.md` | Agent-facing and embedded guidance | Existing session URI section from #591 |
| `tests/terminal-references.test.ts`, `tests/terminal-references-browser.test.ts` | Reuse/regression contract | Matcher, mouse click, active incarnation, failed fresh read and conditional first connection |
| `tests/work-linkify.test.ts`, `tests/work-doc-links-browser.test.ts`, `tests/work-view-browser.test.ts`, `tests/projects-ui.test.ts` | Projects matcher and real browser fixtures | Hostile text, keyboard/focus, normal web/path links, both display sizes and the older presentation |
| `tests/session-documents-browser.test.ts`, `tests/history-detail-retry-browser.test.ts`, `tests/mailbox-panel-browser.test.ts` | Document, History and mailbox browser integration | Existing source/frame/gesture validation, live pane history cards and inert messages |

## Architecture Notes

- Extract the text-based session token scanner and exact resolution from the terminal-specific buffer coordinate logic. Share it with the DOM link builder and the trusted Markdown viewer. Resolve only current actionable, observed local Mesh rows. Match by the whole session name and retain a unique `{ name, created }` target with positive finite creation time. Reject path/URL substrings, URI suffixes and malformed/confusable tokens. Prefer existing HTTPS/document links when ranges overlap. The scanner is bounded and keeps all text outside recognized references intact.
- The page owns activation. Link rendering reads the already-observed inventory without issuing requests. Each offered control captures an incarnation at creation. Its click cannot silently recalculate a target from the current name, even if a listing updates while the user hovers, focuses or taps the link. At activation, reuse the fresh inventory check, local capability/credential guards, view generation checks, exact name uniqueness and guarded initial attach from #591. An unresolved explicit reference retains its unavailable behavior. A view re-render may offer new links for a newly observed incarnation, without changing the target of an outstanding activation.
- Generalize `followSessionLink` so that callers outside a terminal pane can supply their own current-view/lifetime guard. In Projects, a successful activation uses normal `openSession`, which already calls `setProjects(false)`, focuses an existing target pane or opens the current target while preserving Projects place and drafts. Cancel if the originating view closes or changes during the fresh read. Reuse this activation for History and mailbox; in document panes, retain the established beside-document placement/focus convention and the #591 initial connection pin.
- Mesh has separate renderers. Extend the default Projects `linkText` and `ViewContext` port for tracker prose and cards. Pass the same session-link port to the legacy/native workspace and the sanitized project Markdown renderer. Add links to safe text nodes after sanitization, including visible inline Markdown code used for session names, and support explicit Markdown links with a `mesh://` destination. Construct controls in application code with text nodes and a captured target, never through untrusted HTML, raw URI scheme execution, nested anchors/buttons or interpolation into `innerHTML`. For History's escaped template, upgrade its prose containers after insertion or render them with DOM text helpers. Connect mailbox and other app-owned prose via the same port. Check other display renderers for uncovered prose before declaring completion.
- The two document-pane lifetimes differ. `static/markdown.html` runs trusted rendering code inside an opaque sandbox and uses `postMessage` to request navigation today. `work-doc-panel.ts` creates its own rendered Markdown frame. Extend only app-owned Markdown renderer protocol and verify exact originating frame, per-document token/load generation, bounded request shape, visible active frame and a real user gesture at activation. Resolve offered names in the parent and keep the binding there, using a per-load opaque reference for activation. Do not send the full inventory into sandboxed documents or accept caller-controlled `{name,created}` as authority. Refuse stale tokens, malformed messages, navigation from another frame, or new activation following document reload/replacement. Preserve the existing `goto-session` behavior for conversation history. If Markdown library loading or local transport capabilities are unavailable, leave safe readable source available.
- The terminal feature is PR #954. Base this follow-up on the published terminal feature branch while that PR is open and check the follow-up diff against that base.
- Acceptance tests cover exact/case-sensitive name matches, punctuation and overlapping paths or web links, bare unknown/inactive/ambiguous names, malformed URI, explicit-unavailable feedback, provisional/unobserved/foreign rows, existing pane activation and normal placement, no accidental navigation from hostile HTML, and no render-time inventory reads. Browser coverage includes Projects at desktop and mobile widths, legacy Projects Markdown, History/mailbox, and both rendered document pane owners. Exercise a name reused after render, during the click's fresh inventory read, and before the first socket confirms, plus view disposal, failed read, inactive/suspended context and keyboard activation. Keep the #591 terminal tests passing.

## Quality Gates

```bash
# Existing app/build and TypeScript checks
npm run check:app
npm run check:terminal-links
npm run check:projects
npm run check:work-view
npm run lint:js

# Complete local suite with the repository's native and Chromium setup
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh

# Changelog and public leak check
node --experimental-strip-types tools/changelog/changelog.ts check
node --experimental-strip-types tools/leak-guard/cli.ts worktree
git diff --check
```

New portable tests belong in `tests/macos-ci-tests.txt`. A new generated browser bundle, if needed, must use the existing build manifest and generated-output check. New interface strings belong in both locale catalogues; the embedded guide must be byte-identical to the source guide.

## Open Questions

- [x] Scope confirmed with the stated assumption that "everywhere" means Mesh-rendered content across its UI, including its trusted rendered Markdown viewers. Arbitrary embedded HTML/web pages, PDF, source-code/diff viewers, editable values and drawing canvases have independent interaction models and trust boundaries, and remain excluded as described above.
