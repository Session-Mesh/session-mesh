(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module N = Term_negotiation

let conditional_input = "conditional_input_v1"

let field k (v : Yojson.Safe.t) =
  match v with
  | `Assoc fields -> List.assoc_opt k fields
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `List _ ->
      None

(* ptyhost.supports: a well-formed, duplicate-free list of strings *)
let supports (v : Yojson.Safe.t) capability =
  match field "pty_capabilities" v with
  | Some (`List items) ->
      let names =
        List.filter_map (function `String s -> Some s | _ -> None) items
      in
      List.length names = List.length items
      && List.length (List.sort_uniq String.compare names) = List.length names
      && List.mem capability names
  | Some _ | None -> false

module Target = struct
  type t = { name : string; rows : int; cols : int }

  let name_ok name =
    let n = String.length name in
    n >= 1 && n <= 48
    && String.for_all
         (function
           | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true
           | _ -> false)
         name

  let make ~name ~rows ~cols =
    if not (name_ok name) then Error `Invalid_name
    else if rows < 2 || rows > 1000 || cols < 2 || cols > 1000 then
      Error `Invalid_geometry
    else Ok { name; rows; cols }

  let name t = t.name
  let rows t = t.rows
  let cols t = t.cols
end

let needs_listing (n : N.t) = n.pty_size && Option.is_some n.created
let listing_request = {|{"op": "list"}|}

let conditional_input_supported (target : Target.t) created payload =
  let name = target.name in
  match Term_json.decode payload with
  | Ok (`List rows) -> (
      let matches =
        List.filter (fun row -> field "name" row = Some (`String name)) rows
      in
      match matches with
      | [ row ] -> (
          match field "created" row with
          | Some ((`Int _ | `Float _) as c) ->
              Term_json.number_equal c (N.Incarnation.to_float created)
              && supports row conditional_input
          | Some _ | None -> false)
      | [] | _ :: _ :: _ -> false)
  | Ok _ | Error `Invalid -> false

let incarnation c = `Float (N.Incarnation.to_float c)

let request (target : Target.t) ~watch (n : N.t) =
  let name = target.name and rows = target.rows and cols = target.cols in
  let op, place =
    match n.created with
    | None -> ("attach", [ ("rows", `Int rows); ("cols", `Int cols) ])
    | Some c -> ("attach_if", [ ("created", incarnation c) ])
  in
  let size =
    if n.pty_size && (Option.is_none n.created || watch) then
      [ ("size", `String "claim") ]
    else []
  in
  let ack =
    match n.ack with
    | Unacknowledged -> []
    | V1 { id; created } ->
        [
          ("input_ack_created", incarnation created);
          ("input_ack_id", `String (N.Ack_id.to_string id));
        ]
    | V2_new { created } ->
        [
          ( "input_ack_v2",
            `Assoc [ ("mode", `String "new"); ("created", incarnation created) ]
          );
        ]
    | V2_resume { created; actor } ->
        [
          ( "input_ack_v2",
            `Assoc
              [
                ("mode", `String "resume");
                ("created", incarnation created);
                ("slot", `Int (N.Slot.to_int actor.slot));
                ("generation", `Int (N.Generation.to_int actor.generation));
                ("actor_nonce", `String (N.Actor_nonce.to_string actor.nonce));
              ] );
        ]
  in
  Term_json.to_string
    (`Assoc
       ((("op", `String op) :: ("name", `String name) :: place) @ size @ ack))

type reply = Yojson.Safe.t

let reply (frame : Mesh_wire.frame) =
  match frame.kind with
  | 'C' -> (
      match Term_json.decode frame.payload with
      | Ok (`Assoc fields as v)
        when List.assoc_opt "ok" fields = Some (`Bool true)
             && not (List.mem_assoc "outcome" fields) ->
          Ok v
      | Ok _ | Error `Invalid -> Error `Refused)
  | _ -> Error `Refused

type input =
  | Raw
  | V1 of { id : N.Ack_id.t; created : N.Incarnation.t; acknowledged : bool }
  | V2 of { created : N.Incarnation.t; actor : N.actor }

type binding = {
  name : string;
  created : N.Incarnation.t option;
  pty_size : bool;
  verified : bool;
  limited : bool;
  human_input_lease : bool;
  input : input;
  replay_geometry : (Yojson.Safe.t * Yojson.Safe.t) option;
}

let finite_number_equal (v : Yojson.Safe.t) f =
  match v with
  | `Int _ | `Float _ -> Term_json.number_equal v f
  | `Null | `Bool _ | `Intlit _ | `String _ | `Assoc _ | `List _ -> false

(* server._ack_v2_binding(value, created, nonce=True) *)
let v2_actor (v : Yojson.Safe.t) created =
  match
    Term_json.exact_fields [ "created"; "slot"; "generation"; "actor_nonce" ] v
  with
  | None -> None
  | Some get -> (
      match
        (get "created", get "slot", get "generation", get "actor_nonce")
      with
      | c, `Int slot, `Int generation, `String nonce
        when finite_number_equal c (N.Incarnation.to_float created) -> (
          match
            ( N.Slot.of_int slot,
              N.Generation.of_int generation,
              N.Actor_nonce.of_string nonce )
          with
          | Some slot, Some generation, Some nonce ->
              Some { N.slot; generation; nonce }
          | _ -> None)
      | _ -> None)

let same_actor (a : N.actor) (b : N.actor) =
  N.Slot.to_int a.slot = N.Slot.to_int b.slot
  && N.Generation.to_int a.generation = N.Generation.to_int b.generation
  && N.Actor_nonce.to_string a.nonce = N.Actor_nonce.to_string b.nonce

(* the host's v2 binding: advertised, for this incarnation and, on resume,
   for the actor the browser holds *)
let v2 r created asked =
  let bound =
    if supports r "acknowledged_input_v2" then
      Option.bind (field "input_ack_v2" r) (fun v -> v2_actor v created)
    else None
  in
  match (bound, asked) with
  | Some actor, None -> Ok (V2 { created; actor })
  | Some actor, Some asked when same_actor actor asked ->
      Ok (V2 { created; actor })
  | Some _, Some _ | None, _ -> Error `V2_refused

let resolve (target : Target.t) ~watch (n : N.t) (r : reply) =
  let name = target.name in
  let verified =
    Option.is_some n.created && watch && supports r conditional_input
  in
  let limited = Option.is_some n.created && not verified in
  let input =
    match n.ack with
    | Unacknowledged -> Ok Raw
    | V1 { id; created } ->
        let acknowledged =
          supports r "acknowledged_input_v1"
          &&
          match
            Option.map
              (Term_json.exact_fields [ "id"; "created" ])
              (field "input_ack" r)
          with
          | Some (Some get) ->
              get "id" = `String (N.Ack_id.to_string id)
              && Term_json.number_equal (get "created")
                   (N.Incarnation.to_float created)
          | Some None | None -> false
        in
        Ok (V1 { id; created; acknowledged })
    | V2_new { created } -> v2 r created None
    | V2_resume { created; actor } -> v2 r created (Some actor)
  in
  let replay_geometry =
    if n.replay_geometry then
      match field "replay_geometry" r with
      | Some (`Assoc _ as v) ->
          let get k = Option.value (field k v) ~default:`Null in
          Some (get "rows", get "cols")
      | Some _ | None -> None
    else None
  in
  Result.map
    (fun input ->
      {
        name;
        created = n.created;
        pty_size = n.pty_size;
        verified;
        limited;
        human_input_lease = supports r "human_input_lease_v1";
        input;
        replay_geometry;
      })
    input

let text fields = Term_json.to_string (`Assoc fields)

let preamble b =
  let capability =
    match b.input with
    | Raw -> []
    | V2 { created; actor } ->
        [
          text
            [
              ("t", `String "input_capability");
              ("supported", `Bool true);
              ("version", `Int 2);
              ("created", incarnation created);
              ("slot", `Int (N.Slot.to_int actor.slot));
              ("generation", `Int (N.Generation.to_int actor.generation));
              ("actor_nonce", `String (N.Actor_nonce.to_string actor.nonce));
            ];
        ]
    | V1 { id; created; acknowledged } ->
        [
          text
            [
              ("t", `String "input_capability");
              ("supported", `Bool acknowledged);
              ("created", incarnation created);
              ("id", `String (N.Ack_id.to_string id));
            ];
        ]
  in
  let incarnation_state =
    match b.created with
    | Some c when b.verified ->
        [
          text
            [
              ("t", `String "bound");
              ("name", `String b.name);
              ("created", incarnation c);
            ];
        ]
    | Some _ | None ->
        if b.limited then [ text [ ("t", `String "limited") ] ] else []
  in
  let geometry =
    match b.replay_geometry with
    | Some (rows, cols) ->
        [ text [ ("t", `String "g"); ("rows", rows); ("cols", cols) ] ]
    | None -> []
  in
  capability @ incarnation_state @ geometry
