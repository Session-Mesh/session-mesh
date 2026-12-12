# QA scope — forge-watch-approval-653

**Status: VALIDATED**

Gates (all must pass):
```sh
scripts/test-local.sh --preflight-only
LANG=C.UTF-8 LANGUAGE=en scripts/test-local.sh
npm run check:pane-actions
node --experimental-strip-types tools/leak-guard/cli.ts worktree
node --experimental-strip-types tools/changelog/changelog.ts check
```

Behaviours (spec ACs): AC-1 end-to-end approve without restart (real MCP); AC-3 refusal once then
re-ask; AC-4 owner routes refuse session tokens and cross-origin; AC-5 caps; AC-6 dead incarnation;
AC-7/AC-8 auto-approve; AC-9 enablement and ignored variable; AC-10 bad credential file; AC-11
invalid hosts; AC-12 v2→v3 migration; AC-13 revoke from Session Info; AC-14 dialog; AC-15 MCP texts.
No TUI scenarios.
