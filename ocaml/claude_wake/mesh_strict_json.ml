(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type profile = Settings_file | Request_frame
type error = Invalid of string | Lone_surrogate

let error_message = function
  | Invalid m -> "not JSON: " ^ m
  | Lone_surrogate -> "a lone surrogate escape"

let max_depth = Mesh_jsonl_value.default_limits.max_depth
let max_integer_digits = 4300

exception Bad of string

let fail at what = raise (Bad (Printf.sprintf "%s at byte %d" what at))

let is_hex = function
  | '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true
  | _ -> false

let is_digit = function '0' .. '9' -> true | _ -> false

(* Each function takes the index of the first byte to read and returns the
   index after what it read. Returns whether a lone surrogate escape was read
   (the grammar allows it; what a profile makes of it is the caller's). *)
let check_exn profile text =
  let n = String.length text in
  let lone = ref false in
  let peek i = if i < n then Some text.[i] else None in
  let rec ws i =
    match peek i with Some (' ' | '\t' | '\n' | '\r') -> ws (i + 1) | _ -> i
  in
  let expect i c =
    if peek i = Some c then i + 1 else fail i (Printf.sprintf "expected '%c'" c)
  in
  let literal i word =
    let l = String.length word in
    if i + l <= n && String.sub text i l = word then i + l
    else fail i "invalid literal"
  in
  let digits i =
    let rec go j = if j < n && is_digit text.[j] then go (j + 1) else j in
    let j = go i in
    if j = i then fail i "expected a digit" else j
  in
  let number i =
    let i = if peek i = Some '-' then i + 1 else i in
    let start = i in
    let i =
      match peek i with
      | Some '0' -> i + 1
      | Some '1' .. '9' -> digits i
      | _ -> fail i "invalid number"
    in
    let integer_digits = i - start in
    let i, fraction =
      if peek i = Some '.' then (digits (i + 1), true) else (i, false)
    in
    match peek i with
    | Some ('e' | 'E') ->
        let i = i + 1 in
        let i = match peek i with Some ('+' | '-') -> i + 1 | _ -> i in
        digits i
    | _ ->
        (* json.loads reads an integer literal with int(), which refuses more
           than 4300 digits by default; a float has no such limit. *)
        if (not fraction) && integer_digits > max_integer_digits then
          fail start "an integer of more than 4300 digits";
        i
  in
  (* A string from its opening quote; [key] collects its UTF-16 code units
     (each as two bytes) when it is an object key: a lone surrogate is kept as
     its own unit, so two keys are the same only when their text is. *)
  let string ?key i =
    let add_unit u =
      match key with
      | None -> ()
      | Some b ->
          Buffer.add_char b (Char.chr (u lsr 8));
          Buffer.add_char b (Char.chr (u land 0xff))
    in
    let add_uchar u =
      let c = Uchar.to_int u in
      if c < 0x10000 then add_unit c
      else
        let c = c - 0x10000 in
        add_unit (0xD800 lor (c lsr 10));
        add_unit (0xDC00 lor (c land 0x3ff))
    in
    let rec go i =
      if i >= n then fail i "unterminated string"
      else
        match text.[i] with
        | '"' -> i + 1
        | '\000' .. '\031' -> fail i "a raw control character in a string"
        | '\\' -> (
            match peek (i + 1) with
            | Some '"' ->
                add_unit 0x22;
                go (i + 2)
            | Some '\\' ->
                add_unit 0x5c;
                go (i + 2)
            | Some '/' ->
                add_unit 0x2f;
                go (i + 2)
            | Some 'b' ->
                add_unit 0x08;
                go (i + 2)
            | Some 'f' ->
                add_unit 0x0c;
                go (i + 2)
            | Some 'n' ->
                add_unit 0x0a;
                go (i + 2)
            | Some 'r' ->
                add_unit 0x0d;
                go (i + 2)
            | Some 't' ->
                add_unit 0x09;
                go (i + 2)
            | Some 'u' ->
                if
                  i + 6 <= n
                  && is_hex text.[i + 2]
                  && is_hex text.[i + 3]
                  && is_hex text.[i + 4]
                  && is_hex text.[i + 5]
                then begin
                  let unit_at j = int_of_string ("0x" ^ String.sub text j 4) in
                  let u = unit_at (i + 2) in
                  let low_next =
                    i + 12 <= n
                    && text.[i + 6] = '\\'
                    && text.[i + 7] = 'u'
                    && is_hex text.[i + 8]
                    && is_hex text.[i + 9]
                    && is_hex text.[i + 10]
                    && is_hex text.[i + 11]
                    &&
                    let l = unit_at (i + 8) in
                    l >= 0xDC00 && l <= 0xDFFF
                  in
                  if u >= 0xD800 && u <= 0xDBFF && low_next then begin
                    add_unit u;
                    add_unit (unit_at (i + 8));
                    go (i + 12)
                  end
                  else begin
                    if u >= 0xD800 && u <= 0xDFFF then lone := true;
                    add_unit u;
                    go (i + 6)
                  end
                end
                else fail i "invalid \\u escape"
            | _ -> fail i "invalid escape")
        | _ ->
            let d = String.get_utf_8_uchar text i in
            if not (Uchar.utf_decode_is_valid d) then fail i "not UTF-8";
            add_uchar (Uchar.utf_decode_uchar d);
            go (i + Uchar.utf_decode_length d)
    in
    go (expect i '"')
  in
  let rec value depth i =
    match peek i with
    | Some '{' -> obj (depth + 1) (i + 1)
    | Some '[' -> arr (depth + 1) (i + 1)
    | Some '"' -> string i
    | Some 't' -> literal i "true"
    | Some 'f' -> literal i "false"
    | Some 'n' -> literal i "null"
    | Some ('-' | '0' .. '9') -> number i
    | Some _ -> fail i "invalid value"
    | None -> fail i "unexpected end"
  and obj depth i =
    if depth > max_depth then fail i "nested too deeply";
    let seen = Hashtbl.create 8 in
    let i = ws i in
    if peek i = Some '}' then i + 1
    else
      let rec member i =
        let j =
          match profile with
          | Settings_file -> string (ws i)
          | Request_frame ->
              let key = Buffer.create 16 in
              let j = string ~key (ws i) in
              let k = Buffer.contents key in
              if Hashtbl.mem seen k then fail i "a duplicated key";
              Hashtbl.add seen k ();
              j
        in
        let j = value depth (ws (expect (ws j) ':')) in
        let j = ws j in
        match peek j with
        | Some ',' -> member (j + 1)
        | Some '}' -> j + 1
        | _ -> fail j "expected ',' or '}'"
      in
      member i
  and arr depth i =
    if depth > max_depth then fail i "nested too deeply";
    let i = ws i in
    if peek i = Some ']' then i + 1
    else
      let rec element i =
        let j = ws (value depth (ws i)) in
        match peek j with
        | Some ',' -> element (j + 1)
        | Some ']' -> j + 1
        | _ -> fail j "expected ',' or ']'"
      in
      element i
  in
  let i = ws (value 0 (ws 0)) in
  if i <> n then fail i "data after the value";
  !lone

let check profile text =
  match check_exn profile text with
  | exception Bad m -> Error (Invalid m)
  | lone -> (
      match profile with
      | Request_frame when lone -> Error Lone_surrogate
      | Request_frame | Settings_file -> Ok ())

let decode profile ~max_bytes text =
  if String.length text > max_bytes then Error (Invalid "too large")
  else
    match check profile text with
    | Error _ as e -> e
    | Ok () -> (
        let limits = { Mesh_jsonl_value.default_limits with max_bytes } in
        match Mesh_jsonl_value.decode limits text with
        | Ok json -> Ok json
        | Error e -> Error (Invalid (Mesh_jsonl_value.error_message e)))
