(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The pure pieces of a session row of [server.py]'s listing: the shape a PTY
    host list must have, the fields every mesh row carries, the order of the
    rows and the [ready: false] rows of a membership.

    Everything here works on the JSON values the host sent and returns the JSON
    values Python builds, with Python's key order; nothing reads a file or a
    clock. *)

type json = Yojson.Safe.t

val agent_types : string list
(** [server.AGENT_TYPES]: the agent types a launch preset names. *)

val supports : json -> string -> bool
(** A capability from a well-formed PTY host list row. *)
val valid_host_list : json -> json list option
(** [_valid_ptyhost_list]: the items when the reply is a list whose every item
    has the shape of [Session.info()] (a non-empty name, a positive integer pid,
    a text cwd, finite [created] and [activity], a non-negative integer
    [attached], an object [meta]); [None] otherwise: such a reply does not stand
    for an empty inventory. *)

val finite_number : json -> float option
(** [_finite_number]: an integer or a finite float, never a boolean. *)

val num_equal : json -> json -> bool
(** Python's [==] on two JSON values that may be numbers ([1 == 1.0]). *)

val truthy : json -> bool
(** Python's truth value of a JSON value. *)

val member : string -> json -> json
(** [d.get(key)] on an object, [`Null] otherwise. *)

val meta : json -> (string * json) list
(** [raw.get("meta") or {}] for a validated host item. *)

val session_notice : known_notice:(string -> bool) -> json -> json
(** The meta's notice when owned by the current describer's registry, [`Null]
    otherwise. Startup display needs no foreground or permission to act. *)

val terminal_input_capabilities : json -> json
(** [_terminal_input_capabilities]: [acknowledged_input_v2] (with a positive
    [created]) then [acknowledged_input_v1], as announced by the host. *)

type accounts = {
  label : account:string -> backend:json -> string;
      (** [account_label]: the label of a known alias for a backend, or its id
      *)
  native_profile_mode : unit -> bool;
      (** [_native_profile_mode]: [backend-profiles.json] or
          [backend-profiles.migrated] exists in the configuration folder *)
}
(** The accounts the rows name, read elsewhere ([_ACCOUNTS]). *)

val no_accounts : native_profile_mode:(unit -> bool) -> accounts
(** No alias file read: every label is the alias id. *)

val account_fields : accounts -> json -> (string * json) list
(** [_account_fields]. *)

val native_switch_available : accounts -> json -> json -> bool
(** [_native_switch_available kind raw] on Linux. *)

val mesh_order : json list -> json list
(** [sort(key=_mesh_order)]: the rows without a rank first, newest first, then
    by rank; stable. *)

val org_fields :
  (string * Organize_core.meta) list -> string -> (string * json) list
(** [org["sessions"][name]]: [label], [folder], [rank]. *)

val member_row :
  known_client:(string -> bool) ->
  known_notice:(string -> bool) ->
  known:((string * json) * json) list ->
  org:(string * Organize_core.meta) list ->
  accounts ->
  json ->
  json
(** One [ready: false] row of [_members] for a newly listed host item. [known]:
    [respawn.provisional()]. [known_client] is declaration membership from the
    current describer; retained provenance never authorizes input or accounts. *)
