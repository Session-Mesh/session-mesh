(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The proofs of G7b_adopt and G7b_rebind used as intended: read, never built. *)
let pid (d : G7b_adopt.Dead.t) = d.pid
let account (r : G7b_rebind.Revalidated.t) = r.account

module Routes (E : G7b_rebind.ENV) = struct
  module R = G7b_rebind.Make (E)

  let preview (owner : E.owner) = R.rebind owner ~body:"{}"
end
