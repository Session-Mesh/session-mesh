(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* tests/test_observability.py, with the effects as typed doubles; tests/observability-differential.test.ts
   runs the same scenarios against observability.py. *)

module Y = Yojson.Safe
module P = Mesh_discover.Process_table
open Mesh_observability

let pid n = match Pid.of_int n with Some p -> p | None -> failwith "pid"
let member k = function `Assoc l -> ( try List.assoc k l with Not_found -> `Null) | _ -> `Null
let ok = function Ok v -> v | Error Collector.Non_finite_metric -> Alcotest.fail "non-finite metric"
let json = Alcotest.testable (fun fmt j -> Format.pp_print_string fmt (Wire.dumps j)) ( = )

(* ------------------------------------------------------------ doubles *)

type fx = {
  mutable snapshots : int;
  mutable reads : int list;
  snapshot : unit -> P.t option;
  association : P.t -> shell:Pid.t -> (Pid.t * Agent.t) option;
  read_process : Pid.t -> Procfs.Reading.t option;
  read_start_ticks : Pid.t -> int option;
  clock_ticks : unit -> int option;
}

let table = P.of_list []

let fx ?(snapshot = fun () -> Some table) ?(association = fun _ ~shell -> if Pid.to_int shell = 101 then Some (pid 202, Agent.Codex) else None)
    ?(read_process = fun _ -> None) ?(read_start_ticks = fun _ -> Some 77) ?(clock_ticks = fun () -> Some 100) () =
  let rec self =
    {
      snapshots = 0;
      reads = [];
      snapshot = (fun () -> self.snapshots <- self.snapshots + 1; snapshot ());
      association;
      read_process = (fun p -> self.reads <- Pid.to_int p :: self.reads; read_process p);
      read_start_ticks;
      clock_ticks;
    }
  in
  self

let collector fx =
  let module E = struct
    let wall_clock () = 0.
    let monotonic () = 0.
    let snapshot = fx.snapshot
    let association = fx.association
    let read_process = fx.read_process
    let read_start_ticks = fx.read_start_ticks
    let clock_ticks = fx.clock_ticks
  end in
  Collector.create (module E)

let reading ?(sid = 101) ?(start_ticks = 77) ?(cpu_ticks = 40) ?(rss_bytes = 8192) () =
  Some { Procfs.Reading.sid; start_ticks; cpu_ticks; rss_bytes }

(* a queue of answers, the last one repeating *)
let queue items =
  let rest = ref items in
  fun () -> match !rest with x :: (_ :: _ as tl) -> rest := tl; x | [ x ] -> x | [] -> None

let active_row =
  `Assoc
    [
      ("name", `String "alpha"); ("created", `Float 100.); ("source", `String "mesh"); ("agent_type", `String "codex");
      ("lifecycle", `String "active"); ("last_observed_agent_status", `String "busy"); ("time_basis", `String "created");
      ("time", `Float 100.);
    ]

let host_row ?(pid = 101) () =
  `Assoc
    [
      ("name", `String "alpha"); ("created", `Float 100.); ("pid", `Int pid); ("cwd", `String "/private/cwd");
      ("activity", `Float 100.); ("attached", `Int 1); ("meta", `Assoc []);
    ]

let management rows = `Assoc [ ("state", `String "observed"); ("sessions", `List rows) ]

let enrich ?(raw = [ host_row () ]) ?(rows = [ active_row ]) ?(listed = true) ~now ~monotonic c =
  ok (Collector.enrich c ~now ~monotonic ~raw:(`List raw) ~management:(management rows) ~listed ())

let metrics result i = member "metrics" (List.nth (match member "sessions" result with `List l -> l | _ -> []) i)

let absent state source observed_at reason =
  `Assoc
    [ ("state", `String state); ("source", `String source); ("value", `Null); ("observed_at", observed_at); ("window", `Null);
      ("reason", `String reason) ]

let observed state source value observed_at (start, end_) =
  `Assoc
    [ ("state", `String state); ("source", `String source); ("value", value); ("observed_at", `Float observed_at);
      ("window", `Assoc [ ("start", start); ("end", end_) ]); ("reason", `Null) ]

let rss_8192 = observed "reported" "procfs-statm" (`Int 8192) 200. (`Float 200., `Float 200.)
let first_sample = absent "unknown" "procfs-stat" (`Float 200.) "first-sample"
let not_live = absent "unknown" "not-current-mesh-agent" `Null "not-live"
let tokens = absent "unavailable" "no-approved-adapter" `Null "not-collected"

(* ------------------------------------------------------------ tests *)

let test_first_sample () =
  let f = fx ~read_process:(fun _ -> reading ()) () in
  let r = enrich ~now:200. ~monotonic:20. (collector f) in
  let m = metrics r 0 in
  Alcotest.(check (list int)) "one read of the agent" [ 202 ] f.reads;
  Alcotest.check json "rss" rss_8192 (member "rss_bytes" m);
  Alcotest.check json "cpu" first_sample (member "cpu_percent" m);
  let text = Wire.dumps r in
  List.iter
    (fun secret ->
      let found =
        let n = String.length secret in
        let rec go i = i + n <= String.length text && (String.sub text i n = secret || go (i + 1)) in
        go 0
      in
      Alcotest.(check bool) ("no " ^ secret) false found)
    [ "101"; "202"; "/private/cwd" ]

let test_second_sample () =
  let readings = queue [ reading (); reading ~cpu_ticks:45 () ] in
  let c = collector (fx ~clock_ticks:(fun () -> Some 10) ~read_process:(fun _ -> readings ()) ()) in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let r = enrich ~now:210. ~monotonic:30. c in
  Alcotest.check json "derived over the interval"
    (observed "derived" "procfs-stat" (`Float 5.) 210. (`Float 20., `Float 30.))
    (member "cpu_percent" (metrics r 0))

let test_zero_cpu () =
  let c = collector (fx ~clock_ticks:(fun () -> Some 10) ~read_process:(fun _ -> reading ()) ()) in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let cpu = member "cpu_percent" (metrics (enrich ~now:210. ~monotonic:30. c) 0) in
  Alcotest.check json "a numeric zero" (observed "derived" "procfs-stat" (`Float 0.) 210. (`Float 20., `Float 30.)) cpu

let test_refresh_inside_cadence () =
  let f = fx ~read_process:(fun _ -> reading ()) () in
  let c = collector f in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let r = enrich ~now:201. ~monotonic:21. c in
  Alcotest.(check (list int)) "one read" [ 202 ] f.reads;
  Alcotest.(check int) "first pair, then one cache witness view" 3 f.snapshots;
  Alcotest.check json "the cached sample" rss_8192 (member "rss_bytes" (metrics r 0))

let test_non_live_rows () =
  let f = fx ~snapshot:(fun () -> Alcotest.fail "no discovery") ~read_process:(fun _ -> Alcotest.fail "no procfs") () in
  let row name source lifecycle created time =
    `Assoc
      [ ("name", name); ("created", created); ("source", `String source); ("agent_type", `String "codex");
        ("lifecycle", `String lifecycle); ("time", time) ]
  in
  let rows =
    [ row `Null "external" "active" `Null `Null; row (`String "stopped") "observed-stop" "stopped-observed" (`Float 10.) (`Float 20.);
      row (`String "lost") "restart-recovery" "lost-recovery" (`Float 10.) (`Float 20.) ]
  in
  let r = enrich ~raw:[] ~rows ~now:30. ~monotonic:30. (collector f) in
  List.iteri
    (fun i _ ->
      let m = metrics r i in
      Alcotest.check json "rss" not_live (member "rss_bytes" m);
      Alcotest.check json "cpu" not_live (member "cpu_percent" m);
      Alcotest.check json "tokens" tokens (member "tokens" m))
    rows

let test_unlisted_host () =
  let f = fx ~snapshot:(fun () -> Alcotest.fail "no discovery") () in
  let r =
    ok
      (Collector.enrich (collector f) ~now:200. ~monotonic:20. ~raw:(`List [ host_row () ])
         ~management:(`Assoc [ ("state", `String "unavailable"); ("sessions", `List [ active_row ]) ])
         ~listed:false ())
  in
  Alcotest.check json "state" (`String "unavailable") (member "state" (member "observability" r));
  Alcotest.check json "not live" not_live (member "rss_bytes" (metrics r 0))

let test_changed_association () =
  let found = queue [ Some (pid 202, Agent.Codex); Some (pid 303, Agent.Codex) ] in
  let f = fx ~association:(fun _ ~shell:_ -> found ()) ~read_process:(fun _ -> reading ()) () in
  let m = metrics (enrich ~now:200. ~monotonic:20. (collector f)) 0 in
  let changed = absent "unknown" "not-recognized-agent" (`Float 200.) "association-changed" in
  Alcotest.check json "rss" changed (member "rss_bytes" m);
  Alcotest.check json "cpu" changed (member "cpu_percent" m)

let test_shell_replacement () =
  let association _ ~shell = match Pid.to_int shell with 101 -> Some (pid 202, Agent.Codex) | 102 -> Some (pid 303, Agent.Codex) | _ -> None in
  let read_process p =
    match Pid.to_int p with
    | 202 -> reading ()
    | _ -> reading ~sid:102 ~start_ticks:88 ~cpu_ticks:4 ~rss_bytes:4096 ()
  in
  let read_start_ticks p = Some (match Pid.to_int p with 101 -> 55 | 102 -> 66 | 202 -> 77 | _ -> 88) in
  let f = fx ~association ~read_process ~read_start_ticks () in
  let c = collector f in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let moved = [ host_row ~pid:102 () ] in
  let changed = metrics (enrich ~raw:moved ~now:201. ~monotonic:21. c) 0 in
  Alcotest.check json "unknown first" (absent "unknown" "not-recognized-agent" (`Float 201.) "association-changed") (member "rss_bytes" changed);
  let m = metrics (enrich ~raw:moved ~now:202. ~monotonic:22. c) 0 in
  Alcotest.(check (list int)) "both agents read" [ 303; 202 ] f.reads;
  Alcotest.check json "then the new process" (observed "reported" "procfs-statm" (`Int 4096) 202. (`Float 202., `Float 202.)) (member "rss_bytes" m);
  Alcotest.check json "with a fresh baseline" (absent "unknown" "procfs-stat" (`Float 202.) "first-sample") (member "cpu_percent" m)

let test_start_tick_reuse () =
  let readings = queue [ reading (); reading ~start_ticks:78 ~cpu_ticks:4 ~rss_bytes:4096 () ] in
  let ticks = queue (List.map Option.some [ 11; 77; 11; 77; 11; 78; 11; 78; 11; 78 ]) in
  let f = fx ~read_process:(fun _ -> readings ()) ~read_start_ticks:(fun _ -> ticks ()) () in
  let c = collector f in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let changed = metrics (enrich ~now:201. ~monotonic:21. c) 0 in
  Alcotest.check json "a new start tick is unknown first" (absent "unknown" "not-recognized-agent" (`Float 201.) "association-changed") (member "rss_bytes" changed);
  let m = metrics (enrich ~now:202. ~monotonic:22. c) 0 in
  Alcotest.check json "then reported" (observed "reported" "procfs-statm" (`Int 4096) 202. (`Float 202., `Float 202.)) (member "rss_bytes" m)

let test_post_read_start_tick () =
  let ticks = queue (List.map Option.some [ 11; 77; 11; 78 ]) in
  let f = fx ~read_process:(fun _ -> reading ()) ~read_start_ticks:(fun _ -> ticks ()) () in
  let m = metrics (enrich ~now:200. ~monotonic:20. (collector f)) 0 in
  let changed = absent "unknown" "not-recognized-agent" (`Float 200.) "association-changed" in
  Alcotest.check json "rss" changed (member "rss_bytes" m);
  Alcotest.check json "cpu" changed (member "cpu_percent" m)

let test_comm_only_association () =
  let st comm ppid = { P.comm; state = "S"; ppid; pgrp = 101; sid = 101; tty_nr = 0; tpgid = 101 } in
  let processes = P.of_list [ (101, st "bash" 1); (202, st "codex" 101); (303, st "node" 101) ] in
  let f = fx ~snapshot:(fun () -> Some processes) ~association:(Session_agent.make ()) ~read_process:(fun _ -> reading ()) () in
  let m = metrics (enrich ~now:200. ~monotonic:20. (collector f)) 0 in
  Alcotest.check json "rss" rss_8192 (member "rss_bytes" m);
  Alcotest.check json "cpu" first_sample (member "cpu_percent" m)

let test_session_agent_rules () =
  let st ?(pgrp = 101) ?(sid = 101) ?(tpgid = 101) comm ppid = { P.comm; state = "S"; ppid; pgrp; sid; tty_nr = 0; tpgid } in
  let found rows = Option.map (fun (p, a) -> (Pid.to_int p, Agent.to_string a)) (Session_agent.find (P.of_list rows) ~shell:(pid 101)) in
  let check name expected rows = Alcotest.(check (option (pair int string))) name expected (found rows) in
  check "the foreground group first" (Some (203, "codex"))
    [ (101, st ~tpgid:500 "bash" 1); (202, st ~tpgid:500 "codex" 101); (203, st ~pgrp:500 ~tpgid:500 "codex" 101) ];
  check "the lowest pid otherwise" (Some (202, "codex")) [ (101, st "bash" 1); (203, st "codex" 101); (202, st "codex" 101) ];
  check "a helper of an agent is not outermost" (Some (202, "claude")) [ (101, st "bash" 1); (202, st "claude" 101); (203, st "codex" 202) ];
  check "the shell must lead its session" None [ (101, st ~sid:7 "bash" 1); (202, st "codex" 101) ];
  check "the shell may itself be the agent" (Some (101, "codex")) [ (101, st "codex" 1) ];
  check "another session's agents are not found" None [ (101, st "bash" 1); (202, st ~sid:202 "codex" 101) ];
  check "no process, no agent" None []

let test_procfs_failure_and_replacement () =
  let m = metrics (enrich ~now:200. ~monotonic:20. (collector (fx ~read_process:(fun _ -> None) ()))) 0 in
  Alcotest.check json "rss" (absent "unavailable" "procfs-statm" (`Float 200.) "procfs-unavailable") (member "rss_bytes" m);
  Alcotest.check json "cpu" (absent "unavailable" "procfs-stat" (`Float 200.) "procfs-unavailable") (member "cpu_percent" m);
  let ticks = queue (List.map Option.some [ 11; 77; 11; 77; 11; 78 ]) in
  let readings = queue [ reading () ] in
  let c = collector (fx ~read_process:(fun _ -> readings ()) ~read_start_ticks:(fun _ -> ticks ()) ()) in
  ignore (enrich ~now:200. ~monotonic:20. c);
  let m = metrics (enrich ~now:210. ~monotonic:30. c) 0 in
  Alcotest.check json "a replaced process has no baseline"
    (absent "unknown" "not-recognized-agent" (`Float 210.) "association-changed")
    (member "cpu_percent" m)

let test_closed_projection () =
  let host =
    `Assoc
      [ ("name", `String "alpha"); ("created", `Float 100.); ("pid", `Int 101);
        ("meta", `Assoc [ ("argv", `String "private argv"); ("prompt", `String "private prompt"); ("token", `String "private credential") ]) ]
  in
  let f = fx ~read_process:(fun _ -> reading ~start_ticks:222222 ()) ~read_start_ticks:(fun p -> Some (if Pid.to_int p = 101 then 111111 else 222222)) () in
  let text = Wire.dumps (enrich ~raw:[ host ] ~now:200. ~monotonic:20. (collector f)) in
  let contains secret =
    let n = String.length secret in
    let rec go i = i + n <= String.length text && (String.sub text i n = secret || go (i + 1)) in
    go 0
  in
  List.iter (fun s -> Alcotest.(check bool) ("no " ^ s) false (contains s))
    [ "private argv"; "private prompt"; "private credential"; "111111"; "222222" ]

let test_sampling_cap () =
  let rows = List.init 201 (fun i -> `Assoc [ ("name", `String (Printf.sprintf "s%03d" i)); ("created", `Float (float_of_int i)); ("source", `String "mesh");
    ("agent_type", `String "codex"); ("lifecycle", `String "active"); ("time", `Float (float_of_int i)) ]) in
  let raw = List.init 201 (fun i -> `Assoc [ ("name", `String (Printf.sprintf "s%03d" i)); ("created", `Float (float_of_int i)); ("pid", `Int (1000 + i)) ]) in
  let f =
    fx ~snapshot:(fun () -> Some table)
      ~association:(fun _ ~shell -> Some (pid (Pid.to_int shell + 10000), Agent.Codex))
      ~read_process:(fun p -> let n = Pid.to_int p in reading ~sid:(n - 10000) ~start_ticks:n ~cpu_ticks:1 ~rss_bytes:4096 ())
      ~read_start_ticks:(fun p -> Some (Pid.to_int p)) ()
  in
  let r = enrich ~raw ~rows ~now:300. ~monotonic:30. (collector f) in
  Alcotest.(check int) "reads" Collector.max_tracked_identities (List.length f.reads);
  Alcotest.(check int) "snapshots" 2 f.snapshots;
  Alcotest.check json "overflow is explicit" (absent "unknown" "not-current-mesh-agent" (`Float 300.) "sampling-capacity")
    (member "rss_bytes" (metrics r 200))

let test_row_shapes () =
  (* a row that is not an object becomes {"metrics": ...}; an existing metrics member is replaced in place *)
  let c = collector (fx ()) in
  let r = enrich ~rows:[ `String "row"; `Assoc [ ("metrics", `Int 1); ("z", `Int 2) ] ] ~now:1. ~monotonic:1. c in
  match member "sessions" r with
  | `List [ `Assoc [ ("metrics", _) ]; `Assoc [ ("metrics", `Assoc _); ("z", `Int 2) ] ] -> ()
  | other -> Alcotest.failf "unexpected rows %s" (Wire.dumps other)

let test_non_finite_duration () =
  let row = `Assoc [ ("name", `String "d"); ("created", `Float (-1e308)); ("source", `String "observed-stop"); ("lifecycle", `String "stopped"); ("time", `Float 1e308) ] in
  match Collector.enrich (collector (fx ())) ~now:1. ~monotonic:1. ~raw:(`List []) ~management:(management [ row ]) ~listed:true () with
  | Error Collector.Non_finite_metric -> ()
  | Ok _ -> Alcotest.fail "Python raises ValueError here"

let test_integer_durations () =
  let row = `Assoc [ ("name", `String "d"); ("created", `Int 10); ("source", `String "observed-stop"); ("lifecycle", `String "stopped"); ("time", `Int 20) ] in
  let r = ok (Collector.enrich (collector (fx ())) ~now:1. ~monotonic:1. ~raw:(`List []) ~management:(management [ row ]) ~listed:true ()) in
  Alcotest.check json "ints stay ints" (observed "derived" "management-lifecycle" (`Int 10) 20. (`Int 10, `Int 20) |> fun j -> match j with
    | `Assoc l -> `Assoc (List.map (fun (k, v) -> if k = "observed_at" then (k, `Int 20) else (k, v)) l) | j -> j)
    (member "observed_duration_seconds" (metrics r 0))

(* ------------------------------------------------------------ Num, Pytext, Procfs *)

let test_num () =
  let n j = match Num.of_json j with Some n -> n | None -> Alcotest.fail "number" in
  Alcotest.(check bool) "1 == 1.0" true (Num.equal (n (`Int 1)) (n (`Float 1.)));
  Alcotest.(check bool) "exact beyond 2^53" true (Num.compare (n (`Int ((1 lsl 53) + 1))) (n (`Float (float_of_int (1 lsl 53)))) > 0);
  Alcotest.(check bool) "no NaN" true (Num.of_json (`Float nan) = None);
  Alcotest.(check bool) "no infinity" true (Num.of_json (`Float infinity) = None);
  Alcotest.(check bool) "no boolean" true (Num.of_json (`Bool true) = None);
  Alcotest.(check bool) "no intlit" true (Num.of_json (`Intlit "123456789012345678901234567890") = None);
  Alcotest.(check bool) "no integer of 62 bits" true (Num.of_json (`Int (1 lsl 61)) = None);
  Alcotest.(check bool) "an overflowing difference is None" true (Num.sub (n (`Float 1e308)) (n (`Float (-1e308))) = None)

let chars s = Array.of_list (Uutf.String.fold_utf_8 (fun acc _ -> function `Uchar u -> u :: acc | `Malformed _ -> acc) [] s |> List.rev)

let test_pytext () =
  let int s = Pytext.int_of (chars s) in
  let check name expected s = Alcotest.(check (option int)) name expected (int s) in
  check "plain" (Some 42) "42";
  check "sign" (Some (-42)) "-42";
  check "plus" (Some 42) "+42";
  check "underscore" (Some 1000) "1_000";
  check "double underscore" None "1__0";
  check "leading underscore" None "_1";
  check "trailing underscore" None "1_";
  check "empty" None "";
  check "sign alone" None "-";
  check "arabic-indic" (Some 101) "\xd9\xa1\xd9\xa0\xd9\xa1";
  check "fullwidth" (Some 77) "\xef\xbc\x97\xef\xbc\x97";
  check "superscript is not a decimal" None "\xc2\xb2";
  check "bounded" None "2305843009213693952";
  check "just under the bound" (Some 2305843009213693951) "2305843009213693951";
  check "4300 digits" (Some 5) (String.make 4299 '0' ^ "5");
  check "4301 digits" None (String.make 4300 '0' ^ "5");
  let words s = List.length (Pytext.split (chars s)) in
  Alcotest.(check int) "no-break space separates" 2 (words "a\xc2\xa0b");
  Alcotest.(check int) "file separator separates" 2 (words "a\x1cb");
  Alcotest.(check int) "zero-width space does not" 1 (words "a\xe2\x80\x8bb");
  Alcotest.(check bool) "invalid UTF-8" true (Pytext.decode_file "\xff" = None);
  let decoded s = match Pytext.decode_file s with Some a -> Array.length a | None -> -1 in
  Alcotest.(check int) "crlf is one newline" 3 (decoded "a\r\nb");
  Alcotest.(check int) "lone cr is one newline" 3 (decoded "a\rb")

module Fake_fs (C : sig
  val files : (string * string) list
  val linux : bool
  val page : int option
end) = struct
  let linux = C.linux
  let page_size () = C.page
  let read_file path = List.assoc_opt path C.files
end

let stat_text ?(sid = 101) ?(utime = 30) ?(stime = 10) ?(start = 77) () =
  Printf.sprintf "101 (codex) S 1 101 %d 0 101 4194304 100 0 0 0 %d %d 0 0 20 0 1 0 %d 1000\n" sid utime stime start

let test_procfs () =
  let module R = Procfs.Make (Fake_fs (struct
    let files = [ ("/proc/101/stat", stat_text ()); ("/proc/101/statm", "100 2 1 0\n") ]
    let linux = true
    let page = Some 4096
  end)) in
  (match R.read_process (pid 101) with
  | Some r ->
      Alcotest.(check (list int)) "the scalars" [ 101; 77; 40; 8192 ] [ r.sid; r.start_ticks; r.cpu_ticks; r.rss_bytes ]
  | None -> Alcotest.fail "readable");
  Alcotest.(check (option int)) "start ticks" (Some 77) (Option.map Procfs.Start_ticks.to_int (R.read_start_ticks (pid 101)));
  Alcotest.(check bool) "a process that is gone" true (R.read_process (pid 102) = None && R.read_start_ticks (pid 102) = None);
  let module Mac = Procfs.Make (Fake_fs (struct
    let files = [ ("/proc/101/stat", stat_text ()); ("/proc/101/statm", "100 2\n") ]
    let linux = false
    let page = Some 4096
  end)) in
  Alcotest.(check bool) "no procfs outside Linux" true (Mac.read_process (pid 101) = None && Mac.read_start_ticks (pid 101) = None);
  (* the incarnation changes between the two reads of stat: a PID reused during the read *)
  let reads = ref 0 in
  let module Racing = Procfs.Make (struct
    let linux = true
    let page_size () = Some 4096
    let read_file path =
      if path = "/proc/101/stat" then (incr reads; Some (stat_text ~start:(if !reads = 1 then 77 else 78) ()))
      else Some "1 2"
  end) in
  Alcotest.(check bool) "a reused pid is refused" true (Racing.read_process (pid 101) = None);
  reads := 0;
  let module Session_changed = Procfs.Make (struct
    let linux = true
    let page_size () = Some 4096
    let read_file path =
      if path = "/proc/101/stat" then (incr reads; Some (stat_text ~sid:(if !reads = 1 then 101 else 7) ())) else Some "1 2"
  end) in
  Alcotest.(check bool) "a changed session is refused" true (Session_changed.read_process (pid 101) = None);
  let module No_page = Procfs.Make (struct
    let linux = true
    let page_size () = None
    let read_file path = if path = "/proc/101/stat" then Some (stat_text ()) else Some "1 2"
  end) in
  Alcotest.(check bool) "no page size, no reading" true (No_page.read_process (pid 101) = None)

let test_parse_stat () =
  let parse s = Procfs.parse_stat (chars s) in
  Alcotest.(check (option (triple int int int))) "the fields" (Some (101, 40, 77)) (parse (stat_text ()));
  Alcotest.(check (option (triple int int int))) "the last parenthesis ends the name" (Some (5, 7, 9))
    (parse "1 (a) b (c) S 1 2 5 0 101 4194304 100 0 0 0 3 4 0 0 20 0 1 0 9 1");
  Alcotest.(check (option (triple int int int))) "too short" None (parse "1 (a) S 1 2");
  Alcotest.(check (option (triple int int int))) "no parenthesis" None (parse "1 a S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20")

let test_real () =
  (* this very process, through the machine's /proc (Linux only) *)
  if Real.linux then begin
    let self = pid (Unix.getpid ()) in
    (match Real.read_process self with
    | Some r -> Alcotest.(check bool) "a resident size" true (r.rss_bytes > 0 && r.sid > 0)
    | None -> Alcotest.fail "own process unreadable");
    Alcotest.(check bool) "start ticks" true (Real.read_start_ticks self <> None);
    Alcotest.(check bool) "clock rate" true (Real.clock_ticks () <> None && Real.page_size () <> None)
  end

let test_wire () =
  (match Wire.decode "{\"a\": 1, \"a\": 2, \"b\": NaN}" with
  | Ok (`Assoc [ ("a", `Int 2); ("b", `Float f) ]) when Float.is_nan f -> ()
  | _ -> Alcotest.fail "the last duplicate wins, NaN is read");
  Alcotest.(check bool) "comments refused" true (Result.is_error (Wire.decode "{} // x"));
  Alcotest.(check bool) "unquoted keys refused" true (Result.is_error (Wire.decode "{a: 1}"));
  Alcotest.(check string) "json.dumps" "{\"a\": [1, 2.0, \"\\u00e9\"]}" (Wire.dumps (`Assoc [ ("a", `List [ `Int 1; `Float 2.; `String "\xc3\xa9" ]) ]))

let () =
  Alcotest.run "observability"
    [
      ( "collector",
        [
          Alcotest.test_case "first sample" `Quick test_first_sample;
          Alcotest.test_case "second sample" `Quick test_second_sample;
          Alcotest.test_case "zero cpu" `Quick test_zero_cpu;
          Alcotest.test_case "refresh inside the cadence" `Quick test_refresh_inside_cadence;
          Alcotest.test_case "non-live rows" `Quick test_non_live_rows;
          Alcotest.test_case "unlisted host" `Quick test_unlisted_host;
          Alcotest.test_case "changed association" `Quick test_changed_association;
          Alcotest.test_case "shell replacement" `Quick test_shell_replacement;
          Alcotest.test_case "start tick reuse" `Quick test_start_tick_reuse;
          Alcotest.test_case "post-read start tick" `Quick test_post_read_start_tick;
          Alcotest.test_case "comm-only association" `Quick test_comm_only_association;
          Alcotest.test_case "procfs failure and replacement" `Quick test_procfs_failure_and_replacement;
          Alcotest.test_case "closed projection" `Quick test_closed_projection;
          Alcotest.test_case "sampling cap" `Quick test_sampling_cap;
          Alcotest.test_case "row shapes" `Quick test_row_shapes;
          Alcotest.test_case "non-finite duration" `Quick test_non_finite_duration;
          Alcotest.test_case "integer durations" `Quick test_integer_durations;
        ] );
      ("session agent", [ Alcotest.test_case "rules" `Quick test_session_agent_rules ]);
      ( "library",
        [
          Alcotest.test_case "num" `Quick test_num;
          Alcotest.test_case "pytext" `Quick test_pytext;
          Alcotest.test_case "parse_stat" `Quick test_parse_stat;
          Alcotest.test_case "procfs" `Quick test_procfs;
          Alcotest.test_case "real" `Quick test_real;
          Alcotest.test_case "wire" `Quick test_wire;
        ] );
    ]
