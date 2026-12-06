(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The front's environment checks against values computed by server.py's
   checked_listen_host (python3 -I, ipaddress), and the peer rule of
   _from_loopback. *)

let host_vectors =
  [
    ("127.0.0.1", true);
    ("127.255.0.9", true);
    ("127.0.0.01", false);
    ("127.1", false);
    ("::1", true);
    ("0::1", true);
    ("0:0:0:0:0:0:0:1", true);
    ("::1%lo", false);
    ("::ffff:127.0.0.1", false);
    ("localhost", true);
    ("LOCALHOST", false);
    ("", false);
    ("0.0.0.0", false);
    ("192.168.1.2", false);
    (" 127.0.0.1", false);
    ("127.0.0.1 ", false);
    ("::2", false);
    ("128.0.0.1", false);
  ]

let test_listen_host () =
  List.iter
    (fun (host, loopback) ->
      let refused =
        match Front_env.Listen_host.check ~allow_non_loopback:false host with
        | Ok h -> not (Front_env.Listen_host.is_loopback h)
        | Error (Front_env.Listen_host.Not_loopback _) -> true
      in
      Alcotest.(check bool)
        (Printf.sprintf "%S loopback" host)
        loopback (not refused);
      match Front_env.Listen_host.check ~allow_non_loopback:true host with
      | Ok h ->
          Alcotest.(check bool)
            (Printf.sprintf "%S allowed" host)
            loopback
            (Front_env.Listen_host.is_loopback h)
      | Error _ ->
          Alcotest.fail "MESH_ALLOW_NON_LOOPBACK=1 lets any host through")
    host_vectors

let test_port () =
  let ok s = Result.is_ok (Front_env.Port.of_string s) in
  List.iter
    (fun s -> Alcotest.(check bool) s true (ok s))
    [ "1"; "7690"; "65535"; "07690" ];
  List.iter
    (fun s ->
      Alcotest.(check bool) (Printf.sprintf "%S refused" s) false (ok s))
    [
      "";
      "0";
      "65536";
      " 7690";
      "7690 ";
      "+7690";
      "7_690";
      "123456";
      "0x10";
      "-1";
    ]

let test_peer () =
  let peer raw = Front_peer.of_sockaddr (`Tcp (Eio.Net.Ipaddr.of_raw raw, 1)) in
  let check name raw expected =
    Alcotest.(check bool) name true (peer raw = expected)
  in
  check "127.0.0.1" "\127\000\000\001" Front_peer.Loopback;
  check "127.9.9.9" "\127\009\009\009" Front_peer.Loopback;
  check "10.0.0.1" "\010\000\000\001" Front_peer.Remote;
  check "::1" (String.make 15 '\000' ^ "\001") Front_peer.Loopback;
  check "::ffff:127.0.0.2"
    (String.make 10 '\000' ^ "\255\255\127\000\000\002")
    Front_peer.Loopback;
  check "::ffff:10.0.0.1"
    (String.make 10 '\000' ^ "\255\255\010\000\000\001")
    Front_peer.Remote;
  check "::2" (String.make 15 '\000' ^ "\002") Front_peer.Remote;
  Alcotest.(check bool)
    "a Unix peer is not loopback" true
    (Front_peer.of_sockaddr (`Unix "/x") = Front_peer.Remote)

(* The per-peer cap: the socket's address, an IPv4-mapped one as IPv4;
   loopback not capped. *)
let test_cap_key () =
  let key raw = Front_peer.cap_key (`Tcp (Eio.Net.Ipaddr.of_raw raw, 1)) in
  let check name raw expected =
    Alcotest.(check (option string)) name expected (key raw)
  in
  check "127.0.0.1" "\127\000\000\001" None;
  check "::1" (String.make 15 '\000' ^ "\001") None;
  check "::ffff:127.0.0.2"
    (String.make 10 '\000' ^ "\255\255\127\000\000\002")
    None;
  check "10.0.0.1" "\010\000\000\001" (Some "\010\000\000\001");
  check "::ffff:10.0.0.1"
    (String.make 10 '\000' ^ "\255\255\010\000\000\001")
    (Some "\010\000\000\001");
  check "::2"
    (String.make 15 '\000' ^ "\002")
    (Some (String.make 15 '\000' ^ "\002"));
  Alcotest.(check (option string))
    "a Unix peer" None
    (Front_peer.cap_key (`Unix "/x"))

(* CONTENT_TYPES.guess_file_type and parse_http_date of aiohttp 3.14 on
   Python 3.14 (python3 -I). *)
let test_content_type () =
  List.iter
    (fun (path, expected) ->
      Alcotest.(check string) path expected (Static_files.content_type path))
    [
      ("/s/a.js", "text/javascript");
      ("/s/A.JS", "text/javascript");
      ("/s/.js", "application/octet-stream");
      ("/s/x.tar.gz", "application/gzip");
      ("/s/x.svgz", "application/gzip");
      ("/s/x.tgz", "application/gzip");
      ("/s/LICENSE", "application/octet-stream");
      ("/s/a.b.css", "text/css");
      ("/s/..js", "application/octet-stream");
      ("/s/a.", "application/octet-stream");
      ("/s/x.webmanifest", "application/manifest+json");
      ("/s/d.ts", "application/octet-stream");
    ]

let test_dates () =
  List.iter
    (fun (text, expected) ->
      Alcotest.(check (option int))
        text expected
        (Static_files.parse_http_date text))
    [
      ("Sun, 06 Nov 1994 08:49:37 GMT", Some 784111777);
      ("Sunday, 06-Nov-94 08:49:37 GMT", Some 784111777);
      ("Sun Nov  6 08:49:37 1994", Some 784111777);
      ("06 Nov 1994 08:49:37 GMT", Some 784111777);
      ("Sun, 31 Feb 1994 08:49:37 GMT", None);
      ("Thu, 01 Jan 70 00:00:00 GMT", Some 0);
    ]

let test_ranges () =
  let open Static_files in
  let show = function
    | Whole -> "whole"
    | From (s, None) -> Printf.sprintf "%d-" s
    | From (s, Some e) -> Printf.sprintf "%d-%d" s e
    | Tail n -> Printf.sprintf "-%d" n
    | Unsatisfiable -> "unsatisfiable"
  in
  List.iter
    (fun (header, expected) ->
      Alcotest.(check string)
        (Option.value header ~default:"(none)")
        expected
        (show (parse_range header)))
    [
      (None, "whole");
      (Some "bytes=0-3", "0-4");
      (Some "bytes=5-", "5-");
      (Some "bytes=-10", "-10");
      (Some "bytes=-0", "0-");
      (Some "bytes=3-1", "unsatisfiable");
      (Some "bytes=-", "unsatisfiable");
      (Some "bytes=0-1,3-4", "unsatisfiable");
      (Some "items=0-3", "unsatisfiable");
      (Some "bytes= 0-3", "unsatisfiable");
      (* aiohttp's int(): leading zeroes do not make a value large *)
      (Some "bytes=0000000000000000000-", "0-");
      (Some "bytes=0000000000000000005-0000000000000000009", "5-10");
      (Some "bytes=-0000000000000000010", "-10");
      (Some "bytes=0-1000000000000000000000", "0-" ^ string_of_int max_int);
    ]

(* _int_param(value, 7) in server.py (python3 -I) *)
let test_int_param () =
  List.iter
    (fun (value, expected) ->
      Alcotest.(check int)
        value expected
        (Front_terminal.int_param (Some value) 7))
    [
      ("0000000000000000000040", 40);
      ("-0000000000000000000005", 2);
      ("0_000_000_000_000_000_000_500", 500);
      ("00000000000000000000000", 2);
      ("1000000000000000000000", 1000);
      ("+000000000000000000000999", 999);
      (" 0000000000000000000000077 ", 77);
      ("40", 40);
    ]

(* The local session extension is off unless MESH_LOCAL_EXTENSION is exactly
   "1"; on, its socket is extension-<port>.sock beside the PTY host's. *)
let test_local_extension () =
  let runtime = Unix.realpath (Filename.temp_dir "lx" "") in
  Unix.chmod runtime 0o700;
  let read extension =
    let env =
      [
        ("MESH_RUNTIME_DIR", runtime);
        ("MESH_PORT", "7701");
        ("MESH_CONF_DIR", "/home/u/.config/session-mesh");
      ]
      @ match extension with Some v -> [ ("MESH_LOCAL_EXTENSION", v) ] | None -> []
    in
    match Front_env.read ~getenv:(fun k -> List.assoc_opt k env) with
    | Ok c -> c.Front_env.local_extension
    | Error e -> Alcotest.fail (Front_env.error_message e)
  in
  Alcotest.(check (option string)) "unset: off" None (read None);
  List.iter
    (fun v -> Alcotest.(check (option string)) (Printf.sprintf "%S: off" v) None (read (Some v)))
    [ "0"; ""; "true"; "yes"; " 1"; "1 " ];
  Alcotest.(check (option string)) "1: on"
    (Some (runtime ^ "/session-mesh/extension-7701.sock")) (read (Some "1"));
  Unix.rmdir runtime

let () =
  Alcotest.run "front_env"
    [
      ( "environment",
        [
          Alcotest.test_case "listen host" `Quick test_listen_host;
          Alcotest.test_case "port" `Quick test_port;
          Alcotest.test_case "peer" `Quick test_peer;
          Alcotest.test_case "per-peer cap key" `Quick test_cap_key;
          Alcotest.test_case "local extension off by default" `Quick test_local_extension;
        ] );
      ( "static",
        [
          Alcotest.test_case "content type" `Quick test_content_type;
          Alcotest.test_case "dates" `Quick test_dates;
          Alcotest.test_case "ranges" `Quick test_ranges;
        ] );
      ( "terminal",
        [ Alcotest.test_case "int_param" `Quick test_int_param ] );
    ]
