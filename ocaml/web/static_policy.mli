(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The [Content-Security-Policy] of a response under [/static/], as
    [static_page_policy] sets it on every such response (refusals included):
    the policy of the file the path resolves to, whatever its spelling. *)

type root
(** The static directory, resolved ([Unix.realpath]), as [STATIC] is. *)

val root : string -> (root, string) result
val root_path : root -> string

val index_csp : string
val login_csp : string
val board_csp : string
val static_csp : string

val for_path : root -> string -> string option
(** [for_path root path], [path] the decoded request path ([request.path]):
    [None] unless it starts with ["/static/"]; otherwise [static_policy]:
    [os.path.normpath(os.path.join(STATIC, rest.strip("/")))] compared with
    [board.html], [index.html] and [login.html] of the root, else
    {!static_csp}. *)
