(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The portfolio against the vectors that Python answers, and the behaviours
   where the port deliberately differs. *)

open Mesh_project_reads
open Vec
module P = Portfolio

let observer_json : P.observer_result -> json = function
  | Observed worktrees ->
      `Assoc
        [
          ("state", `String "observed");
          ("worktrees", `List (List.map (fun (w : P.worktree) ->
               `Assoc
                 [
                   ("path", `String w.path);
                   ("head", match w.head with Some s -> `String s | None -> `Null);
                   ("branch", match w.branch with Some s -> `String s | None -> `Null);
                   ("detached", `Bool w.detached);
                   ("bare", `Bool w.bare);
                 ]) worktrees));
        ]
  | Not_a_repository -> `Assoc [ ("state", `String "not-a-repository") ]
  | Unavailable -> `Assoc [ ("state", `String "unavailable") ]
  | Invalid_output -> `Assoc [ ("state", `String "invalid-output") ]

let inventory_of c =
  P.observed_inventory (member "sessions" c)
    ~listed:(match member "listed" c with `Bool b -> b | _ -> true)
    ~observed_at:(match member "observed_at" c with `Float f -> f | `Int i -> float_of_int i | _ -> 1.5)

let inventories =
  cases "portfolio.json" "inventories" (fun c ->
      Alcotest.check json_testable "inventory" (member "expect" c) (P.inventory_to_json (inventory_of c)))

let observer =
  cases "portfolio.json" "observer" (fun c ->
      Alcotest.check json_testable "observer" (member "expect" c)
        (observer_json (P.parse_observer_output (string_of (member "raw" c)))))

let diff =
  cases "portfolio.json" "diff" (fun c ->
      Alcotest.check json_testable "diff" (member "expect" c)
        (P.diff_result_to_json (P.parse_contextual_diff_output (string_of (member "raw" c)))))

let with_root f =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) (fun () -> f root)

let write_observer root name mode script =
  let path = Filename.concat (Filename.concat (Filename.concat root "_opam") "bin") name in
  write_file path ("#!/bin/sh\n" ^ Option.value script ~default:"printf '{}'" ^ "\n");
  Unix.chmod path (if mode = "script" then 0o755 else 0o644)

let collects =
  cases "portfolio.json" "collects" (fun c ->
      Eio_main.run @@ fun env ->
      with_root (fun root ->
          let inv = inventory_of c in
          let observed_at = match member "observed_at" c with `Float f -> f | _ -> 0. in
          let observer =
            match member "results" c with
            | `Null ->
                (match member "installed" c with
                | `String ("plain" | "script" as mode) ->
                    write_observer root "gitwright-worktree-observe" mode
                      (match member "script" c with `String s -> Some s | _ -> None)
                | _ -> ());
                P.process_observer ~mgr:(Eio.Stdenv.process_mgr env) ~clock:(Eio.Stdenv.clock env)
            | results ->
                {
                  P.installed = false;
                  run =
                    (fun ~executable:_ cwd ->
                      match (match member (cwd :> string) results with `Null -> member "default" results | x -> x) with
                      | `String "raise" -> failwith "observer failed"
                      | `Assoc _ as r -> P.parse_observer_output (Yojson.Safe.to_string r)
                      | _ -> P.Invalid_output);
                }
          in
          let result = P.collect_worktrees inv ~root ~observed_at ~observer in
          Alcotest.check json_testable "worktrees" (member "expect" c) (member "worktrees" (P.inventory_to_json result))))

let diff_runs =
  cases "portfolio.json" "diffRuns" (fun c ->
      Eio_main.run @@ fun env ->
      with_root (fun root ->
          write_observer root "gitwright-contextual-diff" "script" (Some (string_of (member "script" c)));
          let cwd = Option.get (P.Cwd.of_json (`String "/cwd with space")) in
          let result =
            P.run_contextual_diff ~mgr:(Eio.Stdenv.process_mgr env) ~clock:(Eio.Stdenv.clock env)
              ~gate:(Eio.Semaphore.make P.max_contextual_diff_processes)
              ~executable:(P.contextual_diff_path root) cwd
          in
          Alcotest.check json_testable "diff" (member "expect" c) (P.diff_result_to_json result)))

let counter = ref 0

let random n =
  incr counter;
  String.init n (fun i -> Char.chr ((!counter + (i * 37)) land 0xff))

let num_of (v : json) = v

let selectors =
  cases "portfolio.json" "selectors" (fun c ->
      let key = string_of (member "key" c) in
      let store = P.Store.create ~key ~random in
      let inv = P.observed_inventory (member "sessions" c) ~listed:true ~observed_at:1.5 in
      let observed =
        List.map (fun v -> (Option.get (P.Cwd.of_json v), P.Observed [])) (match member "observed" c with `List l -> l | _ -> [])
      in
      let inv = { inv with worktrees = P.Worktrees_observed { observed_at = 1.5; rows = observed } } in
      let now = match member "now" c with `Float f -> f | `Int i -> float_of_int i | _ -> 0. in
      let inv = P.Store.attach store inv ~now in
      let issued =
        match inv.mesh_sessions with
        | Mesh_observed { directories; _ } ->
            List.filter_map (fun (d : P.directory) -> Option.map (fun (s : P.Selector.t) -> (s :> string)) d.diff_selector) directories
        | Mesh_unavailable -> []
      in
      let mutate op sel =
        match (member "mutate" op, member "arg" op) with
        | `String "suffix", `String a -> sel ^ a
        | `String "prefix", `String a -> a ^ sel
        | `String "nonce", `String a -> a ^ "." ^ List.nth (String.split_on_char '.' sel) 1
        | `String "mac", `String a -> List.hd (String.split_on_char '.' sel) ^ "." ^ a
        | `String "truncate", `Int n -> String.sub sel 0 (String.length sel - n)
        | _ -> sel
      in
      let ops =
        List.map
          (fun op ->
            let selector =
              match member "literal" op with `String l -> l | _ -> mutate op (List.nth issued (match member "issued" op with `Int i -> i | _ -> 0))
            in
            let live = match member "live" op with `String "sessions" -> member "sessions" c | `Null -> `List [] | l -> l in
            let at = match member "now" op with `Float f -> f | `Int i -> float_of_int i | _ -> now in
            let got = P.Store.revalidate store selector ~live ~now:at in
            let entry = [ ("cwd", match got with Some cwd -> `String (cwd :> string) | None -> `Null) ] in
            let leaks =
              match member "check" op with
              | `String "opaque" ->
                  let first = List.hd issued in
                  [ ("leaks", `Bool (Str_find.contains first "/only/observed" || Str_find.contains first "diff")) ]
              | _ -> []
            in
            `Assoc (entry @ leaks))
          (match member "ops" c with `List l -> l | _ -> [])
      in
      let shapes =
        List.sort_uniq compare
          (List.map (fun s -> (String.length s, List.length (String.split_on_char '.' s) - 1)) issued)
      in
      ignore num_of;
      Alcotest.check json_testable "selectors" (member "expect" c)
        (`Assoc
          [
            ("issued", `Int (List.length issued));
            ("shapes", `List (List.map (fun (a, b) -> `List [ `Int a; `Int b ]) shapes));
            ("ops", `List ops);
          ]))

(* Where the port differs from Python on purpose (listed in the pull request). *)
let extra =
  let run_script script =
    Eio_main.run @@ fun env ->
    with_root (fun root ->
        write_observer root "gitwright-worktree-observe" "script" (Some script);
        let cwd = Option.get (P.Cwd.of_json (`String "/x")) in
        let observer = P.process_observer ~mgr:(Eio.Stdenv.process_mgr env) ~clock:(Eio.Stdenv.clock env) in
        observer.run ~executable:(P.observer_path root) cwd)
  in
  let attach_one () =
    let store = P.Store.create ~key:"k" ~random in
    let inv = P.observed_inventory (`List [ `Assoc [ ("name", `String "a"); ("created", `Int 1); ("cwd", `String "/d") ] ]) ~listed:true ~observed_at:1.5 in
    let inv = { inv with worktrees = P.Worktrees_observed { observed_at = 1.5; rows = [ (Option.get (P.Cwd.of_json (`String "/d")), P.Observed []) ] } } in
    let inv = P.Store.attach store inv ~now:10.5 in
    match inv.mesh_sessions with
    | Mesh_observed { directories = [ { diff_selector = Some s; _ } ]; _ } -> (store, (s :> string))
    | _ -> Alcotest.fail "no selector"
  in
  let live = `List [ `Assoc [ ("name", `String "a"); ("created", `Int 1); ("cwd", `String "/d") ] ] in
  [
    Alcotest.test_case "a repeated nonce moves to the end of the capacity order" `Quick (fun () ->
        (* nonces: 0..255 fill the table, 0 repeats, then a new one: Python drops 1, not 0 *)
        let sequence = ref (List.init 256 Fun.id @ [ 0; 256 ]) in
        let random n =
          match !sequence with
          | i :: rest ->
              sequence := rest;
              Printf.sprintf "%0*d" n i
          | [] -> Alcotest.fail "random exhausted"
        in
        let store = P.Store.create ~key:"k" ~random in
        let live = `List [ `Assoc [ ("name", `String "a"); ("created", `Int 1); ("cwd", `String "/d") ] ] in
        let issue () =
          let inv = P.observed_inventory live ~listed:true ~observed_at:1.5 in
          let inv = { inv with worktrees = P.Worktrees_observed { observed_at = 1.5; rows = [ (Option.get (P.Cwd.of_json (`String "/d")), P.Observed []) ] } } in
          match (P.Store.attach store inv ~now:10.5).mesh_sessions with
          | Mesh_observed { directories = [ { diff_selector = Some s; _ } ]; _ } -> (s :> string)
          | _ -> Alcotest.fail "no selector"
        in
        let selectors = Array.init 258 (fun _ -> issue ()) in
        let alive i = P.Store.revalidate store selectors.(i) ~live ~now:11. <> None in
        Alcotest.(check bool) "the repeated nonce is kept" true (alive 256);
        Alcotest.(check bool) "the oldest other nonce is dropped" false (alive 1);
        Alcotest.(check bool) "the newest is kept" true (alive 257));
    Alcotest.test_case "an observer output over the limit is unavailable, however it is written" `Quick (fun () ->
        Alcotest.(check bool) "unavailable" true
          (run_script "head -c 262145 /dev/zero | tr '\\0' ' '" = P.Unavailable);
        Alcotest.(check bool) "in two writes" true
          (run_script "head -c 100000 /dev/zero | tr '\\0' ' '; sleep 0.2; printf '{\"state\":\"not-a-repository\"}'" = P.Not_a_repository));
    Alcotest.test_case "an observer that hangs is unavailable after its budget" `Slow (fun () ->
        Alcotest.(check bool) "unavailable" true (run_script "sleep 30" = P.Unavailable));
    Alcotest.test_case "a contextual diff over the limit is unavailable" `Quick (fun () ->
        Eio_main.run @@ fun env ->
        with_root (fun root ->
            write_observer root "gitwright-contextual-diff" "script" (Some "head -c 262145 /dev/zero | tr '\\0' x");
            let r =
              P.run_contextual_diff ~mgr:(Eio.Stdenv.process_mgr env) ~clock:(Eio.Stdenv.clock env)
                ~gate:(Eio.Semaphore.make 2) ~executable:(P.contextual_diff_path root)
                (Option.get (P.Cwd.of_json (`String "/x")))
            in
            Alcotest.(check bool) "unavailable" true (r = P.Diff_unavailable)));
    Alcotest.test_case "a selector is accepted with its padded or unpadded MAC only" `Quick (fun () ->
        let store, sel = attach_one () in
        let ok s = P.Store.revalidate store s ~live ~now:11.5 <> None in
        Alcotest.(check bool) "canonical" true (ok sel);
        Alcotest.(check bool) "padded" true (ok (sel ^ "="));
        let n = String.length sel in
        Alcotest.(check bool) "junk inside" false (ok (String.sub sel 0 (n - 3) ^ "!!!" ^ String.sub sel (n - 3) 3));
        Alcotest.(check bool) "newline" false (ok (sel ^ "\n"));
        Alcotest.(check bool) "whitespace" false (ok (String.sub sel 0 (n - 1) ^ " " ^ String.sub sel (n - 1) 1)));
    Alcotest.test_case "an escaped lone surrogate in an observer path is read as U+FFFD" `Quick (fun () ->
        match P.parse_observer_output {|{"state":"observed","worktrees":[{"path":"/a\ud800","head":null,"branch":null,"detached":false,"bare":false}]}|} with
        | P.Observed [ w ] -> Alcotest.(check string) "path" "/a\xef\xbf\xbd" w.path
        | _ -> Alcotest.fail "not observed");
    Alcotest.test_case "a created time compares by value across integer and float" `Quick (fun () ->
        let store = P.Store.create ~key:"k" ~random in
        let inv = P.observed_inventory (`List [ `Assoc [ ("name", `String "a"); ("created", `Float 7.); ("cwd", `String "/d") ] ]) ~listed:true ~observed_at:1.5 in
        let inv = { inv with worktrees = P.Worktrees_observed { observed_at = 1.5; rows = [ (Option.get (P.Cwd.of_json (`String "/d")), P.Observed []) ] } } in
        let inv = P.Store.attach store inv ~now:10.5 in
        let sel = match inv.mesh_sessions with Mesh_observed { directories = [ { diff_selector = Some s; _ } ]; _ } -> (s :> string) | _ -> Alcotest.fail "no selector" in
        let live created = `List [ `Assoc [ ("name", `String "a"); ("created", created); ("cwd", `String "/d") ] ] in
        Alcotest.(check bool) "int 7" true (P.Store.revalidate store sel ~live:(live (`Int 7)) ~now:11.5 <> None);
        Alcotest.(check bool) "float 7" true (P.Store.revalidate store sel ~live:(live (`Float 7.)) ~now:11.5 <> None);
        Alcotest.(check bool) "int 8" false (P.Store.revalidate store sel ~live:(live (`Int 8)) ~now:11.5 <> None));
    Alcotest.test_case "a lone surrogate anywhere in a diff is invalid" `Quick (fun () ->
        Alcotest.(check bool) "invalid" true
          (P.parse_contextual_diff_output {|{"state":"clean","x":"\ud800"}|} = P.Diff_invalid_output));
    Alcotest.test_case "a number that is not finite or not a number is no session" `Quick (fun () ->
        let inv =
          P.observed_inventory
            (Yojson.Safe.from_string {|[{"name":"a","created":NaN,"cwd":"/x"},{"name":"b","created":"1","cwd":"/x"},{"name":"c","created":Infinity,"cwd":"/x"}]|})
            ~listed:true ~observed_at:1.5
        in
        match inv.mesh_sessions with
        | Mesh_observed { directories = []; unlocated = [] } -> ()
        | _ -> Alcotest.fail "kept");
  ]

let () =
  Alcotest.run "portfolio"
    [
      ("inventories", inventories); ("observer", observer); ("diff", diff); ("collects", collects);
      ("diff runs", diff_runs); ("selectors", selectors); ("divergences", extra);
    ]
