(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* POST /api/kill/{name} and POST /api/restore/discard (Lifecycle_ends) on a
   scripted PTY host, a real state hub (the board hints, the open queue) and
   real files (the recovery snapshot, the board store, the conversation
   names): a kill forgets the one incarnation it stopped and nothing of
   another incarnation of the same name; a discard forgets the offer's board,
   hint and board opens, whatever their incarnation. The answers themselves
   are compared with server.py by tests/web-front-lifecycle-ends.test.ts. *)

type json = Yojson.Safe.t

let effects ~clock =
  let mono () = Eio.Time.now clock in
  {
    Front_state.wall = Unix.gettimeofday;
    mono;
    sleep = Eio.Time.sleep clock;
    random_bytes = (fun n -> String.make n '\001');
    host = (fun _ -> Front_state.Unreachable);
    pty = (fun _ -> Error (Pty_error.Transport Pty_error.Not_sent));
    read_host =
      (fun () -> { Front_state.raw = []; listed = false; identity = None; order = mono () });
    pi_foreground = (fun ~leader:_ ~reported:_ -> None);
    claim_conversation = (fun _ -> ());
    wake_trigger = (fun () -> ());
    log = ignore;
    https = Front_state.Https.stub;
  }

(* the PTY host: one live session s1 of [created]; kill_if answers ok *)
let host ~created ~requests : (module G7b_host.HOST) =
  let module T = struct
    let request ?timeout:_ (json : json) =
      requests := json :: !requests;
      match json with
      | `Assoc (("op", `String "list") :: _) ->
          Ok (`List [ `Assoc [ ("name", `String "s1"); ("created", `Float created); ("pid", `Int 0) ] ])
      | `Assoc (("op", `String "kill_if") :: _) -> Ok (`Assoc [ ("ok", `Bool true) ])
      | _ -> Ok (`Assoc [ ("error", `String "unexpected") ])
  end in
  (module G7b_host.Make (T))

let envelope name =
  `Assoc
    [
      ("v", `Int 0);
      ("type", `String "board.updated");
      ("source", `String name);
      ("object", `Assoc [ ("kind", `String "board"); ("id", `String name); ("version", `Int 1) ]);
      ("at", `Float 1_700_000_000.);
    ]

let write path text = Out_channel.with_open_bin path (fun oc -> Out_channel.output_string oc text)
let read path = In_channel.with_open_bin path In_channel.input_all

let entry ~cwd ?lost_at name created =
  `Assoc
    ([ ("name", `String name); ("cwd", `String cwd); ("created", `Float created); ("agent", `Null); ("cmd", `Null) ]
    @ (match lost_at with Some l -> [ ("lost_at", `Float l) ] | None -> [])
    @ [ ("org", `Assoc [ ("label", `Null); ("folder", `Null); ("rank", `Null) ]) ])

let board created =
  `Assoc
    [
      ("created", `Float created);
      ("document", `Assoc [ ("elements", `List []); ("appState", `Assoc []); ("files", `Assoc []); ("version", `Int 0) ]);
    ]

let names_of key file =
  match Yojson.Safe.from_string (read file) with
  | `Assoc fields -> (
      match List.assoc_opt key fields with
      | Some (`List entries) ->
          List.filter_map
            (function `Assoc e -> ( match List.assoc_opt "name" e with Some (`String n) -> Some n | _ -> None) | _ -> None)
            entries
          |> List.sort compare
      | Some (`Assoc boards) -> List.sort compare (List.map fst boards)
      | _ -> [])
  | _ -> []

let ok what = function
  | Ok { G7b_body.status = 200; _ } -> ()
  | Ok { G7b_body.status; _ } -> Alcotest.failf "%s: status %d" what status
  | Error e -> Alcotest.failf "%s: %s" what (G7b_error.message e)

let ends () =
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  Eio.Switch.run @@ fun sw ->
  let conf = Filename.temp_dir "lifecycle-ends-" "" in
  let snapshot = Filename.concat conf "sessions-snapshot.json" and boards = Filename.concat conf "board.json" in
  write snapshot
    (Yojson.Safe.to_string
       (`Assoc
          [
            ("version", `Int 1);
            ("host", `Null);
            ("live", `List [ entry ~cwd:conf "s1" 5.; entry ~cwd:conf "s2" 8. ]);
            ("lost", `List [ entry ~cwd:conf ~lost_at:1. "old3" 7.; entry ~cwd:conf ~lost_at:1. "old1" 9. ]);
          ]));
  write boards
    (Yojson.Safe.to_string
       (`Assoc
          [ ("version", `Int 1); ("boards", `Assoc [ ("s1", board 5.); ("old3", board 7.); ("old1", board 9.) ]) ]));
  let hub = Front_state.create (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t)) in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let described = ref [] in
  let listing =
    {
      Lifecycle_ends.hub;
      describe =
        (fun ~prune rows ->
          described := prune :: !described;
          List.map (fun r -> match r with `Assoc f -> `Assoc (f @ [ ("label", `String "Chosen") ]) | r -> r) rows);
    }
  in
  let call r = Front_state.call hub r in
  let publish name created = ignore (call (Front_state.Publish_signal (envelope name, created))) in
  let opened session identity command = ignore (call (Front_state.Open_record { session; identity; command })) in
  let signals () = List.map (fun (r : Mesh_server_state.Signal_bus.reference) -> r.id) (call Front_state.Signals) in
  let opens () = List.length (call (Front_state.Open_snapshot None)) in
  let conf_dir = Lifecycle_stores.conf_dir conf in
  let requests = ref [] in
  (* a hint and opens of another incarnation of s1 (6.): the kill of 5. keeps them *)
  publish "s1" 6.;
  opened "s1" 5. Open_queue.Board_open;
  opened "s1" 5. (Open_queue.Demo_open None);
  opened "s1" 6. Open_queue.Board_refresh;
  Alcotest.(check int) "three opens queued" 3 (opens ());
  ok "kill"
    (Lifecycle_ends.kill_on (host ~created:5. ~requests) conf_dir listing ~name:"s1" ~body:{|{"created": 5.0}|});
  Alcotest.(check (list bool)) "described with the prune" [ true ] !described;
  Alcotest.(check bool) "kill_if of the incarnation" true
    (List.exists
       (fun r -> r = `Assoc [ ("op", `String "kill_if"); ("name", `String "s1"); ("created", `Float 5.) ])
       !requests);
  Alcotest.(check (list string)) "the other incarnation's hint kept" [ "s1" ] (signals ());
  Alcotest.(check int) "the other incarnation's board refresh kept" 1 (opens ());
  Alcotest.(check (list string)) "the live entry forgotten" [ "s2" ] (names_of "live" snapshot);
  Alcotest.(check (list string)) "the board of the incarnation removed" [ "old1"; "old3" ] (names_of "boards" boards);
  let names = read (Filename.concat conf "conversation-names.json") in
  Alcotest.(check bool) "the conversation names observed" true
    (let n = String.length names and m = String.length "Chosen" in
     let rec at i = i + m <= n && (String.sub names i m = "Chosen" || at (i + 1)) in
     at 0);
  (* the hint of the incarnation the kill names goes *)
  publish "s1" 5.;
  ok "kill again" (Lifecycle_ends.kill_on (host ~created:5. ~requests) conf_dir listing ~name:"s1" ~body:{|{"created": 5}|});
  Alcotest.(check (list string)) "the incarnation's hint discarded" [] (signals ());
  (* a discard: the offer's board, hint and board opens of any incarnation; the others kept *)
  publish "old3" 7.;
  publish "old1" 9.;
  opened "old3" 7. Open_queue.Board_open;
  opened "old3" 4. (Open_queue.Demo_open None);
  Alcotest.(check int) "three opens queued" 3 (opens ());
  ok "discard" (Lifecycle_ends.discard_on (host ~created:5. ~requests) conf_dir listing ~body:{|{"names": ["old3"]}|});
  Alcotest.(check (list string)) "the offer dropped" [ "old1" ] (names_of "lost" snapshot);
  Alcotest.(check (list string)) "its board removed" [ "old1" ] (names_of "boards" boards);
  Alcotest.(check (list string)) "its hint discarded" [ "old1" ] (signals ());
  Alcotest.(check int) "its board open discarded, its demo open kept" 2 (opens ())


(* app["organisation_lock"] is the process's (App_locks), shared with the listing producer's
   _record_listing: a discard held behind it neither reads nor drops anything until it is released *)
let discard_waits_for_the_organisation_lock () =
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  Eio.Switch.run @@ fun sw ->
  let conf = Filename.temp_dir "lifecycle-ends-lock-" "" in
  let snapshot = Filename.concat conf "sessions-snapshot.json" in
  write snapshot
    (Yojson.Safe.to_string
       (`Assoc
          [
            ("version", `Int 1);
            ("host", `Null);
            ("live", `List []);
            ("lost", `List [ entry ~cwd:conf ~lost_at:1. "old3" 7.; entry ~cwd:conf ~lost_at:1. "old1" 9. ]);
          ]));
  let hub = Front_state.create (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t)) in
  Front_state.start ~sw hub;
  Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
  let listing = { Lifecycle_ends.hub; describe = (fun ~prune:_ rows -> rows) } in
  let requests = ref [] in
  Eio.Mutex.lock App_locks.organisation;
  let held = ref true in
  let release () = if !held then (held := false; Eio.Mutex.unlock App_locks.organisation) in
  let discarded =
    Fun.protect ~finally:release
      (fun () ->
        let pending =
          Eio.Fiber.fork_promise ~sw (fun () ->
              Lifecycle_ends.discard_on (host ~created:5. ~requests) (Lifecycle_stores.conf_dir conf) listing
                ~body:{|{"names": ["old3"]}|})
        in
        for _ = 1 to 100 do Eio.Fiber.yield () done;
        Eio.Time.sleep clock 0.05;
        Alcotest.(check bool) "the discard waits for the lock" false (Eio.Promise.is_resolved pending);
        Alcotest.(check (list string)) "nothing dropped while it waits" [ "old1"; "old3" ] (names_of "lost" snapshot);
        release ();
        Eio.Promise.await_exn pending)
  in
  ok "discard after the release" discarded;
  Alcotest.(check (list string)) "dropped once the lock is released" [ "old1" ] (names_of "lost" snapshot);
  Alcotest.(check bool) "the lock is free again" true (Eio.Mutex.try_lock App_locks.organisation);
  Eio.Mutex.unlock App_locks.organisation

(* A board store that is missing or fails (MESH_MESH_HISTORY_CMD naming a helper that refuses
   the frame, has no lifetime signal or crashes) does not skip the rest of a kill or a discard:
   the session's board hint and board and demo opens are forgotten, the snapshot entry or the
   offer goes, and both answer 200. The board itself stays where it was, since the store never
   took the frame. The helper answers the conversation-name operations, so that only the board
   store fails. MESH_MESH_HISTORY_CMD stays set for the rest of the process: these cases run last. *)
let board_store_failing () =
  let helper_dir = Filename.temp_dir "lifecycle-ends-helper-" "" in
  let helper body =
    let path = Filename.concat helper_dir "mesh-history" in
    write path
      (Printf.sprintf
         "#!/bin/sh\n\
          case \"$1\" in\n\
          --board-store) cat >/dev/null; %s;;\n\
          *) cat >/dev/null; echo '{\"version\":1,\"error\":\"registry_unreadable\"}';;\n\
          esac\n"
         body);
    Unix.chmod path 0o700;
    path
  in
  let cases =
    [
      ("refusing the frame (exit 64)", Some "exit 64");
      ("without lifetime signal (exit 75)", Some "exit 75");
      ("crashing", Some "kill -SEGV $$");
      ("missing", None);
    ]
  in
  List.iter
    (fun (label, body) ->
      let command =
        match body with Some b -> helper b | None -> Filename.concat helper_dir "no-such-helper"
      in
      Unix.putenv "MESH_MESH_HISTORY_CMD" command;
      Eio_main.run @@ fun env ->
      let clock = Eio.Stdenv.clock env in
      Eio.Switch.run @@ fun sw ->
      let conf = Filename.temp_dir "lifecycle-ends-failing-" "" in
      let snapshot = Filename.concat conf "sessions-snapshot.json" and boards = Filename.concat conf "board.json" in
      write snapshot
        (Yojson.Safe.to_string
           (`Assoc
              [
                ("version", `Int 1);
                ("host", `Null);
                ("live", `List [ entry ~cwd:conf "s1" 5.; entry ~cwd:conf "s2" 8. ]);
                ("lost", `List [ entry ~cwd:conf ~lost_at:1. "old3" 7.; entry ~cwd:conf ~lost_at:1. "old1" 9. ]);
              ]));
      write boards
        (Yojson.Safe.to_string
           (`Assoc [ ("version", `Int 1); ("boards", `Assoc [ ("s1", board 5.); ("old3", board 7.) ]) ]));
      let hub = Front_state.create (effects ~clock:(clock :> float Eio.Time.clock_ty Eio.Resource.t)) in
      Front_state.start ~sw hub;
      Fun.protect ~finally:(fun () -> Front_state.shutdown hub) @@ fun () ->
      let listing = { Lifecycle_ends.hub; describe = (fun ~prune:_ rows -> rows) } in
      let call r = Front_state.call hub r in
      let publish name created = ignore (call (Front_state.Publish_signal (envelope name, created))) in
      let opened session identity command = ignore (call (Front_state.Open_record { session; identity; command })) in
      let signals () =
        List.sort compare (List.map (fun (r : Mesh_server_state.Signal_bus.reference) -> r.id) (call Front_state.Signals))
      in
      let opens () = List.length (call (Front_state.Open_snapshot None)) in
      let conf_dir = Lifecycle_stores.conf_dir conf in
      let requests = ref [] in
      let what s = label ^ ": " ^ s in
      (* the kill: with no helper at all the conversation names cannot be observed either, and
         the kill is refused before anything is stopped *)
      (match body with
      | Some _ ->
          publish "s1" 5.;
          opened "s1" 5. Open_queue.Board_open;
          opened "s1" 5. (Open_queue.Demo_open None);
          ok (what "kill")
            (Lifecycle_ends.kill_on (host ~created:5. ~requests) conf_dir listing ~name:"s1" ~body:{|{"created": 5.0}|});
          Alcotest.(check (list string)) (what "the kill's hint discarded") [] (signals ());
          Alcotest.(check int) (what "the kill's opens discarded") 0 (opens ());
          Alcotest.(check (list string)) (what "the live entry forgotten") [ "s2" ] (names_of "live" snapshot)
      | None -> ());
      (* the discard *)
      publish "old3" 7.;
      publish "old1" 9.;
      opened "old3" 7. Open_queue.Board_open;
      ok (what "discard")
        (Lifecycle_ends.discard_on (host ~created:5. ~requests) conf_dir listing ~body:{|{"names": ["old3"]}|});
      Alcotest.(check (list string)) (what "the offer dropped") [ "old1" ] (names_of "lost" snapshot);
      Alcotest.(check (list string)) (what "the offer's hint discarded") [ "old1" ] (signals ());
      Alcotest.(check int) (what "the offer's board open discarded") 0 (opens ());
      Alcotest.(check (list string)) (what "the store never took the frames") [ "old3"; "s1" ] (names_of "boards" boards))
    cases

let () =
  Alcotest.run "lifecycle_ends"
    [
      ( "ends",
        [
          Alcotest.test_case "kill and discard" `Quick ends;
          Alcotest.test_case "a discard waits for the organisation lock" `Quick discard_waits_for_the_organisation_lock;
        ] );
      ( "failing board store (last: sets MESH_MESH_HISTORY_CMD)",
        [ Alcotest.test_case "kill and discard still forget the rest" `Quick board_store_failing ] );
    ]
