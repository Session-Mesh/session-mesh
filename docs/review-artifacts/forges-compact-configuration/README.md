# Forges configuration browser review

These screenshots come from the actual application running in Chromium with the
four-account, two-project fixture in `tests/forge-watch-renewal-browser.test.ts`.
The Projects captures also show the GitLab rotation warning above or beside its action.

| Viewport | Locale | Accounts | Projects |
| --- | --- | --- | --- |
| 1098 × 759 | English | [Accounts](forges-accounts-en-US-1098.png) | [Projects](forges-projects-en-US-1098.png) |
| 1098 × 759 | French | [Accounts](forges-accounts-fr-FR-1098.png) | [Projects](forges-projects-fr-FR-1098.png) |
| 390 × 780 | English | [Accounts](forges-accounts-en-US-390.png) | [Projects](forges-projects-en-US-390.png) |
| 390 × 780 | French | [Accounts](forges-accounts-fr-FR-390.png) | [Projects](forges-projects-fr-FR-390.png) |

To regenerate the captures, set `MESH_CHROMIUM` to the Chromium executable and
`MESH_FORGE_SCREENSHOT_DIR` to an existing output directory, then run:

```sh
node --experimental-strip-types --test --test-name-pattern='forge sections and watch policy' tests/forge-watch-renewal-browser.test.ts
```
