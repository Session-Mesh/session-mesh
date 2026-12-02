(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The account protection the front keeps for the view routes: what it gives
   the view policy, when it runs the accounts program, and that it never
   writes the history file server.py owns. *)

let digest = String.make 64 'a'

let hub () =
  Front_config.create
    { Front_config.mono = (fun () -> 0.); log = ignore }
    ~launch:
      { Front_config.settings = Launch_settings.unconfigured; revision = None }
    ~options:{ Front_config.stored = []; revision = None; error = None }

(* a started owner, for the test's length *)
let started = ref None

let with_conf f =
  Eio_main.run @@ fun _env ->
  Eio.Switch.run @@ fun sw ->
  let h = hub () in
  Front_config.start ~sw h;
  started := Some h;
  Fun.protect ~finally:(fun () -> Front_config.shutdown h) @@ fun () ->
  let conf = Filename.temp_dir "view-accounts-" "" in
  Fun.protect
    ~finally:(fun () -> ignore (Sys.command ("rm -rf " ^ Filename.quote conf)))
    (fun () -> f conf)

let write path text =
  Out_channel.with_open_bin path (fun oc -> output_string oc text)

let read path = In_channel.with_open_bin path In_channel.input_all

type run = {
  mutable calls : int;
  mutable answers : View_accounts.program_answer list;
  mutable applied : string list list;
  mutable sleeps : float list;
}

let current_hub () =
  match !started with Some h -> h | None -> Alcotest.fail "no owner"

let make ?(history = View_accounts.Read_only) conf =
  let r = { calls = 0; answers = []; applied = []; sleeps = [] } in
  let list_accounts () =
    r.calls <- r.calls + 1;
    match r.answers with
    | [] -> View_accounts.Helper_unavailable
    | [ last ] -> last
    | a :: rest ->
        r.answers <- rest;
        a
  in
  let t =
    View_accounts.create ~hub:(current_hub ()) ~history ~conf_dir:conf
      ~list_accounts
      ~apply:(fun folders -> r.applied <- folders :: r.applied)
      ~sleep:(fun s -> r.sleeps <- s :: r.sleeps)
      ~log:ignore
  in
  (t, r)

let last r = match r.applied with l :: _ -> List.sort compare l | [] -> []

let ok_or_fail = function
  | Ok () -> ()
  | Error `Protection_unavailable -> Alcotest.fail "unavailable"

let no_aliases () =
  with_conf @@ fun conf ->
  let history = Filename.concat conf "accounts-protected.json" in
  write history {|["/srv/old-alias", 7, "relative"]|};
  let t, r = make conf in
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check int) "no program without alias files" 0 r.calls;
  Alcotest.(check (list string))
    "the history is protected" [ "/srv/old-alias" ] (last r);
  Alcotest.(check string)
    "the history file is not written" {|["/srv/old-alias", 7, "relative"]|}
    (read history);
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check int)
    "nothing read again while nothing changed" 1 (List.length r.applied)

let declared () =
  with_conf @@ fun conf ->
  let history = Filename.concat conf "accounts-protected.json" in
  write history {|["/srv/old-alias"]|};
  write (Filename.concat conf "accounts.json") "{}";
  let t, r = make conf in
  let answer =
    Printf.sprintf
      {|{"accounts": [{"id": "work", "label": "Work", "claude_config_dir": "/srv/work/claude", "codex_home": null}], "protected_roots": ["/srv/roots"]}|}
  in
  r.answers <- [ View_accounts.Answered { code = 0; output = answer } ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check int) "the program ran once" 1 r.calls;
  Alcotest.(check (list string))
    "declared folders and the history"
    [ "/srv/old-alias"; "/srv/roots"; "/srv/work/claude" ]
    (last r);
  Alcotest.(check string)
    "the history file is not written" {|["/srv/old-alias"]|} (read history);
  (* the file loses a folder and the aliases change: what was protected stays protected *)
  write history "[]";
  write (Filename.concat conf "accounts.json") "{ }";
  r.answers <-
    [ View_accounts.Answered { code = 0; output = {|{"accounts": []}|} } ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check (list string))
    "never fewer folders"
    [ "/srv/old-alias"; "/srv/roots"; "/srv/work/claude" ]
    (last r)

let native_refused () =
  with_conf @@ fun conf ->
  write (Filename.concat conf "backend-profiles.json") "{}";
  let t, r = make conf in
  r.answers <-
    [ View_accounts.Answered { code = 1; output = {|{"error": "refused"}|} } ];
  (match View_accounts.refresh t with
  | Error `Protection_unavailable -> ()
  | Ok () ->
      Alcotest.fail "documents served in the native mode without the aliases");
  Alcotest.(check int) "not retried: a refusal" 1 r.calls;
  (* an answer without the native inventory is refused too *)
  write (Filename.concat conf "backend-profiles.json") "{ }";
  r.answers <-
    [ View_accounts.Answered { code = 0; output = {|{"accounts": []}|} } ];
  (match View_accounts.refresh t with
  | Error `Protection_unavailable -> ()
  | Ok () -> Alcotest.fail "an answer without protected roots served documents");
  write (Filename.concat conf "backend-profiles.json") "{  }";
  r.answers <-
    [
      View_accounts.Answered
        {
          code = 0;
          output =
            {|{"accounts": [], "protected_roots": ["/srv/p"], "launch_profiles": []}|};
        };
    ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check (list string)) "the native roots" [ "/srv/p" ] (last r)

let native_recovers_after_permission_repair () =
  with_conf @@ fun conf ->
  write (Filename.concat conf "backend-profiles.json") "{}";
  Unix.chmod conf 0o770;
  let modes = ref [] in
  let list_accounts () =
    let mode = (Unix.stat conf).Unix.st_perm land 0o777 in
    modes := mode :: !modes;
    if mode land 0o077 <> 0 then
      View_accounts.Answered
        { code = 1; output = {|{"error":"unsafe root","code":"unsafe-root"}|} }
    else
      View_accounts.Answered
        {
          code = 0;
          output =
            {|{"accounts":[],"protected_roots":[],"launch_profiles":[]}|};
        }
  in
  let t =
    View_accounts.create ~hub:(current_hub ()) ~history:View_accounts.Read_only
      ~conf_dir:conf ~list_accounts ~apply:ignore ~sleep:ignore ~log:ignore
  in
  let check_unavailable () =
    match View_accounts.refresh t with
    | Error `Protection_unavailable -> ()
    | Ok () -> Alcotest.fail "unrepaired directory was accepted"
  in
  check_unavailable ();
  let before = View_accounts.accounts t in
  Alcotest.(check bool)
    "refusal is cached" true (before.file = Front_config.Refused);
  check_unavailable ();
  Alcotest.(check (list int)) "unchanged refusal is cached" [ 0o770 ] !modes;
  Unix.chmod conf 0o700;
  ok_or_fail (View_accounts.refresh t);
  let after = View_accounts.accounts t in
  Alcotest.(check bool)
    "signature changed with the directory mode" true
    (before.signature <> after.signature);
  Alcotest.(check bool)
    "cache recovered" true (after.file = Front_config.Read_whole);
  Alcotest.(check (list int))
    "helper reran after the repair" [ 0o770; 0o700 ] (List.rev !modes)

let unavailable_retried () =
  with_conf @@ fun conf ->
  write (Filename.concat conf "backend-profiles.migrated") "";
  let t, r = make conf in
  r.answers <- [ View_accounts.Helper_unavailable ];
  (match View_accounts.refresh t with
  | Error `Protection_unavailable -> ()
  | Ok () -> Alcotest.fail "served without the aliases");
  Alcotest.(check int) "three attempts" 3 r.calls;
  Alcotest.(check (list (float 1e-9)))
    "0.05 s then 0.1 s" [ 0.1; 0.05 ] r.sleeps;
  (* a transient failure: the next refresh asks again *)
  r.answers <-
    [
      View_accounts.Answered
        {
          code = 0;
          output =
            {|{"accounts": [], "protected_roots": [], "launch_profiles": []}|};
        };
    ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check int) "asked again" 4 r.calls

let raised_once () =
  with_conf @@ fun conf ->
  write (Filename.concat conf "accounts.json") "{}";
  let failed = ref false in
  let t =
    View_accounts.create ~hub:(current_hub ()) ~history:View_accounts.Read_only
      ~conf_dir:conf
      ~list_accounts:(fun () ->
        if not !failed then (
          failed := true;
          failwith "descriptors exhausted")
        else View_accounts.Answered { code = 0; output = {|{"accounts": []}|} })
      ~apply:ignore ~sleep:ignore ~log:ignore
  in
  (match View_accounts.refresh t with
  | exception Failure _ -> ()
  | Ok () | Error _ -> Alcotest.fail "the failure was not raised");
  (* the lock is still usable and the next refresh reads the aliases *)
  ok_or_fail (View_accounts.refresh t)

(* the only server: _protected_folders, the file written as json.dumps
   writes it, only when the folders change; the cache on the owner *)
let writer () =
  with_conf @@ fun conf ->
  let history = Filename.concat conf "accounts-protected.json" in
  write history {|["/srv/old-alias", 7, "/srv/old-alias"]|};
  write (Filename.concat conf "accounts.json") "{}";
  let t, r = make ~history:View_accounts.Write conf in
  r.answers <-
    [
      View_accounts.Answered
        {
          code = 0;
          output =
            {|{"accounts": [{"id": "work", "label": "Work", "claude_config_dir": "/srv/work", "codex_home": null}]}|};
        };
    ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check string)
    "written as json.dumps" {|["/srv/old-alias", "/srv/work"]|} (read history);
  Alcotest.(check int) "0600" 0o600 ((Unix.stat history).Unix.st_perm land 0o777);
  let cache = View_accounts.accounts t in
  Alcotest.(check (option (list string)))
    "the owner's cache"
    (Some [ "/srv/old-alias"; "/srv/work" ])
    cache.protected;
  Alcotest.(check bool) "read whole" true (cache.file = Front_config.Read_whole);
  (* the file is read the first time only: later, the folders of the last
     refresh are merged, and unchanged folders leave the file as it is *)
  write history "[]";
  write (Filename.concat conf "accounts.json") "{ }";
  r.answers <-
    [ View_accounts.Answered { code = 0; output = {|{"accounts": []}|} } ];
  ok_or_fail (View_accounts.refresh t);
  Alcotest.(check string) "not written again" "[]" (read history);
  Alcotest.(check (list string))
    "the earlier folders protected"
    [ "/srv/old-alias"; "/srv/work" ]
    (last r)

let () =
  Alcotest.run "view_accounts"
    [
      ( "refresh",
        [
          Alcotest.test_case "no alias files" `Quick no_aliases;
          Alcotest.test_case "declared aliases" `Quick declared;
          Alcotest.test_case "native mode, refused" `Quick native_refused;
          Alcotest.test_case "repairing permissions reloads the aliases" `Quick
            native_recovers_after_permission_repair;
          Alcotest.test_case "program unavailable" `Quick unavailable_retried;
          Alcotest.test_case "an exception leaves the lock usable" `Quick
            raised_once;
          Alcotest.test_case "the only server writes the history" `Quick writer;
        ] );
    ]
