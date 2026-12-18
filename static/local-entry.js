// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The local mesh's entry point: starts the interface (static/app.js) and wires the two
// sign-out buttons, which only a local mesh has. Kept out of index.html so the page's
// Content-Security-Policy (server.py, INDEX_CSP) can refuse every inline script.
const hostModuleMarker = document.querySelector('meta[name="mesh-account-host-module"]');
const publicRunnerMarker = !hostModuleMarker &&
  document.querySelector('meta[name="mesh-public-runner-app"][content="v1"]');
// Keep the local bootstrap promise available to the other local page scripts.
const localMesh = hostModuleMarker || publicRunnerMarker ? undefined : MeshUI.startLocalMesh();
if (!hostModuleMarker && !publicRunnerMarker) {
  for (const [id, path, ask] of [["btn-logout", "/api/logout", null],
      ["btn-logout-all", "/api/logout-all", () => MeshI18n.t("logout.allConfirm")]])
    document.getElementById(id).addEventListener("click", async () => {
      if (!localMeshEffectsAllowed()) return;
      if (ask && !confirm(ask())) return;
      MeshUI.forgetKnownSessions();   // the sessions this browser kept for its next start
      try { await requestLocal(path, {method: "POST"}); } catch {}
      if (!localMeshEffectsAllowed()) return;
      location.href = "/login";
    });
} else if (publicRunnerMarker) {
  // Both entry and callback start without a terminal. Show sign-in or the runner list.
  setAccount(true);
  window.addEventListener("mesh-runner-follow-state", event => {
    if (event.detail?.state === "connected") setAccount(false);
  });
  // The public account module starts the verified transport after pairing and
  // separate control consent. Never start the local transport on this document.
  document.querySelector('[popovertarget="logout-pop"]').hidden = true;
  document.getElementById("logout-pop").hidden = true;
} else {
  // Local sign-out routes do not end a hosted account session.
  document.querySelector('[popovertarget="logout-pop"]').hidden = true;
  document.getElementById("logout-pop").hidden = true;
  const unavailable = document.getElementById("transport-unavailable");
  const status = document.getElementById("transport-status");
  let hostStart;
  let hostModule;
  let moduleAttempt = 0;
  const showUnavailable = () => {
    status.hidden = true;
    unavailable.hidden = false;
  };
  const moduleUrl = attempt => {
    const value = hostModuleMarker.content.trim();
    if (!value.startsWith("/static/") || value.startsWith("//") || /[?#\\]/.test(value))
      throw new TypeError("invalid-account-host-module");
    const url = new URL(value, location.href);
    if (url.origin !== location.origin || url.pathname !== value)
      throw new TypeError("invalid-account-host-module");
    // A failed module fetch is cached by URL for the lifetime of the document.
    // Retry a failed load under a fresh same-origin URL, but retain a successful
    // import promise so the module is evaluated once and start() is not duplicated.
    if (attempt > 0) url.searchParams.set("mesh-account-retry", String(attempt));
    return url.href;
  };
  const loadHostModule = () => {
    if (!hostModule) {
      const pending = import(moduleUrl(moduleAttempt++));
      hostModule = pending.catch(error => { hostModule = undefined; throw error; });
    }
    return hostModule;
  };
  const startHostModule = () => {
    if (hostStart) return hostStart;
    let active = true;
    hostStart = (async () => {
      try {
        const module = await loadHostModule();
        if (typeof module.start !== "function") throw new TypeError("account-host-module-start");
        await module.start({MeshUI, dispatchReady: () => {
          if (!active) return;
          status.dataset.state = "connected";
          status.textContent = document.getElementById("transport-status-connected").textContent;
          status.hidden = false;
          unavailable.hidden = true;
        }});
        if (active) unavailable.hidden = true;
      } catch {
        active = false;
        hostStart = undefined;
        showUnavailable();
      }
    })();
    return hostStart;
  };
  for (const entry of document.querySelectorAll('#btn-account, [data-mobile-action="btn-account"]'))
    entry.addEventListener("click", () => { void startHostModule(); });
}
