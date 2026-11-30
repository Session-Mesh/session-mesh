(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type query = (string * string) list

let hex c =
  match c with
  | '0' .. '9' -> Some (Char.code c - 48)
  | 'a' .. 'f' -> Some (Char.code c - 87)
  | 'A' .. 'F' -> Some (Char.code c - 55)
  | _ -> None

(* bytes.decode("utf-8", "replace"): one U+FFFD per maximal invalid part *)
let utf8_replace s =
  let n = String.length s in
  let b = Buffer.create n in
  let rec go i =
    if i < n then (
      let d = String.get_utf_8_uchar s i in
      Buffer.add_utf_8_uchar b (Uchar.utf_decode_uchar d);
      go (i + Uchar.utf_decode_length d))
  in
  go 0;
  Buffer.contents b

let unquote_plus s =
  let n = String.length s in
  let b = Buffer.create n in
  let rec go i =
    if i < n then
      match s.[i] with
      | '+' ->
          Buffer.add_char b ' ';
          go (i + 1)
      | '%' when i + 2 < n -> (
          match (hex s.[i + 1], hex s.[i + 2]) with
          | Some h, Some l ->
              Buffer.add_char b (Char.chr ((h lsl 4) lor l));
              go (i + 3)
          | _ ->
              Buffer.add_char b '%';
              go (i + 1))
      | c ->
          Buffer.add_char b c;
          go (i + 1)
  in
  go 0;
  utf8_replace (Buffer.contents b)

let query request =
  let target = Http.Request.resource request in
  match String.index_opt target '?' with
  | None -> []
  | Some i ->
      String.sub target (i + 1) (String.length target - i - 1)
      |> String.split_on_char '&'
      |> List.filter_map (fun piece ->
          if piece = "" then None
          else
            match String.index_opt piece '=' with
            | Some j ->
                Some
                  ( unquote_plus (String.sub piece 0 j),
                    unquote_plus
                      (String.sub piece (j + 1) (String.length piece - j - 1))
                  )
            | None -> Some (unquote_plus piece, ""))

let query_empty q = q = []
let query_keys q = List.map fst q
let query_get q k = List.assoc_opt k q

let py_float text =
  let is_space = function
    | ' ' | '\t' | '\n' | '\r' | '\011' | '\012' | '\028' .. '\031' -> true
    | _ -> false
  in
  let n = String.length text in
  let i = ref 0 and j = ref n in
  while !i < n && is_space text.[!i] do
    incr i
  done;
  while !j > !i && is_space text.[!j - 1] do
    decr j
  done;
  let s = String.sub text !i (!j - !i) in
  if String.exists (fun c -> Char.code c > 127) s then None
  else
    let sign, body =
      if s <> "" && (s.[0] = '+' || s.[0] = '-') then
        (String.make 1 s.[0], String.sub s 1 (String.length s - 1))
      else ("", s)
    in
    match String.lowercase_ascii body with
    | "inf" | "infinity" ->
        Some (if sign = "-" then Float.neg_infinity else Float.infinity)
    | "nan" -> Some Float.nan
    | _ ->
        (* digits (_ only between two digits) [. digits] [e [sign] digits] *)
        let m = String.length body in
        let p = ref 0 in
        let digits () =
          let start = !p in
          let ok = ref true in
          while
            !p < m
            &&
            match body.[!p] with
            | '0' .. '9' -> true
            | '_' ->
                if
                  !p > start
                  && !p + 1 < m
                  && match body.[!p + 1] with '0' .. '9' -> true | _ -> false
                then true
                else (
                  ok := false;
                  false)
            | _ -> false
          do
            incr p
          done;
          (!p - start, !ok)
        in
        let int_len, ok1 = digits () in
        let frac_len, ok2 =
          if !p < m && body.[!p] = '.' then (
            incr p;
            digits ())
          else (0, true)
        in
        let exp_ok =
          if !p < m && (body.[!p] = 'e' || body.[!p] = 'E') then (
            incr p;
            if !p < m && (body.[!p] = '+' || body.[!p] = '-') then incr p;
            let l, ok = digits () in
            l > 0 && ok)
          else true
        in
        if ok1 && ok2 && exp_ok && !p = m && (int_len > 0 || frac_len > 0) then
          let plain =
            String.concat "" (String.split_on_char '_' (sign ^ body))
          in
          float_of_string_opt plain
        else None

let number_equal (v : json) f =
  match v with
  | `Int i -> Float.of_int i = f
  | `Float x -> x = f
  | `Intlit s -> (
      match float_of_string_opt s with Some x -> x = f | None -> false)
  | _ -> false

let finite_number (v : json) =
  match v with
  | `Int _ | `Intlit _ -> true
  | `Float f -> Float.is_finite f
  | _ -> false

let header_first request name =
  match Http.Header.get_multi (Http.Request.headers request) name with
  | v :: _ -> Some v
  | [] -> None

let no_store_json value =
  Json_api.json_response ~cache_control:"no-store" 200
    (Mesh_project_reads.Pyjson.dumps_default value)

let bare_status code =
  Json_api.text code
    (Printf.sprintf "%d: %s" code (Http.Status.reason_phrase_of_code code))
