(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The RFC 6455 codec without input or output: random message sequences cut
   into random frames and chunks, every refusal of the decoder, UTF-8, close
   codes and the handshake. *)

open Ws_test_support

let check = Alcotest.check

(* ---------------------------------------------------------------- UTF-8 *)

let utf8_pieces =
  [|
    "a";
    "\xc3\xa9";
    "\xe2\x82\xac";
    "\xf0\x9f\x98\x80";
    "\xed\x9f\xbf";
    "\xee\x80\x80";
    "\xf4\x8f\xbf\xbf";
    "\x80";
    "\xc0\xaf";
    "\xed\xa0\x80";
    "\xf4\x90\x80\x80";
    "\xff";
    "\xe2\x82";
    "\xf0\x9f";
    "\xc2";
  |]

let gen_utf8ish =
  QCheck2.Gen.(
    map (String.concat "")
      (list_size (int_range 0 12)
         (oneof
            [ oneof_array utf8_pieces; string_size ~gen:char (int_range 0 3) ])))

let utf8_matches_stdlib =
  prop ~count:5000 "Ws_utf8.valid = String.is_valid_utf_8" gen_utf8ish (fun s ->
      Ws_utf8.valid s = String.is_valid_utf_8 s)

(* Fed in pieces, the verdict is the same, and an [Error] comes on the first
   piece whose bytes cannot be completed into valid text. *)
let utf8_incremental =
  prop ~count:5000 "UTF-8 by pieces, failing fast"
    ~print:(fun (s, cuts) ->
      String.escaped s ^ " / " ^ String.concat "," (List.map string_of_int cuts))
    QCheck2.Gen.(pair gen_utf8ish (list_size (int_range 0 6) (int_range 0 8)))
    (fun (s, cuts) ->
      let n = String.length s in
      let rec feed st off cuts =
        if off = n then Ok st
        else
          let len =
            match cuts with c :: _ -> min (n - off) (c + 1) | [] -> n - off
          in
          match Ws_utf8.feed st s ~off ~len with
          | Error `Invalid -> Error (off, off + len)
          | Ok st ->
              feed st (off + len) (match cuts with _ :: r -> r | [] -> [])
      in
      (* the shortest prefix that no byte string can complete *)
      let first_bad =
        let rec go i =
          if i > n then None
          else
            let p = String.sub s 0 i in
            let completable =
              List.exists
                (fun tail -> String.is_valid_utf_8 (p ^ tail))
                [
                  "";
                  "\x80";
                  "\x80\x80";
                  "\x80\x80\x80";
                  "\xbf";
                  "\xbf\xbf";
                  "\xbf\xbf\xbf";
                  "\x90\x80\x80";
                  "\xa0\x80";
                  "\x8f\xbf\xbf";
                ]
            in
            if completable then go (i + 1) else Some i
        in
        go 0
      in
      match (feed Ws_utf8.start 0 cuts, first_bad) with
      | Ok st, None -> Ws_utf8.complete st = String.is_valid_utf_8 s
      | Error (start, stop), Some bad -> start < bad && bad <= stop
      | Ok _, Some _ | Error _, None -> false)

(* ---------------------------------------------------------------- messages *)

type msg = T of string | B of string

let gen_payload =
  QCheck2.Gen.(
    oneof
      [
        string_size ~gen:printable (int_range 0 40);
        map (String.concat "")
          (list_size (int_range 0 20) (oneof_array (Array.sub utf8_pieces 0 7)));
        string_size ~gen:char (int_range 0 300);
        string_size ~gen:char (int_range 65530 65540);
      ])

let gen_msg =
  QCheck2.Gen.(
    gen_payload >|= fun p -> if String.is_valid_utf_8 p then T p else B p)

let gen_mask = QCheck2.Gen.(string_size ~gen:char (return 4))

(* A message cut into 1..4 fragments, with a ping or pong between some. *)
let gen_wire_message =
  QCheck2.Gen.(
    let* m = gen_msg in
    let p = match m with T p | B p -> p in
    let* cuts = list_size (int_range 0 3) (int_range 0 (String.length p)) in
    let cuts = List.sort_uniq compare cuts in
    let* controls =
      list_size
        (return (List.length cuts))
        (option (string_size ~gen:char (int_range 0 125)))
    in
    let* masks = list_size (return (List.length cuts + 1)) gen_mask in
    return (m, cuts, controls, masks))

let encode_wire (m, cuts, controls, masks) =
  let p, opcode = match m with T p -> (p, 1) | B p -> (p, 2) in
  let bounds = (0 :: cuts) @ [ String.length p ] in
  let rec pieces = function
    | a :: (b :: _ as rest) -> String.sub p a (b - a) :: pieces rest
    | [ _ ] | [] -> []
  in
  let pieces = pieces bounds in
  let count = List.length pieces in
  let expected_controls = ref [] in
  let buf = Buffer.create 64 in
  List.iteri
    (fun i piece ->
      let fin = i = count - 1 in
      Buffer.add_string buf
        (client_frame ~fin
           ~opcode:(if i = 0 then opcode else 0)
           ~mask:(List.nth masks i) piece);
      if not fin then
        match List.nth controls i with
        | Some c ->
            Buffer.add_string buf
              (client_frame ~opcode:9 ~mask:"\x01\x02\x03\x04" c);
            expected_controls := Ws_frame.Ping c :: !expected_controls
        | None -> ())
    pieces;
  (Buffer.contents buf, List.rev !expected_controls)

let expected_events wires =
  List.concat_map
    (fun ((m, _, _, _) as w) ->
      let _, controls = encode_wire w in
      List.map (fun c -> Ws_frame.Message c) controls
      @ [
          Ws_frame.Message
            (match m with T p -> Ws_frame.Text p | B p -> Binary p);
        ])
    wires

let feed_in_chunks d s chunks =
  let n = String.length s in
  let rec go off chunks acc =
    if off >= n then List.concat (List.rev acc)
    else
      let len =
        match chunks with c :: _ -> min (n - off) (c + 1) | [] -> n - off
      in
      let evs = Ws_frame.feed d s ~off ~len in
      go (off + len) (match chunks with _ :: r -> r | [] -> []) (evs :: acc)
  in
  go 0 chunks []

let decoder_roundtrip =
  prop ~count:400 "random messages, frames and chunks"
    QCheck2.Gen.(
      pair
        (list_size (int_range 1 5) gen_wire_message)
        (list_size (int_range 0 40) (int_range 0 70000)))
    (fun (wires, chunks) ->
      let bytes =
        String.concat "" (List.map (fun w -> fst (encode_wire w)) wires)
      in
      let d = Ws_frame.decoder ~max_message:(4 * 1024 * 1024) in
      feed_in_chunks d bytes chunks = expected_events wires)

(* ---------------------------------------------------------------- refusals *)

let m = "\x37\xfa\x21\x3d"

let refusals : (string * string * Ws_close.t) list =
  let frame = client_frame ~mask:m in
  [
    ("RSV1", client_frame ~rsv:4 ~mask:m ~opcode:1 "x", Protocol_error);
    ("RSV2", client_frame ~rsv:2 ~mask:m ~opcode:2 "x", Protocol_error);
    ("RSV3 on a ping", client_frame ~rsv:1 ~mask:m ~opcode:9 "", Protocol_error);
    ("opcode 3", frame ~opcode:3 "", Protocol_error);
    ("opcode 7", frame ~opcode:7 "", Protocol_error);
    ("opcode 11", frame ~opcode:11 "", Protocol_error);
    ("opcode 15", frame ~opcode:15 "", Protocol_error);
    ("unmasked", unmasked_frame ~opcode:1 "hello", Protocol_error);
    ("fragmented ping", frame ~fin:false ~opcode:9 "", Protocol_error);
    ("fragmented close", frame ~fin:false ~opcode:8 "", Protocol_error);
    ("ping of 126 bytes", frame ~opcode:9 (String.make 126 'p'), Protocol_error);
    ("continuation first", frame ~opcode:0 "x", Protocol_error);
    ( "text inside a fragmented message",
      frame ~fin:false ~opcode:1 "a" ^ frame ~opcode:1 "b",
      Protocol_error );
    ( "binary inside a fragmented message",
      frame ~fin:false ~opcode:2 "a" ^ frame ~opcode:2 "b",
      Protocol_error );
    ( "125 in 16 bits",
      client_frame ~mask:m ~opcode:2 ~force:`Len16 (String.make 125 'x'),
      Protocol_error );
    ( "1000 in 64 bits",
      client_frame ~mask:m ~opcode:2 ~force:`Len64 (String.make 1000 'x'),
      Protocol_error );
    ("close of 1 byte", frame ~opcode:8 "\x03", Protocol_error);
    ("close 0", frame ~opcode:8 "\x00\x00", Protocol_error);
    ("close 999", frame ~opcode:8 "\x03\xe7", Protocol_error);
    ("close 1004", frame ~opcode:8 "\x03\xec", Protocol_error);
    ("close 1005", frame ~opcode:8 "\x03\xed", Protocol_error);
    ("close 1006", frame ~opcode:8 "\x03\xee", Protocol_error);
    ("close 1015", frame ~opcode:8 "\x03\xf7", Protocol_error);
    ("close 1016", frame ~opcode:8 "\x03\xf8", Protocol_error);
    ("close 2999", frame ~opcode:8 "\x0b\xb7", Protocol_error);
    ("close 5000", frame ~opcode:8 "\x13\x88", Protocol_error);
    ("close reason not UTF-8", frame ~opcode:8 "\x03\xe8\xff", Invalid_payload);
    ("text not UTF-8", frame ~opcode:1 "a\xc0\xafb", Invalid_payload);
    ( "text ending inside a character",
      frame ~opcode:1 "\xe2\x82",
      Invalid_payload );
    ( "fragments ending inside a character",
      frame ~fin:false ~opcode:1 "\xe2" ^ frame ~opcode:0 "\x82",
      Invalid_payload );
    ( "4 MiB + 1 declared",
      raw_header ~opcode:2 ~len64:(Int64.of_int ((4 * 1024 * 1024) + 1)) (),
      Message_too_big );
    ( "fragments beyond 4 MiB",
      frame ~fin:false ~opcode:2 (String.make (4 * 1024 * 1024) 'a')
      ^ frame ~opcode:0 "x",
      Message_too_big );
  ]

let test_refusals () =
  List.iter
    (fun (label, bytes, code) ->
      let d = Ws_frame.decoder ~max_message:(4 * 1024 * 1024) in
      (match
         List.rev (Ws_frame.feed d bytes ~off:0 ~len:(String.length bytes))
       with
      | Ws_frame.Failed c :: _ ->
          check Alcotest.int label (Ws_close.to_int code) (Ws_close.to_int c)
      | _ -> Alcotest.failf "%s: not refused" label);
      check Alcotest.bool (label ^ ": dead") true (Ws_frame.failed d);
      let again = client_frame ~mask:m ~opcode:1 "after" in
      check Alcotest.int
        (label ^ ": nothing after")
        0
        (List.length (Ws_frame.feed d again ~off:0 ~len:(String.length again))))
    refusals

(* The length is judged from the header: no payload byte is needed. *)
let test_refused_from_header () =
  let d = Ws_frame.decoder ~max_message:70_000 in
  let header = raw_header ~opcode:2 ~len64:70_001L () in
  match Ws_frame.feed d header ~off:0 ~len:(String.length header) with
  | [ Failed Message_too_big ] -> ()
  | _ -> Alcotest.fail "70001 bytes declared against a bound of 70000"

(* A 64-bit length has its top bit clear (RFC 6455, section 5.2): with it
   set, the frame is malformed, 1002 (aiohttp answers 1009). 2^62 to
   2^63 - 1 do not fit in OCaml's int and are beyond any bound: 1009. *)
let test_lengths_beyond_int () =
  List.iter
    (fun (label, len64, code) ->
      List.iter
        (fun opcode ->
          let d = Ws_frame.decoder ~max_message:(4 * 1024 * 1024) in
          let header = raw_header ~opcode ~len64 () in
          match Ws_frame.feed d header ~off:0 ~len:(String.length header) with
          | [ Failed c ] -> check Alcotest.int label code (Ws_close.to_int c)
          | _ -> Alcotest.failf "%s: not refused" label)
        [ 1; 2 ])
    [
      ("2^62", Int64.shift_left 1L 62, 1009);
      ("2^63 - 1", Int64.max_int, 1009);
      ("2^63", Int64.min_int, 1002);
      ("2^64 - 1", -1L, 1002);
    ]

(* Invalid text is refused at the first bad byte, before the frame ends. *)
let test_text_fails_fast () =
  let d = Ws_frame.decoder ~max_message:1000 in
  let f =
    client_frame ~mask:m ~opcode:1 ("ok" ^ "\xff" ^ String.make 500 'z')
  in
  match Ws_frame.feed d f ~off:0 ~len:20 with
  | [ Failed Invalid_payload ] -> ()
  | _ -> Alcotest.fail "the invalid byte is in the first 20 bytes"

(* An invalid close reason is refused at its first bad byte too, and a code
   that may not be sent before it. *)
let test_close_reason_fails_fast () =
  List.iter
    (fun (label, payload, expected) ->
      let d = Ws_frame.decoder ~max_message:1000 in
      let f = client_frame ~mask:m ~opcode:8 payload in
      (* the header (6 bytes), the code and the first byte of the reason *)
      match Ws_frame.feed d f ~off:0 ~len:9 with
      | [ Failed c ] -> check Alcotest.int label expected (Ws_close.to_int c)
      | _ -> Alcotest.failf "%s: not refused before the frame's end" label)
    [
      ("invalid reason", "\x03\xe8\xff" ^ String.make 50 'z', 1007);
      ("code that may not be sent", "\x03\xedz" ^ String.make 50 'z', 1002);
      ( "code that may not be sent, invalid reason",
        "\x03\xed\xff" ^ String.make 50 'z',
        1002 );
    ]

(* Ws_close.of_payload bounds the payload of a control frame itself. *)
let test_close_payload_bound () =
  let payload n = "\x03\xe8" ^ String.make n 'a' in
  (match Ws_close.of_payload (payload 123) with
  | Ok (Status { code = 1000; reason }) ->
      check Alcotest.int "reason of 123 bytes" 123 (String.length reason)
  | Ok _ | Error _ -> Alcotest.fail "reason of 123 bytes refused");
  (match Ws_close.of_payload (payload 124) with
  | Error Protocol_error -> ()
  | Ok _ | Error _ -> Alcotest.fail "reason of 124 bytes accepted");
  match Ws_close.of_payload "" with
  | Ok No_status -> ()
  | Ok _ | Error _ -> Alcotest.fail "empty payload"

let test_close_codes () =
  List.iter
    (fun code ->
      let d = Ws_frame.decoder ~max_message:10 in
      let payload = Bytes.create 4 in
      Bytes.set_uint16_be payload 0 code;
      Bytes.blit_string "ok" 0 payload 2 2;
      let f = client_frame ~mask:m ~opcode:8 (Bytes.to_string payload) in
      match Ws_frame.feed d f ~off:0 ~len:(String.length f) with
      | [ Message (Close (Status { code = c; reason = "ok" })) ] ->
          check Alcotest.int "code" code c
      | _ -> Alcotest.failf "close %d refused" code)
    [
      1000;
      1001;
      1002;
      1003;
      1007;
      1008;
      1009;
      1010;
      1011;
      1012;
      1013;
      1014;
      3000;
      3999;
      4000;
      4999;
    ];
  let d = Ws_frame.decoder ~max_message:10 in
  let f = client_frame ~mask:m ~opcode:8 "" in
  match Ws_frame.feed d f ~off:0 ~len:(String.length f) with
  | [ Message (Close No_status) ] -> ()
  | _ -> Alcotest.fail "empty close"

(* ---------------------------------------------------------------- encoder *)

let test_encoder () =
  let lengths = [ 0; 1; 125; 126; 127; 65535; 65536; 70000 ] in
  List.iter
    (fun n ->
      let p = String.make n 'q' in
      let f = Ws_frame.Out.bytes (Ws_frame.Out.binary p) in
      let header =
        match n with n when n < 126 -> 2 | n when n < 65536 -> 4 | _ -> 10
      in
      check Alcotest.int
        (Printf.sprintf "frame of %d" n)
        (header + n) (String.length f);
      check Alcotest.int "fin and opcode" 0x82 (Char.code f.[0]);
      check Alcotest.bool "not masked" true (Char.code f.[1] land 0x80 = 0);
      check Alcotest.string "payload" p (String.sub f header n))
    lengths;
  check Alcotest.bool "text must be UTF-8" true
    (Result.is_error (Ws_frame.Out.text "\xff"));
  check Alcotest.bool "ping of 126" true
    (Result.is_error (Ws_frame.Out.ping (String.make 126 'p')));
  check Alcotest.string "close 1008 logout" "\x88\x08\x03\xf0logout"
    (Ws_frame.Out.bytes (Ws_frame.Out.close Policy_logout));
  check Alcotest.string "close 1000" "\x88\x02\x03\xe8"
    (Ws_frame.Out.bytes (Ws_frame.Out.close Normal))

(* ---------------------------------------------------------------- handshake *)

let headers l = Http.Header.of_list l

let good =
  [
    ("Host", "127.0.0.1");
    ("Upgrade", "websocket");
    ("Connection", "Upgrade");
    ("Sec-WebSocket-Version", "13");
    ("Sec-WebSocket-Key", sample_key);
  ]

let refusal =
  Alcotest.testable
    (fun f (r : Ws_handshake.refusal) ->
      Format.pp_print_string f
        (match r with
        | Not_get -> "not GET"
        | Not_http_1_1 -> "not HTTP/1.1"
        | No_websocket_upgrade -> "no upgrade"
        | No_connection_upgrade -> "no connection upgrade"
        | Unsupported_version -> "version"
        | Invalid_key -> "key"))
    ( = )

let replace k v l = (k, v) :: List.filter (fun (k', _) -> k' <> k) l
let without k l = List.filter (fun (k', _) -> k' <> k) l

let test_handshake () =
  let check_h ?(meth = `GET) ?(version = `HTTP_1_1) label l expected =
    match (Ws_handshake.check ~meth ~version (headers l), expected) with
    | Ok key, Ok accept ->
        check Alcotest.string label accept (Ws_handshake.Client_key.accept key)
    | Error r, Error e -> check refusal label e r
    | Ok _, Error _ -> Alcotest.failf "%s: accepted" label
    | Error _, Ok _ -> Alcotest.failf "%s: refused" label
  in
  (* RFC 6455, section 1.3 *)
  check_h "RFC sample" good (Ok "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  check_h "Firefox's Connection"
    (replace "Connection" "keep-alive, Upgrade" good)
    (Ok "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  check_h "upgrade in any case"
    (replace "Upgrade" " WebSocket " good)
    (Ok "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  check_h ~meth:`POST "POST" good (Error Not_get);
  check_h ~version:`HTTP_1_0 "HTTP/1.0" good (Error Not_http_1_1);
  check_h "no Upgrade" (without "Upgrade" good) (Error No_websocket_upgrade);
  check_h "Upgrade h2c"
    (replace "Upgrade" "h2c" good)
    (Error No_websocket_upgrade);
  check_h "two Upgrade"
    (("Upgrade", "websocket") :: good)
    (Error No_websocket_upgrade);
  check_h "keep-alive only"
    (replace "Connection" "keep-alive" good)
    (Error No_connection_upgrade);
  check_h "upgraded is not upgrade"
    (replace "Connection" "upgraded" good)
    (Error No_connection_upgrade);
  check_h "version 8"
    (replace "Sec-WebSocket-Version" "8" good)
    (Error Unsupported_version);
  check_h "no version"
    (without "Sec-WebSocket-Version" good)
    (Error Unsupported_version);
  check_h "no key" (without "Sec-WebSocket-Key" good) (Error Invalid_key);
  check_h "two keys"
    (("Sec-WebSocket-Key", sample_key) :: good)
    (Error Invalid_key);
  List.iter
    (fun key ->
      check_h ("key " ^ key)
        (replace "Sec-WebSocket-Key" key good)
        (Error Invalid_key))
    [
      "";
      String.sub sample_key 0 22 (* no padding *);
      String.sub sample_key 0 21 ^ "R==" (* non-zero trailing bits *);
      String.sub sample_key 0 23 ^ "x";
      String.sub sample_key 0 20 ^ "-Q==" (* URL-safe alphabet *);
      sample_key ^ "dGhl";
      "AAAAAAAAAAAAAAAAAAAAAAA=";
    ];
  check
    Alcotest.(list (pair string string))
    "response headers"
    [
      ("upgrade", "websocket");
      ("connection", "Upgrade");
      ("sec-websocket-accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    ]
    (match Ws_handshake.check ~meth:`GET ~version:`HTTP_1_1 (headers good) with
    | Ok k -> Ws_handshake.response_headers k
    | Error _ -> [])

let () =
  Alcotest.run "websocket codec"
    [
      ("utf-8", [ utf8_matches_stdlib; utf8_incremental ]);
      ( "decoder",
        [
          decoder_roundtrip;
          Alcotest.test_case "every refusal" `Quick test_refusals;
          Alcotest.test_case "length refused from the header" `Quick
            test_refused_from_header;
          Alcotest.test_case "lengths beyond OCaml's int" `Quick
            test_lengths_beyond_int;
          Alcotest.test_case "text fails fast" `Quick test_text_fails_fast;
          Alcotest.test_case "close codes" `Quick test_close_codes;
          Alcotest.test_case "close reason fails fast" `Quick
            test_close_reason_fails_fast;
          Alcotest.test_case "close payload bound" `Quick
            test_close_payload_bound;
        ] );
      ("encoder", [ Alcotest.test_case "server frames" `Quick test_encoder ]);
      ( "handshake",
        [ Alcotest.test_case "checks and accept" `Quick test_handshake ] );
    ]
