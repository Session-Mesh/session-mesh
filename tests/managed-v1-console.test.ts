// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import en from '../static/i18n/en.json' with {type: 'json'};
import fr from '../static/i18n/fr.json' with {type: 'json'};
import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {ManagedV1Console, supervisePairingConsole, watchPairingConsoleFailures} from '../backend/readonly-runner/managed-v1-console.ts';
import type {LocalPairingProvider} from '../backend/readonly-runner/local-pairing-provider.ts';
import {CoordinationError} from '../static/runner-coordination-client.ts';
import {serveConnections, leasedCoordination} from '../backend/readonly-runner/runner-credential.ts';

const scope = {account: 'account', registration: 'registration', runner: 'runner'};
const text = {conflict: 'Use the approved profile', inviteHint: 'Invite', invitation: 'Invitation', consent: 'Consent', denied: 'Denied',
  account: 'Account', registration: 'Registration', runner: 'Runner', fingerprint: 'Browser SHA-256',
  challenge: 'Challenge', attempt: 'Attempt', interactiveConsent: 'Allow typing and resizing',
  session: 'Session', incarnation: 'Incarnation'};
const bytes = (value: number) => Uint8Array.from({length: 32}, () => value);
const request = {...scope, browserFingerprint: bytes(1), pairingChallenge: bytes(2), expiresAtSeconds: 100};

function fixture(tty = true, nowSeconds = () => 1, dashboard = false, autoRun = true) {
  const input = new PassThrough();
  const reader = createInterface({input});
  const output = new PassThrough();
  const failure = watchPairingConsoleFailures(reader, input, output, () => reader.close());
  let written = '', closed = false;
  const frames: unknown[] = [];
  output.on('data', () => {});
  const console = new ManagedV1Console({isTTY: tty, dashboard, lines: reader, failure,
    write: (value, frame) => { frames.push(frame); written += value; output.write(value); },
    close: () => { closed = true; reader.close(); input.destroy(); output.end(); }},
  scope, text, nowSeconds);
  const provider = {createInvitation: async (registration: string, runner: string) => {
    assert.equal(registration, scope.registration);
    assert.equal(runner, scope.runner);
    return '{"invite":1}';
  }, hasActiveApproval: async () => false, authorize: async () => null} satisfies LocalPairingProvider;
  console.setProvider(provider);
  const running = autoRun ? console.run() : undefined;
  return {console, input, output, frames, running, get written() { return written; }, get closed() { return closed; }};
}

async function until(check: () => boolean) {
  for (let n = 0; n < 100 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.ok(check());
}

function waitForInvite(signal: AbortSignal, onInvite: () => void): Promise<void> {
  return serveConnections(true, signal, async () => {
    onInvite();
    await new Promise<never>((_, reject) => {
      const onAbort = () => reject(new CoordinationError('invite', true, signal.reason));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, {once: true});
    });
  }, () => assert.fail('shutdown must not reset an invitation wait'));
}

test('one-use invitation and explicit local command approve only the shown tuple', async () => {
  const f = fixture();
  f.input.write('invite\n');
  await until(() => f.written.includes('{"invite":1}'));
  assert.equal(await f.console.confirm({...request, runner: 'other'}), false);
  const pending = f.console.confirm(request);
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  f.input.write('approve\n');
  const command = /approve [0-9a-f]{16}/.exec(f.written)![0];
  f.input.write(`${command}\n`);
  assert.equal(await pending, true);
  f.console.close();
  await f.running;
  assert.equal(f.closed, true);
});

test('no foreground TTY, expiry, or lost operator input can grant consent', async () => {
  assert.throws(() => new ManagedV1Console({isTTY: false,
    lines: {async *[Symbol.asyncIterator]() {}}, write: () => {}, close: () => {}},
  scope, text), /pairing_tty_required/);
  const f = fixture(true, () => 100);
  assert.equal(await f.console.confirm(request), false);
  f.console.close();
  await f.running;

  const abandoned = fixture();
  const pending = abandoned.console.confirm(request);
  abandoned.console.close();
  assert.equal(await pending, false);
  await abandoned.running;
});

test('quit during consent denies the request and closes the console', async () => {
  const f = fixture();
  const pending = f.console.confirm(request);
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  f.input.write('quit\n');
  assert.equal(await pending, false);
  await f.running;
  assert.equal(f.closed, true);
});

test('a readline error before run starts remains a terminal failure', async () => {
  const f = fixture(true, () => 1, false, false);
  const terminalError = new Error('TTY input failed during console setup');
  f.input.emit('error', terminalError);
  await assert.rejects(f.console.run(), (error: unknown) => error === terminalError);
  assert.equal(f.closed, true);
});

test('supervised invitation quit is clean but TTY errors fail with their original error', async () => {
  const quit = fixture(true, () => 1, false, false);
  const quitController = new AbortController();
  let quitAttempts = 0;
  const quitRun = supervisePairingConsole(quit.console, quitController,
    () => waitForInvite(quitController.signal, () => { quitAttempts++; }));
  await until(() => quitAttempts === 1);
  quit.input.write('quit\n');
  await quitRun;
  assert.equal(quit.closed, true);

  for (const stream of ['input', 'output']) {
    const failed = fixture(true, () => 1, false, false);
    const controller = new AbortController();
    const terminalError = new Error(`TTY ${stream} failure`);
    let attempts = 0;
    const running = supervisePairingConsole(failed.console, controller,
      () => waitForInvite(controller.signal, () => { attempts++; }));
    await until(() => attempts === 1);
    if (stream === 'input') failed.input.emit('error', terminalError);
    else failed.output.emit('error', terminalError);
    await assert.rejects(running, (error: unknown) => error === terminalError);
    assert.equal(failed.closed, true);
  }
});

test('a synchronous terminal write failure rejects console supervision', async () => {
  const error = new Error('TTY invitation write failed');
  const input = new PassThrough();
  const reader = createInterface({input});
  const console = new ManagedV1Console({isTTY: true, lines: reader,
    write: (_value, frame) => { if (frame && 'invitation' in frame) throw error; },
    close: () => { reader.close(); input.destroy(); }}, scope, text);
  console.setProvider({createInvitation: async () => '{"invite":1}',
    hasActiveApproval: async () => false, authorize: async () => null});
  const controller = new AbortController();
  let attempts = 0;
  const running = supervisePairingConsole(console, controller,
    () => waitForInvite(controller.signal, () => { attempts++; }));
  await until(() => attempts === 1);
  input.write('invite\n');
  await assert.rejects(running, (caught: unknown) => caught === error);
});

test('console cleanup cannot replace the first runner failure', async () => {
  const firstError = new Error('uncertain credential renewal');
  const closeError = new Error('terminal close failed later');
  const console = {run: async () => {}, close: () => { throw closeError; }};
  await assert.rejects(supervisePairingConsole(console, new AbortController(), async () => {
    throw firstError;
  }), (caught: unknown) => caught === firstError);
});

test('quitting during uncertain credential renewal keeps the issuance failure terminal', async () => {
  const f = fixture(true, () => 1, false, false);
  const controller = new AbortController();
  const renewalError = new Error('runner_credential_unavailable');
  let issueCalls = 0;
  const coordination = leasedCoordination(async () => {
    issueCalls++;
    await new Promise<never>((_, reject) => {
      const onAbort = () => reject(renewalError);
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, {once: true});
    });
    return {async invite() { return 'unused'; }, async accept() { return null; },
      async submit() {}, async receive() { return []; }};
  });
  const running = supervisePairingConsole(f.console, controller, () => serveConnections(true,
    controller.signal, async () => { await coordination.invite('runner', 'registration'); },
    () => assert.fail('uncertain renewal must not reset or retry')));
  await until(() => issueCalls === 1);
  f.input.write('quit\n');
  await assert.rejects(running, (error: unknown) => error === renewalError);
  assert.equal(issueCalls, 1, 'uncertain credential issuance is not retried');
});

test('unanswered consent expires; stale approval cannot approve a later request', async () => {
  const f = fixture(true, () => 1.999);
  const expired = f.console.confirm({...request, expiresAtSeconds: 2});
  await until(() => /approve [0-9a-f]{16}/.test(f.written));
  const stale = /approve [0-9a-f]{16}/.exec(f.written)![0];
  assert.equal(await expired, false);
  const fresh = f.console.confirm(request);
  await until(() => (f.written.match(/approve [0-9a-f]{16}/g) ?? []).length === 2);
  f.input.write(`${stale}\n`);
  const current = (f.written.match(/approve [0-9a-f]{16}/g) ?? [])[1]!;
  assert.notEqual(current, stale);
  f.input.write(`${current}\n`);
  assert.equal(await fresh, true);
  f.console.close(); await f.running;
});

test('deny frees the next request; close wins over queued approval', async () => {
  const f = fixture();
  const denied = f.console.confirm(request);
  f.input.write('deny\n');
  assert.equal(await denied, false);
  const pending = f.console.confirm(request);
  await until(() => (f.written.match(/approve [0-9a-f]{16}/g) ?? []).length === 2);
  const command = (f.written.match(/approve [0-9a-f]{16}/g) ?? [])[1]!;
  f.input.write(`${command}\n`);
  f.console.close();
  assert.equal(await pending, false);
  await f.running;
});

test('scope labels with terminal control characters cannot be displayed', () => {
  assert.throws(() => new ManagedV1Console({isTTY: true,
    lines: {async *[Symbol.asyncIterator]() {}}, write: () => {}, close: () => {}},
  {...scope, account: 'account\x1b[2J'}, text), /pairing_scope_invalid/);
});

test('code shows the current invitation without creating another one and expires', async () => {
  let now = 1;
  const f = fixture(true, () => now);
  f.input.write('invite\n');
  await until(() => f.written.includes('{"invite":1}'));
  f.input.write('code\n');
  await until(() => f.written.split('{"invite":1}').length === 3);
  now = 301;
  f.input.write('code\nquit\n');
  await f.running;
  assert.equal(f.written.split('{"invite":1}').length, 3);
});

test('a late invitation result cannot print after closing the console', async () => {
  let release!: (value: string) => void;
  let finishWork!: () => void;
  const input = new PassThrough();
  const reader = createInterface({input});
  let written = '';
  const console = new ManagedV1Console({isTTY: true, lines: reader,
    write: value => { written += value; }, close: () => { reader.close(); input.destroy(); }}, scope, text);
  console.setProvider({createInvitation: () => new Promise(resolve => { release = resolve; }),
    hasActiveApproval: async () => false, authorize: async () => null});
  const controller = new AbortController();
  const work = new Promise<void>(resolve => { finishWork = resolve; });
  const running = supervisePairingConsole(console, controller, () => work);
  input.write('invite\n');
  await until(() => release !== undefined);
  finishWork();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([running, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('console shutdown waited for a late invitation result')), 100);
    })]);
  } finally { if (timeout) clearTimeout(timeout); }
  release('{"invite":1}');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(written.includes('{"invite":1}'), false);
});

test('a late rejected invitation does not process queued commands after close', async () => {
  let rejectInvitation!: (error: Error) => void;
  let calls = 0;
  const input = new PassThrough();
  const reader = createInterface({input});
  const console = new ManagedV1Console({isTTY: true, lines: reader,
    write: () => {}, close: () => { reader.close(); input.destroy(); }}, scope, text);
  console.setProvider({createInvitation: () => {
    calls++;
    return new Promise<string>((_, reject) => { rejectInvitation = reject; });
  }, hasActiveApproval: async () => false, authorize: async () => null});
  const running = console.run();
  input.write('invite\n');
  await until(() => calls === 1);
  input.write('invite\n');
  await new Promise(resolve => setImmediate(resolve));
  console.close();
  await running;
  rejectInvitation(new Error('late invitation failure'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1, 'closed input must not drain a queued invite');
});

test('interactive control needs a separate exact TTY approval and closes with the console', async () => {
  const f = fixture();
  const request = {name: 'one', created: 12, browserFingerprint: bytes(3)};
  assert.equal(await f.console.confirmInteractive({...request, name: 'bad\x1b[2J'}), false);
  const pending = f.console.confirmInteractive(request);
  await until(() => /control [0-9a-f]{16}/.test(f.written));
  assert.match(f.written, /Allow typing and resizing/);
  assert.match(f.written, /Session: one/);
  assert.match(f.written, /Incarnation: 12/);
  f.input.write('approve\n');
  assert.equal(f.written.includes('control '), true);
  const command = /control [0-9a-f]{16}/.exec(f.written)![0];
  f.input.write(`${command}\n`);
  assert.equal(await pending, true);
  const abandoned = f.console.confirmInteractive(request);
  f.console.close();
  assert.equal(await abandoned, false);
  await f.running;
});

test('QR carries only a scoped invitation in an HTTPS fragment', async () => {
  const {invitationLink} = await import('../backend/readonly-runner/runner-display.ts');
  const {prefill} = await import('../static/runner-invitation-link.ts');
  const key = 'A'.repeat(43);
  const qr = JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: key});
  const app = 'https://app.example.test/app/';
  const target = {registrationId: 'reg', runnerId: 'runner'};
  const url = new URL(invitationLink(app, 'reg', 'runner', qr));
  const scan = {fragment: url.hash, scanned: Date.now()};
  url.hash = '';
  assert.equal(url.href, app);
  assert.equal(prefill(scan, target), qr);
  assert.equal(prefill(scan, {...target, registrationId: 'other'}), '');
  assert.equal(prefill(scan, {...target, runnerId: 'other'}), '');
  assert.equal(prefill({...scan, scanned: Date.now() - 300000}, target), '');
  assert.equal(prefill({...scan, fragment: scan.fragment + '.extra'}, target), '');
  assert.throws(() => invitationLink('http://app.example.test/app/', 'reg', 'runner', qr));
  assert.throws(() => invitationLink(app + '?q=1', 'reg', 'runner', qr));
});

test('Miaou displays the QR and intact consent commands, with a narrow terminal fallback',
  {skip: !process.env.MESH_RUNNER_CONSOLE}, async () => {
    const {displayFrame} = await import('../backend/readonly-runner/runner-display.ts');
    const before = process.env.MESH_RUNNER_APP_URL;
    process.env.MESH_RUNNER_APP_URL = 'https://app.example.test/app/';
    try {
      const key = 'A'.repeat(43);
      const invitation = JSON.stringify({version: 1, runner_public_key: key, pairing_challenge: key});
      for (const cols of [35, 120]) {
        const rendered = displayFrame(invitation + '\n', 'reg', 'runner', cols, 50, {invitation});
        assert.equal(rendered.includes(invitation), cols === 35);
        if (cols === 120) assert.ok(rendered.includes('code'));
        assert.equal(/[▀▄█]/.test(rendered), cols === 120);
        for (const command of ['approve 1234567890abcdef', 'control 0123456789abcdef']) {
          const pin = 'ab'.repeat(32);
          const prompt = displayFrame('Consent\nFingerprint: ' + pin + '\n' + command + '\n',
            'reg', 'runner', cols, 50, {title: 'Consent', details: [['Fingerprint', pin]], command});
          assert.ok(prompt.includes('Session Mesh'));
          assert.ok(prompt.includes(pin));
          assert.ok(prompt.includes(command));
          assert.ok(prompt.includes('deny'));
          assert.equal(prompt.includes('[ ← '), cols === 120);
          assert.equal(prompt.includes(' → ]'), cols === 120);
        }
      }
    } finally {
      if (before === undefined) delete process.env.MESH_RUNNER_APP_URL;
      else process.env.MESH_RUNNER_APP_URL = before;
    }
  });

for (const [language, strings] of Object.entries({en, fr})) test(
  `a short console keeps the comparison and approval command within the visible rows (${language})`,
  {skip: !process.env.MESH_RUNNER_CONSOLE}, async () => {
    const {displayFrame} = await import('../backend/readonly-runner/runner-display.ts');
    const cols = 35, rows = 12;
    const fingerprint = 'ab'.repeat(32);
    const command = 'approve 1234567890abcdef';
    const title = 'Compare both fingerprints. If they match, type the exact command below or deny.';
    const previous = process.env.LANGUAGE;
    let rendered: string;
    try {
      process.env.LANGUAGE = language;
      rendered = displayFrame('', scope.registration, scope.runner, cols, rows, {title, command, details: [
        [text.account, scope.account], [text.registration, scope.registration], [text.runner, scope.runner],
        [strings['runnerPairing.fingerprint'], fingerprint], [text.challenge, 'cd'.repeat(32)], [text.attempt, 'ef'.repeat(32)],
      ]});
    } finally {
      if (previous === undefined) delete process.env.LANGUAGE;
      else process.env.LANGUAGE = previous;
    }
    const lines = rendered.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
    const screen = lines.flatMap(line => line.match(new RegExp(`.{1,${cols}}`, 'gu')) ?? ['']).slice(-rows).join('');
    assert.ok(screen.includes(title));
    assert.ok(screen.includes(fingerprint.toUpperCase().match(/../g)!.join(':')));
    assert.ok(screen.includes(command));
  });

test('dashboard follows actual transitions, preserves prompts and drops invitation material', async () => {
  const f = fixture(true, () => 1, true);
  try {
    f.console.progress('waiting');
    f.input.write('i\n');
    await until(() => f.written.includes('{"invite":1}'));
    const count = f.frames.length;
    f.console.progress('waiting');
    assert.equal(f.frames.length, count);
    f.console.progress('negotiating');
    const approval = f.console.confirm(request);
    const prompt = f.frames.at(-1);
    f.input.write('h\n');
    f.console.progress('paired', 'AA');
    assert.equal(f.frames.at(-1), prompt);
    f.input.write(/approve [0-9a-f]{16}/.exec(f.written)![0] + '\n');
    assert.ok(await approval);
    f.console.progress('viewing', 'demo');
    f.console.progress('control');
    assert.deepEqual(f.frames.at(-1), {account: scope.account, peer: 'AA', session: 'demo',
      phase: 'control', recent: ['viewing', 'paired', 'negotiating']});
  } finally { f.console.close(); await f.running; }
});

for (const mode of ["tty", "redirected", "dumb"]) {
  const redirected = mode === "redirected";
  test(`resize uses live dimensions without leaking descriptors (${mode})`, {
    skip: process.platform !== 'linux',
  }, async () => {
    const {execFile} = await import('node:child_process');
    // cat echoes the renderer input, so this checks geometry without a particular QR encoder.
    const program = `
      import {openForegroundPairingConsole} from "./backend/readonly-runner/managed-v1-console.ts";
      import {execFileSync} from "node:child_process";
      const ui = openForegroundPairingConsole({runner:"test",registration:"demo",account:"demo"},
        {inviteHint:"ready", invitation:"fixture"});
      const {readdirSync} = await import("node:fs");
      let count = 0;
      ui.setProvider({createInvitation: async () => {
        count++;
        const resized = new Promise(resolve => process.once("SIGWINCH", resolve));
        const resize = () => execFileSync("stty", ["cols","120","rows","50"], {stdio:"inherit"});
        // Plain mode renders on the next command. Dashboard mode must redraw
        // the already visible invitation without a second command.
        if (process.env.TERM === "dumb") resize();
        else setImmediate(resize);
        if (process.env.TERM === "dumb") await resized;
        resized.then(() => setImmediate(async () => {
          execFileSync("echo", ["END_FIRST_RESIZE"], {stdio:["ignore",2,2]});
          const descriptors = () => readdirSync("/proc/self/fd").length;
          const before = descriptors();
          for (let n = 0; n < 10; n++) {
            process.emit("SIGWINCH");
            await new Promise(resolve => setImmediate(resolve));
          }
          if (descriptors() > before + 1) process.exitCode = 1;
          ui.close();
        }));
        return "synthetic";
      }});
      await ui.run();
      if (count !== 1) process.exitCode = 1;
    `;
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile('script', ['-qec',
        `stty cols 80 rows 24; exec node --experimental-strip-types --input-type=module -e '${program}'${redirected ? ' >/dev/null' : ''}`, '/dev/null'],
      {encoding: 'utf8', timeout: 8000, env: {...process.env, TERM: mode === 'dumb' ? 'dumb' : 'xterm', MESH_RUNNER_CONSOLE: '/bin/cat'}},
      (error, stdout) => error ? reject(new Error(stdout, {cause: error})) : resolve(stdout));
      // Keep input open until SIGWINCH closes the console. Otherwise script can
      // forward EOF to readline before a slow stty finishes the resize.
      child.stdin!.on('error', reject);
      child.stdin!.write('invite\n');
    });
    if (mode !== "dumb") assert.match(output, /fixture[^\r\n]*"cols":80,"rows":24/);
    assert.match(output.split("END_FIRST_RESIZE")[0], /fixture[^\r\n]*"cols":120,"rows":50/);
  });
}

test('SIGTERM restores the foreground screen and retains signal termination', {
  skip: process.platform !== 'linux',
}, async () => {
  const {spawnSync} = await import('node:child_process');
  const program = `
    import {openForegroundPairingConsole} from "./backend/readonly-runner/managed-v1-console.ts";
    openForegroundPairingConsole({runner:"test",registration:"demo",account:"demo"}, {});
    process.kill(process.pid, "SIGTERM");
  `;
  const result = spawnSync('script', ['-qec', `exec node --experimental-strip-types --input-type=module -e '${program}'`, '/dev/null'],
    {encoding: 'utf8', timeout: 5000, env: {...process.env, TERM: 'xterm', MESH_RUNNER_CONSOLE: '/bin/true'}});
  assert.equal(result.status, 143, result.stdout);
  assert.match(result.stdout, /\x1b\[\?1049h[\s\S]*\x1b\[\?1049l/);
});

test('listening again clears the previous browser and session from the dashboard', async () => {
  const f = fixture(true, () => 1, true);
  try {
    f.console.progress('paired', 'old-peer');
    f.console.progress('viewing', 'old-session');
    f.console.progress('connecting');
    assert.doesNotMatch(JSON.stringify(f.frames.at(-1)), /old-peer|old-session/);
  } finally { f.console.close(); await f.running; }
});

test('Miaou arrows only prepare the current consent and never submit it', async () => {
  const {consentButtons} = await import('../backend/readonly-runner/managed-v1-console.ts');
  const originalTerm = process.env.TERM;
  process.env.TERM = 'xterm';
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const reader = createInterface({input, output, terminal: true});
  const buttons = consentButtons(reader, () => {});
  input.on('keypress', buttons.key);
  const lines: string[] = [];
  reader.on('line', line => lines.push(line));
  try {
    buttons.prompt('approve 1234567890abcdef');
    input.write('\x1b[C');
    assert.equal(buttons.choice, 'allow');
    assert.equal(reader.line, 'approve 1234567890abcdef');
    assert.deepEqual(lines, []);
    input.write('\x1b[D');
    assert.equal(reader.line, 'deny');
    input.write('\x1b[C');
    input.write('\x1b[H');
    assert.equal(buttons.choice, 'allow');
    buttons.prompt(undefined);
    assert.equal(reader.line, '');
    buttons.prompt('control fedcba0987654321');
    input.write('\r');
    assert.deepEqual(lines, ['']);
    input.write('\x1b[C');
    input.write('\r');
    assert.deepEqual(lines, ['', 'control fedcba0987654321']);
    input.write('\x1b[C');
    input.write('\x15');
    assert.equal(buttons.choice, undefined);
    assert.equal(reader.line, '');
    input.write('manual');
    input.write('\x1b[D');
    assert.equal(reader.line, 'manual');
  } finally {
    reader.close();
    if (originalTerm === undefined) delete process.env.TERM;
    else process.env.TERM = originalTerm;
  }
});

for (const mode of ['wide', 'narrow', 'dumb', 'echo']) test(`Miaou foreground consent in a real TTY (${mode})`, {
  skip: process.platform !== 'linux' || !process.env.MESH_RUNNER_CONSOLE,
}, async () => {
  const {execFile} = await import('node:child_process');
  const program = `
    import {openForegroundPairingConsole} from "./backend/readonly-runner/managed-v1-console.ts";
    const ui = openForegroundPairingConsole(${JSON.stringify(scope)}, ${JSON.stringify({...text, consent: mode === 'echo' ? '[ ← fake → ]' : text.consent})});
    ui.setProvider({createInvitation: async () => "unused"});
    const running = ui.run();
    const approved = await ui.confirm({...${JSON.stringify(scope)}, browserFingerprint:new Uint8Array(32),
      pairingChallenge:new Uint8Array(32), expiresAtSeconds:Math.floor(Date.now()/1000)+30});
    ui.close();
    await running;
    console.log("DECISION " + String(approved));
  `;
  const result = await new Promise<string>((resolve, reject) => {
    const child = execFile('script', ['-qec',
      `stty cols ${mode === 'narrow' ? 35 : 100} rows 30; exec node --experimental-strip-types --input-type=module -e '${program}'`,
      '/dev/null'], {timeout: 9000, env: {...process.env, TERM: mode === 'dumb' ? 'dumb' : 'xterm',
        ...(mode === 'echo' ? {MESH_RUNNER_CONSOLE: '/bin/cat'} : {})}},
    (error, stdout) => error ? reject(error) : resolve(stdout));
    let seen = '', sent = false;
    child.stdout!.on('data', chunk => {
      seen += chunk;
      if (!sent && /approve [0-9a-f]{16}/.test(seen)) {
        sent = true;
        child.stdin!.write('\x1b[C\r' + (mode === 'wide' ? '' : 'deny\r'));
      }
    });
  });
  assert.equal(result.includes('[ ← '), mode === 'wide' || mode === 'echo');
  assert.match(result, mode === 'wide' ? /DECISION true/ : /DECISION false/);
});

test('conflict guidance survives the listening reset and clears at the next attempt', async () => {
  for (const dashboard of [false, true]) {
    const f = fixture(true, () => 1, dashboard);
    f.console.progress('negotiating');
    f.console.approvalConflict();
    f.console.progress('connecting');
    f.console.progress('waiting');
    assert.match(f.written, /Use the approved profile/);
    if (dashboard) {
      assert.equal((f.frames.at(-1) as {notice?: string}).notice, text.conflict);
      f.console.progress('negotiating');
      assert.equal((f.frames.at(-1) as {notice?: string}).notice, undefined);
    }
    f.console.close();
    await f.running;
  }
});
