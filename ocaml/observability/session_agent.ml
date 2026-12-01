(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Mesh_discover.Process_table
module IM = Map.Make (Int)

(* _process_state: only a positive pid names a state *)
let state table pid = if pid > 0 then P.find table pid else None

let index table =
  List.fold_left
    (fun members pid ->
      match state table pid with
      | Some (st : P.stat) ->
          IM.update st.sid (function None -> Some [ (pid, st) ] | Some l -> Some ((pid, st) :: l)) members
      | None -> members)
    IM.empty (P.pids table)

let agent_of_comm comm = Agent.of_string comm

let find_in members table ~shell =
  let sid = Pid.to_int shell in
  match state table sid with
  | Some leader when leader.sid = sid -> (
      let found =
        List.filter_map
          (fun (pid, (st : P.stat)) ->
            match agent_of_comm st.comm with
            | None -> None
            | Some agent -> (
                match state table st.ppid with
                | Some parent when parent.sid = sid && agent_of_comm parent.comm <> None -> None
                | Some _ | None -> Some (pid, agent, st)))
          (Option.value (IM.find_opt sid members) ~default:[])
      in
      let key (pid, _, (st : P.stat)) = (st.pgrp <> leader.tpgid, pid) in
      match List.sort (fun a b -> compare (key a) (key b)) found with
      | (pid, agent, _) :: _ -> Option.map (fun p -> (p, agent)) (Pid.of_int pid)
      | [] -> None)
  | Some _ | None -> None

let find table ~shell = find_in (index table) table ~shell

let make () =
  let memo = ref None in
  fun table ~shell ->
    let members =
      match !memo with
      | Some (t, m) when t == table -> m
      | Some _ | None ->
          let m = index table in
          memo := Some (table, m);
          m
    in
    find_in members table ~shell
