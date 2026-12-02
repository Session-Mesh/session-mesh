(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The effects of an OpenCode account switch, as server.py and
    accountswitch.py perform them: the profile's environment
    ([_profile_environ]), the OpenCode writers on a store
    ([opencode_profiles_idle]), the executable and its version
    ([agentmcp.opencode_resolved], [opencode_version]), the transfer's private
    storage, the route of a live OpenCode ([process_environment],
    [read_opencode_route]), the resume reporter's checks
    ([opencode_resume_peer_matches]), the verified target's checkpoint
    ([fsutil.atomic_write]) and the composer's report
    ([opencode_resume_listener]).

    Every function but {!resume_listener} blocks: call it from a system
    thread.

    {b Boundaries touched.} The transfer storage and the checkpoint are
    written under the owner's configuration folder, private (folders 0700,
    files 0600), never through a link; the resume listener is a Unix socket
    (0600, in a fresh 0700 folder), never a network one, and only a peer of
    this user whose process the caller then verifies is answered. *)

type json = Yojson.Safe.t

(** /proc as accountswitch reads it ([os.stat], bounded reads). *)
module Proc : Account_context.PROC

module Ctx : module type of Account_context.Make (Proc)

val profile_environ : process_env:(string * string) list -> json -> (string * string) list
(** [_profile_environ(context, agent)]: [os.environ] without the context's
    [unset], then its [env].
    @raise G7b_py.Crash for a context without them ([KeyError]). *)

val environ_json : (string * string) list -> json
val environ_of_json : json -> (string * string) list

val profiles_idle : json list -> bool
(** [accountswitch.opencode_profiles_idle(roots)].
    @raise G7b_py.Crash for a root that is not a string ([TypeError]). *)

val resolved : Lh_types.config -> Lh_opencode.cache -> (string * string) list -> json * json
(** [agentmcp.opencode_resolved(environ)]: the executable ([null] when none
    is found) and its major version ([null] when [--version] cannot be
    read). *)

val version : Lh_types.config -> Lh_opencode.cache -> json -> (string * string) list -> json
(** [agentmcp.opencode_version(executable, environ)]: the version, or
    [null]. *)

val with_transfer_storage :
  conf_dir:string -> (string * string * string -> 'a G7b_error.r) -> 'a G7b_error.r option
(** The storage of [_carry_fenced_opencode]: [opencode-transfer-receipts]
    under [conf_dir] (created 0700 when missing; refused unless it is a
    folder of this user closed to others, a link included), [conf_dir]
    synced, and a fresh private runtime folder ([mesh-opencode-transfer-*]
    in the temporary folder) holding [source] and [target] (0700), removed
    once the function returned. [None] when any of this fails. *)

val process_environment : json -> selected:string list -> (json * json) option
(** [accountswitch.process_environment(pid, selected)]: the selected
    variables and [{process_pid, process_start}]; [None] for
    [UnboundDefault]. *)

val read_route : json -> json -> json
(** [accountswitch.read_opencode_route(address, identity)]:
    [[conversation, activity]], or [null]. *)

val peer_matches : identity:json -> observed:json -> shell_pid:json -> env:json -> unset:json list -> bool
(** [accountswitch.opencode_resume_peer_matches(identity, observed,
    shell_pid, env, unset)]: the host's observation is the reporter's
    process, in the foreground of the session's shell, and its environment
    holds the profile's variables and none of [unset]. *)

val write_atomic : string -> string -> unit
(** [fsutil.atomic_write(path, text, sync_dir=True)]: a private temporary
    file beside it, synced, renamed over it, the folder synced. Deviation: a
    missing parent folder (one level) is created 0700, where Python's
    [mkdir(parents=True)] uses the default mode. *)

val resume_listener :
  ?read_seconds:float ->
  ?report_seconds:float ->
  operation:string ->
  conversation:string ->
  verify_peer:(json -> bool G7b_error.r) ->
  (string -> unit G7b_error.r) ->
  unit G7b_error.r
(** [accountswitch.opencode_resume_listener]: a Unix socket in a fresh
    private folder, open while the body runs (given its path). A connection
    is read only from a peer of this user: one line of at most 512 bytes
    within 1.5 s, equal to [{"operation", "session"}]; its process identity
    is passed to [verify_peer], one at a time, and the first accepted is
    answered [ok], unless the listener was cancelled meanwhile. Once the body
    succeeded, waits 15 s ([report_seconds]) for that report
    ([Crash "TimeoutError"] otherwise). Every reader has finished, the
    socket and its folder are removed, before it returns. [read_seconds]
    (1.5): the reading delay. Deviation: a connection whose reading fails is
    logged, and the listener goes on. *)
