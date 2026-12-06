(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol
module Clients = Map.Make (String)

(* [stamp] identifies the grant of [Output]: it changes each time [Output] is
   given anew, so that a ticket of an earlier grant never revives. *)
type entry = {
  session : P.session;
  list : bool;
  output : bool;
  replay : bool;
  stamp : int;
}

type t = {
  clients : entry list Clients.t;
  epoch : int;  (** Moved on by every reduction. *)
  next_stamp : int;
}

let empty = { clients = Clients.empty; epoch = 0; next_stamp = 1 }

type grant_error =
  [ `Invalid | `Output_without_list | `Replay_without_output | `Limit ]
type refusal = [ `Not_found | `Forbidden ]

let same (a : P.session) (b : P.session) =
  String.equal a.name b.name && Float.equal a.created b.created

let valid_client client =
  let length = String.length client in
  length > 0
  && length <= P.Bounds.client_id_bytes
  && String.for_all
       (function
         | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '-' | '_' -> true | _ -> false)
       client

let entries t client =
  Option.value ~default:[] (Clients.find_opt client t.clients)

let find t client session =
  List.find_opt (fun e -> same e.session session) (entries t client)

let set t client = function
  | [] -> { t with clients = Clients.remove client t.clients }
  | list -> { t with clients = Clients.add client list t.clients }

let grant t ~client session rights =
  let list = List.mem P.List rights and output = List.mem P.Output rights in
  let replay = List.mem P.Replay rights in
  if
    (not (valid_client client))
    || (not (P.valid_session session))
    || rights = []
  then Error `Invalid
  else if output && not list then Error `Output_without_list
  else if replay && not output then Error `Replay_without_output
  else
    let others =
      List.filter (fun e -> not (same e.session session)) (entries t client)
    in
    match find t client session with
    | None when List.length others >= P.Bounds.grants_per_client -> Error `Limit
    | None
      when (not (Clients.mem client t.clients))
           && Clients.cardinal t.clients >= P.Bounds.clients ->
        Error `Limit
    | previous ->
        let had_output =
          match previous with Some e -> e.output | None -> false
        in
        let stamp, next_stamp =
          if output && had_output then
            ((Option.get previous).stamp, t.next_stamp)
          else if output then (t.next_stamp, t.next_stamp + 1)
          else (0, t.next_stamp)
        in
        let had_replay =
          match previous with Some e -> e.replay | None -> false
        in
        let epoch =
          if (had_output && not output) || (had_replay && not replay) then
            t.epoch + 1
          else t.epoch
        in
        let entry = { session; list; output; replay; stamp } in
        Ok (set { t with epoch; next_stamp } client (others @ [ entry ]))

let revoke t ~client session =
  match find t client session with
  | None -> t
  | Some _ ->
      let rest =
        List.filter (fun e -> not (same e.session session)) (entries t client)
      in
      set { t with epoch = t.epoch + 1 } client rest

let revoke_client t ~client =
  if Clients.mem client t.clients then
    { t with clients = Clients.remove client t.clients; epoch = t.epoch + 1 }
  else t

let retain_live t ~live =
  let removed = ref false in
  let clients =
    Clients.filter_map
      (fun _ list ->
        let kept =
          List.filter (fun e -> List.exists (same e.session) live) list
        in
        if List.length kept <> List.length list then removed := true;
        if kept = [] then None else Some kept)
      t.clients
  in
  if !removed then { t with clients; epoch = t.epoch + 1 } else t

let epoch t = t.epoch

let rights t ~client session =
  match find t client session with
  | None -> []
  | Some e ->
      (if e.list then [ P.List ] else [])
      @ (if e.output then [ P.Output ] else [])
      @ if e.replay then [ P.Replay ] else []

let grants t ~client = List.length (entries t client)

let check t ~client ~live session (want : P.right) =
  match (live, find t client session) with
  | false, _ | true, None -> Error `Not_found
  | true, Some e when not e.list -> Error `Not_found
  | true, Some e -> (
      match want with
      | P.List -> Ok ()
      | P.Output -> if e.output then Ok () else Error `Forbidden
      | P.Replay -> if e.replay then Ok () else Error `Forbidden)

let visible t ~client ~live =
  let rows =
    List.filter_map
      (fun session ->
        match check t ~client ~live:true session P.List with
        | Ok () -> Some (session, rights t ~client session)
        | Error _ -> None)
      live
  in
  List.filteri (fun index _ -> index < P.Bounds.list_rows) rows

type ticket = { client : string; session : P.session; stamp : int }

let admit t ~client ~live session =
  match check t ~client ~live session P.Output with
  | Error _ as refused -> refused
  | Ok () -> (
      match find t client session with
      | Some e -> Ok { client; session; stamp = e.stamp }
      | None -> Error `Not_found)

let still_admitted t ticket =
  match find t ticket.client ticket.session with
  | Some e -> e.output && e.stamp = ticket.stamp
  | None -> false
