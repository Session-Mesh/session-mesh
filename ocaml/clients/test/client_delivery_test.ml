(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Mesh_mail_ids

let with_directory f =
  let base = Filename.temp_file "client-delivery-" "" in
  Sys.remove base;
  Unix.mkdir base 0o700;
  Fun.protect
    ~finally:(fun () ->
      Array.iter (fun name -> Unix.unlink (Filename.concat base name)) (Sys.readdir base);
      Unix.rmdir base)
    (fun () -> f base)

let runtime ?(codex_enabled = false) ?(host = fun _ -> Error (Pty_error.Transport Pty_error.Not_sent))
    ?(still_idle = fun ~name:_ ~generation:_ -> true) ?(changed = fun () -> ())
    ?(broadcast = fun () -> ()) ?codex directory =
  let state_file = open_out_bin (Filename.concat directory "wake-lines.json") in
  output_string state_file {|{"version":1,"lines":[]}|};
  close_out state_file;
  let claude =
    Claude_poster.create {
      directory;
      confirm_seconds = 20.;
      clock = (fun () -> 1000.);
      send = (fun ~path:_ _ -> true);
    }
  in
  let codex = match codex with Some codex -> codex | None ->
    Codex_wake.create {
      conf_dir = directory;
      getenv = (function "MESH_CODEX_QUEUE_WAKE" -> if codex_enabled then None else Some "0" | _ -> None);
      host_list = (fun () -> None);
      blocking = (fun f -> f ());
      account_home = (fun _ -> Ok None);
      log = ignore;
    }
  in
  Client_delivery.create_runtime
    ~environment:{ home = directory; cache_dir = None; getenv = (fun _ -> None) }
    ~host ~still_idle ~claude ~codex
    ~now:(fun () -> 1000.)
    ~condition:{ await = (fun () -> ()); broadcast } ~changed ()

let request ?(extras = []) agent =
  let name = Option.get (Name.of_string "session")
  and created = Option.get (Stamp.of_float 123.)
  and notification_id = Option.get (Hex32.of_string "0123456789abcdef0123456789abcdef") in
  { Mesh_agent_wake.name; created; agent; notification_id; count = 1;
    through_seq = 1; extras }

let accepted = `Assoc ["ok", `Bool true; "accepted", `Bool true]

let claude_unavailable_falls_back () =
  with_directory @@ fun directory ->
  let calls = ref [] in
  let rt = runtime ~host:(fun json -> calls := json :: !calls; Ok accepted) directory in
  let result = Client_delivery.Claude.send (Client_delivery.Claude.create rt)
      (request ~extras:["idle_since", `Float 10.] "claude") in
  Alcotest.(check int) "only terminal host fallback ran" 1 (List.length !calls);
  Alcotest.(check bool) "typed notice result is submitted" true
    (match result.delivery with
     | Client_signal.Submitted { ok = true; accepted = true; _ } -> true
     | _ -> false)

let claude_busy_does_not_call_host () =
  with_directory @@ fun directory ->
  let calls = ref 0 in
  let rt = runtime ~host:(fun _ -> incr calls; Ok accepted) directory in
  let result = Client_delivery.Claude.send (Client_delivery.Claude.create rt)
      (request "claude") in
  Alcotest.(check int) "no host call without idle evidence" 0 !calls;
  Alcotest.(check bool) "busy is a definite refusal" true result.definite_refusal;
  Alcotest.(check bool) "busy can be retried" true
    (match result.delivery with Client_signal.Deferred _ -> true | _ -> false)

let uncertain_host_result_is_not_replayed () =
  with_directory @@ fun directory ->
  let calls = ref 0 in
  let rt = runtime ~host:(fun _ -> incr calls; Error (Pty_error.Transport Pty_error.Closed)) directory in
  let result = Client_delivery.Claude.send (Client_delivery.Claude.create rt)
      (request ~extras:["idle_since", `Float 10.] "claude") in
  Alcotest.(check int) "one fallback attempt" 1 !calls;
  Alcotest.(check bool) "transport result stays uncertain" false result.definite_refusal;
  Alcotest.(check bool) "no alternate channel after host uncertainty" true
    (result.delivery = Client_signal.Transport_failure)

let pi_stream_and_notice_share_state () =
  with_directory @@ fun directory ->
  let changes = ref 0 and broadcasts = ref 0 in
  let rt = runtime ~changed:(fun () -> incr changes)
      ~broadcast:(fun () -> incr broadcasts) directory in
  let name = Option.get (Name.of_string "session")
  and created = Option.get (Stamp.of_float 123.) in
  let identity = Option.get (Identity.make ~name ~created ~agent:"pi") in
  let pi = Client_delivery.Pi.create rt in
  let connection = match Client_delivery.Pi.connect pi identity with
    | Ok connection -> connection
    | Error _ -> Alcotest.fail "Pi stream should connect"
  in
  Alcotest.(check int) "Pi connection triggers dispatcher change" 1 !changes;
  let req = request "pi" in
  let first = Client_delivery.Pi.send (Client_delivery.Pi.create rt) req in
  Alcotest.(check int) "queued notice broadcasts to stream waiters" 1 !broadcasts;
  Alcotest.(check bool) "unacknowledged notice is uncertain" true
    (match first.delivery with Client_signal.Uncertain _ -> true | _ -> false);
  let item = connection.take () in
  let id = match item with
    | Some (Client_delivery.Notice { notification_id; _ }) -> notification_id
    | _ -> Alcotest.fail "same Pi runtime must expose queued notice to stream"
  in
  Alcotest.(check bool) "stream acknowledges queued notice" true
    (Client_delivery.Pi.acknowledge pi identity id);
  Alcotest.(check int) "acknowledgement triggers dispatcher change" 2 !changes;
  let second = Client_delivery.Pi.send (Client_delivery.Pi.create rt) req in
  Alcotest.(check bool) "acknowledgement confirms through notifier" true
    (match second.delivery with Client_signal.Received _ -> true | _ -> false);
  Alcotest.(check int) "both notifier passes broadcast stream condition" 2 !broadcasts;
  Client_delivery.Pi.close pi;
  Alcotest.(check int) "close broadcasts to stream waiters" 3 !broadcasts;
  Alcotest.(check bool) "stream sees close sentinel" true
    (connection.take () = Some Client_delivery.Close);
  connection.disconnect ();
  Alcotest.(check int) "disconnect triggers dispatcher change" 3 !changes;
  Alcotest.(check int) "disconnect does not broadcast the stream condition" 3 !broadcasts

let target_readiness_is_backend_owned () =
  with_directory @@ fun directory ->
  let rt = runtime ~codex_enabled:true directory in
  let name = Option.get (Name.of_string "session")
  and created = Option.get (Stamp.of_float 123.) in
  let identity agent = Option.get (Identity.make ~name ~created ~agent) in
  let facts agent = { Client_delivery.identity = identity agent; host = `Assoc [];
      idle_since = None; idle_generation = None; turn = None } in
  let pi = Client_delivery.Pi.create rt in
  Alcotest.(check bool) "unconnected Pi is waiting" true
    ((Client_delivery.Pi.target pi (facts "pi")).readiness = Client_delivery.Waiting);
  let conn = Result.get_ok (Client_delivery.Pi_stream.connect rt (identity "pi")) in
  Alcotest.(check bool) "connected Pi is ready" true
    ((Client_delivery.Pi.target pi (facts "pi")).readiness = Client_delivery.Ready);
  Client_delivery.Pi_stream.disconnect rt conn;
  let codex = Client_delivery.Codex.create rt in
  Alcotest.(check bool) "enabled Codex without exact target remains waiting" true
    ((Client_delivery.Codex.target codex (facts "codex")).readiness = Client_delivery.Waiting);
  let unsupported = Client_delivery.Unsupported.create rt in
  Alcotest.(check bool) "unsupported backend stays explicit" true
    ((Client_delivery.Unsupported.target unsupported (facts "new-client")).readiness = Client_delivery.Unsupported);
  Alcotest.(check bool) "unsupported backend has no stream" true
    (Client_delivery.Unsupported.connect unsupported (identity "new-client")
     = Error Client_delivery.Stream_unsupported)

let refused_codex_account_is_not_waiting () =
  with_directory @@ fun directory ->
  let binary = Filename.concat directory "codex" in
  Out_channel.with_open_bin binary (fun out -> output_string out "#!/bin/sh\nexit 0\n");
  Unix.chmod binary 0o700;
  let codex = Codex_wake.create {
    conf_dir = directory;
    getenv = (function "HOME" | "PATH" -> Some directory | _ -> None);
    host_list = (fun () -> None);
    blocking = (fun f -> f ()); account_home = (fun _ -> Ok None); log = ignore;
  } in
  let rt = runtime ~codex directory in
  let client = Client_delivery.Codex.create rt in
  let identity = Option.get (Identity.make
    ~name:(Option.get (Name.of_string "session"))
    ~created:(Option.get (Stamp.of_float 123.)) ~agent:"codex") in
  let host = `Assoc ["name", `String "session"; "created", `Float 123.;
    "pid", `Int (Unix.getpid ()); "meta", `Assoc ["account", `String "undeclared"]] in
  Client_delivery.Codex.observe client {listed = [host]; live = [identity]};
  let result = Client_delivery.Codex.target client
    {identity; host; idle_since = None; idle_generation = None; turn = None} in
  Alcotest.(check bool) "a refused account is unsupported, not awaiting discovery" true
    (result.readiness = Client_delivery.Unsupported);
  Unix.unlink binary;
  Client_delivery.Codex.observe client {listed = [host]; live = [identity]};
  Alcotest.(check bool) "an unavailable executable cannot disguise an account refusal" true
    ((Client_delivery.Codex.target client
      {identity; host; idle_since = None; idle_generation = None; turn = None}).readiness
      = Client_delivery.Unsupported)

let codex_observation_keeps_account_and_idle_guards () =
  with_directory @@ fun directory ->
  let dirs = List.fold_left (fun paths name ->
    let parent = match paths with [] -> directory | path :: _ -> path in
    Filename.concat parent name :: paths) [] ["sessions"; "2026"; "12"; "15"] in
  List.iter (fun path -> Unix.mkdir path 0o700) (List.rev dirs);
  let stray = Filename.concat directory "stray" in
  Unix.mkdir stray 0o700;
  let thread = "0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e01" in
  let rollout = Filename.concat (List.hd dirs) ("rollout-" ^ thread ^ ".jsonl") in
  Fun.protect ~finally:(fun () ->
    (try Unix.unlink rollout with Unix.Unix_error (Unix.ENOENT, _, _) -> ());
    List.iter Unix.rmdir dirs; Unix.rmdir stray) @@ fun () ->
  Out_channel.with_open_bin rollout (fun out -> output_string out
    {|{"type":"session_meta","payload":{}}
{"type":"event_msg","payload":{"type":"task_started","turn_id":"working"}}
|});
  let binary = Filename.concat directory "codex" in
  Out_channel.with_open_bin binary (fun out -> output_string out "#!/bin/sh\nexit 0\n");
  Unix.chmod binary 0o700;
  let observed = ref None and declared = ref directory in
  let available = ref true in
  let host = `Assoc ["name", `String "session"; "created", `Float 123.;
    "pid", `Int 42; "meta", `Assoc ["account", `String "work"]] in
  let codex = Codex_wake.create ~inspect_process:(fun _ -> !observed) {
    conf_dir = directory;
    getenv = (function "HOME" | "PATH" -> Some directory | _ -> None);
    host_list = (fun () -> Some (`List [host]));
    blocking = (fun f -> f ()); account_home = (fun _ -> if !available then Ok (Some !declared) else Error `Unavailable); log = ignore;
  } in
  let client = Client_delivery.Codex.create (runtime ~codex directory) in
  let req = request "codex" in
  let identity = Option.get (Identity.make ~name:req.name ~created:req.created ~agent:"codex") in
  let observe () = Client_delivery.Codex.observe client {listed = [host]; live = [identity]} in
  let target () = Client_delivery.Codex.target client
    {identity; host; idle_since = None; idle_generation = None; turn = None} in
  observe ();
  Alcotest.(check bool) "valid account with no rollout is still waiting" true
    ((target ()).readiness = Client_delivery.Waiting);
  observed := Some (thread, Filename.concat stray ("sessions/2026/12/15/rollout-" ^ thread ^ ".jsonl"));
  observe ();
  Alcotest.(check bool) "observed wrong-home rollout is unsupported" true
    ((target ()).readiness = Client_delivery.Unsupported);
  observed := Some (thread, rollout);
  available := false;
  observe ();
  Alcotest.(check bool) "unavailable account lookup keeps the same target waiting" true
    ((target ()).readiness = Client_delivery.Waiting);
  available := true;
  observe ();
  let ready = target () in
  Alcotest.(check bool) "corrected observation revalidates the same incarnation" true
    (ready.readiness = Client_delivery.Ready);
  let send () = Client_delivery.Codex.send client {req with extras = ready.extras} in
  Alcotest.(check bool) "actual active rollout refuses before submission" true
    (match (send ()).delivery with Client_signal.Deferred _ -> true | _ -> false);
  let state = Filename.concat directory "codex-queue-wakes.json" in
  Alcotest.(check bool) "busy refusal recorded no queue attempt" false (Sys.file_exists state);
  Out_channel.with_open_gen [Open_wronly; Open_append; Open_binary] 0o600 rollout
    (fun out -> output_string out {|{"type":"event_msg","payload":{"type":"task_complete","turn_id":"working"}}
|});
  declared := stray;
  Alcotest.(check bool) "send rechecks account home after ready observation" true
    (match (send ()).delivery with Client_signal.Deferred _ -> true | _ -> false);
  Alcotest.(check bool) "changed home recorded no attempt" false (Sys.file_exists state);
  declared := directory;
  observed := Some ("0193a3c4-1b2c-7d3e-8f40-5a6b7c8d9e02", rollout);
  Alcotest.(check bool) "send rechecks the current conversation" true
    (match (send ()).delivery with Client_signal.Deferred _ -> true | _ -> false);
  Alcotest.(check bool) "changed conversation recorded no attempt" false (Sys.file_exists state);
  observed := Some (thread, rollout);
  Alcotest.(check bool) "idle queue acceptance is submitted, never received" true
    (match (send ()).delivery with Client_signal.Submitted {accepted = true; _} -> true | _ -> false);
  let entries = Yojson.Safe.from_file state |> Yojson.Safe.Util.member "entries" |> Yojson.Safe.Util.to_assoc in
  Alcotest.(check (list string)) "original pending notification owns the one attempt"
    [Hex32.to_string req.notification_id] (List.map fst entries)

let () =
  Alcotest.run "client delivery" [
    ("Claude fallback", [
      Alcotest.test_case "unavailable native falls back" `Quick claude_unavailable_falls_back;
      Alcotest.test_case "busy does not fall back" `Quick claude_busy_does_not_call_host;
      Alcotest.test_case "uncertainty is not replayed" `Quick uncertain_host_result_is_not_replayed;
    ]);
    ("Pi state", [
      Alcotest.test_case "stream and notifier share state" `Quick pi_stream_and_notice_share_state;
    ]);
    ("Target readiness", [
      Alcotest.test_case "backend readiness distinctions" `Quick target_readiness_is_backend_owned;
      Alcotest.test_case "refused Codex account" `Quick refused_codex_account_is_not_waiting;
      Alcotest.test_case "Codex observation and final guards" `Quick codex_observation_keeps_account_and_idle_guards;
    ]);
  ]
