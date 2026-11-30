(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The two routes: body limits, the 400 texts, the reply cap. *)

open Mesh_project_reads
open Vec

let run_route (document : json) c : json =
  let root = tmp_root () in
  Fun.protect ~finally:(fun () -> remove_tree root) @@ fun () ->
  let issues = string_of (member "route" c) = "issues" in
  let bins =
    List.map
      (fun name ->
        `Assoc [ ("path", `String ("bin/" ^ name)); ("kind", `String "file"); ("text", `String "#!/bin/sh\n"); ("mode", `String "755") ])
      (match member "bins" c with `List l -> List.map string_of l | _ -> [])
  in
  apply_fs root (section "fs" document @ bins);
  let s = Scenario.make root in
  let base =
    if issues then List.map (fun (k, v) -> if k = "source_id" then (k, `String "forge") else (k, v)) Scenario.ctx @ [ ("page", `Int 1) ]
    else Scenario.ctx
  in
  let query = match member "query" c with `Assoc q -> q | _ -> [] in
  let query = if issues then List.filter (fun (k, _) -> k <> "kind") query else query in
  let request : json = `Assoc (List.filter (fun (k, _) -> not (List.mem_assoc k query)) base @ query) in
  let steps = ref (match member "host_seq" c with `List l -> l | _ -> []) in
  let script = ref (match member "cli" c with `List l -> l | _ -> []) in
  let cli_calls = ref [] in
  let selector = Scenario.subst s (member "selector" c) in
  let host body =
    let target = member "settings" body in
    let step = match !steps with x :: rest -> steps := rest; x | [] -> `Null in
    match member "http" step with
    | `String text -> Error { Project_native.http_status = 503; text }
    | _ ->
        if issues then
          let by = `Assoc [ ("source", `Assoc [ ("kind", `String "source"); ("source", member "source" c) ]) ] in
          let case = `Assoc [ ("by_kind", match member "by_kind" c with `Null -> by | x -> x) ] in
          Ok (Scenario.host_reply case s ~request ~target ~step ~defaults:[])
        else
          let defaults = Scenario.defaults selector in
          let case = `Assoc [ ("by_kind", member "by_kind" c); ("selector", selector) ] in
          Ok (Scenario.host_reply case s ~request ~target ~step ~defaults)
  in
  let cli = Scenario.cli ~command:issues s ~root ~script ~cli_calls in
  let getenv key =
    if key = "PATH" then Some (Filename.concat root "bin") else Scenario.getenv_of c key
  in
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  let body =
    match member "body" c with `String b -> expand b | _ -> Yojson.Safe.to_string request
  in
  let reply_status, content_type, cache, text =
    if issues then
      let r = Project_issues.create ~host ~cli ~getenv ~clock ~now:(fun () -> 1_700_000_000.) () in
      let h = Project_issues.handle r ~body ~disconnected:(Some (fun () -> false)) in
      (h.status, h.content_type, h.cache_control, h.body)
    else
      let r = Project_artifacts.create ~host ~cli ~getenv ~clock () in
      let h = Project_artifacts.handle r ~body ~disconnected:(Some (fun () -> false)) in
      (h.status, h.content_type, h.cache_control, h.body)
  in
  if String.length content_type >= 10 && String.sub content_type 0 10 = "text/plain" then
    `Assoc [ ("status", `Int reply_status); ("text", if reply_status = 413 then `Null else `String text) ]
  else
    let parsed = match Pyjson.decode ~max_bytes:(8 lsl 20) text with Ok v -> v | Error _ -> Alcotest.fail "reply is not JSON" in
    `Assoc
      [
        ("status", `Int reply_status);
        ("content_type", `String content_type);
        ("cache", match cache with Some c -> `String c | None -> `Null);
        ("body", Scenario.iso_normal (long_strings (Scenario.normal s parsed)));
        ( "ascii_wire",
          if issues && Str_find.contains text "issue-result-capacity" then `Bool (String.for_all (fun c -> Char.code c < 128) text)
          else `Null );
      ]

let routes =
  let document = load "routes.json" in
  cases "routes.json" "routes" (fun c ->
      Alcotest.check json_testable "route" (member "expect" c) (run_route document c))

let () = Alcotest.run "routes" [ ("routes", routes) ]
