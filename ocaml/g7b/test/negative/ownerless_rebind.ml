(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The rebind route runs only with the owner proof its environment's guard made. *)
module Routes (E : G7b_rebind.ENV) = struct
  module R = G7b_rebind.Make (E)

  let preview () = R.rebind () ~body:"{}"
end
