(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The front's configuration state, owned as {!Front_state}'s: what [server.py]
    keeps in memory for the [/api/config] routes.

    - the elevation window ([ELEVATIONS], [ELEVATION_FAILURES]);
    - the launch settings in force and their revision ([LAUNCH_SETTINGS],
      [LAUNCH_REVISION]), which every launch reads;
    - the owner's stored agent options, their revision and the error that makes
      every launch refuse ([AGENT_OPTIONS], [AGENT_OPTIONS_REVISION],
      [AGENT_OPTIONS_ERROR]);
    - [LAUNCH_WRITE_LOCK], which serialises the writes of the launch settings,
      the agent options and the runner settings file.

    {b Ownership.} One fiber, the owner, holds the values; a {!request} runs to
    its end before the next, as the code between two [await]s of Python's event
    loop does. The owner does no I/O and never waits: the files are read and
    written by the caller, under {!with_write_lock}, and the result applied with
    a request ({!Set_launch}, {!Set_options}).

    {b One writer.} While [server.py] runs behind the front, it holds its own
    copy and is the only writer: [mesh-web] forwards the five [/api/config]
    routes and both [/api/dirs] routes. This owner is the copy the front serves
    from once those routes and every launch move together ([ocaml/README.md],
    "Library: front_config"). *)

type effects = {
  mono : unit -> float;  (** [time.monotonic()]: the elevation clock *)
  log : string -> unit;
}

type launch = {
  settings : Launch_settings.t;
  revision : Launch_settings.revision option;
}

type options = {
  stored : Launch_settings.options;
  revision : Launch_settings.revision option;
  error : string option;
      (** the file could not be read at start: every launch refuses *)
}

type owner = G5_config_route.Owner.t

(** Every request the owner answers, indexed by its answer. Closed. *)
type _ request =
  | Seconds_left : {
      binding : G5_config_route.Binding.t;
      cookie : string option;
    }
      -> int request  (** [elevation_seconds_left] *)
  | Elevate : {
      owner : owner;
      binding : G5_config_route.Binding.t;
      secret : string;
      nonce : string;  (** [secrets.token_urlsafe(32)], drawn by the caller *)
      https : bool;
      body : (string * Yojson.Safe.t) list;
    }
      -> G5_http.reply request  (** [api_config_elevate] after its body *)
  | Revoke : {
      owner : owner;
      cookie : string option;
      body : (string * Yojson.Safe.t) list;
    }
      -> G5_http.reply request
      (** [api_config_elevate_revoke] after its body *)
  | Require : {
      binding : G5_config_route.Binding.t;
      cookie : string option;
    }
      -> (G5_config_route.Elevation.active, G5_http.reply) result request
      (** [elevation_seconds_left(request) <= 0]: 403 [elevation-required] *)
  | Clear_elevations : unit request
      (** [api_logout_all]: [ELEVATIONS.clear()], [ELEVATION_FAILURES.clear()]
      *)
  | Launch : launch request
  | Set_launch : launch -> unit request  (** [apply_launch_settings] *)
  | Options : options request
  | Set_options : options -> unit request  (** [apply_agent_options] *)

type t

exception Shut_down

val create : effects -> launch:launch -> options:options -> t
(** The values read at start ([load_with_revision], [load_agent_options]). *)

val start : sw:Eio.Switch.t -> t -> unit
(** Forks the owner. Called once. *)

val shutdown : t -> unit
(** Idempotent. *)

val call : t -> 'a request -> 'a
(** {violates} {!Shut_down} before {!start} or after {!shutdown}. *)

val with_write_lock : t -> (unit -> 'a) -> 'a
(** [async with LAUNCH_WRITE_LOCK]: one writer at a time, in the order they
    asked. An exception of [f] releases the lock and is raised again (the lock
    stays usable); [f] runs protected from cancellation, so a write is never
    left without its {!Set_launch} or {!Set_options}. *)
