(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The push routes ([Owner]) on the push owner ({!Push_owner}):
    [GET /api/push/key], [POST /api/push/subscribe], [.../unsubscribe],
    [.../detail], [.../act], with [server.py]'s checks in its order and its
    texts.

    Bound by [web/test/front_push_web.exe] only: [mesh-web] keeps them
    forwarded while [server.py]'s notifier writes [push.json] and issues the
    answer tokens.

    {b Known difference}: an unreadable [vapid.pem] is answered with the same
    status and [Unreadable VAPID key: ...] by both, but the text after the
    colon is the [cryptography] exception's in Python. *)

(** What [/api/push/act] needs once a token is redeemed: the listing's mesh
    sessions ([sessions()["mesh"]], [None] when it cannot be read: a 500) to
    check that the session still waits on that very question, and the
    keystroke ({!Push_keystroke.type_into}). *)
type act_backend = {
  mesh : unit -> Yojson.Safe.t list option;
  type_into : name:string -> string -> (unit, string) result;
  log : string -> unit;
}

val routes : ?act:act_backend -> Push_owner.t -> Route_handler.native list
(** The five routes, in registry order. Without [act], a redeemed token is
    answered 409 and nothing is typed (no listing to check against). *)
