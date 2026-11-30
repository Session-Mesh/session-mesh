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

let () =
  Alcotest.run "portfolio"
    [
      ("inventories", inventories); ("observer", observer); ("diff", diff); ("collects", collects);
      ("diff runs", diff_runs); ("selectors", selectors);
    ]
