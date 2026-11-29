(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Incarnation = struct
  type t = float

  let of_float f = if Float.is_finite f && f > 0.0 then Some f else None
  let to_float t = t
  let equal = Float.equal
end

let all_chars p s = String.for_all p s
let is_digit = function '0' .. '9' -> true | _ -> false

module Ack_id = struct
  type t = string

  let of_string s =
    let n = String.length s in
    if
      n >= 16 && n <= 96
      && all_chars
           (function
             | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '-' -> true
             | _ -> false)
           s
    then Some s
    else None

  let to_string t = t
end

module Slot = struct
  type t = int

  let of_int n = if n >= 0 && n < 64 then Some n else None
  let to_int t = t
end

module Generation = struct
  type t = int

  let max = (1 lsl 53) - 1
  let of_int n = if n > 0 && n <= max then Some n else None
  let to_int t = t
end

module Actor_nonce = struct
  type t = string

  let of_string s =
    if
      String.length s = 32
      && all_chars (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false) s
    then Some s
    else None

  let to_string t = t
end

type actor = { slot : Slot.t; generation : Generation.t; nonce : Actor_nonce.t }

type ack =
  | Unacknowledged
  | V1 of { id : Ack_id.t; created : Incarnation.t }
  | V2_new of { created : Incarnation.t }
  | V2_resume of { created : Incarnation.t; actor : actor }

type t = {
  created : Incarnation.t option;
  pty_size : bool;
  ack : ack;
  replay_geometry : bool;
}

type refusal =
  | Invalid_incarnation
  | Websocket_expected
  | Invalid_negotiation
  | Invalid_v2_binding
  | Invalid_ack_incarnation
  | Invalid_v2_actor
  | Invalid_v1_binding
  | Conflicting_incarnation

let refusal_text = function
  | Invalid_incarnation -> "Invalid terminal incarnation"
  | Websocket_expected -> "WebSocket expected"
  | Invalid_negotiation -> "Invalid acknowledged input negotiation"
  | Invalid_v2_binding -> "Invalid acknowledged input v2 binding"
  | Invalid_ack_incarnation -> "Invalid acknowledged input incarnation"
  | Invalid_v2_actor -> "Invalid acknowledged input v2 actor"
  | Invalid_v1_binding -> "Invalid acknowledged input binding"
  | Conflicting_incarnation -> "Conflicting terminal incarnation"

(* ------------------------------------------------------- Python's float(str) *)

let is_py_space = function
  | ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c' | '\x1c' .. '\x1f' -> true
  | _ -> false

let strip s =
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && is_py_space s.[!i] do
    incr i
  done;
  while !j > !i && is_py_space s.[!j - 1] do
    decr j
  done;
  String.sub s !i (!j - !i)

(* digit (_? digit)* from [i]: the index after it, or [i] when there is none *)
let digitpart s i =
  let n = String.length s in
  if i >= n || not (is_digit s.[i]) then i
  else
    let rec go k =
      if k < n && is_digit s.[k] then go (k + 1)
      else if k + 1 < n && s.[k] = '_' && is_digit s.[k + 1] then go (k + 2)
      else k
    in
    go (i + 1)

let python_float raw =
  let s = strip raw in
  let n = String.length s in
  let body, negative =
    if n > 0 && (s.[0] = '+' || s.[0] = '-') then
      (String.sub s 1 (n - 1), s.[0] = '-')
    else (s, false)
  in
  let sign f = if negative then -.f else f in
  match String.lowercase_ascii body with
  | "inf" | "infinity" -> Some (sign Float.infinity)
  | "nan" -> Some Float.nan
  | _ ->
      let n = String.length body in
      let after_int = digitpart body 0 in
      let int_digits = after_int > 0 in
      let after_frac, frac_digits =
        if after_int < n && body.[after_int] = '.' then
          let e = digitpart body (after_int + 1) in
          (e, e > after_int + 1)
        else (after_int, false)
      in
      let after_exp =
        if
          (int_digits || frac_digits)
          && after_frac < n
          && (body.[after_frac] = 'e' || body.[after_frac] = 'E')
        then
          let k = after_frac + 1 in
          let k =
            if k < n && (body.[k] = '+' || body.[k] = '-') then k + 1 else k
          in
          let e = digitpart body k in
          if e > k then e else -1
        else after_frac
      in
      if (int_digits || frac_digits) && after_exp = n then
        let cleaned = String.concat "" (String.split_on_char '_' body) in
        Option.map sign (float_of_string_opt cleaned)
      else None

(* ---------------------------------------------------------------- negotiation *)

let ( let* ) = Result.bind
let require cond refusal = if cond then Ok () else Error refusal

let ack_keys =
  [
    "input_ack";
    "input_ack_mode";
    "input_ack_created";
    "input_ack_slot";
    "input_ack_generation";
    "input_ack_nonce";
    "input_ack_id";
  ]

module Keys = Set.Make (String)

let starts_with_input_ack k =
  String.length k >= 9 && String.sub k 0 9 = "input_ack"

(* [0-9]+(\.[0-9]+)? *)
let ack_created_text s =
  match String.index_opt s '.' with
  | None -> s <> "" && all_chars is_digit s
  | Some i ->
      let a = String.sub s 0 i
      and b = String.sub s (i + 1) (String.length s - i - 1) in
      a <> "" && b <> "" && all_chars is_digit a && all_chars is_digit b

let incarnation_of_text refusal s =
  match Option.bind (python_float s) Incarnation.of_float with
  | Some c -> Ok c
  | None -> Error refusal

let parse_created q =
  if not (Term_query.mem q "created") then Ok None
  else
    match Term_query.all q "created" with
    | [ v ] ->
        Result.map Option.some (incarnation_of_text Invalid_incarnation v)
    | [] | _ :: _ :: _ -> Error Invalid_incarnation

let parse_ack q =
  let keys = Term_query.keys q in
  let present =
    Keys.of_list (List.filter (fun k -> List.mem k ack_keys) keys)
  in
  let* () =
    require
      (not
         (List.exists
            (fun k -> starts_with_input_ack k && not (List.mem k ack_keys))
            keys
         || Keys.exists (fun k -> List.length (Term_query.all q k) <> 1) present
         || (not (Keys.is_empty present))
            && not
                 (List.mem
                    (Term_query.first q "input_ack")
                    [ Some "1"; Some "2" ])))
      Invalid_negotiation
  in
  let mode = Term_query.first q "input_ack" in
  let get k = Term_query.first q k in
  let ack_created = get "input_ack_created" in
  match mode with
  | Some "2" -> (
      let v2_mode = get "input_ack_mode" in
      let allowed =
        Keys.of_list
          (if v2_mode = Some "new" then
             [ "input_ack"; "input_ack_mode"; "input_ack_created" ]
           else
             [
               "input_ack";
               "input_ack_mode";
               "input_ack_created";
               "input_ack_slot";
               "input_ack_generation";
               "input_ack_nonce";
             ])
      in
      let* text =
        match (v2_mode, ack_created) with
        | (Some "new" | Some "resume"), Some text
          when Keys.equal present allowed && ack_created_text text ->
            Ok text
        | _ -> Error Invalid_v2_binding
      in
      let* created = incarnation_of_text Invalid_ack_incarnation text in
      match v2_mode with
      | Some "resume" -> (
          let slot = Option.value (get "input_ack_slot") ~default:""
          and generation = Option.value (get "input_ack_generation") ~default:""
          and nonce = Option.value (get "input_ack_nonce") ~default:"" in
          let canonical_slot =
            String.length slot <= 2
            && slot <> "" && all_chars is_digit slot
            && (slot = "0" || slot.[0] <> '0')
          and canonical_generation =
            String.length generation <= 16
            && generation <> ""
            && all_chars is_digit generation
            && generation.[0] <> '0'
          in
          let actor =
            if canonical_slot && canonical_generation then
              match
                ( Slot.of_int (int_of_string slot),
                  Generation.of_int (int_of_string generation),
                  Actor_nonce.of_string nonce )
              with
              | Some slot, Some generation, Some nonce ->
                  Some { slot; generation; nonce }
              | _ -> None
            else None
          in
          match actor with
          | Some actor -> Ok (V2_resume { created; actor })
          | None -> Error Invalid_v2_actor)
      | _ -> Ok (V2_new { created }))
  | Some "1" -> (
      let* () =
        require
          (Keys.equal present
             (Keys.of_list [ "input_ack"; "input_ack_id"; "input_ack_created" ]))
          Invalid_v1_binding
      in
      match
        (Option.bind (get "input_ack_id") Ack_id.of_string, ack_created)
      with
      | Some id, Some text when ack_created_text text ->
          let* created = incarnation_of_text Invalid_ack_incarnation text in
          Ok (V1 { id; created })
      | _ -> Error Invalid_v1_binding)
  | _ ->
      (* unreachable after the first check, kept as ws_term has it *)
      if Keys.is_empty present then Ok Unacknowledged
      else Error Invalid_negotiation

let ack_created = function
  | Unacknowledged -> None
  | V1 { created; _ } | V2_new { created } | V2_resume { created; _ } ->
      Some created

let negotiate q ~upgrade =
  let* created = parse_created q in
  let* key =
    match upgrade with Ok key -> Ok key | Error _ -> Error Websocket_expected
  in
  let pty_size = Term_query.first q "pty_size" = Some "1" in
  let* ack = parse_ack q in
  let* () =
    match (created, ack_created ack) with
    | Some c, Some a when not (Incarnation.equal c a) ->
        Error Conflicting_incarnation
    | _ -> Ok ()
  in
  let replay_geometry = Term_query.first q "replay_geometry" = Some "1" in
  Ok (key, { created; pty_size; ack; replay_geometry })
