(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type kind = Regular | Directory | Other

type stat = {
  dev : int;
  ino : int;
  size : int;
  mtime_ns : int;
  mtime : float;
  kind : kind;
}

external stat_raw : string -> bool -> (int * int * int * int * float * int) option
  = "mesh_agent_discover_stat"

external fstat_raw : Unix.file_descr -> (int * int * int * int * float * int) option
  = "mesh_agent_discover_fstat"

external clk_tck : unit -> int = "mesh_agent_discover_clk_tck"

let of_raw (dev, ino, size, mtime_ns, mtime, k) =
  { dev; ino; size; mtime_ns; mtime; kind = (match k with 0 -> Regular | 1 -> Directory | _ -> Other) }

let stat path = Option.map of_raw (stat_raw path true)
let fstat fd = Option.map of_raw (fstat_raw fd)
let lexists path = Option.is_some (stat_raw path false)
let isdir path = match stat path with Some { kind = Directory; _ } -> true | _ -> false
let getmtime path = Option.map (fun s -> s.mtime) (stat path)

let readlink path = match Unix.readlink path with t -> Some t | exception Unix.Unix_error _ -> None

(* ------------------------------------------------------------------ glob *)

let magic c = c = '*' || c = '?' || c = '['
let has_magic s = String.exists magic s

let escape s =
  let b = Buffer.create (String.length s) in
  String.iter (fun c -> if magic c then Buffer.add_string b (Printf.sprintf "[%c]" c) else Buffer.add_char b c) s;
  Buffer.contents b

(* os.path.split *)
let split p =
  let i = match String.rindex_opt p '/' with Some i -> i + 1 | None -> 0 in
  let head = String.sub p 0 i and tail = String.sub p i (String.length p - i) in
  let all_slashes = String.for_all (( = ) '/') head in
  let head =
    if head <> "" && not all_slashes then begin
      let j = ref (String.length head) in
      while !j > 0 && head.[!j - 1] = '/' do decr j done;
      String.sub head 0 !j
    end
    else head
  in
  (head, tail)

(* os.path.join(a, b) for a relative b *)
let join a b = if a = "" || String.ends_with ~suffix:"/" a then a ^ b else a ^ "/" ^ b

(* fnmatch.translate, matched on bytes *)
type token = Star | Any | Lit of char | Set of bool * (char * char) list | Never

let tokens pat =
  let n = String.length pat in
  let out = ref [] in
  let i = ref 0 in
  while !i < n do
    let c = pat.[!i] in
    incr i;
    match c with
    | '*' -> (match !out with Star :: _ -> () | _ -> out := Star :: !out)
    | '?' -> out := Any :: !out
    | '[' ->
        let j = ref !i in
        if !j < n && pat.[!j] = '!' then incr j;
        if !j < n && pat.[!j] = ']' then incr j;
        while !j < n && pat.[!j] <> ']' do incr j done;
        if !j >= n then out := Lit '[' :: !out
        else begin
          let stuff = String.sub pat !i (!j - !i) in
          i := !j + 1;
          if stuff = "" then out := Never :: !out
          else if stuff = "!" then out := Any :: !out
          else begin
            let negate = stuff.[0] = '!' in
            let body = if negate then String.sub stuff 1 (String.length stuff - 1) else stuff in
            let m = String.length body in
            let ranges = ref [] in
            let k = ref 0 in
            while !k < m do
              if !k + 2 < m && body.[!k + 1] = '-' then begin
                (* an empty range (z-a) matches nothing *)
                if body.[!k] <= body.[!k + 2] then ranges := (body.[!k], body.[!k + 2]) :: !ranges;
                k := !k + 3
              end
              else begin
                ranges := (body.[!k], body.[!k]) :: !ranges;
                incr k
              end
            done;
            if (not negate) && !ranges = [] then out := Never :: !out
            else out := Set (negate, !ranges) :: !out
          end
        end
    | c -> out := Lit c :: !out
  done;
  List.rev !out

let fnmatch pattern =
  let toks = Array.of_list (tokens pattern) in
  fun name ->
    let n = String.length name and t = Array.length toks in
    let memo = Hashtbl.create 16 in
    let rec go i j =
      match Hashtbl.find_opt memo (i, j) with
      | Some r -> r
      | None ->
          let r =
            if j = t then i = n
            else
              match toks.(j) with
              | Star -> go i (j + 1) || (i < n && go (i + 1) j)
              | Any -> i < n && go (i + 1) (j + 1)
              | Lit c -> i < n && name.[i] = c && go (i + 1) (j + 1)
              | Never -> false
              | Set (negate, ranges) ->
                  i < n
                  && (let c = name.[i] in
                      let inside = List.exists (fun (a, b) -> c >= a && c <= b) ranges in
                      inside <> negate)
                  && go (i + 1) (j + 1)
          in
          Hashtbl.replace memo (i, j) r;
          r
    in
    go 0 0

(* glob._iterdir: the names of a directory, in its order; [dironly]: those
   that are directories (a link followed) *)
let listdir dirname ~dironly =
  match Unix.opendir (if dirname = "" then "." else dirname) with
  | exception Unix.Unix_error _ -> []
  | handle ->
      let names = ref [] in
      (try
         while true do
           let name = Unix.readdir handle in
           if name <> "." && name <> ".." then
             if (not dironly) || isdir (join dirname name) then names := name :: !names
         done
       with End_of_file | Unix.Unix_error _ -> ());
      Unix.closedir handle;
      List.rev !names

let hidden name = name <> "" && name.[0] = '.'

let glob1 dirname pattern ~dironly =
  let names = listdir dirname ~dironly in
  let names = if hidden pattern then names else List.filter (fun x -> not (hidden x)) names in
  List.filter (fnmatch pattern) names

let glob0 dirname basename =
  if basename <> "" then if lexists (join dirname basename) then [ basename ] else []
  else if isdir dirname then [ basename ]
  else []

let rec iglob pathname ~dironly =
  let dirname, basename = split pathname in
  if not (has_magic pathname) then
    if basename <> "" then if lexists pathname then [ pathname ] else []
    else if isdir dirname then [ pathname ]
    else []
  else if dirname = "" then
    if has_magic basename then glob1 "" basename ~dironly else glob0 "" basename
  else
    let dirs = if dirname <> pathname && has_magic dirname then iglob dirname ~dironly:true else [ dirname ] in
    List.concat_map
      (fun d ->
        let names = if has_magic basename then glob1 d basename ~dironly else glob0 d basename in
        List.map (join d) names)
      dirs

let glob pattern = iglob pattern ~dironly:false

(* ------------------------------------------------------------ _tail_lines *)

type tail = { lock : Mutex.t; entries : (string, (int * int * int * int) * string list) Hashtbl.t }

let tail_cache () = { lock = Mutex.create (); entries = Hashtbl.create 64 }

let read_to_end fd =
  let b = Buffer.create 65536 in
  let chunk = Bytes.create 65536 in
  let rec loop () =
    match Unix.read fd chunk 0 (Bytes.length chunk) with
    | 0 -> ()
    | k ->
        Buffer.add_subbytes b chunk 0 k;
        loop ()
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> loop ()
  in
  loop ();
  Buffer.contents b

let with_fd path f =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error _ -> None
  | fd -> Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> f fd)

let tail_lines cache path ~max_bytes =
  with_fd path (fun fd ->
      match Option.map of_raw (fstat_raw fd) with
      | None | Some { kind = Directory | Other; _ } -> None
      | Some st -> (
          let key = (st.dev, st.ino, st.mtime_ns, st.size) in
          match Mutex.protect cache.lock (fun () -> Hashtbl.find_opt cache.entries path) with
          | Some (k, lines) when k = key -> Some (lines, st.mtime)
          | Some _ | None -> (
              match
                if st.size > max_bytes then ignore (Unix.lseek fd (st.size - max_bytes) Unix.SEEK_SET);
                read_to_end fd
              with
              | exception Unix.Unix_error _ -> None
              | data ->
                  let data =
                    if st.size > max_bytes then
                      match String.index_opt data '\n' with
                      | Some i -> String.sub data (i + 1) (String.length data - i - 1)
                      | None -> ""
                    else data
                  in
                  let lines = Mesh_history_py.splitlines (Mesh_jsonl_value.drop_invalid_utf8 data) in
                  Mutex.protect cache.lock (fun () ->
                      if Hashtbl.length cache.entries > 4096 then Hashtbl.reset cache.entries;
                      Hashtbl.replace cache.entries path (key, lines));
                  Some (lines, st.mtime))))

let first_line_bytes path =
  match open_in_bin path with
  | exception Sys_error _ -> None
  | ic ->
      Fun.protect ~finally:(fun () -> close_in_noerr ic) (fun () ->
          let b = Buffer.create 256 in
          let rec loop () =
            match input_char ic with
            | '\n' -> Buffer.add_char b '\n'
            | c ->
                Buffer.add_char b c;
                loop ()
            | exception End_of_file -> ()
          in
          match loop () with () -> Some (Buffer.contents b) | exception Sys_error _ -> None)

(* The length of the longest prefix of [s] that is valid UTF-8 followed by at
   most an incomplete sequence: [None] when an invalid sequence is met. *)
let utf8_valid_upto s ~final =
  let n = String.length s in
  let rec go i =
    if i >= n then Some n
    else
      let d = String.get_utf_8_uchar s i in
      if Uchar.utf_decode_is_valid d then go (i + Uchar.utf_decode_length d)
      else if (not final) && n - i < 4 then
        (* maybe a sequence the next chunk completes *)
        let rest = String.sub s i (n - i) in
        let lead = Char.code rest.[0] in
        let need = if lead land 0xE0 = 0xC0 then 2 else if lead land 0xF0 = 0xE0 then 3 else if lead land 0xF8 = 0xF0 then 4 else 0 in
        if
          need > String.length rest
          && String.for_all (fun c -> Char.code c land 0xC0 = 0x80) (String.sub rest 1 (String.length rest - 1))
        then Some i
        else None
      else None
  in
  go 0

(* universal newlines: \r\n and \r become \n *)
let translate text =
  let b = Buffer.create (String.length text) in
  let n = String.length text in
  let i = ref 0 in
  while !i < n do
    (match text.[!i] with
    | '\r' ->
        Buffer.add_char b '\n';
        if !i + 1 < n && text.[!i + 1] = '\n' then incr i
    | c -> Buffer.add_char b c);
    incr i
  done;
  Buffer.contents b

let text_contents path =
  match In_channel.with_open_bin path In_channel.input_all with
  | exception Sys_error _ -> None
  | data -> if String.is_valid_utf_8 data then Some (translate data) else None

let text_first_line path =
  match open_in_bin path with
  | exception Sys_error _ -> None
  | ic ->
      Fun.protect ~finally:(fun () -> close_in_noerr ic) (fun () ->
          let chunk = Bytes.create 8192 in
          (* decoded text so far, and undecoded bytes carried to the next chunk *)
          let rec loop text pending =
            match input ic chunk 0 8192 with
            | exception Sys_error _ -> None
            | 0 ->
                if pending <> "" then None
                else Some text
            | k -> (
                let bytes = pending ^ Bytes.sub_string chunk 0 k in
                match utf8_valid_upto bytes ~final:false with
                | None -> None
                | Some upto ->
                    let text = text ^ String.sub bytes 0 upto in
                    let pending = String.sub bytes upto (String.length bytes - upto) in
                    (* a \r at the end of a chunk may be followed by \n: read on *)
                    let ends =
                      String.exists (( = ) '\n') text
                      || (String.contains text '\r' && not (String.ends_with ~suffix:"\r" text))
                    in
                    if ends then Some text else loop text pending)
          in
          match loop "" "" with
          | None -> None
          | Some text ->
              let t = translate text in
              Some (match String.index_opt t '\n' with Some i -> String.sub t 0 (i + 1) | None -> t))

(* ----------------------------------------------------------------- /proc *)

let read_bin path = match In_channel.with_open_bin path In_channel.input_all with t -> Some t | exception Sys_error _ -> None

let proc_cmdline pid =
  if Mesh_platform.platform = Mesh_platform.Macos then
    (match Mesh_platform.command_line pid with Ok argv -> argv | Error _ -> [])
  else
  match read_bin (Printf.sprintf "/proc/%d/cmdline" pid) with
  | None -> []
  | Some raw -> (
      match List.rev (String.split_on_char '\000' raw) with _ :: rest -> List.rev rest | [] -> [])

let proc_cwd pid =
  if Mesh_platform.platform = Mesh_platform.Macos then Result.to_option (Mesh_platform.working_directory pid)
  else readlink (Printf.sprintf "/proc/%d/cwd" pid)

type start = Started of float | Unknown

let is_space c = c = ' ' || c = '\t' || c = '\n' || c = '\r' || c = '\x0b' || c = '\x0c'
let words s = List.filter (( <> ) "") (String.split_on_char ' ' (String.map (fun c -> if is_space c then ' ' else c) s))

(* int(): optional sign, digits, underscores between digits *)
let py_int s =
  let s = String.trim s in
  if s <> "" && String.for_all (fun c -> (c >= '0' && c <= '9') || c = '-' || c = '+') s then int_of_string_opt s else None

let proc_start pid =
  if Mesh_platform.platform = Mesh_platform.Macos then
    (match Mesh_platform.process pid with
     | Ok p -> Started (Int64.to_float p.incarnation /. 1_000_000.)
     | Error _ -> Unknown)
  else
  let ticks =
    Option.bind (read_bin (Printf.sprintf "/proc/%d/stat" pid)) (fun raw ->
        let text = Mesh_python_text.prefix ~code_points:max_int raw in
        match String.rindex_opt text ')' with
        | None -> None
        | Some i -> Option.bind (List.nth_opt (words (String.sub text (i + 1) (String.length text - i - 1))) 19) py_int)
  in
  let btime () =
    Option.bind (read_bin "/proc/stat") (fun text ->
        String.split_on_char '\n' text
        |> List.find_map (fun line ->
            if String.starts_with ~prefix:"btime" line then Option.bind (List.nth_opt (words line) 1) py_int else None))
  in
  match ticks with
  | None -> Unknown
  | Some t -> (
      match btime () with
      | Some b -> Started (float_of_int b +. (float_of_int t /. float_of_int (clk_tck ())))
      | None -> Unknown)

let start_json = function Started f -> `Float f | Unknown -> `Int 0
let start_value = function Started f -> f | Unknown -> 0.
