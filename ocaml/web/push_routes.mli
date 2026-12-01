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

val routes : Push_owner.t -> Route_handler.native list
(** The five routes, in registry order. *)
