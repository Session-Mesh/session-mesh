(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* A transcription of CPython's Lib/tomllib/_parser.py and _re.py (3.14),
   function by function, on bytes: every character tomllib treats specially
   is ASCII, and no byte of a multi-byte UTF-8 sequence is. *)

type offset = Utc | Offset of int
type date = { year : int; month : int; day : int }
type time = { hour : int; minute : int; second : int; micro : int }

type t =
  | String of string
  | Int of int
  | Float of float
  | Bool of bool
  | Datetime of date * time * offset option
  | Date of date
  | Time of time
  | Array of t list
  | Table of (string * t) list

type error = Invalid | Unsupported

exception Decode
exception Limit

let max_key_parts = 1000
let max_nesting = 100

(* The mutable namespace tomllib builds (NestedDict): a value set by a
   key/value pair, a table, or an array of tables. *)
type node = Value of t | Tbl of tbl | Aot of tbl list ref
and tbl = { mutable fields : (string * node) list (* reversed *) }

let new_tbl () = { fields = [] }
let find tbl k = List.assoc_opt k tbl.fields
let add tbl k v = tbl.fields <- (k, v) :: tbl.fields

let rec freeze tbl =
  Table
    (List.rev_map
       (fun (k, v) ->
         ( k,
           match v with
           | Value v -> v
           | Tbl t -> freeze t
           | Aot l -> Array (List.map freeze !l) ))
       tbl.fields)

(* get_or_create_nest; a value set by a pair is frozen (Flags.FROZEN) and
   never reached here: reaching one would be a transcription mistake, refused
   as Unsupported rather than guessed. *)
let get_or_create_nest ?(access_lists = true) root key =
  List.fold_left
    (fun cont k ->
      let node =
        match find cont k with
        | Some n -> n
        | None ->
            let n = Tbl (new_tbl ()) in
            add cont k n;
            n
      in
      match node with
      | Tbl t -> t
      | Aot l when access_lists -> (
          match List.rev !l with last :: _ -> last | [] -> raise Decode)
      | Aot _ -> raise Decode
      | Value (Table _ | Array _) -> raise Limit
      | Value _ -> raise Decode)
    root key

let append_nest_to_list root key =
  let parent = List.filteri (fun i _ -> i < List.length key - 1) key in
  let last = List.nth key (List.length key - 1) in
  let cont = get_or_create_nest root parent in
  match find cont last with
  | Some (Aot l) -> l := !l @ [ new_tbl () ]
  | Some (Value (Array _)) -> raise Limit
  | Some _ -> raise Decode
  | None -> add cont last (Aot (ref [ new_tbl () ]))

(* Flags *)
let explicit_nest = 1
let frozen = 0

type fnode = {
  mutable flags : int list;
  mutable rflags : int list;
  nested : (string, fnode) Hashtbl.t;
}

type flags = {
  root : (string, fnode) Hashtbl.t;
  mutable pending : (string list * int) list;
}

let new_flags () = { root = Hashtbl.create 8; pending = [] }
let fnode () = { flags = []; rflags = []; nested = Hashtbl.create 4 }

let split_last key =
  match List.rev key with
  | [] -> invalid_arg "split_last"
  | stem :: rparent -> (List.rev rparent, stem)

let flags_set fl key flag ~recursive =
  let parent, stem = split_last key in
  let cont =
    List.fold_left
      (fun cont k ->
        match Hashtbl.find_opt cont k with
        | Some n -> n.nested
        | None ->
            let n = fnode () in
            Hashtbl.replace cont k n;
            n.nested)
      fl.root parent
  in
  let n =
    match Hashtbl.find_opt cont stem with
    | Some n -> n
    | None ->
        let n = fnode () in
        Hashtbl.replace cont stem n;
        n
  in
  if recursive then n.rflags <- flag :: n.rflags else n.flags <- flag :: n.flags

let flags_is fl key flag =
  match key with
  | [] -> false
  | _ ->
      let parent, stem = split_last key in
      let rec walk cont = function
        | [] -> (
            match Hashtbl.find_opt cont stem with
            | Some n -> List.mem flag n.flags || List.mem flag n.rflags
            | None -> false)
        | k :: rest -> (
            match Hashtbl.find_opt cont k with
            | None -> false
            | Some n ->
                if List.mem flag n.rflags then true else walk n.nested rest)
      in
      walk fl.root parent

let flags_unset_all fl key =
  let parent, stem = split_last key in
  let rec walk cont = function
    | [] -> Hashtbl.remove cont stem
    | k :: rest -> (
        match Hashtbl.find_opt cont k with
        | None -> ()
        | Some n -> walk n.nested rest)
  in
  walk fl.root parent

let finalize_pending fl =
  List.iter
    (fun (key, flag) -> flags_set fl key flag ~recursive:false)
    fl.pending;
  fl.pending <- []

(* Character classes *)
let is_ctrl c = Char.code c < 32 || Char.code c = 127
let illegal_basic c = is_ctrl c && c <> '\t'
let illegal_multiline c = is_ctrl c && c <> '\t' && c <> '\n'
let is_ws c = c = ' ' || c = '\t'
let is_ws_nl c = is_ws c || c = '\n'

let is_bare = function
  | 'a' .. 'z' | 'A' .. 'Z' | '0' .. '9' | '-' | '_' -> true
  | _ -> false

let is_hex = function
  | '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true
  | _ -> false

let is_digit = function '0' .. '9' -> true | _ -> false

let parse (src : string) =
  (* An integer beyond 63 bits: the document is read to its end, so that a
     syntax error still makes it Invalid as in Python, then Unsupported. *)
  let overflow = ref false in
  let n = String.length src in
  let at pos = if pos < n then Some src.[pos] else None in
  let starts pos s =
    let l = String.length s in
    pos + l <= n && String.sub src pos l = s
  in
  let rec skip pos pred =
    if pos < n && pred src.[pos] then skip (pos + 1) pred else pos
  in
  let index_from pos s =
    let l = String.length s in
    let rec go i =
      if i + l > n then None
      else if String.sub src i l = s then Some i
      else go (i + 1)
    in
    go pos
  in
  let skip_until pos expect ~error_on ~error_on_eof =
    let new_pos =
      match index_from pos expect with
      | Some p -> p
      | None -> if error_on_eof then raise Decode else n
    in
    for i = pos to new_pos - 1 do
      if error_on src.[i] then raise Decode
    done;
    new_pos
  in
  let skip_comment pos =
    if at pos = Some '#' then
      skip_until (pos + 1) "\n" ~error_on:illegal_basic ~error_on_eof:false
    else pos
  in
  let rec skip_comments_and_array_ws pos =
    let p = skip_comment (skip pos is_ws_nl) in
    if p = pos then p else skip_comments_and_array_ws p
  in
  let parse_hex_char pos len =
    if pos + len > n then raise Decode;
    let s = String.sub src pos len in
    if not (String.for_all is_hex s) then raise Decode;
    let v = int_of_string ("0x" ^ s) in
    if not ((0 <= v && v <= 0xD7FF) || (0xE000 <= v && v <= 0x10FFFF)) then
      raise Decode;
    let b = Buffer.create 4 in
    Buffer.add_utf_8_uchar b (Uchar.of_int v);
    (pos + len, Buffer.contents b)
  in
  let parse_escape pos ~multiline =
    let id = String.sub src pos (min 2 (n - pos)) in
    let pos = pos + 2 in
    if multiline && (id = "\\ " || id = "\\\t" || id = "\\\n") then
      let pos =
        if id <> "\\\n" then
          let pos = skip pos is_ws in
          match at pos with
          | None -> `Done pos
          | Some '\n' -> `Go (pos + 1)
          | Some _ -> raise Decode
        else `Go pos
      in
      match pos with `Done p -> (p, "") | `Go p -> (skip p is_ws_nl, "")
    else
      match id with
      | "\\u" -> parse_hex_char pos 4
      | "\\U" -> parse_hex_char pos 8
      | "\\b" -> (pos, "\b")
      | "\\t" -> (pos, "\t")
      | "\\n" -> (pos, "\n")
      | "\\f" -> (pos, "\012")
      | "\\r" -> (pos, "\r")
      | "\\\"" -> (pos, "\"")
      | "\\\\" -> (pos, "\\")
      | _ -> raise Decode
  in
  let parse_basic_str pos ~multiline =
    let error_on = if multiline then illegal_multiline else illegal_basic in
    let result = Buffer.create 16 in
    let rec go pos start =
      match at pos with
      | None -> raise Decode
      | Some '"' ->
          if not multiline then (
            Buffer.add_string result (String.sub src start (pos - start));
            (pos + 1, Buffer.contents result))
          else if starts pos "\"\"\"" then (
            Buffer.add_string result (String.sub src start (pos - start));
            (pos + 3, Buffer.contents result))
          else go (pos + 1) start
      | Some '\\' ->
          Buffer.add_string result (String.sub src start (pos - start));
          let pos, esc = parse_escape pos ~multiline in
          Buffer.add_string result esc;
          go pos pos
      | Some c -> if error_on c then raise Decode else go (pos + 1) start
    in
    go pos pos
  in
  let parse_literal_str pos =
    let pos = pos + 1 in
    let e = skip_until pos "'" ~error_on:illegal_basic ~error_on_eof:true in
    (e + 1, String.sub src pos (e - pos))
  in
  let parse_multiline_str pos ~literal =
    let pos = pos + 3 in
    let pos = if starts pos "\n" then pos + 1 else pos in
    let delim, (pos, result) =
      if literal then
        let e =
          skip_until pos "'''" ~error_on:illegal_multiline ~error_on_eof:true
        in
        ("'", (e + 3, String.sub src pos (e - pos)))
      else ("\"", parse_basic_str pos ~multiline:true)
    in
    if not (starts pos delim) then (pos, result)
    else
      let pos = pos + 1 in
      if not (starts pos delim) then (pos, result ^ delim)
      else (pos + 1, result ^ delim ^ delim)
  in
  let parse_key_part pos =
    match at pos with
    | Some c when is_bare c ->
        let e = skip pos is_bare in
        (e, String.sub src pos (e - pos))
    | Some '\'' -> parse_literal_str pos
    | Some '"' -> parse_basic_str (pos + 1) ~multiline:false
    | _ -> raise Decode
  in
  let parse_key pos =
    let pos, part = parse_key_part pos in
    let rec more pos acc count =
      let pos = skip pos is_ws in
      if at pos <> Some '.' then (pos, List.rev acc)
      else
        let pos = skip (pos + 1) is_ws in
        let pos, part = parse_key_part pos in
        if count + 1 > max_key_parts then raise Limit;
        more pos (part :: acc) (count + 1)
    in
    more pos [ part ] 1
  in
  (* RE_DATETIME, RE_LOCALTIME and RE_NUMBER, matched by hand at pos. *)
  let digits_at pos k =
    pos + k <= n && String.for_all is_digit (String.sub src pos k)
  in
  let num pos k = int_of_string (String.sub src pos k) in
  let match_time pos =
    (* _TIME_RE_STR: hour 00-23, minute and second 00-59, then an optional
       fraction whose first six digits are the microseconds. *)
    if
      digits_at pos 2
      && at (pos + 2) = Some ':'
      && digits_at (pos + 3) 2
      && at (pos + 5) = Some ':'
      && digits_at (pos + 6) 2
    then
      let hour = num pos 2
      and minute = num (pos + 3) 2
      and second = num (pos + 6) 2 in
      if hour > 23 || minute > 59 || second > 59 then None
      else
        let pos = pos + 8 in
        let pos, micro =
          if
            at pos = Some '.'
            && match at (pos + 1) with Some c -> is_digit c | None -> false
          then
            let e = skip (pos + 1) is_digit in
            let k = min 6 (e - pos - 1) in
            let s = String.sub src (pos + 1) k in
            (e, int_of_string (s ^ String.make (6 - k) '0'))
          else (pos, 0)
        in
        Some (pos, { hour; minute; second; micro })
    else None
  in
  let leap y = (y mod 4 = 0 && y mod 100 <> 0) || y mod 400 = 0 in
  let days_in y m =
    match m with
    | 2 -> if leap y then 29 else 28
    | 4 | 6 | 9 | 11 -> 30
    | _ -> 31
  in
  let match_datetime pos =
    if
      digits_at pos 4
      && at (pos + 4) = Some '-'
      && digits_at (pos + 5) 2
      && at (pos + 7) = Some '-'
      && digits_at (pos + 8) 2
    then
      let year = num pos 4
      and month = num (pos + 5) 2
      and day = num (pos + 8) 2 in
      if month < 1 || month > 12 || day < 1 || day > 31 then None
      else
        let d = { year; month; day } in
        let valid () = year >= 1 && day <= days_in year month in
        let pos = pos + 10 in
        let timed =
          match at pos with
          | Some ('T' | 't' | ' ') -> (
              match match_time (pos + 1) with
              | None -> None
              | Some (pos, tm) ->
                  let pos, off =
                    match at pos with
                    | Some ('Z' | 'z') -> (pos + 1, Some Utc)
                    | Some (('+' | '-') as sign)
                      when digits_at (pos + 1) 2
                           && at (pos + 3) = Some ':'
                           && digits_at (pos + 4) 2
                           && num (pos + 1) 2 <= 23
                           && num (pos + 4) 2 <= 59 ->
                        let m = (num (pos + 1) 2 * 60) + num (pos + 4) 2 in
                        (pos + 6, Some (Offset (if sign = '-' then -m else m)))
                    | _ -> (pos, None)
                  in
                  Some (pos, Datetime (d, tm, off)))
          | _ -> None
        in
        let result = match timed with Some r -> r | None -> (pos, Date d) in
        Some (result, valid)
    else None
  in
  let match_number pos =
    let digits_run pos pred =
      (* pred(_?pred)* after a first pred *)
      match at pos with
      | Some c when pred c ->
          let rec go p =
            match at p with
            | Some c when pred c -> go (p + 1)
            | Some '_' -> (
                match at (p + 1) with
                | Some c when pred c -> go (p + 2)
                | _ -> p)
            | _ -> p
          in
          Some (go (pos + 1))
      | _ -> None
    in
    let prefixed =
      if at pos = Some '0' then
        match at (pos + 1) with
        | Some 'x' ->
            Option.map (fun e -> (e, 16)) (digits_run (pos + 2) is_hex)
        | Some 'b' ->
            Option.map
              (fun e -> (e, 2))
              (digits_run (pos + 2) (fun c -> c = '0' || c = '1'))
        | Some 'o' ->
            Option.map
              (fun e -> (e, 8))
              (digits_run (pos + 2) (function '0' .. '7' -> true | _ -> false))
        | _ -> None
      else None
    in
    match prefixed with
    | Some (e, base) ->
        let body =
          String.concat ""
            (String.split_on_char '_' (String.sub src (pos + 2) (e - pos - 2)))
        in
        let prefix = match base with 16 -> "0x" | 2 -> "0b" | _ -> "0o" in
        let v =
          (* the value fits OCaml's int when it has at most 62 significant
             bits: those of its first digit, then [bits] per digit *)
          let rec strip s =
            if String.length s > 1 && s.[0] = '0' then
              strip (String.sub s 1 (String.length s - 1))
            else s
          in
          let s = strip body in
          let bits = match base with 16 -> 4 | 2 -> 1 | _ -> 3 in
          let first =
            let rec width d = if d = 0 then 0 else 1 + width (d lsr 1) in
            width (int_of_string ("0x" ^ String.make 1 s.[0]))
          in
          if first + ((String.length s - 1) * bits) > 62 then (
            overflow := true;
            0)
          else int_of_string (prefix ^ s)
        in
        Some (e, Int v)
    | None -> (
        let p = match at pos with Some ('+' | '-') -> pos + 1 | _ -> pos in
        let int_end =
          match at p with
          | Some '0' -> Some (p + 1)
          | Some '1' .. '9' -> digits_run p is_digit
          | _ -> None
        in
        match int_end with
        | None -> None
        | Some e -> (
            let e2 =
              if at e = Some '.' then
                match digits_run (e + 1) is_digit with Some x -> x | None -> e
              else e
            in
            let e3 =
              match at e2 with
              | Some ('e' | 'E') -> (
                  let q =
                    match at (e2 + 1) with
                    | Some ('+' | '-') -> e2 + 2
                    | _ -> e2 + 1
                  in
                  match digits_run q is_digit with Some x -> x | None -> e2)
              | _ -> e2
            in
            let text = String.sub src pos (e3 - pos) in
            if e3 > e then Some (e3, Float (float_of_string text))
            else
              let clean = String.concat "" (String.split_on_char '_' text) in
              match int_of_string_opt clean with
              | Some i -> Some (e3, Int i)
              | None ->
                  overflow := true;
                  Some (e3, Int 0)))
  in
  let rec parse_value pos depth =
    match at pos with
    | Some '"' ->
        if starts pos "\"\"\"" then
          parse_multiline_str pos ~literal:false |> fun (p, s) -> (p, String s)
        else
          parse_basic_str (pos + 1) ~multiline:false |> fun (p, s) ->
          (p, String s)
    | Some '\'' ->
        if starts pos "'''" then
          parse_multiline_str pos ~literal:true |> fun (p, s) -> (p, String s)
        else parse_literal_str pos |> fun (p, s) -> (p, String s)
    | Some 't' when starts pos "true" -> (pos + 4, Bool true)
    | Some 'f' when starts pos "false" -> (pos + 5, Bool false)
    | Some '[' ->
        if depth >= max_nesting then raise Limit;
        parse_array pos (depth + 1)
    | Some '{' ->
        if depth >= max_nesting then raise Limit;
        parse_inline_table pos (depth + 1)
    | _ -> (
        match match_datetime pos with
        | Some ((e, v), valid) -> if valid () then (e, v) else raise Decode
        | None -> (
            match match_time pos with
            | Some (e, tm) -> (e, Time tm)
            | None -> (
                match match_number pos with
                | Some r -> r
                | None ->
                    if starts pos "inf" then (pos + 3, Float Float.infinity)
                    else if starts pos "nan" then (pos + 3, Float Float.nan)
                    else if starts pos "-inf" then
                      (pos + 4, Float Float.neg_infinity)
                    else if starts pos "+inf" then
                      (pos + 4, Float Float.infinity)
                    else if starts pos "-nan" || starts pos "+nan" then
                      (pos + 4, Float Float.nan)
                    else raise Decode)))
  and parse_array pos depth =
    let pos = skip_comments_and_array_ws (pos + 1) in
    if starts pos "]" then (pos + 1, Array [])
    else
      let rec loop pos acc =
        let pos, v = parse_value pos depth in
        let acc = v :: acc in
        let pos = skip_comments_and_array_ws pos in
        match at pos with
        | Some ']' -> (pos + 1, Array (List.rev acc))
        | Some ',' ->
            let pos = skip_comments_and_array_ws (pos + 1) in
            if starts pos "]" then (pos + 1, Array (List.rev acc))
            else loop pos acc
        | _ -> raise Decode
      in
      loop pos []
  and parse_key_value_pair pos depth =
    let pos, key = parse_key pos in
    if at pos <> Some '=' then raise Decode;
    let pos = skip (pos + 1) is_ws in
    let pos, value = parse_value pos depth in
    (pos, key, value)
  and parse_inline_table pos depth =
    let root = new_tbl () in
    let fl = new_flags () in
    let pos = skip (pos + 1) is_ws in
    if starts pos "}" then (pos + 1, freeze root)
    else
      let rec loop pos =
        let pos, key, value = parse_key_value_pair pos depth in
        let parent, stem = split_last key in
        if flags_is fl key frozen then raise Decode;
        let nest = get_or_create_nest ~access_lists:false root parent in
        if find nest stem <> None then raise Decode;
        add nest stem (Value value);
        let pos = skip pos is_ws in
        match at pos with
        | Some '}' -> (pos + 1, freeze root)
        | Some ',' ->
            (match value with
            | Table _ | Array _ -> flags_set fl key frozen ~recursive:true
            | _ -> ());
            loop (skip (pos + 1) is_ws)
        | _ -> raise Decode
      in
      loop pos
  in
  let out = new_tbl () in
  let fl = new_flags () in
  let key_value_rule pos header =
    let pos, key, value = parse_key_value_pair pos 0 in
    let parent, stem = split_last key in
    let abs_parent = header @ parent in
    List.iteri
      (fun i _ ->
        if i >= 1 && i < List.length key then (
          let cont_key = header @ List.filteri (fun j _ -> j < i) key in
          if flags_is fl cont_key explicit_nest then raise Decode;
          fl.pending <- (cont_key, explicit_nest) :: fl.pending))
      (key @ [ "" ]);
    if flags_is fl abs_parent frozen then raise Decode;
    let nest = get_or_create_nest out abs_parent in
    if find nest stem <> None then raise Decode;
    (match value with
    | Table _ | Array _ -> flags_set fl (header @ key) frozen ~recursive:true
    | _ -> ());
    add nest stem (Value value);
    pos
  in
  let create_dict_rule pos =
    let pos = skip (pos + 1) is_ws in
    let pos, key = parse_key pos in
    if flags_is fl key explicit_nest || flags_is fl key frozen then raise Decode;
    flags_set fl key explicit_nest ~recursive:false;
    ignore (get_or_create_nest out key);
    if not (starts pos "]") then raise Decode;
    (pos + 1, key)
  in
  let create_list_rule pos =
    let pos = skip (pos + 2) is_ws in
    let pos, key = parse_key pos in
    if flags_is fl key frozen then raise Decode;
    flags_unset_all fl key;
    flags_set fl key explicit_nest ~recursive:false;
    append_nest_to_list out key;
    if not (starts pos "]]") then raise Decode;
    (pos + 2, key)
  in
  let rec loop pos header =
    let pos = skip pos is_ws in
    match at pos with
    | None -> ()
    | Some '\n' -> loop (pos + 1) header
    | Some c -> (
        let pos, header =
          if is_bare c || c = '"' || c = '\'' then
            (skip (key_value_rule pos header) is_ws, header)
          else if c = '[' then (
            finalize_pending fl;
            let pos, header =
              if at (pos + 1) = Some '[' then create_list_rule pos
              else create_dict_rule pos
            in
            (skip pos is_ws, header))
          else if c <> '#' then raise Decode
          else (pos, header)
        in
        let pos = skip_comment pos in
        match at pos with
        | None -> ()
        | Some '\n' -> loop (pos + 1) header
        | Some _ -> raise Decode)
  in
  loop 0 [];
  if !overflow then raise Limit;
  match freeze out with Table fields -> fields | _ -> assert false

let replace_crlf s =
  let b = Buffer.create (String.length s) in
  let n = String.length s in
  let rec go i =
    if i < n then
      if s.[i] = '\r' && i + 1 < n && s.[i + 1] = '\n' then (
        Buffer.add_char b '\n';
        go (i + 2))
      else (
        Buffer.add_char b s.[i];
        go (i + 1))
  in
  go 0;
  Buffer.contents b

let loads s =
  match parse (replace_crlf s) with
  | v -> Ok v
  | exception Decode -> Error Invalid
  | exception Limit -> Error Unsupported
  | exception (Failure _ | Invalid_argument _) -> Error Unsupported

(* _toml_inline *)
let float_repr f =
  if Float.is_nan f then "nan"
  else if f = Float.infinity then "inf"
  else if f = Float.neg_infinity then "-inf"
  else Launch_json.float_repr f

let iso_date d = Printf.sprintf "%04d-%02d-%02d" d.year d.month d.day

let iso_time t =
  Printf.sprintf "%02d:%02d:%02d%s" t.hour t.minute t.second
    (if t.micro = 0 then "" else Printf.sprintf ".%06d" t.micro)

let iso_offset = function
  | Utc -> "+00:00"
  | Offset m ->
      Printf.sprintf "%c%02d:%02d"
        (if m < 0 then '-' else '+')
        (abs m / 60)
        (abs m mod 60)

let json_string s =
  let encoded = Launch_json.encode ~ensure_ascii:false Compact (String s) in
  String.concat "\\u007f" (String.split_on_char '\x7f' encoded)

let bare_key s = s <> "" && String.for_all is_bare s

let rec inline = function
  | Bool true -> "true"
  | Bool false -> "false"
  | Int i -> string_of_int i
  | Float f -> float_repr f
  | String s -> json_string s
  | Array l -> "[" ^ String.concat "," (List.map inline l) ^ "]"
  | Table fields ->
      "{"
      ^ String.concat ","
          (List.map
             (fun (k, v) ->
               (if bare_key k then k else json_string k) ^ "=" ^ inline v)
             fields)
      ^ "}"
  | Date d -> iso_date d
  | Time t -> iso_time t
  | Datetime (d, t, off) -> (
      iso_date d ^ "T" ^ iso_time t
      ^ match off with None -> "" | Some o -> iso_offset o)
