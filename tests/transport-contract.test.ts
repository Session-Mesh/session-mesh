// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The transport contract, version 1 (static/transport-contract.ts): the shape check an adapter must pass,
// and its exposure to static/app.js through the pane-actions bundle (MeshPaneActions.transport).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import vm from 'node:vm';
import {checkTransport, HISTORY_END_FRAME, MESH_TRANSPORT_VERSION, REQUEST_DESTINATIONS, RESPONSE_HEADERS, TransportNetworkError,
  TransportUnavailableError, parseTransportSessionListing, reconcileSessionListing, transportErrorKind} from '../static/transport-contract.ts';

const root = path.resolve(import.meta.dirname, '..');

function adapter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    capabilities: {documents: 'same-origin', push: false},
    open: async () => {},
    request: async () => new Response(null, {status: 204}),
    openTerminal: () => ({state: 'connecting', send() {}, close() {}}),
    onUnavailable: () => () => {},
    dispose() {},
    ...overrides,
  };
}

describe('transport contract v1', () => {
  test('a complete adapter is returned as a frozen copy of what was checked', () => {
    assert.equal(MESH_TRANSPORT_VERSION, 1);
    for (const capabilities of [{documents: 'same-origin', push: false}, {documents: 'unsupported', push: true}, {documents: 'request', push: false}]) {
      const value = adapter({capabilities});
      const checked = checkTransport(value);
      assert.notEqual(checked, value);
      assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.capabilities));
      assert.equal(checked.version, 1);
      assert.deepEqual({...checked.capabilities}, capabilities);
    }
  });

  test('each property is read once: a getter or a later change cannot alter what was checked', async () => {
    const reads: Record<string, number> = {};
    const counted = <T>(name: string, answers: T[]) => () => { reads[name] = (reads[name] ?? 0) + 1; return answers[Math.min(reads[name]! - 1, answers.length - 1)]; };
    const capabilities = {};
    Object.defineProperty(capabilities, 'documents', {get: counted('documents', ['unsupported', 'same-origin']), enumerable: true});
    Object.defineProperty(capabilities, 'push', {get: counted('push', [false, true]), enumerable: true});
    Object.defineProperty(capabilities, 'terminalMode', {get: counted('terminalMode', [undefined, 'output-only']), enumerable: true});
    Object.defineProperty(capabilities, 'terminalHistory', {get: counted('terminalHistory', [undefined, 'blocks']), enumerable: true});
    Object.defineProperty(capabilities, 'terminalSizeTakeover', {get: counted('terminalSizeTakeover', [undefined, true]), enumerable: true});
    const calls: unknown[] = [];
    const value: Record<string, unknown> = {version: 1};
    Object.defineProperty(value, 'capabilities', {get: counted('capabilities', [capabilities, {documents: 'same-origin', push: true}]), enumerable: true});
    for (const method of ['open', 'request', 'openTerminal', 'onUnavailable', 'dispose']) {
      const original = function (this: unknown, ...args: unknown[]) { calls.push([method, this, ...args]); return method; };
      Object.defineProperty(value, method, {get: counted(method, [original, () => 'replaced']), enumerable: true});
    }
    const checked = checkTransport(value);
    assert.deepEqual(reads, {capabilities: 1, documents: 1, push: 1, terminalMode: 1, terminalHistory: 1,
      terminalSizeTakeover: 1, open: 1, request: 1, openTerminal: 1, onUnavailable: 1, dispose: 1});
    assert.deepEqual({...checked.capabilities}, {documents: 'unsupported', push: false});
    assert.deepEqual({...checked.capabilities}, {documents: 'unsupported', push: false}, 'read again: unchanged');
    (value as {version: unknown}).version = 2;
    assert.equal(checked.version, 1);
    assert.equal(checked.request('/api/sessions', {method: 'GET'}) as unknown, 'request');
    checked.dispose();
    assert.deepEqual(calls, [['request', value, '/api/sessions', {method: 'GET'}], ['dispose', value]]);
    assert.equal(reads.request, 1, 'the method read at the check is the one called');
  });

  test('anything else is refused with a TypeError whose code names the mismatch', () => {
    const refused: [unknown, RegExp][] = [
      [null, /^transport-invalid:object$/],
      ['transport', /^transport-invalid:object$/],
      [adapter({version: 2}), /^transport-invalid:version=2$/],
      [adapter({version: '1'}), /^transport-invalid:version=1$/],
      [adapter({version: undefined}), /^transport-invalid:version=undefined$/],
      [adapter({capabilities: null}), /^transport-invalid:capabilities$/],
      [adapter({capabilities: {push: false}}), /^transport-invalid:capabilities\.documents$/],
      [adapter({capabilities: {documents: 'cross-origin', push: false}}), /^transport-invalid:capabilities\.documents$/],
      [adapter({capabilities: {documents: 'same-origin'}}), /^transport-invalid:capabilities\.push$/],
      [adapter({capabilities: {documents: 'same-origin', push: 'yes'}}), /^transport-invalid:capabilities\.push$/],
      [adapter({capabilities: {documents: 'same-origin', push: false, terminalMode: 'input-only'}}), /^transport-invalid:capabilities\.terminalMode$/],
      [adapter({capabilities: {documents: 'unsupported', push: false, terminalMode: 'output-only', terminalHistory: 'chunks'}}),
        /^transport-invalid:capabilities\.terminalHistory$/],
      [adapter({capabilities: {documents: 'unsupported', push: false, terminalMode: 'output-only', terminalHistory: true}}),
        /^transport-invalid:capabilities\.terminalHistory$/],
      [adapter({capabilities: {documents: 'unsupported', push: false, terminalSizeTakeover: 'no'}}),
        /^transport-invalid:capabilities\.terminalSizeTakeover$/],
    ];
    for (const method of ['open', 'request', 'openTerminal', 'onUnavailable', 'dispose'])
      refused.push([adapter({[method]: undefined}), new RegExp(`^transport-invalid:${method}$`)]);
    for (const [value, message] of refused)
      assert.throws(() => checkTransport(value), (error: unknown) => error instanceof TypeError && message.test(error.message),
        `refused: ${message}`);
  });

  test('an output-only transport mode is retained in the checked capabilities', () => {
    const checked = checkTransport(adapter({capabilities: {documents: 'unsupported', push: false, terminalMode: 'output-only'}}));
    assert.deepEqual({...checked.capabilities}, {documents: 'unsupported', push: false, terminalMode: 'output-only'});
  });

  test('a transport can explicitly disable PTY size takeover', () => {
    const capabilities = {documents: 'unsupported', push: false, terminalMode: 'interactive',
      terminalSizeTakeover: false};
    assert.deepEqual({...checkTransport(adapter({capabilities})).capabilities}, capabilities);
  });

  test('a history delivery is retained in the checked capabilities for both terminal modes', () => {
    const blocks = {documents: 'unsupported', push: false, terminalMode: 'output-only', terminalHistory: 'blocks'};
    assert.deepEqual({...checkTransport(adapter({capabilities: blocks})).capabilities}, blocks);
    for (const capabilities of [{documents: 'unsupported', push: false, terminalHistory: 'blocks'},
      {documents: 'unsupported', push: false, terminalMode: 'interactive', terminalHistory: 'blocks'}])
      assert.deepEqual({...checkTransport(adapter({capabilities})).capabilities}, capabilities);
    for (const capabilities of [{documents: 'unsupported', push: false, terminalHistory: 'first-frame'},
      {documents: 'unsupported', push: false, terminalMode: 'output-only', terminalHistory: 'first-frame'}])
      assert.deepEqual({...checkTransport(adapter({capabilities})).capabilities}, capabilities);
    assert.equal(HISTORY_END_FRAME, '{"t":"history_end"}');
  });

  test('TransportUnavailableError is an Error with its own name', () => {
    const error = new TransportUnavailableError();
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'TransportUnavailableError');
    assert.equal(error.message, 'transport unavailable');
    assert.equal(new TransportUnavailableError('disposed').message, 'disposed');
  });

  test('the contract parses scoped listing metadata and reconciles by session incarnation', () => {
    const metadata = {version: 1, coverage: {kind: 'scoped', scope: 'project-a'}, revoked: [{name: 'gone', created: 4}]};
    assert.deepEqual(parseTransportSessionListing(metadata), metadata);
    assert.equal(parseTransportSessionListing({version: 3, coverage: {kind: 'complete'}}), null);
    assert.deepEqual(reconcileSessionListing([{name: 'old', created: 2}], {
      coverage: {kind: 'scoped', scope: 'project-a'}, sessions: [],
    }).leftScope, [{name: 'old', created: 2}]);
  });

  test('request rejections are classified, a network failure stays a TypeError', () => {
    const network = new TransportNetworkError();
    assert.ok(network instanceof TypeError, 'callers that test for TypeError, as with fetch, still match');
    assert.equal(network.name, 'TransportNetworkError');
    assert.equal(transportErrorKind(network), 'network');
    assert.equal(transportErrorKind(new TypeError('Failed to fetch')), 'network');
    assert.equal(transportErrorKind(new DOMException('stopped', 'AbortError')), 'aborted');
    assert.equal(transportErrorKind(AbortSignal.abort().reason), 'aborted');
    assert.equal(transportErrorKind(new TransportUnavailableError()), 'unavailable');
    assert.equal(transportErrorKind(new Error('other')), 'other');
    assert.equal(transportErrorKind(undefined), 'other');
  });

  test('a Response carries a streamed body and the listed headers unchanged', async () => {
    assert.ok(Object.isFrozen(RESPONSE_HEADERS));
    for (const name of ['content-type', 'content-security-policy', 'x-mesh-frame-sandbox', 'etag', 'last-modified'])
      assert.ok((RESPONSE_HEADERS as readonly string[]).includes(name), name);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { pulls++; if (pulls <= 3) controller.enqueue(new Uint8Array([pulls])); else controller.close(); },
    }, {highWaterMark: 0});
    const response = new Response(body, {status: 206, headers: {'Content-Type': 'application/octet-stream', ETag: '"v1"'}});
    assert.equal(pulls, 0, 'nothing is read before the reader pulls');
    const reader = response.body!.getReader();
    assert.deepEqual([...(await reader.read()).value!], [1]);
    assert.equal(pulls, 1, 'one chunk per pull: the reader sets the pace');
    await reader.cancel();
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('etag'), '"v1"');
  });

  test('request destinations are Sec-Fetch-Dest values covering what the /view routes distinguish', () => {
    assert.equal(new Set(REQUEST_DESTINATIONS).size, REQUEST_DESTINATIONS.length);
    for (const value of ['empty', 'document', 'iframe', 'frame', 'style', 'script', 'image', 'font'])
      assert.ok(REQUEST_DESTINATIONS.includes(value as never), `missing destination: ${value}`);
    // Every Sec-Fetch-Dest value the server tests can be stated.
    const ocaml = fs.readFileSync(path.join(root, 'ocaml/view/view_render.ml'), 'utf8');
    const tested = new Set<string>();
    for (const line of ocaml.split('\n').filter(line => /is_navigation dest|sec_fetch_dest with|default:"/.test(line)))
      for (const match of line.matchAll(/"([a-z]+)"/g)) tested.add(match[1]!);
    assert.deepEqual([...tested].sort(), ['document', 'frame', 'iframe']);
    for (const value of tested) assert.ok(REQUEST_DESTINATIONS.includes(value as never), value);
    assert.throws(() => (REQUEST_DESTINATIONS as unknown as string[]).push('data'), TypeError);
  });

  test('the pane-actions bundle exposes the contract to app.js', () => {
    const context = vm.createContext({});
    vm.runInContext(`${fs.readFileSync(path.join(root, 'static/pane-actions.js'), 'utf8')}
globalThis.bundled = MeshPaneActions.transport;`, context);
    const bundled = context.bundled as {MESH_TRANSPORT_VERSION: number; checkTransport: (value: unknown) => unknown;
      parseTransportSessionListing: (value: unknown) => unknown; reconcileSessionListing: (...args: unknown[]) => {leftScope: unknown[]};
      TransportUnavailableError: new () => Error};
    assert.equal(bundled.MESH_TRANSPORT_VERSION, 1);
    const checked = bundled.checkTransport(adapter({capabilities: {documents: 'unsupported', push: false}})) as {capabilities: unknown};
    assert.deepEqual({...checked.capabilities as object}, {documents: 'unsupported', push: false});
    assert.ok(Object.isFrozen(checked));
    assert.throws(() => bundled.checkTransport(adapter({version: 2})), /transport-invalid:version=2$/);
    assert.equal(typeof bundled.parseTransportSessionListing, 'function');
    assert.equal(typeof bundled.reconcileSessionListing, 'function');
    assert.deepEqual(JSON.parse(JSON.stringify(bundled.reconcileSessionListing([{name: 'old', created: 1}], {
      coverage: {kind: 'scoped', scope: 'project-a'}, sessions: [],
    }).leftScope)), [{name: 'old', created: 1}]);
    assert.equal(new bundled.TransportUnavailableError().name, 'TransportUnavailableError');
  });
});
