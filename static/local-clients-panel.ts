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
export type ReadRight = "list" | "output" | "replay";
/** A right that acts on the session: typing into it (`input.send`), claiming its terminal size (`terminal.resize`). */
export type WriteRight = "input" | "resize";
export type LocalRight = ReadRight | WriteRight;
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

// The contract's order (docs/local-extension.md).
const READ_RIGHTS: readonly ReadRight[] = ["list", "output", "replay"];
const WRITE_RIGHTS: readonly WriteRight[] = ["input", "resize"];
const RIGHTS: readonly LocalRight[] = [...READ_RIGHTS, ...WRITE_RIGHTS];
export const isWriteRight = (right: LocalRight): right is WriteRight => (WRITE_RIGHTS as readonly string[]).includes(right);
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

export type RightsChoice = Readonly<Record<LocalRight, boolean>>;

/** The choice that holds exactly these rights. */
export function choiceOf(rights: readonly LocalRight[]): RightsChoice {
  return { list: rights.includes("list"), output: rights.includes("output"), replay: rights.includes("replay"),
    input: rights.includes("input"), resize: rights.includes("resize") };
}

/**
 * The choice after one box changed: history needs output, output needs the listing, typing and
 * resizing each need the listing only. Ticking a right ticks what it needs; clearing one clears
 * what needs it. Output and the write rights never imply each other.
 */
export function cascadeRights(choice: RightsChoice, changed: LocalRight, checked: boolean): RightsChoice {
  const next: Record<LocalRight, boolean> = { ...choice, [changed]: checked };
  if (checked) {
    if (next.replay) next.output = true;
    if (next.output || next.input || next.resize) next.list = true;
  } else {
    if (!next.list) next.output = next.input = next.resize = false;
    if (!next.output) next.replay = false;
  }
  return next;
}

/** The rights a choice sends, in the contract's order; [] removes the grant. */
export function rightsOf(choice: RightsChoice): LocalRight[] {
  const output = choice.output || choice.replay;
  const fixed: RightsChoice = { ...choice, output, list: choice.list || output || choice.input || choice.resize };
  return RIGHTS.filter((right) => fixed[right]);
}

/** A grant's rights without one write right: what its "Remove" action sends (never [] while a read right stays). */
export function withoutRight(rights: readonly LocalRight[], right: WriteRight): LocalRight[] {
  return RIGHTS.filter((r) => r !== right && rights.includes(r));
}

/** The write rights `after` adds to `before`: each needs the owner's separate confirmation. */
export function addedWriteRights(before: readonly LocalRight[], after: readonly LocalRight[]): WriteRight[] {
  return WRITE_RIGHTS.filter((r) => after.includes(r) && !before.includes(r));
}

function sameRights(left: readonly LocalRight[], right: readonly LocalRight[]): boolean {
  return RIGHTS.every((r) => left.includes(r) === right.includes(r));
}

export type LocalLiveSession = Readonly<{ name: string; created: number; label: string }>;

export interface LocalClientsPorts {
  readonly t: LocalTranslate;
  readonly locale: () => string;
  /** The live sessions the owner may grant, as the page lists them. */
  readonly sessions: () => readonly LocalLiveSession[];
  readonly decide: (code: string, approve: boolean) => Promise<LocalOutcome>;
  readonly grant: (clientId: string, session: LocalSession, rights: readonly LocalRight[],
    expectedRights: readonly LocalRight[]) => Promise<LocalOutcome>;
  readonly unpair: (clientId: string) => Promise<LocalOutcome>;
  /** Read the state again now (after an answer). */
  readonly reload: () => void;
}

export interface LocalClientsElements {
  readonly dialog: HTMLDialogElement;
  readonly body: HTMLElement;
  readonly status: HTMLElement;
}

// One client's grant form. A write right is ticked only through its confirmation step: `confirming`
// is the right whose step is shown, `confirmed` the write rights the owner confirmed for this session
// in this form. Both are dropped when the session changes, after a save and when the dialog closes.
type Form = {
  key: string;
  choice: RightsChoice;
  touched: boolean;
  confirming: WriteRight | null;
  confirmed: Set<WriteRight>;
  baseRights: readonly LocalRight[];
  stale: boolean;
};

let confirmIds = 0;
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
    elements.dialog.addEventListener("close", () => {
      this.stopTimer();
      // A choice not saved, a confirmation above all, never outlives the dialog.
      this.forms.clear();
      this.drawn = "";
    });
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
        const read = grant.rights.filter((r) => !isWriteRight(r));
        row.append(this.el("span", "local-read-rights", `${text}: ${read.map((r) => t(`localClients.right.${r}`)).join(", ")}`));
        const remove = this.button(t("localClients.removeGrant"), "local-remove", () =>
          this.act(`grant:${client.client_id}`, () => this.ports.grant(client.client_id, grant.session, [], grant.rights),
            t("localClients.sessionGone"), t("localClients.removed", { session: text })));
        remove.dataset.focusKey = `remove:${client.client_id}:${keyOf(grant.session)}`;
        remove.setAttribute("aria-label", t("localClients.removeGrantLabel", { session: text, label }));
        row.append(remove);
        // Each write right held is shown apart from what the client reads, with its own way to remove it.
        const writes = grant.rights.filter(isWriteRight);
        if (writes.length) {
          const list = this.el("ul", "local-write-active-list");
          for (const right of writes) {
            const active = this.el("li", "local-write-active");
            active.dataset.right = right;
            active.append(this.el("strong", "local-write-marker", t(`localClients.active.${right}`)));
            const drop = this.button(t(`localClients.removeWrite.${right}`), "local-remove-write", () =>
              this.act(`grant:${client.client_id}`,
                () => this.ports.grant(client.client_id, grant.session, withoutRight(grant.rights, right), grant.rights),
                t("localClients.sessionGone"), t(`localClients.writeRemoved.${right}`, { label, session: text })));
            drop.dataset.focusKey = `remove-${right}:${client.client_id}:${keyOf(grant.session)}`;
            drop.setAttribute("aria-label", t(`localClients.removeWriteLabel.${right}`, { label, session: text }));
            active.append(drop);
            list.append(active);
          }
          row.append(list);
        }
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
    const held = (key: string): readonly LocalRight[] => client.grants.find((g) => keyOf(g.session) === key)?.rights ?? [];
    let state = this.forms.get(client.client_id);
    if (!state || !keys.includes(state.key)) {
      state = {
        key: keys[0] ?? "", choice: choiceOf([]), touched: false, confirming: null,
        confirmed: new Set(), baseRights: [...held(keys[0] ?? "")], stale: false,
      };
      this.forms.set(client.client_id, state);
    }
    const form_ = state;
    // Untouched, the form shows what the client holds now, write rights included: saving a read
    // change keeps them without asking again.
    const reset = (): void => {
      form_.touched = false;
      form_.confirming = null;
      form_.confirmed.clear();
      form_.baseRights = [...held(form_.key)];
      form_.choice = choiceOf(form_.baseRights);
      form_.stale = false;
    };
    // A refresh can revoke an inherited write while the owner is editing other rights.
    // Clear that box visibly and keep any additions explicitly confirmed in this form.
    const reconcileWrites = (): boolean => {
      if (form_.stale) return false;
      if (!sameRights(form_.baseRights, held(form_.key))) {
        // The form's complete selection belongs to an older grant. Do not send
        // it with a fresh expected_rights value and silently replace an
        // intervening write grant. The owner reloads the current grant first.
        form_.stale = true;
        form_.confirming = null;
        form_.confirmed.clear();
        return false;
      }
      const added = addedWriteRights(held(form_.key), rightsOf(form_.choice));
      const unconfirmed = added.filter((right) => !form_.confirmed.has(right));
      for (const right of unconfirmed) form_.choice = cascadeRights(form_.choice, right, false);
      return unconfirmed.length > 0;
    };
    if (!form_.touched) reset();
    else reconcileWrites();
    const sessionNow = (): LocalLiveSession | undefined => live.find((s) => keyOf(s) === form_.key);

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
    const box = (right: LocalRight): HTMLLabelElement => {
      const wrap = this.el("label", "local-right");
      const input = this.el("input");
      input.type = "checkbox";
      input.dataset.right = right;
      input.dataset.focusKey = `right:${client.client_id}:${right}`;
      input.addEventListener("change", () => {
        if (!form_.touched) form_.baseRights = [...held(form_.key)];
        form_.touched = true;
        if (isWriteRight(right) && input.checked) {
          // Not ticked yet: the owner first confirms, in a step of its own, what the client may then do.
          form_.confirming = right;
          sync();
          cancel.focus();
          return;
        }
        form_.choice = cascadeRights(form_.choice, right, input.checked);
        for (const w of WRITE_RIGHTS) if (!form_.choice[w]) form_.confirmed.delete(w);
        sync();
      });
      boxes.set(right, input);
      wrap.append(input, " ", t(`localClients.rightChoice.${right}`));
      return wrap;
    };
    const rights = this.el("div", "local-rights");
    for (const right of READ_RIGHTS) rights.append(box(right));
    form.append(rights, history);

    // The write rights: a group of their own, off unless the owner confirms each one.
    const writeGroup = this.el("fieldset", "local-write-rights");
    writeGroup.append(this.el("legend", "", t("localClients.writeTitle")));
    const writeBoxes = this.el("div", "local-rights");
    for (const right of WRITE_RIGHTS) writeBoxes.append(box(right));
    writeGroup.append(writeBoxes);
    const confirmStep = this.el("div", "local-confirm");
    confirmStep.setAttribute("role", "group");
    const confirmTitle = this.el("strong", "local-confirm-title");
    confirmTitle.id = `local-confirm-title-${++confirmIds}`;
    const confirmText = this.el("p", "local-confirm-text");
    confirmText.id = `local-confirm-text-${confirmIds}`;
    confirmStep.setAttribute("aria-labelledby", confirmTitle.id);
    confirmStep.setAttribute("aria-describedby", confirmText.id);
    const answer = (yes: boolean): void => {
      const right = form_.confirming;
      if (!right) return;
      form_.confirming = null;
      if (yes) {
        form_.choice = cascadeRights(form_.choice, right, true);
        form_.confirmed.add(right);
      }
      sync();
      boxes.get(right)?.focus();
    };
    const confirm = this.button(t("localClients.confirmWrite"), "primary local-confirm-yes", () => answer(true));
    confirm.dataset.focusKey = `confirm:${client.client_id}`;
    const cancel = this.button(t("localClients.cancelWrite"), "local-confirm-no", () => answer(false));
    cancel.dataset.focusKey = `cancel:${client.client_id}`;
    confirmStep.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      // Escape answers the step, not the whole dialog.
      event.preventDefault();
      event.stopPropagation();
      answer(false);
    });
    const confirmActions = this.el("div", "mailbox-actions");
    confirmActions.append(cancel, confirm);
    confirmStep.append(confirmTitle, confirmText, confirmActions);
    writeGroup.append(confirmStep);
    form.append(writeGroup);
    const changed = this.el("div", "local-grant-conflict");
    changed.setAttribute("role", "alert");
    changed.append(this.el("p", "", t("localClients.grantChanged")));
    const reload = this.button(t("localClients.grantReload"), "local-grant-reload", () => {
      reset();
      sync();
    });
    changed.append(reload);
    form.append(changed);

    const save = this.button(t("localClients.saveGrant"), "primary local-save", () => {
      const session = sessionNow();
      if (!session || form_.confirming || form_.stale) return;
      if (reconcileWrites()) {
        sync();
        return;
      }
      const before = held(form_.key);
      const chosen = rightsOf(form_.choice);
      const text = this.sessionText(session);
      reset();
      this.act(`grant:${client.client_id}`,
        () => this.ports.grant(client.client_id, { name: session.name, created: session.created }, chosen, before),
        t("localClients.sessionGone"),
        !chosen.length ? t("localClients.removed", { session: text })
          : chosen.some(isWriteRight) ? t("localClients.grantedWrite", { session: text, label })
          : t("localClients.granted", { session: text, label }));
    });
    save.dataset.focusKey = `save:${client.client_id}`;

    const sync = (): void => {
      for (const [right, input] of boxes) {
        input.checked = form_.choice[right];
        input.disabled = form_.stale;
      }
      history.hidden = !form_.choice.replay;
      const right = form_.confirming;
      confirmStep.hidden = right === null;
      changed.hidden = !form_.stale;
      save.disabled = right !== null || form_.stale;
      if (right) {
        const session = sessionNow();
        confirmTitle.textContent = t(`localClients.confirmTitle.${right}`);
        confirmText.textContent = t(`localClients.confirm.${right}`,
          { label, session: session ? this.sessionText(session) : "" });
      }
    };
    select.addEventListener("change", () => {
      form_.key = select.value;
      reset();
      sync();
    });
    sync();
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
