// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
import {awaitBrowserPairingProof} from '../../static/browser-pairing-v1.ts';
import type {PairingExpectation} from '../../static/local-pairing-v1.ts';

/** Compile-time witness for the channel created by the browser WebRTC API. */
export const acceptNativeChannel = (channel: RTCDataChannel, expected: PairingExpectation) =>
  awaitBrowserPairingProof({channel, expected});
