# Terminal preview on desktop and phone

Open Configuration → Terminal in a fresh browser profile. These Chromium captures show the same preference at 1440 × 900 in English and 390 × 844 in French.

| Action | Desktop | Phone |
| --- | --- | --- |
| Open settings with the stable terminal | ![Stable version](en-1440-01-stable.png) | ![Version stable](fr-390-01-stable.png) |
| Select the preview before reloading | ![Change pending](en-1440-02-pending.png) | ![Changement en attente](fr-390-02-pending.png) |
| Reload with the preview available | ![Preview active](en-1440-03-beta.png) | ![Bêta active](fr-390-03-beta.png) |
| Interrupt the preview script request and reload | ![Stable version restored](en-1440-04-fallback.png) | ![Version stable rétablie](fr-390-04-fallback.png) |

The last row simulates a failed script load. The terminal switches back to the stable version, clears the checkbox and explains the fallback. The preference applies to the current browser.

With the native test binaries and Chromium configured, run the two preview scenarios from the repository root.

```sh
MESH_REQUIRE_BROWSER=1 node --experimental-strip-types --test --test-name-pattern='xterm preview' tests/terminal-size-takeover-browser.test.ts
```
