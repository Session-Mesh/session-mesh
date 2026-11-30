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
  { V.mode; expiry; covers = (fun ~scope -> Eqaf.equal expected (mac mode ~expiry ~scope)) }

type fixture = { root : string; home : string; conf : string; clock : float ref }

let with_home f =
  let root = P.to_string (P.realpath ~cwd:"/" (Filename.temp_dir "mesh-view-" "")) in
  let home = Filename.concat root "home" in
  let conf = Filename.concat home ".config/session-mesh" in
  mkdir_p conf;
  Fun.protect ~finally:(fun () -> rm root) (fun () -> f { root; home; conf; clock = ref 1_800_000_000. })

let configure fx =
  V.configure ~home:fx.home ~conf_dir:fx.conf
    ~env:(fun k -> if k = "XDG_DATA_HOME" then Some (Filename.concat fx.home ".local/share") else None)
    ~now:(fun () -> !(fx.clock))
    ()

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

let doc fx = Filename.concat fx.home "proj/docs/doc.md"

let setup fx =
  write (doc fx) "doc";
  write (Filename.concat fx.home ".ssh/id_ed25519") "KEY";
  configure fx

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
  let start = Unix.gettimeofday () in
  refused V.Not_found (serve t a);
  Alcotest.(check bool) "at once" true (Unix.gettimeofday () -. start < 2.)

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
    for _ = 1 to 20 do
      ignore (serve t a)
    done;
    Alcotest.(check int) "descriptors" before (count ()))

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
  refused V.Forbidden (V.admit t cap ~rest:(rest_of fx.home ^ "/.ssh/id_ed25519"));
  refused V.Forbidden (V.admit t (capability V.File (doc fx)) ~rest:(rest_of (doc fx) ^ "x"));
  (* a missing file in scope: 404 once the capability passed, never before *)
  let missing = ok (V.admit t cap ~rest:(Filename.dirname (rest_of (doc fx)) ^ "/missing.md")) in
  refused V.Not_found (V.locate t missing)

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

let test_bases fx =
  let t = setup fx in
  let proj = Filename.concat fx.home "proj" in
  let s x = `String x in
  let deep = fx.home ^ String.concat "" (List.init 70 (fun _ -> "/d")) in
  let huge = fx.home ^ "/" ^ String.make 5000 'x' in
  Alcotest.(check (list string)) "cleaned" [ proj ]
    (V.clean_bases t ~base:(Some (s proj))
       ~bases:(Some (`List [ s deep; s huge; s "rel"; `Int 3; s "/etc"; s (proj ^ "/../proj") ])));
  Alcotest.(check int) "at most four" 4
    (List.length
       (V.clean_bases t ~base:None
          ~bases:(Some (`List (List.init 6 (fun i -> s (Printf.sprintf "%s/b%d" fx.home i)))))));
  Alcotest.(check (list string)) "not a list" [] (V.clean_bases t ~base:None ~bases:(Some (s proj)))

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
      ("capability", [ fs "the lexical step" test_lexical_step ]);
      ( "identities",
        [
          fs "a rotated key" test_rotated_key; fs "an unreadable walked entry" test_unreadable_walked_entry;
          fs "absent entries" test_absent_entries_are_normal;
        ] );
      ( "session-opened",
        [
          fs "survives a restart" test_scope_survives_restart; fs "a full table" test_full_table;
          fs "a damaged store" test_damaged_store; fs "its own format" test_store_accepts_its_own_format;
          fs "a dangling link" test_dangling_store_link; fs "an unrecorded marker" test_unrecorded_marker_refuses;
        ] );
      ("arguments", [ fs "bases" test_bases ]);
      ( "render",
        [ pure "bridge scan is linear" test_bridge_is_linear; pure "nonce" test_nonce;
          pure "inert types" test_inert_only_listed ] );
    ]
