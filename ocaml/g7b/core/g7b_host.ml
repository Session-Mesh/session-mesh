(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type failure = Not_sent | Bad_reply | Unreachable | Cancelled

module type TRANSPORT = sig
  val request : ?timeout:float -> Yojson.Safe.t -> (Yojson.Safe.t, failure) result
end

module type CLOCK = sig
  val monotonic : unit -> float
  val wall : unit -> float
  val sleep : float -> (unit, G7b_error.t) result
end

let not_responding = "ptyhost is not responding (systemctl --user start session-mesh-pty)"

module type HOST = sig
  val host : ?timeout:float -> Yojson.Safe.t -> Yojson.Safe.t G7b_error.r
  val list : unit -> Yojson.Safe.t list G7b_error.r
end

module Make (T : TRANSPORT) : HOST = struct
  let host ?timeout req =
    match T.request ?timeout req with
    | Error Not_sent -> Error (G7b_error.http ~cls:Host_not_reached ~text:not_responding Service_unavailable)
    | Error Bad_reply -> Error (G7b_error.http ~cls:Host_bad_reply ~text:not_responding Service_unavailable)
    | Error Unreachable -> Error (G7b_error.unavailable not_responding)
    | Error Cancelled -> Error G7b_error.Cancelled
    | Ok reply -> (
        match reply with
        | `Assoc _ -> (
            match G7b_py.get reply "error" with
            | Some e when G7b_py.truthy e -> (
                match e with
                | `String text -> Error (G7b_error.bad_request text)
                | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
                    Error (G7b_error.Crash "TypeError: text argument must be str"))
            | Some _ | None -> Ok reply)
        | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ -> Ok reply)

  let list () =
    G7b_error.guard (fun () -> Result.map G7b_py.list_items (host (`Assoc [ ("op", `String "list") ])))
end

let op name fields = `Assoc (("op", `String name) :: fields)
