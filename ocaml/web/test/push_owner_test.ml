(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Push_owner with an HTTP double: the test notification that the
   differential test cannot send (it would reach a real push service), and the
   answer tokens, issued by the notifier (Push_watcher) on a listing double. *)

module W = Mesh_webpush.Webpush

let temp_dir () =
  let dir = Filename.temp_file "push-owner-" "" in
  Sys.remove dir;
  Unix.mkdir dir 0o700;
  dir

let sub endpoint =
  (* a point of the curve: the public half of a fresh key *)
  let p256dh = W.Vapid_key.public (W.Vapid_key.generate ~random:W.Files.urandom)
  and auth =
    Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet
      (String.make 16 '\009')
  in
  match
    W.Subscription.parse
      (`Assoc
         [
           ("endpoint", `String endpoint);
           ("keys", `Assoc [ ("p256dh", `String p256dh); ("auth", `String auth) ]);
         ])
  with
  | Ok s -> s
  | Error _ -> Alcotest.fail "subscription"

let owner ?(buttons = false) ?retry_status ~posts dir =
  let clock = ref 1_000_000. in
  ( Push_owner.create
      {
        Push_owner.conf_dir = dir;
        getenv =
          (function
          | "MESH_ANSWER_BUTTONS" when buttons -> Some "1" | _ -> None);
        post =
          (fun ~url ~headers ~body ->
            posts := (url, headers, String.length body) :: !posts;
            if String.ends_with ~suffix:"/gone" url then 410
            else if String.ends_with ~suffix:"/retry" url then
              Option.fold ~none:201 ~some:(fun status -> !status) retry_status
            else 201);
        random = W.Files.urandom;
        now = (fun () -> !clock);
        log = ignore;
      },
    clock )

let test_answer_button_switch () =
  let value = ref None in
  let create () =
    Push_owner.create
      {
        conf_dir = Filename.get_temp_dir_name ();
        getenv = (function "MESH_ANSWER_BUTTONS" -> !value | _ -> None);
        post = (fun ~url:_ ~headers:_ ~body:_ -> Alcotest.fail "unexpected push request");
        random = (fun _ -> Alcotest.fail "unexpected random draw");
        now = (fun () -> 1_000_000.);
        log = ignore;
      }
  in
  let check = Alcotest.(check bool) in
  let off = create () in
  check "absent switch is off" false (Push_owner.answer_buttons off);
  List.iter
    (fun raw ->
      value := Some raw;
      check (Printf.sprintf "%S is off" raw) false (Push_owner.answer_buttons (create ())))
    [ ""; "0"; "true"; "yes"; "on"; "1 "; "2"; "TRUE" ];
  value := Some "1";
  let on = create () in
  check "exact 1 is on" true (Push_owner.answer_buttons on);
  check "the earlier instance remains off" false (Push_owner.answer_buttons off);
  value := Some "0";
  check "the enabled instance remains on" true (Push_owner.answer_buttons on)

let test_send () =
  Eio_main.run @@ fun _ ->
  let dir = temp_dir () in
  let posts = ref [] in
  let retry_status = ref 503 in
  let t, _ = owner ~retry_status ~posts dir in
  let ok = sub "https://fcm.googleapis.com/fcm/send/ok"
  and gone = sub "https://fcm.googleapis.com/fcm/send/gone"
  and retry = sub "https://fcm.googleapis.com/fcm/send/retry" in
  Alcotest.(check bool) "new device: minimal" false (Push_owner.add t ok ~detail:None);
  Alcotest.(check bool) "flag kept" true (Push_owner.add t gone ~detail:(Some true));
  Alcotest.(check bool) "retry device" false (Push_owner.add t retry ~detail:None);
  Alcotest.(check int) "sent" 1 (Push_owner.send_test t ok);
  Alcotest.(check int) "refused for good" 0 (Push_owner.send_test t gone);
  let sent = ref [] in
  let notification = `Assoc [ ("title", `String "Expiry"); ("body", `String "Expires") ] in
  let notify t = Push_owner.notify_pending t ~already_sent:!sent
      ~on_sent:(fun key -> sent := key :: !sent; true) notification in
  Alcotest.(check bool) "partial expiry notification stays eligible for retry" false (notify t);
  Alcotest.(check int) "one durable receipt for the successful device" 1 (List.length !sent);
  let previous = List.length !posts in
  retry_status := 201;
  let t, _ = owner ~retry_status ~posts dir in
  Alcotest.(check bool) "retry succeeds after the refused subscription is removed" true
    (notify t);
  Alcotest.(check int) "the successful device is not sent a duplicate after restart" (previous + 1)
    (List.length !posts);
  Alcotest.(check int) "two successful opaque receipts" 2 (List.length !sent);
  let stored = W.Files.load_subs (Filename.concat dir "push.json") in
  Alcotest.(check (list string))
    "the refused device is dropped"
    [ "https://fcm.googleapis.com/fcm/send/ok";
      "https://fcm.googleapis.com/fcm/send/retry" ]
    (List.map (fun s -> W.Endpoint.to_string (W.Subs.endpoint s)) stored);
  (match List.find_opt (fun (url, _, _) -> String.ends_with ~suffix:"/gone" url) !posts with
  | Some (url, headers, size) ->
      Alcotest.(check string) "url" "https://fcm.googleapis.com/fcm/send/gone" url;
      Alcotest.(check (option string))
        "encoding" (Some "aes128gcm")
        (List.assoc_opt "Content-Encoding" headers);
      Alcotest.(check bool) "padded body" true (size > 100);
      Alcotest.(check bool)
        "vapid" true
        (match List.assoc_opt "Authorization" headers with
        | Some v -> String.starts_with ~prefix:"vapid t=" v
        | None -> false)
  | None -> Alcotest.fail "gone endpoint was not contacted");
  let key = Push_owner.public_key t in
  Alcotest.(check bool) "key kept" true (key = Push_owner.public_key t);
  Alcotest.(check int)
    "key file 0600" 0o600
    ((Unix.stat (Filename.concat dir "vapid.pem")).st_perm land 0o777)

let session =
  `Assoc
    [
      ("id", `String "s1");
      ("kind", `String "mesh");
      ( "agent",
        `Assoc
          [
            ("status", `String "waiting");
            ("waiting_for", `String "input needed");
            ("choices", `List [ `String "Yes"; `String "No"; `String "Later" ]);
            ("ask_id", `String "toolu_1");
          ] );
    ]

let message = `Assoc [ ("title", `String "t"); ("body", `String "b"); ("id", `String "s1") ]

let token_of = function
  | `Assoc l -> (
      match List.assoc_opt "token" l with Some (`String t) -> Some t | _ -> None)
  | _ -> None

let test_tokens () =
  Eio_main.run @@ fun _ ->
  let posts = ref [] in
  let off, _ = owner ~posts (temp_dir ()) in
  Alcotest.(check bool)
    "buttons off: no token" true
    (token_of (Push_owner.issue off ~message ~session) = None);
  let t, clock = owner ~buttons:true ~posts (temp_dir ()) in
  let token =
    match token_of (Push_owner.issue t ~message ~session) with
    | Some s -> s
    | None -> Alcotest.fail "a token"
  in
  Alcotest.(check int) "token_urlsafe(18)" 24 (String.length token);
  (match Push_owner.redeem t ~token ~action:(`String "1") with
  | Ok (entry, 1) -> Alcotest.(check string) "session" "s1" entry.id
  | Ok _ | Error _ -> Alcotest.fail "redeemed");
  (match Push_owner.redeem t ~token ~action:(`Int 0) with
  | Error W.Actions.Gone -> ()
  | Ok _ | Error (W.Actions.Bad_action | W.Actions.Not_waiting) ->
      Alcotest.fail "single use");
  let token =
    Option.get (token_of (Push_owner.issue t ~message ~session))
  in
  (match Push_owner.redeem t ~token ~action:(`Int 2) with
  | Error W.Actions.Bad_action -> ()
  | Ok _ | Error (W.Actions.Gone | W.Actions.Not_waiting) ->
      Alcotest.fail "only the first two choices");
  (match Push_owner.redeem t ~token ~action:(`Int 0) with
  | Error W.Actions.Gone -> ()
  | Ok _ | Error (W.Actions.Bad_action | W.Actions.Not_waiting) ->
      Alcotest.fail "spent by the refusal");
  let token = Option.get (token_of (Push_owner.issue t ~message ~session)) in
  clock := !clock +. 601.;
  match Push_owner.redeem t ~token ~action:(`Int 0) with
  | Error W.Actions.Gone -> ()
  | Ok _ | Error (W.Actions.Bad_action | W.Actions.Not_waiting) ->
      Alcotest.fail "expired after 600 s"

(* Push_watcher on this owner: the listing a double, the tokens drawn from a
   known source (18 bytes), the other random bytes from urandom *)
let test_watcher () =
  Eio_main.run @@ fun _ ->
  let dir = temp_dir () in
  let posts = ref [] in
  let clock = ref 1_000_000. in
  let draws = ref 0 in
  let t =
    Push_owner.create
      {
        Push_owner.conf_dir = dir;
        getenv = (function "MESH_ANSWER_BUTTONS" -> Some "1" | _ -> None);
        post =
          (fun ~url ~headers:_ ~body:_ ->
            posts := url :: !posts;
            201);
        random =
          (fun n ->
            if n = 18 then (
              incr draws;
              String.make 18 (Char.chr (64 + !draws)))
            else W.Files.urandom n);
        now = (fun () -> !clock);
        log = ignore;
      }
  in
  let listing = ref None in
  let deps =
    {
      Push_watcher.owner = t;
      listing = (fun () -> !listing);
      sleep = ignore;
      now = (fun () -> !clock);
      log = ignore;
    }
  in
  let row status extra =
    `Assoc
      [
        ( "mesh",
          `List
            [
              `Assoc
                [
                  ("id", `String "s1");
                  ("kind", `String "mesh");
                  ("name", `String "s1");
                  ("agent", `Assoc ([ ("type", `String "claude"); ("status", `String status) ] @ extra));
                ];
            ] );
        ("external", `List []);
      ]
  in
  let module N = Mesh_server_state.Notify_watcher in
  (* no subscription: nothing is read, the watcher is new *)
  let w = Push_watcher.round deps N.empty in
  Alcotest.(check int) "nothing tracked without a device" 0 (List.length (N.tracked w));
  ignore (Push_owner.add t (sub "https://fcm.googleapis.com/fcm/send/min") ~detail:None);
  ignore (Push_owner.add t (sub "https://fcm.googleapis.com/fcm/send/det") ~detail:(Some true));
  Alcotest.(check bool) "an unreadable listing fails the round" true
    (match Push_watcher.round deps w with _ -> false | exception _ -> true);
  listing := Some (row "busy" []);
  let w = Push_watcher.round deps w in
  Alcotest.(check int) "first sight: no push" 0 (List.length !posts);
  clock := !clock +. 5.;
  listing :=
    Some
      (row "waiting"
         [
           ("waiting_for", `String "input needed");
           ("choices", `List [ `String "Yes"; `String "No" ]);
           ("ask_id", `String "toolu_1");
         ]);
  let w = Push_watcher.round deps w in
  Alcotest.(check (list string))
    "the question to both devices"
    [ "https://fcm.googleapis.com/fcm/send/det"; "https://fcm.googleapis.com/fcm/send/min" ]
    (List.sort compare !posts);
  Alcotest.(check int) "one token, for the detailed device" 1 !draws;
  let token =
    Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet (String.make 18 'A')
  in
  (match Push_owner.redeem t ~token ~action:(`Int 1) with
  | Ok (entry, 1) -> Alcotest.(check string) "bound to the session" "s1" entry.id
  | Ok _ | Error _ -> Alcotest.fail "the watcher's token is redeemed");
  (match Push_owner.redeem t ~token ~action:(`Int 0) with
  | Error W.Actions.Gone -> ()
  | Ok _ | Error _ -> Alcotest.fail "single use");
  (* every device removed: the watcher starts again *)
  ignore (Push_owner.remove t "https://fcm.googleapis.com/fcm/send/min");
  ignore (Push_owner.remove t "https://fcm.googleapis.com/fcm/send/det");
  let w = Push_watcher.round deps w in
  Alcotest.(check int) "forgotten" 0 (List.length (N.tracked w))

let () =
  Alcotest.run "push_owner"
    [
      ( "push owner",
        [
          Alcotest.test_case "answer buttons read once and require exact 1" `Quick test_answer_button_switch;
          Alcotest.test_case "test notification" `Quick test_send;
          Alcotest.test_case "answer tokens" `Quick test_tokens;
          Alcotest.test_case "notifier" `Quick test_watcher;
        ] );
    ]
