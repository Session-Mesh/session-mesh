// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Forge watch requests waiting for the owner (the listing's `forgeWatchRequests`): which entries
// the page may ask about, and what the approval dialog says. The gate and the dialog are the
// generic ones of agent-mail-consent.ts, with the answers "no" and "yes". Bundled into
// pane-actions.js, so it adds no served file.

import {
  createConsentGate, createConsentPrompt,
  type ConsentChoice, type ConsentDialog, type ConsentGatePorts, type ConsentPromptPorts,
} from "./agent-mail-consent.ts";

export type ForgeWatchRequest = Readonly<{
  id: string;
  state: "pending";
  recipient: Readonly<{ id: string; created: number; agent: string }>;
  request: string;
  host: string;
  account?: string;
  repository: string;
  number: number;
  created: number;
}>;

export type ForgeWatchDecision = "no" | "yes";
export type ForgeWatchRequestChoice = ConsentChoice<ForgeWatchDecision>;
export type ForgeWatchRequestGatePorts = ConsentGatePorts<ForgeWatchRequest, ForgeWatchDecision>;
export type ForgeWatchRequestPromptPorts = ConsentPromptPorts<ForgeWatchRequest>;

/** A request or grant id as mesh-web writes it (Mesh_forge_watch_api.valid_grant_id): 32 lowercase
 * hex digits. The decision and revoke routes take nothing else. */
export function validForgeWatchId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}
export function validForgeWatchAccount(value: unknown): value is string {
  return typeof value === "string" && value !== "default" && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}
const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit;
const stamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A `forgeWatchRequests` entry as the contract states it; anything else is never asked about. */
export function validForgeWatchRequest(value: unknown): value is ForgeWatchRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Partial<Record<keyof ForgeWatchRequest, unknown>>;
  const recipient = request.recipient as Partial<Record<"id" | "created" | "agent", unknown>> | null | undefined;
  return validForgeWatchId(request.id) && request.state === "pending"
    && !!recipient && typeof recipient === "object" && !Array.isArray(recipient)
    && text(recipient.id, 256) && stamp(recipient.created) && typeof recipient.agent === "string"
    && text(request.request, 2048) && text(request.host, 253) && text(request.repository, 1024)
    && typeof request.number === "number" && Number.isSafeInteger(request.number) && request.number > 0
    && stamp(request.created)
    && (request.account === undefined || validForgeWatchAccount(request.account));
}

type ListedSession = Readonly<{ name?: unknown; created?: unknown }>;

/** The requests whose recipient session (name and incarnation) is in the listing; the page never
 * asks about a session it does not show. A value that is not a list stays as it is: the gate
 * ignores it and keeps the list it had. */
export function listedForgeWatchRequests(values: unknown, sessions: readonly ListedSession[]): unknown {
  if (!Array.isArray(values)) return values;
  return values.filter((value) => validForgeWatchRequest(value)
    && sessions.some((session) => session.name === value.recipient.id && session.created === value.recipient.created));
}

export type ForgeWatchTranslate = (key: string, params?: Record<string, string | number>) => string;

/** The dialog's description: the session, `repository#number`, the host, and what the agent
 * receives once approved. */
export function describeForgeWatchRequest(request: ForgeWatchRequest, t: ForgeWatchTranslate): string {
  const ci = /\/(?:pipelines|actions\/runs)\/[0-9]+$/.test(request.request);
  const issue = /\/issues\/[0-9]+$/.test(request.request);
  const key = ci
    ? (request.account === undefined ? "forgeWatch.ciRequestDescription" : "forgeWatch.namedCiRequestDescription")
    : (request.account === undefined ? "forgeWatch.requestDescription" : "forgeWatch.namedRequestDescription");
  return t(key, {
    session: request.recipient.id, agent: request.recipient.agent,
    target: ci || issue ? request.request : `${request.repository}#${request.number}`, host: request.host,
    ...(request.account === undefined ? {} : {account: request.account}),
  });
}

export function createForgeWatchRequestGate(ports: ForgeWatchRequestGatePorts) {
  return createConsentGate(validForgeWatchRequest, ports);
}

const FORGE_WATCH_DECISIONS: readonly ForgeWatchDecision[] = ["no", "yes"];

export function createForgeWatchRequestPrompt(dialog: ConsentDialog, ports: ForgeWatchRequestPromptPorts) {
  return createConsentPrompt(FORGE_WATCH_DECISIONS, dialog, ports);
}
