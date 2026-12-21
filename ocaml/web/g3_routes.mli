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
      and write [opens.OPENS], the queue the session listing serves to the
      pages, which lives in the memory of whoever answers [/api/sessions]:
      {!opens_routes} answers them on the state hub, bound only where the hub
      runs the listing;
    - [GET /api/dirs], [POST /api/dirs/recent]: [LAUNCH_SETTINGS] is
      [server.py]'s in-memory copy (changed by [/api/config/launch]), and the
      runner settings file is written under [server.py]'s [LAUNCH_WRITE_LOCK] by
      the session launches too (no file lock: two writers would lose updates);
      {!Config_routes} answers them on the front's configuration owner, bound by
      a test server only.

    [POST /api/upload] and [POST /api/external-open] are answered by
    {!Files_routes}.

    {b State.} The session-opened documents ([session-opened-documents.json]):
    [/api/open] on a session token records them, and {!opens_routes} does when
    it is bound (the front is then the only runtime writer: [server.py] writes
    the table only when it starts). The front reads the table again before each
    description it signs ({!View_policy.reload_file_scope}) and writes it only
    through that route. The protected account folders: see {!View_accounts}.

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

val describe_document : t -> string -> string list ->
  (string * string, [ `Unavailable | `Out_of_scope | `Too_large ]) result

val read_document : t -> Lx_protocol.document_read ->
  (Lx_protocol.document_chunk, [ `Unavailable | `Out_of_scope | `Too_large ]) result
(** Read one bounded chunk of a file covered by a current signed file link.
    The extension separately checks its client and live session grant. *)

val routes : t -> Route_handler.native list
(** The native routes of the group, in registry order. *)

(** {1 The open queue} *)

type opens = {
  record : (int -> Yojson.Safe.t) -> unit;
      (** [OPENS.append(_record(...))]: [_prune()], the entry built from its
          sequence number, the bound of the queue. *)
  targets : session:string -> string list;
      (** The targets of the documents [session] opened, unpruned. *)
}

val opens_routes : t -> opens -> Route_handler.native list
(** [POST /api/open] and [POST /api/stat] ([Owner_or_session_token]), on the
    open queue of the state hub. Not in {!routes}: bound only where the hub is
    the one owner of the queue the pages read. A session token's [/api/open]
    answers [kind] and [target] only and records the document's file scope
    ({!View_policy.file_scope_only}); this process is then the only writer of
    [session-opened-documents.json] while it runs. *)
