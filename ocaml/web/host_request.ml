(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

type json = Yojson.Safe.t

type outcome =
  | Reply of json
  | Refused of string
  | Refused_not_text
  | Unreachable

let unreachable_text =
  "ptyhost is not responding (systemctl --user start session-mesh-pty)"

(* ptyhost.REQUEST_TIMEOUT *)
let timeout = 5.

let judge reply =
  match reply with
  | `Assoc fields -> (
      (* json.loads keeps the last of a duplicated key *)
      match List.assoc_opt "error" (List.rev fields) with
      | Some error when Pyjson.truthy error -> (
          match error with
          | `String text -> Refused text
          | _ -> Refused_not_text)
      | Some _ | None -> Reply reply)
  | _ -> Reply reply

let exchange (module Pty : Term_session.PTY) ~clock body =
  let once () =
    Eio.Switch.run @@ fun sw ->
    match Pty.connect ~sw with
    | Error `Host_unreachable -> None
    | Ok conn -> (
        Fun.protect ~finally:(fun () -> Pty.close conn) @@ fun () ->
        match
          Pty.send conn
            { Mesh_wire.kind = 'C'; payload = Pyjson.dumps_default body }
        with
        | exception Invalid_argument _ ->
            None (* over the frame bound: the host would close *)
        | Error `Closed -> None
        | Ok () -> (
            match Pty.recv conn with
            | Ok { kind = 'C'; payload } -> (
                match
                  Pyjson.decode ~max_bytes:(String.length payload + 1) payload
                with
                | Ok reply -> Some reply
                | Error (Pyjson.Too_large | Pyjson.Invalid) -> None)
            | Ok _ | Error `Closed -> None))
  in
  match Eio.Time.with_timeout clock timeout (fun () -> Ok (once ())) with
  | Ok reply -> reply
  | Error `Timeout -> None

let request pty ~clock body =
  match exchange pty ~clock body with
  | Some reply -> judge reply
  | None -> Unreachable
