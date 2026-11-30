(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The few Python library behaviours that [claudepolicy.py] and [claudewake.py]
    rely on, reproduced so that the native port answers as the Python module
    did. Paths and words are bytes, as Python's [surrogateescape] text is. *)

val normpath : string -> string
(** [os.path.normpath]: lexical, a leading [//] kept, never touches the disk. *)

val join : string -> string -> string
(** [os.path.join] for two components: an absolute second part replaces the
    first. *)

val path_join : string -> string -> string
(** [pathlib.Path(a) / b] rendered as a string: repeated slashes and [.]
    components dropped, no trailing slash, [..] kept. *)

val expanduser : environ:(string -> string option) -> string -> string
(** [os.path.expanduser]: [~] and [~/x] use [HOME] of [environ] when it is set
    (even empty), else the password entry; [~name] uses that user's entry; an
    unknown user leaves the path unchanged. *)

val realpath : string -> string
(** [os.path.realpath] with [strict=False]: symbolic links are resolved as far
    as the path exists, [..] after a link refers to the link's target, a loop
    leaves the rest of the path unresolved. The result is absolute.
    @raise Invalid_argument
      where Python raises [ValueError]: a component holding a NUL byte that the
      walk reaches. *)

val is_absolute : string -> bool

val strip : string -> string
(** [str.strip()]: Unicode white space at both ends. *)

val shlex_split : string -> (string list, string) result
(** [shlex.split] (POSIX mode, no comments): [Error] on an unclosed quote or a
    trailing backslash. *)

val shlex_join : string list -> string
(** [shlex.join]. *)

val which : path:string -> string -> string option
(** [shutil.which name ~path] (Python 3.12): a name with a directory part is
    checked as given (spelled as [os.path.split] then [os.path.join] give it) and never
    searched; an empty [path] finds nothing; else the first executable
    non-directory entry, an empty [PATH] entry meaning the current directory. *)
