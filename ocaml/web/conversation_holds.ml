(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = {
  now : unit -> float;
  recent_at : (string, float) Hashtbl.t;
  held : (string * string, unit) Hashtbl.t;
}

let recent_seconds = 120.

let create ~now =
  { now; recent_at = Hashtbl.create 16; held = Hashtbl.create 16 }

let remember t sids =
  let now = t.now () in
  List.iter (fun sid -> Hashtbl.replace t.recent_at sid now) sids

let recent t =
  let now = t.now () in
  let old =
    Hashtbl.fold
      (fun sid at acc -> if now -. at > recent_seconds then sid :: acc else acc)
      t.recent_at []
  in
  List.iter (Hashtbl.remove t.recent_at) old;
  Hashtbl.fold (fun sid _ acc -> sid :: acc) t.recent_at []

let begin_resume t ~agent ~sid =
  if Hashtbl.mem t.held (agent, sid) then false
  else (
    Hashtbl.replace t.held (agent, sid) ();
    true)

let end_resume t ~agent ~sid = Hashtbl.remove t.held (agent, sid)
let resuming t = Hashtbl.fold (fun (_, sid) () acc -> sid :: acc) t.held []
