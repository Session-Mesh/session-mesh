// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The transport contract, version 1 (static/transport-contract.ts): the shape check an adapter must pass,
// and its exposure to static/app.js through the pane-actions bundle (MeshPaneActions.transport).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, test} from 'node:test';
import vm from 'node:vm';
import {checkTransport, MESH_TRANSPORT_VERSION, REQUEST_DESTINATIONS, RESPONSE_HEADERS, TransportNetworkError,
  TransportUnavailableError, transportErrorKind} from '../static/transport-contract.ts';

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
  test('a complete adapter is returned unchanged', () => {
    assert.equal(MESH_TRANSPORT_VERSION, 1);
    const value = adapter();
    assert.equal(checkTransport(value), value);
    const unsupported = adapter({capabilities: {documents: 'unsupported', push: true}});
    assert.equal(checkTransport(unsupported), unsupported);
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
    ];
    for (const method of ['open', 'request', 'openTerminal', 'onUnavailable', 'dispose'])
      refused.push([adapter({[method]: undefined}), new RegExp(`^transport-invalid:${method}$`)]);
    for (const [value, message] of refused)
      assert.throws(() => checkTransport(value), (error: unknown) => error instanceof TypeError && message.test(error.message),
        `refused: ${message}`);
  });

  test('TransportUnavailableError is an Error with its own name', () => {
    const error = new TransportUnavailableError();
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'TransportUnavailableError');
    assert.equal(error.message, 'transport unavailable');
    assert.equal(new TransportUnavailableError('disposed').message, 'disposed');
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
    // Every Sec-Fetch-Dest value the servers test, in both implementations, can be stated.
    const python = fs.readFileSync(path.join(root, 'view.py'), 'utf8');
    const ocaml = fs.readFileSync(path.join(root, 'ocaml/view/view_render.ml'), 'utf8');
    const tested = new Set<string>();
    for (const line of python.split('\n').filter(line => line.includes('"Sec-Fetch-Dest"')))
      for (const match of line.matchAll(/"([a-z]+)"/g)) if (match[1] !== 'Sec') tested.add(match[1]!);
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
      TransportUnavailableError: new () => Error};
    assert.equal(bundled.MESH_TRANSPORT_VERSION, 1);
    const value = adapter();
    assert.equal(bundled.checkTransport(value), value);
    assert.throws(() => bundled.checkTransport(adapter({version: 2})), /transport-invalid:version=2$/);
    assert.equal(new bundled.TransportUnavailableError().name, 'TransportUnavailableError');
  });
});
