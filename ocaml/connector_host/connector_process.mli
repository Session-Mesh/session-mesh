(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** One request to a trusted local executable. The caller supplies the path
    from verified installation state. The subprocess inherits OS permissions
    and the current directory. The host passes no environment variables.
    The installation must keep the executable and its directories under
    trusted control. *)

type t

val pin : path:string -> sha256:string -> (t, unit) result
(** Verify the executable against a digest from trusted installation metadata. *)

val exchange :
  clock:_ Eio.Time.clock ->
  manager:_ Eio.Process.mgr ->
  t ->
  timeout:float ->
  Yojson.Safe.t ->
  (Yojson.Safe.t, unit) result
