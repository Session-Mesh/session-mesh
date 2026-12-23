// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { sessionName, sessionReferences, resolveSessionReference } from './session-reference.ts';
import type { SessionTarget, SessionReference, SessionRow } from './session-reference.ts';

export const MAX_FRAME_REFERENCES = 4096;
const MAX_TEXT_REFERENCES = 4096;
const CARD = 'button.work-card,button.project-work-card,button.work-entry-project,button.hitem';
type Offered = { text: string; label: string; target: SessionTarget | null };
type TextCandidate = { source: Text | HTMLElement; references: SessionReference[] };
type Activation = (link: Offered, button: HTMLElement) => void;

const MARKER = '[data-mesh-session-reference]';
const EXCLUDED = [
  'a,button,input,textarea,select,option,summary,label,[contenteditable],[role="button"],[role="treeitem"]',
  '[data-i18n],script,style,svg,.sr-only,.cmd,iframe',
  '.project-artifact-source,.project-artifact-pages,.contextual-diff,[data-markdown-state="loading"],[data-markdown-state="source"]',
  // Recorded identities, provenance and approval controls carry their own
  // semantics; interpreting their names as bare live references loses them.
  '.projects-participations,.projects-channels,.project-membership,.cockpit-session-summary,.projects-recorded-sessions,#flow',
  '.work-project-sessions,.work-task-session,.work-event-who,.work-answer-meta,.work-qcard-meta,.work-qproduct-title,.work-qrow-context,.work-event-identity,.work-event-type,.work-event-when,.work-prov,.work-card-meta,.work-status,.work-prio,.work-session-tools,.project-session-tools',
  '.mailbox-request,.mailbox-policy,.mailbox-meta,.mesh-session-link-error,.hist h2,.hist .sub,.hist dl',
].join(',');
const sourceBlock = 'pre:not(.work-notes):not(.mailbox-text):not(.hist pre)';
const inlineTags = 'span,b,i,strong,em,code,small,mark,s,u,del,ins,sub,sup,kbd,abbr';

// Preserve the sanitizer's existing safe URI schemes. Mesh URIs are recognised
// as references and removed from the href before a link can be activated.
export const MARKDOWN_URI = /^(?:mesh:\/\/[A-Za-z0-9_-]{1,48}$|(?:https?|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

export function inertMarkdownSessionAnchor(anchor: HTMLAnchorElement): boolean {
  const href = anchor.getAttribute('href') ?? '';
  if (!/^mesh:/i.test(href)) return false;
  const parsed = sessionName(href);
  anchor.removeAttribute('href');
  if (parsed?.explicit) {
    const marker = anchor.ownerDocument.createElement('span');
    marker.dataset.meshSessionReference = href;
    marker.textContent = anchor.textContent;
    anchor.replaceWith(marker);
  }
  return true;
}

function allowed(node: Element): boolean {
  return !node.closest(EXCLUDED) && !node.closest(sourceBlock);
}

// A formatted inline fragment is not a whole session name when adjoining
// another word. Look through phrasing elements, stopping at block boundaries.
function neighborText(node: Node, before: boolean): string {
  let current: Node | null = node;
  while (current) {
    const sibling: Node | null = before ? current.previousSibling : current.nextSibling;
    if (sibling) {
      if (sibling.nodeType === 3) return sibling.textContent ?? '';
      if (sibling instanceof Element && sibling.matches(inlineTags)) return sibling.textContent ?? '';
      if (sibling instanceof Element && sibling.matches('br')) return ' ';
      return ' ';
    }
    const parent: HTMLElement | null = current.parentElement;
    if (!parent?.matches(inlineTags)) return ' ';
    current = parent;
  }
  return ' ';
}

function candidates(root: Node, accept: (ref: SessionReference) => boolean): TextCandidate[] {
  const doc = root.ownerDocument ?? document;
  const result: TextCandidate[] = [];
  let count = 0;
  const add = (node: Node) => {
    if (node instanceof HTMLElement && node.matches(MARKER) && allowed(node)) {
      const text = node.dataset.meshSessionReference ?? '';
      const parsed = sessionName(text);
      if (parsed?.explicit && count < MAX_TEXT_REFERENCES) {
        const ref = { ...parsed, text, index: 0, wordIndex: 0, wordLength: text.length };
        if (accept(ref)) { result.push({ source: node, references: [ref] }); count++; }
      }
      return;
    }
    if (!(node instanceof Text) || !node.parentElement || !allowed(node.parentElement) || node.parentElement.closest(MARKER)) return;
    const value = node.data;
    const previous = neighborText(node, true), next = neighborText(node, false);
    const references: SessionReference[] = [];
    for (const ref of sessionReferences(value)) {
      if (ref.wordIndex === 0 && /[^\s([{<"'\x60*]$/.test(previous)) continue;
      if (ref.wordIndex + ref.wordLength === value.length && /^[^\s)\]}>"'\x60*.,;:!?]/.test(next)) continue;
      if (count >= MAX_TEXT_REFERENCES) break;
      if (accept(ref)) { references.push(ref); count++; }
    }
    if (references.length) result.push({ source: node, references });
  };
  add(root);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node instanceof Element && (!allowed(node) || node.matches(MARKER))) {
        return node.matches(MARKER) && allowed(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node: Node | null;
  while (count < MAX_TEXT_REFERENCES && (node = walker.nextNode())) add(node);
  return result;
}

function button(doc: Document, label: string, reference: string, activate: (button: HTMLElement) => void): HTMLButtonElement {
  const link = doc.createElement('button');
  link.type = 'button';
  link.className = 'mesh-session-link';
  link.textContent = label || reference;
  link.title = reference;
  link.addEventListener('click', event => {
    event.preventDefault(); event.stopPropagation();
    if (event.isTrusted) activate(link);
  });
  return link;
}

function replace(candidate: TextCandidate, make: (reference: SessionReference, label: string) => HTMLElement | null): void {
  const node = candidate.source;
  if (!node.isConnected) return;
  if (node instanceof HTMLElement) {
    const link = make(candidate.references[0]!, node.textContent ?? '');
    if (link) node.replaceWith(link);
    return;
  }
  const doc = node.ownerDocument;
  const fragment = doc.createDocumentFragment();
  let end = 0;
  for (const ref of candidate.references) {
    const link = make(ref, ref.text);
    if (!link) continue;
    fragment.append(node.data.slice(end, ref.index), link);
    end = ref.index + ref.text.length;
  }
  if (end) {
    fragment.append(node.data.slice(end));
    node.replaceWith(fragment);
  }
}

export function linkifySessionText(root: Node, rows: readonly SessionRow[], activate: Activation): void {
  const resolved = new Map<string, SessionTarget | null>();
  const targetOf = (name: string) => {
    if (!resolved.has(name)) resolved.set(name, resolveSessionReference(name, rows));
    return resolved.get(name) ?? null;
  };
  for (const group of candidates(root, ref => ref.explicit || targetOf(ref.name) !== null)) replace(group, (ref, label) => {
    const target = targetOf(ref.name);
    if (!target && !ref.explicit) return null;
    return button(group.source.ownerDocument!, label, ref.text, link => activate({ text: ref.text, label, target }, link));
  });
}

// A card's button may already open a task or project. Offer its session
// references alongside the card instead of nesting a second button inside it.
type CardLinks = { text: string; strip: HTMLElement; offered: Set<string> };
const cardLinks = new WeakMap<HTMLElement, CardLinks>();
function scanCard(card: HTMLElement, rows: readonly SessionRow[], activate: Activation): void {
  if (!card.isConnected) return;
  const text = card.textContent ?? '';
  let state = cardLinks.get(card);
  if (!state || state.text !== text) {
    state?.strip.remove();
    const strip = card.ownerDocument.createElement('div');
    strip.className = 'mesh-session-card-links';
    state = { text, strip, offered: new Set() };
    cardLinks.set(card, state);
  }
  // A History card's title and metadata identify a past conversation. Only
  // its recap/last-message prose can offer ordinary session references.
  const prose = card.matches('.hitem') ? '.last' : card.matches('.work-card') ? '.work-card-title,.work-card-note,.work-card-blocker'
    : card.matches('.project-work-card') ? '.project-work-title,.project-work-progress' : '.work-entry-name';
  const scopes = Array.from(card.querySelectorAll(prose));
  const refs = [];
  for (const scope of scopes) {
    const walker = card.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) refs.push(...sessionReferences(walker.currentNode.textContent ?? ""));
  }
  for (const ref of refs) {
    if (state.offered.has(ref.text)) continue;
    const target = resolveSessionReference(ref.name, rows);
    if (!target && !ref.explicit) continue;
    state.offered.add(ref.text);
    state.strip.append(button(card.ownerDocument, ref.text, ref.text, link => activate({ text: ref.text, label: ref.text, target }, link)));
  }
  if (state.strip.childElementCount && card.nextElementSibling !== state.strip) card.after(state.strip);
}

function removeCardLinks(node: Node): void {
  if (!(node instanceof HTMLElement)) return;
  for (const card of [node, ...Array.from(node.querySelectorAll<HTMLElement>(CARD))]) {
    const state = cardLinks.get(card);
    if (state && !card.isConnected) state.strip.remove();
  }
}

/** Enhance read-only app-owned prose when its renderer mounts or updates it. */
export function observeSessionText(doc: Document, scope: string, rows: () => readonly SessionRow[] | null, activate: Activation): () => void {
  const within = (node: Node, inventory: readonly SessionRow[]) => {
    const element = node instanceof Element ? node : node.parentElement;
    if (!element || element.closest('.mesh-session-link,.mesh-session-card-links')) return;
    const card = element.closest<HTMLElement>(CARD);
    if (card) { if (card.parentElement && allowed(card.parentElement)) scanCard(card, inventory, activate); }
    else {
      linkifySessionText(node, inventory, activate);
      if (node instanceof Element) for (const child of node.querySelectorAll<HTMLElement>(CARD)) {
        if (child.parentElement && allowed(child.parentElement)) scanCard(child, inventory, activate);
      }
    }
  };
  const scan = (node: Node, inventory: readonly SessionRow[]) => {
    if (!node.isConnected) return;
    const el = node instanceof Element ? node : node.parentElement;
    if (el?.closest(scope)) within(node, inventory);
    else if (node instanceof Element) for (const root of node.querySelectorAll(scope)) within(root, inventory);
  };
  const observer = new MutationObserver(records => {
    let inventory: readonly SessionRow[] | null | undefined;
    for (const record of records) {
      const parent = record.target instanceof Element ? record.target : record.target.parentElement;
      if (parent?.closest('.xterm')) continue;
      for (const node of record.removedNodes) removeCardLinks(node);
      if (inventory === undefined) inventory = rows();
      if (!inventory) continue;
      if (record.type === 'characterData') scan(record.target, inventory);
      else {
        for (const node of record.addedNodes) scan(node, inventory);
        // A text-only deletion can also change the reference on a card.
        if (record.removedNodes.length && parent?.closest(CARD)) scan(record.target, inventory);
      }
    }
  });
  const refresh = () => {
    const inventory = rows();
    if (inventory) for (const root of doc.querySelectorAll(scope)) within(root, inventory);
  };
  // The pane container is the only changing host for a scope. The other
  // roots are permanent elements of the application shell.
  for (const root of doc.querySelectorAll(scope + ',#panes,#ex-rows')) {
    observer.observe(root, { childList: true, subtree: true, characterData: true });
  }
  refresh();
  return refresh;
}

type FrameOffer = { token: string; load: string; links: Map<string, Offered>; activatedAt: number };
const frameOffers = new WeakMap<HTMLIFrameElement, FrameOffer>();
export function resetFrameSessionLinks(frame: HTMLIFrameElement): void { frameOffers.delete(frame); }

/** Trusted renderer sends tokens it encountered, and only the parent binds
 * those tokens to its observed active incarnations. No inventory leaves the page. */
export function receiveFrameSessionLinks(event: MessageEvent, frame: HTMLIFrameElement,
  token: string, rows: readonly SessionRow[], current: () => boolean, activate: (link: Offered, current: () => boolean) => void): boolean {
  const data = event.data;
  if (data?.smesh !== 'session-links-offer' && data?.smesh !== 'session-link-open') return false;
  if (event.source !== frame.contentWindow || data.token !== token || !token || !current() ||
      typeof data.load !== 'string' || !/^[0-9a-f-]{36}$/.test(data.load)) return true;
  if (data.smesh === 'session-links-offer') {
    if (Object.keys(data).sort().join(',') !== 'load,smesh,token,values' || !Array.isArray(data.values) ||
        data.values.length > MAX_FRAME_REFERENCES) return true;
    const state: FrameOffer = { token, load: data.load, links: new Map(), activatedAt: -Infinity };
    const accepted = [];
    for (const [index, value] of data.values.entries()) {
      if (typeof value !== 'string' || value.length > 55) continue;
      const parsed = sessionName(value);
      if (!parsed) continue;
      const target = resolveSessionReference(parsed.name, rows);
      if (!target && !parsed.explicit) continue;
      const id = crypto.randomUUID();
      state.links.set(id, { text: value, label: value, target });
      accepted.push({ index, id });
    }
    frameOffers.set(frame, state);
    frame.contentWindow?.postMessage({ smesh: 'session-links-accepted', token, load: state.load, accepted }, '*');
    return true;
  }
  if (Object.keys(data).sort().join(',') !== 'id,load,smesh,token' || typeof data.id !== 'string' ||
      !navigator.userActivation?.isActive || document.activeElement !== frame || frame.getClientRects().length === 0) return true;
  const state = frameOffers.get(frame);
  const link = state?.token === token && state.load === data.load ? state.links.get(data.id) : null;
  if (link && state && performance.now() - state.activatedAt >= 1000) {
    state.activatedAt = performance.now();
    activate(link, () => current() && frameOffers.get(frame) === state && frame.getClientRects().length > 0);
  }
  return true;
}

/** Called only by the nonce-protected Markdown renderer. */
export function offerMarkdownSessionLinks(root: HTMLElement, token: string | null): void {
  if (!token || window.parent === window) return;
  // Offer distinct words, prioritising explicit URIs even late in a long
  // document. The actual controls are created only after the parent replies.
  const explicit = new Set<string>(), bare = new Set<string>();
  candidates(root, ref => {
    const values = ref.explicit ? explicit : bare;
    if (values.size < MAX_FRAME_REFERENCES) values.add(ref.text);
    return false;
  });
  const values = [...explicit, ...bare].slice(0, MAX_FRAME_REFERENCES);
  if (!values.length) return;
  const load = crypto.randomUUID();
  const receive = (event: MessageEvent) => {
    if (event.source !== window.parent || event.data?.smesh !== 'session-links-accepted' ||
        event.data.token !== token || event.data.load !== load || !Array.isArray(event.data.accepted)) return;
    window.removeEventListener('message', receive);
    const offered = new Map<string, string>();
    for (const item of event.data.accepted) {
      if (Number.isInteger(item?.index) && typeof values[item.index] === 'string' && typeof item.id === 'string') offered.set(values[item.index]!, item.id);
    }
    for (const group of candidates(root, ref => offered.has(ref.text))) replace(group, (ref, label) => {
      const id = offered.get(ref.text);
      return id ? button(root.ownerDocument, label, ref.text, () => window.parent.postMessage({ smesh: 'session-link-open', token, load, id }, '*')) : null;
    });
  };
  window.addEventListener('message', receive);
  // Let the parent's iframe load handler retire the previous document first.
  const offer = () => setTimeout(() => window.parent.postMessage({ smesh: 'session-links-offer', token, load, values }, '*'), 0);
  if (document.readyState === 'complete') offer();
  else window.addEventListener('load', offer, { once: true });
}
