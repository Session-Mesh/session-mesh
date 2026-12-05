(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The selection and removal rules of Vibe_sweeper, on real directories under
   a private temporary one (agentmcp.purge_vibe_hooks and remove_vibe_hooks_dir
   are the oracle: tests/vibe-sweeper-differential.test.ts replays these
   scenarios against them). *)

let counter = ref 0

let fresh () =
  incr counter;
  let d =
    Filename.concat
      (Filename.get_temp_dir_name ())
      (Printf.sprintf "vsweep-%d-%d-%d" (Unix.getpid ()) !counter
         (int_of_float (Unix.gettimeofday () *. 1000.) mod 100000))
  in
  Unix.mkdir d 0o700;
  d

let rec wipe path =
  match Unix.LargeFile.lstat path with
  | exception Unix.Unix_error _ -> ()
  | { st_kind = Unix.S_DIR; _ } ->
      (try Unix.chmod path 0o700 with Unix.Unix_error _ -> ());
      Array.iter (fun n -> wipe (Filename.concat path n)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path

let with_conf f =
  let conf = fresh () in
  Fun.protect ~finally:(fun () -> wipe conf) (fun () -> f conf)

let root conf = Filename.concat conf Vibe_sweeper.dirname
let ( / ) = Filename.concat

let write path data =
  let oc = open_out path in
  output_string oc data;
  close_out oc

(* a launch directory as Vibe_hooks makes it: read-only, holding .vibe/hooks.toml *)
let launch conf id =
  (try Unix.mkdir (root conf) 0o700 with Unix.Unix_error (EEXIST, _, _) -> ());
  let d = root conf / id in
  Unix.mkdir d 0o700;
  Unix.mkdir (d / ".vibe") 0o700;
  write (d / ".vibe" / "hooks.toml") "x";
  Unix.chmod (d / ".vibe" / "hooks.toml") 0o400;
  Unix.chmod (d / ".vibe") 0o500;
  Unix.chmod d 0o500;
  d

let age path seconds =
  let t = Unix.gettimeofday () -. seconds in
  (* a link's own date is not reachable with Unix.utimes: only call on non-links *)
  Unix.utimes path t t

let exists path =
  match Unix.LargeFile.lstat path with
  | exception Unix.Unix_error _ -> false
  | _ -> true

let names conf =
  match Sys.readdir (root conf) with
  | a -> List.sort compare (Array.to_list a)
  | exception Sys_error _ -> []

let purge ?log ?remove ?(keep = []) ?(grace = 0.) conf =
  Vibe_sweeper.purge ?log ?remove ~conf_dir:conf ~keep ~grace
    ~now:(Unix.gettimeofday ()) ()

let ints = Alcotest.(int)
let strings = Alcotest.(list string)

let claimed_and_unclaimed () =
  with_conf @@ fun conf ->
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  ignore (launch conf "vibe-bbbbbbbbbbbb");
  ignore (launch conf "vibe-cccccccccccc");
  Alcotest.check ints "two removed" 2
    (purge ~keep:[ "vibe-bbbbbbbbbbbb"; "vibe-unknown" ] conf);
  Alcotest.check strings "claimed kept" [ "vibe-bbbbbbbbbbbb" ] (names conf)

let grace_keeps_young () =
  with_conf @@ fun conf ->
  let old = launch conf "vibe-oldoldoldold" in
  let young = launch conf "vibe-younyounyoun" in
  Unix.chmod old 0o700;
  age old 1000.;
  Unix.chmod old 0o500;
  ignore young;
  Alcotest.check ints "only the old" 1 (purge ~grace:300. conf);
  Alcotest.check strings "young kept" [ "vibe-younyounyoun" ] (names conf);
  (* exactly at the grace: Python's [age < grace] keeps strictly younger only *)
  Alcotest.check ints "grace 0 removes" 1 (purge ~grace:0. conf)

let claimed_old_is_kept () =
  with_conf @@ fun conf ->
  let d = launch conf "vibe-claimclaimcl" in
  Unix.chmod d 0o700;
  age d 100000.;
  Unix.chmod d 0o500;
  Alcotest.check ints "claimed" 0
    (purge ~keep:[ "vibe-claimclaimcl" ] ~grace:300. conf);
  Alcotest.check strings "kept" [ "vibe-claimclaimcl" ] (names conf)

(* a target that must survive: a read-only directory with a file *)
let outside conf =
  let o = conf / "outside" in
  Unix.mkdir o 0o700;
  Unix.mkdir (o / "keep") 0o700;
  write (o / "keep" / "file") "x";
  Unix.chmod (o / "keep") 0o500;
  o

let mode path = (Unix.LargeFile.lstat path).st_perm

let symlink_entry_not_followed () =
  with_conf @@ fun conf ->
  let o = outside conf in
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  Unix.symlink o (root conf / "vibe-link");
  Unix.symlink (o / "keep" / "file") (root conf / "vibe-filelink");
  Alcotest.check ints "all three" 3 (purge conf);
  Alcotest.check strings "root empty" [] (names conf);
  Alcotest.(check bool) "target file kept" true (exists (o / "keep" / "file"));
  Alcotest.check ints "target mode untouched" 0o500 (mode (o / "keep"))

let symlink_inside_not_entered () =
  with_conf @@ fun conf ->
  let o = outside conf in
  let d = launch conf "vibe-withlinkwith" in
  Unix.chmod d 0o700;
  Unix.symlink o (d / "link");
  Unix.symlink (o / "keep" / "file") (d / "filelink");
  Unix.chmod d 0o500;
  Alcotest.check ints "removed" 1 (purge conf);
  Alcotest.(check bool) "outside kept" true (exists (o / "keep" / "file"));
  Alcotest.check ints "outside mode" 0o500 (mode (o / "keep"));
  Alcotest.check ints "outside dir mode" 0o700 (mode o)

let root_symlink_refused () =
  with_conf @@ fun conf ->
  let o = conf / "elsewhere" in
  Unix.mkdir o 0o700;
  Unix.mkdir (o / "vibe-aaaaaaaaaaaa") 0o700;
  Unix.symlink o (root conf);
  let logged = ref [] in
  Alcotest.check ints "nothing" 0 (purge ~log:(fun l -> logged := l :: !logged) conf);
  Alcotest.(check bool) "target entry kept" true (exists (o / "vibe-aaaaaaaaaaaa"));
  Alcotest.(check bool) "refusal logged" true (!logged <> [])

let missing_or_not_a_directory () =
  with_conf @@ fun conf ->
  Alcotest.check ints "missing" 0 (purge conf);
  write (root conf) "file";
  Alcotest.check ints "a file" 0 (purge conf);
  Alcotest.(check bool) "file kept" true (exists (root conf))

let entry_failure_does_not_stop () =
  with_conf @@ fun conf ->
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  ignore (launch conf "vibe-bbbbbbbbbbbb");
  let logged = ref [] in
  let remove path =
    if Filename.basename path = "vibe-aaaaaaaaaaaa" then failwith "boom"
    else Vibe_sweeper.remove_tree path
  in
  Alcotest.check ints "one removed" 1
    (purge ~log:(fun l -> logged := l :: !logged) ~remove conf);
  Alcotest.check strings "failed one stays" [ "vibe-aaaaaaaaaaaa" ] (names conf);
  Alcotest.check ints "logged once" 1 (List.length !logged)

let permission_error_does_not_crash () =
  if Unix.getuid () = 0 then Alcotest.skip ()
  else
    with_conf @@ fun conf ->
    ignore (launch conf "vibe-aaaaaaaaaaaa");
    Unix.chmod (root conf) 0o500;
    let logged = ref [] in
    Fun.protect
      ~finally:(fun () -> Unix.chmod (root conf) 0o700)
      (fun () ->
        Alcotest.check ints "nothing removed" 0
          (purge ~log:(fun l -> logged := l :: !logged) conf));
    Alcotest.(check bool) "logged" true (!logged <> []);
    Alcotest.check strings "still there" [ "vibe-aaaaaaaaaaaa" ] (names conf);
    (* and the next round, once the cause is gone, removes it *)
    Alcotest.check ints "next round" 1 (purge conf)

let foreign_owner_root_is_refused () =
  (* a second user is not available: the decision is a pure function of the
     [lstat] result and the uid, tested with a uid that is not the owner's *)
  with_conf @@ fun conf ->
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  Alcotest.check ints "own root swept" 1 (purge conf);
  let s = Unix.LargeFile.lstat conf in
  let uid = Unix.getuid () in
  Alcotest.(check bool)
    "own directory" true
    (Vibe_sweeper.classify_root ~uid s = Vibe_sweeper.Sweep);
  Alcotest.(check bool)
    "directory of another user" true
    (match Vibe_sweeper.classify_root ~uid:(uid + 1) s with
    | Vibe_sweeper.Refuse _ -> true
    | _ -> false);
  write (conf / "plain") "x";
  Alcotest.(check bool)
    "a regular file is ignored" true
    (Vibe_sweeper.classify_root ~uid (Unix.LargeFile.lstat (conf / "plain"))
    = Vibe_sweeper.Ignore);
  Unix.symlink conf (conf / "lnk");
  Alcotest.(check bool)
    "a link is refused" true
    (match
       Vibe_sweeper.classify_root ~uid (Unix.LargeFile.lstat (conf / "lnk"))
     with
    | Vibe_sweeper.Refuse _ -> true
    | _ -> false)

let make_writable_checks_identity () =
  with_conf @@ fun conf ->
  let a = conf / "a" and b = conf / "b" in
  Unix.mkdir a 0o500;
  Unix.mkdir b 0o500;
  let seen_b = Unix.LargeFile.lstat b in
  (* same device, another inode: refused, and a is left as it was *)
  (match Vibe_sweeper.make_writable a seen_b with
  | () -> Alcotest.fail "a directory with another inode was accepted"
  | exception Unix.Unix_error (Unix.ENOTDIR, _, _) -> ());
  Alcotest.check ints "mode of a untouched" 0o500 (mode a);
  (* a swapped-in different directory at the same path: refused *)
  let seen_a = Unix.LargeFile.lstat a in
  Unix.rmdir a;
  Unix.mkdir a 0o500;
  (match Vibe_sweeper.make_writable a seen_a with
  | () when (Unix.LargeFile.lstat a).st_ino = seen_a.st_ino ->
      (* the filesystem reused the inode: the swap cannot be told apart *)
      ()
  | () -> Alcotest.fail "a swapped directory was accepted"
  | exception Unix.Unix_error (Unix.ENOTDIR, _, _) -> ());
  (* the same directory: accepted *)
  Vibe_sweeper.make_writable b seen_b;
  Alcotest.check ints "mode of b" 0o700 (mode b)

let non_directory_root_is_silent () =
  with_conf @@ fun conf ->
  write (root conf) "file";
  let logged = ref [] in
  Alcotest.check ints "a file" 0 (purge ~log:(fun l -> logged := l :: !logged) conf);
  Alcotest.check strings "nothing logged" [] !logged

let contains s sub =
  let n = String.length sub in
  let rec go i =
    i + n <= String.length s && (String.sub s i n = sub || go (i + 1))
  in
  go 0

let log_once_and_escaped () =
  with_conf @@ fun conf ->
  Unix.mkdir (root conf) 0o700;
  Unix.mkdir (root conf / "bad\nforged line") 0o700;
  let lines = ref [] in
  let log = Vibe_sweeper.once (fun l -> lines := l :: !lines) in
  let remove _ = failwith "boom\nwith newline" in
  for _ = 1 to 3 do
    ignore (purge ~log ~remove conf)
  done;
  Alcotest.check ints "three rounds, one line" 1 (List.length !lines);
  Alcotest.(check bool)
    "no raw newline" false
    (String.contains (List.hd !lines) '\n');
  Alcotest.(check bool)
    "name escaped" true
    (contains (List.hd !lines) "bad\\nforged line");
  (* a distinct reason is a distinct line *)
  log "another";
  Alcotest.check ints "distinct line logged" 2 (List.length !lines)

let failing_logger_is_harmless () =
  with_conf @@ fun conf ->
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  let log _ = raise (Sys_error "Broken pipe") in
  let remove _ = failwith "boom" in
  Alcotest.check ints "round completes" 0 (purge ~log ~remove conf);
  Vibe_sweeper.once log "x";
  let sleeps = ref 0 in
  let d =
    {
      Vibe_sweeper.list = (fun () -> failwith "deep");
      purge = (fun ~keep:_ -> 0);
      sleep = (fun _ -> incr sleeps; if !sleeps >= 2 then raise Exit);
      log;
    }
  in
  match Vibe_sweeper.run d with _ -> () | exception Exit -> ()

(* fatal errors of the sweep itself end the loop; ordinary failures retry *)
let sweep_fatal_propagates () =
  let attempt name e =
    let sleeps = ref 0 in
    let d =
      {
        Vibe_sweeper.list = (fun () -> raise e);
        purge = (fun ~keep:_ -> raise e);
        sleep = (fun _ -> incr sleeps; if !sleeps >= 3 then raise Exit);
        log = ignore;
      }
    in
    (match Vibe_sweeper.run d with
    | _ -> ()
    | exception x when x == e -> ());
    Alcotest.check ints (name ^ " not retried") 0 !sleeps
  in
  attempt "Out_of_memory in list" Out_of_memory;
  attempt "Stack_overflow in list" Stack_overflow;
  let sleeps = ref 0 in
  let d =
    {
      Vibe_sweeper.list = (fun () -> Some (`List []));
      purge = (fun ~keep:_ -> raise Stack_overflow);
      sleep = (fun _ -> incr sleeps; if !sleeps >= 3 then raise Exit);
      log = ignore;
    }
  in
  (match Vibe_sweeper.run d with
  | _ -> ()
  | exception Stack_overflow -> ());
  Alcotest.check ints "Stack_overflow in purge not retried" 0 !sleeps

(* purge's refusal of a link root calls the logger directly, through [safe] *)
let refused_root_logging log =
  with_conf @@ fun conf ->
  let target = fresh () in
  Fun.protect ~finally:(fun () -> wipe target) @@ fun () ->
  Unix.symlink target (root conf);
  ignore (purge ~log conf)

let cancellation_and_fatal_propagate () =
  let raises name e =
    match refused_root_logging (fun _ -> raise e) with
    | () -> Alcotest.failf "%s was swallowed" name
    | exception x when x == e -> ()
  in
  raises "cancellation" (Eio.Cancel.Cancelled Exit);
  raises "Out_of_memory" Out_of_memory;
  raises "Stack_overflow" Stack_overflow;
  let o = Vibe_sweeper.once (fun _ -> raise Out_of_memory) in
  (match o "x" with
  | () -> Alcotest.fail "once swallowed Out_of_memory"
  | exception Out_of_memory -> ());
  let o = Vibe_sweeper.once (fun _ -> raise (Eio.Cancel.Cancelled Exit)) in
  match o "x" with
  | () -> Alcotest.fail "once swallowed the cancellation"
  | exception Eio.Cancel.Cancelled _ -> ()

let once_is_bounded () =
  let n = ref 0 in
  let log = Vibe_sweeper.once (fun _ -> incr n) in
  for i = 1 to 1024 do
    log (string_of_int i)
  done;
  log "1";
  Alcotest.check ints "1024 distinct lines, a repeat is silent" 1024 !n;
  log "new";
  log "1";
  Alcotest.check ints "past the cap the set restarts" 1026 !n

let once_marks_after_print () =
  let fail = ref true and lines = ref [] in
  let log =
    Vibe_sweeper.once (fun l ->
        if !fail then raise (Sys_error "Broken pipe");
        lines := l :: !lines)
  in
  log "x";
  Alcotest.check ints "failed print, nothing logged" 0 (List.length !lines);
  fail := false;
  log "x";
  log "x";
  Alcotest.check ints "retried once, then silent" 1 (List.length !lines)

let unix_error_text_is_escaped () =
  with_conf @@ fun conf ->
  ignore (launch conf "vibe-aaaaaaaaaaaa");
  let lines = ref [] in
  let remove _ =
    raise (Unix.Unix_error (Unix.EPERM, "unlink\nf", "a\nforged line"))
  in
  ignore (purge ~log:(fun l -> lines := l :: !lines) ~remove conf);
  Alcotest.check ints "one line" 1 (List.length !lines);
  let l = List.hd !lines in
  Alcotest.(check bool) "no raw newline" false (String.contains l '\n');
  Alcotest.(check bool) "argument escaped" true (contains l "a\\nforged line");
  Alcotest.(check bool) "function escaped" true (contains l "unlink\\nf")

let deep_tree () =
  with_conf @@ fun conf ->
  Unix.mkdir (root conf) 0o700;
  let d = root conf / "vibe-deepdeepdeep" in
  Unix.mkdir d 0o700;
  let rec dig path n =
    if n > 0 then (
      let next = path / "d" in
      Unix.mkdir next 0o700;
      dig next (n - 1))
  in
  (* the walk is iterative by construction; depth 300 keeps the deepest absolute
     path (the temporary root, about 600 bytes of "/d" and the entry names)
     under macOS PATH_MAX (1024), where a longer one fails with ENAMETOOLONG
     before purge runs. The test proves the whole tree is removed. *)
  dig d 300;
  Alcotest.check ints "removed" 1 (purge conf);
  Alcotest.check strings "gone" [] (names conf)

let remove_tree_cases () =
  with_conf @@ fun conf ->
  Vibe_sweeper.remove_tree (conf / "absent");
  let o = outside conf in
  Unix.symlink o (conf / "asdir");
  Vibe_sweeper.remove_tree (conf / "asdir");
  Alcotest.(check bool) "link gone" false (exists (conf / "asdir"));
  Alcotest.(check bool) "target kept" true (exists (o / "keep" / "file"));
  write (conf / "plain") "x";
  Vibe_sweeper.remove_tree (conf / "plain");
  Alcotest.(check bool) "file gone" false (exists (conf / "plain"))

let json s = Yojson.Safe.from_string s

let keep_rules () =
  let keep s = Vibe_sweeper.keep_of_listing (json s) in
  let sorted = Option.map (List.sort compare) in
  Alcotest.(check (option strings))
    "claims" (Some [ "a"; "b" ])
    (sorted
       (keep
          {|[{"name":"x","meta":{"vibe_hooks":"a"}},
             {"meta":{"vibe_hooks":"b","other":1}},
             {"meta":{"vibe_hooks":null}}, {"meta":{}}, {"meta":"not a dict"},
             "nor an item", 3, {"name":"y"},
             {"meta":{"vibe_hooks":7}}, {"meta":{"vibe_hooks":true}}]|}));
  Alcotest.(check (option strings)) "empty" (Some []) (keep "[]");
  Alcotest.(check (option strings)) "not an array" None (keep {|{"a":1}|});
  Alcotest.(check (option strings)) "null" None (keep "null");
  Alcotest.(check (option strings))
    "array claim: fail closed" None
    (keep {|[{"meta":{"vibe_hooks":["a"]}}, {"meta":{"vibe_hooks":"b"}}]|});
  Alcotest.(check (option strings))
    "object claim: fail closed" None
    (keep {|[{"meta":{"vibe_hooks":{}}}]|});
  Alcotest.(check (option strings))
    "a repeated key keeps the last, as json.loads" (Some [ "last" ])
    (keep {|[{"meta":{"vibe_hooks":"first","vibe_hooks":"last"}}]|})

let deps ?(list = fun () -> Some (`List [])) ?(purged = ref []) () =
  {
    Vibe_sweeper.list;
    purge =
      (fun ~keep ->
        purged := keep :: !purged;
        List.length keep);
    sleep = (fun _ -> ());
    log = ignore;
  }

let sweep_rules () =
  let purged = ref [] in
  Alcotest.check ints "no host" 0
    (Vibe_sweeper.sweep (deps ~list:(fun () -> None) ~purged ()));
  Alcotest.check ints "not a list" 0
    (Vibe_sweeper.sweep (deps ~list:(fun () -> Some (`Assoc [])) ~purged ()));
  Alcotest.check ints "fail closed" 0
    (Vibe_sweeper.sweep
       (deps
          ~list:(fun () ->
            Some (json {|[{"meta":{"vibe_hooks":["x"]}}]|}))
          ~purged ()));
  Alcotest.(check bool) "purge not reached" true (!purged = []);
  Alcotest.check ints "claims passed" 1
    (Vibe_sweeper.sweep
       (deps
          ~list:(fun () -> Some (json {|[{"meta":{"vibe_hooks":"a"}}]|}))
          ~purged ()));
  Alcotest.(check bool) "purge reached" true (!purged = [ [ "a" ] ])

let loop_survives () =
  let calls = ref 0 and sleeps = ref 0 in
  let d =
    {
      Vibe_sweeper.list =
        (fun () ->
          incr calls;
          match !calls with
          | 1 -> failwith "a deep failure"
          | 2 -> None
          | _ -> Some (`List []));
      purge = (fun ~keep:_ -> 0);
      sleep =
        (fun s ->
          Alcotest.(check (float 0.)) "every minute" 60. s;
          incr sleeps;
          if !sleeps >= 3 then raise Exit);
      log = ignore;
    }
  in
  (match Vibe_sweeper.run d with _ -> () | exception Exit -> ());
  Alcotest.check ints "three rounds, the first at once" 3 !calls

let () =
  Alcotest.run "vibe_sweeper"
    [
      ( "purge",
        [
          Alcotest.test_case "claimed and unclaimed" `Quick claimed_and_unclaimed;
          Alcotest.test_case "grace keeps a young entry" `Quick grace_keeps_young;
          Alcotest.test_case "a claimed old entry is kept" `Quick
            claimed_old_is_kept;
          Alcotest.test_case "a link entry is unlinked, never followed" `Quick
            symlink_entry_not_followed;
          Alcotest.test_case "a link inside is never entered" `Quick
            symlink_inside_not_entered;
          Alcotest.test_case "a root that is a link is refused" `Quick
            root_symlink_refused;
          Alcotest.test_case "missing root, root that is a file" `Quick
            missing_or_not_a_directory;
          Alcotest.test_case "one failing entry does not stop the others" `Quick
            entry_failure_does_not_stop;
          Alcotest.test_case "a permission error does not crash" `Quick
            permission_error_does_not_crash;
          Alcotest.test_case "own root is swept" `Quick
            foreign_owner_root_is_refused;
          Alcotest.test_case "make_writable checks the identity" `Quick
            make_writable_checks_identity;
          Alcotest.test_case "a non-directory root is silent" `Quick
            non_directory_root_is_silent;
          Alcotest.test_case "a line is logged once, escaped" `Quick
            log_once_and_escaped;
          Alcotest.test_case "a failing logger is harmless" `Quick
            failing_logger_is_harmless;
          Alcotest.test_case "cancellation and fatal errors propagate" `Quick
            cancellation_and_fatal_propagate;
          Alcotest.test_case "fatal errors of the sweep propagate" `Quick
            sweep_fatal_propagates;
          Alcotest.test_case "once is bounded" `Quick once_is_bounded;
          Alcotest.test_case "once marks after the print" `Quick
            once_marks_after_print;
          Alcotest.test_case "a Unix_error text is escaped" `Quick
            unix_error_text_is_escaped;
          Alcotest.test_case "a deep tree, no recursion" `Quick deep_tree;
          Alcotest.test_case "remove_tree cases" `Quick remove_tree_cases;
        ] );
      ( "claims",
        [
          Alcotest.test_case "keep_of_listing" `Quick keep_rules;
          Alcotest.test_case "sweep" `Quick sweep_rules;
          Alcotest.test_case "the loop survives a failing round" `Quick
            loop_survives;
        ] );
    ]
