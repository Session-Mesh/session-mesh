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

let with_conf f =
  Eio_main.run @@ fun _env ->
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

let make conf =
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
    View_accounts.create ~conf_dir:conf ~list_accounts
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
    View_accounts.create ~conf_dir:conf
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

let () =
  Alcotest.run "view_accounts"
    [
      ( "refresh",
        [
          Alcotest.test_case "no alias files" `Quick no_aliases;
          Alcotest.test_case "declared aliases" `Quick declared;
          Alcotest.test_case "native mode, refused" `Quick native_refused;
          Alcotest.test_case "program unavailable" `Quick unavailable_retried;
          Alcotest.test_case "an exception leaves the lock usable" `Quick
            raised_once;
        ] );
    ]
