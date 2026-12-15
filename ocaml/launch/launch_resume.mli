(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [resumeargs.py]: the command that resumes a saved agent conversation, and
    the Mesh-owned additions every Claude and Codex command carries.

    {b Contract.} pre: the saved argv as recorded (a word list, never a shell
    string). post: [Ok argv] keeps every restrictive option of the saved command
    that Mesh could read, never carries the saved prompt, and starts with the
    bare agent name (looked up on PATH; nothing of [argv.(0)] is run).
    violators: a saved command naming a restrictive option Mesh cannot read
    gives [Error (Refused (Weaker _))], never a command without it. *)

(** A command line as typed arguments, rendered to words once, by {!Arg.render}.
    Only this module constructs the saved words ([Saved]: what the grammar kept
    of a saved command) and the flags that lift a safety check ([Bypass]); other
    modules build Mesh's own flags and values, and the [--yolo] of the
    [codex-yolo] preset through {!Arg.preset_bypass}. *)
module Arg : sig
  type t = private
    | Program of Launch_agent.Agent.t
    | Flag of Launch_argv.flag
    | Bypass of Launch_argv.bypass
        (** Built here only: [Yolo] by {!preset_bypass}. *)
    | Resume_equals of Launch_argv.conversation
        (** [--resume=<id>] (Copilot). *)
    | Conversation of Launch_argv.conversation
    | Value of Launch_argv.value
    | Saved of string  (** A word of the saved command, kept by the grammar. *)

  val program : Launch_agent.Agent.t -> t
  val flag : Launch_argv.flag -> t
  val value : Launch_argv.value -> t

  val preset_bypass : Launch_agent.Preset.t -> t list
  (** [[--yolo]] for [codex-yolo], nothing for every other preset. *)

  val word : t -> string
  val render : t list -> string list
end

type install = Launch_install.t
type fs = Launch_fs.t

type error =
  | Refused of Launch_grammar.error
      (** [WeakerResume] (or a strict [ValueError]). *)
  | Home_unknown
      (** A [--settings ~user/...] whose user is unknown: Python raises
          [RuntimeError("Could not determine home directory.")]. *)
  | Strict_json of Launch_json.error
      (** A Claude [--settings] value or a Copilot [--additional-mcp-config]
          value that Python's [json.loads] reads and the strict decoder refuses
          ({!Launch_json.python_may_read}: duplicate key, lone surrogate,
          integer beyond 63 bits, [1e400], [NaN]/[Infinity], deep nesting).
          Python would merge or remove it; the port neither keeps the words nor
          guesses Python's value: the command is refused. *)

val message : error -> string

val claude_args : install -> fs -> string list -> (Arg.t list, error) result
(** [claude_args(args)]: the words with one Mesh-merged [--settings] (see the
    Python docstring: one valid [--settings] merged and emitted inline; several,
    or one Mesh cannot merge, left untouched and no Mesh hook). The user's
    settings JSON is decoded strictly ({!Launch_json.decode}): a value Python's
    [json.loads] accepts and the strict decoder refuses (duplicate key, lone
    surrogate, integer beyond 63 bits, [1e400], [NaN]) gives
    [Error (Strict_json _)]; text Python cannot read either is left untouched,
    as Python leaves it. *)

val claude_inline : install -> Arg.t list
(** [CLAUDE_INLINE]: [claude_args()]. *)

val codex_args : string list -> Arg.t list
(** [codex_args(args)]: the words without any [tui.raw_output_mode] item and
    without [--dangerously-bypass-hook-trust] (also where it is the value of
    another option, as Python filters words), [--no-alt-screen] added when
    absent, then [-c tui.raw_output_mode=false] at the end, always. Mesh does
    not add the hook-trust bypass: Codex's own prompt applies. *)

val resume_argv :
  ?strict:bool ->
  install ->
  fs ->
  Launch_agent.Resumable.t ->
  string list ->
  Launch_argv.conversation ->
  (Arg.t list, error) result
(** [resume_argv(kind, argv, sid)]. *)

val without_copilot_mesh : fs -> string list -> (string list, error) result
(** [agentmcp.without_copilot_mesh]. A configuration Python's [json.loads] reads
    but the strict decoder refuses gives [Error (Strict_json _)]: Python may
    take it for Mesh's and remove it, so keeping it could resume with another
    installation's board definition. *)

type opencode2_error =
  | Not_opencode
  | Model_on_fresh
  | Unknown_option of string

val opencode2_message : opencode2_error -> string

val opencode2_command :
  fresh:bool -> string list -> (Arg.t list, opencode2_error) result
(** [opencode2_command(words, fresh=...)]: the saved program word,
    [--standalone], then the saved words OpenCode 2 takes. *)

val resumed_codex_id : string list -> string option
(** [resumed_codex_id]: {!Mesh_agent_codex_argv.resumed_id}. *)

type profile_error =
  | Closed_profile
  | Canonical_id
  | Bounded_arguments
  | Ambiguous_entry
  | Profile_refused of error
  | Bounded_profile
  | Not_admitted
      (** {!Mesh_resume_profile.of_json} refused the profile Python would build:
          its fingerprint is computed over Yojson's encoding, which escapes
          U+007F where [json.dumps] does not, so an argument holding DEL is
          refused here (never admitted with another fingerprint). *)

val profile_message : profile_error -> string

val build_resume_profile :
  install ->
  fs ->
  kind:Launch_json.t ->
  saved_argv:Launch_json.t ->
  conversation_id:Launch_json.t ->
  (Mesh_resume_profile.t * Launch_json.t, profile_error) result
(** [build_resume_profile]: the admitted profile and the JSON object Python
    returns. Grants no launch authority. *)

type snapshot_error =
  | Closed_snapshot
  | Closed_descriptor
  | Bounded_source
  | Unconfigured_agent
  | Bounded_snapshot
  | Profile of profile_error

val snapshot_message : snapshot_error -> string

val build_resume_snapshot :
  install ->
  fs ->
  launchers:Launch_json.t ->
  descriptors:Launch_json.t ->
  (Launch_json.t, snapshot_error) result
(** [build_resume_snapshot]: pure but for the [--settings] read of a saved
    Claude command. *)
