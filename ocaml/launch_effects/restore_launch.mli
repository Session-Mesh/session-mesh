(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The functions of [server.py] (and of [discover.py] they call) that decide
    what a restore of a lost session resumes and under which account folders:
    the effects of [POST /api/restore] that had no port ({!G7b_restore.ENV}).

    Entries and agents are the JSON of the recovery snapshot
    ({!Respawn_snapshot.entry_to_json}), read as Python reads the dicts. The
    process environment ([os.environ]), the home folder ([discover.HOME]), an
    alias's folder ([account_folder]) and the profile helper
    ([_profile_launch_context]) are arguments; the transcripts are read on the
    file system, as Python's [glob] reads them (no name starting with a dot,
    links followed).

    {b Trust boundary.} These decide which conversation a restored agent
    resumes and from which account root: a bound offer is resumed only from
    its exact root, never from another account's or the ambient home. *)

type json = Yojson.Safe.t
type environ = (string * string) list

(** {1 Transcripts} *)

val conversation_found_in_root : root:string option -> kind:string -> sid:string -> bool
(** [_conversation_found_in_root(root, *_conversation_layout(kind, sid)[2:])]:
    a Claude or Codex transcript of [sid] under [root]; [false] for another
    agent, which has no layout. *)

val default_root_listable : environ:environ -> kind:string -> bool
(** [_default_root_listable(kind)]: whether a transcript missing from the
    default account's folder for [kind] is known to be gone: the folder can be
    entered, and its data folder and every folder the transcript pattern goes
    through can be listed. [false] on any error, for an agent with no layout,
    or when the default account cannot be identified. *)

val conversation_missing :
  environ:environ ->
  home:string ->
  account_folder:(account:string -> kind:string -> string option) ->
  kind:string ->
  sid:string ->
  account:string option ->
  bound_default_root:string option ->
  bool
(** [_conversation_missing(kind, sid, account, bound_default_root=...)]: known
    gone only when a folder that would hold it exists and holds no transcript. *)

val pi_session_path : environ:environ -> home:string -> string -> string option -> string option
(** [discover.pi_session_path(sid, session_dir)]: the one v3 transcript of
    [sid], under [session_dir] (links leaving it are not followed) or under
    [PI_CODING_AGENT_DIR] ([~/.pi/agent]). The header is read with
    {!Mesh_jsonl_value.decode}: a first line over 1 MiB is not read (Python
    reads it). *)

val selected_pi_transcript : environ:environ -> home:string -> string -> string -> bool
(** [server._selected_pi_transcript(path, session_dir)]: whether the Pi
    [--session] [path] may be passed to a launch confined to the profile's
    [session_dir]: [path] is absolute, its real path lies under the real
    [session_dir] (compared by component), and it is the one v3 transcript
    {!pi_session_path} finds there for the id of its own header. *)

(** {1 The resume command} *)

val resume_argv :
  ?strict:bool ->
  install:Launch_install.t ->
  fs:Launch_fs.t ->
  environ:environ ->
  home:string ->
  json ->
  json option ->
  string list G7b_error.r
(** [_resume_argv(agent, context)]: the resume command with this
    installation's Mesh servers ({!Launch_inject.inject}). 400 without a
    reported conversation id or for an agent that does not resume; 409 for a
    saved command whose restriction the resume would lose, or a Pi transcript
    missing or ambiguous (in the profile's [history] root when bound).
    A saved argv word that is not a string is a 500, as in Python. Deviations:
    a saved value Python's JSON or TOML reader reads and the strict readers
    refuse is a 500 ([Crash "refused: ..."]); a bound Pi context whose [history]
    root is missing or [null] is a 409 (Python raises [KeyError], or looks in the
    ambient Pi folder); the id is matched literally, never as a glob. *)

(** {1 The offer} *)

val unavailable_pi_profile_offer : json -> bool
(** [_unavailable_pi_profile_offer(entry)]. *)

val restore_identity_on_disk :
  environ:environ ->
  home:string ->
  account_folder:(account:string -> kind:string -> string option) ->
  json * string option ->
  json * string option
(** The part of [_restore_identity] after [respawn.restore_identity] (its
    result is the argument): the offer turned into a shell offer, reason
    ["not found"], when its transcript is known gone; a bound default account
    looked for in its exact root only; an offer bound to a named profile left
    to the profile helper; an unbound default context left unchanged (the
    launch refuses it). *)

val restore_launch_context :
  native:bool ->
  environ:environ ->
  profile:(account:string -> agent:string -> revision:string -> json option G7b_error.r) ->
  json ->
  json option G7b_error.r
(** [_restore_launch_context(entry)]. [native]: [_native_profile_mode()];
    [profile]: [_profile_launch_context(account, agent, revision)], called
    only with a revision of 64 hexadecimal digits. 409 ["Account profile
    context unknown; resume refused"] for an account-bound offer with no such
    revision in native profile mode; ["... changed ..."] for a bound offer
    outside it; the default account's checks of
    {!Launch_effects.validate_default_restore}. The account is read by Python's
    truth value: an alias that is not a string is bound all the same, and
    refused before the helper (deviation: Python hands it to the helper). *)

val verified_restore_context :
  ?empty:bool ->
  native:bool ->
  environ:environ ->
  home:string ->
  profile:(account:string -> agent:string -> revision:string -> json option G7b_error.r) ->
  json ->
  json option G7b_error.r
(** [_verified_restore_context(entry)]: {!restore_launch_context}, then the
    transcript looked for in the bound root (the profile's [config], or the
    default account's root; Pi: the profile's [history]); 409 ["Bound account
    conversation unavailable; restore refused"] when it is not there. *)
