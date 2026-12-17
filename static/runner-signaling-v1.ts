// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

/** Closed data-channel signaling profile. Terminal bytes never belong here. */
import {canonicalBase64url32} from './local-pairing-v1.ts';
const FIXED = {
  version: 'v=0', name: 's=-', timing: 't=0 0', bundle: 'a=group:BUNDLE 0',
  extmap_mixed: 'a=extmap-allow-mixed', browser_msid: 'a=msid-semantic: WMS',
  native_msid: 'a=msid-semantic:WMS *', media: 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  connection: 'c=IN IP4 0.0.0.0', mid: 'a=mid:0', sendrecv: 'a=sendrecv',
  options_trickle: 'a=ice-options:trickle', options_ice2: 'a=ice-options:ice2,trickle',
  options_ice2_space: 'a=ice-options:ice2 trickle', actpass: 'a=setup:actpass',
  active: 'a=setup:active', passive: 'a=setup:passive', sctp: 'a=sctp-port:5000',
  max_message: 'a=max-message-size:262144', end_candidates: 'a=end-of-candidates',
} as const;
type FixedName = keyof typeof FIXED;
type Role = 'offer' | 'answer';
type Element = {type: 'fixed'; name: FixedName} |
  {type: 'origin'; agent: 'browser' | 'native'; id: string; revision: string} |
  {type: 'ufrag'; fragment: string} | {type: 'password'; password: string} |
  {type: 'fingerprint'; sha256: string};
export type SignalCandidate = {
  foundation: string; transport: 'udp' | 'UDP'; priority: number; address: string; port: number;
  kind?: 'srflx'; related_address?: string; related_port?: number;
  generation?: number; ufrag?: string; network_cost?: number;
};
export type SignalMessage =
  | {version: 1; kind: 'description'; role: Role; elements: Element[];
      pairing_v1?: {attempt_nonce: string; pairing_challenge?: string}}
  | {version: 1; kind: 'candidate'; candidate: SignalCandidate}
  | {version: 1; kind: 'end'};

const fail = (): never => { throw new TypeError('invalid_runner_signal'); };
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail();
const fields = (value: Record<string, unknown>, required: string[], optional: string[] = []) => {
  const keys = Object.keys(value);
  if (required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) fail();
};
const string = (value: unknown): string => typeof value === 'string' ? value : fail();
const decimal = (value: string) => /^(?:0|[1-9][0-9]{0,19})$/.test(value);
const fragment = (value: string) => /^[A-Za-z0-9+/]{4,256}$/.test(value);
const fingerprint = (value: string) => /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(value);
const canonicalIp = (value: string, allowZero = false): boolean => {
  if (/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.local$/.test(value))
    return !allowZero;
  if (/^(?:[0-9]+\.){3}[0-9]+$/.test(value)) {
    const bytes = value.split('.').map(Number);
    return bytes.every(byte => byte <= 255) && bytes.join('.') === value && bytes[0]! < 224 &&
      (allowZero || value !== '0.0.0.0');
  }
  if (!value.includes(':') || value.includes('.') || /^ff|^::ffff:/i.test(value)) return false;
  try {
    const host = new URL(`http://[${value}]/`).hostname;
    return host === `[${value.toLowerCase()}]` && (allowZero || value !== '::');
  } catch { return false; }
};

function parseCandidate(value: unknown): SignalCandidate {
  const row = object(value);
  fields(row, ['foundation', 'transport', 'priority', 'address', 'port'],
    ['kind', 'related_address', 'related_port', 'generation', 'ufrag', 'network_cost']);
  const foundation = string(row.foundation), transport = string(row.transport);
  const address = string(row.address), priority = row.priority, port = row.port;
  if (!/^[0-9]{1,10}$/.test(foundation) || !['udp', 'UDP'].includes(transport) ||
      !Number.isInteger(priority) || (priority as number) < 1 || (priority as number) > 4_294_967_295 ||
      !canonicalIp(address) || !Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) fail();
  if (row.generation !== undefined && row.generation !== 0) fail();
  if (row.ufrag !== undefined && !fragment(string(row.ufrag))) fail();
  if (row.network_cost !== undefined && (!Number.isInteger(row.network_cost) ||
      (row.network_cost as number) < 0 || (row.network_cost as number) > 999)) fail();
  if (row.kind === 'srflx') {
    if (typeof row.related_address !== 'string' || !canonicalIp(row.related_address, true) ||
        !Number.isInteger(row.related_port) || (row.related_port as number) < 0 ||
        (row.related_port as number) > 65535) fail();
  } else if (row.kind !== undefined || row.related_address !== undefined || row.related_port !== undefined) fail();
  return row as SignalCandidate;
}

function parseElement(value: unknown): Element {
  const row = object(value);
  switch (row.type) {
    case 'fixed': {
      fields(row, ['type', 'name']);
      const name = string(row.name);
      if (!Object.hasOwn(FIXED, name)) fail();
      return {type: 'fixed', name: name as FixedName};
    }
    case 'origin': {
      fields(row, ['type', 'agent', 'id', 'revision']);
      if (row.agent !== 'browser' && row.agent !== 'native') fail();
      const id = string(row.id), revision = string(row.revision);
      if (!decimal(id) || !decimal(revision)) fail();
      return {type: 'origin', agent: row.agent as 'browser' | 'native', id, revision};
    }
    case 'ufrag': {
      fields(row, ['type', 'fragment']);
      const value = string(row.fragment); if (!fragment(value)) fail();
      return {type: 'ufrag', fragment: value};
    }
    case 'password': {
      fields(row, ['type', 'password']);
      const value = string(row.password); if (!/^[A-Za-z0-9+/]{22,256}$/.test(value)) fail();
      return {type: 'password', password: value};
    }
    case 'fingerprint': {
      fields(row, ['type', 'sha256']);
      const value = string(row.sha256); if (!fingerprint(value)) fail();
      return {type: 'fingerprint', sha256: value};
    }
    default: return fail();
  }
}

function validDescription(role: Role, elements: Element[]): void {
  if (elements.length > 64 || elements[0]?.type !== 'fixed' || elements[0].name !== 'version' ||
      elements[1]?.type !== 'origin' || elements[2]?.type !== 'fixed' || elements[2].name !== 'name' ||
      elements[3]?.type !== 'fixed' || elements[3].name !== 'timing') fail();
  const count = (name: FixedName) => elements.filter(row => row.type === 'fixed' && row.name === name).length;
  for (const name of ['version', 'name', 'timing', 'bundle', 'media', 'connection', 'mid', 'sctp', 'max_message'] as FixedName[])
    if (count(name) !== 1) fail();
  if (count('browser_msid') + count('native_msid') !== 1 ||
      count('options_trickle') + count('options_ice2') + count('options_ice2_space') !== 1 ||
      (role === 'offer' ? count('actpass') !== 1 || count('active') + count('passive') !== 0
        : count('actpass') !== 0 || count('active') + count('passive') !== 1) ||
      elements.filter(row => row.type === 'origin').length !== 1 ||
      elements.filter(row => row.type === 'ufrag').length !== 1 ||
      elements.filter(row => row.type === 'password').length !== 1 ||
      elements.filter(row => row.type === 'fingerprint').length !== 1 ||
      count('end_candidates') !== 0) fail();
  for (const name of Object.keys(FIXED) as FixedName[]) if (count(name) > 1) fail();
  const media = elements.findIndex(row => row.type === 'fixed' && row.name === 'media');
  const connection = elements[media + 1];
  if (connection?.type !== 'fixed' || connection.name !== 'connection') fail();
  for (let i = 0; i < elements.length; i++) {
    const row = elements[i]!;
    if (row.type === 'fixed' && ['version', 'name', 'timing', 'bundle', 'extmap_mixed',
      'browser_msid', 'native_msid'].includes(row.name) && i > media) fail();
    if (row.type === 'fixed' && ['connection', 'mid', 'sendrecv', 'sctp', 'max_message'].includes(row.name) && i < media) fail();
  }
}

export function parseSignalMessage(value: unknown): SignalMessage {
  const raw = JSON.stringify(value);
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > 16_384) fail();
  const row = object(value);
  if (row.version !== 1) fail();
  if (row.kind === 'end') { fields(row, ['version', 'kind']); return {version: 1, kind: 'end'}; }
  if (row.kind === 'candidate') {
    fields(row, ['version', 'kind', 'candidate']);
    return {version: 1, kind: 'candidate', candidate: parseCandidate(row.candidate)};
  }
  if (row.kind !== 'description') fail();
  fields(row, ['version', 'kind', 'role', 'elements'], ['pairing_v1']);
  const role = row.role, rawElements = row.elements;
  if ((role !== 'offer' && role !== 'answer') || !Array.isArray(rawElements)) fail();
  let pairing: {attempt_nonce: string; pairing_challenge?: string} | undefined;
  if (row.pairing_v1 !== undefined) {
    if (role !== 'answer') fail();
    const rawPairing = object(row.pairing_v1);
    fields(rawPairing, ['attempt_nonce'], ['pairing_challenge']);
    if (!canonicalBase64url32(string(rawPairing.attempt_nonce)) ||
        (rawPairing.pairing_challenge !== undefined &&
          !canonicalBase64url32(string(rawPairing.pairing_challenge)))) fail();
    pairing = {attempt_nonce: rawPairing.attempt_nonce as string,
      ...(rawPairing.pairing_challenge === undefined ? {} :
        {pairing_challenge: rawPairing.pairing_challenge as string})};
  }
  const elements = (rawElements as unknown[]).map(parseElement);
  validDescription(role as Role, elements);
  return {version: 1, kind: 'description', role: role as Role, elements,
    ...(pairing === undefined ? {} : {pairing_v1: pairing})};
}

export function descriptionToSdp(value: unknown): RTCSessionDescriptionInit {
  const message = parseSignalMessage(value);
  if (message.kind !== 'description') fail();
  const description = message as Extract<SignalMessage, {kind: 'description'}>;
  const lines = description.elements.map(row => {
    switch (row.type) {
      case 'fixed': return FIXED[row.name];
      case 'origin': return `o=${row.agent === 'browser' ? '-' : 'rtc'} ${row.id} ${row.revision} IN IP4 127.0.0.1`;
      case 'ufrag': return `a=ice-ufrag:${row.fragment}`;
      case 'password': return `a=ice-pwd:${row.password}`;
      case 'fingerprint': return `a=fingerprint:sha-256 ${row.sha256}`;
    }
  });
  return {type: description.role, sdp: lines.join('\r\n') + '\r\n'};
}

export function sdpToDescription(role: Role, sdp: string,
  pairing_v1?: {attempt_nonce: string; pairing_challenge?: string}): SignalMessage {
  if (role !== 'offer' && role !== 'answer' || typeof sdp !== 'string' ||
      new TextEncoder().encode(sdp).length > 16_384) fail();
  const fixed = new Map<string, FixedName>((Object.entries(FIXED) as [FixedName, string][])
    .map(([name, line]) => [line, name]));
  const elements: Element[] = sdp.split(/\r\n|\n|\r/).filter(Boolean).map(line => {
    const name = fixed.get(line);
    if (name) return {type: 'fixed', name};
    const origin = /^o=(-|rtc) (0|[1-9][0-9]{0,19}) (0|[1-9][0-9]{0,19}) IN IP4 127\.0\.0\.1$/.exec(line);
    if (origin) return {type: 'origin', agent: origin[1] === '-' ? 'browser' : 'native',
      id: origin[2]!, revision: origin[3]!};
    const ufrag = /^a=ice-ufrag:([A-Za-z0-9+/]{4,256})$/.exec(line);
    if (ufrag) return {type: 'ufrag', fragment: ufrag[1]!};
    const password = /^a=ice-pwd:([A-Za-z0-9+/]{22,256})$/.exec(line);
    if (password) return {type: 'password', password: password[1]!};
    const pin = /^a=fingerprint:sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.exec(line);
    if (pin) return {type: 'fingerprint', sha256: pin[1]!};
    return fail();
  });
  return parseSignalMessage({version: 1, kind: 'description', role, elements,
    ...(pairing_v1 === undefined ? {} : {pairing_v1})});
}

type ParsedCandidateLine = Readonly<{
  foundation: string; transport: string; priority: number; address: string; port: number; type: string;
  relatedAddress?: string; relatedPort?: number; generation?: number; ufrag?: string;
  networkCost?: number; tcpType?: string;
}>;

function parseCandidateLine(value: RTCIceCandidateInit): ParsedCandidateLine {
  const parts = (value.candidate ?? fail()).replace(/^a=/, '').split(' ');
  if (parts.length < 8 || !/^candidate:[0-9]{1,10}$/.test(parts[0] ?? '') || parts[1] !== '1' ||
      !['udp', 'UDP', 'tcp', 'TCP'].includes(parts[2] ?? '') || parts[6] !== 'typ' ||
      !['host', 'srflx', 'prflx', 'relay'].includes(parts[7] ?? '')) fail();
  const foundation = parts[0]!.slice(10), transport = parts[2]!, type = parts[7]!;
  const priority = Number(parts[3]), address = parts[4]!, port = Number(parts[5]);
  if (!Number.isInteger(priority) || priority < 1 || priority > 4_294_967_295 || !canonicalIp(address) ||
      !Number.isInteger(port) || port < 1 || port > 65535) fail();
  const attributes: Record<string, string> = {};
  for (let i = 8; i < parts.length; i += 2) {
    const key = parts[i], data = parts[i + 1];
    if (!data || !['raddr', 'rport', 'generation', 'ufrag', 'network-id', 'network-cost', 'tcptype'].includes(key ?? '') ||
        Object.hasOwn(attributes, key!)) fail();
    attributes[key!] = data!;
  }
  const relatedAddress = attributes.raddr, relatedPort = attributes.rport === undefined ? undefined : Number(attributes.rport);
  const generation = attributes.generation === undefined ? undefined : Number(attributes.generation);
  const networkCost = attributes['network-cost'] === undefined ? undefined : Number(attributes['network-cost']);
  const networkId = attributes['network-id'] === undefined ? undefined : Number(attributes['network-id']);
  const tcpType = attributes.tcptype;
  if ((relatedAddress !== undefined && !canonicalIp(relatedAddress, true)) ||
      (relatedPort !== undefined && (!Number.isInteger(relatedPort) || relatedPort < 0 || relatedPort > 65535)) ||
      (generation !== undefined && generation !== 0) ||
      (attributes.ufrag !== undefined && !fragment(attributes.ufrag)) ||
      (networkCost !== undefined && (!Number.isInteger(networkCost) || networkCost < 0 || networkCost > 999)) ||
      (networkId !== undefined && (!Number.isInteger(networkId) || networkId < 0 || networkId > 65535)) ||
      (tcpType !== undefined && !['active', 'passive', 'so'].includes(tcpType)) ||
      (transport.toLowerCase() === 'tcp' ? tcpType === undefined : tcpType !== undefined)) fail();
  return {foundation, transport, priority, address, port, type,
    ...(relatedAddress === undefined ? {} : {relatedAddress}), ...(relatedPort === undefined ? {} : {relatedPort}),
    ...(generation === undefined ? {} : {generation}), ...(attributes.ufrag === undefined ? {} : {ufrag: attributes.ufrag}),
    ...(networkCost === undefined ? {} : {networkCost}), ...(tcpType === undefined ? {} : {tcpType})};
}

function candidateLineToSignal(parsed: ParsedCandidateLine): SignalMessage {
  if (!['udp', 'UDP'].includes(parsed.transport) || !['host', 'srflx'].includes(parsed.type) ||
      parsed.tcpType !== undefined) fail();
  const candidate: Record<string, unknown> = {foundation: parsed.foundation, transport: parsed.transport,
    priority: parsed.priority, address: parsed.address, port: parsed.port};
  if (parsed.type === 'srflx') candidate.kind = 'srflx';
  if (parsed.relatedAddress !== undefined) candidate.related_address = parsed.relatedAddress;
  if (parsed.relatedPort !== undefined) candidate.related_port = parsed.relatedPort;
  if (parsed.generation !== undefined) candidate.generation = parsed.generation;
  if (parsed.ufrag !== undefined) candidate.ufrag = parsed.ufrag;
  if (parsed.networkCost !== undefined) candidate.network_cost = parsed.networkCost;
  return parseSignalMessage({version: 1, kind: 'candidate', candidate});
}

export function candidateToSignal(value: RTCIceCandidateInit): SignalMessage {
  return candidateLineToSignal(parseCandidateLine(value));
}

/** Validate a complete browser candidate, then omit valid candidates outside the v1 UDP profile. */
export function localCandidateToSignal(value: RTCIceCandidateInit): SignalMessage | null {
  const line = value.candidate ?? '';
  if (!line) return null;
  const parsed = parseCandidateLine(value);
  if (!['udp', 'UDP'].includes(parsed.transport) || !['host', 'srflx'].includes(parsed.type)) return null;
  return candidateLineToSignal(parsed);
}

export function signalToCandidate(value: unknown): RTCIceCandidateInit {
  const message = parseSignalMessage(value);
  if (message.kind !== 'candidate') fail();
  const c = (message as Extract<SignalMessage, {kind: 'candidate'}>).candidate;
  const tail = c.kind === 'srflx' ? ` raddr ${c.related_address} rport ${c.related_port}` : '';
  return {candidate: `candidate:${c.foundation} 1 ${c.transport} ${c.priority} ${c.address} ${c.port} typ ${c.kind ?? 'host'}` +
    tail + (c.generation === undefined ? '' : ` generation ${c.generation}`) +
    (c.ufrag === undefined ? '' : ` ufrag ${c.ufrag}`) +
    (c.network_cost === undefined ? '' : ` network-cost ${c.network_cost}`), sdpMid: '0', sdpMLineIndex: 0};
}

// Firefox emits a Mozilla origin, a larger SCTP limit and redundant
// session/media attributes. Canonicalize only a locally generated answer.
// Keep the closed wire grammar, ICE credentials and DTLS fingerprint intact.
function localAnswerRows(rows: string[]): string[] {
  const match = /^o=mozilla\.\.\.THIS_IS_SDPARTA-[0-9]{1,4}\.[0-9]{1,4} ([0-9]{1,20}) ([0-9]{1,20}) IN IP4 0\.0\.0\.0$/.exec(rows[1] ?? '');
  if (!match) return rows;
  rows[1] = 'o=- ' + match[1] + ' ' + match[2] + ' IN IP4 127.0.0.1';
  const media = rows.indexOf(FIXED.media);
  if (media < 0) fail();
  for (const attr of [FIXED.extmap_mixed, FIXED.sendrecv]) {
    const first = rows.indexOf(attr), last = rows.lastIndexOf(attr);
    if (first >= 0 && first < media && last > media) {
      rows[attr === FIXED.extmap_mixed ? last : first] = '';
    }
  }
  return rows.filter(Boolean).map(row =>
    row === 'a=max-message-size:1073741823' ? FIXED.max_message : row);
}

export function localAnswerToDescription(sdp: string,
  pairing?: {attempt_nonce: string; pairing_challenge?: string}): SignalMessage {
  if (typeof sdp !== 'string' || new TextEncoder().encode(sdp).length > 16_384) fail();
  const rows = sdp.split(/\r\n|\n|\r/).filter(Boolean);
  return sdpToDescription('answer', localAnswerRows(rows).join('\r\n'), pairing);
}
