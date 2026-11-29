(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module N = Term_negotiation
module A = Term_attach

type downstream = Binary of string | Text of string | Skip | End

let text_of fields = Text (Term_json.to_string (`Assoc fields))

(* server.pty_size_message *)
let size_message payload =
  match Term_json.decode payload with
  | Error `Invalid -> Skip
  | Ok v -> (
      let dimension = function `Int n -> n >= 2 && n <= 65535 | _ -> false in
      match (Term_json.exact_fields [ "rows"; "cols"; "owner" ] v, v) with
      | Some get, `Assoc fields
        when dimension (get "rows")
             && dimension (get "cols")
             && List.mem (get "owner")
                  [ `String "you"; `String "other"; `String "none" ] ->
          (* the host's key order, as json.dumps({"t": "s", **size}) *)
          text_of (("t", `String "s") :: fields)
      | _ -> Skip)

let seq_ok = function `Int n -> n >= 1 && n <= 0x7fffffff | _ -> false

(* ws_term's acknowledged-input v1 receipt: passed on whole, "t" first *)
let receipt_v1 ~id ~created payload =
  match Term_json.decode payload with
  | Ok (`Assoc fields) -> (
      let get k = List.assoc_opt k fields in
      let input_ack =
        match get "input_ack" with Some (`Bool b) -> Some b | _ -> None
      in
      match input_ack with
      | Some acked
        when (match get "seq" with Some s -> seq_ok s | None -> false)
             && (match get "created" with
               | Some c ->
                   Term_json.number_equal c (N.Incarnation.to_float created)
               | None -> false)
             && get "id" = Some (`String (N.Ack_id.to_string id))
             && (acked
                ||
                match get "reason" with
                | Some (`String _) -> true
                | _ -> false) ->
          (* {"t": "input_ack", **receipt}: a "t" of the receipt replaces the
             value and keeps the first place *)
          let t = Option.value (get "t") ~default:(`String "input_ack") in
          text_of (("t", t) :: List.remove_assoc "t" fields)
      | _ -> Skip)
  | Ok _ | Error `Invalid -> Skip

(* server._ack_v2_receipt *)
let receipt_v2 ~created ~(actor : N.actor) payload =
  match Term_json.decode payload with
  | Error `Invalid -> Skip
  | Ok v -> (
      let base = [ "input_ack"; "seq"; "created"; "slot"; "generation" ] in
      let get =
        match Term_json.exact_fields base v with
        | Some get -> Some get
        | None -> Term_json.exact_fields ("reason" :: base) v
      in
      match (get, v) with
      | Some get, `Assoc fields -> (
          let reason = List.assoc_opt "reason" fields in
          match
            (get "input_ack", get "created", get "slot", get "generation")
          with
          | `Bool acked, ((`Int _ | `Float _) as c), `Int slot, `Int generation
            when seq_ok (get "seq")
                 && Term_json.number_equal c (N.Incarnation.to_float created)
                 && slot = N.Slot.to_int actor.slot
                 && generation = N.Generation.to_int actor.generation
                 &&
                 match reason with
                 | None -> acked
                 | Some (`String r) -> r <> ""
                 | Some _ -> false ->
              text_of
                (("t", `String "input_ack") :: ("version", `Int 2) :: fields)
          | _ -> Skip)
      | _ -> Skip)

let downstream (b : A.binding) (frame : Mesh_wire.frame) =
  match frame.kind with
  | 'D' -> Binary frame.payload
  | 'X' -> End
  | 'S' when b.pty_size && not b.limited -> size_message frame.payload
  | 'C' -> (
      match b.input with
      | V1 { id; created; acknowledged = true } ->
          receipt_v1 ~id ~created frame.payload
      | V2 { created; actor } -> receipt_v2 ~created ~actor frame.payload
      | V1 { acknowledged = false; _ } | Raw -> Skip)
  | _ -> Skip

(* ----------------------------------------------------------------- upstream *)

type upstream = {
  forward : Mesh_wire.frame option;
  reply : string option;
  wake : bool;
}

let nothing = { forward = None; reply = None; wake = false }

let binary (b : A.binding) data =
  match b.input with
  | Raw -> { nothing with forward = Some { kind = 'D'; payload = data } }
  | V1 _ | V2 _ ->
      let accepted =
        match b.input with
        | V1 { acknowledged; _ } -> acknowledged
        | V2 _ -> true
        | Raw -> false
      in
      let n = String.length data in
      if
        accepted && n >= 5 && n <= 65540
        &&
        let seq = String.get_int32_be data 0 in
        Int32.compare seq 0l > 0
      then { nothing with forward = Some { kind = 'I'; payload = data } }
      else
        {
          nothing with
          reply = Some {|{"t": "input_rejected", "reason": "invalid_frame"}|};
        }

let python_int (v : Yojson.Safe.t) =
  match v with
  | `Int n -> Some n
  | `Float f when Float.is_finite f && Float.abs f < 0x1p62 ->
      Some (Float.to_int f)
  | `Float _ | `Null | `Bool _ | `Intlit _ | `String _ | `Assoc _ | `List _ ->
      None

let client_id_ok s =
  let n = String.length s in
  n >= 8 && n <= 96
  && String.for_all
       (function
         | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | ':' | '-' -> true
         | _ -> false)
       s

(* A browser control, decoded once. *)
type control =
  | Resize of {
      rows : int;
      cols : int;
      size : [ `Claim | `Take | `Keep ] option;
    }
  | Lease of { client_id : string; dirty : bool }  (** the v1 lease form *)

(* server.browser_control_frame, before it becomes bytes *)
let browser_control ~pty_size v =
  let rc get =
    match (python_int (get "rows"), python_int (get "cols")) with
    | Some rows, Some cols -> Some (rows, cols)
    | _ -> None
  in
  match Term_json.exact_fields [ "t"; "rows"; "cols" ] v with
  | Some get when get "t" = `String "r" ->
      Option.map
        (fun (rows, cols) ->
          Resize { rows; cols; size = (if pty_size then Some `Claim else None) })
        (rc get)
  | Some _ | None -> (
      match Term_json.exact_fields [ "t"; "rows"; "cols"; "size" ] v with
      | Some get when pty_size && get "t" = `String "r" -> (
          let size =
            match get "size" with
            | `String "take" -> Some `Take
            | `String "keep" -> Some `Keep
            | _ -> None
          in
          match (size, rc get) with
          | Some size, Some (rows, cols) ->
              Some (Resize { rows; cols; size = Some size })
          | _ -> None)
      | Some _ | None -> (
          match Term_json.exact_fields [ "t"; "client_id"; "dirty" ] v with
          | Some get when get "t" = `String "h" -> (
              match (get "client_id", get "dirty") with
              | `String id, `Bool dirty when client_id_ok id ->
                  Some (Lease { client_id = id; dirty })
              | _ -> None)
          | Some _ | None -> None))

let control_frame = function
  | Resize { rows; cols; size } ->
      let size =
        match size with
        | None -> []
        | Some `Claim -> [ ("size", `String "claim") ]
        | Some `Take -> [ ("size", `String "take") ]
        | Some `Keep -> [ ("size", `String "keep") ]
      in
      {
        Mesh_wire.kind = 'R';
        payload =
          Term_json.to_string
            (`Assoc ([ ("rows", `Int rows); ("cols", `Int cols) ] @ size));
      }
  | Lease { client_id; dirty } ->
      {
        kind = 'H';
        payload =
          Term_json.to_string
            (`Assoc [ ("client_id", `String client_id); ("dirty", `Bool dirty) ]);
      }

(* server._ack_v2_h *)
let v2_lease (actor : N.actor) v =
  match Term_json.exact_fields [ "t"; "slot"; "generation"; "dirty" ] v with
  | Some get when get "t" = `String "h" -> (
      match (get "slot", get "generation", get "dirty") with
      | `Int slot, `Int generation, `Bool dirty
        when slot = N.Slot.to_int actor.slot
             && generation = N.Generation.to_int actor.generation ->
          Some
            ( {
                Mesh_wire.kind = 'H';
                payload =
                  Term_json.to_string
                    (`Assoc
                       [
                         ("slot", `Int slot);
                         ("generation", `Int generation);
                         ("dirty", `Bool dirty);
                       ]);
              },
              dirty )
      | _ -> None)
  | Some _ | None -> None

let text (b : A.binding) message =
  match Term_json.decode message with
  | Error `Invalid -> nothing
  | Ok v -> (
      let v2 =
        match b.input with
        | V2 { actor; _ } -> v2_lease actor v
        | V1 _ | Raw -> None
      in
      match v2 with
      | Some (frame, dirty) ->
          { nothing with forward = Some frame; wake = not dirty }
      | None -> (
          (* server.attached_control, then ws_term's own condition on H *)
          match browser_control ~pty_size:b.pty_size v with
          | None -> nothing
          | Some (Resize { size; _ } as c) ->
              if b.limited && size <> Some `Take then nothing
              else { nothing with forward = Some (control_frame c) }
          | Some (Lease { dirty; _ } as c) ->
              let allowed =
                b.human_input_lease
                &&
                match b.input with
                | Raw -> true
                | V1 { acknowledged; _ } -> acknowledged
                | V2 _ -> false
              in
              if allowed then
                {
                  nothing with
                  forward = Some (control_frame c);
                  wake = not dirty;
                }
              else nothing))
