(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The operator path decides only with the claim Requests.claim answered. *)
module F (E : G7b_action_routes.ENV) = struct
  let approve id = E.decide_claimed id (`Assoc [ ("claim_nonce", `String "guessed") ])
end
