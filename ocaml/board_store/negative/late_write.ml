(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a write deferred past the end of the transaction. The only way to write
   is the [Write.t] a transaction's callback returns, which the backend carries out before it
   releases the lock; a callback cannot hand back a write to run once the lock is gone. *)
module Late (B : Board_store.BACKEND) = struct
  let late store (state : Board_state.t) =
    B.transact store (fun _loaded -> ((), fun () -> Some state))
end
