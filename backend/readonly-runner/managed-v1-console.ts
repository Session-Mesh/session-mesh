// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {displayFrame, type ConsoleFrame, type Phase} from './runner-display.ts';
import type {EventEmitter} from 'node:events';
import {openSync, closeSync, existsSync, writeSync} from 'node:fs';
import {ReadStream, WriteStream, isatty} from 'node:tty';
import {createInterface, type Interface, type Key} from 'node:readline';
import {randomBytes} from 'node:crypto';
import type {LocalPairingProvider, PairingConsentRequest} from './local-pairing-provider.ts';

export type PairingConsoleText = Readonly<{
  conflict: string; inviteHint: string; invitation: string; consent: string; denied: string;
  account: string; registration: string; runner: string; fingerprint: string; challenge: string;
  attempt: string;
  interactiveConsent: string; session: string; incarnation: string;
}>;
export type PairingConsoleIo = Readonly<{
  isTTY: boolean; dashboard?: boolean;
  lines: AsyncIterable<string>;
  failure?: Promise<never>;
  write(text: string, frame?: ConsoleFrame): void;
  close(): void;
}>;

/** Preserve stream errors that readline otherwise forwards only on its own emitter. */
export function watchPairingConsoleFailures(reader: EventEmitter, input: EventEmitter, output: EventEmitter,
  closeReader: () => void): Promise<never> {
  let terminalFailure: Error | undefined;
  let rejectTerminalFailure!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => { rejectTerminalFailure = reject; });
  // The provider can be setting up while stream errors arrive, before run()
  // attaches the race handler. Mark the rejection handled until then.
  void failure.catch(() => {});
  const failTerminal = (error: Error) => {
    if (terminalFailure) return;
    terminalFailure = error;
    rejectTerminalFailure(error);
    closeReader();
  };
  reader.on('error', failTerminal);
  input.on('error', failTerminal);
  output.on('error', failTerminal);
  return failure;
}

/** Local operator commands; no coordinator or piped stdin can grant consent. */
export class ManagedV1Console {
  private readonly io: PairingConsoleIo;
  private readonly scope: Readonly<{account: string; registration: string; runner: string}>;
  private readonly text: PairingConsoleText;
  private readonly nowSeconds: () => number;
  private provider: LocalPairingProvider | null = null;
  private pending: {resolve: (approved: boolean) => void; approveCommand: string;
    expiry: number; timer: ReturnType<typeof setTimeout>} | null = null;
  private manual: {text: string; until: number} | null = null;
  private phase: Phase = 'connecting';
  private recent: Phase[] = [];
  private conflict = false;
  private peer = '';
  private session = '';
  private expiry?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private resolveStopped!: () => void;
  private readonly stoppedPromise = new Promise<void>(resolve => { this.resolveStopped = resolve; });

  constructor(io: PairingConsoleIo,
    scope: Readonly<{account: string; registration: string; runner: string}>,
    text: PairingConsoleText,
    nowSeconds: () => number = () => Math.floor(Date.now() / 1000)) {
    if (!io.isTTY) throw new Error('pairing_tty_required');
    const label = (value: string) => typeof value === 'string' &&
      Buffer.byteLength(value, 'utf8') >= 1 && Buffer.byteLength(value, 'utf8') <= 255 &&
      !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value);
    if (!scope || !label(scope.account) || !label(scope.registration) || !label(scope.runner))
      throw new Error('pairing_scope_invalid');
    this.io = io;
    this.scope = scope;
    this.text = text;
    this.nowSeconds = nowSeconds;
  }

  setProvider(provider: LocalPairingProvider): void {
    if (this.provider || this.stopped) throw new Error('pairing_console_invalid');
    this.provider = provider;
  }

  get closed(): boolean { return this.stopped; }

  approvalConflict(): void {
    if (this.stopped) return;
    this.manual = null;
    this.conflict = true;
    if (this.io.dashboard) this.home();
    else this.io.write(this.text.conflict + '\n');
  }

  progress(phase: Phase, value = ''): void {
    if (this.stopped || phase === this.phase) return;
    this.recent = [this.phase, ...this.recent].slice(0, 3);
    this.phase = phase;
    if (phase !== 'waiting' && phase !== 'connecting') this.conflict = false;
    if (phase === 'connecting') {
      this.peer = '';
      this.session = '';
      this.settlePending(false);
    }
    if (phase === 'paired') this.peer = value;
    if (phase === 'viewing') this.session = value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '�');
    if (phase !== 'waiting') this.manual = null;
    if (!this.pending && !this.manual) this.home();
  }

  private home(): void {
    if (this.io.dashboard && !this.stopped)
      this.io.write((this.conflict ? this.text.conflict : this.text.inviteHint) + '\n', {
        ...(this.conflict ? {notice: this.text.conflict} : {}), phase: this.phase, recent: this.recent,
        account: this.scope.account, peer: this.peer, session: this.session});
  }

  private prompt(title: string, details: [string, string][], command: string): void {
    this.manual = null;
    const lines = [title, ...details.map(([key, value]) => key + ': ' + value), command];
    this.io.write(lines.join('\n') + '\n', {title, details, command});
  }

  async run(): Promise<void> {
    if (this.running || this.stopped) throw new Error('pairing_console_invalid');
    this.running = true;
    const readLines = async () => {
      if (this.io.dashboard) this.home(); else this.io.write(`${this.text.inviteHint}\n`);
      for await (const raw of this.io.lines) {
        if (this.stopped) break;
        const command = raw.trim();
        if (command === 'quit') break;
        if (this.pending) {
          if (command === this.pending.approveCommand || command === 'deny') {
            this.settlePending(command === this.pending.approveCommand && this.nowSeconds() < this.pending.expiry);
          }
          continue;
        }
        if (command === 'home' || command === 'h') { this.home(); continue; }
        if (command === 'code' && this.manual && this.nowSeconds() < this.manual.until) {
          this.io.write(this.manual.text);
          continue;
        }
        if ((command !== 'invite' && command !== 'i') || !this.provider || this.io.dashboard && !['connecting','waiting'].includes(this.phase)) continue;
        this.manual = null;
        let invitation: string;
        try { invitation = await this.provider.createInvitation(this.scope.registration, this.scope.runner); }
        catch {
          if (this.stopped) break;
          this.io.write(`${this.text.denied}\n`);
          continue;
        }
        if (this.stopped) break;
        if (this.pending || this.io.dashboard && !['connecting','waiting'].includes(this.phase)) continue;
        const displayedInvitation = this.text.invitation + '\n' + invitation + '\n';
        this.manual = {text: displayedInvitation, until: this.nowSeconds() + 300};
        clearTimeout(this.expiry);
        this.expiry = setTimeout(() => {
          if (this.manual) { this.manual = null; this.home(); }
        }, 300_000);
        this.io.write(displayedInvitation, {invitation});
      }
    };
    const input = readLines();
    // Promise.race below can finish on a terminal error while an invitation
    // provider is still resolving. Keep its eventual rejection handled.
    void input.catch(() => {});
    let failed = false;
    let failure: unknown;
    try {
      await Promise.race([input, this.stoppedPromise, ...(this.io.failure ? [this.io.failure] : [])]);
    } catch (error) {
      failed = true;
      failure = error;
    }
    try { this.close(); }
    catch (error) {
      if (!failed) { failed = true; failure = error; }
    }
    if (failed) throw failure;
  }

  async confirm(request: PairingConsentRequest & {attemptNonce?: Uint8Array},
    onPrompt?: () => void): Promise<boolean> {
    if (this.stopped || !this.running || this.pending || !this.provider ||
        request.account !== this.scope.account || request.registration !== this.scope.registration ||
        request.runner !== this.scope.runner ||
        !(request.browserFingerprint instanceof Uint8Array) || request.browserFingerprint.length !== 32 ||
        !(request.pairingChallenge instanceof Uint8Array) || request.pairingChallenge.length !== 32 ||
        request.attemptNonce !== undefined && (!(request.attemptNonce instanceof Uint8Array) ||
          request.attemptNonce.length !== 32) ||
        !Number.isSafeInteger(request.expiresAtSeconds) || request.expiresAtSeconds <= this.nowSeconds()) return false;
    const approveCommand = `approve ${randomBytes(8).toString('hex')}`;
    const details: [string, string][] = [
      [this.text.account, request.account], [this.text.registration, request.registration],
      [this.text.runner, request.runner], [this.text.fingerprint, Buffer.from(request.browserFingerprint).toString('hex')],
      [this.text.challenge, Buffer.from(request.pairingChallenge).toString('hex')],
    ];
    if (request.attemptNonce) details.push([this.text.attempt, Buffer.from(request.attemptNonce).toString('hex')]);
    this.prompt(this.text.consent, details, approveCommand);
    onPrompt?.();
    return await new Promise<boolean>(resolve => {
      const delay = Math.min(60_000, (request.expiresAtSeconds - this.nowSeconds()) * 1000);
      if (delay <= 0) { this.home(); resolve(false); return; }
      const timer = setTimeout(() => this.settlePending(false), delay);
      this.pending = {resolve, approveCommand, expiry: request.expiresAtSeconds, timer};
    });
  }

  /** A pairing approval never implies permission to type into a PTY. */
  async confirmInteractive(request: Readonly<{name: string; created: number;
    browserFingerprint: Uint8Array}>, signal?: AbortSignal): Promise<boolean> {
    const name = request?.name;
    if (this.stopped || !this.running || this.pending || !this.provider || signal?.aborted ||
        typeof name !== 'string' || Buffer.byteLength(name, 'utf8') < 1 ||
        Buffer.byteLength(name, 'utf8') > 128 ||
        /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) ||
        typeof request.created !== 'number' || !Number.isFinite(request.created) ||
        request.created <= 0 || !(request.browserFingerprint instanceof Uint8Array) ||
        request.browserFingerprint.length !== 32) return false;
    const fingerprint = Buffer.from(request.browserFingerprint);
    const approveCommand = `control ${randomBytes(8).toString('hex')}`;
    this.prompt(this.text.interactiveConsent, [
      [this.text.account, this.scope.account], [this.text.runner, this.scope.runner],
      [this.text.session, name], [this.text.incarnation, String(request.created)],
      [this.text.fingerprint, fingerprint.toString('hex')],
    ], approveCommand);
    const onAbort = () => this.settlePending(false);
    signal?.addEventListener('abort', onAbort, {once: true});
    return await new Promise<boolean>(resolve => {
      const expiry = this.nowSeconds() + 60;
      const timer = setTimeout(() => this.settlePending(false), 60_000);
      this.pending = {resolve, approveCommand, expiry, timer};
    }).finally(() => signal?.removeEventListener('abort', onAbort));
  }

  private settlePending(approved: boolean): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    this.home();
    pending.resolve(approved);
  }

  close(): void {
    if (this.stopped) return;
    this.manual = null;
    clearTimeout(this.expiry);
    this.stopped = true;
    this.resolveStopped();
    this.settlePending(false);
    this.io.close();
  }
}

/** Supervise a foreground console and its managed runner without conflating quit with failure. */
export async function supervisePairingConsole<T>(console: Pick<ManagedV1Console, 'run' | 'close'>,
  controller: AbortController, work: () => Promise<T>): Promise<T> {
  let failed = false;
  let firstFailure: unknown;
  const recordFailure = (error: unknown) => {
    if (!failed) { failed = true; firstFailure = error; }
  };
  let consoleRun: Promise<void>;
  try { consoleRun = console.run(); }
  catch (error) { consoleRun = Promise.reject(error); }
  const observedConsoleRun = Promise.resolve(consoleRun).then(() => {
    if (!controller.signal.aborted) controller.abort(new Error('managed_console_closed'));
  }, error => {
    recordFailure(error);
    if (!controller.signal.aborted) controller.abort(error);
  });
  let result!: T;
  await Promise.resolve().then(work).then(value => { result = value; }, recordFailure);
  try { console.close(); }
  catch (error) { recordFailure(error); }
  await observedConsoleRun;
  if (failed) throw firstFailure;
  return result;
}

/** Selection edits only the current TTY line. Enter still submits through
 * the ordinary exact-command, scope and expiry checks. */
export function consentButtons(reader: Interface, redraw: () => void) {
  let command: string | undefined;
  let selected: 'deny' | 'allow' | undefined;
  const clear = () => {
    reader.write(null, {ctrl: true, name: 'e'});
    reader.write(null, {ctrl: true, name: 'u'});
  };
  return {
    get choice() { return selected; },
    prompt(next?: string) {
      if (command === next) return;
      if (command && (reader.line === command || reader.line === 'deny')) clear();
      command = next;
      selected = undefined;
    },
    key(_text: string, key: Key) {
      if (!command) return;
      // Readline processes this keystroke first. Cursor movement is harmless,
      // but edits (including Ctrl+U) invalidate the highlighted choice.
      if (selected && reader.line !== (selected === 'deny' ? 'deny' : command)) {
        selected = undefined;
        if (key.name !== 'return' && key.name !== 'enter') redraw();
      }
      if (key.ctrl || key.meta || key.shift || (key.name !== 'left' && key.name !== 'right')) return;
      if (reader.line && !selected) return;
      clear();
      selected = key.name === 'left' ? 'deny' : 'allow';
      reader.write(selected === 'deny' ? 'deny' : command);
      redraw();
    },
  };
}

/** Open the process's controlling terminal, never stdin inherited from a launcher. */
export function openForegroundPairingConsole(scope: Readonly<{account: string; registration: string; runner: string}>,
  text: PairingConsoleText): ManagedV1Console {
  let inputFd: number;
  let outputFd: number;
  try {
    inputFd = openSync('/dev/tty', 'r');
    try { outputFd = openSync('/dev/tty', 'w'); }
    catch (error) { closeSync(inputFd); throw error; }
  }
  catch { throw new Error('pairing_tty_required'); }
  if (!isatty(inputFd) || !isatty(outputFd)) {
    closeSync(inputFd); closeSync(outputFd); throw new Error('pairing_tty_required');
  }
  const input = new ReadStream(inputFd);
  const output = new WriteStream(outputFd);
  const reader = createInterface({input, output, terminal: true});
  const failure = watchPairingConsoleFailures(reader, input, output, () => reader.close());
  const dashboard = process.env.MESH_RUNNER_CONSOLE?.startsWith('/') === true &&
    existsSync(process.env.MESH_RUNNER_CONSOLE) && process.env.TERM !== 'dumb';
  let last: (() => void) | undefined;
  const buttons = consentButtons(reader, () => last?.());
  const reset = () => {
    if (!dashboard || output.destroyed) return;
    try { writeSync(outputFd, '\x1b[?1049l'); } catch { /* The controlling terminal is gone. */ }
  };
  const terminate = () => {
    reset();
    // The once listener is already removed. Preserve the normal signal exit.
    process.kill(process.pid, 'SIGTERM');
  };
  const resize = () => {
    // Node refreshes stdout on SIGWINCH, but not a separately opened tty.
    // Reuse its existing handle even when stdout is redirected.
    const tty = output as WriteStream & {_refreshSize?: () => void};
    if (!tty.destroyed) tty._refreshSize?.();
    last?.();
  };
  if (dashboard) {
    output.write('\x1b[?1049h');
    reader.setPrompt('  › ');
    input.on('keypress', buttons.key);
    process.on('SIGWINCH', resize);
    process.once('exit', reset);
    process.once('SIGTERM', terminate);
  }
  return new ManagedV1Console({isTTY: true, lines: reader, failure, dashboard,
    write: (value, frame) => {
      const consent = frame && 'command' in frame ? frame : undefined;
      const draw = () => {
        const size = dashboard ? output : process.stdout;
        let selectable = false;
        const rendered = !dashboard && consent ? value : displayFrame(value, scope.registration, scope.runner,
          size.columns || output.columns || 80, size.rows || output.rows || 24, consent ? {...consent, choice: buttons.choice} : frame,
          () => { selectable = true; });
        if (dashboard) buttons.prompt(selectable ? consent?.command : undefined);
        if (dashboard) output.write('\x1b[H\x1b[2J');
        output.write(rendered);
        if (dashboard) reader.prompt(true);
      };
      if (dashboard) last = draw;
      draw();
    },
    close: () => {
      process.off('SIGWINCH', resize);
      process.off('exit', reset);
      process.off('SIGTERM', terminate);
      input.off('keypress', buttons.key);
      last = undefined;
      reader.close(); input.destroy(); reset(); output.end();
    }},
  scope, text);
}
