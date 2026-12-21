# Frontend build inventory

## Main page script order

The table follows the script tags in `static/index.html` at `39e52fb5`. The theme script runs in the head. The Account entry uses module scheduling, so its position in the markup does not imply execution before the following classic script.

| Position | File under static/ | Script type |
| --- | --- | --- |
| 1 | `themes.js` | Classic |
| 2 | `vendor/xterm.min.js` | Classic |
| 3 | `vendor/addon-fit.min.js` | Classic |
| 4 | `i18n.js` | Classic |
| 5 | `config-fallback.js` | Classic |
| 6 | `folder-state.js` | Classic |
| 7 | `history-state.js` | Classic |
| 8 | `session-activity.js` | Classic |
| 9 | `demo-catalog.js` | Classic |
| 10 | `pane-actions.js` | Classic |
| 11 | `workspace-spec.js` | Classic |
| 12 | `terminal-links.js` | Classic |
| 13 | `shortcuts.js` | Classic |
| 14 | `update-notice.js` | Classic |
| 15 | `claude-config-notice.js` | Classic |
| 16 | `sessions-progress.js` | Classic |
| 17 | `app.js` | Classic |
| 18 | `public-account-entry.js` | Module |
| 19 | `local-entry.js` | Classic |

## Build outputs and consumers

Paths below are relative to `static/` unless rooted with `./`. Run
`node --experimental-strip-types tools/build.ts --list` for current groups and outputs.
Use `--only NAME` to rebuild one group or add `--check` to compare without writing.
The manifest is `tools/build-manifest.ts`. For a bare stem the input is STEM.ts and output STEM.js.
Numbers refer to the page above. The globals listed are application interfaces,
excluding standard browser and Node APIs and private names inside a bundle.

### Classic browser bundles

Each row needs a named IIFE so the following classic scripts can read the namespace
without import scheduling. All bundle for ES2022, minified without source maps.
These standalone entries require no preceding Mesh namespace to export their API.
The script name matches the stem except where indicated.

| Stem | Defines | First consumer or position |
| --- | --- | --- |
| themes | MeshThemes | 1, before body paint |
| folder-state | MeshFolderState | 6 |
| history-state (folder-state build) | MeshHistoryState | 7 |
| session-activity (folder-state build) | MeshSessionActivity | 8 |
| demo-catalog | MeshDemoCatalog | 9 |
| pane-actions | MeshPaneActions | 10 |
| workspace-spec | MeshWorkspaceSpec | 11 |
| terminal-links | MeshTerminalLinks | 12 |
| shortcuts | MeshShortcuts | 13 |
| update-notice | MeshUpdateNotice | 14 |
| claude-config-notice | MeshClaudeConfigNotice | 15 |
| sessions-progress | MeshSessionsProgress | 16 |
| diff-view | MeshDiffView | diff.html after JSON data, before inline initialization via /viewlib/ |
| demo-view | MeshDemoView | embedded with demo-view.css by ocaml/demo_scene/demo_render.ml before scene playback |

The hand-written app at 17 reads the names at 1 and 6–16, Terminal, FitAddon,
MeshI18n and MeshConfigFallback. It publishes MeshUI. The local entry reads MeshUI,
MeshI18n and localMeshEffectsAllowed and selects local or hosted startup. Keep
the host markers and the relative evaluation order intact. Login, service worker,
and frame history are separate JavaScript sources.

### Other entry points

Browser builds below use ES2022 and minification unless noted. ESM entries expose
module exports, with no global export unless specified. Each build bundles its
own imports. A source import ending in .js can resolve to TypeScript at build time.

| Build | Entry → output | Format, timing and application globals |
| --- | --- | --- |
| flow | flow-view | Browser ESM loaded on demand by management, exports mountFlowView. check:flow checks flow-model.ts and flow-view.ts with tsconfig.flow.json and compares the build with the committed bundle |
| account-host-connector | account-host-connector | Browser ESM for a host import, outside the local page script chain |
| public-account | public-account-callback-bootstrap | Site callback IIFE captures the URL and defines MESH_TAKE_PUBLIC_CALLBACK before Account starts |
| public-account | public-runner-provider | Site IIFE after runner config reads MESH_PUBLIC_ACCOUNT_AUTH_CONFIG and MESH_PUBLIC_RUNNER_V1_CONFIG and conditionally publishes MESH_PUBLIC_RUNNER_PAIRING_V1 |
| public-account | public-account-entry | ESM at 18 reads both configs, callback and pairing globals above, MeshUI and MeshI18n |
| projects | project-catalog, projects, work-view | Browser ESM. Catalog API is also imported by project sources. Explorer imports projects and work-view on demand |
| projects | ./tools/project-observation.ts → ./tools/project-observation.mjs | Node ESM, ES2022, observation tooling independent of page startup |
| demo-input | demo-input-contract.ts → ./demo-runtime/input-codec-v1.mjs, demo-worker-protocol-v2.ts → ./demo-runtime/worker-protocol-v2.mjs | Browser-platform ESM for demo runtime imports and Node vectors, default esnext target, unminified |
| demo-view | demo-view-contract.ts → ./demo-runtime/view-codec-v2.mjs | Demo runtime ESM codec, unminified |
| dictation | ./backend/dictation-main.ts → ./backend/dictation-service.cjs | Node 22 CommonJS service entry, independent process |
| readonly-runner | ./backend/readonly-runner/runner.ts → vendor/readonly-runner.cjs | Node 22 CommonJS runner, independent process, paired with vendor/readonly-runner-packages.json |
| board | board-src.mjs → vendor/board-*.js | Isolated board.html loads generated CSS then ESM, whose banner sets window.EXCALIDRAW_ASSET_PATH |

Board also emits the linked JS license, board.html, vendor/board-assets.json,
vendor/board-packages.json, stylesheets and copied font and locale assets.
Resolve the hashed names and integrity values from board-assets.json. Count these
as a generated set since file counts vary with dependencies.

### Build policy

- Required differences include Node versus browser resolution, the CJS service
  launchers, ESM imports and named classic globals. Preserve codec filenames and
  versions for worker imports. Preserve the runner message filter (only sorted
  runnerPairing keys from both languages), provenance banners and package inventories.
- Board needs its production definitions, asset loaders, free font selection,
  patched content hash, linked legal comments and metafile for the isolated page.
  The driver stages board assets in a temporary directory for `--check`.
  It compares bytes and rejects obsolete assets.
- Treat implicit versus explicit browser platform, working directory selection,
  target array syntax, temporary check files versus in-memory checks, implicit
  esnext on demo-input and differing codec minification as accidental variation.
  Preserve emitted bytes, including legal comments and formatting, during consolidation.

## Type checking

Names expand to `tsconfig.NAME.json`. All use strict no-emit checking, ES2022 target, ESNext modules and Bundler resolution. The reference profile (diff-view) additionally enables `allowImportingTsExtensions`, `exactOptionalPropertyTypes`, `forceConsistentCasingInFileNames`, `isolatedModules`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `verbatimModuleSyntax`. Changes below are relative to that profile.

| Config | Libraries | Ambient types | Additional flags | Omitted flags |
| --- | --- | --- | --- | --- |
| account-host | ES2022, DOM, DOM.Iterable | auto | — | forceConsistentCasingInFileNames, noFallthroughCasesInSwitch, noImplicitOverride |
| agent-hooks | ES2023 | node | skipLibCheck | noUncheckedIndexedAccess |
| changelog | ES2023 | node | skipLibCheck | noUncheckedIndexedAccess |
| claude-config-notice | DOM, ES2022 | auto | — | — |
| demo-catalog | DOM, ES2022 | auto | — | allowImportingTsExtensions |
| demo-input | ES2022, DOM | auto | — | allowImportingTsExtensions, exactOptionalPropertyTypes, forceConsistentCasingInFileNames, isolatedModules, noFallthroughCasesInSwitch, noImplicitOverride, noUncheckedIndexedAccess, noUnusedLocals, noUnusedParameters, verbatimModuleSyntax |
| demo-view | ES2022, DOM | auto | — | allowImportingTsExtensions, exactOptionalPropertyTypes, forceConsistentCasingInFileNames, isolatedModules, noFallthroughCasesInSwitch, noImplicitOverride, noUncheckedIndexedAccess, noUnusedLocals, noUnusedParameters, verbatimModuleSyntax |
| dictation | default | node | esModuleInterop, erasableSyntaxOnly, skipLibCheck | exactOptionalPropertyTypes, forceConsistentCasingInFileNames, isolatedModules, noFallthroughCasesInSwitch, noImplicitOverride, noUncheckedIndexedAccess, noUnusedLocals, noUnusedParameters, verbatimModuleSyntax |
| diff-view | ES2022, DOM | auto | — | — |
| folder-state | ES2022 | auto | — | — |
| issue-triage | ES2023 | node | skipLibCheck | noUncheckedIndexedAccess |
| leak-guard | ES2023 | node | skipLibCheck | noUncheckedIndexedAccess |
| pane-actions | ES2022, DOM | auto | — | — |
| projects | DOM, ES2022 | node | — | noFallthroughCasesInSwitch, noImplicitOverride |
| public-account-auth | DOM, DOM.Iterable, ES2022 | node | skipLibCheck | noFallthroughCasesInSwitch, noImplicitOverride, noUnusedLocals, noUnusedParameters |
| sessions-progress | DOM, ES2022 | none | — | — |
| shortcuts | ES2022, DOM | auto | — | allowImportingTsExtensions |
| terminal-links | ES2022 | auto | — | — |
| themes | ES2022, DOM | auto | — | allowImportingTsExtensions |
| update-notice | DOM, ES2022 | auto | — | — |
| workspace-spec | ES2022 | auto | — | allowImportingTsExtensions |

Keep scope differences for source selection, DOM and iterable APIs in browser
code, platform-neutral helpers without DOM, ES2023 tooling APIs and Node imports
in tooling or mixed tests. Keep erasable syntax for direct type stripping and
allow TypeScript extensions where imports use them. Treat ambient auto-discovery,
library ordering, default libraries for dictation, redundant interop flags and
uneven diagnostic or skipLibCheck settings as drift. Preserve current checks
until each tightening has been tested independently.

## Application dependencies

At 39e52fb5 app.js has 12,960 lines and 890 file-scope value bindings.
It was outside the TypeScript checks then. The table groups declarations by dashed
headings. Edges point from use to declaration, including deferred function bodies.
To reproduce, parse as JavaScript with TypeScript allowJs, noLib and noResolve,
index source-file local symbols with a value declaration, then resolve identifiers
and shorthand property values against that index. Explicit window properties,
events, string lookups and DOM effects need separate review. Empty headings
introduce subsections. The final row includes startup and the MeshUI export.

| ID | Section | Uses sections | Owns |
| --- | --- | --- | --- |
| 1 | Initial state | 2, 3, 11, 19 | `localMeshEffectsAllowed`, `requireLocalMesh`, `requestLocal`, `localRequest`, `snapshotCapabilities`, `signedOut`, `leaveForLogin`, `localActionUnavailable`, `t`, `serverText`, `translatedInits`, `whenTranslated`, `meshContext`, `meshStopped`, `meshTransportOpen`, `meshTransportUnavailable`, `meshTransportDisposed`, `meshTransportUnsubscribe`, `meshPageSuspended`, `meshPageFinal`, `meshPageEpoch`, `meshPageCache`, `meshCacheFocusRevision`, `localTransport`, `DOCUMENT_MODES`, `documentMode`, `documentsSupported`, `refuseDocuments`, `DOCUMENT_REFUSALS`, `persistsInBrowser`, `workModule`, `sessionMarker`, `references`, `localClientsState`, `$`, `esc`, `touch`, `SWIPE_ROWS`, `SWIPE_QUEUE`, `ALT_RETURN_NOTCHES`, `HOLD_MS`, `HOLD_BYTES`, `SWIPE_DECAY`, `LONG_PRESS_MS`, `TOUCH_SLOP_PX`, `swipeGain`, `narrow`, `enc`, `PREFERENCE_KEYS`, `pageMemory`, `store`, `data`, `ClientPresentation`, `clientCatalogue`, `Progress`, `inventoryLoaded`, `lastListing`, `sessionInfoInventoryReady`, `inventoryPoller`, `pageSignals`, `hostSilence`, `shownMesh`, `restoringWorkspace`, `ctrlArmed`, `copyNoticeAt`, `completesInput`, `lineDirect`, `recoveredLineTarget`, `fontSize`, `folded`, `MAX_PANES`, `paneTargets`, `paneInput`, `paneMenuHolds`, `paneStopHolds`, `paneInventoryIssue`, `meshThemes`, `DEFAULT_TERMINAL_THEME`, `terminalTheme` |
| 2 | helpers | 1, 3, 9, 13 | `ago`, `state`, `renameReceiptSettled`, `savedSessionLabel`, `defaultSessionLabel`, `label`, `refreshMountedSessionLabels`, `expireRenameReceipt`, `clearRenameReceipts`, `syncMobileRawScrollAction`, `boardEntry`, `demoEntry`, `renderDemoSelector`, `declaredBoardSignal`, `receiveBoardSignals`, `clearBoardModified`, `flash`, `noteCopyBlocked`, `short`, `seen`, `seenSince`, `clockOffset`, `serverNow`, `activityRanking`, `activityPhase`, `STATE_TEXT`, `renameSerial`, `renameStates`, `renameReceipts`, `lastSeen`, `webs`, `boards`, `demos`, `portfolioDiffs`, `nextContextualDiff`, `isContextualDiffPane`, `artifactPanes`, `isArtifactPane`, `artifactSession`, `boardSignalVersions`, `boardModified`, `boardSignalIdentities`, `boardSignalBaseline`, `isWebPane`, `isBoardPane`, `isDemoPane`, `isAdjacentPane`, `find`, `clientRecovery`, `hasRawScrollRecovery`, `hasFullscreenScrollRecovery`, `fullscreenScrollText`, `isHist`, `flashTimer`, `flashLong` |
| 3 | panes | 1, 2, 6, 7, 9, 11, 12, 13, 14, 15, 16, 17, 19, 20, 23, 24, 26, 27 | `initializeLocalInputTab`, `localTerminalSocketReady`, `outputOnlyTerminal`, `historyInBlocks`, `historyEndFrame`, `outputOnlyIdentityReady`, `listedInputVersion`, `listingObserved`, `listedInputAcknowledgement`, `listedLegacyInput`, `prefixedBytes`, `localTerminalSocket`, `localOpenTerminal`, `localTerminalsDispose`, `localTerminalSocketAlias`, `terminalOpenSpec`, `localTerminalBinding`, `openTerminalHandle`, `replayGeometry`, `logObsoleteInput`, `canRebindRetainedAck`, `sessionInfoRows`, `webLabel`, `sourceEntry`, `sessionBases`, `followLink`, `isExternalUrl`, `openExternalTab`, `openMeshDocumentTab`, `openDocumentTab`, `openInExternalBrowser`, `closeExternalLinkMenu`, `openExternalLinkMenu`, `documentFrameSource`, `splitLine`, `describeWeb`, `placeWeb`, `placeNextTo`, `openWeb`, `openBoard`, `openSessionArtifacts`, `nextDemoOpenSerial`, `readDemoSceneResponse`, `readDemoCatalog`, `chooseDemoScene`, `selectDemoScene`, `openDemoHistory`, `openDemoScene`, `checkDemoSceneUpdates`, `invalidateReplacedDemoPanes`, `contextualDiffRow`, `renderContextualDiff`, `loadContextualDiff`, `openContextualDiff`, `handleOpen`, `loadFrame`, `viewPath`, `frameHistoryUrl`, `setActive`, `updateKeys`, `paneKind`, `paneKindLabel`, `paneTabName`, `moveGroup`, `groupAtPaneOffset`, `addTab`, `layout`, `makeGrip`, `addPane`, `paneMenuActions`, `observePaneActions`, `canFocusPaneAction`, `focusPaneActionFallback`, `stopPaneTarget`, `runPaneAction`, `closeSession`, `closePane`, `saveLayout`, `panes`, `workspaceGroups`, `nextGroup`, `active`, `legacyCopies`, `REDRAW_GAP_MS`, `AUTO_REDRAW_SETTLE_MS`, `AUTO_REDRAW_MAX_MS`, `INITIAL_FOLLOW_SETTLE_MS`, `FRAME_BACK_TIMEOUT_MS`, `FRAME_NAVIGATION_TIMEOUT_MS`, `TERMINAL_INTERACTION_MODE_RESET`, `inputLeaseSerial`, `humanInputScopes`, `inputLeaseTab`, `HISTORY_END_TIMEOUT_MS`, `ackAttempted`, `v2Attempted`, `localTerminalChannels`, `terminalHandles`, `TERMINAL_CLOSE_REASONS`, `meshTerminalTransportGone`, `localTerminalSockets`, `LOCAL_TERMINAL_STATES`, `obsoleteInputMemory`, `RECEIPT_GRACE_MS`, `RETAINED_RETRY_MS`, `HALTED_RECONNECT_MS`, `sessionInfoDescriptionId`, `Pane`, `SOURCE_EXT`, `externalLinkMenu`, `viewUrl`, `demoCatalogUrl`, `demoChooser`, `demoHistoryDialog`, `demoOpenSerials`, `demoSceneUrl`, `demoHistoryUrl`, `demoRestoreUrl`, `GOTO_GAP_MS`, `activeSeq`, `PANE_KIND_KEYS`, `WorkspaceGroup`, `guardedPaneStop`, `focusedWorkspaceTab` |
| 4 | font size | 1, 2, 3 | `setFont` |
| 5 | sidebar width | 1, 3 | — |
| 6 | phone keys | 1, 3, 19, 20 | `setCtrl`, `KEYS`, `ACTIONS`, `KEYS_OWN_FOCUS` |
| 7 | list | 1, 2, 3, 9, 13, 15, 16, 19 | `validPin`, `pinIdentity`, `confirmUnpin`, `clearConfirmedUnpin`, `clearConfirmedUnpinSafely`, `notifyPinMutation`, `storedDevicePins`, `pinLabel`, `devicePins`, `samePin`, `pinnedSessions`, `savePinOrder`, `forgetPinOrder`, `findPin`, `writeDevicePin`, `pinFeedback`, `mutationInFlight`, `resolvePendingDevicePins`, `queuePinAction`, `requestPins`, `requestPinsAndReconcile`, `syncPins`, `sharedPinBody`, `unsharePin`, `setPinScope`, `addPin`, `removePin`, `pinnedHtml`, `accountColor`, `accountBadgeHtml`, `showAccountBadge`, `syncAccountBadges`, `sessionLocation`, `sessionStatusHtml`, `itemHtml`, `groups`, `groupHtml`, `rowsHtml`, `pinsGuessed`, `pinsKey`, `pinsRevisionKey`, `sharedPins`, `sharedPinsKnown`, `pinsRequestGeneration`, `pinsRefreshQueued`, `pinGuessed`, `customPinOrderFallback`, `pinOrder`, `pinQueue`, `pendingPinsRefresh`, `pinsSyncTimer`, `pinsMutationsInFlight`, `pinMutationKey`, `shortAccountLabel`, `accountLabel`, `accountTitle`, `accountColorRows`, `accountColorPrefix`, `accountColors`, `activeAccountColors`, `rowAuthoritative` |
| 8 | mesh folders | 1, 2, 7, 9, 11 | `organize`, `folderHtml`, `meshHtml`, `portfolioHtml`, `portfolioProvenanceHtml`, `worktreeNote`, `statusHtml`, `releaseListReorder`, `STATUS_SECTIONS`, `listBusy`, `pinReorderBusy`, `listPointerHeld`, `pendingListRender`, `renderedActiveOrder` |
| 9 | drawing the list | 1, 2, 3, 7, 8, 10, 11, 13, 15, 16 | `drawList`, `renderList`, `showTodoCount`, `onScreen`, `see`, `leaveSeen`, `mergeStored`, `saveSeen`, `markSeen`, `editInline`, `saveSessionLabel`, `renameSession`, `editFolderInline`, `renameFolder`, `onListClick`, `openSession`, `listModel`, `listWindow`, `LIST_MORPH`, `frames`, `listBatch`, `listScroll`, `pinReorder`, `sessionIds`, `stale` |
| 10 | the menu of a session in the sidebar | 1, 2, 3, 7, 8, 9, 11, 13, 15, 16 | `closeMenu`, `redrawSession`, `recoverTerminalModes`, `restorePiFullscreenScroll`, `openInNewColumn`, `moveToFolder`, `moveToNewFolder`, `renameFromMenu`, `folderEntries`, `restartSelection`, `restartFromMenu`, `menuEntries`, `showEntries`, `placeMenu`, `openMenu`, `openMenuAt`, `ctxMenu`, `swallowClick`, `listItem`, `restartingSessions` |
| 11 | newer client | 1, 2, 3, 7, 8, 9, 10, 12, 13, 15, 16, 17, 19, 20, 29 | `fieldHoldsText`, `reloadHolds`, `renderReloadStatus`, `safeToReload`, `reloadApp`, `requestReload`, `checkClientVersion`, `showUpdateNotice`, `sessionRequestTabNonce`, `ownerApproval`, `showForgeWatchStartupNotice`, `considerForgeWatch`, `localClientsAnswer`, `applyLocalClients`, `pollLocalClients`, `clearForgeGithubForm`, `closeForgeCredentials`, `renderForgeCredential`, `showForgeCredentialResults`, `loadForgeCredentials`, `renewForgeCredential`, `sizeTakeoverMode`, `showBackendAccountEntries`, `showBackendAccountRetry`, `enableBackendAccountSettings`, `observeBackendAccountConfig`, `observeClaudeConfigLayout`, `clearBackendAccountCapability`, `startBackendAccountSettings`, `disposeBackendAccountSettings`, `showRemoteAccountSession`, `loadLocalInventory`, `focusNames`, `rememberKnownSessions`, `forgetKnownSessions`, `validateInventorySnapshot`, `startInventory`, `refresh`, `settleProvisionalPanes`, `markProvisional`, `applyInventorySnapshot`, `consumeOpens`, `syncPanesWithListing`, `loadedVersion`, `reloadIdleMs`, `lastActivity`, `reloadStatus`, `pendingClientVersion`, `lastOpen`, `pageStartedAt`, `sessionRequestTab`, `sessionRequestDialog`, `sessionRequestDescription`, `sessionRequestPrompt`, `sessionRequestGate`, `accountSwitchPane`, `accountSwitchPicker`, `agentMailConsentDescription`, `agentMailConsentGate`, `forgeWatchRequestDescription`, `forgeWatchRequestGate`, `forgeWatchAutoApprove`, `forgeWatchStartupNotice`, `forgeWatchStartupMessage`, `forgeWatchTokenLinks`, `forgeWatchStartupMessages`, `mailboxPanel`, `localClientsPanel`, `localClientsReading`, `localClientsReadAt`, `localClientsEvery`, `localClientsAgain`, `localClientsAnnounced`, `forgeCredentialsPath`, `forgeCredentialsDialog`, `forgeCredentialsEntry`, `forgeCredentialsBody`, `forgeCredentialsStatus`, `forgeGithubForm`, `forgeGithubToken`, `forgeCredentialResults`, `forgeRejectedCredentialRevisions`, `forgeCredentialsNeedingRecovery`, `forgeCredentialsView`, `forgeRenewErrors`, `forgeCredentialsRead`, `forgeRenewalPending`, `forgeGithubTarget`, `forgeCredentialsAllowed`, `forgeCredentialKey`, `configPanel`, `configOpenAttempt`, `backendAccountPanel`, `backendAccountPorts`, `backendAccountCapabilityRead`, `backendAccountGeneration`, `claudeConfigLayout`, `remoteDiscoveryRead`, `remoteRunnerDiscovery`, `publicAccountAuthStatusKey`, `retryFocus`, `KNOWN_KEY`, `knownWritten`, `knownForgotten`, `SIGNED_OUT_KEY`, `statusTime`, `sessionsStatus`, `inventoryObserved` |
| 12 | restore after a ptyhost restart | 1, 2, 3, 10, 11, 15 | `restoreDetail`, `restoreRow`, `restoreChosen`, `restoreButtons`, `renderRestore`, `openRestoreRebind`, `restorePost`, `restoreUnsent`, `restoreGo`, `restoreWarnings`, `restoreFailures`, `setWatch`, `pollWatched`, `syncMobileChrome`, `closeMobileActions`, `closeMobileSessions`, `revealMobileSessions`, `openMobileSessions`, `closeMobilePanels`, `renderMobilePanels`, `openMobilePanels`, `restoreOff`, `restoreKey`, `restoreBusy`, `restoreNotice`, `restoreNoticeNames`, `polling`, `menuButton`, `mobileActionsButton`, `mobileActionsSheet`, `mobilePiScrollTarget`, `mobileActionsHandoff`, `mobilePanelsButton`, `mobilePanelsSheet`, `mobilePanelsList`, `projectsMenuButton`, `mobileDrawerReturn` |
| 13 | history | 1, 2, 3, 7, 9, 11, 15, 16 | `histAgentEnabled`, `historyAgents`, `fmtN`, `fmtBytes`, `fmtSpan`, `liveOf`, `loadHistory`, `fetchHistory`, `pollHistory`, `fullText`, `histMatch`, `chipsHtml`, `onChip`, `area`, `histItemHtml`, `flushHistoryPress`, `finishHistoryPress`, `renderHistList`, `renderLists`, `setTab`, `tab`, `hist`, `histFilterDefaults`, `hf`, `unfoldedLeaves`, `LEAF_MAX`, `hkey`, `histTitle`, `tokens`, `fmtFixed`, `fmtDecimal`, `fmtDate`, `histLoading`, `histLoadedAt`, `HIST_POLL`, `ftCache`, `FT_TTL`, `ftTimers`, `lastHistoryMarkup`, `historyPress`, `exSig` |
| 14 | the card of a past session | 1, 2, 3, 7, 9, 11, 13, 15, 17 | `histCardHtml`, `histAction`, `deleteHist`, `resumingHistory` |
| 15 | explorer | 1, 2, 3, 9, 11, 12, 13, 16, 19 | `setExplorer`, `loadProjectsModule`, `applyProjectsPresentation`, `setLegacyProjects`, `openProjectsPresentation`, `importWorkModule`, `importWorkModuleOnce`, `closeDrawerAfterChoice`, `loadWorkView`, `showOpenQuestions`, `tickSessionMarker`, `tickReferences`, `terminalLinksOnRow`, `referenceLabel`, `openReference`, `sessionMarkerChanged`, `questionBadgeHtml`, `openSessionQuestions`, `setProjects`, `setAccount`, `exploring`, `managing`, `flowing`, `accounting`, `flowController`, `flowGeneration`, `exSel`, `exAll`, `EX_PAGE`, `projecting`, `projectsReturnFocus`, `projectsGeneration`, `projectsController`, `workGeneration`, `workController`, `temporaryLegacy`, `legacyProjects`, `pendingWorkTarget`, `workImportAttempt`, `workImport`, `sessionMarkerLoading`, `sessionMarkerRetryAt`, `sessionMarkerOf`, `sessionMarkerText`, `referencesLoading`, `referencesRetryAt`, `knownReference` |
| 16 | management | 1, 2, 3, 9, 13, 14, 15, 19 | `translatedTable`, `managementSnapshot`, `exactKeys`, `managementMetric`, `managementMetrics`, `managementRecord`, `managementRows`, `managementMetricNumber`, `managementMetricValue`, `monotonicIntervalText`, `managementMetricProvenance`, `managementAgentLabel`, `managementMetricHtml`, `managementWeight`, `managementByWeight`, `managementActiveHtml`, `managementRecentHtml`, `renderManagement`, `setManagement`, `setFlow`, `exList`, `renderExplorer`, `renderBulk`, `MANAGEMENT_SOURCES`, `MANAGEMENT_LIFECYCLES`, `MANAGEMENT_AGENTS`, `MANAGEMENT_STATUSES`, `MANAGEMENT_LIFECYCLE_TEXT`, `MANAGEMENT_STATUS_TEXT`, `MANAGEMENT_TIME_TEXT`, `MANAGEMENT_METRIC_KEYS`, `MANAGEMENT_METRIC_STATES`, `MANAGEMENT_METRIC_SOURCES`, `MANAGEMENT_METRIC_REASONS` |
| 17 | files | 1, 2, 3, 11, 19, 20 | `beginUpload`, `uploadFiles`, `abandonUploadRecord`, `finishUploadRecord`, `insertAtCursor`, `shq`, `pastedFiles`, `uploadHolds`, `uploadName` |
| 18 | composer | — | — |
| 19 | phone input line | 1, 2, 3, 6, 7, 11, 13, 17, 20 | `fitLine`, `saveRecoveredLine`, `restoreSavedLine`, `renderLineStatus`, `residueHolds`, `renderLineDirect`, `endDirectLine`, `reportDirect`, `directLineAlive`, `writeDirect`, `pasteDirect`, `directPasteWaits`, `sendDirectControl`, `recoverDirectText`, `flushDirectField`, `settleLine`, `deliverHeldDirectText`, `directKeyAllowed`, `sendKeyToAgent`, `submitDirectLine`, `enterLine`, `pasteClipboardDirect`, `heldLineTarget`, `cancelLinePending`, `sendLine`, `directBackspace`, `composeDictationSession`, `syncDictationDraft`, `createDictationEncoder`, `dictationCaptureEligible`, `retainDictationChannel`, `startDictation`, `reportDictationInventory`, `inlinePhoneBusy`, `inlineContextReason`, `inlineContext`, `inlineSessionEligible`, `resolveInlineHold`, `retainInlinePhonePrompt`, `retainInlineChannel`, `inlineInsertionFinished`, `cancelInlineCapture`, `startInlineDictation`, `inlineReasonText`, `inlineStateLabel`, `renderInlineDictation`, `renderDictationBadges`, `renderComposeStatus`, `renderComposeRecovery`, `renderComposeUpload`, `openCompose`, `restoreOldInputToEditor`, `releaseDiscardedEditorDraft`, `retireComposeOwner`, `sendCompose`, `deliverComposeFiles`, `line`, `lineSizer`, `lineStatus`, `linePending`, `lineRecovery`, `lineRevision`, `lineDictationOrigin`, `lineDirectChip`, `lineWasEmpty`, `lineComposing`, `lineCompositionPane`, `directInputCount`, `DIRECT_RESIDUE_MS`, `directResidue`, `lineTypingAttributes`, `directFieldAttempt`, `LINE_HOLD_MS`, `cdlg`, `ctext`, `composeSend`, `composeInsert`, `composeStatus`, `composePending`, `composeOwner`, `composeRecovery`, `composeUploads`, `dictation`, `inlineDictation`, `inlineDictationView`, `inlineContexts`, `dictationInventoryReady`, `dictationInventoryIssue`, `dictationGlobal`, `dictationView`, `pickerGate`, `pickerBySource` |
| 20 | attachments | 1, 2, 3, 11, 17, 19, 21, 22 | `attachChoices`, `capturePickerDestination`, `captureTerminalDestination`, `releasePickerDestination`, `retirePickerSource`, `renderPickerStatus`, `resetPendingPicker`, `wirePickerSource`, `deliverPickedTerminalFiles`, `startPicker`, `openAttach`, `showCaptureStep`, `newCapture`, `stopStream`, `resetCapture`, `openStream`, `setCapMain`, `RECORDING_MAX_SECONDS`, `adlg`, `pickerStatus`, `capActive`, `capEl`, `isPhone`, `canCapture`, `canRecord`, `captureCurrent`, `stamp` |
| 21 | webcam photo | 1, 17, 20, 22 | `startWebcam`, `takePhoto`, `reviewCapture` |
| 22 | microphone | 1, 20, 21 | `showMicStart`, `startRecording`, `finishRecording` |
| 23 | folder dialog | 1, 2, 3, 8, 9 | `openFolderDialog`, `fdlg`, `fform`, `folderTarget`, `folderPick`, `folderTargetCreated` |
| 24 | file tree | 1, 2, 3 | `listDir`, `openTree`, `treeRows`, `renderTree`, `tree`, `joinPath`, `humanSize` |
| 25 | web dialog | 1, 2, 3 | `openWebDialog`, `wdlg`, `wform` |
| 26 | new session | 1, 2, 3, 7, 11, 15, 16, 25 | `openNew`, `knownAgentPreset`, `optionsText`, `syncOptionsRow`, `rememberLaunchOptions`, `saveAgentOptions`, `fillAccounts`, `syncAccountChoice`, `accountChoice`, `moveRecentFoldersToRunner`, `readJson`, `renderFolderList`, `syncFolderList`, `acceptFolder`, `openFolderList`, `listFolderForSuggestions`, `submitNew`, `showCreatedSession`, `dlg`, `form`, `newDialogGeneration`, `currentNewDialog`, `newAccountsReady`, `newAccountsFailed`, `newManagedAccountSelection`, `newAccountCatalogue`, `accountRetry`, `retryAccounts`, `launchAgentOptions`, `launchOptionsRevision`, `optionsPreset`, `newAccounts`, `managedOffers`, `RECENT_FOLDERS_KEY`, `folderList`, `folderField`, `sessionFolders`, `knownFoldersFrom`, `folderSuggester`, `newSubmitGeneration` |
| 27 | keyboard shortcuts | 1, 2, 3, 12, 15 | `shortcutFocusKind`, `openSessionSearch`, `openShortcutHelp`, `copySelectionAsShell`, `shortcutPlatform`, `sessionSearchReturn`, `SHORTCUT_ACTIONS` |
| 28 | boot | — | — |
| 29 | push notifications | 1, 2, 3, 7, 9, 11, 13, 15, 16, 19, 20, 24, 26 | `currentSub`, `syncPush`, `renderPush`, `togglePush`, `handleLocalServiceWorkerMessage`, `restorePane`, `savedWorkspace`, `hashPaneIds`, `layoutSessionNames`, `showKnownSessions`, `hashWantedPanes`, `restoreSavedPanes`, `bootMesh`, `start`, `startLocalMesh`, `renderThemeSelect`, `paletteErrorText`, `paletteStatusText`, `setupPaletteEditor`, `startMesh`, `transportUnavailable`, `retirePageInput`, `disposeLocalPage`, `disposeTransport`, `suspendLocalPage`, `resumeLocalPage`, `restorePendingCachedTerminals`, `cachedTerminalCurrent`, `restoreCachedTerminal`, `disposeLocalInputScopes`, `pushBtn`, `pushDetailRow`, `pushDetailBox`, `pushDetail`, `pushSupported`, `b64uBytes`, `START_OPTIONS`, `LOCAL_STORAGE_PREFIX`, `PALETTE_OPTION` |

Start with individual leaves such as esc and swipeGain in section 1. Whole
sections are cyclic, including 1 → 3 → 1. Next separate pure list and history
projections from renderers, then file and attachment transforms from media
effects. Pass callbacks for pane and explorer interactions before moving the
renderers, dialogs and shortcuts. Keep listeners, translation initialization,
transport setup, MeshUI publication and boot at their original call sites until
the end. Check call order independently of symbol ownership.

## Committed file consumers

- The native server stamps index assets in ocaml/web/g8_routes.ml and computes
  the client version in ocaml/web/client_version.ml. Keep both lists synchronized
  with static paths and cache keys. Demo rendering reads built files from disk.
- scripts/release-assets.sh archives the commit with git archive. Generated files
  must exist before packaging. The Linux and macOS release installers use the
  packaged app tree, bundle installs use the supplied tree and source installs
  serve the checkout directly. None of those installation paths invokes npm or
  needs Node to rebuild the UI. Building native programs from source still needs
  the OCaml toolchain. Running Node services or development checks is separate.
- .github/scripts/site-app-stage.ts selects files and inserts conditional callback
  and provider scripts. site-csp-check.mjs checks the staged markup and order.
  Keep site-relative URLs and the callback's early execution.
- Tests consume bytes as well as behavior. Inspect tests/client-version.test.ts,
  tests/i18n-coverage.test.ts, tests/site-public-account-config.test.ts and
  tests/site-app-preview-browser.test.ts before renaming files. Preserve generated
  exclusions, addressable URLs and source-text assertions.
- tools/check-third-party.mjs and static/vendor/THIRD_PARTY.md cover vendored
  code. Reconcile package inventories, recorded digests and board integrity
  metadata together when bytes change. A successful type check cannot detect
  stale committed bytes.

## Checking the classic app

Run `npm run check:app` for the strict checkJs project. The browser namespaces
are declared in static/app-globals.d.ts. The initial reference contains 2,357
diagnostics in app.js plus the matching DOM declaration conflict for frames.
The emitted site is unchanged.

Each token in tests/app-diagnostics.txt records a diagnostic code and a digest
of the file name, exact source line, column, diagnostic message and names of
enclosing declarations. Repeated
tokens represent repeated occurrences. Moving an unchanged line is allowed.
A changed line must resolve its errors even if the total would otherwise fall.
Run `npm run check:app -- --shrink` after removing errors. It refuses to add
entries. Review the baseline diff alongside source removals.

## Where generated files should live

**Decision pending.** Keep the current installation contract until maintainers
select A, B or C in review. This comparison makes no change to shipped files.

### Starting point

At `39e52fb5`, the runner alone accounts for 954,226 bytes and 61 commits
since December 1, 2026 (`git log --since=2026-12-01 39e52fb5 -- static/vendor/readonly-runner.cjs`).
The consolidated manifest lists 29 primary destinations in 20 build groups,
including Flow, formerly an inline command. Those destinations total 2,198,448
bytes at this snapshot. This excludes side files such as the board JS, CSS,
fonts, locales and package inventories. Do not treat it as an archive size.

### A. Keep all generated files

The driver shares selection, emission and freshness checks. Run `npm ci` at the
repository root first. Even listing destinations requires esbuild. Then run
`node --experimental-strip-types tools/build.ts --list` to see destinations,
`--only NAME` to rebuild one group or `--check` to compare all groups without
updating them. This also covers board assets in temporary storage. A source
checkout and a release code archive have the same paths. Review still includes
minified diffs. Two changes to the same bundle require rebuilding after rebase
and reviewing the package inventory and digest changes again. Queue combinations
must still pass freshness checks.

### B. Generate during packaging and CI

| Path | Required change |
| --- | --- |
| Source checkout, Linux or macOS | Before bootstrap, install the pinned npm dependencies and run the driver, or obtain a verified asset archive for the exact revision. An arbitrary local edit requires a builder. Document the new prerequisite and fail early on missing assets. |
| Platform bundle and bundle install | Populate the staged app before license checks, smoke tests, hashing and signing. Include the runner and service files. The bundled Node runtime remains sufficient on the target. |
| Release fallback to native programs plus code | Replace the bare git archive in scripts/release-assets.sh with an archive assembled from the tagged tree plus that revision's generated outputs. Stamp checksums and attest the assembled archive. Keep the installer independent of npm on hosts below the bundle floor. |
| Hosted site | Build before .github/scripts/site-app-stage.ts selects files. Preserve callback ordering, relative paths and CSP checks. |
| Development and queue tests | Materialize assets before native tests, source-text tests, leak checks and browser jobs, including jobs in clean checkouts. Build the actual merge_group revision. A cache key must cover sources, lockfile, driver and build environment. |

In a checkout generate into the existing paths under static/, backend/,
tools/ and demo-runtime/. The native static root and stamped URLs then stay
unchanged. A distinct build directory would also require updating the static
policy, version inputs, demo renderer and all install roots. Never serve a
whole build directory by relaxing the static allowlist.

Produce the board and runner package lists from esbuild metafiles. Hash the
final patched board bytes and copied assets for board-assets.json. Compare
against reviewed dependency and license records before publishing. Retain the
pinned digests for independently vendored files in static/vendor/THIRD_PARTY.md.
Run the third-party and leak checks on staged bytes, including the runner.
Publish a per-revision digest list alongside the artifact for reproducibility.
A second clean build and comparison detects nondeterminism. Comparing files
only against the tree just generated cannot establish review of new bytes.
Queue builds cost extra but remove conflicts in generated files.

### C. Commit the files needed without a local builder

Keep the index scripts, lazy browser modules, viewer and demo assets, board
asset set and their integrity metadata together. Keep the public Account
scripts wherever the checkout doubles as site input. Separate generated
Node-only artifacts only with an explicit provisioning path. In particular,
scripts/bootstrap.sh references tools/project-observation.mjs, the native
dictation worker starts backend/dictation-service.cjs and the bundle wrapper
loads static/vendor/readonly-runner.cjs. Having Node installed does not imply
having esbuild or the pinned dependency tree. Supply those outputs before
their first use in a checkout, or retain them until that path exists.
Package complete releases and verify any omitted outputs as in B. This saves
history only for the groups actually removed and adds a second inventory
boundary to test on every merge group.

For B or C validate a fresh source install, a platform bundle and the native
fallback separately, including startup without a system Node where supported.
Check rollback to an older release, site staging and browser request order
before changing the installation documentation.
