(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The agents Mesh launches, as closed variants. A name from outside (a
    request, a settings file, a saved descriptor) becomes one of these once,
    with [of_string]; nothing downstream takes a string kind. *)

(** The nine launch presets of [launchplan._EXECUTABLES], in its order. *)
module Preset : sig
  type t =
    | Claude
    | Codex
    | Codex_yolo
    | Opencode
    | Agy
    | Copilot
    | Gemini
    | Pi
    | Vibe

  val all : t list
  (** In [launchplan.catalogue()] order. *)

  val to_string : t -> string
  (** [codex-yolo] for {!Codex_yolo}, else the agent's name. *)

  val of_string : string -> t option
end

(** The eight agents ([launchplan.agent_type]'s values). *)
module Agent : sig
  type t = Claude | Codex | Opencode | Agy | Copilot | Gemini | Pi | Vibe

  val all : t list
  val to_string : t -> string
  val of_string : string -> t option

  val of_preset : Preset.t -> t
  (** [launchplan.agent_type]: {!Preset.Codex_yolo} is {!Codex}. *)
end

(** The seven agents whose saved command [resumeargs] can rebuild (the keys of
    its [_SPEC]). Pi has no resume grammar: [resumeargs.resume_argv("pi", ...)]
    raises [KeyError] or, for an unread launcher with no word, falls through to
    a Codex command; here it is not a value of this type. *)
module Resumable : sig
  type t = Claude | Codex | Opencode | Gemini | Agy | Copilot | Vibe

  val all : t list
  val to_string : t -> string
  val of_string : string -> t option
  val to_agent : t -> Agent.t
end
