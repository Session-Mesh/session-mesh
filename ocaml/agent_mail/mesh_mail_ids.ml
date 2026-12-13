(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let is_lower_hex c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')

module Hex32 = struct
  type t = string

  let of_string s =
    if String.length s = 32 && String.for_all is_lower_hex s then Some s
    else None

  let to_string s = s
  let equal = String.equal
  let compare = String.compare

  let random () =
    let raw =
      In_channel.with_open_bin "/dev/urandom" (fun ic ->
          really_input_string ic 16)
    in
    String.concat ""
      (List.map
         (fun c -> Printf.sprintf "%02x" (Char.code c))
         (List.of_seq (String.to_seq raw)))
end

module Name = struct
  type t = string

  let of_string s =
    let ok c =
      (c >= 'A' && c <= 'Z')
      || (c >= 'a' && c <= 'z')
      || (c >= '0' && c <= '9')
      || c = '_' || c = '-'
    in
    let n = String.length s in
    if n >= 1 && n <= 48 && String.for_all ok s then Some s else None

  let to_string s = s
  let equal = String.equal
end

module Stamp = struct
  type t = I of int | F of float

  let to_float = function I i -> float_of_int i | F f -> f
  let of_float f = if Float.is_finite f then Some (F f) else None

  let of_json = function
    | `Int i -> Some (I i)
    | `Float f when Float.is_finite f -> Some (F f)
    | _ -> None

  let to_json = function I i -> `Int i | F f -> `Float f
  let compare a b = Float.compare (to_float a) (to_float b)
  let equal a b = to_float a = to_float b
end

module Identity = struct
  type t = { name : Name.t; created : Stamp.t; agent : string }

  let make ~name ~created ~agent =
    if agent = "" then None else Some { name; created; agent }

  let of_json = function
    | `Assoc l
      when List.sort compare (List.map fst l) = [ "agent"; "created"; "id" ]
      -> (
        match
          (List.assoc "id" l, List.assoc "created" l, List.assoc "agent" l)
        with
        | `String n, c, `String agent -> (
            match (Name.of_string n, Stamp.of_json c) with
            | Some name, Some created -> make ~name ~created ~agent
            | _ -> None)
        | _ -> None)
    | _ -> None

  let to_json t =
    `Assoc
      [
        ("id", `String (Name.to_string t.name));
        ("created", Stamp.to_json t.created);
        ("agent", `String t.agent);
      ]

  let equal a b =
    Name.equal a.name b.name
    && Stamp.equal a.created b.created
    && String.equal a.agent b.agent
end

module Text = struct
  type t = string

  let max_bytes = 8192

  let of_string s =
    if s <> "" && String.length s <= max_bytes && String.is_valid_utf_8 s then
      Some s
    else None

  let to_string s = s
end

type kind = Message | Task

let kind_of_string = function
  | "message" -> Some Message
  | "task" -> Some Task
  | _ -> None

let kind_to_string = function Message -> "message" | Task -> "task"
