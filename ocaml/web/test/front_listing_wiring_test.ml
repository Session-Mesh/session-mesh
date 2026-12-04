(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The native listing (Front_listing_wiring) marks a session whose wake line
   nobody followed: server.py's
   [wake_unconfirmed: True] on the row of an incarnation in
   [claude_wakes.unconfirmed() | codex_wakes.unconfirmed()], and no key on any
   other row. A stand-in PTY host lists one session; the wiring runs its real
   producer on it. *)

module Json = Yojson.Safe
module Jx = Json.Util

let created = 1_700_000_000.5

let host_list name =
  Json.to_string
    (`List
       [
         `Assoc
           [
             ("name", `String name);
             ("pid", `Int (Unix.getpid ()));
             ("cwd", `String "/");
             ("created", `Float created);
             ("activity", `Float created);
             ("attached", `Int 0);
             ("meta", `Assoc []);
           ];
       ])

(* a PTY host that answers every request with one frame holding [reply] *)
let stand_in_host ~sw ~net ~path ~reply =
  let socket =
    Eio.Net.listen ~sw ~reuse_addr:true ~backlog:8 net (`Unix path)
  in
  let serve flow _ =
    try
      let r = Eio.Buf_read.of_flow ~max_size:65536 flow in
      while true do
        let header = Eio.Buf_read.take 5 r in
        let length =
          (Char.code header.[1] lsl 24)
          lor (Char.code header.[2] lsl 16)
          lor (Char.code header.[3] lsl 8)
          lor Char.code header.[4]
        in
        ignore (Eio.Buf_read.take length r);
        Eio.Flow.copy_string
          (Mesh_wire.encode { Mesh_wire.kind = 'C'; payload = reply })
          flow
      done
    with End_of_file | Eio.Io _ -> ()
  in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      Eio.Net.run_server socket serve ~on_error:(fun _ -> ()))

let rows_of payload = Json.from_string payload |> Jx.member "mesh" |> Jx.to_list

let test_listing () =
  let dir = Filename.temp_dir ~perms:0o700 "wiring-" "" in
  let runtime = Filename.concat dir "run"
  and conf = Filename.concat dir "conf" in
  List.iter
    (fun d -> Unix.mkdir d 0o700)
    [ runtime; conf; Filename.concat runtime "session-mesh" ];
  let getenv = function
    | "MESH_PORT" -> Some "47123"
    | "MESH_RUNTIME_DIR" -> Some runtime
    | "MESH_CONF_DIR" -> Some conf
    | "HOME" -> Some dir
    | _ -> None
  in
  let config =
    match Front_env.read ~getenv with
    | Ok c -> c
    | Error e -> Alcotest.fail (Front_env.error_message e)
  in
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  stand_in_host ~sw ~net:(Eio.Stdenv.net env) ~path:config.pty_socket
    ~reply:(host_list "wired");
  let mail =
    Mesh_agent_mail.create
      {
        Mesh_agent_mail.file = Filename.concat conf "agent-mail.json";
        now = (fun () -> 1.);
        token = Mesh_agent_mail.default_token;
        offers = (fun () -> None);
      }
  in
  let w =
    Front_listing_wiring.start ~idle:(Listing_idle.create ())
      ~wake_trigger:ignore ~mail ~sw ~env ~config ~static_dir:dir
      ~install_dir:dir ~getenv
  in
  (* the listing as GET /api/sessions answers it after one more round *)
  let row () =
    Front_state.wait w.hub ~seconds:20. ~wait_complete:true;
    let payload =
      Front_state.call w.hub
        (Front_state.Answer { since = None; client_version = "" })
    in
    match
      List.find_opt
        (fun r -> Jx.member "name" r = `String "wired")
        (rows_of payload)
    with
    | Some r -> r
    | None -> Alcotest.fail ("no row for the session in " ^ payload)
  in
  let marked r = Jx.member "wake_unconfirmed" r in
  Alcotest.(check bool)
    "no provider: the key is absent" true
    (marked (row ()) = `Null);
  w.provide_unconfirmed (fun () -> [ ("wired", created) ]);
  Alcotest.(check bool)
    "an unconfirmed incarnation is marked true" true
    (marked (row ()) = `Bool true);
  w.provide_unconfirmed (fun () ->
      [ ("wired", created +. 1.); ("other", created) ]);
  Alcotest.(check bool)
    "another incarnation of the name, another name: not marked" true
    (marked (row ()) = `Null);
  w.provide_unconfirmed (fun () -> []);
  Alcotest.(check bool)
    "cleared: the key is absent again" true
    (marked (row ()) = `Null)

let () =
  Alcotest.run "front_listing_wiring"
    [
      ("wake_unconfirmed", [ Alcotest.test_case "listing" `Quick test_listing ]);
    ]
