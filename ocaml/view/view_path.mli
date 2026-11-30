(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** POSIX path semantics of Python's [os.path] and [pathlib], as [view.py]
    and [browse.py] apply them. Paths are byte strings (Python's file names
    with [surrogateescape]); the view policy compares them exactly as Python
    compares [Path] objects: by their normalised text.

    Two kinds of absolute path are told apart by a phantom parameter:
    - {!lexical}: as written, made absolute and [..]-folded
      ([Path(os.path.abspath(p))]), symbolic links NOT followed;
    - {!resolved}: every symbolic link followed ([Path.resolve()], non-strict).
    Only {!realpath} makes a [resolved t]: a check that needs a resolved path
    cannot be given one as written. *)

type lexical
type resolved

type 'kind t = private string
(** An absolute path in [pathlib]'s normal form: no empty or ["."]
    component, no trailing slash, and the root ["/"] or, exactly as Python
    keeps it, ["//"]. *)

val to_string : _ t -> string

val lexical : cwd:string -> string -> lexical t
(** [Path(os.path.abspath(p))]: joined to [cwd] when relative, then
    [posixpath.normpath] ([..] folded, never above the root). *)

val as_lexical : _ t -> lexical t
(** A resolved path is also a path as written. *)

exception Symlink_loop of string
(** Python 3.12's [RuntimeError("Symlink loop from ...")]: the view lets it
    escape (a 500 answer). *)

val realpath : cwd:string -> string -> resolved t
(** [Path(p).resolve()] of Python 3.12, the version the release bundles
    ship ([os.path.realpath], non-strict): links are followed as far as they
    exist and a component that cannot be read is kept as it is; after a
    symbolic link loop, the rest of the path is joined unresolved, as 3.12
    does (3.13 and later go on resolving it).
    @raise Symlink_loop when the result cannot be stat'ed for a symbolic
    link loop. The text must hold no NUL byte (check {!has_nul} first:
    Python raises [ValueError]). *)

val realpath_unchecked : cwd:string -> string -> lexical t
(** The text of {!realpath} without its final stat: never raises
    {!Symlink_loop}, for a check that must also judge where a looping path
    leads. Not a [resolved t]: the loop check was skipped. *)

val realpath_strict : cwd:string -> string -> resolved t option
(** [Path(p).resolve(strict=True)]: [None] when a component is missing or
    unreadable, or for a loop. *)

val resolve : _ t -> resolved t
(** {!realpath} of an absolute path. @raise Symlink_loop *)

val parent : 'k t -> 'k t
val parents : 'k t -> 'k t list
(** [Path.parents]: the parent, its parent, ..., the root. *)

val join : string -> string -> string
(** [str(Path(a) / b)], as written ([..] kept: {!realpath} folds it after
    following the links before it, as Python does); an absolute [b] replaces
    [a]. *)

val child : _ t -> string -> string
(** [str(a / name)] for a single component: a path as written, to resolve
    or check again. *)

val name : _ t -> string
(** [Path.name]: the last component, [""] for the root. *)

val suffix : string -> string
(** [PurePath.suffix] of Python 3.12 for a file name: from the last ["."],
    unless that dot is the first or the last character. (Python 3.14 gives
    ["."] for a name ending in ["."] and [""] for ["..md"].) *)

val under : _ t -> _ t -> bool
(** [_under(path, base)]: equal, or [base] is one of [path]'s parents. *)

val relative_parts : _ t -> anchor:_ t -> string list option
(** [path.relative_to(anchor).parts], or [None] when [path] is not under
    [anchor]. *)

(** {1 Pure helpers on text} *)

val has_nul : string -> bool

val pathlib : string -> string
(** [str(Path(p))]: empty and ["."] components removed, [..] kept. *)

val normpath : string -> string
(** [posixpath.normpath]. *)

val is_absolute : string -> bool

val expanduser : home:string option -> string -> string
(** [os.path.expanduser]: [~] is [home] ([$HOME]), or the password
    database's entry for this user when [home] is [None]; [~name] is that
    user's directory. Unknown: unchanged. *)

val lower : string -> string
(** [str.lower()] of UTF-8 text (full Unicode case mapping, with the
    Final_Sigma context of U+03A3); invalid bytes are kept as they are. *)

val code_points : string -> int
(** [len(str)] of UTF-8 text; each invalid byte counts as one code point
    (as Python's [surrogateescape] does). *)

val is_utf8 : string -> bool
