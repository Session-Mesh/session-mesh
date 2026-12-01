(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

(* ptyhost.REQUEST_TIMEOUT *)
let timeout = 5.

exception Refused of string

(* ptyhost.frame *)
let frame kind payload =
  let head = Bytes.create 5 in
  Bytes.set head 0 kind;
  Bytes.set_int32_be head 1 (Int32.of_int (String.length payload));
  Bytes.to_string head ^ payload

(* str() of the host's "error" value, as LookupError(reply.get("error")) *)
let error_text = function
  | None | Some `Null -> "None"
  | Some (`String s) -> s
  | Some other -> Pyjson.dumps_default other

let exchange ~net ~pty_socket ~name data =
  Eio.Switch.run @@ fun sw ->
  let flow = Eio.Net.connect ~sw net (`Unix pty_socket) in
  Eio.Flow.copy_string
    (frame 'C'
       (Pyjson.dumps_default
          (`Assoc [ ("op", `String "attach"); ("name", `String name) ])))
    flow;
  let input = Eio.Buf_read.of_flow flow ~max_size:(4 * 1024 * 1024) in
  let kind = Eio.Buf_read.any_char input in
  let length =
    Int32.to_int (String.get_int32_be (Eio.Buf_read.take 4 input) 0)
  in
  if length < 0 || length > 4 * 1024 * 1024 then
    raise (Refused "invalid control reply");
  let payload = Eio.Buf_read.take length input in
  if kind <> 'C' then raise (Refused "invalid control reply");
  let reply =
    match Yojson.Safe.from_string payload with
    | reply -> reply
    | exception Yojson.Json_error message -> raise (Refused message)
  in
  let get key = match reply with `Assoc l -> List.assoc_opt key l | _ -> None in
  if not (Pyjson.truthy (Option.value ~default:`Null (get "ok"))) then
    raise (Refused (error_text (get "error")));
  Eio.Flow.copy_string (frame 'D' data) flow;
  Eio.Flow.shutdown flow `Send;
  let rec drain () =
    match Eio.Buf_read.ensure input 1 with
    | () ->
        Eio.Buf_read.consume input (Eio.Buf_read.buffered_bytes input);
        drain ()
    | exception End_of_file -> ()
  in
  drain ()

let type_into ~net ~clock ~pty_socket ~name data =
  match
    Eio.Time.with_timeout_exn clock timeout (fun () ->
        exchange ~net ~pty_socket ~name data)
  with
  | () -> Ok ()
  | exception (Eio.Cancel.Cancelled _ as c) -> raise c
  | exception Eio.Time.Timeout -> Error ""
  | exception Refused text -> Error text
  | exception End_of_file -> Error "0 bytes read on a total of 5 expected bytes"
  | exception exn -> Error (Printexc.to_string exn)
