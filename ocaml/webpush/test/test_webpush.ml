(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_webpush.Webpush
module Y = Yojson.Safe

module Str_split = struct
  let split ~sep s =
    let n = String.length sep in
    let rec go start i acc =
      if i + n > String.length s then List.rev (String.sub s start (String.length s - start) :: acc)
      else if String.sub s i n = sep then go (i + n) (i + n) (String.sub s start (i - start) :: acc)
      else go start (i + 1) acc
    in
    go 0 0 []
end

let vectors = Y.from_file "vectors/webpush.json"

let member k = function
  | `Assoc l -> ( try List.assoc k l with Not_found -> `Null)
  | _ -> `Null

let list = function `List l -> l | _ -> failwith "list expected"
let str = function `String s -> s | _ -> failwith "string expected"
let input k = member k (member "input" vectors)
let result k = member k (member "result" vectors)

let hex_of s =
  String.concat "" (List.map (fun c -> Printf.sprintf "%02x" (Char.code c)) (List.init (String.length s) (String.get s)))

let of_hex h =
  String.init (String.length h / 2) (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))

(* deterministic bytes, never reused across calls *)
let counter = ref 0

let random n =
  String.init n (fun _ ->
      incr counter;
      Char.chr (1 + (!counter * 7919 mod 250)))

let rec json_equal (a : Y.t) (b : Y.t) =
  let num = function `Int n -> Some (float_of_int n) | `Float f -> Some f | _ -> None in
  match (num a, num b) with
  | Some x, Some y -> x = y
  | _ -> (
      match (a, b) with
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all (fun (k, v) -> match List.assoc_opt k y with Some w -> json_equal v w | None -> false) x
      | `List x, `List y -> List.length x = List.length y && List.for_all2 json_equal x y
      | _ -> a = b)

let check_json what e a =
  if not (json_equal e a) then Alcotest.failf "%s differs:@.expected %s@.actual   %s" what (Y.to_string e) (Y.to_string a)

let test_b64 () =
  List.iter2
    (fun t expected ->
      let actual = match B64u.decode (str t) with Ok b -> `String (hex_of b) | Error _ -> `Null in
      if actual <> expected then
        Alcotest.failf "b64u %S: expected %s, got %s" (str t) (Y.to_string expected) (Y.to_string actual))
    (list (input "b64")) (list (result "b64"))

let test_endpoints () =
  List.iter2
    (fun e expected ->
      (* {AT} stands for the at sign, as in the probe *)
      let at s = String.concat "@" (Str_split.split ~sep:"{AT}" s) in
      let actual = match e with `String s -> Endpoint.of_string (at s) <> None | _ -> false in
      if `Bool actual <> expected then Alcotest.failf "endpoint %s: expected %s" (Y.to_string e) (Y.to_string expected))
    (list (input "endpoints")) (list (result "endpoints"))

let test_subscriptions () =
  List.iter2
    (fun s expected ->
      let actual =
        match Subscription.parse s with
        | Ok { endpoint; p256dh; auth } ->
            `Assoc [ ("endpoint", `String (Endpoint.to_string endpoint)); ("p256dh", `String p256dh); ("auth", `String auth) ]
        | Error e -> `Assoc [ ("error", `String (Subscription.error_message e)) ]
      in
      check_json ("subscription " ^ Y.to_string s) expected actual)
    (list (input "subscriptions")) (list (result "subscriptions"))

let test_encrypt () =
  List.iter2
    (fun c expected ->
      let auth = B64u.encode (of_hex (str (member "auth" c))) in
      let sub =
        match
          Subscription.parse
            (`Assoc
               [ ("endpoint", `String "https://fcm.googleapis.com/x");
                 ("keys", `Assoc [ ("p256dh", result "browser_public"); ("auth", `String auth) ]) ])
        with
        | Ok s -> s
        | Error _ -> failwith "browser subscription"
      in
      let pad = member "pad" c = `Bool true in
      match
        Encrypt.encrypt ~random ~salt:(of_hex (str (member "salt" c))) ~sender:(of_hex (str (member "sender" c))) ~pad
          (of_hex (str (member "payload" c))) sub
      with
      | Ok body -> Alcotest.(check string) "body" (str expected) (hex_of body)
      | Error _ -> Alcotest.fail "encrypt refused")
    (list (input "encrypt")) (list (result "encrypt"))

let test_rfc8291 () =
  let sub =
    match
      Subscription.parse
        (`Assoc
           [ ("endpoint", `String "https://fcm.googleapis.com/x");
             ( "keys",
               `Assoc
                 [ ("p256dh", `String "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
                   ("auth", `String "BTBZMqHH6r4Tts7J_aSIgg") ] ) ])
    with
    | Ok s -> s
    | Error _ -> failwith "rfc subscription"
  in
  let unb s = match B64u.decode s with Ok b -> b | Error _ -> failwith "b64" in
  match
    Encrypt.encrypt ~random ~salt:(unb "DGv6ra1nlYgDCS1FRnbzlw")
      ~sender:(unb "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw") "When I grow up, I want to be a watermelon" sub
  with
  | Ok body ->
      Alcotest.(check string) "appendix A"
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        (B64u.encode body)
  | Error _ -> Alcotest.fail "refused"

let test_bad_public_key () =
  (* a 65-byte string starting 0x04 that is not a point of the curve *)
  let p = B64u.encode ("\004" ^ String.make 64 '\001') in
  match
    Subscription.parse
      (`Assoc
         [ ("endpoint", `String "https://fcm.googleapis.com/x");
           ("keys", `Assoc [ ("p256dh", `String p); ("auth", `String "AAAAAAAAAAAAAAAAAAAAAA") ]) ])
  with
  | Ok s -> (
      match Encrypt.encrypt ~random "x" s with
      | Error Encrypt.Bad_public_key -> ()
      | Ok _ -> Alcotest.fail "accepted a point off the curve")
  | Error _ -> Alcotest.fail "parse"

let b64_decode s = match B64u.decode s with Ok b -> b | Error _ -> failwith "b64"

let test_vapid () =
  let der = b64_decode (str (result "vapid_der_b64")) in
  let key = match Vapid_key.of_der der with Ok k -> k | Error _ -> Alcotest.fail "key unreadable" in
  Alcotest.(check string) "der round trip" der (Vapid_key.to_der key);
  Alcotest.(check bool) "pem round trip" true
    (match Vapid_key.of_pem (Vapid_key.to_pem key) with Ok k -> Vapid_key.to_der k = der | Error _ -> false);
  Alcotest.(check bool) "garbage refused" true (Vapid_key.of_pem "garbage" = Error `Unreadable_key);
  Alcotest.(check bool) "truncated der refused" true
    (Vapid_key.of_der (String.sub der 0 (String.length der - 1)) = Error `Unreadable_key);
  let pub =
    match Mirage_crypto_ec.P256.Dsa.pub_of_octets (b64_decode (Vapid_key.public key)) with
    | Ok p -> p
    | Error _ -> Alcotest.fail "public key"
  in
  let verify jwt =
    match String.split_on_char '.' jwt with
    | [ h; c; s ] ->
        let sg = b64_decode s in
        Alcotest.(check int) "raw signature" 64 (String.length sg);
        let digest = Digestif.SHA256.(to_raw_string (digest_string (h ^ "." ^ c))) in
        Mirage_crypto_ec.P256.Dsa.verify ~key:pub (String.sub sg 0 32, String.sub sg 32 32) digest
    | _ -> false
  in
  let split h =
    match String.split_on_char ' ' h with
    | [ "vapid"; t; k ] ->
        ( String.sub t 2 (String.length t - 3) (* "t=" ... "," *),
          String.sub k 2 (String.length k - 2) )
    | _ -> Alcotest.failf "header shape %s" h
  in
  List.iter2
    (fun case expected ->
      let endpoint, now =
        match case with
        | `List [ `String e; (`Int _ | `Float _ as n) ] ->
            ((match Endpoint.of_string e with Some e -> e | None -> failwith "endpoint"), match n with `Int i -> float_of_int i | `Float f -> f | _ -> 0.)
        | _ -> failwith "case"
      in
      let ours = Vapid.header key endpoint ~now in
      let jt, jk = split ours and pt, pk = split (str expected) in
      Alcotest.(check string) "k" pk jk;
      let parts t = String.split_on_char '.' t in
      (match (parts jt, parts pt) with
      | [ h1; c1; _ ], [ h2; c2; _ ] ->
          Alcotest.(check string) "header" h2 h1;
          Alcotest.(check string) "claims" c2 c1
      | _ -> Alcotest.fail "jwt shape");
      Alcotest.(check bool) "our signature verifies" true (verify jt);
      Alcotest.(check bool) "python's signature verifies" true (verify pt))
    (list (input "vapid")) (list (result "vapid"))

let test_dumps () =
  List.iter2
    (fun v expected ->
      Alcotest.(check string) (Y.to_string v) (str expected) (json_dumps v))
    (list (input "dumps")) (list (result "dumps"))

let test_stores () =
  let sub_of j =
    match Subscription.parse j with Ok s -> s | Error _ -> Alcotest.fail "stored subscription refused"
  in
  List.iter2
    (fun case expected ->
      let state =
        ref (match member "initial" case with `String t -> Subs.of_text t | _ -> [])
      in
      let log = ref [] in
      (* the state goes through the file's text between operations, as Python's does *)
      let persist () = state := Subs.of_text (Subs.to_text !state) in
      List.iter
        (fun op ->
          let now = match member "now" op with `Int n -> float_of_int n | `Float f -> f | _ -> 0. in
          (match str (member "op" op) with
          | "add" ->
              let detail = match member "detail" op with `Bool b -> Some b | _ -> None in
              let s, flag = Subs.add ~now !state (sub_of (member "sub" op)) ~detail in
              state := s;
              log := `Bool flag :: !log
          | "detail" ->
              let s, found =
                Subs.set_detail !state (str (member "endpoint" op)) (member "detail" op = `Bool true)
              in
              state := s;
              log := `Bool found :: !log
          | "remove" ->
              let s, found = Subs.remove !state (str (member "endpoint" op)) in
              state := s;
              log := `Bool found :: !log
          | _ -> ());
          persist ())
        (list (member "ops" case));
      let actual = List.rev (Subs.to_json !state :: !log) in
      check_json "store" expected (`List actual))
    (list (input "stores")) (list (result "stores"))

module Double = struct
  let table : (string * Y.t) list ref = ref []

  let post ~url ~headers ~body =
    ignore headers;
    Alcotest.(check bool) "body is an aes128gcm record" true (String.length body >= 86 + 16);
    match List.assoc_opt url !table with
    | Some (`Int n) -> n
    | Some (`String "oserror") -> 0
    | Some (`String _) -> failwith "boom"
    | _ -> 201
end

module D = Deliver.Make (Double)

let test_sends () =
  let key = Vapid_key.generate ~random in
  List.iter2
    (fun case expected ->
      let subs = List.map (fun s -> let p = match Subscription.parse s with Ok p -> p | Error _ -> failwith "sub" in p) (list (member "subs" case)) in
      let stored, _ = List.fold_left (fun (st, _) p -> Subs.add ~now:1. st p ~detail:None) ([], false) subs in
      (match member "table" case with `Assoc t -> Double.table := t | _ -> ());
      let _, count, left = D.send_all ~random ~key ~now:1. ~stored stored (`Assoc [ ("title", `String "t") ]) in
      Alcotest.(check int) "count" (match member "count" expected with `Int n -> n | _ -> -1) count;
      let left = List.map (fun s -> `String (Endpoint.to_string (Subs.endpoint s))) left in
      check_json "left" (member "left" expected) (`List left))
    (list (input "sends")) (list (result "sends"))

let test_subs_bound () =
  let sub e =
    match
      Subscription.parse
        (`Assoc
           [ ("endpoint", `String e);
             ("keys", `Assoc [ ("p256dh", result "browser_public"); ("auth", `String "AAAAAAAAAAAAAAAAAAAAAA") ]) ])
    with
    | Ok s -> s
    | Error _ -> failwith "sub"
  in
  let st = ref [] in
  for i = 0 to 24 do
    st := fst (Subs.add ~now:1. !st (sub (Printf.sprintf "https://fcm.googleapis.com/%d" i)) ~detail:None)
  done;
  Alcotest.(check int) "bounded" Subs.max_subs (List.length !st)

let test_actions () =
  let v = Y.from_file "vectors/actions.json" in
  let inp = member "input" v and res = member "result" v in
  List.iter2
    (fun case log ->
      let enabled = member "enabled" case = `Bool true and type_fails = member "type_fails" case = `Bool true in
      let store = Actions.create () in
      List.iter2
        (fun op expected ->
          let now = match member "now" op with `Int n -> float_of_int n | `Float f -> f | _ -> 0. in
          let token () = str (member "token" op) in
          let with_actions session message =
            Actions.with_actions store ~enabled ~now ~token ~message ~session
          in
          match str (member "op" op) with
          | "with" ->
              let r = with_actions (member "session" op) (member "message" op) in
              check_json "with_actions" expected (`List [ r; `Int (Actions.size store) ])
          | "deliveries" ->
              let session = member "session" op in
              let subs =
                Subs.of_json
                  (`List
                    (List.map
                       (fun s -> match s with `Assoc l -> `Assoc l | j -> j)
                       (list (member "subs" op))))
              in
              let groups =
                deliveries ~message:(fun event detail -> `Assoc [ ("event", event); ("detail", `Bool detail) ])
                  ~with_actions:(with_actions session) (member "event" op) subs
              in
              check_json "deliveries" expected
                (`List
                  (List.map
                     (fun (m, g) -> `List [ m; `List (List.map (fun s -> `String (Endpoint.to_string (Subs.endpoint s))) g) ])
                     groups))
          | _ ->
              let body = member "body" op in
              let tok = match member "token" body with `String s -> s | `Null -> "" | j -> Y.to_string j in
              let actual =
                match Actions.redeem store ~now ~token:tok ~action:(member "action" body) with
                | Error r -> `Assoc [ ("status", `Int (Actions.status r)); ("text", `String (Actions.message r)); ("typed", `List []) ]
                | Ok (entry, index) -> (
                    if not enabled then `Null
                    else
                      match Actions.confirm entry (list (member "mesh" op)) with
                      | Error r -> `Assoc [ ("status", `Int (Actions.status r)); ("text", `String (Actions.message r)); ("typed", `List []) ]
                      | Ok () ->
                          let typed = `List [ `List [ `String entry.id; `String (string_of_int (index + 1)) ] ] in
                          if type_fails then `Assoc [ ("status", `Int 503); ("typed", typed) ]
                          else `Assoc [ ("ok", `Assoc [ ("ok", `Bool true); ("choice", List.nth entry.choices index) ]); ("typed", typed) ])
              in
              if not enabled then
                (* disabled: 403 before the token is read, nothing consumed *)
                Alcotest.(check int) "disabled" 403 (match member "status" expected with `Int n -> n | _ -> 0)
              else begin
                let expected =
                  (* the 503 text carries Python's exception text *)
                  match member "status" expected with `Int 503 -> `Assoc [ ("status", `Int 503); ("typed", member "typed" expected) ] | _ -> expected
                in
                check_json "act" expected actual
              end)
        (list (member "ops" case)) (list log))
    (list (member "cases" inp)) (list res)

let test_files () =
  let dir = Filename.temp_dir "webpush-test" "" in
  let path n = Filename.concat dir n in
  let mode p = (Unix.stat p).Unix.st_perm land 0o777 in
  (match Files.vapid_key ~random:Files.urandom (path "vapid.pem") with
  | Ok k1 -> (
      Alcotest.(check int) "key mode" 0o600 (mode (path "vapid.pem"));
      match Files.vapid_key ~random:Files.urandom (path "vapid.pem") with
      | Ok k2 -> Alcotest.(check string) "reused" (Vapid_key.public k1) (Vapid_key.public k2)
      | Error _ -> Alcotest.fail "reread")
  | Error _ -> Alcotest.fail "create");
  Out_channel.with_open_bin (path "bad.pem") (fun oc -> output_string oc "garbage");
  Alcotest.(check bool) "corrupt is an error" true
    (Files.vapid_key ~random:Files.urandom (path "bad.pem") = Error `Unreadable_key);
  Alcotest.(check string) "corrupt kept" "garbage" (In_channel.with_open_bin (path "bad.pem") In_channel.input_all);
  (* a key file that exists but cannot be read is an error, never a reason for a new key *)
  if Unix.getuid () <> 0 then (
    Out_channel.with_open_bin (path "locked.pem") (fun oc -> output_string oc "x");
    Unix.chmod (path "locked.pem") 0;
    Alcotest.(check bool) "unreadable is an error" true
      (Files.vapid_key ~random:Files.urandom (path "locked.pem") = Error `Unreadable_key);
    Unix.chmod (path "locked.pem") 0o600;
    Alcotest.(check string) "unreadable kept" "x" (In_channel.with_open_bin (path "locked.pem") In_channel.input_all));
  Alcotest.(check int) "no file" 0 (List.length (Files.load_subs (path "push.json")));
  let sub =
    match
      Subscription.parse
        (`Assoc
           [ ("endpoint", `String "https://fcm.googleapis.com/z");
             ("keys", `Assoc [ ("p256dh", result "browser_public"); ("auth", `String "AAAAAAAAAAAAAAAAAAAAAA") ]) ])
    with
    | Ok s -> s
    | Error _ -> failwith "sub"
  in
  Files.save_subs (path "push.json") (fst (Subs.add ~now:1. [] sub ~detail:(Some true)));
  Alcotest.(check int) "subs mode" 0o600 (mode (path "push.json"));
  (match Files.load_subs (path "push.json") with
  | [ s ] -> Alcotest.(check bool) "detail kept" true (Subs.detail s)
  | _ -> Alcotest.fail "one subscription expected");
  (* a failed rename (the target is a directory) leaves no staging file, as
     fsutil.atomic_write removes it *)
  let target = path "isdir" in
  Unix.mkdir target 0o700;
  (match Files.save_subs target [] with
  | () -> Alcotest.fail "rename onto a directory must fail"
  | exception Unix.Unix_error _ -> ());
  Alcotest.(check (list string)) "no staging file" []
    (List.filter (fun f -> Filename.check_suffix f ".tmp") (Array.to_list (Sys.readdir dir)))

let () =
  Alcotest.run "webpush"
    [ ( "differential",
        [ Alcotest.test_case "base64url" `Quick test_b64;
          Alcotest.test_case "endpoints" `Quick test_endpoints;
          Alcotest.test_case "subscriptions" `Quick test_subscriptions;
          Alcotest.test_case "encrypt" `Quick test_encrypt;
          Alcotest.test_case "vapid" `Quick test_vapid;
          Alcotest.test_case "json dumps" `Quick test_dumps;
          Alcotest.test_case "stores" `Quick test_stores;
          Alcotest.test_case "send_all" `Quick test_sends ] );
      ( "rfc",
        [ Alcotest.test_case "RFC 8291 appendix A" `Quick test_rfc8291;
          Alcotest.test_case "point off the curve" `Quick test_bad_public_key;
          Alcotest.test_case "subscriptions bounded" `Quick test_subs_bound;
          Alcotest.test_case "files" `Quick test_files;
          Alcotest.test_case "answer buttons" `Quick test_actions ] ) ]
