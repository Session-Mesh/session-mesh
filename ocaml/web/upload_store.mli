(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The files of [POST /api/upload] ([_store_upload], [_clean_old_uploads]): one
    private directory per local day under [<cache>/uploads], a file name reduced
    to a safe one, an exclusive create (a second upload of the same name gets
    [-2], [-3], ... before its suffix), then the removal of the days older than
    14 days, never following a symbolic link. *)

type name
(** A file name made safe; only {!sanitize} builds one. Its text is not empty,
    holds only Python 3.12's word characters ({!Py_unicode.is_word}) and
    [. @ + - _], and neither starts nor ends with [.] or [_]. *)

val sanitize : string -> name
(** [re.sub(r"[^\w.@+-]+", "_", Path(filename).name).strip("._") or "file"] on
    the UTF-8 text (invalid bytes read as U+FFFD): the last path component
    ([Path.name]: no [/], [.] components skipped), each run of other characters
    one [_]. *)

val name_text : name -> string

type dir
(** The uploads directory, [<cache>/uploads]. *)

val dir : cache_dir:string -> dir
val dir_path : dir -> string

val keep_days : int
(** 14. *)

val store :
  dir ->
  day:string ->
  now:float ->
  log:(string -> unit) ->
  name ->
  string ->
  string
(** [_store_upload]: [dir] and [dir/day] made private ([0700], created when
    missing, opened with [O_NOFOLLOW]: a symbolic link there raises), the data
    written to a new [0600] file of the first free name, then
    {!clean_old}[ ~now]; the path of the file.
    {violates} [Unix.Unix_error] when a directory cannot be made private or the
    file cannot be created or written (a half-written file is removed first):
    the route's 500, as the [OSError] Python does not catch. *)

val clean_old : dir -> now:float -> log:(string -> unit) -> unit
(** [_clean_old_uploads]: each entry of [dir] that is a directory (not followed)
    last modified more than {!keep_days} before [now] loses its files and
    symbolic links (unlinked, never followed), then is removed; an error on one
    day is logged and the next goes on. Never raises. *)

type pending
(** A private staging file. The owner must abort it on cancellation or error. *)

val begin_upload : dir -> day:string -> name -> size:int -> pending
val append : pending -> string -> unit
val abort : pending -> unit
val commit : pending -> now:float -> log:(string -> unit) -> string
(** Publish only a complete file with the same collision policy as {!store}. *)

val commit_guarded : pending -> publish:((unit -> unit) -> unit) -> now:float -> log:(string -> unit) -> string
(** Check live authority before every exclusive link, including after a name collision. *)
