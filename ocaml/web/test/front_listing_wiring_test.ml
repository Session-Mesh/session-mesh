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

let check_observation_catalogue clients =
  List.iter (fun client ->
    let open Yojson.Safe.Util in
    let owner_panel = List.mem (member "name" client |> to_string) ["claude"; "codex"; "pi"] in
    Alcotest.(check string) "complete owner mailbox offer"
      (Yojson.Safe.to_string (`Assoc ["owner_panel", `Bool owner_panel]))
      (client |> member "mailbox" |> Yojson.Safe.to_string);
    let notices = if member "name" client = `String "opencode" then [
      `Assoc ["code", `String "opencode-unsupported"; "message_key", `String "list.opencodeUnsupportedNotice"];
      `Assoc ["code", `String "opencode-unreadable"; "message_key", `String "list.opencodeUnreadableNotice"] ] else [] in
    Alcotest.(check string) "complete observation notice ownership"
      (Yojson.Safe.to_string (`Assoc ["notices", `List notices]))
      (client |> member "observation" |> Yojson.Safe.to_string)) clients

let check_account_catalogue clients =
  let policy mode backend label = `Assoc ["mode", `String mode; "backend", `String backend; "label", `String label] in
  let expected = [
    "claude", ["claude"], policy "configuration" "claude" "Claude", false;
    "codex", ["codex"; "codex-yolo"], policy "configuration" "codex" "Codex", true;
    "opencode", ["opencode"], policy "receipt" "opencode-v2" "OpenCode", false;
    "agy", ["agy"], `Null, false; "copilot", ["copilot"], `Null, false;
    "gemini", ["gemini"], `Null, false;
    "pi", ["pi"], policy "prepared" "pi" "Pi", false;
    "vibe", ["vibe"], `Null, false ] in
  Alcotest.(check int) "all account declarations" 8 (List.length clients);
  List.iter2 (fun (name, presets, profile_policy, managed) client ->
    let open Yojson.Safe.Util in
    Alcotest.(check string) "account owner" name (client |> member "name" |> to_string);
    Alcotest.(check (list string)) "declared launch presets" presets
      (client |> member "presets" |> to_list |> List.map to_string);
    Alcotest.(check string) "complete account facts without private policy parameters"
      (Yojson.Safe.to_string (`Assoc ["profile_policy", profile_policy; "managed_launch", `Bool managed]))
      (client |> member "account" |> Yojson.Safe.to_string)) expected clients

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
  let describe = Listing_describe.create ~claude_root:(fun _ -> None) ~home:dir ~cache_dir:None
    ~getenv ~self_pid:(Unix.getpid ()) in
  let producer_config : Listing_producer.config = {
    hub = w.hub;
    host = Listing_host.create ~socket:config.pty_socket ~list:(fun () -> Front_state.Reply (`List []))
      ~wall:Unix.gettimeofday ~mono:(fun () -> 1.);
    files = w.files; describe;
    observability = Listing_observability.create_real ~mono:(fun () -> 1.);
    portfolio = Mesh_project_reads.Portfolio.Store.create ~key:(Front_state.diff_selector_key w.hub)
      ~random:Mesh_secrets.urandom;
    observer = Mesh_project_reads.Portfolio.process_observer ~mgr:(Eio.Stdenv.process_mgr env)
      ~clock:(Eio.Stdenv.clock env);
    root = dir; home = dir; agy_quiet = 90.;
    blocking = { run = (fun f -> f ()) };
    providers = Listing_producer.empty_providers ~native_profile_mode:(fun () -> false);
  } in
  let module Producer = (val Listing_producer.make producer_config) in
  let _, top = (Producer.membership []).build [] in
  Alcotest.(check string) "pending membership catalogue"
    (Json.to_string (Client_registry.client_capabilities Mesh_clients.registry))
    (Json.to_string (List.assoc "client_capabilities" top));
let pending_clients = List.assoc "client_capabilities" top |> Jx.member "clients" |> Jx.to_list in
check_account_catalogue pending_clients;
check_observation_catalogue pending_clients;
Alcotest.(check int) "pending membership carries History declarations" 8 (List.length pending_clients);
List.iter (fun client -> Alcotest.(check string) "pending History support" "supported"
  (client |> Jx.member "history" |> Jx.member "support" |> Jx.to_string)) pending_clients;
  Alcotest.(check string) "catalogue does not change pending state" "pending"
    (Jx.member "state" (List.assoc "management" top) |> Jx.to_string);
  (* the listing as GET /api/sessions answers it after one more round *)
  let row () =
    Front_state.wait w.hub ~seconds:20. ~wait_complete:true;
    let payload =
      Front_state.call w.hub
        (Front_state.Answer { since = None; client_version = "" })
    in
    Alcotest.(check string) "observed listing policy catalogue"
      (Json.to_string (Client_registry.client_capabilities Mesh_clients.registry))
      (Json.to_string (Jx.member "client_capabilities" (Json.from_string payload)));
let clients = Json.from_string payload |> Jx.member "client_capabilities" |> Jx.member "clients" |> Jx.to_list in
check_account_catalogue clients;
check_observation_catalogue clients;
let copilot = List.find (fun client -> Jx.member "name" client = `String "copilot") clients in
Alcotest.(check string) "observed concatenated manual argv"
  {|[{"literal":"copilot"},{"conversation_prefix":"--resume="}]|}
  (Json.to_string (copilot |> Jx.member "history" |> Jx.member "manual_resume"));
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
    (marked (row ()) = `Null);
  (* This composition deliberately omits a builtin. Neither pending nor observed
     rows may consult the global catalogue to admit its launch provenance. *)
  let registry = Client_registry.create ~required:[] [(module Mesh_clients.Codex)] in
  let describe = Listing_describe.create_with_registry ~registry ~home:dir ~cache_dir:None
    ~getenv ~self_pid:(Unix.getpid ()) in
  let custom = { producer_config with describe } in
  let module Custom = (val Listing_producer.make custom) in
  List.iter (fun (kind, expected) ->
    let raw = host_list "provenance" |> Json.from_string |> Jx.to_list |> List.map (function
      | `Assoc fields -> `Assoc (List.map (fun (key, value) ->
          key, if key = "meta" then `Assoc ["known_agent", kind] else value) fields)
      | _ -> assert false) in
    let pending, top = (Custom.membership raw).build raw in
    Alcotest.(check string) "pending catalogue uses custom composition"
      (Json.to_string (Client_registry.client_capabilities registry))
      (Json.to_string (List.assoc "client_capabilities" top));
    let observed = Listing_producer.describe_with_hooks custom ~prune:false raw in
    List.iter (fun row ->
      Alcotest.(check bool) "provenance admitted only by the actual describer" true
        (Jx.member "known_agent" row = expected);
      Alcotest.(check bool) "launch provenance never constructs a discovered agent" true
        (Jx.member "agent" row = `Null);
      Alcotest.(check bool) "provenance never grants account switch qualification" true
        (Jx.member "switch_qualified" row <> `Bool true)) (pending @ observed))
    [`String "codex", `String "codex"; `String "claude", `Null;
      `String "codex-yolo", `Null; `String "unregistered", `Null; `Null, `Null];
  (* Notice admission, unlike live terminal authority, must work before an
     agent is discovered and must follow this composition's own registry. *)
  let module Notice_client = struct
    include Mesh_clients.Codex
    module Observation = struct
      include Mesh_clients.Codex.Observation
      let notices = ["fixture-startup", "fixture.startupNotice"]
    end
  end in
  let registry = Client_registry.create ~required:[] [(module Notice_client)] in
  let describe = Listing_describe.create_with_registry ~registry ~home:dir ~cache_dir:None
    ~getenv ~self_pid:(Unix.getpid ()) in
  let custom = { producer_config with describe } in
  let module Notices = (val Listing_producer.make custom) in
  List.iter (fun (notice, expected) ->
    let raw = host_list "notice-startup" |> Json.from_string |> Jx.to_list |> List.map (function
      | `Assoc fields -> `Assoc (List.map (fun (key, value) ->
          key, if key = "meta" then `Assoc ["notice", notice] else value) fields)
      | _ -> assert false) in
    let pending, top = (Notices.membership raw).build raw in
    Alcotest.(check string) "custom notice projection in pending listing"
      (Json.to_string (Client_registry.client_capabilities registry))
      (Json.to_string (List.assoc "client_capabilities" top));
    let observed = Listing_producer.describe_with_hooks custom ~prune:false raw in
    List.iter (fun row ->
      Alcotest.(check bool) "startup notice follows the custom registry" true
        (Jx.member "notice" row = expected);
      Alcotest.(check bool) "startup notice does not require launch provenance" true
        (Jx.member "known_agent" row = `Null);
      Alcotest.(check bool) "startup notice never grants agent or switch authority" true
        (Jx.member "agent" row = `Null && Jx.member "switch_qualified" row <> `Bool true)) (pending @ observed))
    [`String "fixture-startup", `String "fixture-startup";
      `String "opencode-unsupported", `Null; `String "opencode-unreadable", `Null;
      `String "unowned", `Null; `Null, `Null; `Int 1, `Null]

let () =
  Alcotest.run "front_listing_wiring"
    [
      ("wake_unconfirmed", [ Alcotest.test_case "listing" `Quick test_listing ]);
    ]
