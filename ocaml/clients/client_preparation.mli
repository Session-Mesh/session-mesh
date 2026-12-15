(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Shared launch inputs. Files and executable probes go through the helper
    system; client implementations own their mutable preparation caches. *)
type runtime = {
  helpers : Lh_types.config;
  clean_env : (string * string) list;
  home : string;
  resource : string -> string option;
  helper : string option;
}

type profile = {
  environment : Launch_effects.profile;
  id : string;
  revision : string;
  history : string option;
}

type request = {
  command : string;
  cwd : string;
  profile : profile option;
  fresh : bool;
  require_lock : bool;
}

type hooks = G7b_launch.hooks = { id : string option }
type prepared = G7b_launch.prepared = { command : string; notice : string option option; hooks : hooks option }
(** [hooks = Some { id = None }] retains a completed preparation whose optional
    hook could not be installed. It is distinct from no preparation metadata. *)

type runner = request -> prepared G7b_error.r
type activation_request = {
  command : string;
  nonce : string;
  cwd : string;
  account_env : (string * string) list;
}
type activation =
  | Keep_command
  | Optional of (unit -> string G7b_error.r)
  | Required of (unit -> string G7b_error.r)
(** Deferred effects run on the caller's execution backend. Optional failures
    retain the original command; required failures refuse launch. Cancellation
    always propagates, including through optional activation. *)
type activator = activation_request -> activation
module type S = sig
  val create : runtime -> runner
  (** Instantiate once per owner, before serving requests. Creating the
      instance performs no file, process or network effects. *)
  val activate : runtime -> activator
  val session_cleanup : runtime -> nonce:string -> (unit -> unit) option
  (** Clear the client's transient session endpoint before an in-place restart. *)
end

val unchanged : string -> prepared
val of_lh : 'a Lh_error.r -> 'a G7b_error.r
(** Preserve the helper's HTTP refusal category, including Gemini settings. *)
module Identity : S
module Claude : S
module Codex : S
module Gemini : S
module Copilot : S
module Vibe : S
module Opencode : S
module Pi : S
