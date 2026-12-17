// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ProjectHTTP} from "./project-host.ts";

export interface SessionReference {
  connector: string; id: string; kind: string; title: string;
  url: string | null; availability: "observed-present" | "pending-target" | "revoked";
}
export function parseSessionReferences(value: unknown): SessionReference[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as { references?: unknown }).references)) throw new Error("references");
  const rows = (value as { references: unknown[] }).references;
  if (rows.length > 128) throw new Error("bounds");
  const seen = new Set<string>();
  return rows.map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("reference");
    const r = raw as Record<string, unknown>;
    for (const [key, max] of [["connector",80],["id",256],["kind",80],["title",512]] as const) {
      if (typeof r[key] !== "string" || !r[key] || r[key].length > max || /[\x00-\x1f\x7f]/.test(r[key])) throw new Error("metadata");
    }
    if (!["observed-present","pending-target","revoked"].includes(String(r.availability))) throw new Error("availability");
    if (r.availability === "revoked") { if (r.url !== null) throw new Error("revoked"); }
    else {
      if (typeof r.url !== "string" || r.url.length > 8192 || /[\x00-\x20\\]/.test(r.url)) throw new Error("link");
      const url = new URL(r.url);
      if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","[::1]"].includes(url.hostname)))) throw new Error("scheme");
    }
    const key = JSON.stringify([r.connector,r.id]);
    if (seen.has(key)) throw new Error("duplicate"); seen.add(key);
    return r as unknown as SessionReference;
  });
}

export type SessionArtifactTarget = Readonly<{ name: string; created: number }>;

export function createSessionArtifactsPanel(ports: {
  host: HTMLElement;
  session: SessionArtifactTarget;
  current: () => boolean;
  translate: (key: string) => string;
  request: ProjectHTTP;
}) {
  const { host, session, request, translate: t } = ports;
  const doc = host.ownerDocument;
  const root = doc.createElement("section");
  root.className = "session-artifacts";
  root.setAttribute("aria-label", t("artifacts.title"));
  root.tabIndex = 0;
  const status = doc.createElement("p");
  status.setAttribute("role", "status");
  const hint = doc.createElement("p");
  hint.textContent = t("artifacts.observedHint");
  const list = doc.createElement("ul");
  root.append(hint, status, list);
  host.replaceChildren(root);

  let pending: AbortController | null = null;
  let stale = false;
  const cancel = () => {
    pending?.abort();
    pending = null;
  };
  const validate = () => {
    if (ports.current()) return true;
    stale = true;
    cancel();
    list.replaceChildren();
    status.textContent = t("artifacts.stale");
    return false;
  };

  const reload = async () => {
    cancel();
    if (!validate()) return;
    stale = false;
    list.replaceChildren();
    status.textContent = t("artifacts.loading");
    const controller = new AbortController();
    pending = controller;
    const query = new URLSearchParams({ session: session.name, created: String(session.created) });
    try {
      const response = await request(`/api/session-artifacts?${query}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("unavailable");
      const rows = parseSessionReferences(await response.json());
      if (pending !== controller || !validate()) return;
      status.textContent = rows.length ? "" : t("artifacts.empty");
      for (const reference of rows) {
        const row = doc.createElement("li");
        const text = doc.createElement("span");
        text.textContent = `${reference.title} — ${reference.connector} / ${reference.kind} — ${t(`artifacts.state.${reference.availability}`)}`;
        row.append(text);
        if (reference.url) {
          const link = doc.createElement("a");
          link.href = reference.url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.referrerPolicy = "no-referrer";
          link.textContent = t("artifacts.open");
          link.addEventListener("click", event => {
            if (!validate()) event.preventDefault();
          });
          row.append(" ", link);
        }
        list.append(row);
      }
    } catch {
      if (pending === controller && validate()) status.textContent = t("artifacts.unavailable");
    } finally {
      if (pending === controller) pending = null;
    }
  };

  return {
    root, reload,
    revalidate: () => { if (validate() && stale) void reload(); },
    dispose: () => { cancel(); root.remove(); },
  };
}
