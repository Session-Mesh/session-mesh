(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Transport-independent session signaling. Requests retain their producer's
    type: routing does not erase them into JSON or inspect their contents.
    A producer owns persistence, authorization and the exact incarnation;
    a transport must revalidate that incarnation before submission. *)
type channel = Claude_socket | Codex_queue | Pi_extension | Client_extension of string

type 'receipt delivery =
  | Received of 'receipt
      (** The client integration independently acknowledged reception. *)
  | Submitted of 'receipt
      (** The transport accepted input; reception is not established. *)
  | Deferred of 'receipt
      (** Definitely not submitted. Retry when readiness changes. *)
  | Uncertain of 'receipt
      (** May have been submitted. Do not retry through a different channel. *)
  | Unavailable of string
      (** This channel cannot submit this request. A declared fallback may run. *)
  | Transport_failure
      (** No reliable transport result is available. The producer preserves
          its pending signal and its existing retry/uncertainty discipline. *)

type ('request, 'receipt) transports = {
  native : channel -> 'request -> 'receipt delivery;
  terminal : 'request -> 'receipt delivery;
      (** Atomic idle/input-lease-checked fallback, never raw keystrokes. *)
}

type policy = Native_only of channel | Native_or_terminal of channel
            | Terminal_only | No_channel of string

val has_terminal : policy -> bool
(** Declares a terminal route; readiness and input leases still gate each send. *)

val send : policy -> ('request, 'receipt) transports -> 'request -> 'receipt delivery
(** Only [Unavailable] permits a declared terminal fallback. A busy client,
    possible write or accepted submission never triggers another transport. *)
