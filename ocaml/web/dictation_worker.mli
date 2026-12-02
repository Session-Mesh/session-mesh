(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The private Node worker and its transfers. The switch that runs the front's
    hub also reaps the worker. No worker credential is exposed by this API.

    The private HTTP client uses one Unix connection per exchange and bounds
    each reply to 128 KiB of unique-key JSON. The public route still follows the
    front's usual framing, admission and streamed-body limits. If the worker
    responds ahead of the rest of the upload, the front writes that response and
    then drains the remaining body within its keep-alive limits (issue #331). *)

type t

type disabled =
  | Not_configured
  | Invalid_configuration
  | Runtime_unavailable
  | Startup_timeout
  | Worker_failed

val reason : disabled -> string
val state : t -> (unit, disabled) result
val generation : t -> Mesh_generation.t option

val start :
  sw:Eio.Switch.t ->
  mgr:_ Eio_unix.Process.mgr ->
  net:_ Eio.Net.t ->
  clock:_ Eio.Time.clock ->
  install_dir:string ->
  inventory:string ->
  getenv:(string -> string option) ->
  environ:string array ->
  generation:(unit -> Mesh_generation.t option) ->
  random_bytes:(int -> string) ->
  t

val shutdown : t -> unit

type refusal = Generation_changed | Unavailable

val sync_principal : t -> Mesh_generation.t -> (unit, refusal) result
(** Confirm the generation at the worker before a transfer or after global
    logout. A failed or cancelled comparison never confirms a principal. *)

type slot

val with_slot : t -> (slot -> 'a) -> ('a, [ `Busy ]) result

val confirm_current : t -> unit
(** Best-effort sync after global logout; later transfers are still gated. *)

type upload_claim
type commit_claim

val upload_claim : Yojson.Safe.t -> upload_claim option
val commit_claim : Yojson.Safe.t -> commit_claim option

type operation =
  | Config
  | Lookup_request of string
  | Job of string
  | Cancel of string
  | Settle of string
  | Prepare
  | Upload of upload_claim
  | Commit of commit_claim

val relay :
  slot ->
  Mesh_generation.t ->
  operation ->
  headers:(string * string) list ->
  body:Ws_http.Body.t option ->
  (int * Yojson.Safe.t, refusal) result
(** A bounded exchange on the private socket. Only the closed set of public
    metadata fields is sent in addition to the worker credentials. *)
