(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The terminal protocol without a server: vectors of ws_term's behaviour
   (each class also checked against server.py's recorded observations by
   tests/ws-terminal.test.ts), and the JSON bounds. *)

let check = Alcotest.check
let created = 1730000000.25
let ack_id = "abcdefghijklmnop0123"
let nonce = String.concat "" (List.init 16 (fun _ -> "ab"))

let negotiate ?(upgrade = true) q =
  Term_negotiation.negotiate (Term_query.of_string q)
    ~upgrade:(if upgrade then Ok () else Error ())

let refusal_of q =
  match negotiate q with
  | Ok _ -> "accepted"
  | Error r -> Term_negotiation.refusal_text r

let test_query () =
  let q = Term_query.of_string "a=1,2&b=x+y&%69d=%7a&c&&a=3&e=%zz&f=%4" in
  check
    Alcotest.(option string)
    "no comma split" (Some "1,2") (Term_query.first q "a");
  check Alcotest.(list string) "repeated" [ "1,2"; "3" ] (Term_query.all q "a");
  check Alcotest.(option string) "plus" (Some "x y") (Term_query.first q "b");
  check
    Alcotest.(option string)
    "escaped key and value" (Some "z") (Term_query.first q "id");
  check Alcotest.(option string) "no =" (Some "") (Term_query.first q "c");
  check Alcotest.(option string) "empty piece" (Some "") (Term_query.first q "");
  check
    Alcotest.(option string)
    "bad escape kept" (Some "%zz") (Term_query.first q "e");
  check
    Alcotest.(option string)
    "short escape kept" (Some "%4") (Term_query.first q "f");
  check
    Alcotest.(list string)
    "target" [ "x" ]
    (Term_query.keys (Term_query.of_target "/ws/a?x=1"))

let test_python_float () =
  List.iter
    (fun (text, expected) ->
      let got = Term_negotiation.python_float text in
      let same =
        match (got, expected) with
        | Some g, Some e -> Float.equal g e || (Float.is_nan g && Float.is_nan e)
        | None, None -> true
        | _ -> false
      in
      if not same then Alcotest.failf "float(%S)" text)
    [
      ("1", Some 1.0);
      (" 12.5 ", Some 12.5);
      ("+1.5", Some 1.5);
      ("-2", Some (-2.0));
      ("1_000.5", Some 1000.5);
      ("1e5", Some 1e5);
      ("1E-2", Some 0.01);
      (".5", Some 0.5);
      ("5.", Some 5.0);
      ("1e1_0", Some 1e10);
      ("\x1c7\x1f", Some 7.0);
      ("inf", Some infinity);
      ("-Infinity", Some neg_infinity);
      ("nAn", Some nan);
      ("1__0", None);
      ("_1", None);
      ("1_", None);
      ("1_.5", None);
      ("1._5", None);
      ("0x10", None);
      ("1e", None);
      (".", None);
      ("", None);
      ("1 2", None);
      ("1e5.0", None);
      ("e5", None);
      ("infinite", None);
      ("1\xc2\xa0", None) (* Python strips U+00A0: refused here *);
    ]

let test_negotiation_order () =
  List.iter
    (fun (q, expected) -> check Alcotest.string q expected (refusal_of q))
    [
      ("created=x", "Invalid terminal incarnation");
      ("created=1&created=2", "Invalid terminal incarnation");
      ("created=0", "Invalid terminal incarnation");
      ("created=inf", "Invalid terminal incarnation");
      ("input_ack_foo=1", "Invalid acknowledged input negotiation");
      ("input_ack=3", "Invalid acknowledged input negotiation");
      ("input_ack_id=x", "Invalid acknowledged input negotiation");
      ("input_ack=1&input_ack=1", "Invalid acknowledged input negotiation");
      ( "input_ack=1&input_ack_id=" ^ ack_id,
        "Invalid acknowledged input binding" );
      ( "input_ack=1&input_ack_id=short&input_ack_created=1",
        "Invalid acknowledged input binding" );
      ( "input_ack=1&input_ack_id=" ^ ack_id ^ "&input_ack_created=1e5",
        "Invalid acknowledged input binding" );
      ( "input_ack=1&input_ack_id=" ^ ack_id ^ "&input_ack_created=0",
        "Invalid acknowledged input incarnation" );
      ( "input_ack=1&input_ack_id=" ^ ack_id ^ "&input_ack_created="
        ^ String.make 400 '9',
        "Invalid acknowledged input incarnation" );
      ( "input_ack=2&input_ack_mode=old&input_ack_created=1",
        "Invalid acknowledged input v2 binding" );
      ( "input_ack=2&input_ack_mode=new&input_ack_created=1&input_ack_slot=1",
        "Invalid acknowledged input v2 binding" );
      ( "input_ack=2&input_ack_mode=resume&input_ack_created=1&input_ack_slot=64&input_ack_generation=1&input_ack_nonce="
        ^ nonce,
        "Invalid acknowledged input v2 actor" );
      ( "input_ack=2&input_ack_mode=resume&input_ack_created=1&input_ack_slot=01&input_ack_generation=1&input_ack_nonce="
        ^ nonce,
        "Invalid acknowledged input v2 actor" );
      ( "input_ack=2&input_ack_mode=resume&input_ack_created=1&input_ack_slot=1&input_ack_generation=9007199254740992&input_ack_nonce="
        ^ nonce,
        "Invalid acknowledged input v2 actor" );
      ( "input_ack=2&input_ack_mode=resume&input_ack_created=1&input_ack_slot=1&input_ack_generation=1&input_ack_nonce="
        ^ String.uppercase_ascii nonce,
        "Invalid acknowledged input v2 actor" );
      ( "created=2&input_ack=2&input_ack_mode=new&input_ack_created=1",
        "Conflicting terminal incarnation" );
      ( "created=1.0&input_ack=2&input_ack_mode=new&input_ack_created=1",
        "accepted" );
      ("pty_size=1&replay_geometry=1&rows=5", "accepted");
    ];
  (* the incarnation is checked before the upgrade, acknowledged input after *)
  let text q u =
    match negotiate ~upgrade:u q with
    | Ok _ -> "accepted"
    | Error r -> Term_negotiation.refusal_text r
  in
  check Alcotest.string "created first" "Invalid terminal incarnation"
    (text "created=x" false);
  check Alcotest.string "then the upgrade" "WebSocket expected"
    (text "input_ack=9" false)

let target =
  Result.get_ok (Term_attach.Target.make ~name:"x" ~rows:40 ~cols:120)

let negotiation q =
  match negotiate q with
  | Ok ((), n) -> n
  | Error _ -> Alcotest.failf "refused: %s" q

let json =
  Alcotest.testable
    (fun f v -> Format.pp_print_string f (Yojson.Safe.to_string v))
    ( = )

let parse s = Yojson.Safe.from_string s

let test_attach_request () =
  let req ?(watch = false) q =
    parse (Term_attach.request target ~watch (negotiation q))
  in
  check json "plain"
    (parse {|{"op":"attach","name":"x","rows":40,"cols":120}|})
    (req "");
  check json "size claim"
    (parse {|{"op":"attach","name":"x","rows":40,"cols":120,"size":"claim"}|})
    (req "pty_size=1");
  check json "conditional, no geometry, no watch"
    (parse {|{"op":"attach_if","name":"x","created":1730000000.25}|})
    (req "created=1730000000.25&pty_size=1");
  check json "conditional with watch"
    (parse
       {|{"op":"attach_if","name":"x","created":1730000000.25,"size":"claim"}|})
    (req ~watch:true "created=1730000000.25&pty_size=1");
  check json "v1"
    (parse
       (Printf.sprintf
          {|{"op":"attach","name":"x","rows":40,"cols":120,"input_ack_created":1730000000.25,"input_ack_id":"%s"}|}
          ack_id))
    (req
       ("input_ack=1&input_ack_id=" ^ ack_id
      ^ "&input_ack_created=1730000000.25"));
  check json "v2 resume"
    (parse
       (Printf.sprintf
          {|{"op":"attach","name":"x","rows":40,"cols":120,"input_ack_v2":{"mode":"resume","created":1730000000.25,"slot":3,"generation":7,"actor_nonce":"%s"}}|}
          nonce))
    (req
       ("input_ack=2&input_ack_mode=resume&input_ack_created=1730000000.25&input_ack_slot=3&input_ack_generation=7&input_ack_nonce="
      ^ nonce))

let caps =
  {|"pty_capabilities":["acknowledged_input_v1","acknowledged_input_v2","human_input_lease_v1","conditional_input_v1"]|}

let resolve ?(watch = false) q reply =
  match Term_attach.reply { kind = 'C'; payload = reply } with
  | Error `Refused -> Error "refused"
  | Ok r -> (
      match Term_attach.resolve target ~watch (negotiation q) r with
      | Ok b -> Ok b
      | Error `V2_refused -> Error "v2")

let preamble ?watch q reply =
  match resolve ?watch q reply with
  | Ok b -> List.map parse (Term_attach.preamble b)
  | Error e -> [ `String e ]

let test_attach_reply () =
  let refused payload =
    check Alcotest.bool payload true (Result.is_error (resolve "" payload))
  in
  List.iter refused
    [
      {|{"ok":false}|};
      {|{"ok":true,"outcome":"conflict"}|};
      {|{"ok":1}|};
      {|[]|};
      {|{"ok":tru|};
    ];
  check (Alcotest.list json) "verified"
    [ parse {|{"t":"bound","name":"x","created":1730000000.25}|} ]
    (preamble ~watch:true "created=1730000000.25&pty_size=1"
       ("{\"ok\":true," ^ caps ^ "}"));
  check (Alcotest.list json) "limited without watch"
    [ parse {|{"t":"limited"}|} ]
    (preamble "created=1730000000.25&pty_size=1" ("{\"ok\":true," ^ caps ^ "}"));
  check (Alcotest.list json) "v1 confirmed"
    [
      parse
        (Printf.sprintf
           {|{"t":"input_capability","supported":true,"created":1730000000.25,"id":"%s"}|}
           ack_id);
    ]
    (preamble
       ("input_ack=1&input_ack_id=" ^ ack_id
      ^ "&input_ack_created=1730000000.25")
       (Printf.sprintf
          {|{"ok":true,%s,"input_ack":{"id":"%s","created":1730000000.25}}|}
          caps ack_id));
  check (Alcotest.list json) "v1 not confirmed"
    [
      parse
        (Printf.sprintf
           {|{"t":"input_capability","supported":false,"created":1730000000.25,"id":"%s"}|}
           ack_id);
    ]
    (preamble
       ("input_ack=1&input_ack_id=" ^ ack_id
      ^ "&input_ack_created=1730000000.25")
       (Printf.sprintf
          {|{"ok":true,%s,"input_ack":{"id":"%s","created":1730000000.25,"x":1}}|}
          caps ack_id));
  let v2q = "input_ack=2&input_ack_mode=new&input_ack_created=1730000000.25" in
  check (Alcotest.list json) "v2 other incarnation"
    [ `String "v2" ]
    (preamble v2q
       (Printf.sprintf
          {|{"ok":true,%s,"input_ack_v2":{"created":1,"slot":3,"generation":7,"actor_nonce":"%s"}}|}
          caps nonce));
  check (Alcotest.list json) "v2 not advertised"
    [ `String "v2" ]
    (preamble v2q
       (Printf.sprintf
          {|{"ok":true,"input_ack_v2":{"created":1730000000.25,"slot":3,"generation":7,"actor_nonce":"%s"}}|}
          nonce));
  check (Alcotest.list json) "geometry passed on"
    [ parse {|{"t":"g","rows":33,"cols":null}|} ]
    (preamble "replay_geometry=1" {|{"ok":true,"replay_geometry":{"rows":33}}|});
  check Alcotest.bool "listing" true
    (Term_attach.conditional_input_supported target
       (Option.get (Term_negotiation.Incarnation.of_float created))
       {|[{"name":"x","created":1730000000.25,"pty_capabilities":["conditional_input_v1"]}]|});
  check Alcotest.bool "listing of two rows" false
    (Term_attach.conditional_input_supported target
       (Option.get (Term_negotiation.Incarnation.of_float created))
       {|[{"name":"x","created":1730000000.25,"pty_capabilities":["conditional_input_v1"]},{"name":"x"}]|})

let binding q reply =
  match resolve q reply with
  | Ok b -> b
  | Error e -> Alcotest.failf "binding: %s" e

let down b kind payload =
  match Term_relay.downstream b { kind; payload } with
  | Binary s -> "binary:" ^ s
  | Text t -> Yojson.Safe.to_string (parse t)
  | Skip -> "skip"
  | End -> "end"

let up_text b message =
  let u = Term_relay.text b message in
  ( (match u.forward with
    | Some f -> String.make 1 f.kind ^ Yojson.Safe.to_string (parse f.payload)
    | None -> "-"),
    u.wake )

let test_target () =
  let make name rows cols =
    Result.is_ok (Term_attach.Target.make ~name ~rows ~cols)
  in
  check Alcotest.bool "valid" true (make "A-b_9" 2 1000);
  check Alcotest.bool "48" true (make (String.make 48 'x') 40 120);
  check Alcotest.bool "49" false (make (String.make 49 'x') 40 120);
  check Alcotest.bool "empty" false (make "" 40 120);
  check Alcotest.bool "dot" false (make "a.b" 40 120);
  check Alcotest.bool "rows 1" false (make "a" 1 120);
  check Alcotest.bool "cols 1001" false (make "a" 40 1001)

let test_relay () =
  let plain = binding "pty_size=1" ("{\"ok\":true," ^ caps ^ "}") in
  check Alcotest.string "D" "binary:abc" (down plain 'D' "abc");
  check Alcotest.string "X" "end" (down plain 'X' "{}");
  check Alcotest.string "S" {|{"t":"s","rows":30,"cols":100,"owner":"you"}|}
    (down plain 'S' {|{"rows":30,"cols":100,"owner":"you"}|});
  check Alcotest.string "S bad owner" "skip"
    (down plain 'S' {|{"rows":30,"cols":100,"owner":"me"}|});
  check Alcotest.string "S float" "skip"
    (down plain 'S' {|{"rows":30.0,"cols":100,"owner":"you"}|});
  check Alcotest.string "C ignored" "skip"
    (down plain 'C' {|{"input_ack":true,"seq":1}|});
  let pair = Alcotest.(pair string bool) in
  check pair "resize claims"
    ({|R{"rows":30,"cols":-4,"size":"claim"}|}, false)
    (up_text plain {|{"t":"r","rows":30,"cols":-4}|});
  check pair "float dimension" ("-", false)
    (up_text plain {|{"t":"r","rows":30.9,"cols":4}|});
  check pair "take"
    ({|R{"rows":3,"cols":4,"size":"take"}|}, false)
    (up_text plain {|{"t":"r","rows":3,"cols":4,"size":"take"}|});
  check pair "lease release wakes"
    ({|H{"client_id":"client-0001","dirty":false}|}, true)
    (up_text plain {|{"t":"h","client_id":"client-0001","dirty":false}|});
  check pair "bool dimension" ("-", false)
    (up_text plain {|{"t":"r","rows":true,"cols":4}|});
  check pair "NaN" ("-", false)
    (up_text plain {|{"t":"r","rows":NaN,"cols":4}|});
  check pair "comment" ("-", false)
    (up_text plain {|{"t":"r","rows":3,"cols":4}/**/|});
  let fwd = (Term_relay.binary plain "\x00\x00\x00\x01a").forward in
  check
    Alcotest.(option char)
    "raw input is D" (Some 'D')
    (Option.map (fun (f : Mesh_wire.frame) -> f.kind) fwd);
  let limited =
    binding "created=1730000000.25&pty_size=1" ("{\"ok\":true," ^ caps ^ "}")
  in
  check pair "limited: no claim" ("-", false)
    (up_text limited {|{"t":"r","rows":3,"cols":4}|});
  check pair "limited: take"
    ({|R{"rows":3,"cols":4,"size":"take"}|}, false)
    (up_text limited {|{"t":"r","rows":3,"cols":4,"size":"take"}|});
  check Alcotest.string "limited: no S" "skip"
    (down limited 'S' {|{"rows":30,"cols":100,"owner":"you"}|});
  let v2 =
    binding "input_ack=2&input_ack_mode=new&input_ack_created=1730000000.25"
      (Printf.sprintf
         {|{"ok":true,%s,"input_ack_v2":{"created":1730000000.25,"slot":3,"generation":7,"actor_nonce":"%s"}}|}
         caps nonce)
  in
  check pair "v2 lease"
    ({|H{"slot":3,"generation":7,"dirty":false}|}, true)
    (up_text v2 {|{"t":"h","slot":3,"generation":7,"dirty":false}|});
  check pair "v2 other slot" ("-", false)
    (up_text v2 {|{"t":"h","slot":4,"generation":7,"dirty":false}|});
  check pair "v2 refuses the v1 lease" ("-", false)
    (up_text v2 {|{"t":"h","client_id":"client-0001","dirty":false}|});
  let reject = (Term_relay.binary v2 "\x00\x00\x00\x00a").reply in
  check
    Alcotest.(option string)
    "seq 0 rejected"
    (Some {|{"t": "input_rejected", "reason": "invalid_frame"}|}) reject;
  check Alcotest.bool "seq 1 forwarded as I" true
    ((Term_relay.binary v2 "\x00\x00\x00\x01a").forward
    = Some { kind = 'I'; payload = "\x00\x00\x00\x01a" });
  check Alcotest.string "v2 receipt"
    {|{"t":"input_ack","version":2,"input_ack":false,"seq":2,"created":1730000000.25,"slot":3,"generation":7,"reason":"stale"}|}
    (down v2 'C'
       {|{"input_ack":false,"seq":2,"created":1730000000.25,"slot":3,"generation":7,"reason":"stale"}|});
  check Alcotest.string "v2 receipt without reason" "skip"
    (down v2 'C'
       {|{"input_ack":false,"seq":2,"created":1730000000.25,"slot":3,"generation":7}|});
  (* a receipt is UTF-8 text or skipped: the host's bytes that are not UTF-8
     are refused by the decoder, an escaped lone surrogate read as U+FFFD *)
  let receipt reason =
    Term_relay.downstream v2
      {
        kind = 'C';
        payload =
          {|{"input_ack":false,"seq":2,"created":1730000000.25,"slot":3,"generation":7,"reason":"|}
          ^ reason ^ {|"}|};
      }
  in
  (match receipt "\xff" with
  | Skip -> ()
  | Binary _ | Text _ | End -> Alcotest.fail "reason not UTF-8 passed on");
  (match receipt {|\ud800|} with
  | Text t ->
      check Alcotest.bool "lone surrogate: UTF-8 text" true
        (String.is_valid_utf_8 t)
  | Binary _ | Skip | End -> Alcotest.fail "lone surrogate receipt");
  let v1 =
    binding
      ("input_ack=1&input_ack_id=" ^ ack_id ^ "&input_ack_created=1730000000.25")
      (Printf.sprintf
         {|{"ok":true,%s,"input_ack":{"id":"%s","created":1730000000.25}}|} caps
         ack_id)
  in
  check Alcotest.string "v1 receipt passed on with its fields, its t first"
    (Printf.sprintf
       {|{"t":"other","input_ack":true,"seq":8,"created":1730000000.25,"id":"%s","x":[1]}|}
       ack_id)
    (down v1 'C'
       (Printf.sprintf
          {|{"t":"other","input_ack":true,"seq":8,"created":1730000000.25,"id":"%s","x":[1]}|}
          ack_id))

let test_json_bounds () =
  let ok s = Result.is_ok (Term_json.decode s) in
  List.iter
    (fun (s, expected) -> check Alcotest.bool s expected (ok s))
    [
      ({|{"a":1}|}, true);
      ({|"😀"|}, true);
      ({|/* c */ 1|}, false);
      ("\"a\x01\"", false);
      ("\"\xff\"", false);
      ({|1 2|}, false);
      (String.make 33 '[' ^ String.make 33 ']', false);
      (String.make 32 '[' ^ String.make 32 ']', true);
      ({|"a/b"|}, true);
    ]

let () =
  Alcotest.run "terminal protocol"
    [
      ( "negotiation",
        [
          Alcotest.test_case "query as yarl" `Quick test_query;
          Alcotest.test_case "Python float" `Quick test_python_float;
          Alcotest.test_case "order and texts" `Quick test_negotiation_order;
        ] );
      ( "attach",
        [
          Alcotest.test_case "target" `Quick test_target;
          Alcotest.test_case "request" `Quick test_attach_request;
          Alcotest.test_case "reply and preamble" `Quick test_attach_reply;
        ] );
      ("relay", [ Alcotest.test_case "both directions" `Quick test_relay ]);
      ("json", [ Alcotest.test_case "decoder bounds" `Quick test_json_bounds ]);
    ]
