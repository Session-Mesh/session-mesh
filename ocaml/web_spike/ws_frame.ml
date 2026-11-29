(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

exception Protocol_error of Web_types.Close_code.t * string

let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

module Client_key = struct
  type t = string

  let of_header key =
    match Base64.decode key with
    | Ok raw when String.length raw = 16 -> Ok key
    | Ok _ | Error _ -> Error `Invalid_key

  let accept key =
    Digestif.SHA1.(digest_string (key ^ guid) |> to_raw_string)
    |> Base64.encode_exn
end

type opcode = Binary_frame | Pong_frame | Close_frame

let opcode_value = function
  | Binary_frame -> 2
  | Pong_frame -> 10
  | Close_frame -> 8

type message =
  | Text of string
  | Binary of string
  | Close
  | Ping of string
  | Pong of string

let fail (code : Web_types.Close_code.t) reason =
  raise (Protocol_error (code, reason))

let unmask mask payload =
  String.mapi
    (fun i c -> Char.chr (Char.code c lxor Char.code mask.[i land 3]))
    payload

(* One frame: (fin, opcode, unmasked payload). [budget] is what is left of the
   message bound; the declared length is checked before anything is read. *)
let read_frame ~budget r =
  let b0 = Char.code (Eio.Buf_read.any_char r) in
  let b1 = Char.code (Eio.Buf_read.any_char r) in
  let fin = b0 land 0x80 <> 0 and opcode = b0 land 0x0f in
  if b0 land 0x70 <> 0 then fail Protocol_error "reserved bits";
  if not (List.mem opcode [ 0; 1; 2; 8; 9; 10 ]) then
    fail Protocol_error "opcode";
  if b1 land 0x80 = 0 then fail Protocol_error "unmasked client frame";
  let len =
    match b1 land 0x7f with
    | 126 -> Eio.Buf_read.BE.uint16 r
    | 127 ->
        let n = Eio.Buf_read.BE.uint64 r in
        if Int64.compare n 0L < 0 || Int64.compare n (Int64.of_int budget) > 0
        then fail Message_too_big "message too big";
        Int64.to_int n
    | n -> n
  in
  if opcode >= 8 && ((not fin) || len > 125) then
    fail Protocol_error "control frame";
  if opcode < 8 && len > budget then fail Message_too_big "message too big";
  let mask = Eio.Buf_read.take 4 r in
  (fin, opcode, unmask mask (Eio.Buf_read.take len r))

let control opcode payload =
  match opcode with
  | 9 -> Ping payload
  | 10 -> Pong payload
  | _ ->
      let n = String.length payload in
      if n = 1 then fail Protocol_error "close payload";
      if n > 2 && not (String.is_valid_utf_8 (String.sub payload 2 (n - 2)))
      then fail Invalid_payload "close reason";
      Close

let read_message_exn ~max_message r =
  (* Control frames may come between the fragments of a data message. A close
     ends the message; a ping or pong in the middle of one is dropped (the
     spike does not answer it), which a port must fix by returning it with the
     partial state kept. *)
  let rec start () =
    let fin, opcode, payload = read_frame ~budget:max_message r in
    if opcode >= 8 then control opcode payload
    else if opcode = 0 then fail Protocol_error "continuation without start"
    else if fin then finish opcode payload
    else continue opcode (Buffer.of_seq (String.to_seq payload))
  and continue opcode buf =
    let fin, op, payload =
      read_frame ~budget:(max_message - Buffer.length buf) r
    in
    if op >= 8 then
      match control op payload with
      | Close -> Close
      | Ping _ | Pong _ -> continue opcode buf
      | Text _ | Binary _ -> assert false
    else if op <> 0 then
      fail Protocol_error "new message inside a fragmented one"
    else (
      Buffer.add_string buf payload;
      if fin then finish opcode (Buffer.contents buf) else continue opcode buf)
  and finish opcode payload =
    if opcode = 1 then
      if String.is_valid_utf_8 payload then Text payload
      else fail Invalid_payload "text is not UTF-8"
    else Binary payload
  in
  start ()

let read_message ~max_message r =
  match read_message_exn ~max_message r with
  | message -> Ok message
  | exception Protocol_error (code, _reason) -> Error (`Violation code)
  | exception End_of_file -> Error `End_of_input

let header ~opcode ~masked len =
  let b = Buffer.create 14 in
  Buffer.add_char b (Char.chr (0x80 lor opcode));
  let m = if masked then 0x80 else 0 in
  if len < 126 then Buffer.add_char b (Char.chr (m lor len))
  else if len < 0x10000 then (
    Buffer.add_char b (Char.chr (m lor 126));
    Buffer.add_uint16_be b len)
  else (
    Buffer.add_char b (Char.chr (m lor 127));
    Buffer.add_int64_be b (Int64.of_int len));
  b

let encode_raw ~opcode payload =
  let b = header ~opcode ~masked:false (String.length payload) in
  Buffer.add_string b payload;
  Buffer.contents b

let encode_frame opcode payload =
  encode_raw ~opcode:(opcode_value opcode) payload

let encode_unmasked_for_tests = encode_raw

let encode_close code =
  let reason = Web_types.Close_code.reason code in
  let b = Buffer.create (2 + String.length reason) in
  Buffer.add_uint16_be b (Web_types.Close_code.to_int code);
  Buffer.add_string b reason;
  encode_frame Close_frame (Buffer.contents b)

let encode_client_frame ~opcode ~mask payload =
  let b = header ~opcode ~masked:true (String.length payload) in
  Buffer.add_string b mask;
  Buffer.add_string b (unmask mask payload);
  Buffer.contents b
