(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Group G3 of the route port answered by the front: the documents viewer.

    - [GET /view/{tail:.*}] ([Signed_link]): [view.view], the capability checked
      on the path as written before any filesystem access, then the account
      protection refreshed, the path resolved, authorized and opened once
      ({!View_policy.admit}, {!View_policy.locate}, {!View_policy.authorize},
      {!View_policy.open_checked}: each step takes the proof of the one before),
      and the answer written from the opened descriptor only ([_respond],
      {!View_render.plan});
    - [GET /viewlib/{name}] and [GET /viewlib/monaco/{tail:.+}] ([Signed_link]):
      the renderer's libraries;
    - [POST /api/view] ([Owner]): [view.api_view], the description and signed
      URL of a document;
    - [POST /api/ls] ([Owner]): [browse.api_ls].

    Kept forwarded, with the reason:
    - [POST /api/open], [POST /api/stat] ([Owner_or_session_token]): they read
      and write [opens.OPENS], the queue [server.py]'s session listing
      ([/api/sessions]) serves to the pages, in [server.py]'s memory;
    - [GET /api/dirs], [POST /api/dirs/recent]: [LAUNCH_SETTINGS] is
      [server.py]'s in-memory copy (changed by [/api/config/launch]), and the
      runner settings file is written under [server.py]'s [LAUNCH_WRITE_LOCK] by
      the session launches too (no file lock: two writers would lose updates);
      {!Config_routes} answers them on the front's configuration owner, bound by
      a test server only.

    [POST /api/upload] and [POST /api/external-open] are answered by
    {!Files_routes}.

    {b State.} The session-opened documents ([session-opened-documents.json])
    stay [server.py]'s: [/api/open] records them. The front reads the table
    again before each description it signs ({!View_policy.reload_file_scope})
    and never writes it. The protected account folders: see {!View_accounts}.

    Every call into the view policy runs on a system thread, one at a time (the
    policy's state is shared), as [asyncio.to_thread] keeps the lookups off the
    event loop. *)

type files = {
  markdown_template : string;  (** [static/markdown.html] *)
  diff_template : string;  (** [static/diff.html] *)
  code_template : string;  (** [static/code.html] *)
  history_bridge : string;
      (** [<script>] + [static/mesh-frame-history.js] + [</script>] *)
  monaco_version : string;  (** {!View_code.monaco_version} of Monaco's loader *)
}

val read_files : static_dir:string -> (files, string) result
(** What [view.py] and [codeview.py] read when imported. *)

type t

val create :
  policy:View_policy.t ->
  token:Master_token.t ->
  accounts:View_accounts.t ->
  static_dir:string ->
  files:(files, string) result ->
  fs:_ Eio.Path.t ->
  t
(** [policy]: configured as a reader of the file-scope table
    ([~store_owner:false]). [static_dir]: [server.py]'s [static/], resolved.
    [files]: [Error] when a page template could not be read (a static folder of
    the front's own, without them; [server.py] would not start): a page that
    needs one is then aiohttp's 500, every other answer is unchanged. *)

val accounts : t -> View_accounts.t
(** The account protection the view routes refresh. *)

val with_policy : t -> (View_policy.t -> 'a) -> 'a
(** The function on a system thread, under the policy's lock. *)

val routes : t -> Route_handler.native list
(** The native routes of the group, in registry order. *)
