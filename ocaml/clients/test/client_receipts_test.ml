(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_mail_ids
let probe () =
  let directory = Filename.temp_file ~temp_dir:"/tmp" "receipt-registry-" "" in
  Sys.remove directory; Unix.mkdir directory 0o700;
  Fun.protect ~finally:(fun () ->
    Array.iter (fun name -> Unix.unlink (Filename.concat directory name)) (Sys.readdir directory);
    Unix.rmdir directory) @@ fun () ->
  Out_channel.with_open_bin (Filename.concat directory "wake-lines.json") (fun channel ->
    output_string channel {|{"version":1,"lines":[]}|});
  let time = ref 1000. and reads = ref 0 and sends = ref 0 in
  let clock () = incr reads; !time in
  let nonce = Option.get (Mesh_wake_types.Nonce.of_string (String.make 32 'a')) in
  let socket_path = Filename.concat directory (Mesh_claude_wake.socket_name nonce) in
  let socket = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.bind socket (Unix.ADDR_UNIX socket_path); Unix.close socket;
  let claude = Claude_poster.create { directory; confirm_seconds = 2.; clock;
    send = (fun ~path:_ _ -> incr sends; true) } in
  let codex = Codex_wake.create { conf_dir = directory; getenv = (fun _ -> Some "0");
    host_list = (fun () -> None); blocking = (fun f -> f ()); account_home = (fun _ -> Ok None); log = ignore } in
  let runtime = Client_delivery.create_runtime
    ~environment:{home=directory;cache_dir=None;getenv=(fun _ -> None)}
    ~host:(fun _ -> failwith "No terminal fallback allowed") ~now:clock
    ~still_idle:(fun ~name:_ ~generation:_ -> true)
    ~condition:{await=(fun () -> ());broadcast=(fun () -> ())} ~changed:(fun () -> ()) ~claude ~codex () in
  let instances = Client_registry.signals Mesh_clients.registry runtime in
  let request : Mesh_agent_wake.request = {
    name=Option.get (Name.of_string "session");created=Option.get (Stamp.of_float 123.);agent="claude";
    notification_id=Option.get (Hex32.of_string (String.make 32 'b'));count=1;through_seq=1;
    extras=["wake_socket",`Assoc ["path",`String socket_path;"turn",`String "idle"]] } in
  let send () = ignore (Client_registry.signal_call instances ~name:"claude" (Send request)) in
  send ();
  time := 1001.; send ();
  let early = List.length (Client_registry.signal_unconfirmed instances) in
  time := 1003.; send ();
  let receipts = Client_registry.signal_unconfirmed instances in
  let all = List.length receipts and unique = List.length (List.sort_uniq compare receipts) in
  reads := 0;
  Client_registry.signal_broadcast instances (Inbox_read {name="session";created=123.});
  let read_calls = !reads and after = List.length (Client_registry.signal_unconfirmed instances) in
  early, all, unique, read_calls, after, !sends


let visibility () =
  let early, all, unique, _, after, sends = probe () in
  Alcotest.(check int) "not unconfirmed before the confirmation deadline" 0 early;
  Alcotest.(check int) "one receipt per native delivery" 1 all;
  Alcotest.(check int) "one target identity" 1 unique;
  Alcotest.(check int) "inbox read clears the receipt" 0 after;
  Alcotest.(check int) "retry and expiry never resend the native line" 1 sends

let read_owner () =
  let _, _, _, reads, after, _ = probe () in
  Alcotest.(check int) "one native owner handles the read" 1 reads;
  Alcotest.(check int) "receipt is cleared" 0 after

let () = Alcotest.run "client receipt ownership" [ "registry", [
  "confirmation visibility and uniqueness", `Quick, visibility;
  "single inbox-read callback", `Quick, read_owner;
] ]
