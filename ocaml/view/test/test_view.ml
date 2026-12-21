(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* mesh_view: the cases of tests/test_view_*.py, test_session_open_scope.py
   and test_view_fifo.py that need a change of the tree between the checks
   and the open, or a restart, which the differential test
   (tests/view-core-differential.test.ts) cannot express. Every test works
   in a fresh temporary home. *)

module P = View_path
module V = View_policy

let rec rm path =
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> ()
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      (try Unix.chmod path 0o700 with Unix.Unix_error _ -> ());
      Array.iter (fun n -> rm (Filename.concat path n)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path

let rec mkdir_p d =
  if not (Sys.file_exists d) then (
    mkdir_p (Filename.dirname d);
    Unix.mkdir d 0o755)

let write path text =
  mkdir_p (Filename.dirname path);
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let token = "test-token"
let view_key = Digestif.SHA256.(to_raw_string (hmac_string ~key:token "session-mesh/view/v2"))

let mac mode ~expiry ~scope =
  let m = match mode with V.File -> "f" | V.Directory -> "d" in
  let msg = String.concat "\000" [ "view2"; m; string_of_int expiry; scope ] in
  String.sub Digestif.SHA256.(to_hex (hmac_string ~key:view_key msg)) 0 32

let capability mode scope =
  let expiry = 2_000_000_000 in
  let expected = mac mode ~expiry ~scope in
  { V.mode; expiry; covers = (fun ~scope -> String.equal expected (mac mode ~expiry ~scope)) }

type fixture = { root : string; home : string; conf : string; clock : float ref }

let with_home f =
  let root = P.to_string (P.realpath ~cwd:"/" (Filename.temp_dir "mesh-view-" "")) in
  let home = Filename.concat root "home" in
  let conf = Filename.concat home ".config/session-mesh" in
  mkdir_p conf;
  Fun.protect ~finally:(fun () -> rm root) (fun () -> f { root; home; conf; clock = ref 1_800_000_000. })

let real_stat path =
  let st = Unix.stat path in
  (st.Unix.st_dev, st.Unix.st_ino)

let real_scan dir =
  match Sys.readdir dir with
  | names ->
      Ok
        (Array.to_list names
        |> List.map (fun n ->
               (n, match Unix.stat (Filename.concat dir n) with
                   | { Unix.st_kind = Unix.S_DIR; _ } -> true
                   | _ -> false
                   | exception Unix.Unix_error _ -> false)))
  | exception Sys_error _ -> (
      match Unix.opendir dir with
      | exception Unix.Unix_error (e, _, _) -> Error e
      | h ->
          Unix.closedir h;
          Ok [])

let configure ?(stat = real_stat) ?(scan = real_scan) ?(log = fun _ -> ()) fx =
  V.configure ~home:fx.home ~conf_dir:fx.conf
    ~env:(fun k -> if k = "XDG_DATA_HOME" then Some (Filename.concat fx.home ".local/share") else None)
    ~now:(fun () -> !(fx.clock))
    ~log ~stat ~scan ()

(* os.<stat|scandir> of exactly [entry] fails with [errno] (tests' _refuse) *)
let refusing_stat entry errno path =
  if path = entry then raise (Unix.Unix_error (errno, "stat", path)) else real_stat path

let refusing_scan entry errno dir = if dir = entry then Error errno else real_scan dir

let resolved path = P.realpath ~cwd:"/" path
let ok = function Ok x -> x | Error e -> Alcotest.failf "unexpected refusal %d" (V.status e)

let refused expected = function
  | Ok _ -> Alcotest.failf "allowed, expected %d" (V.status expected)
  | Error e ->
      Alcotest.(check int) "status" (V.status expected) (V.status e);
      Alcotest.(check (option string)) "text" (V.text expected) (V.text e)

let rest_of path = String.sub path 1 (String.length path - 1)

(* The route's checks, stopping before the open: what a swap races with. *)
let authorized t mode scope path =
  let admitted = ok (V.admit t (capability mode scope) ~rest:(rest_of path)) in
  ok (V.authorize t (ok (V.locate t admitted)))

let serve t authorized =
  match V.open_checked t authorized with
  | Ok opened ->
      Unix.close opened.V.fd;
      Ok (P.to_string opened.V.path)
  | Error e -> Error e

(* [f] in a child process that must finish within [seconds]: a check that
   would block (a FIFO opened for reading) fails instead of hanging. *)
let within_deadline ~seconds name f =
  flush_all ();
  match Unix.fork () with
  | 0 -> Unix._exit (match f () with true -> 0 | false -> 1 | exception _ -> 2)
  | pid ->
      let deadline = Unix.gettimeofday () +. seconds in
      let rec wait () =
        match Unix.waitpid [ Unix.WNOHANG ] pid with
        | 0, _ when Unix.gettimeofday () < deadline ->
            Unix.sleepf 0.01;
            wait ()
        | 0, _ ->
            Unix.kill pid Sys.sigkill;
            ignore (Unix.waitpid [] pid);
            Alcotest.failf "%s: still running after %.0f s" name seconds
        | _, Unix.WEXITED 0 -> ()
        | _, _ -> Alcotest.failf "%s: failed" name
      in
      wait ()

let doc fx = Filename.concat fx.home "proj/docs/doc.md"

let setup fx =
  write (doc fx) "doc";
  write (Filename.concat fx.home ".ssh/id_ed25519") "KEY";
  configure fx

let test_document_read fx =
  let t = setup fx in
  let path = doc fx in
  let open_doc () =
    let admitted = ok (V.admit t (capability V.File path) ~rest:(rest_of path)) in
    ok (V.open_admitted t admitted)
  in
  let check expected opened limit =
    Alcotest.(check (result string (of_pp (fun ppf `Too_large -> Format.fprintf ppf "too large"))))
      "bounded bytes" expected (V.read_bounded opened ~limit)
  in
  let with_doc f =
    let opened = open_doc () in
    Fun.protect ~finally:(fun () -> Unix.close opened.V.fd) (fun () -> f opened)
  in
  with_doc (fun opened ->
      check (Ok "doc") opened 3;
      check (Error `Too_large) opened 2;
      Unix.rename path (path ^ ".old");
      write path "new";
      check (Ok "doc") opened 3);
  with_doc (fun opened ->
      write path "grew";
      check (Error `Too_large) opened 3);
  write path "";
  with_doc (fun opened -> check (Ok "") opened 0);
  let large = String.make 65537 'x' in
  write path large;
  with_doc (fun opened -> check (Ok large) opened 65537)

let mode_of t path =
  match V.issue_scope t (resolved path) with
  | Ok (V.File, _) -> "f"
  | Ok (V.Directory, _) -> "d"
  | Error _ -> "refused"

(* ------------------------------------------------------------- swaps after the checks *)

let test_served fx =
  let t = setup fx in
  match serve t (authorized t V.Directory (Filename.dirname (doc fx)) (doc fx)) with
  | Ok path -> Alcotest.(check string) "served" (doc fx) path
  | Error e -> Alcotest.failf "refused %d" (V.status e)

let test_fifo fx =
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  Unix.unlink (doc fx);
  Unix.mkfifo (doc fx) 0o600;
  (* in a child: an open that blocks would wait for a writer forever *)
  within_deadline ~seconds:2. "FIFO" (fun () -> match serve t a with Error V.Not_found -> true | _ -> false)

let test_symlink_swap fx =
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  Unix.unlink (doc fx);
  Unix.symlink (Filename.concat fx.home ".ssh/id_ed25519") (doc fx);
  refused V.Not_found (serve t a)

let test_directory_swap fx =
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  let docs = Filename.dirname (doc fx) in
  let elsewhere = Filename.concat fx.home "elsewhere" in
  write (Filename.concat elsewhere "doc.md") "other";
  Unix.rename docs (Filename.concat fx.home "old-docs");
  Unix.symlink elsewhere docs;
  refused V.Not_found (serve t a)

let test_hard_link_swap fx =
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  Unix.unlink (doc fx);
  Unix.link (Filename.concat fx.home ".ssh/id_ed25519") (doc fx);
  refused V.Not_found (serve t a)

let test_new_key_after_checks fx =
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  let key = Filename.concat fx.home ".ssh/new_key" in
  write key "NEW";
  Unix.unlink (doc fx);
  Unix.link key (doc fx);
  refused V.Not_found (serve t a)

let test_protected_directory_renamed_in fx =
  let t = setup fx in
  write (Filename.concat fx.home ".ssh/doc.md") "KEY";
  let a = authorized t V.File (doc fx) (doc fx) in
  let docs = Filename.dirname (doc fx) in
  Unix.rename docs (Filename.concat fx.home "old-docs");
  Unix.rename (Filename.concat fx.home ".ssh") docs;
  refused V.Not_found (serve t a)

let test_name_only_directory_renamed_in fx =
  write (Filename.concat fx.home ".mozilla/doc.md") "cookies";
  let t = setup fx in
  let a = authorized t V.File (doc fx) (doc fx) in
  let docs = Filename.dirname (doc fx) in
  Unix.rename docs (Filename.concat fx.home "old-docs");
  Unix.rename (Filename.concat fx.home ".mozilla") docs;
  refused V.Not_found (serve t a)

let test_no_descriptor_leak fx =
  if V.platform = V.Linux then (
    let t = setup fx in
    let count () = Array.length (Sys.readdir "/proc/self/fd") in
    let before = count () in
    for _ = 1 to 20 do
      ignore (serve t (authorized t V.File (doc fx) (doc fx)))
    done;
    let a = authorized t V.File (doc fx) (doc fx) in
    Unix.unlink (doc fx);
    Unix.mkfifo (doc fx) 0o600;
    Alcotest.(check int) "descriptors" before (count ());
    within_deadline ~seconds:5. "FIFO descriptors" (fun () ->
        let before = count () in
        for _ = 1 to 20 do
          ignore (serve t a)
        done;
        count () = before))

let test_descriptor_is fx =
  ignore (setup fx);
  let fd = Unix.openfile (doc fx) [ Unix.O_RDONLY ] 0 in
  let named = V.descriptor_is fd (doc fx) and other = V.descriptor_is fd (doc fx ^ "x") in
  Unix.close fd;
  Alcotest.(check bool) "named" (V.platform <> V.Other) named;
  Alcotest.(check bool) "other name" false other

(* ------------------------------------------------------------- the lexical step *)

let test_lexical_step fx =
  let t = setup fx in
  let cap = capability V.Directory (Filename.dirname (doc fx)) in
  refused V.Forbidden (V.admit t cap ~rest:(rest_of (doc fx) ^ "\000"));
  (* a capability that matches the protected path: the lexical refusal alone *)
  let key = Filename.concat fx.home ".ssh/id_ed25519" in
  refused V.Forbidden (V.admit t (capability V.File key) ~rest:(rest_of key));
  refused V.Forbidden (V.admit t (capability V.File (doc fx)) ~rest:(rest_of (doc fx) ^ "x"));
  (* a missing file in scope: 404 once the capability passed, never before *)
  let missing = ok (V.admit t cap ~rest:(Filename.dirname (rest_of (doc fx)) ^ "/missing.md")) in
  refused V.Not_found (V.locate t missing)

let test_other_agents_logins fx =
  let t = setup fx in
  List.iter
    (fun rel ->
      let file = Filename.concat fx.home rel in
      mkdir_p (Filename.dirname file);
      write file "secret";
      refused V.Forbidden (V.admit t (capability V.File file) ~rest:(rest_of file)))
    [ ".vibe/.env"; ".copilot/config.json"; ".gemini/mcp-oauth-tokens.json";
      ".local/share/opencode/auth.json" ]

(* ------------------------------------------------------------- fresh identities *)

let test_rotated_key fx =
  let t = setup fx in
  let key = Filename.concat fx.home ".ssh/id_ed25519" in
  ignore (ok (V.deny_identities t));
  let replacement = Filename.concat fx.home "replacement" in
  write replacement "new";
  Unix.rename replacement key;
  let alias = Filename.concat fx.home "proj/alias.md" in
  Unix.link key alias;
  Alcotest.(check bool) "denied" true (ok (V.denied t (resolved alias)))

let test_unreadable_walked_entry fx =
  if Unix.getuid () <> 0 then (
    let t = setup fx in
    let inner = Filename.concat fx.home ".ssh/inner" in
    mkdir_p inner;
    Unix.chmod inner 0o000;
    refused V.Identity_unavailable (V.denied t (resolved (doc fx)));
    refused V.Identity_unavailable (V.view_url t mac (resolved (doc fx)));
    Unix.chmod inner 0o700)

let test_absent_entries_are_normal fx =
  let t = setup fx in
  Alcotest.(check bool) "not denied" false (ok (V.denied t (resolved (doc fx))))

(* tests/test_view_candidate_uncertainty.py, with ~/.ssh as the protected entry *)
let test_identity_uncertainty fx =
  List.iter
    (fun (boundary, errno, expect_refusal) ->
      let protected = Filename.concat fx.home ".ssh" in
      let public = Filename.concat fx.home "public" in
      let doc = Filename.concat public "doc.txt" in
      rm protected;
      rm public;
      write (Filename.concat protected "key") "synthetic protected";
      mkdir_p public;
      (* the candidate case: a hard link to the key, refused only if its
         identity can be read; the ancestor case: a public file *)
      if boundary = "candidate" && expect_refusal then Unix.link (Filename.concat protected "key") doc
      else write doc "public";
      let target = if boundary = "candidate" then doc else public in
      let t = configure ~stat:(refusing_stat target errno) fx in
      match V.denied t (resolved doc) with
      | Error V.Identity_unavailable when expect_refusal -> ()
      | Ok false when not expect_refusal -> ()
      | Ok b -> Alcotest.failf "%s: denied=%b" boundary b
      | Error e -> Alcotest.failf "%s: refusal %d" boundary (V.status e))
    [
      ("candidate", Unix.EACCES, true); ("candidate", Unix.EIO, true); ("candidate", Unix.ELOOP, true);
      ("ancestor", Unix.EACCES, true); ("ancestor", Unix.EIO, true); ("ancestor", Unix.ELOOP, true);
      ("candidate", Unix.ENOENT, false); ("candidate", Unix.ENOTDIR, false);
      ("ancestor", Unix.ENOENT, false); ("ancestor", Unix.ENOTDIR, false);
    ]

(* tests/test_view_deny_identity.py: macOS privacy protection on an entry *)
let test_name_only_entry_forbidden fx =
  List.iter
    (fun (entry, stat_fails, scan_fails) ->
      let protected = Filename.concat fx.home entry in
      let secret = Filename.concat protected "inner/secret.txt" in
      write secret "SECRET";
      write (doc fx) "notes";
      let logs = ref [] in
      let stat = if stat_fails then refusing_stat protected Unix.EPERM else real_stat in
      let scan = if scan_fails then refusing_scan protected Unix.EPERM else real_scan in
      let t = configure ~stat ~scan ~log:(fun l -> logs := l :: !logs) fx in
      (match V.denied t (resolved (doc fx)) with
      | Ok false -> ()
      | _ -> Alcotest.failf "%s: an ordinary document is refused" entry);
      (match V.denied t (resolved (doc fx)) with Ok false -> () | _ -> Alcotest.fail "again");
      (match V.denied t (resolved secret) with
      | Ok true -> ()
      | _ -> Alcotest.failf "%s: a file under it is not refused" entry);
      Alcotest.(check int) (entry ^ " logged once") (if stat_fails then 1 else 0) (List.length !logs))
    [ ("Library/Mail", true, false); ("Library/Safari", true, true); (".mozilla", false, true) ]

let test_name_only_entry_unreadable_by_permissions fx =
  write (doc fx) "notes";
  let mail = Filename.concat fx.home "Library/Mail" in
  mkdir_p mail;
  let t = configure ~stat:(refusing_stat mail Unix.EACCES) fx in
  refused V.Identity_unavailable (V.denied t (resolved (doc fx)))

let test_walked_entry_forbidden fx =
  List.iter
    (fun (entry, stat_fails) ->
      let protected = Filename.concat fx.home entry in
      mkdir_p protected;
      write (doc fx) "notes";
      let stat = if stat_fails then refusing_stat protected Unix.EPERM else real_stat in
      let t = configure ~stat ~scan:(refusing_scan protected Unix.EPERM) fx in
      refused V.Identity_unavailable (V.denied t (resolved (doc fx)));
      let t' = configure fx in
      let a = authorized t' V.File (doc fx) (doc fx) in
      refused V.Identity_unavailable (V.open_checked t a |> Result.map (fun o -> Unix.close o.V.fd)))
    [ (".ssh", false); ("Library/Keychains", false); ("Library/Keychains", true) ]

(* ------------------------------------------------------------- private temporary directory *)

let test_private_tmpdir fx =
  let parent = Filename.concat fx.root "folders" in
  let tmp = Filename.concat parent "xy/T" in
  mkdir_p tmp;
  Unix.chmod tmp 0o700;
  let roots = [ fx.home ] in
  let check name expected named =
    Alcotest.(check (option string)) name expected
      (Option.map P.to_string (V.private_tmpdir ~named ~roots ~parent ()))
  in
  check "accepted" (Some tmp) (Some tmp);
  check "through a link" (Some tmp)
    (let link = Filename.concat fx.root "link" in
     Unix.symlink parent link;
     Some (Filename.concat link "xy/T"));
  check "no answer" None None;
  check "relative" None (Some "folders/xy/T");
  check "missing" None (Some (Filename.concat parent "nope/T"));
  check "missing, then .." None (Some (Filename.concat parent "nope/../xy/T"));
  check "outside the system folder" None (Some fx.home);
  Unix.chmod tmp 0o770;
  check "group-writable" None (Some tmp);
  Unix.chmod tmp 0o702;
  check "world-writable" None (Some tmp);
  Unix.chmod tmp 0o700;
  let file = Filename.concat parent "xy/file" in
  write file "x";
  check "a file" None (Some file);
  Alcotest.(check (option string)) "around a root" None
    (Option.map P.to_string (V.private_tmpdir ~named:(Some tmp) ~roots:[ Filename.concat tmp "inner" ] ~parent ()));
  Alcotest.(check (option string)) "inside a root" None
    (Option.map P.to_string (V.private_tmpdir ~named:(Some tmp) ~roots:[ parent ] ~parent ()))

(* ------------------------------------------------------------- symbolic link loops (Python 3.12) *)

let test_loops fx =
  write (doc fx) "doc";
  Unix.symlink "loop2" (Filename.concat fx.home "loop1");
  Unix.symlink "loop1" (Filename.concat fx.home "loop2");
  let t = configure fx in
  (* a document reached through a loop is not found (404), as server.py
     answers on Python 3.13 and later, never a 500; the answer names the
     path as written *)
  List.iter
    (fun written ->
      let path = Filename.concat fx.home written in
      match V.resolve_doc t path with
      | Error (V.Not_found_at shown as e) ->
          Alcotest.(check string) ("named as written: " ^ written) path shown;
          Alcotest.(check int) ("404: " ^ written) 404 (V.status e)
      | Ok _ -> Alcotest.fail "a loop resolved"
      | Error e -> Alcotest.failf "refusal %d" (V.status e))
    [ "loop1"; "loop2/doc.md" ];
  (match View_browse.listing t (Filename.concat fx.home "loop1") ~bases:[] with
  | Error (V.Folder_not_found _) -> ()
  | Ok _ -> Alcotest.fail "a loop listed"
  | Error e -> Alcotest.failf "listing refusal %d" (V.status e));
  Alcotest.(check string) "3.12 suffix of a trailing dot" "" (P.suffix "a.");
  Alcotest.(check string) "3.12 suffix after leading dots" ".md" (P.suffix "..md")

(* ------------------------------------------------------------- session-opened documents *)

let page fx name =
  let p = Filename.concat fx.home (name ^ "/index.html") in
  write p "<p>x</p>";
  p

let test_scope_survives_restart fx =
  let t = setup fx in
  let kept = page fx "kept" in
  Alcotest.(check string) "directory first" "d" (mode_of t kept);
  ok (V.file_scope_only t (resolved kept));
  let t = configure fx in
  Alcotest.(check string) "file after a restart" "f" (mode_of t kept);
  Alcotest.(check string) "others keep theirs" "d" (mode_of t (page fx "own"));
  fx.clock := !(fx.clock) +. float_of_int V.view_ttl +. 1.;
  Alcotest.(check string) "expires" "d" (mode_of t kept)

let test_full_table fx =
  let t = setup fx in
  let first = page fx "first" in
  ok (V.file_scope_only t (resolved first));
  for i = 0 to V.file_scope_max do
    fx.clock := !(fx.clock) +. 0.001;
    ok (V.file_scope_only t (resolved (Filename.concat fx.home (Printf.sprintf "filler-%d.html" i))))
  done;
  Alcotest.(check string) "evicted, still file" "f" (mode_of t first);
  let t = configure fx in
  Alcotest.(check string) "after a restart" "f" (mode_of t first);
  fx.clock := !(fx.clock) +. float_of_int V.view_ttl +. 1.;
  Alcotest.(check string) "ends with the markers" "d" (mode_of t first)

let damages =
  [ "{"; "[]"; {|{"version": 1, "paths": {"/x": "soon"}}|}; {|{"version": 2}|}; "\xff";
    {|{"version": true, "all_until": 0, "paths": {}}|}; {|{"version": 1, "all_until": NaN, "paths": {}}|};
    {|{"version": 1, "all_until": 1e400, "paths": {}}|}; {|{"version": 1, "all_until": 0, "paths": []}|};
    {|{"version": 1, "all_until": 0}|} ]

let test_damaged_store fx =
  ignore (setup fx);
  let p = page fx "after-damage" in
  let store = Filename.concat fx.conf V.file_scope_store_name in
  List.iter
    (fun damage ->
      write store damage;
      let t = configure fx in
      Alcotest.(check string) damage "f" (mode_of t p);
      let t = configure fx in
      Alcotest.(check string) (damage ^ " after a restart") "f" (mode_of t p);
      let saved = !(fx.clock) in
      fx.clock := saved +. float_of_int V.view_ttl +. 1.;
      Alcotest.(check string) (damage ^ " later") "d" (mode_of t p);
      fx.clock := saved;
      Unix.unlink store)
    damages

let test_store_accepts_its_own_format fx =
  write
    (Filename.concat fx.conf V.file_scope_store_name)
    {|{"version": 1.0, "all_until": 0, "paths": {"/nowhere//x.html": 1800000100}}|};
  let t = setup fx in
  Alcotest.(check (float 0.)) "no fallback" 0. (V.file_scope_all_until t);
  Alcotest.(check bool) "marker" true (V.file_scope_forced t (resolved "/nowhere/x.html"))

let test_dangling_store_link fx =
  Unix.symlink (Filename.concat fx.root "gone.json") (Filename.concat fx.conf V.file_scope_store_name);
  let t = setup fx in
  Alcotest.(check string) "file scope" "f" (mode_of t (page fx "p"))

let test_unrecorded_marker_refuses fx =
  if Unix.getuid () <> 0 then (
    let t = setup fx in
    let p = page fx "unstored" in
    Unix.chmod fx.conf 0o500;
    let result = V.file_scope_only t (resolved p) in
    Unix.chmod fx.conf 0o700;
    refused V.Scope_not_recorded result)

(* ------------------------------------------------------------- client arguments *)

let test_git_root_bound fx =
  let workspace = Filename.concat fx.home "workspace" in
  let repo = Filename.concat workspace "repo" in
  let subdir = Filename.concat repo "sub/src" in
  let inside = Filename.concat repo "briefs/plan.md" in
  mkdir_p subdir;
  mkdir_p (Filename.concat repo ".git");
  write inside "# Repository plan\n";
  write (Filename.concat workspace "outside.md") "# Outside the repository\n";
  let t = configure fx in
  Alcotest.(check string) "lookup from a subdirectory reaches the Git root" inside
    (P.to_string (ok (V.resolve_relative t "briefs/plan.md" ~bases:[ subdir ])));
  List.iter
    (fun base ->
      refused (V.Not_found_at (Filename.concat base "outside.md"))
        (V.resolve_relative t "outside.md" ~bases:[ base ]))
    [ repo; subdir ]

let test_bases fx =
  let t = setup fx in
  let proj = Filename.concat fx.home "proj" in
  let s x = `String x in
  let deep = fx.home ^ String.concat "" (List.init 70 (fun _ -> "/d")) in
  let huge = fx.home ^ "/" ^ String.make 5000 'x' in
  let link = Filename.concat fx.home "project-link" in
  Unix.symlink proj link;
  Alcotest.(check (list string)) "symlinked base keeps its written path" [ link ]
    (ok (V.clean_bases t ~base:(Some (s link)) ~bases:(Some (`List []))));
  Alcotest.(check (list string)) "cleaned" [ proj ]
    (ok (V.clean_bases t ~base:(Some (s proj))
       ~bases:(Some (`List [ s deep; s huge; s "rel"; `Int 3; s "/etc"; s (proj ^ "/../proj") ]))));
  Alcotest.(check int) "at most four" 4
    (List.length
       (ok (V.clean_bases t ~base:None
          ~bases:(Some (`List (List.init 6 (fun i -> s (Printf.sprintf "%s/b%d" fx.home i))))))));
  Alcotest.(check (list string)) "not a list" [] (ok (V.clean_bases t ~base:None ~bases:(Some (s proj))))

let test_ancestor_bound fx =
  Alcotest.(check int) "ancestor limit" 32 V.max_ancestors;
  let depth = 40 in
  let base_at depth = List.fold_left Filename.concat fx.home (List.init depth (fun _ -> "d")) in
  let base = base_at depth in
  let at_limit = Filename.concat (base_at (depth - V.max_ancestors)) "at-limit.md" in
  let beyond = Filename.concat (base_at (depth - V.max_ancestors - 1)) "past-limit.md" in
  mkdir_p base;
  write at_limit "# At the limit\n";
  write beyond "# Beyond the limit\n";
  let t = configure fx in
  Alcotest.(check string) "document at the last ancestor" at_limit
    (P.to_string (ok (V.resolve_relative t "at-limit.md" ~bases:[ base ])));
  refused (V.Not_found_at (Filename.concat base "past-limit.md"))
    (V.resolve_relative t "past-limit.md" ~bases:[ base ])

let test_relative_base_order fx =
  let target = "briefs/plan.md" in
  let repo = Filename.concat fx.home "repo" in
  let current = Filename.concat fx.home "current" in
  let repo_doc = Filename.concat repo target in
  let current_doc = Filename.concat current target in
  mkdir_p (Filename.concat repo ".git");
  write repo_doc "# Repository plan\n";
  write current_doc "# Current directory plan\n";
  let t = configure fx in
  let find bases = P.to_string (ok (V.resolve_relative t target ~bases)) in
  Alcotest.(check string) "current directory first" current_doc (find [ current; repo ]);
  Alcotest.(check string) "repository first" repo_doc (find [ repo; current ])

(* ------------------------------------------------------------- pure parts *)

let test_bridge_is_linear () =
  let start = Unix.gettimeofday () in
  let malformed = "<html " ^ String.concat "" (List.init 16384 (fun _ -> "a=\"")) in
  ignore (View_render.history_bridge_offset malformed);
  ignore (View_render.history_bridge_offset ("<!--" ^ String.make 65536 '-'));
  Alcotest.(check bool) "prompt" true (Unix.gettimeofday () -. start < 1.)

let test_nonce () =
  let a = View_code.Nonce.(to_string (generate ())) and b = View_code.Nonce.(to_string (generate ())) in
  Alcotest.(check int) "22 characters" 22 (String.length a);
  Alcotest.(check bool) "url-safe" true (View_code.Nonce.of_string a <> None);
  Alcotest.(check bool) "fresh" true (a <> b);
  Alcotest.(check bool) "refuses a quote" true (View_code.Nonce.of_string "a'b" = None)

let test_inert_only_listed () =
  List.iter
    (fun (name, inert) -> Alcotest.(check bool) name inert (View_render.is_inert (View_render.content_type name)))
    [ ("a.pdf", true); ("a.PNG", true); ("a.jpe", true); ("a.svg", false); ("a.html", false); ("a.bmp", false);
      ("ab:evil.html?.png", true); ("x.png.html", false) ]


(* ------------------------------------------------------------- review follow-ups *)


(* a validation that raises after the open: the descriptor is closed *)
let test_descriptor_closed_on_exception fx =
  if V.platform = V.Linux then (
    write (doc fx) "doc";
    write (Filename.concat fx.home ".ssh/id_ed25519") "KEY";
    let failing = ref false in
    let stat path = if !failing then failwith "stat" else real_stat path in
    let t = configure ~stat fx in
    let a = authorized t V.File (doc fx) (doc fx) in
    let count () = Array.length (Sys.readdir "/proc/self/fd") in
    let before = count () in
    failing := true;
    for _ = 1 to 5 do
      match V.open_checked t a with
      | exception Failure _ -> ()
      | Ok o ->
          Unix.close o.V.fd;
          Alcotest.fail "served"
      | Error _ -> ()
    done;
    failing := false;
    Alcotest.(check int) "descriptors" before (count ()))

(* SECURITY.md: the file tree never shows a protected entry, by name, through
   a symbolic link or through a hard link *)
let test_listing_hides_protected fx =
  write (doc fx) "doc";
  write (Filename.concat fx.home ".ssh/id_ed25519") "KEY";
  write (Filename.concat fx.home ".claude.json") "{}";
  let proj = Filename.concat fx.home "proj" in
  Unix.symlink (Filename.concat fx.home ".ssh") (Filename.concat proj "keys");
  Unix.link (Filename.concat fx.home ".ssh/id_ed25519") (Filename.concat proj "innocent.txt");
  Unix.symlink (Filename.concat fx.home ".ssh/gone") (Filename.concat proj "dangling-in");
  Unix.symlink (Filename.concat fx.home "gone") (Filename.concat proj "dangling");
  Unix.symlink "loop" (Filename.concat proj "loop");
  let t = configure fx in
  let names dir = List.map (fun e -> e.View_browse.name) (ok (View_browse.listing t dir ~bases:[])).View_browse.entries in
  Alcotest.(check (list string)) "home" [ ".config"; "proj" ] (names fx.home);
  Alcotest.(check (list string)) "proj" [ "docs"; "dangling"; "loop" ] (names proj)

let test_listing_truncated_counts_hidden fx =
  let t = setup fx in
  let dir = Filename.concat fx.home "many" in
  mkdir_p dir;
  for i = 1 to View_browse.max_entries do
    Unix.link (Filename.concat fx.home ".ssh/id_ed25519") (Filename.concat dir (Printf.sprintf "k%d" i))
  done;
  write (Filename.concat dir "zz-visible") "x";
  let l = ok (View_browse.listing t dir ~bases:[]) in
  Alcotest.(check bool) "truncated" true l.View_browse.truncated;
  Alcotest.(check bool) "no key shown" true
    (List.for_all (fun e -> e.View_browse.name = "zz-visible") l.View_browse.entries)

(* json.dumps writes an undecodable byte as \udcXX and json.loads reads it
   back: two names that differ only there are two markers after a restart *)
let test_store_keeps_raw_names fx =
  let t = setup fx in
  let a = Filename.concat fx.home "raw\xfe/index.html" and b = Filename.concat fx.home "raw\xff/index.html" in
  (* names that are not UTF-8: some file systems (APFS) refuse them *)
  match write a "a"; write b "b" with
  | exception (Unix.Unix_error _ | Sys_error _) -> ()
  | () ->
  ok (V.file_scope_only t (resolved a));
  ok (V.file_scope_only t (resolved b));
  let t = configure fx in
  Alcotest.(check (float 0.)) "no fallback" 0. (V.file_scope_all_until t);
  Alcotest.(check string) "first" "f" (mode_of t a);
  Alcotest.(check string) "second" "f" (mode_of t b)

let test_store_reads_escapes_exactly fx =
  write
    (Filename.concat fx.conf V.file_scope_store_name)
    ({|{"version": 1, "all_until": 0, "paths": {"/n/\udcfe": 1800000100, "/n/þ": 1800000100, |}
    ^ {|"/n/😀": 1800000100, "/n/\u0000\udcfe\u0000\u0001": 1800000100}}|});
  let t = setup fx in
  Alcotest.(check (float 0.)) "no fallback" 0. (V.file_scope_all_until t);
  List.iter
    (fun p -> Alcotest.(check bool) (String.escaped p) true (V.file_scope_forced t (P.lexical ~cwd:"/" p)))
    [ "/n/\xfe"; "/n/\xc3\xbe"; "/n/\xf0\x9f\x98\x80"; "/n/\000\xfe\000\001" ];
  Alcotest.(check bool) "U+FFFD is not a name in the table" false (V.file_scope_forced t (resolved "/n/\xef\xbf\xbd"))

(* a backward clock step never shortens a live marker *)
let test_marker_not_shortened fx =
  let t = setup fx in
  let p = page fx "stepped" in
  let start = !(fx.clock) in
  ok (V.file_scope_only t (resolved p));
  fx.clock := start -. 3600.;
  ok (V.file_scope_only t (resolved p));
  fx.clock := start +. float_of_int V.view_ttl -. 1.;
  Alcotest.(check string) "still file" "f" (mode_of t p);
  let t = configure fx in
  Alcotest.(check string) "after a restart" "f" (mode_of t p)

(* the stored numbers as json.dumps writes them *)
let test_float_repr () =
  List.iter
    (fun (f, text) -> Alcotest.(check string) text text (View_json.dumps (View_json.Float f)))
    [ (1800000000.0, "1800000000.0"); (0.0, "0.0"); (-0.0, "-0.0"); (1e16, "1e+16"); (1e15, "1000000000000000.0");
      (123456789012345678.0, "1.2345678901234568e+17"); (1e-4, "0.0001"); (1e-5, "1e-05"); (0.00012345, "0.00012345");
      (1.5e300, "1.5e+300"); (-2.5e-7, "-2.5e-07"); (1800043200.123456, "1800043200.123456");
      (9999999999999998.0, "9999999999999998.0"); (1.0, "1.0"); (100.0, "100.0"); (5e-324, "5e-324");
      (1.7976931348623157e308, "1.7976931348623157e+308") ]

(* str.lower: U+03A3 in the Final_Sigma context (vectors from CPython 3.12) *)
let test_final_sigma () =
  List.iter
    (fun (s, lowered) -> Alcotest.(check string) (String.escaped s) lowered (P.lower s))
    [ ("ΟΣ", "ος"); ("Σ", "σ"); ("ΣΑ", "σα"); ("ΑΣ.", "ας."); ("Α.Σ", "α.ς"); ("ΑΣ.Α", "ασ.α");
      ("Α\xffΣ", "α\xffσ"); ("ΑΣ\xff", "ας\xff"); ("Ο\xcc\x81Σ", "ο\xcc\x81ς") ]

(* os.path.join under the root, and Python 3.12's realpath after a loop *)
let test_root_join () =
  Alcotest.(check string) "lexical under /" "/tmp" (P.to_string (P.lexical ~cwd:"/" "tmp"));
  Alcotest.(check string) "join under /" "/tmp" (P.join "/" "tmp");
  Alcotest.(check string) "join under //" "//tmp" (P.join "//" "tmp");
  Alcotest.(check string) "join" "/a/b" (P.join "/a" "b")

let test_loop_rest fx =
  let d = fx.home in
  mkdir_p d;
  Unix.symlink "loop" (Filename.concat d "loop");
  write (Filename.concat d "real.txt") "x";
  Unix.symlink "real.txt" (Filename.concat d "alias.txt");
  let real p = P.to_string (P.realpath ~cwd:"/" (Filename.concat d p)) in
  Alcotest.(check string) "rest after a loop" (Filename.concat d "alias.txt") (real "loop/../alias.txt");
  Alcotest.(check string) "rest after a loop, deeper" (Filename.concat d "alias.txt") (real "loop/x/../../alias.txt");
  Alcotest.(check string) "a link before the loop" (Filename.concat d "real.txt") (real "alias.txt");
  (match real "loop" with
  | _ -> Alcotest.fail "a bare loop resolved"
  | exception P.Symlink_loop _ -> ());
  match real "loop/alias.txt" with
  | _ -> Alcotest.fail "a path through a loop resolved"
  | exception P.Symlink_loop _ -> ()

(* st_mtime_ns past 2262 (seconds * 10^9 beyond 64 bits), when the file
   system keeps the date *)
let test_mtime_far_future fx =
  let t = setup fx in
  Unix.utimes (doc fx) 1e10 1e10;
  if (Unix.stat (doc fx)).Unix.st_mtime = 1e10 then
    Alcotest.(check (option string)) "mtime" (Some "10000000000000000000") (ok (V.stat_target t (doc fx)))

(* a key given twice counts with its last value, as json.loads keeps it *)
let test_duplicate_fields fx =
  let t = setup fx in
  let proj = Filename.concat fx.home "proj" in
  refused V.Path_expected (View_browse.request t (`Assoc [ ("path", `String proj); ("path", `Null) ]));
  ignore (ok (View_browse.request t (`Assoc [ ("path", `Null); ("path", `String proj) ])))

let test_duplicate_target fx =
  let t = setup fx in
  let sign _ ~expiry:_ ~scope:_ = "sig" in
  refused V.Invalid_target (V.describe_request t sign (`Assoc [ ("target", `String (doc fx)); ("target", `Int 3) ]));
  ignore (ok (V.describe_request t sign (`Assoc [ ("target", `Int 3); ("target", `String (doc fx)) ])))

let test_unreadable_file_name fx =
  let t = setup fx in
  let file = Filename.concat fx.home "bad-\xff.md" in
  let sign _ ~expiry:_ ~scope:_ = Alcotest.fail "signed a non-UTF-8 path" in
  match Unix.openfile file [Unix.O_CREAT; Unix.O_EXCL; Unix.O_WRONLY] 0o600 with
  | exception Unix.Unix_error ((Unix.EINVAL | Unix.EUNKNOWNERR 92), _, _)
    when Mesh_platform.platform = Macos ->
      () (* APFS may reject invalid filename bytes with EINVAL or EILSEQ (92). *)
  | fd ->
      Unix.close fd;
      refused V.Unreadable_name
        (V.describe_target t sign (`String file) ~base:None ~bases:None)

let () =
  let fs name f = Alcotest.test_case name `Quick (fun () -> with_home f) in
  let pure name f = Alcotest.test_case name `Quick f in
  Alcotest.run "mesh_view"
    [
      ( "swaps after the checks",
        [
          fs "a checked file is served" test_served; fs "a FIFO is refused at once" test_fifo;
          fs "a symbolic link is not followed" test_symlink_swap;
          fs "a directory swapped for a link" test_directory_swap; fs "a hard link to a key" test_hard_link_swap;
          fs "a key created after the checks" test_new_key_after_checks;
          fs "a protected directory renamed into place" test_protected_directory_renamed_in;
          fs "a name-only directory renamed into place" test_name_only_directory_renamed_in;
          fs "no descriptor leaks" test_no_descriptor_leak; fs "descriptor naming" test_descriptor_is;
        ] );
      ("capability", [ fs "the lexical step" test_lexical_step; fs "other agents' logins" test_other_agents_logins ]);
      ( "identities",
        [
          fs "a rotated key" test_rotated_key; fs "an unreadable walked entry" test_unreadable_walked_entry;
          fs "absent entries" test_absent_entries_are_normal;
          fs "identity uncertainty" test_identity_uncertainty;
          fs "a name-only entry the system forbids" test_name_only_entry_forbidden;
          fs "a name-only entry unreadable by its permissions" test_name_only_entry_unreadable_by_permissions;
          fs "a walked entry the system forbids" test_walked_entry_forbidden;
        ] );
      ( "roots",
        [
          fs "private temporary directory" test_private_tmpdir; fs "symbolic link loops" test_loops;
          fs "relative lookup stops at a Git root" test_git_root_bound;
        ] );
      ( "session-opened",
        [
          fs "survives a restart" test_scope_survives_restart; fs "a full table" test_full_table;
          fs "a damaged store" test_damaged_store; fs "its own format" test_store_accepts_its_own_format;
          fs "a dangling link" test_dangling_store_link; fs "an unrecorded marker" test_unrecorded_marker_refuses;
        ] );
      ("arguments", [ fs "bases" test_bases; fs "duplicate fields" test_duplicate_fields; fs "duplicate target" test_duplicate_target;
                      fs "a non-UTF-8 filename returns 404" test_unreadable_file_name;
                      fs "deep base stops after 32 ancestors" test_ancestor_bound;
                      fs "relative lookup follows base order" test_relative_base_order ]);
      ( "review follow-ups",
        [
          fs "bounded document read on the checked descriptor" test_document_read;
          fs "a descriptor closed on an exception" test_descriptor_closed_on_exception;
          fs "a listing hides protected entries" test_listing_hides_protected;
          fs "hidden entries count for truncation" test_listing_truncated_counts_hidden;
          fs "names that are not UTF-8 survive a restart" test_store_keeps_raw_names;
          fs "stored escapes read exactly" test_store_reads_escapes_exactly;
          fs "a backward clock step" test_marker_not_shortened; pure "float repr" test_float_repr;
          pure "final sigma" test_final_sigma; pure "joins under the root" test_root_join;
          fs "the rest after a loop (3.12)" test_loop_rest;
          fs "an mtime past 2262" test_mtime_far_future;
        ] );
      ( "render",
        [ pure "bridge scan is linear" test_bridge_is_linear; pure "nonce" test_nonce;
          pure "inert types" test_inert_only_listed ] );
    ]
