(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol
module G = Lx_grants
module E = Mesh_jsonl_rpc_envelope

let fixture = "vectors-v1.jsonl"

let limits =
  {
    Mesh_jsonl_value.max_bytes = P.Bounds.request_line_bytes;
    max_depth = 32;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

let server_limits = { limits with max_bytes = P.Bounds.response_line_bytes }
let line = Lx_vectors.line

let read_file path =
  let channel = open_in_bin path in
  Fun.protect
    ~finally:(fun () -> close_in channel)
    (fun () -> really_input_string channel (in_channel_length channel))

let member = Yojson.Safe.Util.member
let to_safe = Yojson.Safe.from_string

(* Vectors *)

let committed_file_is_generated () =
  Alcotest.(check string)
    "vectors-v1.jsonl is lx_vectors_gen.exe's output" (Lx_vectors.rendered ())
    (read_file fixture)

let req_key = function
  | None -> "null"
  | Some value -> Yojson.Safe.to_string value

(* Walk one example: every frame decodes into the closed types and encodes
   back to the same bytes; a refused client frame is followed by exactly the
   envelope's error; per stream, seq has no gap, replay precedes live output
   and nothing follows the final frame. *)
let check_vector json =
  let id = Yojson.Safe.Util.to_string (member "id" json) in
  let fail format =
    Printf.ksprintf (fun text -> Alcotest.fail (id ^ ": " ^ text)) format
  in
  let ops = Hashtbl.create 8
  and seqs = Hashtbl.create 8
  and ended = Hashtbl.create 8
  and admitted = Hashtbl.create 8 in
  let expected_error = ref None in
  (* the hello reply enabled output.admitted: every data frame follows it *)
  let announced = ref false in
  let steps = Yojson.Safe.Util.to_list (member "steps" json) in
  List.iter
    (fun step ->
      match
        (Yojson.Safe.Util.to_string (member "from" step), member "action" step)
      with
      | ("client" | "server" | "host" | "operator"), `String _ -> ()
      | "client", _ -> (
          let text = line (member "frame" step) in
          if String.length text > P.Bounds.request_line_bytes then
            fail "client line too long";
          match P.decode_request_line limits text with
          | Error (req, problem) -> expected_error := Some (E.error req problem)
          | Ok (request, decoded) ->
              let again = line (P.encode_request ?req:request.req decoded) in
              if again <> text then
                fail "request %s re-encodes as %s" text again;
              Hashtbl.replace ops (req_key request.req) (P.op_name decoded))
      | "server", _ -> (
          let text = line (member "frame" step) in
          match !expected_error with
          | Some error ->
              expected_error := None;
              if line error <> text then
                fail "expected %s, got %s" (line error) text
          | None -> (
              let frame =
                match E.decode_frame server_limits text with
                | Ok frame -> frame
                | Error problem ->
                    fail "server frame %s: %s" text problem.message
              in
              let req =
                match frame with
                | E.Event { req; _ } | E.Final { req; _ } -> req
              in
              let key = req_key req in
              let op =
                match Hashtbl.find_opt ops key with
                | Some op -> op
                | None -> fail "server frame for an unknown req %s" key
              in
              if Hashtbl.mem ended key then
                fail "frame after the final frame of req %s" key;
              match P.decode_frame ~op frame with
              | Error problem -> fail "server frame %s: %s" text problem
              | Ok decoded -> (
                  let again =
                    match decoded with
                    | P.Event event -> P.encode_event req event
                    | P.Reply reply -> P.encode_reply req reply
                    | P.Failure (code, message) ->
                        P.encode_error req code message
                  in
                  if line again <> text then
                    fail "frame %s re-encodes as %s" text (line again);
                  match decoded with
                  | P.Reply (P.Hello_ok { features = Some f; _ }) ->
                      announced := List.mem P.feature_output_admitted f;
                      Hashtbl.replace ended key ()
                  | P.Event (P.Output_admitted _) ->
                      if not !announced then
                        fail "output.admitted on a connection without it";
                      if Hashtbl.mem admitted key || Hashtbl.mem seqs key then
                        fail "output.admitted after the stream began";
                      Hashtbl.replace admitted key ()
                  | P.Event (P.Output_data { seq; replay; _ }) ->
                      if !announced && not (Hashtbl.mem admitted key) then
                        fail "data before output.admitted";
                      let next, live =
                        Option.value ~default:(0, false)
                          (Hashtbl.find_opt seqs key)
                      in
                      if seq <> next then
                        fail "seq %d where %d was due" seq next;
                      if replay && live then
                        fail "replay chunk after live output";
                      Hashtbl.replace seqs key (seq + 1, live || not replay)
                  | P.Event _ -> ()
                  | P.Reply _ | P.Failure _ -> Hashtbl.replace ended key ())))
      | other, _ -> fail "a step from %s needs a frame or an action" other)
    steps;
  if Option.is_some !expected_error then fail "a refused frame has no answer";
  Hashtbl.iter
    (fun key op ->
      if not (Hashtbl.mem ended key) then fail "req %s (%s) never ends" key op)
    ops

let every_vector_round_trips () =
  let lines =
    List.filter (( <> ) "") (String.split_on_char '\n' (read_file fixture))
  in
  Alcotest.(check int) "sixteen conformance examples" 16 (List.length lines);
  let ids =
    List.map
      (fun l -> Yojson.Safe.Util.to_string (member "id" (to_safe l)))
      lines
  in
  Alcotest.(check int)
    "unique ids" 16
    (List.length (List.sort_uniq compare ids));
  List.iter (fun l -> check_vector (to_safe l)) lines

(* Protocol *)

let decode text =
  match P.decode_request_line limits text with
  | Error (_, problem) -> Error problem.E.code
  | Ok (_, request) -> Ok request

let is_error code text =
  match decode text with Error c -> c = code | Ok _ -> false

let closed_requests () =
  let bad = E.Bad_request in
  Alcotest.(check bool) "exact scoped request" true
    (match decode {|{"op":"sessions.project","session":{"name":"a","created":1.5}}|} with
     | Ok (P.Sessions_project { name = "a"; created = 1.5 }) -> true
     | _ -> false);
  Alcotest.(check bool) "scoped request rejects extra fields" true
    (is_error bad
      {|{"op":"sessions.project","session":{"name":"a","created":1.5},"all":true}|});
  Alcotest.(check bool)
    "unknown op" true
    (is_error E.Unknown_op {|{"op":"write","data":"x"}|});
  Alcotest.(check bool)
    "extra field" true
    (is_error bad {|{"op":"ping","name":"alpha"}|});
  Alcotest.(check bool)
    "missing field" true
    (is_error bad {|{"op":"output.open","replay":"none"}|});
  Alcotest.(check bool)
    "unknown replay" true
    (is_error bad
       {|{"op":"output.open","session":{"name":"a","created":1.5},"replay":"all"}|});
  Alcotest.(check bool)
    "extra session field" true
    (is_error bad
       {|{"op":"output.open","session":{"name":"a","created":1.5,"pid":1},"replay":"none"}|});
  Alcotest.(check bool)
    "empty name" true
    (is_error bad
       {|{"op":"output.open","session":{"name":"","created":1.5},"replay":"none"}|});
  Alcotest.(check bool)
    "non-positive created" true
    (is_error bad
       {|{"op":"output.open","session":{"name":"a","created":0},"replay":"none"}|});
  Alcotest.(check bool)
    "short secret" true
    (is_error bad
       {|{"op":"hello","versions":[1],"client":"x","credential":{"client_id":"a","secret":"b"}}|});
  Alcotest.(check bool)
    "no versions" true
    (is_error bad {|{"op":"hello","versions":[],"client":"x"}|});
  Alcotest.(check bool)
    "features is a list" true
    (is_error bad {|{"op":"hello","versions":[1],"client":"x","features":"output.admitted"}|});
  Alcotest.(check bool)
    "features are printable names" true
    (is_error bad {|{"op":"hello","versions":[1],"client":"x","features":[""]}|});
  Alcotest.(check bool)
    "at most 16 features" true
    (is_error bad
       (Printf.sprintf {|{"op":"hello","versions":[1],"client":"x","features":[%s]}|}
          (String.concat "," (List.init 17 (Printf.sprintf {|"f%d"|})))));
  Alcotest.(check bool)
    "an unknown feature name is read" true
    (decode {|{"op":"hello","versions":[1],"client":"x","features":["output.admitted","later"]}|}
    = Ok
        (P.Hello
           {
             versions = [ 1 ];
             client = "x";
             credential = None;
             features = Some [ "output.admitted"; "later" ];
           }));
  Alcotest.(check bool)
    "control character in a label" true
    (is_error bad "{\"op\":\"pair.request\",\"label\":\"a\\u001bb\"}");
  Alcotest.(check bool)
    "cancel needs a req" true
    (is_error bad {|{"op":"cancel","target":null}|});
  (* An integral created, as a JavaScript client writes it, is the same incarnation. *)
  match
    decode
      {|{"op":"output.open","session":{"name":"a","created":1764950400},"replay":"none"}|}
  with
  | Ok (P.Output_open { session; _ }) ->
      Alcotest.(check bool)
        "integral created" true
        (Float.equal session.created 1764950400.)
  | _ -> Alcotest.fail "integral created refused"

(* Regressions: a repeated key, an integer created above 2^53, and controls
   in a label or a session name. *)
let hardened_fields () =
  let bad = E.Bad_request in
  let check label text = Alcotest.(check bool) label true (is_error bad text) in
  check "repeated op" {|{"op":"ping","op":"output.open"}|};
  check "repeated op, unknown first" {|{"op":"write","op":"ping"}|};
  check "repeated req" {|{"req":1,"req":2,"op":"ping"}|};
  check "repeated field" {|{"op":"pair.request","label":"a","label":"b"}|};
  check "repeated session key"
    {|{"op":"output.open","session":{"name":"a","name":"b","created":1.5},"replay":"none"}|};
  check "repeated credential key"
    {|{"op":"hello","versions":[1],"client":"x","credential":{"client_id":"a","client_id":"b","secret":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}}|};
  check "created above 2^53"
    {|{"op":"output.open","session":{"name":"a","created":9007199254740993},"replay":"none"}|};
  (match
     decode
       {|{"op":"output.open","session":{"name":"a","created":9007199254740992},"replay":"none"}|}
   with
  | Ok (P.Output_open { session; _ }) ->
      Alcotest.(check bool)
        "2^53 is exact" true
        (Float.equal session.created 9007199254740992.)
  | _ -> Alcotest.fail "2^53 refused");
  let label text =
    Printf.sprintf {|{"op":"pair.request","label":%s}|}
      (Yojson.Safe.to_string (`String text))
  and hello text =
    Printf.sprintf {|{"op":"hello","versions":[1],"client":%s}|}
      (Yojson.Safe.to_string (`String text))
  and name text =
    Printf.sprintf
      {|{"op":"output.open","session":{"name":%s,"created":1.5},"replay":"none"}|}
      (Yojson.Safe.to_string (`String text))
  in
  List.iter
    (fun (what, bytes) ->
      check ("label: " ^ what) (label ("a" ^ bytes ^ "b"));
      check ("hello client: " ^ what) (hello ("a" ^ bytes ^ "b"));
      check ("session name: " ^ what) (name ("a" ^ bytes ^ "b")))
    [
      ("line feed", "\n");
      ("escape", "\027");
      ("NUL", "\000");
      ("DEL", "\127");
      ("U+0080", "\xc2\x80");
      ("U+0085", "\xc2\x85");
      ("U+009B (CSI)", "\xc2\x9b");
      ("U+200E", "\xe2\x80\x8e");
      ("U+200F", "\xe2\x80\x8f");
      ("U+202A", "\xe2\x80\xaa");
      ("U+202E", "\xe2\x80\xae");
      ("U+2066", "\xe2\x81\xa6");
      ("U+2069", "\xe2\x81\xa9");
    ];
  (* Every Unicode Bidi_Control character, the line and paragraph
     separators and U+FEFF, written raw and as an escape. *)
  let escaped code =
    let quoted = Printf.sprintf {|"a\u%04X b"|} code in
    [
      Printf.sprintf {|{"op":"pair.request","label":%s}|} quoted;
      Printf.sprintf {|{"op":"hello","versions":[1],"client":%s}|} quoted;
      Printf.sprintf
        {|{"op":"output.open","session":{"name":%s,"created":1.5},"replay":"none"}|}
        quoted;
    ]
  in
  List.iter
    (fun code ->
      let what = Printf.sprintf "U+%04X" code in
      let raw =
        let buffer = Buffer.create 4 in
        Buffer.add_utf_8_uchar buffer (Uchar.of_int code);
        Buffer.contents buffer
      in
      check ("label: " ^ what) (label ("a" ^ raw ^ "b"));
      check ("hello client: " ^ what) (hello ("a" ^ raw ^ "b"));
      check ("session name: " ^ what) (name ("a" ^ raw ^ "b"));
      List.iter (check ("escaped " ^ what)) (escaped code))
    [
      0x061c;
      0x200e;
      0x200f;
      0x202a;
      0x202b;
      0x202c;
      0x202d;
      0x202e;
      0x2066;
      0x2067;
      0x2068;
      0x2069;
      0x2028;
      0x2029;
      0xfeff;
    ];
  (* Ordinary text beside them stays accepted, and so do invisible or
     combining characters outside the refused set: a zero-width space, a
     decomposed accent, the neighbours U+061B, U+2027 and U+202F. *)
  List.iter
    (fun text ->
      Alcotest.(check bool)
        ("accepted: " ^ text) true
        (Result.is_ok (decode (label text))
        && Result.is_ok (decode (hello text))
        && Result.is_ok (decode (name text))))
    [
      "viewer";
      "caf\xc3\xa9";
      "\xe2\x80\x8d";
      "\xe2\x81\xa0";
      "a b";
      "a\xe2\x80\x8bb";
      "cafe\xcc\x81";
      "a\xd8\x9bb";
      "a\xe2\x80\xa7b";
      "a\xe2\x80\xafb";
    ]

(* A created written with a fraction or an exponent must be the double it
   reads as: the same rule as for an integer above 2^53. *)
let float_created () =
  let request created =
    Printf.sprintf
      {|{"op":"output.open","session":{"name":"a","created":%s},"replay":"none"}|}
      created
  in
  List.iter
    (fun created ->
      Alcotest.(check bool)
        ("refused: " ^ created) true
        (is_error E.Bad_request (request created)))
    [
      "9007199254740993.0";
      "9.007199254740993e15";
      "9007199254740993e0";
      "4503599627370496.5";
      "1.00000000000000000001";
      "1764950400.1234560000000000001";
      "0.1000000000000000055511151231257827";
    ];
  List.iter
    (fun (created, value) ->
      match decode (request created) with
      | Ok (P.Output_open { session; _ }) ->
          Alcotest.(check bool)
            ("accepted: " ^ created) true
            (Float.equal session.created value)
      | _ -> Alcotest.fail ("refused: " ^ created))
    [
      ("9007199254740992.0", 9007199254740992.);
      ("9007199254740991.0", 9007199254740991.);
      ("1e3", 1000.);
      ("1.5E+3", 1500.);
      ("1.50", 1.5);
      ("0.1", 0.1);
      ("1764950400.123456", 1764950400.123456);
      ("1764950400.1234560", 1764950400.123456);
      ("1.7649504001234560e9", 1764950400.123456);
    ];
  (* What the encoder writes for a double is accepted back, shortest form or
     17 digits. *)
  let rng = Random.State.make [| 576 |] in
  for _ = 1 to 2000 do
    let value =
      1e9 +. Random.State.float rng 1e9 |> fun v ->
      if Random.State.bool rng then Float.round v else v
    in
    let session = { P.name = "a"; created = value } in
    let text =
      line (P.encode_request (P.Output_open { session; replay = P.No_replay }))
    in
    let seventeen = request (Printf.sprintf "%.17g" value) in
    match (decode text, decode seventeen) with
    | ( Ok (P.Output_open { session = back; _ }),
        Ok (P.Output_open { session = b17; _ }) )
      when Float.equal back.created value && Float.equal b17.created value ->
        ()
    | _ -> Alcotest.fail (Printf.sprintf "%s or its 17 digits refused" text)
  done

(* The server's line is UTF-8 whatever limits it passes: with Drop, a raw
   0xFF in a name would be removed and name another session. *)
let invalid_utf8_refused () =
  let drop =
    { limits with Mesh_jsonl_value.invalid_utf8 = Mesh_jsonl_value.Drop }
  in
  List.iter
    (fun (what, text) ->
      match P.decode_request_line drop text with
      | Error (_, problem) ->
          Alcotest.(check string)
            what "bad_request"
            (E.code_to_string problem.E.code)
      | Ok _ -> Alcotest.fail (what ^ ": accepted under Drop"))
    [
      ( "0xFF in a session name",
        "{\"op\":\"output.open\",\"session\":{\"name\":\"ab\xff\",\"created\":1.5},\"replay\":\"none\"}"
      );
      ("0xFF in a label", "{\"op\":\"pair.request\",\"label\":\"a\xffb\"}");
      ("truncated sequence", "{\"op\":\"pair.request\",\"label\":\"a\xe2\x80\"}");
    ];
  (* Valid text is unaffected by the override. *)
  Alcotest.(check bool)
    "valid line under Drop" true
    (Result.is_ok
       (P.decode_request_line drop {|{"op":"pair.request","label":"viewer"}|}))

let frames_are_closed () =
  let frame text =
    match E.decode_frame server_limits text with
    | Ok frame -> frame
    | Error problem -> Alcotest.fail problem.message
  in
  let refused op text = Result.is_error (P.decode_frame ~op (frame text)) in
  Alcotest.(check bool)
    "code outside the contract" true
    (refused "ping"
       {|{"v":1,"ok":false,"error":{"code":"teapot","message":""}}|});
  Alcotest.(check bool)
    "event the operation does not send" true
    (refused "sessions.list"
       {|{"v":1,"event":"output.data","seq":0,"replay":false,"data":"YQ=="}|});
  let big = Base64.encode_string (String.make (P.Bounds.chunk_bytes + 1) 'a') in
  Alcotest.(check bool)
    "chunk over 32 KiB" true
    (refused "output.open"
       (Printf.sprintf
          {|{"v":1,"event":"output.data","seq":0,"replay":false,"data":"%s"}|}
          big));
  Alcotest.(check bool)
    "row without list" true
    (refused "sessions.list"
       {|{"v":1,"ok":true,"sessions":[{"name":"a","created":1.5,"agent":null,"rights":["output"]}]}|});
  let admitted = {|{"v":1,"event":"output.admitted","session":{"name":"a","created":1.5},"replay":true}|} in
  Alcotest.(check bool)
    "output.admitted decodes" true
    (P.decode_frame ~op:"output.open" (frame admitted)
    = Ok (P.Event (P.Output_admitted { session = { P.name = "a"; created = 1.5 }; replay = true })));
  Alcotest.(check bool) "output.admitted answers output.open only" true (refused "sessions.list" admitted);
  Alcotest.(check bool)
    "output.admitted: replay is a boolean" true
    (refused "output.open"
       {|{"v":1,"event":"output.admitted","session":{"name":"a","created":1.5},"replay":"snapshot"}|});
  Alcotest.(check bool)
    "output.admitted: no other field" true
    (refused "output.open"
       {|{"v":1,"event":"output.admitted","session":{"name":"a","created":1.5},"replay":false,"seq":0}|});
  Alcotest.(check bool)
    "a hello reply without features" true
    (P.decode_frame ~op:"hello" (frame {|{"v":1,"ok":true,"version":1,"paired":true}|})
    = Ok (P.Reply (P.Hello_ok { version = 1; paired = true; features = None })));
  Alcotest.(check bool)
    "a hello reply with features" true
    (P.decode_frame ~op:"hello"
       (frame {|{"v":1,"ok":true,"version":1,"paired":false,"features":[]}|})
    = Ok (P.Reply (P.Hello_ok { version = 1; paired = false; features = Some [] })));
  Alcotest.(check bool)
    "a hello reply: features are names" true
    (refused "hello" {|{"v":1,"ok":true,"version":1,"paired":false,"features":[1]}|});
  List.iter
    (fun code ->
      Alcotest.(check bool)
        (P.code_to_string code) true
        (P.code_of_string (P.code_to_string code) = Some code))
    P.all_codes;
  Alcotest.(check int) "seventeen codes" 17 (List.length P.all_codes)

let bounds () =
  let open P.Bounds in
  Alcotest.(check bool)
    "an encoded chunk fits a response line" true
    ((4 * ((chunk_bytes + 2) / 3)) + 512 < response_line_bytes);
  Alcotest.(check bool)
    "per-client streams cover a connection's" true
    (streams_per_client >= streams_per_connection);
  Alcotest.(check bool)
    "connection queue holds its streams' queues" true
    (connection_queue_bytes >= streams_per_connection * stream_queue_bytes);
  Alcotest.(check int) "256-bit secret" 43 secret_length

(* Grants *)

let alpha = { P.name = "alpha"; created = 1764950400.25 }
let alpha_next = { alpha with created = 1764954000.75 }
let beta = { P.name = "beta"; created = 1764950460.5 }
let client = "client-a"
let ok = function Ok value -> value | Error _ -> Alcotest.fail "grant refused"
let both = [ P.List; P.Output ]

let refusal =
  Alcotest.testable
    (fun f -> function
      | `Not_found -> Format.pp_print_string f "not_found"
      | `Forbidden -> Format.pp_print_string f "forbidden")
    ( = )

let result = Alcotest.(result unit refusal)

let no_carry_to_a_new_incarnation () =
  let t = ok (G.grant G.empty ~client alpha both) in
  Alcotest.check result "granted" (Ok ())
    (G.check t ~client ~live:true alpha P.Output);
  Alcotest.check result "same name, new created" (Error `Not_found)
    (G.check t ~client ~live:true alpha_next P.List);
  Alcotest.(check int)
    "not listed" 0
    (List.length (G.visible t ~client ~live:[ alpha_next; beta ]));
  Alcotest.(check bool)
    "no wildcard" true
    (G.check
       (ok (G.grant G.empty ~client { alpha with name = "*" } both))
       ~client ~live:true alpha P.List
    = Error `Not_found)

let not_found_and_forbidden () =
  let t = ok (G.grant G.empty ~client alpha [ P.List ]) in
  Alcotest.check result "list only" (Error `Forbidden)
    (G.check t ~client ~live:true alpha P.Output);
  Alcotest.check result "ungranted live = absent"
    (G.check t ~client ~live:false beta P.List)
    (G.check t ~client ~live:true beta P.Output);
  Alcotest.check result "ended" (Error `Not_found)
    (G.check t ~client ~live:false alpha P.List);
  Alcotest.check result "another client" (Error `Not_found)
    (G.check t ~client:"client-b" ~live:true alpha P.List)

let output_needs_list () =
  Alcotest.(check bool)
    "output alone" true
    (G.grant G.empty ~client alpha [ P.Output ] = Error `Output_without_list);
  Alcotest.(check bool)
    "no right" true
    (G.grant G.empty ~client alpha [] = Error `Invalid);
  Alcotest.(check bool)
    "bad client id" true
    (G.grant G.empty ~client:"a b" alpha both = Error `Invalid);
  Alcotest.(check bool)
    "bad incarnation" true
    (G.grant G.empty ~client { alpha with created = Float.nan } both
    = Error `Invalid)

(* The history is a right of its own: output alone never gives it, and it
   needs output. *)
let replay_is_its_own_right () =
  let t = ok (G.grant G.empty ~client alpha both) in
  Alcotest.check result "output without replay" (Error `Forbidden)
    (G.check t ~client ~live:true alpha P.Replay);
  let all = [ P.List; P.Output; P.Replay ] in
  let t = ok (G.grant t ~client alpha all) in
  Alcotest.check result "replay granted" (Ok ())
    (G.check t ~client ~live:true alpha P.Replay);
  Alcotest.(check (list string)) "rights in order" [ "list"; "output"; "replay" ]
    (List.map P.right_to_string (G.rights t ~client alpha));
  Alcotest.check result "not to a new incarnation" (Error `Not_found)
    (G.check t ~client ~live:true alpha_next P.Replay);
  Alcotest.(check bool)
    "replay needs output" true
    (G.grant G.empty ~client alpha [ P.List; P.Replay ] = Error `Replay_without_output);
  let reduced = ok (G.grant t ~client alpha both) in
  Alcotest.(check bool) "removing replay moves the epoch" true (G.epoch reduced > G.epoch t);
  Alcotest.check result "and withdraws it" (Error `Forbidden)
    (G.check reduced ~client ~live:true alpha P.Replay);
  Alcotest.(check (option string)) "spelled replay" (Some "replay")
    (Option.map P.right_to_string (P.right_of_string "replay"))

let revocation_moves_the_epoch () =
  let t = ok (G.grant G.empty ~client alpha both) in
  let ticket =
    match G.admit t ~client ~live:true alpha with
    | Ok t -> t
    | Error _ -> Alcotest.fail "admit"
  in
  let revoked = G.revoke t ~client alpha in
  Alcotest.(check bool) "epoch moves on" true (G.epoch revoked > G.epoch t);
  Alcotest.(check bool) "ticket ends" false (G.still_admitted revoked ticket);
  let regranted = ok (G.grant revoked ~client alpha both) in
  Alcotest.(check bool)
    "a new grant does not revive the stream" false
    (G.still_admitted regranted ticket);
  let reduced = ok (G.grant t ~client alpha [ P.List ]) in
  Alcotest.(check bool)
    "removing output moves the epoch" true
    (G.epoch reduced > G.epoch t);
  Alcotest.(check bool)
    "and ends the stream" false
    (G.still_admitted reduced ticket);
  let unrelated = ok (G.grant t ~client beta both) in
  Alcotest.(check bool)
    "another grant leaves the stream" true
    (G.still_admitted unrelated ticket);
  let same = ok (G.grant t ~client alpha both) in
  Alcotest.(check bool)
    "granting the same rights again keeps it" true
    (G.still_admitted same ticket);
  let unpaired = G.revoke_client t ~client in
  Alcotest.(check bool)
    "unpairing ends it" false
    (G.still_admitted unpaired ticket);
  Alcotest.(check bool)
    "unpairing moves the epoch" true
    (G.epoch unpaired > G.epoch t);
  let ended = G.retain_live t ~live:[ beta ] in
  Alcotest.(check bool)
    "an ended incarnation's grant goes" false
    (G.still_admitted ended ticket);
  Alcotest.(check bool)
    "list-only cannot be admitted" true
    (Result.is_error (G.admit reduced ~client ~live:true alpha))

let grant_bounds () =
  let session i = { P.name = Printf.sprintf "s%d" i; created = 1.5 } in
  let full =
    List.fold_left
      (fun t i -> ok (G.grant t ~client (session i) both))
      G.empty
      (List.init P.Bounds.grants_per_client Fun.id)
  in
  Alcotest.(check int) "64 grants" 64 (G.grants full ~client);
  Alcotest.(check bool)
    "65th refused" true
    (G.grant full ~client (session 64) both = Error `Limit);
  Alcotest.(check bool)
    "changing an existing one is not a new grant" true
    (Result.is_ok (G.grant full ~client (session 0) [ P.List ]));
  let clients =
    List.fold_left
      (fun t i -> ok (G.grant t ~client:(Printf.sprintf "c%d" i) alpha both))
      G.empty
      (List.init P.Bounds.clients Fun.id)
  in
  Alcotest.(check bool)
    "17th client refused" true
    (G.grant clients ~client:"c-extra" alpha both = Error `Limit)

(* Random operations on a small universe: a stream still admitted always has
   the output right, and the epoch never moves back. *)
let random_operations () =
  let state = Random.State.make [| 576 |] in
  let sessions = [| alpha; alpha_next; beta |] and clients = [| "c1"; "c2" |] in
  let pick array = array.(Random.State.int state (Array.length array)) in
  let t = ref G.empty and tickets = ref [] in
  for _ = 1 to 5000 do
    let before = G.epoch !t in
    let client = pick clients and session = pick sessions in
    (match Random.State.int state 5 with
    | 0 -> (
        match G.grant !t ~client session both with
        | Ok n -> t := n
        | Error _ -> ())
    | 1 -> (
        match G.grant !t ~client session [ P.List ] with
        | Ok n -> t := n
        | Error _ -> ())
    | 2 -> t := G.revoke !t ~client session
    | 3 -> if Random.State.int state 4 = 0 then t := G.revoke_client !t ~client
    | _ -> (
        match G.admit !t ~client ~live:true session with
        | Ok ticket -> tickets := (client, session, ticket) :: !tickets
        | Error _ -> ()));
    if G.epoch !t < before then Alcotest.fail "epoch moved back";
    List.iter
      (fun (client, session, ticket) ->
        if
          G.still_admitted !t ticket
          && G.check !t ~client ~live:true session P.Output <> Ok ()
        then Alcotest.fail "a stream outlived its output right")
      !tickets
  done

let () =
  Alcotest.run "local_extension"
    [
      ( "vectors",
        [
          Alcotest.test_case "committed file is generated" `Quick
            committed_file_is_generated;
          Alcotest.test_case "every frame round-trips" `Quick
            every_vector_round_trips;
        ] );
      ( "protocol",
        [
          Alcotest.test_case "requests are closed" `Quick closed_requests;
          Alcotest.test_case "repeated keys, inexact created, controls" `Quick
            hardened_fields;
          Alcotest.test_case "created given with a fraction is exact" `Quick
            float_created;
          Alcotest.test_case "invalid UTF-8 is refused under Drop" `Quick
            invalid_utf8_refused;
          Alcotest.test_case "server frames are closed" `Quick frames_are_closed;
          Alcotest.test_case "bounds are consistent" `Quick bounds;
        ] );
      ( "grants",
        [
          Alcotest.test_case "no carry to a new incarnation" `Quick
            no_carry_to_a_new_incarnation;
          Alcotest.test_case "not_found and forbidden" `Quick
            not_found_and_forbidden;
          Alcotest.test_case "output needs list" `Quick output_needs_list;
          Alcotest.test_case "replay is its own right" `Quick replay_is_its_own_right;
          Alcotest.test_case "revocation moves the epoch" `Quick
            revocation_moves_the_epoch;
          Alcotest.test_case "bounds" `Quick grant_bounds;
          Alcotest.test_case "random operations" `Quick random_operations;
        ] );
    ]
