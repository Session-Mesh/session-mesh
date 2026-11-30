(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t =
  | Null
  | Bool of bool
  | Int of int
  | Float of float
  | String of string
  | List of t list
  | Object of (string * t) list

type error =
  | Syntax of int
  | Invalid_utf8
  | Duplicate_key of string
  | Lone_surrogate
  | Integer_too_large
  | Float_overflow
  | Non_finite
  | Too_deep

let max_depth = 512

exception Fail of error

let valid_utf8 s =
  let n = String.length s in
  let rec go i =
    if i >= n then true
    else
      let d = String.get_utf_8_uchar s i in
      Uchar.utf_decode_is_valid d && go (i + Uchar.utf_decode_length d)
  in
  go 0

let decode text =
  let n = String.length text in
  let pos = ref 0 in
  let fail () = raise (Fail (Syntax !pos)) in
  (* An error Python's json.loads may read past (every one but Syntax and
     Too_deep) is recorded and the parse goes on: Python refuses a text that
     is not JSON further on, so a syntax error anywhere wins. *)
  let deferred = ref None in
  let defer e = if !deferred = None then deferred := Some e in
  let peek () = if !pos < n then Some text.[!pos] else None in
  let skip_ws () =
    while
      !pos < n
      && match text.[!pos] with ' ' | '\t' | '\n' | '\r' -> true | _ -> false
    do
      incr pos
    done
  in
  let expect c = if peek () = Some c then incr pos else fail () in
  let literal word value =
    let l = String.length word in
    if !pos + l <= n && String.sub text !pos l = word then (
      pos := !pos + l;
      value)
    else fail ()
  in
  let hex4 () =
    if !pos + 4 > n then fail ();
    let v = ref 0 in
    for k = 0 to 3 do
      let c = text.[!pos + k] in
      let d =
        match c with
        | '0' .. '9' -> Char.code c - 48
        | 'a' .. 'f' -> Char.code c - 87
        | 'A' .. 'F' -> Char.code c - 55
        | _ -> fail ()
      in
      v := (!v * 16) + d
    done;
    pos := !pos + 4;
    !v
  in
  let string_ () =
    expect '"';
    let b = Buffer.create 16 in
    let rec loop () =
      if !pos >= n then fail ();
      let c = text.[!pos] in
      if c = '"' then incr pos
      else if Char.code c < 0x20 then fail ()
      else if c = '\\' then (
        incr pos;
        if !pos >= n then fail ();
        let e = text.[!pos] in
        incr pos;
        (match e with
        | '"' -> Buffer.add_char b '"'
        | '\\' -> Buffer.add_char b '\\'
        | '/' -> Buffer.add_char b '/'
        | 'b' -> Buffer.add_char b '\b'
        | 'f' -> Buffer.add_char b '\012'
        | 'n' -> Buffer.add_char b '\n'
        | 'r' -> Buffer.add_char b '\r'
        | 't' -> Buffer.add_char b '\t'
        | 'u' ->
            let u = hex4 () in
            if u >= 0xD800 && u <= 0xDBFF then
              if !pos + 6 <= n && text.[!pos] = '\\' && text.[!pos + 1] = 'u'
              then (
                pos := !pos + 2;
                let lo = hex4 () in
                if lo >= 0xDC00 && lo <= 0xDFFF then
                  Buffer.add_utf_8_uchar b
                    (Uchar.of_int
                       (0x10000 + ((u - 0xD800) lsl 10) + (lo - 0xDC00)))
                else (
                  (* Python reads the second escape on its own *)
                  defer Lone_surrogate;
                  pos := !pos - 6))
              else defer Lone_surrogate
            else if u >= 0xDC00 && u <= 0xDFFF then defer Lone_surrogate
            else Buffer.add_utf_8_uchar b (Uchar.of_int u)
        | _ -> fail ());
        loop ())
      else (
        Buffer.add_char b c;
        incr pos;
        loop ())
    in
    loop ();
    Buffer.contents b
  in
  let digits () =
    let start = !pos in
    while !pos < n && text.[!pos] >= '0' && text.[!pos] <= '9' do
      incr pos
    done;
    if !pos = start then fail ()
  in
  let non_finite () =
    let at word =
      let l = String.length word in
      !pos + l <= n && String.sub text !pos l = word
    in
    let word = if at "NaN" then 3 else if at "Infinity" then 8 else fail () in
    pos := !pos + word;
    defer Non_finite;
    Float 0.
  in
  let number_body start =
    (match peek () with
    | Some '0' -> incr pos
    | Some '1' .. '9' -> digits ()
    | _ -> fail ());
    let is_float = ref false in
    if peek () = Some '.' then (
      is_float := true;
      incr pos;
      digits ());
    (match peek () with
    | Some ('e' | 'E') ->
        is_float := true;
        incr pos;
        (match peek () with Some ('+' | '-') -> incr pos | _ -> ());
        digits ()
    | _ -> ());
    let s = String.sub text start (!pos - start) in
    if !is_float then
      let f = float_of_string s in
      if Float.is_finite f then Float f
      else (
        defer Float_overflow;
        Float 0.)
    else
      match int_of_string_opt s with
      | Some i -> Int i
      | None ->
          defer Integer_too_large;
          Int 0
  in
  let number () =
    let start = !pos in
    if peek () = Some '-' then incr pos;
    if peek () = Some 'I' then non_finite () else number_body start
  in
  (* [depth] counts the arrays and objects around the value, this one
     included when it is one; a scalar adds no level. *)
  let rec value depth =
    let enter () = if depth > max_depth then raise (Fail Too_deep) in
    skip_ws ();
    match peek () with
    | Some '{' ->
        enter ();
        incr pos;
        skip_ws ();
        if peek () = Some '}' then (
          incr pos;
          Object [])
        else
          let seen = Hashtbl.create 8 in
          let rec members acc =
            skip_ws ();
            let k = string_ () in
            let duplicate = Hashtbl.mem seen k in
            if duplicate then defer (Duplicate_key k) else Hashtbl.add seen k ();
            skip_ws ();
            expect ':';
            let v = value (depth + 1) in
            skip_ws ();
            let acc = if duplicate then acc else (k, v) :: acc in
            match peek () with
            | Some ',' ->
                incr pos;
                members acc
            | Some '}' ->
                incr pos;
                Object (List.rev acc)
            | _ -> fail ()
          in
          members []
    | Some '[' ->
        enter ();
        incr pos;
        skip_ws ();
        if peek () = Some ']' then (
          incr pos;
          List [])
        else
          let rec items acc =
            let v = value (depth + 1) in
            skip_ws ();
            match peek () with
            | Some ',' ->
                incr pos;
                items (v :: acc)
            | Some ']' ->
                incr pos;
                List (List.rev (v :: acc))
            | _ -> fail ()
          in
          items []
    | Some '"' -> String (string_ ())
    | Some 't' -> literal "true" (Bool true)
    | Some 'f' -> literal "false" (Bool false)
    | Some 'n' -> literal "null" Null
    | Some ('-' | '0' .. '9') -> number ()
    | Some ('N' | 'I') -> non_finite ()
    | _ -> fail ()
  in
  match
    let v = value 1 in
    skip_ws ();
    if !pos <> n then fail () else v
  with
  | exception Fail e -> Error e
  | v -> (
      if
        (* invalid UTF-8 only inside strings here: elsewhere it is Syntax *)
        not (valid_utf8 text)
      then Error Invalid_utf8
      else match !deferred with Some e -> Error e | None -> Ok v)

let python_may_read = function
  | Syntax _ -> false
  | Invalid_utf8 | Duplicate_key _ | Lone_surrogate | Integer_too_large
  | Float_overflow | Non_finite | Too_deep ->
      true

let error_message = function
  | Syntax at -> Printf.sprintf "not JSON at byte %d" at
  | Invalid_utf8 -> "invalid UTF-8"
  | Duplicate_key k -> Printf.sprintf "duplicate key %S" k
  | Lone_surrogate -> "lone surrogate"
  | Integer_too_large -> "integer beyond 63 bits"
  | Float_overflow -> "number overflowing a float"
  | Non_finite -> "NaN or Infinity"
  | Too_deep -> "nesting too deep"

(* Python's repr of a finite float (Py_DTSF_ADD_DOT_0, repr mode). *)
let float_repr x =
  if x = 0. then if 1. /. x < 0. then "-0.0" else "0.0"
  else
    (* The shortest digit string that reads back as [x]. Printf gives the
       closest decimal at each length, but below a power of two the interval
       that reads back as [x] is asymmetric, and a neighbouring decimal can
       read back where the closest one does not: Python's repr takes it. *)
    let ax = Float.abs x in
    let reads_back digits exponent =
      float_of_string
        (Printf.sprintf "%se%d" digits (exponent - String.length digits + 1))
      = ax
    in
    (* [digits] plus or minus one in its last place, with the exponent of its
       first digit. *)
    let step digits exponent delta =
      let b = Bytes.of_string digits in
      let rec go i =
        if i < 0 then false
        else
          let c = Char.code (Bytes.get b i) - 48 + delta in
          if c >= 0 && c <= 9 then (
            Bytes.set b i (Char.chr (c + 48));
            true)
          else (
            Bytes.set b i (if delta > 0 then '0' else '9');
            go (i - 1))
      in
      if not (go (Bytes.length b - 1)) then None
      else
        let d = Bytes.to_string b in
        if delta > 0 && d.[0] = '0' then Some ("1" ^ d, exponent + 1)
        else if delta < 0 && d.[0] = '0' then
          Some (String.sub d 1 (String.length d - 1) ^ "9", exponent - 1)
        else Some (d, exponent)
    in
    let rec shortest p =
      let s = Printf.sprintf "%.*e" p ax in
      let epos = String.index s 'e' in
      let digits =
        String.concat "" (String.split_on_char '.' (String.sub s 0 epos))
      in
      let exponent =
        int_of_string (String.sub s (epos + 1) (String.length s - epos - 1))
      in
      let near = List.filter_map (step digits exponent) [ 1; -1 ] in
      match
        List.find_opt (fun (d, e) -> reads_back d e) ((digits, exponent) :: near)
      with
      | Some found -> found
      | None -> if p >= 16 then (digits, exponent) else shortest (p + 1)
    in
    let digits, exponent = shortest 0 in
    let neg = x < 0. in
    let digits =
      let l = ref (String.length digits) in
      while !l > 1 && digits.[!l - 1] = '0' do
        decr l
      done;
      String.sub digits 0 !l
    in
    let nd = String.length digits in
    let decpt = exponent + 1 in
    let body =
      if decpt <= -4 || decpt > 16 then
        let rest = String.sub digits 1 (nd - 1) in
        Printf.sprintf "%c%se%c%02d" digits.[0]
          (if rest = "" then "" else "." ^ rest)
          (if exponent < 0 then '-' else '+')
          (abs exponent)
      else if decpt <= 0 then "0." ^ String.make (-decpt) '0' ^ digits
      else if decpt >= nd then digits ^ String.make (decpt - nd) '0' ^ ".0"
      else String.sub digits 0 decpt ^ "." ^ String.sub digits decpt (nd - decpt)
    in
    if neg then "-" ^ body else body

type layout = Compact | Indent2

let add_string b ~ensure_ascii s =
  Buffer.add_char b '"';
  let u4 c = Buffer.add_string b (Printf.sprintf "\\u%04x" c) in
  let n = String.length s in
  let rec go i =
    if i < n then (
      let d = String.get_utf_8_uchar s i in
      let len = Uchar.utf_decode_length d in
      let c = Uchar.to_int (Uchar.utf_decode_uchar d) in
      (match c with
      | 0x22 -> Buffer.add_string b "\\\""
      | 0x5C -> Buffer.add_string b "\\\\"
      | 0x0A -> Buffer.add_string b "\\n"
      | 0x0D -> Buffer.add_string b "\\r"
      | 0x09 -> Buffer.add_string b "\\t"
      | 0x08 -> Buffer.add_string b "\\b"
      | 0x0C -> Buffer.add_string b "\\f"
      | c when c < 0x20 -> u4 c
      | c when ensure_ascii && c >= 0x7F ->
          if c >= 0x10000 then (
            let v = c - 0x10000 in
            u4 (0xD800 lor (v lsr 10));
            u4 (0xDC00 lor (v land 0x3FF)))
          else u4 c
      | _ -> Buffer.add_string b (String.sub s i len));
      go (i + len))
  in
  go 0;
  Buffer.add_char b '"'

let encode ?(sort_keys = false) ~ensure_ascii layout value =
  let b = Buffer.create 256 in
  let newline level =
    Buffer.add_char b '\n';
    Buffer.add_string b (String.make (2 * level) ' ')
  in
  let rec emit level = function
    | Null -> Buffer.add_string b "null"
    | Bool true -> Buffer.add_string b "true"
    | Bool false -> Buffer.add_string b "false"
    | Int i -> Buffer.add_string b (string_of_int i)
    | Float f -> Buffer.add_string b (float_repr f)
    | String s -> add_string b ~ensure_ascii s
    | List [] -> Buffer.add_string b "[]"
    | Object [] -> Buffer.add_string b "{}"
    | List items ->
        Buffer.add_char b '[';
        List.iteri
          (fun i v ->
            if i > 0 then Buffer.add_char b ',';
            if layout = Indent2 then newline (level + 1);
            emit (level + 1) v)
          items;
        if layout = Indent2 then newline level;
        Buffer.add_char b ']'
    | Object fields ->
        let fields =
          if sort_keys then
            List.stable_sort (fun (a, _) (b, _) -> String.compare a b) fields
          else fields
        in
        Buffer.add_char b '{';
        List.iteri
          (fun i (k, v) ->
            if i > 0 then Buffer.add_char b ',';
            if layout = Indent2 then newline (level + 1);
            add_string b ~ensure_ascii k;
            Buffer.add_string b (if layout = Indent2 then ": " else ":");
            emit (level + 1) v)
          fields;
        if layout = Indent2 then newline level;
        Buffer.add_char b '}'
  in
  emit 0 value;
  Buffer.contents b

let rec python_equal a b =
  let number = function
    | Bool x -> Some (`I (if x then 1 else 0))
    | Int i -> Some (`I i)
    | Float f -> Some (`F f)
    | _ -> None
  in
  match (number a, number b) with
  | Some x, Some y -> (
      match (x, y) with
      | `I i, `I j -> i = j
      | `F f, `F g -> f = g
      | `I i, `F f | `F f, `I i ->
          Float.is_integer f && f >= -4611686018427387904.
          && f < 4611686018427387904.
          && int_of_float f = i)
  | Some _, None | None, Some _ -> false
  | None, None -> (
      match (a, b) with
      | Null, Null -> true
      | String x, String y -> x = y
      | List x, List y ->
          List.length x = List.length y && List.for_all2 python_equal x y
      | Object x, Object y ->
          List.length x = List.length y
          && List.for_all
               (fun (k, v) ->
                 match List.assoc_opt k y with
                 | Some w -> python_equal v w
                 | None -> false)
               x
      | _ -> false)
