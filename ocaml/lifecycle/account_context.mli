(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Binding a default account to the agent environment it was observed in
    ([accountswitch.py]), without keeping a secret: the account root and a
    revision derived from it, and the incarnation of the process it was read
    from. Every doubt refuses ({!unbound}); a false binding is the failure
    that matters.

    procfs is behind {!PROC}, with the semantics of [os.stat] (links
    followed) and of reading a file. The OpenCode sockets themselves are not
    here: only the checks of what they carry ({!route_report},
    {!resume_report_matches}). *)

type json = Yojson.Safe.t
type kind = Codex | Claude

val kind_of_string : string -> kind option

type unbound =
  | Agent_unavailable
  | Not_identifiable
  | Folder_not_absolute
  | Home_not_absolute
  | Invalid_folder
  | Different_owner
  | Identity_changed
  | Duplicate_keys
  | Environment_unavailable

val unbound_message : unbound -> string
(** The text of Python's [UnboundDefault]. *)

val profile_environment_keys : string -> (string * string list, unbound) result
(** The variable naming the account root, and the overrides that make the
    default ambiguous. *)

type context = private { root : string; context_revision : string; claude_home : string option }

val default_context : string -> (string * string) list -> (context, unbound) result
(** From an environment: refused when an override is set (non-empty), when
    the root or the home is not absolute, or when the root holds NUL. The
    Codex uses [sha256("mesh-default-v1\000codex\000<root>")]. Claude uses
    [sha256("mesh-default-v2\000claude\000<root>\000<implicit|explicit>")]
    and records [claude_home] only for the implicit layout. *)

val start_time : string -> string option
(** Field 22 of [/proc/<pid>/stat] (after the parenthesised command). *)

val environment : string -> selected:string list -> ((string * string) list, unbound) result
(** The selected [KEY=value] pairs of an [environ] file; a repeated selected
    key refuses. *)

(** The process a context was read from. Only {!Make.process_environment}
    builds one, after reading the start time twice and the owner twice
    around the environment. *)
type binding = private { pid : int; process_start : string }

type stat = { uid : int; dev : int; ino : int; is_dir : bool }
type fs_error = Not_found | Other

module type PROC = sig
  val euid : unit -> int
  val stat : string -> (stat, fs_error) result
  val read : string -> max:int -> (string, fs_error) result
  val list_dir : string -> (string list, fs_error) result
end

module Make (P : PROC) : sig
  val process_environment :
    proc_root:string -> pid:int -> selected:string list -> ((string * string) list * binding, unbound) result

  val process_default_context :
    proc_root:string -> kind:string -> pid:int -> (context * binding, unbound) result

  val opencode_profiles_idle : proc_root:string -> roots:string list -> bool
  (** No visible OpenCode process (of this user) writes to one of [roots]:
      [false] as soon as one may, or when anything cannot be read. *)

  val opencode_resume_peer_matches :
    proc_root:string ->
    identity:binding ->
    observed:json ->
    shell_pid:json ->
    profile_environment:(string * string) list ->
    unset:string list ->
    bool
end

val route_report : string -> (string * string option) option
(** A live route line (at most 256 bytes, ending with a newline):
    [{"session": "ses_...", "activity": null | "idle" | "running" | "pending"}]. *)

val resume_report_matches : operation:string -> conversation:string -> string -> bool
(** A composer report line (at most 512 bytes) equal to
    [{"operation": operation, "session": conversation}]. *)
