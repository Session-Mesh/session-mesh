(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type json = Yojson.Safe.t

module type S = sig
  val process_environment : json -> selected:string list -> (json * json) option
  val peer_matches : identity:json -> observed:json -> shell_pid:json -> env:json -> unset:json list -> bool
end

module Make (Proc : Account_context.PROC) : S = struct
let str = function `String s -> s | other -> G7b_py.to_str other

(* /proc, as accountswitch reads it *)
module Ctx = Account_context.Make (Proc)

let environ_json pairs = `Assoc (List.map (fun (k, v) -> (k, `String v)) pairs)
let environ_of_json = function `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> []

let binding_json (b : Account_context.binding) =
  `Assoc [ ("process_pid", `Int b.pid); ("process_start", `String b.process_start) ]

(* accountswitch.process_environment(pid, selected) *)
let process_environment pid ~selected =
  match pid with
  | `Int p when p > 0 -> (
      match Ctx.process_environment ~proc_root:"/proc" ~pid:p ~selected with
      | Ok (values, b) -> Some (environ_json values, binding_json b)
      | Error _ -> None)
  | _ -> None

(* accountswitch.opencode_resume_peer_matches(identity, observed, shell_pid, profile_environment, unset) *)
let peer_matches ~identity ~observed ~shell_pid ~env ~unset =
  let pid = G7b_py.item identity "process_pid" in
  let get k = G7b_py.get_or_null observed k in
  let shape =
    G7b_py.eq (get "pid") pid
    && G7b_py.eq (get "sid") shell_pid
    && G7b_py.eq (get "comm") (`String "opencode")
    && (match get "pgrp" with `Int p -> p > 0 | _ -> false)
    && G7b_py.eq (get "pgrp") (get "tpgid")
    && G7b_py.eq (get "incarnation") (G7b_py.item identity "process_start")
  in
  shape
  &&
  let expected = environ_of_json env in
  let unset = List.map str unset in
  match process_environment pid ~selected:(List.map fst expected @ unset) with
  | None -> false
  | Some (values, current) ->
      let value k = match G7b_py.get_or_null values k with `String v -> Some v | _ -> None in
      G7b_py.eq current identity
      && List.for_all (fun (k, v) -> value k = Some v) expected
      && not (List.exists (fun k -> match value k with Some v -> v <> "" | None -> false) unset)

end

include Make (Client_proc)
