(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Pty_client over the in-memory double: request bytes (vectors printed by
   Python's json.dumps of server.py's literals), the failure classes of
   ptyhost.request and server.host, and the typed answers. The differential
   test against ptyhost.py and the real host is
   tests/pty-client-differential.test.ts. *)

open Pty_value

(* ---- the double: a scripted host, one action per connection *)

type action =
  | Answer of Mesh_wire.frame list  (** these frames, then the end *)
  | Hang  (** never answers *)
  | Hang_up  (** closes at once *)

type double = {
  mutable refuse : bool;
  mutable script : string -> action;
  mutable sent : Mesh_wire.frame list;  (** every frame received, in order *)
  mutable shutdowns : int;
}

let double () =
  { refuse = false; script = (fun _ -> Hang_up); sent = []; shutdowns = 0 }

let transport d : (module Pty_client.TRANSPORT) =
  (module struct
    type conn = { mutable queue : Mesh_wire.frame list; mutable hang : bool }

    let connect ~sw:_ =
      if d.refuse then Error `Host_unreachable
      else Ok { queue = []; hang = false }

    let send conn (frame : Mesh_wire.frame) =
      ignore (Mesh_wire.encode frame : string) (* the unix transport's bound *);
      d.sent <- d.sent @ [ frame ];
      (if frame.kind = 'C' then
         match d.script frame.payload with
         | Answer frames -> conn.queue <- frames
         | Hang -> conn.hang <- true
         | Hang_up -> ());
      Ok ()

    let recv conn =
      match conn.queue with
      | frame :: rest ->
          conn.queue <- rest;
          Ok frame
      | [] ->
          if conn.hang then Eio.Fiber.await_cancel () else Error `Closed

    let close _ = ()
    let shutdown_send _ = d.shutdowns <- d.shutdowns + 1
  end)

let c payload = { Mesh_wire.kind = 'C'; payload }
let reply text = Answer [ c text ]

let with_env f = Eio_main.run @@ fun env -> f (Eio.Stdenv.clock env)

let name s = Option.get (Name.of_string s)
let created j = Option.get (Created.of_json j)

let error_t =
  Alcotest.testable
    (fun ppf e ->
      Format.fprintf ppf "%s/%d/%s"
        (Pty_error.python_class_name (Pty_error.python_class e))
        (Pty_error.http_status e) (Pty_error.text e))
    ( = )

let call d ?timeout op =
  with_env @@ fun clock ->
  let module C = Pty_client.Make ((val transport d)) in
  C.call ~clock ?timeout op

let failure d ?timeout op =
  match call d ?timeout op with
  | Ok _ -> Alcotest.fail "expected a failure"
  | Error e -> e

(* ---- request bytes: json.dumps of server.py's literals *)

let vectors =
  let fence =
    {
      Pty_op.name = name "a";
      created = created (`Float 2.0);
      creation_receipt = "r";
      fence_id = "f";
    }
  in
  [
    ("list", Pty_op.encode Pty_op.List, {|{"op": "list"}|});
    ("list_bound", Pty_op.encode Pty_op.List_bound, {|{"op": "list_bound"}|});
    ( "new",
      Pty_op.encode
        (Pty_op.New
           {
             name = name "\xc3\xa9-1";
             cwd = "/tmp";
             command = None;
             env = [ ("MESH_SESSION", "\xc3\xa9-1") ];
             meta = Json.obj [ ("agent", `Null); ("nonce", `String "n") ];
           }),
      {|{"op": "new", "name": "\u00e9-1", "cwd": "/tmp", "command": null, "env": {"MESH_SESSION": "\u00e9-1"}, "meta": {"agent": null, "nonce": "n"}}|}
    );
    ( "kill_if",
      Pty_op.encode
        (Pty_op.Kill_if
           { name = name "a"; created = created (`Float 1764500000.123456) }),
      {|{"op": "kill_if", "name": "a", "created": 1764500000.123456}|} );
    ( "start_if",
      Pty_op.encode
        (Pty_op.Start_if
           {
             name = name "a";
             created = created (`Float 1764500000.5);
             command = "claude";
             meta = Some (Json.obj [ ("nonce", `String "n") ]);
             fence_id = Some "f";
           }),
      {|{"op": "start_if", "name": "a", "created": 1764500000.5, "command": "claude", "meta": {"nonce": "n"}, "fence_id": "f"}|}
    );
    ( "stop_agent_if",
      Pty_op.encode
        (Pty_op.Stop_agent_if
           {
             name = name "a";
             created = created (`Float 1e16);
             agent = "claude";
             fence_id = Some "f";
             process =
               Some
                 {
                   agent_pid = 42;
                   agent_incarnation = "123";
                   agent_input_at = Some (created (`Float 1.5));
                 };
           }),
      {|{"op": "stop_agent_if", "name": "a", "created": 1e+16, "agent": "claude", "fence_id": "f", "agent_pid": 42, "agent_incarnation": "123", "agent_input_at": 1.5}|}
    );
    ( "cancel_submit",
      Pty_op.encode
        (Pty_op.Cancel_submit { name = name "a"; created = created (`Int 3) }),
      {|{"op": "cancel_submit", "name": "a", "created": 3}|} );
    ( "switch_input_acquire",
      Pty_op.encode (Pty_op.Switch_input_acquire fence),
      {|{"op": "switch_input_acquire", "name": "a", "created": 2.0, "creation_receipt": "r", "fence_id": "f"}|}
    );
    ( "processes",
      Pty_op.encode (Pty_op.Processes [ 1; 2 ]),
      {|{"op": "processes", "pids": [1, 2]}|} );
    ( "update_notice",
      Pty_op.encode Pty_op.Update_notice,
      {|{"op": "update_notice"}|} );
  ]

let test_vectors () =
  List.iter
    (fun (label, got, want) -> Alcotest.(check string) label want got)
    vectors

(* ---- failure classes *)

let not_sent () =
  let d = double () in
  d.refuse <- true;
  Alcotest.check error_t "connect refused"
    (Pty_error.Transport Not_sent) (failure d Pty_op.List);
  Alcotest.(check int) "503" 503
    (Pty_error.http_status (Pty_error.Transport Not_sent))

let bad_replies () =
  let check label action =
    let d = double () in
    d.script <- (fun _ -> action);
    Alcotest.check error_t label (Pty_error.Transport Bad_reply)
      (failure d Pty_op.List)
  in
  check "a D frame" (Answer [ { Mesh_wire.kind = 'D'; payload = "[]" } ]);
  check "not JSON" (reply "{");
  check "empty" (reply "");
  check "not UTF-8" (reply "[\"\xff\"]");
  check "trailing data" (reply "[] []");
  check "too deep" (reply (String.make 600 '[' ^ String.make 600 ']'))

let closed () =
  let d = double () in
  d.script <- (fun _ -> Hang_up);
  Alcotest.check error_t "closed before the reply"
    (Pty_error.Transport Closed) (failure d Pty_op.List);
  (* over the frame bound: the host closes on it *)
  let big = String.make (Mesh_wire.max_small_frame + 1) 'x' in
  Alcotest.check error_t "request over the bound" (Pty_error.Transport Closed)
    (failure d
       (Pty_op.Start_if
          {
            name = name "a";
            created = created (`Int 1);
            command = big;
            meta = None;
            fence_id = None;
          }))

let timed_out () =
  let d = double () in
  d.script <- (fun _ -> Hang);
  Alcotest.check error_t "no reply" (Pty_error.Transport Timed_out)
    (failure d ~timeout:0.05 Pty_op.List)

let judgement () =
  let d = double () in
  let check label text want =
    d.script <- (fun _ -> reply text);
    Alcotest.check error_t label want (failure d Pty_op.List)
  in
  check "error string" {|{"error": "invalid request"}|}
    (Pty_error.Refused "invalid request");
  check "last of a repeated key" {|{"error": "a", "error": "b"}|}
    (Pty_error.Refused "b");
  check "error not text" {|{"error": 1}|} Pty_error.Refused_not_text;
  check "error not text, list" {|{"error": [0]}|} Pty_error.Refused_not_text;
  (* a false error passes the judgement: the listing is then not a list *)
  check "false error" {|{"error": ""}|}
    (Pty_error.Unexpected_reply "list: a list");
  check "null error" {|{"error": null}|}
    (Pty_error.Unexpected_reply "list: a list");
  Alcotest.(check int) "400" 400
    (Pty_error.http_status (Pty_error.Refused "x"));
  Alcotest.(check int) "500" 500
    (Pty_error.http_status Pty_error.Refused_not_text)

(* ---- typed answers *)

let rows () =
  let d = double () in
  d.script <-
    (fun _ ->
      reply
        {|[{"name": "a", "pid": 7, "cwd": "/w", "meta": {"nonce": "n"}, "created": 1764500000.25, "activity": 1, "last_input": 2.5, "attached": 0, "pty_capabilities": ["x"]}, {"name": "b"}, 3, {"name": "c", "created": true}]|});
  match call d Pty_op.List with
  | Error _ -> Alcotest.fail "list"
  | Ok
      [
        Pty_op.Row s;
        Pty_op.Unreadable _;
        Pty_op.Unreadable _;
        Pty_op.Unreadable _;
      ] ->
      Alcotest.(check string) "name" "a" (Name.to_string s.name);
      Alcotest.(check string)
        "created written back as read" "1764500000.25"
        (Py_json.dumps (Created.to_json s.created));
      Alcotest.(check (option int)) "pid" (Some 7) s.pid;
      Alcotest.(check (option string)) "cwd" (Some "/w") s.cwd;
      Alcotest.(check (option (float 0.))) "activity" (Some 1.) s.activity;
      Alcotest.(check bool) "capability" true
        (supports (Json.to_yojson s.raw) "x")
  | Ok _ -> Alcotest.fail "rows"

let acks () =
  let d = double () in
  let ask text =
    d.script <- (fun _ -> reply text);
    call d (Pty_op.Kill_if { name = name "a"; created = created (`Int 1) })
  in
  let is label want text =
    match (ask text, want) with
    | Ok Pty_op.Acked, `Acked
    | Ok Pty_op.Not_acked, `Not_acked
    | Ok (Pty_op.Other_ack _), `Other ->
        ()
    | Ok (Pty_op.Refused_because r), `Because w ->
        Alcotest.(check string) label w r
    | _ -> Alcotest.fail label
  in
  is "true" `Acked {|{"ok": true}|};
  is "false" `Not_acked {|{"ok": false}|};
  is "reason" (`Because "stale_incarnation")
    {|{"ok": false, "reason": "stale_incarnation"}|};
  is "1 is not an acknowledgement" `Other {|{"ok": 1}|};
  is "more keys" `Other {|{"ok": true, "x": 1}|};
  is "a list" `Other {|[]|}

let stops () =
  let d = double () in
  let ask text =
    d.script <- (fun _ -> reply text);
    call d
      (Pty_op.Stop_agent_if
         {
           name = name "a";
           created = created (`Int 1);
           agent = "claude";
           fence_id = None;
           process = None;
         })
  in
  (match ask {|{"ok": true, "created": 5.5}|} with
  | Ok (Pty_op.Stopped c) -> Alcotest.(check (float 0.)) "c" 5.5 (Created.to_float c)
  | _ -> Alcotest.fail "stopped");
  (match ask {|{"ok": true, "created": true}|} with
  | Ok (Pty_op.Not_stopped "refused") -> ()
  | _ -> Alcotest.fail "created true");
  (match ask {|{"ok": false, "reason": "not_idle"}|} with
  | Ok (Pty_op.Not_stopped "not_idle") -> ()
  | _ -> Alcotest.fail "reason");
  match ask {|{"ok": false, "reason": "Not-Valid"}|} with
  | Ok (Pty_op.Not_stopped "refused") -> ()
  | _ -> Alcotest.fail "invalid reason"

let notices () =
  let d = double () in
  (* not judged: an error reply is no notice, not a 400 *)
  d.script <- (fun _ -> reply {|{"error": "invalid request"}|});
  (match call d Pty_op.Update_notice with
  | Ok None -> ()
  | _ -> Alcotest.fail "older host");
  d.script <- (fun _ -> reply {|{"ok": true, "update": {"tag": "v1"}}|});
  (match call d Pty_op.Update_notice with
  | Ok (Some _) -> ()
  | _ -> Alcotest.fail "notice");
  d.script <- (fun _ -> reply {|{"ok": true, "notes": {"body": 1}}|});
  (match call d Pty_op.Update_notes with
  | Ok None -> ()
  | _ -> Alcotest.fail "notes without a text body");
  d.script <- (fun _ -> reply {|{"ok": true, "notes": {"body": "x"}}|});
  match call d Pty_op.Update_notes with
  | Ok (Some _) -> ()
  | _ -> Alcotest.fail "notes"

let notify () =
  let d = double () in
  d.script <- (fun _ -> reply {|{"ok": true, "accepted": false, "reason": "already_notified"}|});
  match
    call d
      (Pty_op.Notify_if
         {
           name = name "a";
           created = created (`Int 1);
           agent = "codex";
           notification_id = "n";
           count = 1;
           through_seq = 2;
           idle_since = created (`Float 3.);
         })
  with
  | Ok { ok = true; accepted = false; reason = Some "already_notified" } ->
      Alcotest.(check string)
        "request"
        {|{"op": "notify_if", "name": "a", "created": 1, "agent": "codex", "notification_id": "n", "count": 1, "through_seq": 2, "idle_since": 3.0}|}
        (List.hd d.sent).payload
  | _ -> Alcotest.fail "notify"

(* ---- type_into *)

let type_into d data =
  with_env @@ fun clock ->
  let module C = Pty_client.Make ((val transport d)) in
  C.type_into ~clock (name "s") data

let typing () =
  let d = double () in
  d.script <-
    (fun _ ->
      Answer [ c {|{"ok": true}|}; { Mesh_wire.kind = 'D'; payload = "replay" } ]);
  (match type_into d "1" with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "typed");
  Alcotest.(check (list (pair char string)))
    "frames"
    [ ('C', {|{"op": "attach", "name": "s"}|}); ('D', "1") ]
    (List.map (fun (f : Mesh_wire.frame) -> (f.kind, f.payload)) d.sent);
  Alcotest.(check int) "half-closed" 1 d.shutdowns;
  d.script <- (fun _ -> reply {|{"error": "invalid request"}|});
  (match type_into d "1" with
  | Error e ->
      Alcotest.(check string) "refused" "Session unreachable: invalid request"
        (Pty_client.input_error_text e);
      Alcotest.(check int) "503" 503 (Pty_client.input_error_status e)
  | Ok () -> Alcotest.fail "refused");
  d.script <- (fun _ -> reply {|{"ok": false}|});
  (match type_into d "1" with
  | Error e ->
      Alcotest.(check string) "no error key" "Session unreachable: None"
        (Pty_client.input_error_text e)
  | Ok () -> Alcotest.fail "not ok");
  d.script <- (fun _ -> reply "[]");
  match type_into d "1" with
  | Error Pty_client.Input_not_object -> ()
  | _ -> Alcotest.fail "not an object"

let () =
  Alcotest.run "pty_client"
    [
      ("requests", [ Alcotest.test_case "json.dumps vectors" `Quick test_vectors ]);
      ( "failures",
        [
          Alcotest.test_case "not sent" `Quick not_sent;
          Alcotest.test_case "bad replies" `Quick bad_replies;
          Alcotest.test_case "closed" `Quick closed;
          Alcotest.test_case "timed out" `Quick timed_out;
          Alcotest.test_case "server.host judgement" `Quick judgement;
        ] );
      ( "answers",
        [
          Alcotest.test_case "list rows" `Quick rows;
          Alcotest.test_case "acknowledgements" `Quick acks;
          Alcotest.test_case "stop_agent_if" `Quick stops;
          Alcotest.test_case "update notice and notes" `Quick notices;
          Alcotest.test_case "notify_if" `Quick notify;
        ] );
      ("type_into", [ Alcotest.test_case "attach, D, half-close" `Quick typing ]);
    ]
