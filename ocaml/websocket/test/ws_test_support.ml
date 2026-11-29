(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Client-side frames for the tests, including malformed ones. *)

(* The Sec-WebSocket-Key of RFC 6455, section 1.3. *)
let sample_key = Base64.encode_string "the sample nonce"

let header_bytes ~fin ~rsv ~opcode ~masked ~force len =
  let b = Buffer.create 14 in
  Buffer.add_char b
    (Char.chr ((if fin then 0x80 else 0) lor (rsv lsl 4) lor opcode));
  let m = if masked then 0x80 else 0 in
  (match force with
  | `Minimal when len < 126 -> Buffer.add_char b (Char.chr (m lor len))
  | (`Minimal | `Len16) when len < 0x10000 ->
      Buffer.add_char b (Char.chr (m lor 126));
      Buffer.add_uint16_be b len
  | `Minimal | `Len16 | `Len64 ->
      Buffer.add_char b (Char.chr (m lor 127));
      Buffer.add_int64_be b (Int64.of_int len));
  b

let mask_with mask payload =
  String.mapi
    (fun i c -> Char.chr (Char.code c lxor Char.code mask.[i land 3]))
    payload

let client_frame ?(fin = true) ?(rsv = 0) ?(force = `Minimal) ~mask ~opcode
    payload =
  let b =
    header_bytes ~fin ~rsv ~opcode ~masked:true ~force (String.length payload)
  in
  Buffer.add_string b mask;
  Buffer.add_string b (mask_with mask payload);
  Buffer.contents b

let unmasked_frame ~opcode payload =
  let b =
    header_bytes ~fin:true ~rsv:0 ~opcode ~masked:false ~force:`Minimal
      (String.length payload)
  in
  Buffer.add_string b payload;
  Buffer.contents b

(* A masked header declaring a 64-bit length, without its payload. *)
let raw_header ?(fin = true) ~opcode ~len64 () =
  let b = Buffer.create 14 in
  Buffer.add_char b (Char.chr ((if fin then 0x80 else 0) lor opcode));
  Buffer.add_char b (Char.chr (0x80 lor 127));
  Buffer.add_int64_be b len64;
  Buffer.add_string b "\x00\x00\x00\x00";
  Buffer.contents b

let prop ?(count = 200) ?print name gen f =
  Alcotest.test_case name `Quick (fun () ->
      QCheck2.Test.check_exn (QCheck2.Test.make ?print ~count ~name gen f))
