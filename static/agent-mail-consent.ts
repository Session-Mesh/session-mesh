// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The owner approval prompts: the gate that picks which pending request to ask about, and the
// single dialog that asks. Generic over the request's validator and the answers that decide it;
// the agent-message prompt is one instance, forge watch requests (forge-watch-request.ts) another.
// Bundled into pane-actions.js, so it adds no served file.

/** A pending request as the gate needs it: an id, the only thing a decision names. */
export type ConsentRequest = Readonly<{ id: string }>;

/** What a prompt ended with: an answer that decides, "later", or no answer to act on.
 * "withdrawn": the request left the pending list while it was shown. "overtaken": it was
 * answered here, but left the pending list before the dialog finished closing. */
export type ConsentChoice<Decision extends string> = Decision | "later" | "withdrawn" | "overtaken" | null;

/** What the next prompt of a run says about the one before it. */
export type ConsentNotice = "withdrawn" | "answeredElsewhere" | null;

export type ConsentGatePorts<Request extends ConsentRequest, Decision extends string> = Readonly<{
  choose: (request: Request, notice: ConsentNotice) => Promise<ConsentChoice<Decision>>;
  decide: (id: string, decision: Decision, request: Request) => Promise<"settled" | "stale" | "retry">;
  withdraw?: (id: string) => void | Promise<void>;
  answeredElsewhere?: () => void;
  canChoose?: (id: string) => boolean;
  now?: () => number;
  deferMs?: number;
}>;

export type AgentMailConsentRequest = Readonly<{
  id: string;
  message_id: string;
  state: "pending";
  source: Readonly<{ id: string; created: number; agent: string }>;
  target: Readonly<{ id: string; created: number; agent: string }>;
}>;

export type AgentMailConsentDecision = "no" | "yes" | "always";
export type AgentMailConsentChoice = ConsentChoice<AgentMailConsentDecision>;
export type AgentMailConsentNotice = ConsentNotice;
export type AgentMailConsentGatePorts = ConsentGatePorts<AgentMailConsentRequest, AgentMailConsentDecision>;

type GateState<Request extends ConsentRequest> = {
  readonly valid: (value: unknown) => value is Request;
  readonly handled: Set<string>;
  readonly deferredUntil: Map<string, number>;
  readonly now: () => number;
  readonly deferMs: number;
  latest: readonly unknown[];
  shown: string | null;
  closing: Promise<void> | null;
  running: boolean;
};

type Step = Readonly<{ stop: boolean; notice: ConsentNotice }>;
const NEXT: Step = { stop: false, notice: null };

export function validAgentMailConsentRequest(value: unknown): value is AgentMailConsentRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Partial<AgentMailConsentRequest>;
  return typeof request.id === "string" && request.id.length > 0
    && typeof request.message_id === "string" && request.message_id.length > 0
    && request.state === "pending" && !!request.source && !!request.target
    && typeof request.source.id === "string" && typeof request.target.id === "string"
    && typeof request.source.created === "number" && Number.isFinite(request.source.created)
    && typeof request.target.created === "number" && Number.isFinite(request.target.created);
}

function nextRequest<Request extends ConsentRequest, Decision extends string>(state: GateState<Request>,
  skip: ReadonlySet<string>, ports: ConsentGatePorts<Request, Decision>): Request | undefined {
  for (const value of state.latest) {
    if (!state.valid(value) || state.handled.has(value.id) || skip.has(value.id)) continue;
    if (ports.canChoose && !ports.canChoose(value.id)) continue;
    const deferred = state.deferredUntil.get(value.id);
    if (deferred === undefined || state.now() >= deferred) return value;
  }
  return undefined;
}

/** Wait until a withdrawn prompt has finished closing; true when the prompt was withdrawn.
 * The next prompt never opens before that. */
async function finishClosing<Request extends ConsentRequest>(state: GateState<Request>): Promise<boolean> {
  const closed = state.closing;
  if (closed === null) return false;
  state.closing = null;
  await closed;
  return true;
}

/** A prompt that ended without an answer to act on. A withdrawn prompt is asked again only if a
 * later list has it pending, never again in the same run. */
function setAside<Request extends ConsentRequest, Decision extends string>(state: GateState<Request>,
  request: Request, skip: Set<string>, decision: ConsentChoice<Decision>,
  ports: ConsentGatePorts<Request, Decision>): Step {
  state.handled.delete(request.id);
  skip.add(request.id);
  if (decision === null) return { stop: true, notice: null };
  if (decision === "overtaken") {
    ports.answeredElsewhere?.();
    return { stop: false, notice: "answeredElsewhere" };
  }
  return { stop: false, notice: decision === "withdrawn" ? "withdrawn" : null };
}

/** Show one prompt and act on its answer. */
async function ask<Request extends ConsentRequest, Decision extends string>(state: GateState<Request>,
  ports: ConsentGatePorts<Request, Decision>, request: Request,
  skip: Set<string>, notice: ConsentNotice): Promise<Step> {
  state.deferredUntil.delete(request.id);
  state.handled.add(request.id);
  state.shown = request.id;
  let decision: ConsentChoice<Decision>;
  try { decision = await ports.choose(request, notice); } finally { state.shown = null; }
  const withdrawn = await finishClosing(state);
  if (decision === null || decision === "withdrawn" || decision === "overtaken" || (withdrawn && decision === "later")) {
    return setAside(state, request, skip, decision, ports);
  }
  // Closing or deferring the Mesh dialog is not a refusal.  In particular, mobile browsers may
  // dismiss a dialog while the PWA is backgrounded; only an explicit "no" may destroy a message.
  if (decision === "later") {
    state.deferredUntil.set(request.id, state.now() + state.deferMs);
    state.handled.delete(request.id);
    return NEXT;
  }
  const outcome = await ports.decide(request.id, decision, request);
  if (outcome === "retry") { state.handled.delete(request.id); skip.add(request.id); }
  if (outcome !== "stale") return NEXT;
  ports.answeredElsewhere?.();
  return { stop: false, notice: "answeredElsewhere" };
}

/** The only loop that opens prompts; it reads the newest list before each one. */
async function run<Request extends ConsentRequest, Decision extends string>(state: GateState<Request>,
  ports: ConsentGatePorts<Request, Decision>): Promise<void> {
  state.running = true;
  const skip = new Set<string>();
  let notice: ConsentNotice = null;
  try {
    for (let request = nextRequest(state, skip, ports); request !== undefined; request = nextRequest(state, skip, ports)) {
      const step: Step = await ask(state, ports, request, skip, notice);
      if (step.stop) return;
      notice = step.notice;
    }
  } finally { state.running = false; }
}

/** The gate over requests that `valid` accepts; a value it rejects is never asked about.
 *
 * Every viewer of the mesh is asked. The server keeps the first answer; a
 * request that leaves the pending list while this viewer still shows it was
 * answered elsewhere, so `withdraw` closes the prompt and `choose` then
 * resolves "withdrawn". An answer the server no longer accepts ("stale"), or
 * one overtaken by such a list ("overtaken"), is reported through
 * `answeredElsewhere`. The next prompt of the same run receives a notice
 * saying what became of the previous one.
 *
 * One run at a time opens prompts. A `consider` call during a run only
 * records the newest list and withdraws the open prompt if that list no
 * longer holds it; the run picks its next request from the newest list, and
 * waits for a withdrawn prompt to finish closing before opening another. */
export function createConsentGate<Request extends ConsentRequest, Decision extends string>(
  valid: (value: unknown) => value is Request, ports: ConsentGatePorts<Request, Decision>) {
  const state: GateState<Request> = {
    valid, handled: new Set(), deferredUntil: new Map(), now: ports.now ?? Date.now,
    deferMs: Math.max(1, ports.deferMs ?? 60_000), latest: [], shown: null, closing: null, running: false,
  };
  const pending = (id: string) => state.latest.some((value) => valid(value) && value.id === id);
  return {
    reconsider(id: string): Promise<void> {
      state.deferredUntil.delete(id);
      return state.running ? Promise.resolve() : run(state, ports);
    },
    consider(values: unknown): Promise<void> {
      if (!Array.isArray(values)) return Promise.resolve();
      state.latest = values;
      if (state.shown !== null && state.closing === null && !pending(state.shown)) {
        state.closing = Promise.resolve(ports.withdraw?.(state.shown)).then(() => undefined, () => undefined);
      }
      return state.running ? Promise.resolve() : run(state, ports);
    },
  };
}

/** Ask about peer metadata only; message text stays behind the server gate. */
export function createAgentMailConsentGate(ports: AgentMailConsentGatePorts) {
  return createConsentGate(validAgentMailConsentRequest, ports);
}

export type ConsentDialog = Pick<HTMLDialogElement,
  "open" | "returnValue" | "showModal" | "close" | "addEventListener" | "removeEventListener">;

export type ConsentPromptPorts<Request extends ConsentRequest> = Readonly<{
  blocked: () => boolean;
  describe: (request: Request) => void;
  /** Set the dialog's status line; called once the dialog is open, with null to clear it. */
  notice?: (notice: ConsentNotice) => void;
  withdrawn?: () => void;
}>;

export type AgentMailConsentPromptPorts = ConsentPromptPorts<AgentMailConsentRequest>;

/** The single approval dialog behind the gate's `choose` and `withdraw` ports. Its buttons'
 * values are `decisions` and "later"; any other close (Escape included) reads as "later".
 *
 * A browser fires a dialog's `close` event in a later task. `withdraw`
 * therefore settles the open prompt itself, and a `close` event that arrives
 * when no prompt is current, or after the dialog was opened again, is ignored.
 * The promise `withdraw` returns resolves once that `close` event has fired.
 * A `withdraw` that finds the dialog already closed on an explicit answer
 * settles the prompt as "overtaken". */
export function createConsentPrompt<Request extends ConsentRequest, Decision extends string>(
  decisions: readonly Decision[], dialog: ConsentDialog, ports: ConsentPromptPorts<Request>) {
  type Current = { id: string; resolve: (choice: ConsentChoice<Decision>) => void } | null;
  const answerOf = (value: string): Decision | "later" =>
    (decisions as readonly string[]).includes(value) ? value as Decision : "later";
  let current: Current = null;
  dialog.addEventListener("close", () => {
    const prompt = current;
    if (prompt === null || dialog.open) return;
    current = null;
    prompt.resolve(answerOf(dialog.returnValue));
  });
  const open = (request: Request, notice: ConsentNotice,
    resolve: (choice: ConsentChoice<Decision>) => void): void => {
    if (current !== null || ports.blocked()) { resolve(null); return; }
    ports.describe(request);
    dialog.returnValue = "later";
    current = { id: request.id, resolve };
    try { dialog.showModal(); } catch { current = null; resolve(null); return; }
    ports.notice?.(notice);
  };
  const withdraw = (id: string): Promise<void> => {
    if (current === null || current.id !== id) return Promise.resolve();
    const prompt = current;
    current = null;
    if (!dialog.open) {
      prompt.resolve(answerOf(dialog.returnValue) === "later" ? "withdrawn" : "overtaken");
      return Promise.resolve();
    }
    prompt.resolve("withdrawn");
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => { ports.withdrawn?.(); resolve(); }, { once: true });
      dialog.close("withdrawn");
    });
  };
  return {
    choose: (request: Request, notice: ConsentNotice = null): Promise<ConsentChoice<Decision>> =>
      new Promise((resolve) => open(request, notice, resolve)),
    withdraw,
  };
}

const AGENT_MAIL_DECISIONS: readonly AgentMailConsentDecision[] = ["no", "yes", "always"];

export function createAgentMailConsentPrompt(dialog: ConsentDialog, ports: AgentMailConsentPromptPorts) {
  return createConsentPrompt(AGENT_MAIL_DECISIONS, dialog, ports);
}
