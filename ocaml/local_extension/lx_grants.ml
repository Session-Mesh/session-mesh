(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol
module Clients = Map.Make (String)

(* Each stamp identifies one grant of its right ([Output], [Input],
   [Resize]): it changes each time the right is given anew, so that a ticket
   of an earlier grant never revives; 0 while the right is not held. *)
type entry = {
  session : P.session;
  list : bool;
  output : bool;
  replay : bool;
  input : bool;
  resize : bool;
  stamp : int;  (** of [Output] *)
  input_stamp : int;
  resize_stamp : int;
}

type t = {
  clients : entry list Clients.t;
  epoch : int;  (** Moved on by every reduction. *)
  next_stamp : int;
}

let empty = { clients = Clients.empty; epoch = 0; next_stamp = 1 }

type grant_error =
  [ `Invalid
  | `Output_without_list
  | `Replay_without_output
  | `Input_without_list
  | `Resize_without_list
  | `Limit ]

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
  let has r = List.mem r rights in
  let list = has P.List and output = has P.Output and replay = has P.Replay in
  let input = has P.Input and resize = has P.Resize in
  if
    (not (valid_client client))
    || (not (P.valid_session session))
    || rights = []
  then Error `Invalid
  else if output && not list then Error `Output_without_list
  else if replay && not output then Error `Replay_without_output
  else if input && not list then Error `Input_without_list
  else if resize && not list then Error `Resize_without_list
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
        let next_stamp = ref t.next_stamp in
        (* the stamp of a right kept as it is, a fresh one for a right given
           anew, 0 without it *)
        let stamp ~held ~had ~old =
          if held && had then old
          else if held then begin
            let s = !next_stamp in
            next_stamp := s + 1;
            s
          end
          else 0
        in
        let was f = match previous with Some e -> f e | None -> false in
        let old f = match previous with Some e -> f e | None -> 0 in
        let entry =
          {
            session;
            list;
            output;
            replay;
            input;
            resize;
            stamp = stamp ~held:output ~had:(was (fun e -> e.output)) ~old:(old (fun e -> e.stamp));
            input_stamp =
              stamp ~held:input ~had:(was (fun e -> e.input)) ~old:(old (fun e -> e.input_stamp));
            resize_stamp =
              stamp ~held:resize ~had:(was (fun e -> e.resize))
                ~old:(old (fun e -> e.resize_stamp));
          }
        in
        let reduced =
          (was (fun e -> e.output) && not output)
          || (was (fun e -> e.replay) && not replay)
          || (was (fun e -> e.input) && not input)
          || (was (fun e -> e.resize) && not resize)
        in
        let epoch = if reduced then t.epoch + 1 else t.epoch in
        Ok (set { t with epoch; next_stamp = !next_stamp } client (others @ [ entry ]))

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
      List.filter_map
        (fun (held, right) -> if held then Some right else None)
        [
          (e.list, P.List);
          (e.output, P.Output);
          (e.replay, P.Replay);
          (e.input, P.Input);
          (e.resize, P.Resize);
        ]

let grants t ~client = List.length (entries t client)

let holds (e : entry) = function
  | P.List -> e.list
  | P.Output -> e.output
  | P.Replay -> e.replay
  | P.Input -> e.input
  | P.Resize -> e.resize

let check t ~client ~live session (want : P.right) =
  match (live, find t client session) with
  | false, _ | true, None -> Error `Not_found
  | true, Some e when not e.list -> Error `Not_found
  | true, Some e -> if holds e want then Ok () else Error `Forbidden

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

type ticket = {
  client : string;
  session : P.session;
  right : P.right;
  stamp : int;
}

let stamp_of (e : entry) = function
  | P.Output -> e.stamp
  | P.Input -> e.input_stamp
  | P.Resize -> e.resize_stamp
  | P.List | P.Replay -> 0

let authorize t ~client ~live session right =
  match right with
  | P.List | P.Replay -> invalid_arg "Lx_grants.authorize: a right without a ticket"
  | P.Output | P.Input | P.Resize -> (
      match check t ~client ~live session right with
      | Error _ as refused -> refused
      | Ok () -> (
          match find t client session with
          | Some e -> Ok { client; session; right; stamp = stamp_of e right }
          | None -> Error `Not_found))

let admit t ~client ~live session = authorize t ~client ~live session P.Output

let still_admitted t ticket =
  match find t ticket.client ticket.session with
  | Some e -> holds e ticket.right && stamp_of e ticket.right = ticket.stamp
  | None -> false

let ticket_right ticket = ticket.right
