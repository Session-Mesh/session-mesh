(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = { mutable data : string }

let create () = { data = "" }
let add t chunk = t.data <- (if t.data = "" then chunk else t.data ^ chunk)

type next =
  | Frame of Pty_host.kind * string
  | Need_more
  | Oversize of { kind : char; declared : int }

let next t =
  let n = String.length t.data in
  if n < 5 then Need_more
  else
    let kind = Pty_host.kind_of_char t.data.[0] in
    let declared =
      (Char.code t.data.[1] lsl 24)
      lor (Char.code t.data.[2] lsl 16)
      lor (Char.code t.data.[3] lsl 8)
      lor Char.code t.data.[4]
    in
    if declared > Pty_host.max_payload kind then
      Oversize { kind = t.data.[0]; declared }
    else if n < 5 + declared then Need_more
    else begin
      let payload = String.sub t.data 5 declared in
      t.data <- String.sub t.data (5 + declared) (n - 5 - declared);
      Frame (kind, payload)
    end

let pending t = String.length t.data
