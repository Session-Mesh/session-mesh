(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

val routes :
  proxy_trust:Origin.proxy_trust ->
  current:(unit -> (Front_auth.t * Dictation_worker.t) option) ->
  Route_handler.native list
(** Six owner routes for the native mode. The auth table is installed before
    the worker starts; [current] is set before any connection is accepted. *)
