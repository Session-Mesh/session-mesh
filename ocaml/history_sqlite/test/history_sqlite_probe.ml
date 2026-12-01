(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe of tests/history-sqlite-differential.test.ts: the History index
   with the SQLite OpenCode store and codex titles, on the environment it is
   given; it prints one JSON value. *)

module I = Mesh_history_index
module S = Mesh_history_sqlite

let print j = print_endline (Yojson.Safe.to_string j)
let strs l = `List (List.map (fun s -> `String s) l)

let stdin_strings () =
  match Yojson.Safe.from_string (In_channel.input_all stdin) with
  | `List l -> List.filter_map (function `String s -> Some s | _ -> None) l
  | _ -> []

let index () =
  let idx =
    I.create
      ~opencode:(I.opencode_of_store (S.opencode_store ~getenv:Sys.getenv_opt))
      ~codex_titles:S.codex_titles (I.env_of_process ())
  in
  ignore (I.refresh idx);
  idx

let agent_of s =
  match Mesh_history_state.Agent.of_string s with
  | Some a -> a
  | None -> failwith "agent"

let () =
  match List.tl (Array.to_list Sys.argv) with
  | [ "scan" ] ->
      let idx = index () in
      let items, _, _ = I.listing idx ~since:None in
      let details =
        List.filter_map
          (function
            | `Assoc l -> (
                match (List.assoc_opt "agent" l, List.assoc_opt "id" l) with
                | Some (`String a), Some (`String i) -> I.detail idx (agent_of a) i
                | _ -> None)
            | _ -> None)
          items
      in
      print (`Assoc [ ("items", `List items); ("details", `List details) ])
  | [ "search" ] ->
      let qs = stdin_strings () in
      let idx = index () in
      print
        (`List
           (List.map
              (fun q -> strs (I.search_opencode idx q ~cancelled:(fun () -> false)))
              qs))
  | [ "titles" ] ->
      print
        (`List
           (List.map
              (fun db ->
                match S.codex_titles ~db with
                | Error () -> `Null
                | Ok rows -> `List (List.map (fun (i, t) -> `List [ `String i; `String t ]) rows))
              (stdin_strings ())))
  | _ ->
      prerr_endline "usage: history_sqlite_probe scan|search|titles";
      exit 2
