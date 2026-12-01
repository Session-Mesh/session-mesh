(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let now () =
  let days, ps = Ptime.Span.to_d_ps (Ptime.to_span (Ptime_clock.now ())) in
  let ns = Int64.(add (mul (of_int days) 86_400_000_000_000L) (div ps 1000L)) in
  if Int64.rem ns 1_000_000_000L = 0L then Int64.to_float (Int64.div ns 1_000_000_000L)
  else Int64.to_float ns /. 1e9
