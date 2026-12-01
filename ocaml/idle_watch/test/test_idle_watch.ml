(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The idle watcher against doubles of the clock, the listing and the restart:
   every branch of server.py's looks_idle, _watch_one, idle_watcher and of the
   state api_adopt keeps. *)

open Idle_watch

let pid = Pid.of_int

let agent ?status ?updated ?(apid = 900) kind =
  { agent_pid = pid apid; kind = Agent_kind.of_string kind; status; updated }

let target ?agent:a p = { pid = pid p; agent = a }

let scratch () =
  let dir = Filename.temp_dir "idle-watch" "" in
  Filename.concat (Filename.concat dir "conf") "pending.json"

let read path = In_channel.with_open_bin path In_channel.input_all

type world = {
  mutable now : float;
  logs : string list ref;
  mutable rows : (target list, string) result;
  mutable sessions_calls : int;
  mutable resumes : int list;
  mutable resume_answer : (string, resume_error) result;
}

let effects ~path w =
  {
    wall = (fun () -> w.now);
    sleep = (fun _ -> Eio.Fiber.yield ());
    sessions =
      (fun () ->
        w.sessions_calls <- w.sessions_calls + 1;
        w.rows);
    resume_target =
      (fun t ->
        w.resumes <- Pid.to_int t.pid :: w.resumes;
        w.resume_answer);
    pending_file = path;
    log = (fun l -> w.logs := l :: !(w.logs));
  }

let world () =
  {
    now = 1000.;
    logs = ref [];
    rows = Ok [];
    sessions_calls = 0;
    resumes = [];
    resume_answer = Ok "mesh-1";
  }

(* run [f] with a started owner whose loop never polls (a very long sleep) *)
let with_owner ?(loop = false) ?(pre = fun _ -> ()) f =
  Eio_main.run @@ fun _env ->
  Eio.Switch.run @@ fun sw ->
  let path = scratch () in
  pre path;
  let w = world () in
  let e = effects ~path w in
  let e =
    if loop then e
    else { e with sleep = (fun _ -> Eio.Fiber.await_cancel ()) }
  in
  let t = create e in
  start ~sw t;
  Fun.protect ~finally:(fun () -> shutdown t) (fun () -> f t w path)

let pids l = List.map Pid.to_int l

(* ---- looks_idle *)

let looks () =
  let now = 1000. in
  let check name expected a =
    Alcotest.(check bool) name expected (looks_idle ~now a)
  in
  check "claude idle" true (agent ~status:"idle" "claude");
  check "claude waiting" true (agent ~status:"waiting" "claude");
  check "claude shell" false (agent ~status:"shell" "claude");
  check "claude none" false (agent ~updated:1. "claude");
  check "codex quiet" true (agent ~updated:800. "codex");
  check "codex just quiet" false (agent ~updated:910. "codex");
  check "codex 90.5" true (agent ~updated:909.5 "codex");
  check "codex zero" false (agent ~updated:0. "codex");
  check "codex none" false (agent "codex");
  check "opencode busy" false (agent ~status:"busy" ~updated:1. "opencode");
  check "opencode no status" false (agent ~updated:1. "opencode");
  check "opencode idle quiet" true (agent ~status:"idle" ~updated:1. "opencode");
  check "opencode idle fresh" false
    (agent ~status:"idle" ~updated:999. "opencode");
  check "pi" false (agent ~status:"idle" ~updated:1. "pi");
  check "copilot" false (agent ~status:"idle" ~updated:1. "copilot");
  check "unknown" false (agent ~status:"idle" ~updated:1. "thing")

let classify () =
  let is_t = function Transient _ -> true | Lasting _ -> false in
  Alcotest.(check bool) "503" true (is_t (resume_error_of ~status:503 "x"));
  Alcotest.(check bool)
    "in progress" true
    (is_t (resume_error_of ~status:409 already_in_progress));
  Alcotest.(check bool) "409" false (is_t (resume_error_of ~status:409 "gone"))

let decode () =
  let row =
    Yojson.Safe.from_string
      {|{"pid": 7, "agent": {"pid": 8, "type": "codex", "status": null, "updated": 5}}|}
  in
  (match target_of_json row with
  | Some { pid = p; agent = Some a } ->
      Alcotest.(check int) "pid" 7 (Pid.to_int p);
      Alcotest.(check int) "agent pid" 8 (Pid.to_int a.agent_pid);
      Alcotest.(check (option (float 0.))) "updated" (Some 5.) a.updated
  | _ -> Alcotest.fail "row");
  Alcotest.(check bool)
    "bool pid" true
    (target_of_json (Yojson.Safe.from_string {|{"pid": true}|}) = None);
  match target_of_json (Yojson.Safe.from_string {|{"pid": 3, "agent": null}|}) with
  | Some { agent = None; _ } -> ()
  | _ -> Alcotest.fail "no agent"

(* ---- the adopt state *)

let adopt () =
  with_owner @@ fun t w path ->
  let refused r expected =
    match r with
    | Error e -> Alcotest.(check string) "text" (refusal_text expected) (refusal_text e)
    | Ok () -> Alcotest.fail "accepted"
  in
  refused (call t (When_idle (target 1))) No_agent;
  refused (call t (When_idle (target ~agent:(agent "pi") 1))) Pi_not_reliable;
  refused (call t (When_idle (target ~agent:(agent "copilot") 1))) Not_observable;
  Alcotest.(check bool) "nothing written" false (Sys.file_exists path);
  w.now <- 1700000000.25;
  Alcotest.(check bool)
    "accepted" true
    (call t (When_idle (target ~agent:(agent ~apid:42 "claude") 11)) = Ok ());
  w.now <- 5.;
  ignore (call t (When_idle (target ~agent:(agent ~apid:43 "codex") 12)));
  Alcotest.(check string)
    "file" {|{"11": {"since": 1700000000.25, "agent_pid": 42}, "12": {"since": 5.0, "agent_pid": 43}}|}
    (read path);
  Alcotest.(check int) "mode" 0o600 ((Unix.stat path).Unix.st_perm);
  (* a second request for 11 keeps its place *)
  ignore (call t (When_idle (target ~agent:(agent ~apid:44 "claude") 11)));
  Alcotest.(check (list int)) "order" [ 11; 12 ] (pids (call t Pending_pids));
  call t (Cancel (pid 11));
  Alcotest.(check (list int)) "cancelled" [ 12 ] (pids (call t Pending_pids));
  Sys.remove path;
  call t (Cancel (pid 99));
  Alcotest.(check bool) "cancel writes always" true (Sys.file_exists path);
  Sys.remove path;
  call t (Resumed_by_hand (pid 99));
  Alcotest.(check bool) "by hand, not pending: no write" false (Sys.file_exists path);
  call t (Resumed_by_hand (pid 12));
  Alcotest.(check string) "by hand: written" "{}" (read path);
  Alcotest.(check bool) "restart held" true (call t (Begin_restart (pid 5)));
  Alcotest.(check bool) "second refused" false (call t (Begin_restart (pid 5)));
  call t (End_restart (pid 5));
  Alcotest.(check bool) "released" true (call t (Begin_restart (pid 5)))

(* ---- _watch_one *)

let pending_with path entries =
  let dir = Filename.dirname path in
  (try Unix.mkdir dir 0o700 with Unix.Unix_error _ -> ());
  Out_channel.with_open_bin path (fun oc -> output_string oc entries)

let poll_name = function
  | Cancelled -> "cancelled"
  | Dropped -> "dropped"
  | Waiting -> "waiting"
  | Resume -> "resume"
  | Failed _ -> "failed"

let check_poll name expected p = Alcotest.(check string) name expected (poll_name p)

let watch_one () =
  with_owner
    ~pre:(fun path ->
      pending_with path
        {|{"1": {"agent_pid": 10}, "2": {"agent_pid": 20}, "3": {"agent_pid": 30.0}, "4": {"agent_pid": 40}, "5": null, "6": {"x": 1}, "7": [1], "8": {"agent_pid": 80}, " +9": {"agent_pid": 90}}|})
  @@ fun t w path ->
  Alcotest.(check (list int)) "loaded" [ 1; 2; 3; 4; 5; 6; 7; 8; 9 ] (pids (call t Pending_pids));
  w.now <- 1000.;
  let idle ap = target ~agent:(agent ~status:"idle" ~apid:ap "claude") in
  check_poll "absent" "cancelled" (call t (Poll (pid 50, None)));
  check_poll "null" "cancelled" (call t (Poll (pid 5, None)));
  Alcotest.(check bool) "null kept" true (List.mem 5 (pids (call t Pending_pids)));
  check_poll "row gone" "dropped" (call t (Poll (pid 1, None)));
  check_poll "agent changed" "dropped" (call t (Poll (pid 2, Some (idle 21 2))));
  check_poll "float pid equal: idle 1" "waiting" (call t (Poll (pid 3, Some (idle 30 3))));
  check_poll "idle 2" "resume" (call t (Poll (pid 3, Some (idle 30 3))));
  check_poll "not observable" "dropped"
    (call t (Poll (pid 4, Some (target ~agent:(agent ~apid:40 "pi") 4))));
  check_poll "no agent: not read" "dropped" (call t (Poll (pid 6, Some (target 6))));
  (match call t (Poll (pid 7, Some (idle 70 7))) with
  | Failed text -> Alcotest.(check bool) "TypeError" true (String.length text > 0)
  | p -> Alcotest.fail (poll_name p));
  ignore (call t (When_idle (target ~agent:(agent ~apid:60 "claude") 6)));
  (match call t (Poll (pid 6, Some (idle 60 6))) with
  | Waiting -> ()
  | p -> Alcotest.fail (poll_name p));
  Alcotest.(check bool) "failed logged" true
    (List.exists (fun l -> String.starts_with ~prefix:"watcher: 7 dropped after an error:" l) !(w.logs));
  (* a busy poll resets the streak *)
  let busy = target ~agent:(agent ~status:"busy" ~apid:80 "claude") 8 in
  check_poll "8 idle" "waiting" (call t (Poll (pid 8, Some (idle 80 8))));
  check_poll "8 busy" "waiting" (call t (Poll (pid 8, Some busy)));
  check_poll "8 idle again" "waiting" (call t (Poll (pid 8, Some (idle 80 8))));
  check_poll "8 resume" "resume" (call t (Poll (pid 8, Some (idle 80 8))));
  (* restart results *)
  call t (Restarted (pid 8, Error (Transient "Host down")));
  Alcotest.(check bool) "transient kept" true (List.mem 8 (pids (call t Pending_pids)));
  check_poll "streak reset" "waiting" (call t (Poll (pid 8, Some (idle 80 8))));
  call t (Restarted (pid 8, Error (Lasting "Folder not found")));
  Alcotest.(check bool) "lasting dropped" false (List.mem 8 (pids (call t Pending_pids)));
  call t (Restarted (pid 3, Ok "mesh-3"));
  call t (Restarted (pid 9, Ok "mesh-9"));
  call t (Restarted (pid 3, Ok "mesh-3b"));
  Alcotest.(check (list (pair int string)))
    "moved" [ (3, "mesh-3b"); (9, "mesh-9") ]
    (List.map (fun (p, n) -> (Pid.to_int p, n)) (call t Moved));
  Alcotest.(check (list int)) "left" [ 5; 6 ] (pids (call t Pending_pids));
  Alcotest.(check bool) "logs" true
    (List.mem "watcher: resumed 3 -> mesh-3" !(w.logs)
    && List.mem "watcher: resume 8 failed: Host down" !(w.logs));
  Alcotest.(check string) "file"
    {|{"5": null, "6": {"since": 1000.0, "agent_pid": 60}}|} (read path)

let save_fails () =
  with_owner @@ fun t _w path ->
  ignore (call t (When_idle (target ~agent:(agent "claude") 1)));
  (* the directory refuses writes: the adopt request fails (a 500) *)
  Unix.chmod (Filename.dirname path) 0o500;
  Fun.protect
    ~finally:(fun () -> Unix.chmod (Filename.dirname path) 0o700)
    (fun () ->
      match call t (When_idle (target ~agent:(agent "claude") 2)) with
      | exception (Sys_error _ | Unix.Unix_error _) -> ()
      | _ -> Alcotest.fail "the write failed silently")

(* ---- the file *)

let file () =
  let path = scratch () in
  let load text =
    pending_with path text;
    pids (List.map fst (load_pending path))
  in
  Alcotest.(check (list int)) "keys" [ 1; -2; 1000; 3 ] (load {|{" 1 ": 0, "-2": 0, "1_000": 0, "+3": 0}|});
  Alcotest.(check (list int)) "same key" [ 1; 2 ] (load {|{"1": 0, "2": 0, "01": 5}|});
  Alcotest.(check (list int)) "bad key" [] (load {|{"1": 0, "x": 0}|});
  Alcotest.(check (list int)) "1__0" [] (load {|{"1__0": 0}|});
  Alcotest.(check (list int)) "not json" [] (load "{");
  Alcotest.(check (list int)) "list" [] (load "[1]");
  Alcotest.(check (list int)) "missing" [] (pids (List.map fst (load_pending (path ^ ".none"))));
  pending_with path {|{"1": 0, "2": 0, "01": 5}|};
  Alcotest.(check string) "dump" {|{"1": 5, "2": 0}|} (dump_pending (load_pending path))

(* ---- idle_watcher *)

let loop () =
  with_owner ~loop:true @@ fun t w _path ->
  for _ = 1 to 5 do Eio.Fiber.yield () done;
  Alcotest.(check int) "nothing pending: no listing" 0 w.sessions_calls;
  w.rows <- Error "host down";
  ignore (call t (When_idle (target ~agent:(agent ~apid:70 "claude") 7)));
  for _ = 1 to 5 do Eio.Fiber.yield () done;
  Alcotest.(check bool) "error logged" true (List.mem "watcher: host down" !(w.logs));
  w.rows <- Ok [ target ~agent:(agent ~status:"idle" ~apid:70 "claude") 7 ];
  let rec wait n =
    if call t Moved = [] && n > 0 then (Eio.Fiber.yield (); wait (n - 1))
  in
  wait 1000;
  Alcotest.(check (list int)) "resumed once" [ 7 ] w.resumes;
  Alcotest.(check (list int)) "nothing pending" [] (pids (call t Pending_pids))

let lifecycle () =
  Eio_main.run @@ fun _ ->
  let t = create (effects ~path:(scratch ()) (world ())) in
  (match call t Pending_pids with
  | exception Shut_down -> ()
  | _ -> Alcotest.fail "before start");
  Eio.Switch.run @@ fun sw ->
  start ~sw t;
  shutdown t;
  shutdown t;
  match call t Pending_pids with
  | exception Shut_down -> ()
  | _ -> Alcotest.fail "after shutdown"

let () =
  Alcotest.run "idle_watch"
    [
      ( "pure",
        [
          Alcotest.test_case "looks_idle" `Quick looks;
          Alcotest.test_case "restart errors" `Quick classify;
          Alcotest.test_case "listing rows" `Quick decode;
          Alcotest.test_case "pending.json" `Quick file;
        ] );
      ( "owner",
        [
          Alcotest.test_case "adopt state" `Quick adopt;
          Alcotest.test_case "_watch_one" `Quick watch_one;
          Alcotest.test_case "a failed write" `Quick save_fails;
          Alcotest.test_case "idle_watcher" `Quick loop;
          Alcotest.test_case "lifecycle" `Quick lifecycle;
        ] );
    ]
