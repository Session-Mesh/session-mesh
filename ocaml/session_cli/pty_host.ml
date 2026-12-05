(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type failure = Unreachable of string | Protocol of string

let failure_message = function Unreachable m | Protocol m -> m

type kind = Control | Data | Resize | End | Other of char

let kind_of_char = function
  | 'C' -> Control
  | 'D' -> Data
  | 'R' -> Resize
  | 'X' -> End
  | c -> Other c

let kind_to_char = function
  | Control -> 'C'
  | Data -> 'D'
  | Resize -> 'R'
  | End -> 'X'
  | Other c -> c

let max_payload = function
  | Data -> 8 * 1024 * 1024
  | Control | Resize | End | Other _ -> 256 * 1024

type t = { request : json -> (json, failure) result }

type session = {
  name : string;
  pid : int option;
  cwd : string option;
  attached : json option;
  created : json option;
}

let monotonic = Terminal.monotonic
let request_timeout = 5.

let encode_request json =
  Mesh_wire.encode { kind = 'C'; payload = Py_json.dumps json }

let write_all fd data =
  let len = String.length data in
  let rec go off =
    if off >= len then Ok ()
    else
      match Unix.write_substring fd data off (len - off) with
      | n -> go (off + n)
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> go off
      | exception Unix.Unix_error (e, _, _) ->
          Error (Unreachable (Unix.error_message e))
  in
  go 0

exception Closed
exception Timed_out

let read_exactly fd ~deadline len =
  let buf = Bytes.create len in
  let rec go off =
    if off >= len then ()
    else begin
      (match deadline with
      | None -> ()
      | Some limit -> (
          let remaining = limit -. monotonic () in
          if remaining <= 0. then raise Timed_out;
          match Unix.select [ fd ] [] [] remaining with
          | [], _, _ -> raise Timed_out
          | _ -> ()
          | exception Unix.Unix_error (Unix.EINTR, _, _) -> ()));
      match Unix.read fd buf off (len - off) with
      | 0 -> raise Closed
      | n -> go (off + n)
      | exception Unix.Unix_error ((Unix.EINTR | Unix.EAGAIN), _, _) -> go off
    end
  in
  go 0;
  Bytes.unsafe_to_string buf

let read_frame fd ~deadline =
  try
    let head = read_exactly fd ~deadline 5 in
    let kind = kind_of_char head.[0] in
    let length =
      (Char.code head.[1] lsl 24)
      lor (Char.code head.[2] lsl 16)
      lor (Char.code head.[3] lsl 8)
      lor Char.code head.[4]
    in
    if length > max_payload kind then
      Error
        (Unreachable
           (Printf.sprintf "frame %c of %d bytes refused" head.[0] length))
    else Ok (kind, read_exactly fd ~deadline length)
  with
  | Closed -> Error (Protocol "the PTY host closed the connection")
  | Timed_out -> Error (Unreachable "timed out")
  | Unix.Unix_error (e, _, _) -> Error (Unreachable (Unix.error_message e))

let limits : Mesh_jsonl_value.limits =
  { max_bytes = 256 * 1024; max_depth = 128; invalid_utf8 = Reject }

let decode_control payload =
  match Mesh_jsonl_value.decode limits payload with
  | Ok json -> Ok json
  | Error e -> Error (Protocol (Mesh_jsonl_value.error_message e))

let connect_unix ~socket =
  let request json =
    let fd = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
    Fun.protect
      ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
      (fun () ->
        let deadline = monotonic () +. request_timeout in
        (* A blocking AF_UNIX connect waits while the host's listen queue is full
           (Linux); the send timeout bounds it, and the writes, by the same delay. *)
        Unix.setsockopt_float fd Unix.SO_SNDTIMEO request_timeout;
        match Unix.connect fd (Unix.ADDR_UNIX socket) with
        | exception Unix.Unix_error (e, _, _) ->
            Error (Unreachable (Unix.error_message e))
        | () -> (
            match write_all fd (encode_request json) with
            | Error _ as e -> e
            | Ok () -> (
                match read_frame fd ~deadline:(Some deadline) with
                | Error _ as e -> e
                | Ok (Control, payload) -> decode_control payload
                | Ok ((Data | Resize | End | Other _), _) ->
                    Error (Protocol "invalid control reply"))))
  in
  { request }

let require value ~field =
  match value with
  | Some v -> Ok v
  | None -> Error (Protocol ("missing field " ^ field))

let decode_session = function
  | `Assoc fields -> (
      let field k = List.assoc_opt k fields in
      match field "name" with
      | Some (`String name) ->
          Ok
            {
              name;
              pid =
                (match field "pid" with Some (`Int n) -> Some n | _ -> None);
              cwd =
                (match field "cwd" with
                | Some (`String s) -> Some s
                | _ -> None);
              attached = field "attached";
              created = field "created";
            }
      | _ -> Error (Protocol "a session without a name"))
  | _ -> Error (Protocol "a session that is not an object")

let list_sessions host =
  match host.request (`Assoc [ ("op", `String "list") ]) with
  | Error _ as e -> e
  | Ok (`List rows) ->
      List.fold_right
        (fun row acc ->
          match (acc, decode_session row) with
          | Ok rest, Ok s -> Ok (s :: rest)
          | (Error _ as e), _ -> e
          | _, (Error _ as e) -> e)
        rows (Ok [])
  | Ok _ -> Error (Protocol "the PTY host's list is not a list")
