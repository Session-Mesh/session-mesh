// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {ProjectHTTP} from "./project-host.ts";

export interface SessionReference {
  connector: string; id: string; kind: string; title: string;
  url: string | null; availability: "observed-present" | "pending-target" | "revoked";
  link_kind?: "note";
  shares?: SessionReference[];
}
export function parseSessionReferences(value: unknown): SessionReference[] {
  if (!value || typeof value !== "object" || !Array.isArray((value as { references?: unknown }).references)) throw new Error("references");
  const rows = (value as { references: unknown[] }).references;
  const seen = new Set<string>();
  const parse = (raw: unknown, nested = false): SessionReference => {
    if (seen.size >= 128) throw new Error("bounds");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("reference");
    const r = raw as Record<string, unknown>;
    for (const [key, max] of [["connector",80],["id",256],["kind",80],["title",512]] as const) {
      if (typeof r[key] !== "string" || !r[key] || r[key].length > max || /[\x00-\x1f\x7f]/.test(r[key])) throw new Error("metadata");
    }
    if (typeof r.availability !== "string" || !["observed-present","pending-target","revoked"].includes(r.availability)) throw new Error("availability");
    if (r.availability === "revoked") { if (r.url !== null) throw new Error("revoked"); }
    else {
      if (typeof r.url !== "string" || r.url.length > 8192 || /[\x00-\x20\\]/.test(r.url)) throw new Error("link");
      const url = new URL(r.url);
      if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","[::1]"].includes(url.hostname)))) throw new Error("scheme");
    }
    if (r.link_kind !== undefined && r.link_kind !== "note") throw new Error("link-kind");
    const key = JSON.stringify([r.connector,r.id,r.link_kind ?? "share"]);
    if (seen.has(key)) throw new Error("duplicate"); seen.add(key);
    const reference = r as unknown as SessionReference;
    if (r.link_kind === "note") {
      if (nested || r.connector !== "notes" || r.kind !== "note" || r.availability !== "observed-present" ||
          typeof r.url !== "string" || !Array.isArray(r.shares)) throw new Error("note");
      const url = new URL(r.url);
      if (url.search || url.hash) throw new Error("note-link");
      const shares = r.shares.map(child => parse(child, true));
      for (const share of shares) {
        if (share.connector !== reference.connector || share.kind !== reference.kind ||
            (share.url && new URL(share.url).origin !== url.origin)) throw new Error("share");
      }
      return { ...reference, shares };
    }
    if (r.shares !== undefined) throw new Error("shares");
    return reference;
  };
  return rows.map(row => parse(row));
}

export type SessionArtifactTarget = Readonly<{ name: string; created: number }>;

/** Identifies the last change the server announced for this session on the control socket, or null
 * before its first notice. A row without a session concerns every catalogue. */
export function artifactChangeToken(instance: string | null, changes: unknown, session: SessionArtifactTarget): string | null {
  if (instance === null || !Array.isArray(changes)) return null;
  let latest = 0;
  for (const change of changes) {
    if (!change || !Number.isSafeInteger(change.revision)) continue;
    if (change.session === null || (change.session === session.name && change.created === session.created)) {
      latest = Math.max(latest, change.revision);
    }
  }
  return `${instance}:${latest}`;
}

/** When a Notes operation of this exact session last succeeded without a confirmed catalogue write
 * (Unix time), or null. */
export function artifactUnrecordedAt(rows: unknown, session: SessionArtifactTarget): number | null {
  if (!Array.isArray(rows)) return null;
  const row = rows.find(r => r && r.session === session.name && r.created === session.created);
  return row && Number.isFinite(row.at) ? row.at : null;
}

export function createSessionArtifactsPanel(ports: {
  host: HTMLElement;
  session: SessionArtifactTarget;
  current: () => boolean;
  changeToken: () => string | null;
  unrecordedAt: () => number | null;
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
  const warning = doc.createElement("p");
  warning.className = "session-artifacts-unrecorded";
  warning.setAttribute("role", "status");
  root.append(hint, warning, status, list);
  host.replaceChildren(root);

  let pending: AbortController | null = null;
  let stale = false;
  let seen: string | null = null;    // the announced change the last read covers
  let shown: string | null = null;   // the rows on screen, to leave them alone when nothing changed
  const say = (text: string) => { if (status.textContent !== text) status.textContent = text; };
  const clear = () => { shown = null; list.replaceChildren(); };
  // Independent of the catalogue: it must also appear when the catalogue cannot be read.
  let warned: number | null = null;
  const warn = (at: number | null) => {
    if (at === warned) return;
    warned = at;
    if (at === null) return warning.replaceChildren();
    const time = doc.createElement("time");
    const date = new Date(at * 1000);
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleString(doc.documentElement.lang || undefined, { dateStyle: "short", timeStyle: "short" });
    warning.replaceChildren(`${t("artifacts.unrecorded")} `, time);
  };
  const cancel = () => {
    pending?.abort();
    pending = null;
  };
  const validate = () => {
    if (ports.current()) return true;
    stale = true;
    cancel();
    clear();
    warn(null);
    say(t("artifacts.stale"));
    return false;
  };
  const appendLink = (parent: HTMLElement, url: string, label: string) => {
    const link = doc.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    link.textContent = t(label);
    link.addEventListener("click", event => {
      if (!validate()) event.preventDefault();
    });
    parent.append(" ", link);
    return link;
  };

  const buildRow = (reference: SessionReference) => {
    const row = doc.createElement("li");
    const text = doc.createElement("span");
    const note = reference.link_kind === "note";
    const state = note ? "artifacts.state.noteCreated" : `artifacts.state.${reference.availability}`;
    text.textContent = `${reference.title} — ${reference.connector} / ${reference.kind} — ${t(state)}`;
    row.append(text);
    if (reference.url) {
      appendLink(row, reference.url, note ? "artifacts.openNote" : "artifacts.open");
    }
    const shares = reference.shares ?? [];
    const multipleLinks = shares.filter(share => share.url).length > 1;
    let position = 0;
    for (const share of shares) {
      const item = doc.createElement("div");
      item.textContent = `${share.title} — ${t(`artifacts.state.${share.availability}`)}`;
      if (share.url) {
        const link = appendLink(item, share.url, "artifacts.openShare");
        if (multipleLinks) {
          const title = share.title.includes("//") ? "" : share.title.trim();
          link.setAttribute("aria-label", `${link.textContent} ${++position}${title ? " — " + title : ""}`);
        }
      }
      row.append(item);
    }
    return row;
  };

  const render = (rows: SessionReference[]) => {
    const next = JSON.stringify(rows);
    if (next === shown) return;
    const focused = list.contains(doc.activeElement) ? doc.activeElement as HTMLAnchorElement : null;
    list.replaceChildren(...rows.map(buildRow));
    shown = next;
    if (focused) {
      const same = [...list.querySelectorAll("a")].find(link => link.href === focused.href);
      (same ?? root).focus({ preventScroll: true });
    }
  };

  // A background read keeps the rows on screen until its answer arrives.
  const load = async (background: boolean) => {
    cancel();
    if (!validate()) return;
    stale = false;
    seen = ports.changeToken();
    warn(ports.unrecordedAt());
    if (!background) {
      clear();
      say(t("artifacts.loading"));
    }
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
      render(rows);
      say(rows.length ? "" : t("artifacts.empty"));
    } catch {
      if (pending === controller && validate()) {
        seen = null;   // the next control message, after a reconnection for example, reads again
        const focused = list.contains(doc.activeElement);
        clear();
        if (focused) root.focus({ preventScroll: true });
        say(t("artifacts.unavailable"));
      }
    } finally {
      if (pending === controller) pending = null;
    }
  };
  const reload = () => load(false);

  return {
    root, reload,
    revalidate: () => { if (validate() && stale) void reload(); },
    /** Called on every control message: reads again only if a change was announced for this session. */
    notified: () => {
      if (stale) return;
      warn(ports.unrecordedAt());
      const token = ports.changeToken();
      if (token !== null && token !== seen && validate()) void load(true);
    },
    dispose: () => { cancel(); root.remove(); },
  };
}
