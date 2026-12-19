// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type { SessionRequestAsk, Translator } from "./pane-actions.ts";

/** Global entry point for the session request gate, independent of the Sessions view. */
export function createPendingSessionRequests(elements: Readonly<{
  trigger: HTMLButtonElement;
  count: HTMLElement;
  dialog: HTMLDialogElement;
  list: HTMLElement;
  status: HTMLElement;
}>, ports: Readonly<{
  read: () => readonly SessionRequestAsk[];
  refresh: () => Promise<boolean>;
  resume: (id: string) => Promise<void>;
  translate: Translator;
  restoreFocus?: () => void;
}>) {
  const { trigger, count, dialog, list, status } = elements;
  let busy = false;
  let opening = false;
  let turn = 0;
  let lastRows: string | null = null;
  const restoreFocus = () => {
    if (!trigger.hidden && trigger.getClientRects().length && !trigger.closest("[inert]"))
      trigger.focus({ preventScroll: true });
    else ports.restoreFocus?.();
  };
  const sync = () => {
    const requests = ports.read();
    count.textContent = String(requests.length);
    trigger.hidden = requests.length === 0;
    trigger.setAttribute("aria-label", ports.translate("paneActions.sessionRequest.pending.count", { count: requests.length }));
    if (!dialog.open) return;
    const signature = JSON.stringify(requests);
    if (signature === lastRows) return;
    lastRows = signature;
    const focused = dialog.ownerDocument.activeElement?.closest<HTMLButtonElement>("[data-pending-request]");
    const rows = requests.map(({ id, description }) => {
      const row = list.ownerDocument.createElement("li");
      const button = list.ownerDocument.createElement("button");
      button.type = "button";
      button.className = "btn";
      button.dataset.pendingRequest = id;
      button.textContent = description;
      button.addEventListener("click", () => { void select(id); });
      row.append(button);
      return row;
    });
    list.replaceChildren(...rows);
    if (focused && !busy) {
      const target = rows.map(row => row.firstElementChild as HTMLButtonElement)
        .find(button => button.dataset.pendingRequest === focused.dataset.pendingRequest);
      (target ?? dialog.querySelector<HTMLElement>("[value=close]"))?.focus({ preventScroll: true });
    }
    if (!busy) status.textContent = requests.length ? "" : ports.translate("paneActions.sessionRequest.pending.empty");
  };
  const select = async (id: string) => {
    if (busy) return;
    busy = true;
    const activeTurn = ++turn;
    status.textContent = ports.translate("paneActions.sessionRequest.pending.checking");
    let refreshed = false;
    try { refreshed = await ports.refresh(); } catch { /* report the failed refresh in the dialog */ }
    if (activeTurn !== turn || !dialog.open) return;
    busy = false;
    if (!refreshed || !ports.read().some(request => request.id === id)) {
      status.textContent = ports.translate(refreshed
        ? "paneActions.sessionRequest.pending.gone"
        : "paneActions.sessionRequest.pending.unavailable");
      // The selected row may have been removed during the refresh.
      if (!list.contains(dialog.ownerDocument.activeElement))
        dialog.querySelector<HTMLElement>("[value=close]")?.focus({ preventScroll: true });
      return;
    }
    opening = true;
    dialog.close();
    restoreFocus();
    try { await ports.resume(id); } finally {
      opening = false;
      const currentFocus = dialog.ownerDocument.activeElement;
      if (!dialog.ownerDocument.querySelector("dialog:modal") &&
          (currentFocus === dialog.ownerDocument.body || currentFocus === trigger && trigger.hidden))
        restoreFocus();
    }
  };
  trigger.addEventListener("click", () => {
    if (trigger.hidden || dialog.open || dialog.ownerDocument.querySelector("dialog:modal")) return;
    lastRows = null;
    dialog.showModal();
    sync();
  });
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    ++turn;
    busy = false;
    if (!opening && !dialog.ownerDocument.querySelector("dialog:modal")) restoreFocus();
  });
  return { sync };
}
