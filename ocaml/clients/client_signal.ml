(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type channel = Claude_socket | Codex_queue | Pi_extension | Client_extension of string
type 'receipt delivery = Received of 'receipt | Submitted of 'receipt
              | Deferred of 'receipt | Uncertain of 'receipt
              | Unavailable of string | Transport_failure
type ('request, 'receipt) transports = {
  native : channel -> 'request -> 'receipt delivery;
  terminal : 'request -> 'receipt delivery;
}
type policy = Native_only of channel | Native_or_terminal of channel
            | Terminal_only | No_channel of string

let send policy transports request =
  match policy with
  | No_channel reason -> Unavailable reason
  | Terminal_only -> transports.terminal request
  | Native_only channel -> transports.native channel request
  | Native_or_terminal channel -> (
      match transports.native channel request with
      | Unavailable _ -> transports.terminal request
      | (Received _ | Submitted _ | Deferred _ | Uncertain _ | Transport_failure) as result -> result)
let has_terminal = function
  | Native_or_terminal _ | Terminal_only -> true
  | Native_only _ | No_channel _ -> false
