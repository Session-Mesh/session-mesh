(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

exception Bad_line

let is_space = function
  | 0x09 | 0x0A | 0x0B | 0x0C | 0x0D | 0x1C | 0x1D | 0x1E | 0x1F | 0x20 | 0x85
  | 0xA0 | 0x1680 | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 ->
      true
  | c -> c >= 0x2000 && c <= 0x200A

(* code points with their byte offsets *)
let fold_cps f acc s =
  let n = String.length s in
  let rec go i acc =
    if i >= n then acc
    else
      let d = String.get_utf_8_uchar s i in
      let len = Uchar.utf_decode_length d in
      go (i + len) (f acc i len (Uchar.to_int (Uchar.utf_decode_uchar d)))
  in
  go 0 acc

let words s =
  let cur = Buffer.create 16 in
  let acc = ref [] in
  let flush () =
    if Buffer.length cur > 0 then (
      acc := Buffer.contents cur :: !acc;
      Buffer.clear cur)
  in
  fold_cps
    (fun () i len cp ->
      if is_space cp then flush () else Buffer.add_substring cur s i len)
    () s;
  flush ();
  List.rev !acc

let lstrip s =
  let n = String.length s in
  let rec go i =
    if i >= n then n
    else
      let d = String.get_utf_8_uchar s i in
      if is_space (Uchar.to_int (Uchar.utf_decode_uchar d)) then
        go (i + Uchar.utf_decode_length d)
      else i
  in
  let i = go 0 in
  String.sub s i (n - i)

let strip s =
  let s = lstrip s in
  (* trailing: find the end after the last non-space code point *)
  let last =
    fold_cps (fun acc i len cp -> if is_space cp then acc else i + len) 0 s
  in
  String.sub s 0 last

let cp_length s = fold_cps (fun n _ _ _ -> n + 1) 0 s

let cp_prefix s n =
  if n <= 0 then ""
  else
    let stop =
      fold_cps
        (fun (count, stop) i len _ ->
          if count < n then (count + 1, i + len) else (count, stop))
        (0, 0) s
      |> snd
    in
    String.sub s 0 stop

let clip s n =
  let s = String.concat " " (words s) in
  if cp_length s <= n then s else cp_prefix s (n - 1) ^ "\xe2\x80\xa6"

let splitlines s =
  let n = String.length s in
  let out = ref [] in
  let start = ref 0 in
  let i = ref 0 in
  let cut j next =
    out := String.sub s !start (j - !start) :: !out;
    start := next;
    i := next
  in
  while !i < n do
    let c = s.[!i] in
    match c with
    | '\n' | '\x0b' | '\x0c' | '\x1c' | '\x1d' | '\x1e' -> cut !i (!i + 1)
    | '\r' ->
        if !i + 1 < n && s.[!i + 1] = '\n' then cut !i (!i + 2)
        else cut !i (!i + 1)
    | '\xc2' when !i + 1 < n && s.[!i + 1] = '\x85' -> cut !i (!i + 2)
    | '\xe2'
      when !i + 2 < n
           && s.[!i + 1] = '\x80'
           && (s.[!i + 2] = '\xa8' || s.[!i + 2] = '\xa9') ->
        cut !i (!i + 3)
    | _ -> incr i
  done;
  if !start < n then out := String.sub s !start (n - !start) :: !out;
  List.rev !out

let has_prefix ~prefix s =
  let lp = String.length prefix in
  String.length s >= lp && String.sub s 0 lp = prefix

let has_suffix ~suffix s =
  let ls = String.length suffix and l = String.length s in
  l >= ls && String.sub s (l - ls) ls = suffix

(* ---- datetime.fromisoformat *)

let is_digit c = c >= '0' && c <= '9'

let days_from_civil y m d =
  let y = if m <= 2 then y - 1 else y in
  let era = (if y >= 0 then y else y - 399) / 400 in
  let yoe = y - (era * 400) in
  let mp = (m + 9) mod 12 in
  let doy = (((153 * mp) + 2) / 5) + d - 1 in
  let doe = (yoe * 365) + (yoe / 4) - (yoe / 100) + doy in
  (era * 146097) + doe - 719468

let leap y = (y mod 4 = 0 && y mod 100 <> 0) || y mod 400 = 0

let days_in_month y m =
  match m with
  | 1 | 3 | 5 | 7 | 8 | 10 | 12 -> 31
  | 4 | 6 | 9 | 11 -> 30
  | _ -> if leap y then 29 else 28

exception Invalid

let fromisoformat_timestamp raw =
  (* s.replace("Z", "+00:00") *)
  let s =
    let b = Buffer.create (String.length raw) in
    String.iter
      (fun c ->
        if c = 'Z' then Buffer.add_string b "+00:00" else Buffer.add_char b c)
      raw;
    Buffer.contents b
  in
  let n = String.length s in
  let pos = ref 0 in
  let digits k =
    if !pos + k > n then raise Invalid;
    let v = ref 0 in
    for j = 0 to k - 1 do
      let c = s.[!pos + j] in
      if not (is_digit c) then raise Invalid;
      v := (!v * 10) + Char.code c - 48
    done;
    pos := !pos + k;
    !v
  in
  let peek () = if !pos < n then Some s.[!pos] else None in
  try
    let year = digits 4 in
    let extended = peek () = Some '-' in
    if extended then incr pos;
    let month = digits 2 in
    if extended then if peek () <> Some '-' then raise Invalid else incr pos;
    let day = digits 2 in
    if
      year < 1 || month < 1 || month > 12 || day < 1
      || day > days_in_month year month
    then raise Invalid;
    let hour = ref 0 and minute = ref 0 and second = ref 0 and micro = ref 0 in
    let offset = ref None in
    if !pos < n then (
      (* a single separator character (any code point) *)
      let d = String.get_utf_8_uchar s !pos in
      pos := !pos + Uchar.utf_decode_length d;
      hour := digits 2;
      let tcolon = peek () = Some ':' in
      let more () =
        if tcolon then
          if peek () = Some ':' then (
            incr pos;
            true)
          else false
        else match peek () with Some c when is_digit c -> true | _ -> false
      in
      if more () then (
        minute := digits 2;
        if more () then (
          second := digits 2;
          if peek () = Some '.' || peek () = Some ',' then (
            incr pos;
            let start = !pos in
            while !pos < n && is_digit s.[!pos] do
              incr pos
            done;
            let frac = String.sub s start (!pos - start) in
            if frac = "" then raise Invalid;
            let frac6 =
              if String.length frac >= 6 then String.sub frac 0 6
              else frac ^ String.make (6 - String.length frac) '0'
            in
            micro := int_of_string frac6)));
      if !hour > 23 || !minute > 59 || !second > 59 then raise Invalid;
      match peek () with
      | None -> ()
      | Some (('+' | '-') as sign) ->
          incr pos;
          let oh = digits 2 in
          let colon = peek () = Some ':' in
          let om, os =
            if colon then (
              incr pos;
              let om = digits 2 in
              if peek () = Some ':' then (
                incr pos;
                let os = digits 2 in
                (om, os))
              else (om, 0))
            else
              match peek () with
              | Some c when is_digit c -> (
                  let om = digits 2 in
                  match peek () with
                  | Some c when is_digit c ->
                      let os = digits 2 in
                      (om, os)
                  | _ -> (om, 0))
              | _ -> (0, 0)
          in
          (* fractional offset seconds, kept in microseconds *)
          let omicro = ref 0 in
          if peek () = Some '.' then (
            incr pos;
            let start = !pos in
            while !pos < n && is_digit s.[!pos] do
              incr pos
            done;
            if !pos = start then raise Invalid;
            let frac = String.sub s start (!pos - start) in
            let frac6 =
              if String.length frac >= 6 then String.sub frac 0 6
              else frac ^ String.make (6 - String.length frac) '0'
            in
            omicro := int_of_string frac6);
          if oh > 23 || om > 59 || os > 59 then raise Invalid;
          let total = (((oh * 3600) + (om * 60) + os) * 1_000_000) + !omicro in
          offset := Some (if sign = '-' then -total else total)
      | Some _ -> raise Invalid);
    if !pos <> n then raise Invalid;
    let days = days_from_civil year month day in
    let secs = (days * 86400) + (!hour * 3600) + (!minute * 60) + !second in
    match !offset with
    | Some off ->
        let total_us = (secs * 1_000_000) - off + !micro in
        Some (float_of_int total_us /. 1e6)
    | None ->
        (* naive: local time, as datetime.timestamp() reads it *)
        let tm =
          {
            Unix.tm_sec = !second;
            tm_min = !minute;
            tm_hour = !hour;
            tm_mday = day;
            tm_mon = month - 1;
            tm_year = year - 1900;
            tm_wday = 0;
            tm_yday = 0;
            tm_isdst = false;
          }
        in
        let t, _ = Unix.mktime tm in
        let total_us = (int_of_float t * 1_000_000) + !micro in
        Some (float_of_int total_us /. 1e6)
  with Invalid | Failure _ | Unix.Unix_error _ -> None

(* ---- JSON as Python reads it *)

let get d k =
  match d with
  | `Assoc l -> ( match List.assoc_opt k l with Some v -> v | None -> `Null)
  | _ -> raise Bad_line

let get_or d k default =
  match d with
  | `Assoc l -> ( match List.assoc_opt k l with Some v -> v | None -> default)
  | _ -> raise Bad_line

let has_key d k =
  match d with `Assoc l -> List.mem_assoc k l | _ -> raise Bad_line

let truthy : Yojson.Safe.t -> bool = function
  | `Null -> false
  | `Bool b -> b
  | `Int i -> i <> 0
  | `Intlit _ -> true
  | `Float f -> f <> 0.
  | `String s -> s <> ""
  | `List l -> l <> []
  | `Assoc l -> l <> []

let ( ||| ) a b = if truthy a then a else b
let is_str = function `String _ -> true | _ -> false
let str_exn = function `String s -> s | _ -> raise Bad_line
let int_or_zero = function `Int i -> i | _ -> 0

let num_or_zero v =
  match v with
  | `Null | `Bool false -> 0
  | `Int i -> i
  | `Float f -> int_of_float f
  | `Bool true -> 1
  | `Intlit _ -> 0
  | _ -> if truthy v then raise Bad_line else 0

let rec py_str : Yojson.Safe.t -> string = function
  | `Null -> "None"
  | `Bool true -> "True"
  | `Bool false -> "False"
  | `Int i -> string_of_int i
  | `Intlit s -> s
  | `Float f -> Printf.sprintf "%.17g" f
  | `String s -> s
  | `List l -> "[" ^ String.concat ", " (List.map py_repr l) ^ "]"
  | `Assoc l ->
      "{"
      ^ String.concat ", "
          (List.map (fun (k, v) -> "'" ^ k ^ "': " ^ py_repr v) l)
      ^ "}"

and py_repr = function `String s -> "'" ^ s ^ "'" | v -> py_str v
