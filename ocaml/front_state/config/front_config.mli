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
      the agent options and the runner settings file;
    - the accounts cache ([_ACCOUNTS]: the declared aliases, their launch
      profiles, the state of [accounts.json], the protected folders) and the
      lock that makes its refreshes run one at a time ([_ACCOUNTS_REFRESH]);
    - the account helper's four slots ([ACCOUNTS_SLOTS]) and its busy counter
      ([ACCOUNTS_QUEUE], at most {!helper_max_pending} runs waiting or running),
      shared by the account routes, the provisioning answer of [GET /api/config]
      and the managed launches;
    - the background refresh of the account protection
      ([_schedule_listing_account_refresh], {!protection}).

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
  stored : Launch_settings.named_options;
  revision : Launch_settings.revision option;
  error : string option;
      (** the file could not be read at start: every launch refuses *)
}

type owner = G5_config_route.Owner.t

(** [_ACCOUNTS["file"]]: what an agent is told of [accounts.json]. *)
type accounts_file = Absent | Refused | Read_whole

(** [_ACCOUNTS["signature"]]: [Not_read] is ["not read yet"], which no file
    state equals, so the first refresh always reads. *)
type signature = Not_read | Signature of string option

type accounts = {
  signature : signature;
  file : accounts_file;
  declared : G5_aliases.Alias.t list;  (** [_ACCOUNTS["accounts"]] *)
  launch_profiles : G5_aliases.Launch_profile.t list option;
  protected : string list option;
      (** [_ACCOUNTS["protected"]]: the protected folders, [None] before the
          first refresh. *)
}

val accounts_unread : accounts
(** The cache at start: nothing read, [Absent], no alias. *)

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
  | Accounts : accounts request
  | Set_accounts : accounts -> unit request
      (** the end of [_refresh_declared_accounts] ([_ACCOUNTS.update]) *)

type t

exception Shut_down

val create : effects -> launch:launch -> options:options -> t
(** The values read at start ([load_with_revision], [load_agent_options]). *)

type protection = {
  refresh : unit -> unit;
      (** A refresh ([declared_accounts]): its exception is logged, and the next
          one runs as planned. *)
  sleep : float -> unit;  (** The clock: injected by the tests. *)
}
(** The background refresh of the account protection: [server.py] refreshes the
    accounts at start ([_start_listing_account_refresh]) and at each listing
    round ([_schedule_listing_account_refresh]: one at a time, at least 5 s
    after the last one ended). The front refreshes at start, then
    {!protection_period} after each refresh ends, whether a listing runs or not.
*)

val protection_period : float
(** 5 s ([_LISTING_ACCOUNT_RETRY_SECONDS]). *)

val start : sw:Eio.Switch.t -> ?protection:protection -> t -> unit
(** Forks the owner, and the background refresh when [protection] is given.
    Called once. *)

val shutdown : t -> unit
(** Idempotent. *)

val call : t -> 'a request -> 'a
(** {violates} {!Shut_down} before {!start} or after {!shutdown}. *)

val with_write_lock : t -> (unit -> 'a) -> 'a
(** [async with LAUNCH_WRITE_LOCK]: one writer at a time, in the order they
    asked. An exception of [f] releases the lock and is raised again (the lock
    stays usable); [f] runs protected from cancellation, so a write is never
    left without its {!Set_launch} or {!Set_options}. *)

val with_accounts_refresh : t -> (unit -> 'a) -> 'a
(** [async with lock: await _refresh_declared_accounts()]: one refresh of the
    accounts cache at a time, the reads and the program run by [f] and the new
    cache given with {!Set_accounts}. Same exception and cancellation rules as
    {!with_write_lock}. *)

(** {1 The account helper} *)

val helper_max_pending : int
(** [ACCOUNTS_MAX_PENDING]: 4 + 8. *)

val helper_slots : t -> Eio.Semaphore.t
(** [ACCOUNTS_SLOTS]: four helpers at most run at once. *)

val helper_pending : t -> int ref
(** [ACCOUNTS_QUEUE["pending"]]: read and changed only between two waits of the
    fiber that holds it (as between two [await]s); runtime-only. *)

(** {1 What a lifecycle route uses}

    The launch routes ([/api/new], [/api/adopt], [/api/restore*], session
    actions) move to the front with these six routes, and use the owner as
    [server.py] uses its globals:

    - the launch settings ({!Launch}) and the agent options ({!Options}) read at
      each launch, never cached by the route ([allows_cwd], [stored_options];
      [Options.error] refuses the launch);
    - [_record_recent_folder] under {!with_write_lock}, as
      [POST /api/dirs/recent] writes the runner settings;
    - an alias launch, a restore and a switch refresh the accounts first
      ([declared_accounts]) through the same refresh as {!protection}, then read
      {!Accounts};
    - a managed launch takes a {!helper_slots} slot and counts in
      {!helper_pending}, refused (409) when it is full;
    - [api_logout_all] sends {!Clear_elevations}. *)
