// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';

const MAX_CAPABILITY_BYTES = 4096;
const MAX_CONFIG_BYTES = 16 * 1024;
const CAPABILITY_TIMEOUT_MS = 15_000;

function usage() { throw new Error('usage'); }

function options(argv) {
  if (argv.length !== 4 || argv[0] !== '--runner' || argv[2] !== '--provider' ||
      !isAbsolute(argv[1]) || !isAbsolute(argv[3])) usage();
  return {runner: argv[1], provider: argv[3]};
}

function safeId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function fingerprint(value) {
  if (typeof value !== 'string' || !/^(?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(value)) {
    throw new Error('invalid_configuration');
  }
  return value.toUpperCase();
}

async function readLaunchConfig() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_CONFIG_BYTES) throw new Error('invalid_configuration');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.endsWith('\n') || raw.indexOf('\n') !== raw.length - 1) throw new Error('invalid_configuration');
  let config;
  try { config = JSON.parse(raw.slice(0, -1)); } catch { throw new Error('invalid_configuration'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid_configuration');
  const required = ['url', 'runnerId', 'registrationId', 'name', 'created', 'socketPath',
    'certificatePath', 'privateKeyPath', 'localFingerprint', 'allowedPrivateCidrs'];
  const allowed = new Set([...required, 'allowedSessions']);
  if (Object.keys(config).some(key => !allowed.has(key)) || required.some(key => config[key] === undefined)) {
    throw new Error('invalid_configuration');
  }
  return config;
}

async function capability(provider, args) {
  const child = spawn(provider, args, {stdio: ['ignore', 'ignore', 'ignore', 'pipe']});
  const closed = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('capability_unavailable')));
    child.once('close', code => resolve(code));
  });
  const chunks = [];
  let bytes = 0;
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdio[3].destroy();
      reject(new Error('capability_unavailable'));
    }, CAPABILITY_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([(async () => {
      for await (const chunk of child.stdio[3]) {
        bytes += chunk.length;
        if (bytes > MAX_CAPABILITY_BYTES) {
          child.kill('SIGKILL');
          throw new Error('capability_invalid');
        }
        chunks.push(chunk);
      }
      return await closed;
    })(), timedOut]);
    const raw = Buffer.concat(chunks);
    for (const chunk of chunks) chunk.fill(0);
    const text = raw.toString('utf8');
    raw.fill(0);
    if (result !== 0 || !text.endsWith('\n') || text.slice(0, -1).length < 1 ||
        /[\r\n\0-\x1f\x7f]/.test(text.slice(0, -1))) throw new Error('capability_unavailable');
    return text.slice(0, -1);
  } finally {
    clearTimeout(timer);
    for (const chunk of chunks) chunk.fill(0);
  }
}

async function run() {
  const {runner, provider} = options(process.argv.slice(2));
  const input = await readLaunchConfig();
  for (const key of ['socketPath', 'certificatePath', 'privateKeyPath']) {
    if (typeof input[key] !== 'string' || !isAbsolute(input[key])) throw new Error('invalid_configuration');
  }
  if (!safeId(input.runnerId) || !safeId(input.registrationId) ||
      typeof input.name !== 'string' || !input.name || Buffer.byteLength(input.name) > 128 ||
      /[\r\n\0]/.test(input.name) || typeof input.created !== 'number' ||
      !Number.isFinite(input.created) || input.created <= 0) throw new Error('invalid_configuration');
  let url;
  try { url = new URL(input.url); } catch { throw new Error('invalid_configuration'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('invalid_configuration');
  }
  if (!Array.isArray(input.allowedPrivateCidrs) || input.allowedPrivateCidrs.length > 16 ||
      input.allowedPrivateCidrs.some(value => typeof value !== 'string')) throw new Error('invalid_configuration');
  let allowedSessions;
  if (input.allowedSessions !== undefined) {
    if (!Array.isArray(input.allowedSessions) || input.allowedSessions.length > 256) throw new Error('invalid_configuration');
    allowedSessions = input.allowedSessions.map(session => {
      if (!session || typeof session !== 'object' || Array.isArray(session) ||
          Object.keys(session).some(key => key !== 'name' && key !== 'created') ||
          typeof session.name !== 'string' || !session.name || Buffer.byteLength(session.name) > 128 ||
          /[\r\n\0]/.test(session.name) || typeof session.created !== 'number' ||
          !Number.isFinite(session.created) || session.created <= 0) throw new Error('invalid_configuration');
      return {name: session.name, created: session.created};
    });
    if (new Set(allowedSessions.map(({name, created}) => `${name}\0${created}`)).size !== allowedSessions.length) {
      throw new Error('invalid_configuration');
    }
  }
  fingerprint(input.localFingerprint);
  if (!Array.isArray(input.allowedPrivateCidrs) || input.allowedPrivateCidrs.length > 16 ||
      input.allowedPrivateCidrs.some(value => typeof value !== 'string' || value.length > 64 || /[\r\n\0]/.test(value))) {
    throw new Error('invalid_configuration');
  }
  const managed = {
    version: 1,
    url: url.origin,
    bearer: 'x'.repeat(MAX_CAPABILITY_BYTES),
    runnerId: input.runnerId,
    registrationId: input.registrationId,
    name: input.name,
    created: input.created,
    socketPath: input.socketPath,
    localFingerprint: fingerprint(input.localFingerprint),
    certificatePath: input.certificatePath,
    privateKeyPath: input.privateKeyPath,
    ...(allowedSessions === undefined ? {} : {allowedSessions}),
    allowedPrivateCidrs: input.allowedPrivateCidrs,
  };
  if (Buffer.byteLength(`${JSON.stringify(managed)}\n`) > MAX_CONFIG_BYTES) throw new Error('invalid_configuration');
  managed.bearer = await capability(provider, [input.url, input.runnerId, input.registrationId]);
  let line = `${JSON.stringify(managed)}\n`;
  managed.bearer = '';
  if (Buffer.byteLength(line) > MAX_CONFIG_BYTES) throw new Error('invalid_configuration');
  const payload = Buffer.from(line, 'utf8');
  line = '';
  const child = spawn(runner, ['--managed'], {stdio: ['pipe', 'inherit', 'inherit']});
  const closed = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('runner_unavailable')));
    child.once('close', (code, signal) => resolve([code, signal]));
  });
  child.stdin.end(payload, () => payload.fill(0));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handlers = new Map(signals.map(signal => [signal, () => { if (!child.killed) child.kill(signal); }]));
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const [code, signal] = await closed;
  for (const [name, handler] of handlers) process.removeListener(name, handler);
  process.exitCode = code ?? (signal ? 1 : 0);
}

run().catch(error => {
  const message = error?.message === 'usage' ? 'usage'
    : error?.message === 'capability_unavailable' ? 'capability_unavailable' : 'launch_failed';
  process.stderr.write(`mesh-managed-runner-launch: ${message}\n`);
  process.exitCode = 1;
});
