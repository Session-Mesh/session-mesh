// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner's "Local clients" panel of the local session extension (docs/local-extension.md): the
// pairing requests waiting for an answer, the paired clients, and what each may read of which
// session. Bundled into pane-actions.js, so it adds no served file.
//
// The page only reads GET /api/local-clients and answers through the existing cookie-only owner
// routes; the app supplies those requests as ports. A client's label and the requesting process
// are written by the client: they reach the DOM through `textContent` only, with invisible and
// reordering characters made visible.

import { inertText } from "./mailbox-panel.ts";

export type LocalSession = Readonly<{ name: string; created: number }>;
export type LocalRight = "list" | "output" | "replay";
export type LocalPending = Readonly<{
  code: string; label: string; process: string | null; session: LocalSession | null; expires_in: number;
}>;
export type LocalGrant = Readonly<{ session: LocalSession; rights: readonly LocalRight[] }>;
export type LocalClient = Readonly<{ client_id: string; label: string; paired_at: number; grants: readonly LocalGrant[] }>;
export type LocalObserved = Readonly<{ session: LocalSession; clients: number }>;
export type LocalClientsState =
  | Readonly<{ enabled: false }>
  | Readonly<{ enabled: true; pending: readonly LocalPending[]; observed: readonly LocalObserved[]; clients: readonly LocalClient[] }>;
export type LocalOutcome = "ok" | "gone" | "error";
export type LocalTranslate = (key: string, params?: Record<string, string | number>) => string;

const RIGHTS: readonly LocalRight[] = ["list", "output", "replay"];
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function sessionOf(value: unknown): LocalSession | null {
  const item = record(value);
  return item && typeof item.name === "string" && item.name && finite(item.created)
    ? { name: item.name, created: item.created } : null;
}

function listOf<T>(value: unknown, parse: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const parsed = value.map(parse);
  return parsed.every((item): item is T => item !== null) ? parsed : null;
}

function pendingOf(value: unknown): LocalPending | null {
  const item = record(value);
  if (!item || typeof item.code !== "string" || !item.code || typeof item.label !== "string"
    || !(item.process === null || typeof item.process === "string") || !finite(item.expires_in)) return null;
  const session = item.session === null ? null : sessionOf(item.session);
  if (item.session !== null && session === null) return null;
  return { code: item.code, label: item.label, process: item.process, session, expires_in: item.expires_in };
}

function grantOf(value: unknown): LocalGrant | null {
  const item = record(value);
  const session = sessionOf(item?.session);
  const rights = listOf(item?.rights, (r) => RIGHTS.includes(r as LocalRight) ? r as LocalRight : null);
  return session && rights ? { session, rights } : null;
}

function clientOf(value: unknown): LocalClient | null {
  const item = record(value);
  const grants = listOf(item?.grants, grantOf);
  if (!item || typeof item.client_id !== "string" || !item.client_id || typeof item.label !== "string"
    || !finite(item.paired_at) || !grants) return null;
  return { client_id: item.client_id, label: item.label, paired_at: item.paired_at, grants };
}

function observedOf(value: unknown): LocalObserved | null {
  const item = record(value);
  const session = sessionOf(item?.session);
  return session && finite(item?.clients) && (item.clients as number) > 0
    ? { session, clients: item.clients as number } : null;
}

/** The answer of GET /api/local-clients with the exact shape, or null: a malformed answer is never shown. */
export function parseLocalClients(value: unknown): LocalClientsState | null {
  const item = record(value);
  if (!item) return null;
  if (item.enabled === false) return { enabled: false };
  if (item.enabled !== true) return null;
  const pending = listOf(item.pending, pendingOf), clients = listOf(item.clients, clientOf);
  const observed = listOf(item.observed, observedOf);
  return pending && clients && observed ? { enabled: true, pending, observed, clients } : null;
}

const sameSession = (a: LocalSession, name: string, created: number): boolean =>
  a.name === name && a.created === created;

/** How many local clients read this incarnation now (0 when the extension is off). */
export function localReaders(state: LocalClientsState | null, name: string, created: number): number {
  if (!state || !state.enabled) return 0;
  return state.observed.find((o) => sameSession(o.session, name, created))?.clients ?? 0;
}

export type RightsChoice = Readonly<{ list: boolean; output: boolean; replay: boolean }>;

/**
 * The choice after one box changed: history needs output, output needs the listing. Ticking a
 * right ticks what it needs; clearing one clears what needs it.
 */
export function cascadeRights(choice: RightsChoice, changed: LocalRight, checked: boolean): RightsChoice {
  let { list, output, replay } = choice;
  if (changed === "list") list = checked;
  if (changed === "output") output = checked;
  if (changed === "replay") replay = checked;
  if (checked) {
    if (replay) output = true;
    if (output) list = true;
  } else {
    if (!list) output = false;
    if (!output) replay = false;
  }
  return { list, output, replay };
}

/** The rights a choice sends, in the contract's order; [] removes the grant. */
export function rightsOf(choice: RightsChoice): LocalRight[] {
  const output = choice.output || choice.replay;
  const fixed: RightsChoice = { list: choice.list || output, output, replay: choice.replay };
  return RIGHTS.filter((right) => fixed[right]);
}

export type LocalLiveSession = Readonly<{ name: string; created: number; label: string }>;

export interface LocalClientsPorts {
  readonly t: LocalTranslate;
  readonly locale: () => string;
  /** The live sessions the owner may grant, as the page lists them. */
  readonly sessions: () => readonly LocalLiveSession[];
  readonly decide: (code: string, approve: boolean) => Promise<LocalOutcome>;
  readonly grant: (clientId: string, session: LocalSession, rights: readonly LocalRight[]) => Promise<LocalOutcome>;
  readonly unpair: (clientId: string) => Promise<LocalOutcome>;
  /** Read the state again now (after an answer). */
  readonly reload: () => void;
}

export interface LocalClientsElements {
  readonly dialog: HTMLDialogElement;
  readonly body: HTMLElement;
  readonly status: HTMLElement;
}

type Form = { key: string; list: boolean; output: boolean; replay: boolean; touched: boolean };

const keyOf = (s: LocalSession): string => `${s.name}\u0000${s.created}`;

class LocalClientsPanel {
  private state: LocalClientsState | null = null;
  private drawn = "";
  private readonly forms = new Map<string, Form>();
  private readonly busy = new Set<string>();
  private readonly countdowns: { node: HTMLElement; deadline: number; code: string }[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly elements: LocalClientsElements;
  private readonly ports: LocalClientsPorts;

  constructor(elements: LocalClientsElements, ports: LocalClientsPorts) {
    this.elements = elements;
    this.ports = ports;
    elements.dialog.addEventListener("close", () => this.stopTimer());
  }

  get isOpen(): boolean { return this.elements.dialog.open; }

  open(): void {
    if (!this.elements.dialog.open) this.elements.dialog.showModal();
    this.drawn = "";
    this.render();
    this.startTimer();
    this.ports.reload();
  }

  update(state: LocalClientsState | null): void {
    this.state = state;
    if (!this.elements.dialog.open) return;
    if (!state || !state.enabled) { this.elements.dialog.close(); return; }
    this.render();
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Count the waiting requests down between two reads of the state. */
  private tick(): void {
    const now = Date.now();
    for (const entry of this.countdowns) {
      const left = Math.max(0, Math.ceil((entry.deadline - now) / 1000));
      entry.node.textContent = left > 0 ? this.ports.t("localClients.expiresIn", { n: left })
        : this.ports.t("localClients.expired");
      if (left === 0) {
        const item = entry.node.closest("li");
        for (const button of item?.querySelectorAll("button") ?? []) button.disabled = true;
      }
    }
  }

  private say(text: string): void { this.elements.status.textContent = text; }

  private act(key: string, run: () => Promise<LocalOutcome>, gone: string, done: string): void {
    if (this.busy.has(key)) return;
    this.busy.add(key);
    this.say("");
    void run().then((outcome) => {
      this.say(outcome === "ok" ? done : outcome === "gone" ? gone : this.ports.t("localClients.failed"));
    }, () => this.say(this.ports.t("localClients.failed"))).finally(() => {
      this.busy.delete(key);
      this.drawn = "";
      this.ports.reload();
    });
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
    const node = this.elements.body.ownerDocument.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  private button(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const node = this.el("button", `btn sm ${className}`, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  private sessionText(session: LocalSession): string {
    const live = this.ports.sessions().find((s) => sameSession(s, session.name, session.created));
    const started = new Date(session.created * 1000).toLocaleTimeString(this.ports.locale(),
      { hour: "2-digit", minute: "2-digit" });
    return this.ports.t("localClients.sessionStarted", { session: inertText(live?.label ?? session.name), time: started });
  }

  private render(): void {
    const state = this.state;
    if (!state || !state.enabled) return;
    const live = this.ports.sessions();
    // Redrawn only when something but the countdowns changed: a choice being made is kept.
    const signature = JSON.stringify([state.pending.map((p) => ({ ...p, expires_in: 0 })), state.clients,
      live.map((s) => [s.name, s.created, s.label]), this.ports.locale()]);
    const deadlines = new Map(state.pending.map((p) => [p.code, Date.now() + p.expires_in * 1000]));
    if (signature === this.drawn) {
      for (const entry of this.countdowns) entry.deadline = deadlines.get(entry.code) ?? entry.deadline;
      this.tick();
      return;
    }
    this.drawn = signature;
    const t = this.ports.t;
    const body = this.elements.body;
    const focusedKey = (body.ownerDocument.activeElement as HTMLElement | null)?.dataset?.focusKey;
    body.replaceChildren();
    this.countdowns.length = 0;

    body.append(this.el("h3", "mailbox-heading", t("localClients.pendingTitle")));
    if (state.pending.length === 0) body.append(this.el("p", "mute", t("localClients.noPending")));
    else {
      const list = this.el("ul", "mailbox-list");
      for (const p of state.pending) {
        const item = this.el("li", "mailbox-request local-pending");
        item.dataset.code = p.code;
        // The label is free text chosen by the program: shown quoted, on its own line, under a caption
        // saying so, never in the same element as what the server derived.
        const named = this.el("p", "local-label-line");
        named.append(this.el("span", "mailbox-meta local-label-caption", t("localClients.labelCaption")), " ",
          this.el("q", "local-label", inertText(p.label)));
        item.append(named);
        const code = this.el("p", "local-code");
        code.append(t("localClients.code") + " ", this.el("strong", "local-code-value", p.code));
        item.append(code);
        item.append(this.el("p", "local-code-check", t("localClients.pendingHint")));
        // The process and the session come from the requester's /proc ancestors: another program of
        // the same user can fake both (a reused PID, a renamed process), so they are a hint, not a fact.
        const from: string[] = [];
        if (p.session) from.push(t("localClients.probablyFrom", { session: this.sessionText(p.session) }));
        if (p.process) from.push(inertText(p.process));
        if (from.length) {
          const hint = this.el("p", "mailbox-meta local-hint");
          hint.append(this.el("span", "local-hint-tag", t("localClients.hintTag")), " ", from.join(" · "));
          item.append(hint);
        }
        const countdown = this.el("p", "mailbox-meta local-expires");
        this.countdowns.push({ node: countdown, deadline: deadlines.get(p.code) ?? Date.now(), code: p.code });
        item.append(countdown);
        const actions = this.el("div", "mailbox-actions");
        const approve = this.button(t("localClients.approve"), "primary", () =>
          this.act(`pair:${p.code}`, () => this.ports.decide(p.code, true), t("localClients.pendingGone"),
            t("localClients.approved", { label: inertText(p.label) })));
        approve.dataset.focusKey = `approve:${p.code}`;
        approve.setAttribute("aria-label", t("localClients.approveLabel", { label: inertText(p.label), code: p.code }));
        const refuse = this.button(t("localClients.refuse"), "", () =>
          this.act(`pair:${p.code}`, () => this.ports.decide(p.code, false), t("localClients.pendingGone"),
            t("localClients.refused", { label: inertText(p.label) })));
        refuse.dataset.focusKey = `refuse:${p.code}`;
        refuse.setAttribute("aria-label", t("localClients.refuseLabel", { label: inertText(p.label), code: p.code }));
        actions.append(refuse, approve);
        item.append(actions);
        list.append(item);
      }
      body.append(list);
    }

    body.append(this.el("h3", "mailbox-heading", t("localClients.clientsTitle")));
    if (state.clients.length === 0) body.append(this.el("p", "mute", t("localClients.noClients")));
    const clients = this.el("ul", "mailbox-list");
    for (const client of state.clients) clients.append(this.clientItem(client, live));
    if (state.clients.length) body.append(clients);
    for (const id of [...this.forms.keys()]) if (!state.clients.some((c) => c.client_id === id)) this.forms.delete(id);
    this.tick();
    if (focusedKey) body.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusedKey)}"]`)?.focus();
  }

  private clientItem(client: LocalClient, live: readonly LocalLiveSession[]): HTMLElement {
    const t = this.ports.t;
    const item = this.el("li", "mailbox-policy local-client");
    item.dataset.clientId = client.client_id;
    const head = this.el("div", "local-client-head");
    const label = inertText(client.label);
    head.append(this.el("strong", "local-label", label));
    head.append(this.el("span", "mailbox-meta", t("localClients.pairedAt", {
      date: new Date(client.paired_at * 1000).toLocaleString(this.ports.locale()) })));
    const unpair = this.button(t("localClients.unpair"), "danger local-unpair", () =>
      this.act(`unpair:${client.client_id}`, () => this.ports.unpair(client.client_id), t("localClients.clientGone"),
        t("localClients.unpaired", { label })));
    unpair.dataset.focusKey = `unpair:${client.client_id}`;
    unpair.setAttribute("aria-label", t("localClients.unpairLabel", { label }));
    head.append(unpair);
    item.append(head);

    if (client.grants.length === 0) item.append(this.el("p", "mailbox-meta", t("localClients.noGrants")));
    else {
      const grants = this.el("ul", "local-grants");
      for (const grant of client.grants) {
        const row = this.el("li", "local-grant");
        row.dataset.session = grant.session.name;
        row.dataset.created = String(grant.session.created);
        const text = this.sessionText(grant.session);
        row.append(this.el("span", "", `${text}: ${grant.rights.map((r) => t(`localClients.right.${r}`)).join(", ")}`));
        const remove = this.button(t("localClients.removeGrant"), "local-remove", () =>
          this.act(`grant:${client.client_id}`, () => this.ports.grant(client.client_id, grant.session, []),
            t("localClients.sessionGone"), t("localClients.removed", { session: text })));
        remove.dataset.focusKey = `remove:${client.client_id}:${keyOf(grant.session)}`;
        remove.setAttribute("aria-label", t("localClients.removeGrantLabel", { session: text, label }));
        row.append(remove);
        grants.append(row);
      }
      item.append(grants);
    }
    item.append(this.grantForm(client, live, label));
    return item;
  }

  private grantForm(client: LocalClient, live: readonly LocalLiveSession[], label: string): HTMLElement {
    const t = this.ports.t;
    const form = this.el("fieldset", "local-grant-form");
    form.append(this.el("legend", "", t("localClients.grantTitle", { label })));
    if (live.length === 0) {
      form.append(this.el("p", "mailbox-meta", t("localClients.noSessions")));
      return form;
    }
    const keys = live.map((s) => keyOf(s));
    let state = this.forms.get(client.client_id);
    if (!state || !keys.includes(state.key)) {
      state = { key: keys[0] ?? "", list: false, output: false, replay: false, touched: false };
      this.forms.set(client.client_id, state);
    }
    const form_ = state;
    const current = (key: string): RightsChoice => {
      const grant = client.grants.find((g) => keyOf(g.session) === key);
      const rights = grant?.rights ?? [];
      return { list: rights.includes("list"), output: rights.includes("output"), replay: rights.includes("replay") };
    };
    if (!form_.touched) Object.assign(form_, current(form_.key));

    const selectLabel = this.el("label", "local-session-pick");
    selectLabel.append(this.el("span", "", t("localClients.session")));
    const select = this.el("select", "btn local-session-select");
    select.dataset.focusKey = `select:${client.client_id}`;
    for (const s of live) {
      const option = this.el("option", "", this.sessionText(s));
      option.value = keyOf(s);
      select.append(option);
    }
    select.value = form_.key;
    selectLabel.append(select);
    form.append(selectLabel);

    const boxes = new Map<LocalRight, HTMLInputElement>();
    const history = this.el("p", "mailbox-meta local-history-note", t("localClients.historyNote"));
    const sync = (): void => {
      for (const [right, box] of boxes) box.checked = form_[right];
      history.hidden = !form_.replay;
    };
    const rights = this.el("div", "local-rights");
    for (const right of RIGHTS) {
      const wrap = this.el("label", "local-right");
      const box = this.el("input");
      box.type = "checkbox";
      box.dataset.right = right;
      box.dataset.focusKey = `right:${client.client_id}:${right}`;
      box.addEventListener("change", () => {
        Object.assign(form_, cascadeRights(form_, right, box.checked));
        form_.touched = true;
        sync();
      });
      boxes.set(right, box);
      wrap.append(box, " ", t(`localClients.rightChoice.${right}`));
      rights.append(wrap);
    }
    form.append(rights, history);
    select.addEventListener("change", () => {
      form_.key = select.value;
      form_.touched = false;
      Object.assign(form_, current(form_.key));
      sync();
    });
    sync();
    const save = this.button(t("localClients.saveGrant"), "primary local-save", () => {
      const session = live.find((s) => keyOf(s) === form_.key);
      if (!session) return;
      const chosen = rightsOf(form_);
      const text = this.sessionText(session);
      form_.touched = false;
      this.act(`grant:${client.client_id}`,
        () => this.ports.grant(client.client_id, { name: session.name, created: session.created }, chosen),
        t("localClients.sessionGone"),
        chosen.length ? t("localClients.granted", { session: text, label }) : t("localClients.removed", { session: text }));
    });
    save.dataset.focusKey = `save:${client.client_id}`;
    const actions = this.el("div", "mailbox-actions");
    actions.append(save);
    form.append(actions);
    return form;
  }
}

export type LocalClientsPanelController = Readonly<{
  open: () => void;
  update: (state: LocalClientsState | null) => void;
  readonly isOpen: boolean;
}>;

export function createLocalClientsPanel(elements: LocalClientsElements, ports: LocalClientsPorts): LocalClientsPanelController {
  const panel = new LocalClientsPanel(elements, ports);
  return {
    open: () => panel.open(),
    update: (state) => panel.update(state),
    get isOpen() { return panel.isOpen; },
  };
}
