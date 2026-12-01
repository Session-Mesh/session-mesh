(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = Int of int | Float of float

let bound = 1 lsl 61

let of_float f = if Float.is_finite f then Some (Float f) else None

let of_json : Yojson.Safe.t -> t option = function
  | `Int i when i > -bound && i < bound -> Some (Int i)
  | `Float f -> of_float f
  | _ -> None

let to_json = function Int i -> `Int i | Float f -> `Float f
let to_float = function Int i -> float_of_int i | Float f -> f

let cmp_float x y = if x < y then -1 else if x > y then 1 else 0

(* i against a finite f, without rounding i to a float *)
let cmp_int_float i f =
  if f >= 4.6e18 then -1
  else if f <= -4.6e18 then 1
  else
    let t = Float.trunc f in
    let ti = int_of_float t in
    if i < ti then -1
    else if i > ti then 1
    else
      let frac = f -. t in
      if frac > 0. then -1 else if frac < 0. then 1 else 0

let compare a b =
  match (a, b) with
  | Int x, Int y -> Int.compare x y
  | Float x, Float y -> cmp_float x y
  | Int i, Float f -> cmp_int_float i f
  | Float f, Int i -> -cmp_int_float i f

let equal a b = compare a b = 0

let sub a b =
  match (a, b) with
  | Int x, Int y -> Some (Int (x - y))
  | (Int _ | Float _), (Int _ | Float _) -> of_float (to_float a -. to_float b)

let of_int i = if i > -bound && i < bound then Some (Int i) else None
