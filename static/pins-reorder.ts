// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** Local ordering is independent of pin metadata, membership and scope. */
export function pinKey<T extends {agent: string; id: string}>(pin: T): string {
  return `${pin.agent}:${pin.id}`;
}

export function orderPins<T extends {agent: string; id: string}>(rows: readonly T[], saved: unknown): T[] {
  if (!Array.isArray(saved)) return [...rows];
  const rank = new Map<string, number>();
  for (const key of saved) if (typeof key === 'string' && !rank.has(key)) rank.set(key, rank.size);
  // Stable sorting retains authoritative insertion order among newly discovered pins.
  return [...rows].sort((a, b) => (rank.get(pinKey(a)) ?? -1) - (rank.get(pinKey(b)) ?? -1));
}

/** Filtered targets still insert into the complete list, without moving other identities. */
export function movedPinOrder(keys: readonly string[], dragged: string, target: string, after: boolean): string[] {
  if (dragged === target || !keys.includes(dragged) || !keys.includes(target)) return [...keys];
  const next = keys.filter(key => key !== dragged);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, dragged);
  return next;
}

export interface PinReorderSnapshot {
  order: string[];
  visible: string[];
  query: string;
}
export type PinReorderPhase = 'pickup' | 'move' | 'drop' | 'cancel' | 'error';
export interface PinReorderOptions {
  list: HTMLElement;
  filter: HTMLElement;
  snapshot: () => PinReorderSnapshot;
  canStart: () => boolean;
  hold: (held: boolean) => void;
  render: (force: boolean) => void;
  commit: (order: string[]) => boolean;
  onPhase: (phase: PinReorderPhase, key: string, position: number, total: number) => void;
}

interface Gesture {
  key: string;
  button: HTMLElement;
  base: PinReorderSnapshot;
  preview: string[];
  kind: 'pointer' | 'keyboard';
  pointer: number;
  touch: boolean;
  x: number;
  y: number;
  width: number;
  validTarget: boolean;
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((key, i) => key === b[i]);
const TOUCH_HOLD_MS = 450;

/** The app holds its current DOM while active; only insertion markers are painted here. */
export function createPinReorder(options: PinReorderOptions): {refresh: () => void; cancel: () => void; active: () => boolean} {
  const {list, filter} = options;
  const doc = list.ownerDocument;
  const win = doc.defaultView!;
  let state: Gesture | null = null;
  let pendingPress: {button: HTMLElement; id: number; x: number; y: number; timer: number} | null = null;
  let pendingTap: {button: HTMLElement; id: number} | null = null;
  let suppressClick: number | null = null;
  let keyboardActivation: {key: string} | null = null;
  let frame = 0;
  let lastFrame = 0;
  function clearPress() {
    if (pendingPress) win.clearTimeout(pendingPress.timer);
    pendingPress = null;
  }
  const pinButton = (target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element) || target.closest('input, textarea, select, [contenteditable]')) return null;
    return target.closest<HTMLElement>('.pin-open[data-pin-key]');
  };
  const buttons = () => Array.from(list.querySelectorAll<HTMLElement>('.pin-open[data-pin-key]'));
  const buttonFor = (key: string) => buttons().find(button => button.dataset.pinKey === key);
  const rows = () => Array.from(list.querySelectorAll<HTMLElement>('.pin-row[data-pin-key]'));
  const visiblePreview = (gesture: Gesture) => gesture.preview.filter(key => gesture.base.visible.includes(key));
  function previewOrder(gesture: Gesture, target: string, after: boolean): string[] {
    const next = movedPinOrder(gesture.base.order, gesture.key, target, after);
    // Returning to the original visible slot is a no-op, including hidden neighbours.
    return same(next.filter(key => gesture.base.visible.includes(key)), gesture.base.visible)
      ? [...gesture.base.order] : next;
  }
  const emitPhase = (phase: PinReorderPhase, gesture: Gesture) => {
    const visible = visiblePreview(gesture);
    options.onPhase(phase, gesture.key, visible.indexOf(gesture.key) + 1, visible.length);
  };
  function clearMarkers() {
    for (const row of rows()) row.classList.remove('pin-drop-before', 'pin-drop-after');
  }
  function mark(gesture: Gesture, target: string, after: boolean) {
    clearMarkers();
    if (target !== gesture.key) rows().find(row => row.dataset.pinKey === target)
      ?.classList.add(after ? 'pin-drop-after' : 'pin-drop-before');
  }
  function current(gesture: Gesture): boolean {
    const latest = options.snapshot();
    return latest.query === gesture.base.query && same(latest.order, gesture.base.order)
      && same(latest.visible, gesture.base.visible) && win.innerWidth === gesture.width;
  }
  function focusAfter(key: string, previousVisible: readonly string[]) {
    // Closed/inert panels must never receive focus through cancellation recovery.
    if (!options.canStart() || !list.isConnected || list.closest('[inert]') || list.getClientRects().length === 0) return;
    const latest = options.snapshot();
    if (!latest.visible.length && !list.querySelector('.pinned-sessions')) {
      if (filter.getClientRects().length) filter.focus();
      return;
    }
    const index = previousVisible.indexOf(key);
    const next = latest.visible.slice(Math.max(0, index));
    const previous = latest.visible.slice(0, Math.max(0, index)).reverse();
    const keys = [key, ...next, ...previous];
    const destination = keys.map(buttonFor).find(button => button && button.getClientRects().length);
    if (destination) destination.focus({preventScroll: true});
    else {
      const header = list.querySelector<HTMLElement>('.pinned-sessions [data-group="pins"]');
      if (header?.getClientRects().length) header.focus({preventScroll: true});
      else if (filter.getClientRects().length) filter.focus({preventScroll: true});
    }
  }
  function finish(commit: boolean, restoreFocus: boolean, deferRender = false) {
    const gesture = state;
    if (!gesture) return;
    const valid = current(gesture);
    const focused = doc.activeElement === gesture.button || (!gesture.button.isConnected && doc.activeElement === doc.body);
    // Clear before release/hold/render: each callback may synchronously refresh the list.
    state = null;
    win.cancelAnimationFrame(frame);
    frame = 0;
    lastFrame = 0;
    clearMarkers();
    delete gesture.button.dataset.dragging;
    if (gesture.kind === 'pointer') {
      suppressClick = gesture.pointer;
      if (gesture.button.hasPointerCapture(gesture.pointer)) gesture.button.releasePointerCapture(gesture.pointer);
    }
    let phase: PinReorderPhase = 'cancel';
    if (commit && valid && gesture.validTarget) {
      phase = 'drop';
      if (!same(gesture.preview, gesture.base.order)) {
        try { if (!options.commit([...gesture.preview])) phase = 'error'; }
        catch { phase = 'error'; }
      }
    }
    if (phase !== 'drop') gesture.preview = gesture.base.order;
    options.hold(false);
    const redraw = () => {
      if (restoreFocus && focused && doc.activeElement === gesture.button) gesture.button.blur();
      // Deliberate navigation uses the app's normal focus hold: replacing its
      // newly focused control would discard the browser's Tab destination.
      options.render(restoreFocus && focused);
      if (restoreFocus && focused) focusAfter(gesture.key, gesture.base.visible);
    };
    if (deferRender) win.setTimeout(redraw, 0);
    else redraw();
    emitPhase(phase, gesture);
  }
  function refresh() {
    if (state && (!current(state) || !state.button.isConnected)) finish(false, true);
  }
  function begin(button: HTMLElement, kind: Gesture['kind'], event?: PointerEvent) {
    if (state || !button.isConnected || !options.canStart()) return;
    const base = options.snapshot();
    const key = button.dataset.pinKey!;
    const displayed = rows().map(row => row.dataset.pinKey!);
    if (!same(displayed, base.visible)) {
      // Focus can hold an older render while another tab changes the order.
      // Show the current order before allowing a new, explicit pickup.
      button.focus({preventScroll: true});
      button.blur();
      options.render(true);
      focusAfter(key, displayed);
      return;
    }
    if (!base.visible.includes(key)) return;
    state = {key, button, base: {order: [...base.order], visible: [...base.visible], query: base.query},
      preview: [...base.order], kind, pointer: event?.pointerId ?? -1,
      touch: event?.pointerType === 'touch',
      x: event?.clientX ?? 0, y: event?.clientY ?? 0, width: win.innerWidth,
      validTarget: kind === 'keyboard'};
    options.hold(true);
    button.focus({preventScroll: true});
    if (event) {
      try { button.setPointerCapture(event.pointerId); }
      catch { finish(false, false); }
    }
    if (!state) return;
    button.dataset.dragging = 'true';
    emitPhase('pickup', state);
    if (event && !state.touch) frame = win.requestAnimationFrame(tick);
    return state;
  }
  function updatePointer(gesture: Gesture) {
    const hit = doc.elementFromPoint(gesture.x, gesture.y);
    const row = hit?.closest<HTMLElement>('.pin-row[data-pin-key]');
    const key = row?.dataset.pinKey;
    gesture.validTarget = !!row && list.contains(row) && !!key && gesture.base.visible.includes(key);
    if (!gesture.validTarget || !row || !key) { clearMarkers(); return; }
    const rect = row.getBoundingClientRect();
    const after = gesture.y >= rect.top + rect.height / 2;
    const next = previewOrder(gesture, key, after);
    const changed = !same(next, gesture.preview);
    gesture.preview = next;
    mark(gesture, key, after);
    if (changed) emitPhase('move', gesture);
  }
  function tick(time: number) {
    frame = 0;
    const gesture = state;
    if (!gesture || gesture.kind !== 'pointer') return;
    if (!current(gesture)) { finish(false, true); return; }
    const rect = list.getBoundingClientRect();
    const top = Math.max(0, rect.top), bottom = Math.min(win.innerHeight, rect.bottom);
    const edge = Math.min(48, (bottom - top) / 4);
    let speed = 0;
    if (gesture.x >= rect.left && gesture.x <= rect.right && gesture.y >= top && gesture.y <= bottom) {
      if (gesture.y < top + edge) speed = -Math.min(1, (top + edge - gesture.y) / edge);
      else if (gesture.y > bottom - edge) speed = Math.min(1, (gesture.y - bottom + edge) / edge);
    }
    if (speed) list.scrollTop += speed * 600 * Math.min(32, lastFrame ? time - lastFrame : 16) / 1000;
    lastFrame = time;
    updatePointer(gesture);
    frame = win.requestAnimationFrame(tick);
  }
  const consume = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };

  doc.addEventListener('pointerdown', event => {
    if (event.isPrimary) suppressClick = null;
    pendingTap = null;
    if (state?.kind === 'keyboard') finish(false, false, true);
    if (state?.kind === 'pointer' && event.pointerId !== state.pointer) finish(false, true);
    clearPress();
    const button = pinButton(event.target);
    if (!event.isPrimary || event.button !== 0 || !button || !list.contains(button)) return;
    const press = {button, id: event.pointerId, x: event.clientX, y: event.clientY, timer: 0};
    pendingPress = press;
    if (event.pointerType === 'touch') press.timer = win.setTimeout(() => {
      if (pendingPress !== press) return;
      clearPress();
      suppressClick = event.pointerId;
      begin(button, 'pointer', event);
    }, TOUCH_HOLD_MS);
  }, true);
  doc.addEventListener('pointermove', event => {
    let gesture = state;
    const press = pendingPress;
    if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
      clearPress();
      if (event.pointerType === 'touch') return;
      suppressClick = event.pointerId;
      gesture = begin(press.button, 'pointer', event) ?? null;
    }
    if (!gesture || gesture.kind !== 'pointer' || event.pointerId !== gesture.pointer) return;
    if (!current(gesture)) { finish(false, true); return; }
    gesture.x = event.clientX; gesture.y = event.clientY;
    updatePointer(gesture);
    if (!frame) frame = win.requestAnimationFrame(tick);
  }, true);
  // Leave native scrolling enabled until a stationary touch has picked up a pin.
  list.addEventListener('touchmove', event => {
    if (state?.touch && event.cancelable) event.preventDefault();
  }, {passive: false});
  doc.addEventListener('pointerup', event => {
    const press = pendingPress;
    if (press?.id === event.pointerId) {
      clearPress();
      if (event.pointerType === 'touch' && options.canStart()
        && pinButton(doc.elementFromPoint(event.clientX, event.clientY)) === press.button) {
        const tap = {button: press.button, id: press.id};
        pendingTap = tap;
        // Prefer the browser's click. Some touch sequences after a captured
        // drag deliver the next tap's pointerup with no compatibility click.
        win.setTimeout(() => {
          if (pendingTap !== tap) return;
          pendingTap = null;
          if (!list.contains(tap.button) || !options.canStart()) return;
          suppressClick = tap.id;
          tap.button.click();
        }, 0);
      }
    }
    const gesture = state;
    if (!gesture || gesture.kind !== 'pointer' || event.pointerId !== gesture.pointer) return;
    gesture.x = event.clientX; gesture.y = event.clientY;
    updatePointer(gesture);
    finish(true, true);
  }, true);
  for (const type of ['pointercancel', 'lostpointercapture'] as const) {
    doc.addEventListener(type, event => {
      if (pendingPress?.id === event.pointerId) clearPress();
      // Touch initially captures the innermost element. Moving capture from
      // that element to the button is part of pickup, not a cancellation.
      if (state?.kind === 'pointer' && event.pointerId === state.pointer
        && (type !== 'lostpointercapture' || event.target === state.button)) finish(false, true);
    }, true);
  }
  doc.addEventListener('click', (event: MouseEvent) => {
    const button = pinButton(event.target);
    if (pendingTap && button === pendingTap.button) pendingTap = null;
    if (suppressClick !== null && ('pointerId' in event ? event.pointerId === suppressClick : event.detail > 0)) {
      suppressClick = null;
      consume(event);
      return;
    }
    if (button && list.contains(button) && event.detail === 0
      && keyboardActivation?.key === button.dataset.pinKey) consume(event);
  }, true);
  doc.addEventListener('keydown', event => {
    if (state && event.key === 'Escape') { consume(event); finish(false, true); return; }
    if (state?.kind === 'keyboard' && event.key === 'Tab') {
      // Let the browser move focus through the original DOM before releasing the render hold.
      finish(false, false, true);
      return;
    }
    const button = pinButton(event.target);
    if (!button || !list.contains(button)) return;
    const keyboardReorder = state?.kind === 'keyboard';
    if (event.key === ' ' || (event.key === 'Enter' && (keyboardReorder || keyboardActivation?.key === button.dataset.pinKey))) {
      consume(event);
      keyboardActivation = {key: button.dataset.pinKey!};
      if (event.repeat) return;
      if (keyboardReorder) finish(true, true);
      else if (!state && event.key === ' ') begin(button, 'keyboard');
      return;
    }
    const gesture = state;
    if (!gesture || gesture.kind !== 'keyboard' || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    consume(event);
    if (!current(gesture)) { finish(false, true); return; }
    const visible = visiblePreview(gesture);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const target = visible[visible.indexOf(gesture.key) + step];
    if (!target) return;
    gesture.preview = previewOrder(gesture, target, step === 1);
    mark(gesture, target, step === 1);
    emitPhase('move', gesture);
  }, true);
  doc.addEventListener('keyup', event => {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    const activation = keyboardActivation;
    // Space's default click follows keyup; keep the guard through that task.
    win.setTimeout(() => { if (keyboardActivation === activation) keyboardActivation = null; }, 0);
  }, true);
  doc.addEventListener('focusin', event => {
    if (pinButton(event.target)?.dataset.pinKey !== keyboardActivation?.key) keyboardActivation = null;
    if (state?.kind === 'keyboard' && event.target !== state.button) finish(false, false);
  }, true);
  win.addEventListener('blur', () => { clearPress(); pendingTap = null; keyboardActivation = null; finish(false, false); });
  filter.addEventListener('input', refresh);
  win.addEventListener('resize', refresh);
  return {refresh, cancel: () => { clearPress(); pendingTap = null; finish(false, true); }, active: () => state !== null};
}
