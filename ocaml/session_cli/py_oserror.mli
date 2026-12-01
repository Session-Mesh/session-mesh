(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Python's [OSError] text, as the clients print it. *)

val describe : Unix.error -> path:string -> string
(** [str(OSError)] of a failed open or read of [path]:
    [[Errno 2] No such file or directory: '/x/token']. *)

val read_text : string -> (string, string) result
(** [Path(path).read_text()] as bytes: the file's content, or the text of the
    [OSError] Python would raise. *)
