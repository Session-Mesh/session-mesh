(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let is_absolute p = String.length p > 0 && p.[0] = '/'

let normpath path =
  if path = "" then "."
  else
    let initial =
      if is_absolute path then
        if
          String.length path >= 2
          && path.[1] = '/'
          && not (String.length path >= 3 && path.[2] = '/')
        then 2
        else 1
      else 0
    in
    let parts = String.split_on_char '/' path in
    let stack = ref [] in
    List.iter
      (fun comp ->
        if comp = "" || comp = "." then ()
        else if
          comp <> ".."
          || (initial = 0 && !stack = [])
          || match !stack with ".." :: _ -> true | _ -> false
        then stack := comp :: !stack
        else if !stack <> [] then stack := List.tl !stack)
      parts;
    let body = String.concat "/" (List.rev !stack) in
    let result = String.make initial '/' ^ body in
    if result = "" then "." else result

let join a b =
  if is_absolute b then b
  else if a = "" then b
  else if a.[String.length a - 1] = '/' then a ^ b
  else a ^ "/" ^ b

let path_join a b =
  let whole = join a b in
  let absolute = is_absolute whole in
  let leading =
    absolute
    && String.length whole >= 2
    && whole.[1] = '/'
    && not (String.length whole >= 3 && whole.[2] = '/')
  in
  let parts =
    List.filter (fun c -> c <> "" && c <> ".") (String.split_on_char '/' whole)
  in
  let body = String.concat "/" parts in
  if absolute then (if leading then "//" else "/") ^ body
  else if body = "" then "."
  else body

let rstrip_slashes s =
  let n = ref (String.length s) in
  while !n > 0 && s.[!n - 1] = '/' do
    decr n
  done;
  String.sub s 0 !n

let expanduser ~environ path =
  if String.length path = 0 || path.[0] <> '~' then path
  else
    let i =
      match String.index_from_opt path 1 '/' with
      | Some i -> i
      | None -> String.length path
    in
    let rest = String.sub path i (String.length path - i) in
    let userhome =
      if i = 1 then
        match environ "HOME" with
        | Some h -> Some h
        | None -> (
            try Some (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir
            with Not_found -> None)
      else
        try Some (Unix.getpwnam (String.sub path 1 (i - 1))).Unix.pw_dir
        with Not_found -> None
    in
    match userhome with
    | None -> path
    | Some home ->
        let r = rstrip_slashes home ^ rest in
        if r = "" then "/" else r

(* posixpath.split: (head, tail) *)
let split_last p =
  match String.rindex_opt p '/' with
  | None -> ("", p)
  | Some i ->
      let head = String.sub p 0 (i + 1)
      and tail = String.sub p (i + 1) (String.length p - i - 1) in
      let stripped = rstrip_slashes head in
      ((if stripped = "" then head else stripped), tail)

(* posixpath._joinrealpath, strict=False. The rest of the path is an offset
   into [rest]: no copy of the remaining suffix per component. *)
let realpath path =
  let path = if is_absolute path then path else join (Sys.getcwd ()) path in
  let seen : (string, string option) Hashtbl.t = Hashtbl.create 8 in
  let rec joinreal base rest =
    let base = ref base
    and pos = ref 0
    and ok = ref true
    and result = ref None in
    let len = String.length rest in
    if is_absolute rest then begin
      pos := 1;
      base := "/"
    end;
    let remaining () = String.sub rest !pos (len - !pos) in
    while !result = None && !pos < len do
      let name =
        match String.index_from_opt rest !pos '/' with
        | Some i ->
            let name = String.sub rest !pos (i - !pos) in
            pos := i + 1;
            name
        | None ->
            let name = String.sub rest !pos (len - !pos) in
            pos := len;
            name
      in
      if name = "" || name = "." then ()
      else if name = ".." then begin
        if !base <> "" then begin
          let head, last = split_last !base in
          base := head;
          if last = ".." then base := join (join !base "..") ".."
        end
        else base := ".."
      end
      else begin
        let newpath = join !base name in
        (* Python's lstat raises ValueError on a NUL; only an OSError means
           "not a link". *)
        if String.contains newpath '\000' then
          invalid_arg "lstat: embedded null character in path";
        let is_link =
          try (Unix.lstat newpath).Unix.st_kind = Unix.S_LNK
          with Unix.Unix_error _ -> false
        in
        if not is_link then base := newpath
        else
          match Hashtbl.find_opt seen newpath with
          | Some (Some p) -> base := p
          | Some None -> result := Some (join newpath (remaining ()), false)
          | None ->
              Hashtbl.replace seen newpath None;
              let target = Unix.readlink newpath in
              let p, good = joinreal !base target in
              base := p;
              if not good then result := Some (join p (remaining ()), false)
              else Hashtbl.replace seen newpath (Some p)
      end
    done;
    match !result with Some r -> r | None -> (!base, !ok)
  in
  let p, _ = joinreal "" path in
  normpath p

let unicode_space_at s i =
  (* The length of the Unicode white space starting at [i], or 0. *)
  let n = String.length s in
  let c = Char.code s.[i] in
  if c = 0x20 || (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x1f) then 1
  else if c = 0xc2 && i + 1 < n && (s.[i + 1] = '\x85' || s.[i + 1] = '\xa0')
  then 2
  else if c = 0xe1 && i + 2 < n && s.[i + 1] = '\x9a' && s.[i + 2] = '\x80' then
    3
  else if c = 0xe2 && i + 2 < n then
    let b1 = Char.code s.[i + 1] and b2 = Char.code s.[i + 2] in
    if
      b1 = 0x80
      && ((b2 >= 0x80 && b2 <= 0x8a) || b2 = 0xa8 || b2 = 0xa9 || b2 = 0xaf)
      || (b1 = 0x81 && b2 = 0x9f)
    then 3
    else 0
  else if c = 0xe3 && i + 2 < n && s.[i + 1] = '\x80' && s.[i + 2] = '\x80' then
    3
  else 0

let strip s =
  let n = String.length s in
  let start = ref 0 in
  let continue = ref true in
  while !continue && !start < n do
    let k = unicode_space_at s !start in
    if k = 0 then continue := false else start := !start + k
  done;
  let stop = ref n in
  continue := true;
  while !continue && !stop > !start do
    (* trailing: try each possible width *)
    let matched =
      List.exists
        (fun w ->
          !stop - w >= !start
          && unicode_space_at s (!stop - w) = w
          &&
          (stop := !stop - w;
           true))
        [ 1; 2; 3 ]
    in
    if not matched then continue := false
  done;
  String.sub s !start (!stop - !start)

let shlex_split s =
  let n = String.length s in
  let tokens = ref [] in
  let buf = Buffer.create 16 in
  let i = ref 0 in
  let err = ref None in
  let is_ws c = c = ' ' || c = '\t' || c = '\r' || c = '\n' in
  while !err = None && !i < n do
    (* read one token, starting in state " " *)
    Buffer.clear buf;
    let quoted = ref false
    and fin = ref false
    and state = ref ' '
    and escaped = ref ' ' in
    while !err = None && not !fin do
      if !i >= n then begin
        (match !state with
        | '\'' | '"' -> err := Some "No closing quotation"
        | '\\' -> err := Some "No escaped character"
        | _ -> ());
        fin := true
      end
      else begin
        let c = s.[!i] in
        incr i;
        match !state with
        | ' ' ->
            if is_ws c then (
              if Buffer.length buf > 0 || !quoted then fin := true)
            else if c = '\\' then (
              escaped := 'a';
              state := '\\')
            else if c = '\'' || c = '"' then state := c
            else (
              Buffer.add_char buf c;
              state := 'a')
        | 'a' ->
            if is_ws c then (
              state := ' ';
              if Buffer.length buf > 0 || !quoted then fin := true)
            else if c = '\'' || c = '"' then state := c
            else if c = '\\' then (
              escaped := 'a';
              state := '\\')
            else Buffer.add_char buf c
        | '\\' ->
            if
              (!escaped = '\'' || !escaped = '"')
              && c <> !state && c <> !escaped
            then Buffer.add_char buf '\\';
            Buffer.add_char buf c;
            state := !escaped
        | q ->
            (* inside quotes q *)
            if c = q then (
              state := 'a';
              quoted := true)
            else if c = '\\' && q = '"' then (
              escaped := q;
              state := '\\')
            else Buffer.add_char buf c
      end
    done;
    if !err = None && (Buffer.length buf > 0 || !quoted) then
      tokens := Buffer.contents buf :: !tokens
  done;
  match !err with Some e -> Error e | None -> Ok (List.rev !tokens)

let shlex_quote arg =
  let safe c =
    (c >= 'a' && c <= 'z')
    || (c >= 'A' && c <= 'Z')
    || (c >= '0' && c <= '9')
    || String.contains "_@%+=:,./-" c
  in
  if arg = "" then "''"
  else if String.for_all safe arg then arg
  else begin
    let b = Buffer.create (String.length arg + 8) in
    Buffer.add_char b '\'';
    String.iter
      (fun c ->
        if c = '\'' then Buffer.add_string b "'\"'\"'" else Buffer.add_char b c)
      arg;
    Buffer.add_char b '\'';
    Buffer.contents b
  end

let shlex_join args = String.concat " " (List.map shlex_quote args)

let which ~path name =
  let executable file =
    match Unix.stat file with
    | { Unix.st_kind = Unix.S_DIR; _ } -> false
    | _ -> (
        try
          Unix.access file [ Unix.X_OK ];
          true
        with Unix.Unix_error _ -> false)
    | exception Unix.Unix_error _ -> false
  in
  let rec first name = function
    | [] -> None
    | dir :: rest ->
        let file = join dir name in
        if executable file then Some file else first name rest
  in
  (* shutil.which (3.12): a name with a directory part is checked as
     the join of [os.path.split(name)], never searched on PATH; an empty
     PATH finds nothing, while an empty entry of a non-empty one is the
     working directory. *)
  if String.contains name '/' then
    let dir, base = split_last name in
    first base [ dir ]
  else if path = "" then None
  else first name (String.split_on_char ':' path)
