(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe
module P = Mesh_discover.Process_table
module A = Mesh_discover.Agents
module Transcript = Mesh_discover.Transcript

let load name = Y.from_file (Filename.concat "vectors" name)
let member k = function `Assoc l -> ( try List.assoc k l with Not_found -> `Null) | _ -> `Null
let list = function `List l -> l | _ -> failwith "list expected"
let str = function `String s -> s | _ -> failwith "string expected"
let int = function `Int n -> n | _ -> failwith "int expected"
let num = function `Int n -> float_of_int n | `Float f -> f | _ -> failwith "number expected"

let rec json_equal (a : Y.t) (b : Y.t) =
  let number = function `Int n -> Some (float_of_int n) | `Float f -> Some f | _ -> None in
  match (number a, number b) with
  | Some x, Some y -> x = y
  | _ -> (
      match (a, b) with
      | `Assoc x, `Assoc y ->
          List.length x = List.length y
          && List.for_all (fun (k, v) -> match List.assoc_opt k y with Some w -> json_equal v w | None -> false) x
      | `List x, `List y -> List.length x = List.length y && List.for_all2 json_equal x y
      | _ -> a = b)

let check_json what e a =
  if not (json_equal e a) then
    Alcotest.failf "%s differs from Python:@.expected %s@.actual   %s" what (Y.to_string e) (Y.to_string a)

let of_hex h = String.init (String.length h / 2) (fun i -> Char.chr (int_of_string ("0x" ^ String.sub h (2 * i) 2)))
let argv_of_hex j = List.map (fun h -> of_hex (str h)) (list j)

let stat_json (s : P.stat) =
  `List [ `String s.comm; `String s.state; `Int s.ppid; `Int s.pgrp; `Int s.sid; `Int s.tty_nr; `Int s.tpgid ]

let stat_of_json = function
  | `List [ `String comm; `String state; `Int ppid; `Int pgrp; `Int sid; `Int tty_nr; `Int tpgid ] ->
      { P.comm; state; ppid; pgrp; sid; tty_nr; tpgid }
  | j -> Alcotest.failf "stat %s" (Y.to_string j)

let opt f = function Some v -> f v | None -> `Null

(* ------------------------------------------------------------- tables *)

module Facts_double = struct
  let now = ref 0.
  let exists = ref `Exists
  let reply : Y.t option ref = ref None

  module Host = struct
    let request_sync _ ~timeout:_ = !reply
    let now () = !now
    let process_exists _ = !exists
    let darwin = true
  end
end

let test_procs () =
  let v = load "procs.json" in
  let input = member "input" v and result = member "result" v in
  List.iter2
    (fun h expected ->
      let actual = match P.Proc_stat.parse (of_hex (str h)) with Ok s -> stat_json s | Error _ -> `String "error" in
      check_json ("stat " ^ str h) expected actual)
    (list (member "stats" input)) (list (member "stats" result));
  List.iter2
    (fun row expected -> check_json ("row " ^ Y.to_string row) expected (opt stat_json (P.Host_rows.stat_of_row row)))
    (list (member "rows" input)) (list (member "rows" result));
  List.iter2
    (fun row expected ->
      let actual =
        match P.Host_rows.argv_of_row row with
        | Some l ->
            `List
              (List.map
                 (fun s ->
                   `String (String.concat "" (List.init (String.length s) (fun i -> Printf.sprintf "%02x" (Char.code s.[i])))))
                 l)
        | None -> `Null
      in
      check_json ("argv " ^ Y.to_string row) expected actual)
    (list (member "rows" input)) (list (member "argv" result));
  List.iter2
    (fun reply expected ->
      let s = P.Host_rows.of_reply (match reply with `Null -> None | r -> Some r) in
      let procs = List.map (fun pid -> `List [ `Int pid; stat_json (Option.get (P.find s.table pid)) ]) (P.pids s.table) in
      check_json "snapshot"
        (`Assoc
          [ ("procs", member "procs" expected); ("rows", member "rows" expected); ("answered", member "answered" expected);
            ("complete", member "complete" expected); ("known_complete", member "known_complete" expected) ])
        (`Assoc
          [ ("procs", `List procs); ("rows", `List (List.map (fun (pid, _) -> `Int pid) (List.sort compare s.rows)));
            ("answered", `Bool s.answered); ("complete", `Bool (P.known_complete s.table));
            ("known_complete", `Bool (P.known_complete s.table)) ]))
    (list (member "replies" input)) (list (member "snapshots" result));
  List.iter2
    (fun p expected ->
      let actual = match p with `String s -> opt (fun s -> `String s) (P.Host_rows.tty_of_path s) | _ -> `Null in
      check_json "tty" expected actual)
    (list (member "ttys" input)) (list (member "ttys" result));
  Alcotest.(check bool) "linux table is complete" true (P.known_complete (P.of_list []));
  let module S = P.Host_source (Facts_double.Host) in
  (* the start time: macOS only *)
  let module Linux = P.Host_source (struct
    include Facts_double.Host

    let darwin = false
  end) in
  List.iter2
    (fun v expected ->
      Facts_double.now := 100.;
      Facts_double.reply :=
        Some
          (`Assoc
            [ ( "processes",
                `List
                  [ `Assoc [ ("pid", `Int 1); ("comm", `String "x"); ("state", `String "S"); ("ppid", `Int 0); ("pgrp", `Int 1);
                             ("sid", `Int 1); ("tpgid", `Int 1); ("incarnation", v) ] ] );
              ("complete", `Bool true) ]);
      ignore (S.snapshot ());
      ignore (Linux.snapshot ());
      let darwin = `Float (S.proc_start 1) and linux = `Float (Linux.proc_start 1) in
      check_json ("start " ^ Y.to_string v) expected (`List [ darwin; linux ]))
    (list (member "starts" input)) (list (member "starts" result));
  (* read_stat outside Linux, over the host double *)
  List.iter2
    (fun case expected ->
      Facts_double.exists := (match str (member "kill" case) with "gone" -> `Gone | "denied" -> `Denied | _ -> `Exists);
      Facts_double.reply := (match member "reply" case with `Null -> None | r -> Some r);
      check_json "host stat" expected (opt stat_json (S.read_stat (int (member "pid" case)))))
    (list (member "host_stats" input)) (list (member "host_stats" result));
  (* the facts of the latest answers *)
  List.iter2
    (fun ops expected ->
      let facts = P.Facts.create () in
      List.iter2
        (fun op expected ->
          let now = num (member "now" op) in
          let actual =
            match str (member "op" op) with
            | "remember" ->
                P.Facts.remember facts ~now
                  (List.map (fun r -> (int (member "pid" r), r)) (list (member "rows" op)))
                  ~complete:(member "complete" op = `Bool true);
                `Null
            | _ -> opt Fun.id (P.Facts.fact facts ~now (int (member "pid" op)) (str (member "key" op)))
          in
          check_json "fact" expected actual)
        (list ops) (list expected))
    (list (member "facts" input)) (list (member "facts" result))

(* ------------------------------------------------------------ agents *)

let test_agents () =
  let v = load "agents.json" in
  let input = member "input" v and result = member "result" v in
  List.iter2
    (fun a expected ->
      check_json "argv" expected (opt (fun k -> `String (A.to_string k)) (A.of_argv (argv_of_hex a))))
    (list (member "argv" input)) (list (member "argv" result));
  List.iter2
    (fun case expected ->
      let procs =
        match member "procs" case with
        | `Assoc l -> List.map (fun (pid, st) -> (int_of_string pid, stat_of_json st)) l
        | _ -> []
      in
      let cmd =
        match member "cmd" case with
        | `Assoc l -> List.map (fun (pid, a) -> (int_of_string pid, argv_of_hex a)) l
        | _ -> []
      in
      let cmdline pid = Option.value (List.assoc_opt pid cmd) ~default:[] in
      let table = P.of_list procs in
      List.iter
        (fun sid ->
          let sid = int sid in
          let s = A.session_agent table ~cmdline sid in
          check_json "session_agent"
            (member (string_of_int sid) (member "sessions" expected))
            (opt (fun (pid, k) -> `List [ `Int pid; `String (A.to_string k) ]) s);
          check_json "foreground" (member (string_of_int sid) (member "fg" expected)) (`Int (A.foreground table sid)))
        (list (member "sids" case));
      List.iter
        (fun (pid, st) ->
          check_json "is_agent"
            (member (string_of_int pid) (member "is_agent" expected))
            (opt (fun k -> `String (A.to_string k)) (A.of_process st ~cmdline:(fun () -> cmdline pid))))
        procs)
    (list (member "tables" input)) (list (member "tables" result));
  List.iteri
    (fun i a ->
      let argv = argv_of_hex a in
      let at name = List.nth (list (member name result)) i in
      check_json "opencode" (at "opencode") (opt (fun s -> `String s) (A.argv_opencode_session argv));
      check_json "copilot" (at "copilot") (opt (fun s -> `String s) (A.argv_copilot_session argv));
      check_json "vibe" (at "vibe") (opt (fun s -> `String s) (A.argv_vibe_session argv)))
    (list (member "session_argv" input));
  List.iter2
    (fun s expected ->
      let s = str s in
      check_json ("ids " ^ s)
        expected
        (`Assoc [ ("uuid", `Bool (A.is_uuid s)); ("opencode", `Bool (A.is_opencode_id s)); ("agy", `Bool (A.is_agy_id s)) ]))
    (list (member "ids" input)) (list (member "ids" result));
  List.iter2
    (fun descs expected ->
      check_json "drop_duplicate_guessed_ids" expected (`List (A.drop_duplicate_guessed_ids (list descs))))
    (list (member "drops" input)) (list (member "drops" result))

(* -------------------------------------------------------- transcripts *)

let test_transcripts () =
  let v = load "transcripts.json" in
  let input = member "input" v and result = member "result" v in
  List.iter2
    (fun l expected -> check_json ("line " ^ str l) expected (opt Fun.id (Transcript.json_line (str l))))
    (list (member "lines" input)) (list (member "lines" result));
  let strings j = List.map str (list j) in
  List.iter2
    (fun case expected ->
      match member "python_error" expected with
      | `String _ ->
          (* discover.py raises TypeError on a text block whose text is not text; this port reads what it can *)
          ignore (Transcript.claude ~lines:(strings (member "lines" case)) ~mtime:(num (member "mtime" case)))
      | _ ->
          check_json "claude" expected
            (Transcript.claude ~lines:(strings (member "lines" case)) ~mtime:(num (member "mtime" case))))
    (list (member "claude" input)) (list (member "claude" result));
  List.iter2
    (fun case expected ->
      check_json "codex" expected (Transcript.codex ~lines:(strings (member "lines" case)) ~mtime:(num (member "mtime" case))))
    (list (member "codex" input)) (list (member "codex" result));
  let contents = list (member "contents" input) in
  let sopt = opt (fun s -> `String s) in
  List.iteri
    (fun i c ->
      let at name = List.nth (list (member name result)) i in
      check_json "said" (at "said") (sopt (Transcript.claude_said c));
      check_json "choices" (at "choices")
        (opt (fun l -> `List (List.map (fun s -> `String s) l)) (Transcript.claude_choices c));
      check_json "blocks" (at "blocks") (`String (Transcript.text_blocks c)))
    contents;
  List.iter2
    (function
      | `List [ kind; payload ] -> fun expected -> check_json "reply" expected (sopt (Transcript.codex_reply ~kind payload))
      | _ -> fun _ -> failwith "reply case")
    (list (member "replies" input)) (list (member "reply" result))

(* ------------------------------------------------- the PTY-host source *)

let test_host_source () =
  let module S = P.Host_source (Facts_double.Host) in
  Facts_double.now := 100.;
  Facts_double.exists := `Exists;
  let row pid = `Assoc [ ("pid", `Int pid); ("comm", `String "bash"); ("state", `String "S"); ("ppid", `Int 1); ("pgrp", `Int pid);
                          ("sid", `Int pid); ("tpgid", `Int pid); ("argv", `List [ `String "bash"; `String "-l" ]);
                          ("cwd", `String "/w"); ("stdin", `String "/dev/ttys004"); ("incarnation", `String "1700000000000000") ] in
  Facts_double.reply := Some (`Assoc [ ("processes", `List [ row 5; row 6 ]); ("complete", `Bool true) ]);
  let t = S.snapshot () in
  Alcotest.(check bool) "complete" true (S.known_complete t);
  Alcotest.(check (list string)) "argv" [ "bash"; "-l" ] (S.cmdline 5);
  Alcotest.(check (option string)) "cwd" (Some "/w") (S.cwd 6);
  Alcotest.(check (option string)) "tty" (Some "/dev/ttys004") (S.tty_of 5);
  Alcotest.(check bool) "start" true (S.proc_start 5 = 1.7e9);
  Alcotest.(check (list string)) "unknown process" [] (S.cmdline 99);
  (* a request that got no answer leaves the facts as they were; they expire after 5 s *)
  Facts_double.reply := None;
  let t = S.snapshot () in
  Alcotest.(check bool) "unanswered table is not complete" false (S.known_complete t);
  Alcotest.(check (option string)) "facts kept" (Some "/w") (S.cwd 5);
  Facts_double.now := 106.;
  Alcotest.(check (option string)) "facts expire" None (S.cwd 5)

let () =
  Alcotest.run "discover"
    [ ( "differential",
        [ Alcotest.test_case "process tables" `Quick test_procs;
          Alcotest.test_case "agent classification" `Quick test_agents;
          Alcotest.test_case "transcripts" `Quick test_transcripts ] );
      ("host", [ Alcotest.test_case "host source" `Quick test_host_source ]) ]
