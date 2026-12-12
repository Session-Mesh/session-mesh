// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import {readFile} from 'node:fs/promises';
import {connect, type Socket} from 'node:net';
import {PtyFrameReader, type PtyFrame} from './frame-reader.ts';
import {closeDataChannelGracefully} from './channel-lifecycle.ts';
import {dirname, isAbsolute, resolve} from 'node:path';
import {
  HashAlgorithm, RTCCertificate, RTCPeerConnection, SignatureAlgorithm,
  type RTCDataChannel, type RTCIceServer, type RTCSessionDescriptionInit,
} from 'werift';

const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_SIGNAL_BYTES = 256 * 1024;
const MAX_CONTROL_FRAME_BYTES = 256 * 1024;
const MAX_DATA_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_PTY_BYTES = MAX_DATA_FRAME_BYTES + MAX_CONTROL_FRAME_BYTES + 64 * 1024;
const PAUSE_PTY_AT_BYTES = MAX_DATA_FRAME_BYTES + MAX_CONTROL_FRAME_BYTES;
const DATA_CHANNEL_CHUNK_BYTES = 16 * 1024;
const DATA_CHANNEL_HIGH_WATER_BYTES = 256 * 1024;
const DATA_CHANNEL_DRAIN_TIMEOUT_MS = 30_000;
const HISTORY_END_FRAME = '{"t":"history_end"}';

type RunnerConfig = {
  version: 1;
  name: string;
  created: number;
  socketPath: string;
  localFingerprint: string;
  remoteFingerprint: string;
  certificatePath: string;
  privateKeyPath: string;
  iceServers?: RTCIceServer[];
};

function fail(code: string): never {
  throw new Error(code);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_object');
  return value as Record<string, unknown>;
}

function pin(value: unknown): string {
  if (typeof value !== 'string' || !/^(?:[\da-f]{2}:){31}[\da-f]{2}$/i.test(value)) fail('invalid_sha256_fingerprint');
  return value.replaceAll(':', '').toUpperCase();
}

function sdpFingerprint(sdp: string): string {
  if (Buffer.byteLength(sdp, 'utf8') > MAX_SIGNAL_BYTES) fail('sdp_too_large');
  const rows = sdp.split(/\r\n|\n|\r/).filter(row => row.toLowerCase().startsWith('a=fingerprint:'));
  if (rows.length === 0) fail('sdp_fingerprint_missing');
  const fingerprints = rows.map(row => {
    const [algorithm, value, ...extra] = row.slice(row.indexOf(':') + 1).trim().split(/\s+/);
    if (algorithm?.toLowerCase() !== 'sha-256' || extra.length !== 0) fail('sdp_fingerprint_unsupported');
    return pin(value);
  });
  if (new Set(fingerprints).size !== 1) fail('sdp_fingerprint_conflict');
  return fingerprints[0]!;
}

function verifyRemoteSdp(description: RTCSessionDescriptionInit, expected: string): void {
  if (description.type !== 'offer' || typeof description.sdp !== 'string') fail('invalid_offer');
  if (sdpFingerprint(description.sdp) !== expected) fail('remote_fingerprint_mismatch');
}

function encodeFrame(kind: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(kind, 0, 'latin1');
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

async function connectedSocket(path: string): Promise<Socket> {
  const socket = connect(path);
  await new Promise<void>((resolveConnect, reject) => {
    socket.once('connect', resolveConnect);
    socket.once('error', reject);
  });
  return socket;
}

async function sendSocket(socket: Socket, data: Buffer): Promise<void> {
  if (socket.destroyed) fail('pty_socket_closed');
  if (!socket.write(data)) await new Promise<void>((resolveDrain, reject) => {
    socket.once('drain', resolveDrain);
    socket.once('error', reject);
  });
}

async function waitDataChannelOpen(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState === 'open') return;
  if (channel.readyState !== 'connecting') fail('data_channel_unavailable');
  await new Promise<void>((resolveOpen, reject) => {
    const timeout = setTimeout(() => reject(new Error('data_channel_open_timeout')), 30_000);
    channel.onopen = () => { clearTimeout(timeout); resolveOpen(); };
    channel.onclose = () => { clearTimeout(timeout); reject(new Error('data_channel_closed')); };
  });
}

async function sendBounded(channel: RTCDataChannel, data: Buffer): Promise<void> {
  for (let offset = 0; offset < data.length; offset += DATA_CHANNEL_CHUNK_BYTES) {
    const chunk = data.subarray(offset, Math.min(offset + DATA_CHANNEL_CHUNK_BYTES, data.length));
    if (channel.readyState !== 'open') fail('data_channel_unavailable');
    channel.send(chunk);
    const deadline = Date.now() + DATA_CHANNEL_DRAIN_TIMEOUT_MS;
    while (channel.bufferedAmount > DATA_CHANNEL_HIGH_WATER_BYTES) {
      if (channel.readyState !== 'open') fail('data_channel_unavailable');
      if (Date.now() >= deadline) fail('data_channel_backpressure_timeout');
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10));
    }
  }
}

async function sendHistoryEnd(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState !== 'open') fail('data_channel_unavailable');
  channel.send(HISTORY_END_FRAME);
}

async function observe(config: RunnerConfig, channel: RTCDataChannel): Promise<void> {
  const socket = await connectedSocket(config.socketPath);
  try {
    const reader = new PtyFrameReader(socket, {controlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      dataFrameBytes: MAX_DATA_FRAME_BYTES, bufferedBytes: MAX_BUFFERED_PTY_BYTES,
      pauseAtBytes: PAUSE_PTY_AT_BYTES});
    channel.onclose = () => reader.abort(new Error('data_channel_closed'));
    const next = (): Promise<PtyFrame> => reader.next();
    const request = Buffer.from(JSON.stringify({op: 'observe', name: config.name, created: config.created, replay: 'snapshot'}));
    await sendSocket(socket, encodeFrame('C', request));
    const control = await next();
    if (control.kind !== 'C') fail('pty_observe_reply_invalid');
    let response: Record<string, unknown>;
    try { response = asObject(JSON.parse(control.payload.toString('utf8'))); }
    catch { return fail('pty_observe_reply_invalid'); }
    if (response.ok !== true || response.created !== config.created) fail('session_incarnation_unavailable');
    const replayBytes = response.replay_bytes;
    if (!Number.isSafeInteger(replayBytes) || (replayBytes as number) < 0 || (replayBytes as number) > MAX_DATA_FRAME_BYTES) {
      fail('pty_replay_size_invalid');
    }
    if ((replayBytes as number) > 0) {
      const replay = await next();
      if (replay.kind !== 'D' || replay.payload.length !== replayBytes) fail('pty_replay_invalid');
      await sendBounded(channel, replay.payload);
    }
    await sendHistoryEnd(channel);
    for (;;) {
      const frame = await next();
      if (frame.kind === 'D') await sendBounded(channel, frame.payload);
      else if (frame.kind === 'X') return;
      else fail('pty_output_frame_invalid');
    }
  } finally {
    socket.destroy();
  }
}

async function readLine(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  stream.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of stream) {
    buffer += String(chunk);
    if (Buffer.byteLength(buffer, 'utf8') > maxBytes) fail('signal_too_large');
    const newline = buffer.indexOf('\n');
    if (newline >= 0) {
      if (buffer.slice(newline + 1).trim() !== '') fail('multiple_signal_messages');
      return buffer.slice(0, newline).trimEnd();
    }
  }
  if (buffer.length > 0) return buffer.trimEnd();
  fail('signal_missing');
}

async function loadConfig(configPath: string): Promise<RunnerConfig> {
  const absolute = resolve(configPath);
  const bytes = await readFile(absolute);
  if (bytes.length > MAX_CONFIG_BYTES) fail('config_too_large');
  const value = asObject(JSON.parse(bytes.toString('utf8')));
  const allowed = new Set(['version', 'name', 'created', 'socketPath', 'localFingerprint', 'remoteFingerprint',
    'certificatePath', 'privateKeyPath', 'iceServers']);
  if (Object.keys(value).some(key => !allowed.has(key)) || value.version !== 1) fail('config_invalid');
  if (typeof value.name !== 'string' || value.name.length === 0 || Buffer.byteLength(value.name) > 128) fail('config_invalid');
  if (typeof value.created !== 'number' || !Number.isFinite(value.created) || value.created <= 0) fail('config_invalid');
  if (typeof value.socketPath !== 'string' || !isAbsolute(value.socketPath) || Buffer.byteLength(value.socketPath) > 1024) fail('config_invalid');
  if (typeof value.certificatePath !== 'string' || typeof value.privateKeyPath !== 'string') fail('config_invalid');
  if (value.iceServers !== undefined && !Array.isArray(value.iceServers)) fail('config_invalid');
  return {
    version: 1,
    name: value.name,
    created: value.created,
    socketPath: value.socketPath,
    localFingerprint: pin(value.localFingerprint),
    remoteFingerprint: pin(value.remoteFingerprint),
    certificatePath: resolve(dirname(absolute), value.certificatePath),
    privateKeyPath: resolve(dirname(absolute), value.privateKeyPath),
    ...(value.iceServers !== undefined ? {iceServers: value.iceServers as RTCIceServer[]} : {}),
  };
}

async function main(): Promise<void> {
  if (process.argv[2] === '--version') {
    process.stdout.write('0.1.0\n');
    return;
  }
  if (process.argv.length !== 4 || process.argv[2] !== '--config') fail('usage: mesh-readonly-runner --config FILE');
  const config = await loadConfig(process.argv[3]!);
  const [certificatePem, privateKeyPem] = await Promise.all([
    readFile(config.certificatePath, 'utf8'), readFile(config.privateKeyPath, 'utf8'),
  ]);
  const certificate = new RTCCertificate(privateKeyPem, certificatePem, {
    hash: HashAlgorithm.sha256_4,
    signature: SignatureAlgorithm.ecdsa_3,
  });
  const localFingerprints = certificate.getFingerprints().filter(item => item.algorithm.toLowerCase() === 'sha-256');
  if (localFingerprints.length !== 1 || pin(localFingerprints[0]!.value) !== config.localFingerprint) fail('local_fingerprint_mismatch');
  const offerValue = asObject(JSON.parse(await readLine(process.stdin, MAX_SIGNAL_BYTES)));
  if (Object.keys(offerValue).some(key => key !== 'type' && key !== 'sdp')) fail('invalid_offer');
  const offer: RTCSessionDescriptionInit = {type: offerValue.type as 'offer', sdp: offerValue.sdp as string};
  verifyRemoteSdp(offer, config.remoteFingerprint);

  const peer = new RTCPeerConnection({iceServers: config.iceServers ?? [], certificates: [certificate]});
  let channel: RTCDataChannel | undefined;
  let channelResolve: ((value: RTCDataChannel) => void) | undefined;
  let channelReject: ((reason: Error) => void) | undefined;
  const incomingChannel = new Promise<RTCDataChannel>((resolveChannel, rejectChannel) => {
    channelResolve = resolveChannel;
    channelReject = rejectChannel;
  });
  peer.ondatachannel = ({channel: received}) => {
    if (channel || received.label !== 'terminal-output') {
      received.close();
      channelReject?.(new Error('data_channel_unavailable'));
      return;
    }
    if (received.ordered !== true || received.maxRetransmits != null || received.maxPacketLifeTime != null) {
      received.close();
      channelReject?.(new Error('data_channel_unreliable'));
      return;
    }
    channel = received;
    // The channel is deliberately output-only; any client payload closes it without a PTY effect.
    channel.onmessage = () => received.close();
    channelResolve?.(received);
  };
  peer.onconnectionstatechange = () => {
    if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected' || peer.connectionState === 'closed') {
      channelReject?.(new Error('peer_connection_unavailable'));
      channel?.close();
    }
  };
  try {
    await peer.setRemoteDescription(offer);
    await peer.setLocalDescription(await peer.createAnswer());
    const answer = peer.localDescription;
    if (!answer || answer.type !== 'answer' || typeof answer.sdp !== 'string') fail('answer_unavailable');
    if (sdpFingerprint(answer.sdp) !== config.localFingerprint) fail('local_fingerprint_mismatch');
    process.stdout.write(`${JSON.stringify(answer)}\n`);
    const opened = await incomingChannel;
    await waitDataChannelOpen(opened);
    await observe(config, opened);
    await closeDataChannelGracefully(opened);
  } finally {
    channel?.close();
    peer.close();
  }
}

main().catch(error => {
  const message = error instanceof Error ? error.message : 'runner_failed';
  process.stderr.write(`mesh-readonly-runner: ${message}\n`);
  process.exitCode = 1;
});
