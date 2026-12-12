// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// A conformance client of the local session extension (docs/local-extension.md). It reads the
// examples of docs/local-extension/vectors-v1.jsonl and plays each one against a listener: it sends
// the client's frames on the extension socket, compares every frame the server sends with the
// example's, and has a Driver carry out the steps outside the protocol (the sessions that run, the
// operator's answers in the page, a session's exit, a restart). tests/local-extension-conformance.test.ts
// is the driver for a real mesh-web in front of the native PTY host.
//
// Values the example lists in `generated` are not compared literally:
// - `credential`: the client's frames carry the driver's credential; one the server sends must be a
//   client id and a 43-character unpadded base64url secret;
// - `session.created`, `sessions[].created`: the `created` time of the named session's live
//   incarnation, as the driver started it (a session the driver did not start keeps the example's);
// - `pair.pending.code`: any 8-character code, which the operator's steps then name;
// - `output.data.data`: terminal bytes. A live data frame is obtained by having the session print a
//   line; a replay data frame stands for the whole history, any number of frames. Data frames are
//   checked for `req`, `replay` and a `seq` without gaps.
// On a connection whose hello reply enabled `output.admitted`, every data frame of a stream must follow its
// `output.admitted` frame.
// Every other value, error messages and `expires_in` included, must be equal. A step outside the
// protocol that this client does not know fails the example: none is passed over.
//
// Client frames are sent as written in the file: a number such as 9007199254740993, which a double
// cannot hold, keeps its digits (JSON.rawJSON).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';

export type Frame = Record<string, unknown> & {req?: number; event?: string};
export type Step = {from: 'client' | 'server' | 'host' | 'operator'; frame?: Frame; action?: string};
export type Vector = {id: string; title: string; generated: string[]; steps: Step[]};
export type Credential = {client_id: string; secret: string};
export type Rights = ('list' | 'output' | 'replay' | 'input' | 'resize')[];

/** What the example needs before its first frame: sessions running, and grants to the driver's client. */
export type Setup = {sessions: string[]; grants: Map<string, Rights>; restart: boolean};

/** The setup and whether the example's first step described it (that step is then not played again). */
export type Prepared = Setup & {described: boolean};

/** The side of a listener that the protocol does not reach: the PTY host, the page, the web server. */
export interface Driver {
  /** The extension socket. */
  readonly socket: string;
  /** Start the sessions (each with the agent kind `claude`), pair a client, give it the grants. With `restart`, the
   * grants are given, then the web server is stopped, each session replaced by a new incarnation, and the web server
   * started again. Called once, before the first frame. */
  prepare(setup: Setup): Promise<void>;
  /** The paired client's credential (after prepare). */
  credential(): Credential;
  /** The `created` time of the live incarnation of `name`, or undefined for a session the driver did not start. */
  created(name: string): number | undefined;
  /** Have the session print `line` (a live data frame of its streams). */
  print(name: string, line: string): void;
  /** Have the session exit. */
  exit(name: string): void;
  /** The operator answers the pairing request showing `code`. */
  decide(code: string, approve: boolean): Promise<void>;
  /** The operator removes every right of the driver's client on `name`. */
  revoke(name: string): Promise<void>;
  /** While the client does not read, make `name` print more than its stream may hold pending; resolves once the
   * session has printed it all. */
  overflow(name: string): Promise<void>;
  /** Check that no session received input or a size change. */
  untouched(): Promise<void>;
  /** Check that `name` received exactly these input lines, in order, and nothing else typed. */
  received(name: string, lines: string[]): Promise<void>;
  /** Check that `name`'s terminal size changed. */
  resized(name: string): Promise<void>;
  /** Another writer (an account switch) takes the input lease of `name`, until `releaseInput`. */
  holdInput(name: string): Promise<void>;
  /** That writer releases it. */
  releaseInput(name: string): Promise<void>;
  /** The operator sets the rights of the driver's client on `name` to exactly `rights`. */
  setRights(name: string, rights: Rights): Promise<void>;
  /** The PTY host stops answering (an output.open then waits for it), until `release`. */
  hold(): Promise<void>;
  /** The PTY host answers again. */
  release(): Promise<void>;
  /** The longest a pairing request waits, in seconds. */
  readonly pairingSeconds: number;
}

/** Parse a JSONL line, keeping as written every number a double does not hold (JSON.rawJSON). */
export function parseExact(line: string): unknown {
  type Context = {source?: string};
  const reviver = (_key: string, value: unknown, context?: Context): unknown =>
    typeof value === 'number' && context?.source !== undefined && Number(context.source) === value
      && context.source !== String(value) && /^-?\d+$/.test(context.source) && !Number.isSafeInteger(Number(context.source))
      ? (JSON as unknown as {rawJSON: (text: string) => unknown}).rawJSON(context.source) : value;
  return JSON.parse(line, reviver as Parameters<typeof JSON.parse>[1]);
}

export function readVectors(file: string): Vector[] {
  return fs.readFileSync(file, 'utf8').split('\n').filter(line => line !== '').map(line => parseExact(line) as Vector);
}

/** One connection to the extension socket, frames read one at a time. */
export class Connection {
  private buffer = '';
  private frames: (Frame | null)[] = [];
  private waiting: ((frame: Frame | null) => void) | undefined;
  private readonly socket: net.Socket;
  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf('\n'); at >= 0; at = this.buffer.indexOf('\n')) {
        this.deliver(JSON.parse(this.buffer.slice(0, at)) as Frame);
        this.buffer = this.buffer.slice(at + 1);
      }
    });
    socket.on('close', () => this.deliver(null));
    socket.on('error', () => undefined);
  }
  private deliver(frame: Frame | null): void {
    if (this.waiting) { const w = this.waiting; this.waiting = undefined; w(frame); } else this.frames.push(frame);
  }
  static open(file: string): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(file, () => resolve(new Connection(socket)));
      socket.once('error', reject);
    });
  }
  send(frame: unknown): void { this.socket.write(JSON.stringify(frame) + '\n'); }
  /** The next frame; null once the server closed the connection. */
  next(ms: number): Promise<Frame | null> {
    if (this.frames.length) return Promise.resolve(this.frames.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting = undefined; reject(new Error(`no frame within ${ms} ms`)); }, ms);
      this.waiting = frame => { clearTimeout(timer); resolve(frame); };
    });
  }
  pause(): void { this.socket.pause(); }
  resume(): void { this.socket.resume(); }
  close(): void { this.socket.destroy(); }
}

const RIGHTS = new Set(['list', 'output', 'replay', 'input', 'resize']);

/** The example's first host step, when it describes the sessions and grants; otherwise the sessions its client frames
 * name when their `created` is generated, without grants. */
export function setupOf(vector: Vector): Prepared {
  const first = vector.steps[0];
  const grants = new Map<string, Rights>();
  if (first?.from === 'host' && first.action?.startsWith('live sessions: ')) {
    const [live, granted] = first.action.slice('live sessions: '.length).split('; grants: ');
    for (const part of (granted ?? '').split(', ')) {
      const [name, rights] = part.split(' ');
      assert.ok(name && rights && rights.split('+').every(r => RIGHTS.has(r)), `${vector.id}: grant "${part}"`);
      grants.set(name, rights.split('+') as Rights);
    }
    return {sessions: live!.split(', '), grants, restart: false, described: true};
  }
  const restart = /^restart; (\w+) now runs as a new incarnation; grants: the old \1$/.exec(first?.action ?? '');
  if (first?.from === 'host' && restart) {
    grants.set(restart[1]!, ['list', 'output']);
    return {sessions: [restart[1]!], grants, restart: true, described: true};
  }
  const names = new Set<string>();
  if (vector.generated.includes('session.created')) {
    for (const step of vector.steps) {
      const session = step.from === 'client' ? (step.frame?.session as {name?: unknown} | undefined) : undefined;
      if (typeof session?.name === 'string') names.add(session.name);
    }
  }
  return {sessions: [...names], grants, restart: false, described: false};
}

const EXAMPLE_CODE = /^[A-Z2-9]{8}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** Play one example against the driver's listener; throws on the first difference. */
export async function play(vector: Vector, driver: Driver, frameMs = 15_000): Promise<void> {
  const generated = new Set(vector.generated);
  const setup = setupOf(vector);
  await driver.prepare(setup);
  const codes = new Map<string, string>();       // example pairing code -> the server's
  const streams = new Map<number, string>();     // req of an output.open -> session name
  const seen = new Map<number, number>();        // req -> data frames received
  let replaying: number | undefined;             // a stream whose history is still arriving
  let overflowed = false;                         // data frames sent before a slow_consumer are passed over
  let announcing = false;                         // the hello reply enabled output.admitted
  const admitted = new Set<number>();            // req of an output.open whose output.admitted arrived
  let line = 0;
  const where = (step: number): string => `${vector.id}, step ${step + 1}`;

  /** The example's frame with the generated values of this run. */
  const real = (frame: Frame): Frame => {
    const copy = parseExact(JSON.stringify(frame)) as Frame;
    if (generated.has('credential') && copy.op === 'hello' && copy.credential !== undefined) copy.credential = driver.credential();
    if (generated.has('session.created') && copy.session && typeof copy.session === 'object') {
      const session = copy.session as {name: string; created: unknown};
      session.created = driver.created(session.name) ?? session.created;
    }
    if (generated.has('sessions[].created') && Array.isArray(copy.sessions)) {
      for (const row of copy.sessions as {name: string; created: unknown}[]) row.created = driver.created(row.name) ?? row.created;
    }
    return copy;
  };
  const count = (frame: Frame, step: number, replay?: boolean): void => {
    assert.equal(frame.event, 'output.data', `${where(step)}: ${JSON.stringify(frame)}`);
    if (announcing) assert.ok(admitted.has(frame.req!), `${where(step)}: a data frame before output.admitted`);
    if (replay !== undefined) assert.equal(frame.replay, replay, `${where(step)}: replay flag`);
    assert.equal(frame.seq, seen.get(frame.req!) ?? 0, `${where(step)}: seq`);
    const data = Buffer.from(String(frame.data), 'base64');
    assert.ok(data.length >= 1 && data.length <= 32 * 1024, `${where(step)}: ${data.length} bytes in a data frame`);
    seen.set(frame.req!, (seen.get(frame.req!) ?? 0) + 1);
  };

  const client = await Connection.open(driver.socket);
  let wait = frameMs;
  /** The next frame that is not a replay data frame of a stream whose history is still arriving. */
  const next = async (step: number, ms = wait): Promise<Frame | null> => {
    for (;;) {
      const frame = await client.next(ms);
      if (frame?.event === 'output.data' && frame.replay && frame.req === replaying) { count(frame, step, true); continue; }
      if (frame?.req === replaying) replaying = undefined;
      return frame;
    }
  };
  try {
    for (const [at, step] of vector.steps.entries()) {
      if (at === 0 && setup.described) continue;
      if (step.from === 'client' && step.frame) {
        const frame = real(step.frame);
        if (frame.op === 'output.open') streams.set(frame.req!, (frame.session as {name: string}).name);
        client.send(frame);
        continue;
      }
      if (step.from === 'client') {
        assert.equal(step.action, 'stops reading while more than 1 MiB of output is pending', where(at));
        const name = streams.get(Math.max(...streams.keys()))!;
        client.pause();
        await driver.overflow(name);
        client.resume();
        overflowed = true;
        continue;
      }
      if (step.from === 'operator') {
        const pairing = /^(approves|refuses) the request showing ([A-Z2-9]{8})$/.exec(step.action ?? '');
        const revoke = /^revoke (\S+) for this client$/.exec(step.action ?? '');
        const rights = /^sets the rights of (\S+) for this client to (\S+)$/.exec(step.action ?? '');
        if (pairing) {
          const code = codes.get(pairing[2]!);
          assert.ok(code, `${where(at)}: no pending request showed ${pairing[2]}`);
          await driver.decide(code, pairing[1] === 'approves');
        } else if (revoke) await driver.revoke(revoke[1]!);
        else if (rights) {
          const set = rights[2]!.split('+');
          assert.ok(set.every(r => RIGHTS.has(r)), `${where(at)}: rights "${rights[2]}"`);
          await driver.setRights(rights[1]!, set as Rights);
        } else assert.fail(`${where(at)}: unknown operator step "${step.action}"`);
        continue;
      }
      if (step.from === 'host') {
        const action = step.action ?? '';
        const exits = /^(\S+) exits$/.exec(action);
        const holds = /^another writer holds (\S+)'s input$/.exec(action);
        const releases = /^the other writer releases (\S+)'s input$/.exec(action);
        const received = /^assert: (\S+) received the input lines: (.+)$/.exec(action);
        const resized = /^assert: (\S+)'s terminal was resized$/.exec(action);
        if (exits) driver.exit(exits[1]!);
        else if (step.action === `${driver.pairingSeconds} s pass without an answer`) wait = (driver.pairingSeconds + 15) * 1000;
        else if (step.action === 'assert: the PTY host received no input and no resize') await driver.untouched();
        else if (step.action === 'the PTY host stops answering') await driver.hold();
        else if (step.action === 'the PTY host answers again') await driver.release();
        else if (holds) await driver.holdInput(holds[1]!);
        else if (releases) await driver.releaseInput(releases[1]!);
        else if (received) await driver.received(received[1]!, received[2]!.split(', '));
        else if (resized) await driver.resized(resized[1]!);
        else assert.fail(`${where(at)}: unknown host step "${step.action}"`);
        continue;
      }
      // a frame of the server
      const expected = real(step.frame!);
      if (expected.event === 'output.data' && expected.replay) {
        // the history: one data frame at least, then any number until live output
        const frame = await next(at);
        assert.equal(frame?.req, expected.req, where(at));
        count(frame!, at, true);
        replaying = frame!.req;
        continue;
      }
      if (expected.event === 'output.data') {
        // a line printed now, then the live data frames of that request up to it; the stream may not be admitted yet
        // when it is first printed, so it is printed again every half second
        const name = streams.get(expected.req!)!;
        const marker = `conformance-line-${++line}`;
        driver.print(name, marker);
        let got = '';
        // the short retries cover the stream's admission; past the deadline, the expected frame never came
        const deadline = Date.now() + frameMs;
        while (!got.includes(marker)) {
          assert.ok(Date.now() < deadline, `${where(at)}: no live data frame with ${marker} within ${frameMs} ms`);
          let frame: Frame | null;
          try { frame = await next(at, 500); } catch { driver.print(name, marker); continue; }
          assert.equal(frame?.req, expected.req, `${where(at)}: ${JSON.stringify(frame)}`);
          count(frame!, at, false);
          got += Buffer.from(String(frame!.data), 'base64').toString('latin1');
        }
        continue;
      }
      let frame = await next(at);
      wait = frameMs;
      // live output of an open stream may come before the frame expected; after an overflow, the frames sent before
      // the cut
      while (frame?.event === 'output.data' && (overflowed || frame.req === expected.req)) {
        count(frame, at);
        frame = await next(at);
      }
      overflowed = false;
      assert.ok(frame, `${where(at)}: the server closed the connection`);
      if (generated.has('pair.pending.code') && expected.event === 'pair.pending') {
        assert.match(String(frame.code), EXAMPLE_CODE, `${where(at)}: pairing code`);
        codes.set(String(expected.code), String(frame.code));
        expected.code = frame.code;
      }
      if (generated.has('credential') && expected.ok === true && expected.credential !== undefined) {
        const credential = frame.credential as Credential | undefined;
        assert.ok(credential && typeof credential.client_id === 'string' && credential.client_id !== '', `${where(at)}: client id`);
        assert.match(credential.secret, SECRET, `${where(at)}: secret`);
        expected.credential = credential;
      }
      assert.deepEqual(frame, expected, where(at));
      if (expected.ok === true && Array.isArray(expected.features)) announcing = expected.features.includes('output.admitted');
      if (expected.event === 'output.admitted') admitted.add(expected.req!);
    }
  } finally {
    client.close();
  }
}
