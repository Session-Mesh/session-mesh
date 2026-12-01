(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = string

let to_string t = t

(* ------------------------------------------------- code point strings *)

(* Python's str operations on arrays of code points *)

let sub a i j = Array.sub a i (j - i)
let length = Array.length

let find a c ~from =
  let n = length a in
  let rec go i =
    if i >= n then None else if a.(i) = c then Some i else go (i + 1)
  in
  go from

let rfind a c =
  let rec go i =
    if i < 0 then None else if a.(i) = c then Some i else go (i - 1)
  in
  go (length a - 1)

let mem a c = Option.is_some (find a c ~from:0)

(* str.partition *)
let partition a c =
  match find a c ~from:0 with
  | Some i -> (sub a 0 i, true, sub a (i + 1) (length a))
  | None -> (a, false, [||])

let split a c =
  let n = length a in
  let rec go start i acc =
    if i >= n then List.rev (sub a start n :: acc)
    else if a.(i) = c then go (i + 1) (i + 1) (sub a start i :: acc)
    else go start (i + 1) acc
  in
  go 0 0 []

let ascii s = Array.init (String.length s) (fun i -> Char.code s.[i])

let starts_with a ~prefix =
  length a >= length prefix && sub a 0 (length prefix) = prefix

let is_ascii_digit c = c >= 0x30 && c <= 0x39

let is_hex c =
  is_ascii_digit c || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46)

let is_ascii_alpha c = (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A)

let is_scheme_char c =
  is_ascii_alpha c || is_ascii_digit c
  || c = Char.code '+'
  || c = Char.code '-'
  || c = Char.code '.'

let lower c = if c >= 0x41 && c <= 0x5A then c + 32 else c

(* ------------------------------------------------- ipaddress *)

(* IPv4Address._ip_int_from_string: four decimal octets, no leading zero *)
let ipv4 a =
  length a > 0
  &&
  let octets = split a (Char.code '.') in
  List.length octets = 4
  && List.for_all
       (fun o ->
         length o > 0
         && Array.for_all is_ascii_digit o
         && length o <= 3
         && (not (length o > 1 && o.(0) = Char.code '0'))
         && Array.fold_left (fun v d -> (v * 10) + d - 0x30) 0 o <= 255)
       octets

(* IPv6Address: '/' refused, the scope split off, then
   _BaseV6._ip_int_from_string *)
let ipv6 a =
  (not (mem a (Char.code '/')))
  &&
  let addr, sep, scope = partition a (Char.code '%') in
  ((not sep) || (length scope > 0 && not (mem scope (Char.code '%'))))
  && length addr > 0
  &&
  let parts = split addr (Char.code ':') in
  List.length parts >= 3
  &&
  let parts =
    let rev = List.rev parts in
    let last = List.hd rev in
    if mem last (Char.code '.') then
      if ipv4 last then
        (* two hextets in place of the address; their text is valid *)
        Some (List.rev (ascii "0" :: ascii "0" :: List.tl rev))
      else None
    else Some parts
  in
  match parts with
  | None -> false
  | Some parts -> (
      let parts = Array.of_list parts in
      let n = Array.length parts in
      n <= 9
      &&
      let empties =
        List.filter
          (fun i -> length parts.(i) = 0)
          (List.init (max 0 (n - 2)) (fun i -> i + 1))
      in
      let hextet p = length p > 0 && Array.for_all is_hex p && length p <= 4 in
      match empties with
      | _ :: _ :: _ -> false
      | [ skip ] ->
          let hi = skip and lo = n - skip - 1 in
          let hi, ok_hi =
            if length parts.(0) = 0 then (hi - 1, hi - 1 = 0) else (hi, true)
          in
          let lo, ok_lo =
            if length parts.(n - 1) = 0 then (lo - 1, lo - 1 = 0) else (lo, true)
          in
          ok_hi && ok_lo
          && 8 - (hi + lo) >= 1
          && List.for_all (fun i -> hextet parts.(i)) (List.init hi Fun.id)
          && List.for_all
               (fun i -> hextet parts.(n - lo + i))
               (List.init lo Fun.id)
      | [] ->
          n = 8
          && length parts.(0) > 0
          && length parts.(n - 1) > 0
          && Array.for_all hextet parts)

(* urllib.parse._check_bracketed_host *)
let bracketed_host h =
  if starts_with h ~prefix:(ascii "v") then
    (* \Av[a-fA-F0-9]+\..+\Z *)
    let n = length h in
    let rec hex i = if i < n && is_hex h.(i) then hex (i + 1) else i in
    let after = hex 1 in
    after > 1
    && after < n - 1
    && h.(after) = Char.code '.'
    && not (Array.exists (fun c -> c = 0x0A) (sub h (after + 1) n))
  else (not (ipv4 h)) && ipv6 h

(* urllib.parse._check_bracketed_netloc *)
let bracketed_netloc netloc =
  let hostname_and_port =
    match rfind netloc (Char.code '@') with
    | Some i -> sub netloc (i + 1) (length netloc)
    | None -> netloc
  in
  let before, open_bracket, bracketed =
    partition hostname_and_port (Char.code '[')
  in
  if open_bracket then
    length before = 0
    &&
    let hostname, _, port = partition bracketed (Char.code ']') in
    (length port = 0 || port.(0) = Char.code ':') && bracketed_host hostname
  else
    let hostname, _, _ = partition hostname_and_port (Char.code ':') in
    bracketed_host hostname

(* urllib.parse._checknetloc *)
let netloc_ok netloc =
  Array.for_all (fun c -> c < 0x80) netloc
  || not
       (Array.exists
          (fun c -> Py_unicode.nfkc_has_netloc_delimiter (Uchar.of_int c))
          netloc)

(* urlsplit's scheme and network location, or None where it raises *)
let split_url url =
  let n = length url in
  let rec skip i = if i < n && url.(i) <= 0x20 then skip (i + 1) else i in
  let url = sub url (skip 0) n in
  let url =
    Array.of_list
      (List.filter
         (fun c -> c <> 0x09 && c <> 0x0A && c <> 0x0D)
         (Array.to_list url))
  in
  let scheme, rest =
    match find url (Char.code ':') ~from:0 with
    | Some i
      when i > 0
           && is_ascii_alpha url.(0)
           && Array.for_all is_scheme_char (sub url 0 i) ->
        (Array.map lower (sub url 0 i), sub url (i + 1) (length url))
    | Some _ | None -> ([||], url)
  in
  if starts_with rest ~prefix:(ascii "//") then
    let stop =
      List.fold_left
        (fun stop c ->
          match find rest (Char.code c) ~from:2 with
          | Some i -> min stop i
          | None -> stop)
        (length rest) [ '/'; '?'; '#' ]
    in
    let netloc = sub rest 2 stop in
    let opening = mem netloc (Char.code '[')
    and closing = mem netloc (Char.code ']') in
    if opening <> closing then None
    else if opening && not (bracketed_netloc netloc) then None
    else if not (netloc_ok netloc) then None
    else Some (scheme, netloc)
  else Some (scheme, [||])

let external_url value =
  let cps = Py_unicode.code_points value in
  if length cps > 16 * 1024 || Array.exists (fun c -> c < 32) cps then None
  else
    match split_url cps with
    | Some (scheme, netloc)
      when (scheme = ascii "http" || scheme = ascii "https")
           && length netloc > 0 ->
        Some value
    | Some _ | None -> None

let of_json = function
  | Some (`Assoc fields) -> (
      match List.assoc_opt "url" fields with
      | Some (`String url) -> external_url url
      | Some _ | None -> None)
  | Some _ | None -> None

(* ------------------------------------------------- the opener *)

let executable_file name =
  match (Unix.stat name).Unix.st_kind with
  | Unix.S_DIR -> false
  | Unix.S_REG | Unix.S_CHR | Unix.S_BLK | Unix.S_LNK | Unix.S_FIFO
  | Unix.S_SOCK -> (
      try
        Unix.access name [ Unix.F_OK; Unix.X_OK ];
        true
      with Unix.Unix_error _ -> false)
  | exception Unix.Unix_error _ -> false

(* shutil.which(cmd) for a command without a directory part *)
let which ~path cmd =
  let path = match path with Some p -> p | None -> "/bin:/usr/bin" in
  if path = "" then None
  else
    let dirs = String.split_on_char ':' path in
    let rec go seen = function
      | [] -> None
      | dir :: rest ->
          if List.mem dir seen then go seen rest
          else
            let name = if dir = "" then cmd else Filename.concat dir cmd in
            if executable_file name then Some name else go (dir :: seen) rest
    in
    go [] dirs

let opener ~path url =
  match which ~path "xdg-open" with
  | Some found -> Some (found, [ "xdg-open"; url ])
  | None -> (
      match which ~path "gio" with
      | Some found -> Some (found, [ "gio"; "open"; url ])
      | None -> None)
