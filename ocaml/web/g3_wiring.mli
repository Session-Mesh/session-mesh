(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The view routes' real dependencies, as [server.py] sets them up at start:
    [view.configure(TOKEN, CONF_DIR)] (here a reader of the file-scope table),
    the account protection's program, the files [view.py] reads. *)

val create :
  hub:Front_config.t ->
  history:View_accounts.history ->
  fs:_ Eio.Path.t ->
  clock:_ Eio.Time.clock ->
  mgr:_ Eio_unix.Process.mgr ->
  getenv:(string -> string option) ->
  install_dir:string ->
  static_dir:string ->
  conf_dir:string ->
  (G3_routes.t, string) result
(** {b violators} an unreadable master token. {b violates} [Error] with the
    reason. A missing page template is reported, and only the pages that need
    it fail ({!G3_routes.create}). The account protection keeps its cache on
    [hub] ({!View_accounts}); [history]: whether this process writes
    [accounts-protected.json]. *)
