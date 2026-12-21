(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [/view] policy of [view.py]: the view roots, the protected entries
    (deny-list) and their identities, the reach of a capability, path
    resolution for documents named by agents, the session-opened documents'
    file scope, and the descriptor-only open.

    No HTTP and no signing key here: the capability's syntax, expiry and MAC
    are [View_capability] (server authentication library); this module takes
    the MAC check as a function ({!capability}). Every refusal is an {!error}
    carrying the status and text [view.py] answers with.

    {b Fail closed.} A protected identity that cannot be read (any error but
    "absent") refuses the request ({!Identity_unavailable}); a stat error on a
    directory above an opened file refuses it; on a platform that cannot name
    a descriptor nothing is served. No identity is cached between checks
    ([_deny_inodes] reads freshly each time: inode numbers are reused and
    keys rotated). *)

type error =
  | Identity_unavailable  (** 403 "Protected folder unavailable". *)
  | Outside_roots  (** 403 "Outside the allowed folders". *)
  | Protected_document  (** 403 "Document refused: protected folder". *)
  | Protected_folder  (** 403 "Protected folder" ([browse.py]). *)
  | Read_denied  (** 403 "Read denied" ([browse.py]). *)
  | Forbidden  (** 403 without text. *)
  | Not_found_at of string  (** 404 "Not found: <path>". *)
  | Not_found_text  (** 404 "Not found". *)
  | Not_found  (** 404 without text. *)
  | Folder_not_found of string  (** 404 "Folder not found: <target>". *)
  | Unreadable_name  (** 404 "Unreadable file name". *)
  | Invalid_target  (** 400 "Invalid target". *)
  | Web_page  (** 400 "A web page does not open in a panel; open it in a browser". *)
  | Object_expected  (** 400 "JSON object expected". *)
  | Path_expected  (** 400 "Path expected" ([browse.py]). *)
  | Scope_not_recorded  (** 503 "Document not opened: its access scope could not be recorded". *)
  | Server_error of string
      (** 500: what [view.py] or [browse.py] let escape: a symbolic link loop
          in a path they resolve (Python 3.12's [RuntimeError]), an [OSError]
          of [Path.exists] or [is_dir] other than "absent", a listing error
          other than a permission refusal. *)

exception Os_error of string
(** An [OSError] Python lets escape, raised by {!is_dir} and the other
    3.12 predicates; turned into [Server_error] by {!guard}. *)

val guard : (unit -> ('a, error) result) -> ('a, error) result
(** Run an entry point: [Os_error] and [View_path.Symlink_loop] become
    [Server_error]. *)

val is_dir : string -> bool
(** [Path.is_dir()] of Python 3.12. @raise Os_error for an error but
    ENOENT, ENOTDIR, EBADF or ELOOP. *)

val status : error -> int
val text : error -> string option

(** {1 Configuration} *)

type platform = Linux | Darwin | Other

val platform : platform
(** The build's system, as [sys.platform] tells [view._descriptor_is]. *)

type t
(** The policy's state: roots, deny-list, file-scope table. One per server. *)

val configure :
  home:string ->
  conf_dir:string ->
  env:(string -> string option) ->
  ?private_tmp:View_path.resolved View_path.t ->
  ?now:(unit -> float) ->
  ?log:(string -> unit) ->
  ?stat:(string -> int * int) ->
  ?scan:(string -> ((string * bool) list, Unix.error) result) ->
  ?store_owner:bool ->
  unit ->
  t
(** [view.configure] without the key: roots [home], [/tmp] and
    [private_tmp]; deny-list [conf_dir], [DENY_UNDER_HOME] under [home],
    [opencode/auth.json] and the opencode database files under
    [$XDG_DATA_HOME] ([env]), [$OPENCODE_DB] and its [-wal]/[-shm]; loads the
    file-scope table from [conf_dir]. [home] is [Path.home()] ([$HOME]).
    [now]: Unix seconds (default [Unix.gettimeofday]); [log]: the server's
    stdout lines (default: none). [stat] ([(st_dev, st_ino)], links
    followed, raising [Unix.Unix_error]) and [scan] (a directory's entries
    and whether each is a directory) are the identity reads, replaceable by
    tests as Python's tests replace [os.stat] and [os.scandir].
    [store_owner] (default [true]): this process owns the file-scope table.
    [false] for a reader (the front, while [server.py] records the
    session-opened documents): an unreadable table is never rewritten, the
    reader only file-scopes every document in memory. *)

val deny_account_files : t -> string list -> unit
(** [deny_account_files(folders)]: replace the account aliases' login files
    ({!account_login_files} in each folder) in the deny-list. *)

val private_tmpdir :
  named:string option -> roots:string list -> ?parent:string -> unit -> View_path.resolved View_path.t option
(** [_private_tmpdir] on macOS, given getconf's answer [named]: resolved
    (strictly), below [parent] (default [/private/var/folders]), a directory
    owned by this user that group and others cannot write, neither inside nor
    around one of [roots]. The caller asks getconf; nothing else does. An
    answer that is not absolute is [None], as [_darwin_user_temp_dir]
    drops it. *)

val home : t -> string
(** [Path.home()] as configured. *)

val roots : t -> View_path.resolved View_path.t list
(** [_roots()]: the view roots, resolved now. @raise View_path.Symlink_loop *)

val root_of : t -> _ View_path.t -> View_path.resolved View_path.t option
(** The deepest root containing the path. @raise View_path.Symlink_loop *)

val deny_list : t -> string list
(** [VIEW_DENY] as text, in order. *)

(** {1 Constants} *)

val deny_under_home : string list
val deny_not_walked : string list
val account_login_files : string list
val search_skip : string list
val view_ttl : int
val view_max_depth : int
val file_scope_max : int
val max_path_len : int
val max_bases : int
val max_depth : int
val search_limit : int
val max_ancestors : int
val md_ext : string list
val diff_ext : string list
val dir_scope_ext : string list
val session_file_scope_ext : string list

(** {1 Protected entries} *)

module Identities : Set.S with type elt = int * int
(** [(st_dev, st_ino)]. *)

val deny_identities : t -> (Identities.t, error) result
(** [_deny_inodes]: every protected entry and, unless refused by name only,
    every file and directory below it (links followed), read now. An entry
    refused by name only that the system forbids reading (EPERM) is logged
    once and refuses only its own name; any other error but ENOENT/ENOTDIR is
    {!Identity_unavailable}. *)

val lexically_denied : t -> string -> bool
(** [_lexically_denied]: the path as written, made absolute and [..]-folded
    against the current directory, is under a protected entry. *)

val denied :
  t -> ?identities:Identities.t -> View_path.resolved View_path.t -> (bool, error) result
(** [_denied]: lexically, then under a resolved protected entry, then the
    identity of the path or of one of its parents is protected. *)

val listed_entry_protected : t -> (string -> bool, error) result
(** The checks of {!denied} for the entries of a directory listing, the
    identities read once: [true] for an entry protected as written or once
    resolved (a link loop judged where it leads), and for one whose identity
    exists but cannot be read. [browse.py] lists such entries by name; the
    port leaves them out, as SECURITY.md says the file tree does. Building
    the check resolves the protected entries and, like {!denied}, may raise
    {!View_path.Symlink_loop}: call it under {!guard}. *)

val field : (string * 'a) list -> string -> 'a option
(** [dict.get] on an object as [json.loads] builds it: the last value of a
    key given twice. *)

(** {1 Capabilities} *)

type mode = File | Directory

type capability = { mode : mode; expiry : int; covers : scope:string -> bool }
(** A capability that parsed and had not expired, with its MAC check for a
    scope ([View_capability.covers token cap]). *)

type signer = mode -> expiry:int -> scope:string -> string
(** [_mac]: the 32 hex digits for a scope ([View_capability.mac token]). *)

val dir_scope_allowed : t -> _ View_path.t -> bool
(** @raise View_path.Symlink_loop (a root that loops) *)

val in_dir_scope : t -> _ View_path.t -> anchor:_ View_path.t -> bool
(** @raise View_path.Symlink_loop *)

val covers : t -> capability -> _ View_path.t -> bool
(** [_mac_ok]: a file capability for exactly this path, or a directory
    capability for one of its three nearest parents that reaches it (at most
    two directories below the anchor, no dot component, the anchor not a root
    and without dot component). No filesystem access for the path itself.
    @raise View_path.Symlink_loop *)

val issue_scope : t -> View_path.resolved View_path.t -> (mode * View_path.resolved View_path.t, error) result
(** [_issue_scope]: [Protected_document], or the mode and scope to sign. *)

val view_url : t -> signer -> View_path.resolved View_path.t -> (string, error) result
(** [view_url]: [/view/v2.<mode>.<exp>.<mac><percent-encoded path>],
    [exp = int(now) + VIEW_TTL]; a name that is not UTF-8 is
    [Unreadable_name]. *)

(** {1 The [/view] route, step by step}

    Each step returns the proof the next one takes, so a step cannot be
    skipped or reordered. *)

type admitted
type located
type authorized

val admit : t -> capability -> rest:string -> (admitted, error) result
(** Before any filesystem access, on the path as written
    ([normpath("/" + rest)]): a NUL byte, a lexically protected path or a
    path the capability does not cover is [Forbidden], the same answer for
    every path. *)

val locate : t -> admitted -> (located, error) result
(** [resolve_doc] of the admitted path; any refusal becomes [Not_found]. *)

val authorize : t -> located -> (authorized, error) result
(** [_authorize]: the protected identities, read now; [Forbidden] when the
    resolved path is protected or not covered by the same capability. *)

val authorized_path : authorized -> View_path.resolved View_path.t

type opened = private { fd : Unix.file_descr; path : View_path.resolved View_path.t; stats : Unix.stats }

val open_checked : t -> authorized -> (opened, error) result
(** [_open_checked]: opened once with [O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC]
    (a symlink or a FIFO swapped in never blocks nor is followed), then
    served only if the descriptor is a regular file, it and the directories
    above it up to its root are not protected (by the identities read by
    {!authorize} or read again now), and, last, the descriptor still is the
    file named by the path (Linux: [/proc/self/fd]; macOS: [F_GETPATH] and
    the same identity; elsewhere: never). [Not_found] otherwise;
    [Identity_unavailable] when the fresh read fails. The caller closes
    [fd]. *)

val open_admitted : t -> admitted -> (opened, error) result
(** After refreshing account protection, locate, authorize and open the
    admitted document. The caller owns the returned descriptor. *)

val read_bounded : opened -> limit:int -> (string, [ `Too_large ]) result
(** Read from the start of the already checked descriptor without reopening
    the path. Reject excess bytes even after file growth. The caller keeps
    ownership of the descriptor, including on an I/O exception. *)

val descriptor_is : Unix.file_descr -> string -> bool
(** [_descriptor_is]. *)

(** {1 Documents named by agents and clients} *)

val clean_path_arg : Yojson.Safe.t option -> string option
(** [_clean_path_arg]: a non-empty string of at most 4096 code points
    without NUL. *)

val clean_bases :
  t -> base:Yojson.Safe.t option -> bases:Yojson.Safe.t option -> (string list, error) result
(** [clean_bases]: the list's strings then [base], cleaned, absolute,
    [..]-folded, at most 64 parts, deduplicated, under a root as written or
    resolved; at most 4. *)

val resolve_doc : t -> ?base:string -> string -> (View_path.resolved View_path.t, error) result
(** [resolve_doc]: a directory stands for its [index.html], resolved again. *)

val resolve_relative : t -> string -> bases:string list -> (View_path.resolved View_path.t, error) result
(** [resolve_relative]: from each base and the directories around it (up to
    the git root, home or its root; never a shared root such as [/tmp]),
    then a single sub-project, then a unique match in the enclosing
    repositories (bounded walk). The first refusal is the one kept. *)

type description = {
  target : View_path.resolved View_path.t;
  url : string;
  ext : string;
  sandbox : string option;
  inert : bool;
  opens_links : bool;
  opens_sessions : bool;
  keeps_scroll : bool;
}

val describe_file : t -> signer -> string -> bases:string list -> (description, error) result
(** Same path policy as [describe_target], narrowed to a single file even for markup. *)

val describe_target :
  t -> signer -> Yojson.Safe.t -> base:Yojson.Safe.t option -> bases:Yojson.Safe.t option ->
  (description, error) result
(** [describe_target]: a non-string target is [Invalid_target]; empty, too
    long or with NUL is [Not_found_text]; [http(s)://] (case-insensitive) is
    [Web_page]. *)

val describe_request : t -> signer -> Yojson.Safe.t -> (description, error) result
(** [api_view]'s body: an object ([Object_expected]), then
    [describe_target(body["target"], body["base"], body["bases"] or [])]. *)

val description_json : description -> View_json.t
(** The JSON object [api_view] answers with, keys in Python's order. *)

val stat_target : t -> string -> (string option, error) result
(** [stat_target]: the mtime in nanoseconds as decimal text, or [None] for
    a URL, a missing or protected file, or any error but a symbolic link
    loop ([Server_error], as Python lets it escape). *)

(** {1 Session-opened documents} *)

val file_scope_only : t -> View_path.resolved View_path.t -> (unit, error) result
(** [file_scope_only]: until its capability would have expired, the
    document is signed in file mode only. The table is written before this
    returns ([Scope_not_recorded] when it cannot be); when it is full the
    oldest marker goes and every document is file-scoped until it would have
    ended. A marker already held for the path keeps the later of its cutoff
    and the new one (view.py overwrites it, which a backward clock step
    would shorten). The table keeps file names that are not UTF-8 exactly
    across a restart, as json.dumps and json.loads do. *)

val reload_file_scope : t -> unit
(** Read the file-scope table again, as another process may have written it
    since: what [_load_file_scope] reads, without its write when the process
    is not the table's owner. An unreadable table file-scopes every document
    until a capability's life from now. *)

val file_scope_forced : t -> _ View_path.t -> bool

val file_scope_all_until : t -> float

val file_scope_store_name : string
