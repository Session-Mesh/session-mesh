(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The sign-in group (Signin_routes): the form as request.post() reads it, and
   its place in the front's route table. The answers themselves are compared
   with server.py by tests/web-front-signin-differential.test.ts. *)

let form = Alcotest.testable
    (fun ppf -> function
      | Signin_routes.Token None -> Format.fprintf ppf "no token"
      | Signin_routes.Token (Some t) -> Format.fprintf ppf "token %S" t
      | Signin_routes.Undecodable -> Format.fprintf ppf "undecodable")
    ( = )

let urlencoded = Some "application/x-www-form-urlencoded"
let read ?(content_type = urlencoded) body = Signin_routes.form_of_body ~content_type body

let reads_body () =
  let reads ct = Signin_routes.reads_body ~content_type:ct in
  Alcotest.(check bool) "form" true (reads urlencoded);
  Alcotest.(check bool) "mixed case, parameters" true
    (reads (Some " Application/X-WWW-Form-URLEncoded ; Charset=UTF-8"));
  Alcotest.(check bool) "absent: octet-stream" false (reads None);
  Alcotest.(check bool) "multipart" false (reads (Some "multipart/form-data; boundary=x"));
  Alcotest.(check bool) "JSON" false (reads (Some "application/json"))

let fields () =
  let check name expected body = Alcotest.check form name expected (read body) in
  check "plain" (Token (Some "abc")) "token=abc";
  check "first wins" (Token (Some "a")) "token=a&token=b";
  check "bare" (Token (Some "")) "x=1&token";
  check "empty pieces" (Token (Some "v")) "&&a=1&token=v&";
  check "absent" (Token None) "a=1";
  check "empty body" (Token None) "";
  check "plus and escapes" (Token (Some "a b c%zz%")) "token=a+b%20c%zz%";
  check "escaped plus" (Token (Some "a+b")) "token=a%2Bb";
  check "escaped name" (Token (Some "v")) "%74oken=v";
  check "trailing blanks" (Token (Some "v")) "token=v\r\n \t\x0b\x0c";
  check "inner blanks kept" (Token (Some "v ")) "token=v &x=1";
  check "invalid escaped UTF-8" (Token (Some "\xef\xbf\xbd\xef\xbf\xbd")) "token=%ff%c3";
  check "escaped UTF-8" (Token (Some "\xc3\xa9")) "token=%C3%A9";
  check "literal UTF-8" (Token (Some "\xc3\xa9")) "token=\xc3\xa9";
  check "invalid UTF-8" Undecodable "token=\xff"

let charsets () =
  let with_charset c body =
    read ~content_type:(Some ("application/x-www-form-urlencoded; charset=" ^ c)) body
  in
  Alcotest.check form "latin-1 body" (Token (Some "\xc3\xa9")) (with_charset "latin-1" "token=\xe9");
  Alcotest.check form "latin-1 escape" (Token (Some "\xc3\xa9")) (with_charset "ISO-8859-1" "token=%E9");
  Alcotest.check form "quoted" (Token (Some "v")) (with_charset "\"latin1\"" "token=v");
  Alcotest.check form "ascii escape" (Token (Some "\xef\xbf\xbd")) (with_charset "us-ascii" "token=%E9");
  Alcotest.check form "ascii body" Undecodable (with_charset "ascii" "token=\xe9");
  Alcotest.check form "utf8 alias" (Token (Some "v")) (with_charset "UTF8" "token=v");
  Alcotest.check form "empty: UTF-8" (Token (Some "v")) (with_charset "" "token=v");
  Alcotest.check form "unknown" Undecodable (with_charset "nope" "token=v");
  Alcotest.check form "the first charset"
    (Token (Some "v"))
    (read ~content_type:(Some "application/x-www-form-urlencoded; charset=utf-8; charset=nope") "token=v");
  let ct c = read ~content_type:(Some ("application/x-www-form-urlencoded; " ^ c)) in
  Alcotest.check form "a bare value ends at a comma" (Token (Some "\xc3\xa9"))
    (ct "charset=latin-1,utf-8" "token=\xe9");
  Alcotest.check form "unterminated quote" (Token (Some "v")) (ct "charset=\"utf-8" "token=v");
  Alcotest.check form "a quoted ';'" (Token (Some "\xc3\xa9"))
    (ct "x=\"a;charset=utf-8\"; charset=latin-1" "token=\xe9");
  Alcotest.check form "blanks around '='" (Token (Some "\xc3\xa9"))
    (ct "charset = latin-1" "token=\xe9");
  Alcotest.check form "a comment after the value" (Token (Some "v")) (ct "charset=utf-8(c)" "token=v");
  Alcotest.check form "not a form" (Token None)
    (read ~content_type:(Some "text/plain") "token=v")

(* the four routes in a table: logout-all native, not the front's own *)
let table () =
  let dir = Filename.temp_dir "signin-" "" in
  let conf = Filename.concat dir "conf" in
  Sys.mkdir conf 0o700;
  Out_channel.with_open_bin (Filename.concat conf "token") (fun oc ->
      output_string oc (String.make 64 'a' ^ "\n"));
  let static = Filename.concat dir "static" in
  Sys.mkdir static 0o700;
  let root = match Static_policy.root static with Ok r -> r | Error e -> Alcotest.fail e in
  Eio_main.run @@ fun env ->
  let signin =
    match
      Signin_routes.create ~fs:(Eio.Stdenv.fs env) ~delay:ignore ~after_revocation:ignore
        ~conf_dir:conf ~proxy_trust:Origin.Keep_host_proxies_only root
    with
    | Ok s -> Signin_routes.routes s
    | Error e -> Alcotest.fail e
  in
  Alcotest.(check (list string)) "the four routes"
    [ "GET /login"; "POST /login"; "POST /api/logout"; "POST /api/logout-all" ]
    (List.map Route_handler.id signin);
  let disposition native id =
    match Front_auth.dispositions ~native with
    | Error e -> Alcotest.fail e
    | Ok d -> List.assoc id d
  in
  List.iter
    (fun id ->
      Alcotest.(check bool) (id ^ " native") true
        (disposition signin id = Front_auth.Native_route))
    [ "GET /login"; "POST /login"; "POST /api/logout"; "POST /api/logout-all" ];
  Alcotest.(check bool) "without it, logout-all is forwarded then revokes" true
    (disposition [] "POST /api/logout-all" = Front_auth.Forwarded_then_revoke_sockets);
  Alcotest.(check bool) "without it, /login is forwarded" true
    (disposition [] "GET /login" = Front_auth.Forwarded);
  match Front_auth.dispositions ~native:(signin @ [ List.nth signin 3 ]) with
  | Ok _ -> Alcotest.fail "logout-all declared native twice built a table"
  | Error _ -> ()

let () =
  Alcotest.run "signin_routes"
    [
      ( "form",
        [
          Alcotest.test_case "the body is read" `Quick reads_body;
          Alcotest.test_case "fields" `Quick fields;
          Alcotest.test_case "charsets" `Quick charsets;
        ] );
      ("table", [ Alcotest.test_case "the route table" `Quick table ]);
    ]
