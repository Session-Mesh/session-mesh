// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {displayFrame, type ConsoleFrame} from './runner-display.ts';
import {openSync, closeSync} from 'node:fs';
import {ReadStream, WriteStream, isatty} from 'node:tty';
import {createInterface} from 'node:readline';
import {randomBytes} from 'node:crypto';
import type {LocalPairingProvider, PairingConsentRequest} from './local-pairing-provider.ts';

export type PairingConsoleText = Readonly<{
  inviteHint: string; invitation: string; consent: string; denied: string;
  account: string; registration: string; runner: string; fingerprint: string; challenge: string;
  attempt: string;
  interactiveConsent: string; session: string; incarnation: string;
}>;
export type PairingConsoleIo = Readonly<{
  isTTY: boolean;
  lines: AsyncIterable<string>;
  write(text: string, frame?: ConsoleFrame): void;
  close(): void;
}>;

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
  private running = false;
  private stopped = false;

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

  private prompt(title: string, details: [string, string][], command: string): void {
    this.manual = null;
    const lines = [title, ...details.map(([key, value]) => key + ': ' + value), command];
    this.io.write(lines.join('\n') + '\n', {title, details, command});
  }

  async run(): Promise<void> {
    if (this.running || this.stopped) throw new Error('pairing_console_invalid');
    this.running = true;
    this.io.write(`${this.text.inviteHint}\n`);
    try {
      for await (const raw of this.io.lines) {
        const command = raw.trim();
        if (command === 'quit') break;
        if (this.pending) {
          if (command === this.pending.approveCommand || command === 'deny') {
            this.settlePending(command === this.pending.approveCommand && this.nowSeconds() < this.pending.expiry);
          }
          continue;
        }
        if (command === 'code' && this.manual && this.nowSeconds() < this.manual.until) {
          this.io.write(this.manual.text);
          continue;
        }
        if (command !== 'invite' || !this.provider) continue;
        try {
          this.manual = null;
          const invitation = await this.provider.createInvitation(this.scope.registration, this.scope.runner);
          if (this.stopped) break;
          const text = this.text.invitation + '\n' + invitation + '\n';
          this.manual = {text, until: this.nowSeconds() + 300};
          this.io.write(text, {invitation});
        } catch { if (!this.stopped) this.io.write(`${this.text.denied}\n`); }
      }
    } finally { this.close(); }
  }

  async confirm(request: PairingConsentRequest & {attemptNonce?: Uint8Array}): Promise<boolean> {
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
    return await new Promise<boolean>(resolve => {
      const delay = Math.min(60_000, (request.expiresAtSeconds - this.nowSeconds()) * 1000);
      if (delay <= 0) { resolve(false); return; }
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
    pending.resolve(approved);
  }

  close(): void {
    if (this.stopped) return;
    this.manual = null;
    this.stopped = true;
    this.settlePending(false);
    this.io.close();
  }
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
  input.on('error', () => reader.close());
  output.on('error', () => reader.close());
  return new ManagedV1Console({isTTY: true, lines: reader,
    write: (value, frame) => output.write(displayFrame(value, scope.registration, scope.runner,
      output.columns || 80, output.rows || 24, frame)),
    close: () => { reader.close(); input.destroy(); output.end(); }},
  scope, text);
}
