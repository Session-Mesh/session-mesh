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
      Alcotest.(check bool) (Printf.sprintf "%S loopback" host) loopback
        (not refused);
      match Front_env.Listen_host.check ~allow_non_loopback:true host with
      | Ok h ->
          Alcotest.(check bool)
            (Printf.sprintf "%S allowed" host)
            loopback
            (Front_env.Listen_host.is_loopback h)
      | Error _ -> Alcotest.fail "MESH_ALLOW_NON_LOOPBACK=1 lets any host through")
    host_vectors

let test_port () =
  let ok s = Result.is_ok (Front_env.Port.of_string s) in
  List.iter
    (fun s -> Alcotest.(check bool) s true (ok s))
    [ "1"; "7690"; "65535"; "07690" ];
  List.iter
    (fun s -> Alcotest.(check bool) (Printf.sprintf "%S refused" s) false (ok s))
    [ ""; "0"; "65536"; " 7690"; "7690 "; "+7690"; "7_690"; "123456"; "0x10"; "-1" ]

let test_peer () =
  let peer raw =
    Front_peer.of_sockaddr (`Tcp (Eio.Net.Ipaddr.of_raw raw, 1))
  in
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
  Alcotest.(check bool) "a Unix peer is not loopback" true
    (Front_peer.of_sockaddr (`Unix "/x") = Front_peer.Remote)

let () =
  Alcotest.run "front_env"
    [
      ( "environment",
        [
          Alcotest.test_case "listen host" `Quick test_listen_host;
          Alcotest.test_case "port" `Quick test_port;
          Alcotest.test_case "peer" `Quick test_peer;
        ] );
    ]
