(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module O = Mesh_history_opencode
module D = Sqlite3.Data

(* ---------------------------------------------------------------- Python text *)

let uri_quote s =
  let b = Buffer.create (String.length s) in
  String.iter
    (fun c ->
      match c with
      | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' | '~' | '/' ->
          Buffer.add_char b c
      | c -> Buffer.add_string b (Printf.sprintf "%%%02X" (Char.code c)))
    s;
  Buffer.contents b

(* repr(float): the shortest digits that read back, written as Python does
   (exponent form below 1e-4 and from 1e16) *)
let float_repr f =
  if Float.is_nan f then "nan"
  else if f = Float.infinity then "inf"
  else if f = Float.neg_infinity then "-inf"
  else
    let rec shortest p =
      let s = Printf.sprintf "%.*e" (p - 1) f in
      if p >= 17 || float_of_string s = f then s else shortest (p + 1)
    in
    let s = shortest 1 in
    let neg = s.[0] = '-' in
    let s = if neg then String.sub s 1 (String.length s - 1) else s in
    let e = String.index s 'e' in
    let mant = String.sub s 0 e in
    let exp = int_of_string (String.sub s (e + 1) (String.length s - e - 1)) in
    let digits = String.concat "" (String.split_on_char '.' mant) in
    let digits =
      (* trailing zeros of the mantissa *)
      let n = ref (String.length digits) in
      while !n > 1 && digits.[!n - 1] = '0' do
        decr n
      done;
      String.sub digits 0 !n
    in
    let nd = String.length digits in
    let body =
      if exp < -4 || exp >= 16 then
        let m =
          if nd = 1 then digits
          else String.sub digits 0 1 ^ "." ^ String.sub digits 1 (nd - 1)
        in
        Printf.sprintf "%se%s%02d" m (if exp < 0 then "-" else "+") (abs exp)
      else if exp < 0 then "0." ^ String.make (-exp - 1) '0' ^ digits
      else if nd <= exp + 1 then digits ^ String.make (exp + 1 - nd) '0' ^ ".0"
      else String.sub digits 0 (exp + 1) ^ "." ^ String.sub digits (exp + 1) (nd - exp - 1)
    in
    if neg then "-" ^ body else body

let bytes_repr s =
  let quote = if String.contains s '\'' && not (String.contains s '"') then '"' else '\'' in
  let b = Buffer.create (String.length s + 3) in
  Buffer.add_string b "b";
  Buffer.add_char b quote;
  String.iter
    (fun c ->
      match c with
      | '\\' -> Buffer.add_string b "\\\\"
      | '\t' -> Buffer.add_string b "\\t"
      | '\n' -> Buffer.add_string b "\\n"
      | '\r' -> Buffer.add_string b "\\r"
      | c when c = quote -> Buffer.add_char b '\\'; Buffer.add_char b c
      | c when Char.code c >= 0x20 && Char.code c < 0x7f -> Buffer.add_char b c
      | c -> Buffer.add_string b (Printf.sprintf "\\x%02x" (Char.code c)))
    s;
  Buffer.add_char b quote;
  Buffer.contents b

let py_str = function
  | D.NONE | D.NULL -> "None"
  | D.INT i -> Int64.to_string i
  | D.FLOAT f -> float_repr f
  | D.TEXT s -> s
  | D.BLOB s -> bytes_repr s

(* bool(value) in Python *)
let truthy = function
  | D.NONE | D.NULL -> false
  | D.INT i -> i <> 0L
  | D.FLOAT f -> f <> 0.
  | D.TEXT s | D.BLOB s -> s <> ""

let sql_of = function
  | D.NONE | D.NULL -> O.Null
  | D.INT i -> O.Int (Int64.to_int i)
  | D.FLOAT f -> O.Float f
  | D.TEXT s -> O.Text s
  | D.BLOB s -> O.Blob s

(* ---------------------------------------------------------------- SQLite *)

exception Failed

let check rc =
  if not (rc = Sqlite3.Rc.OK || rc = Sqlite3.Rc.DONE || rc = Sqlite3.Rc.ROW) then raise Failed

let as_text = function
  | D.TEXT s -> Some s
  | D.NONE | D.NULL | D.INT _ | D.FLOAT _ | D.BLOB _ -> None

let as_int = function
  | D.INT i -> Some (Int64.to_int i)
  | D.NONE | D.NULL | D.TEXT _ | D.FLOAT _ | D.BLOB _ -> None

let as_data = function
  | D.TEXT s | D.BLOB s -> s
  | D.NONE | D.NULL | D.INT _ | D.FLOAT _ -> ""

(* The rows of a query; [stop] is asked before each row ([None]: never). *)
let query ?(stop = fun () -> false) db sql args =
  let stmt = try Sqlite3.prepare db sql with Sqlite3.Error _ | Sqlite3.SqliteError _ -> raise Failed in
  Fun.protect
    ~finally:(fun () -> ignore (Sqlite3.finalize stmt))
    (fun () ->
      List.iteri (fun i v -> check (Sqlite3.bind stmt (i + 1) v)) args;
      let rows = ref [] in
      let rec loop () =
        if stop () then ()
        else
          let rc = Sqlite3.step stmt in
          if rc = Sqlite3.Rc.ROW then (
            rows := Sqlite3.row_data stmt :: !rows;
            loop ())
          else if rc = Sqlite3.Rc.DONE then ()
          else raise Failed
      in
      (try loop () with Sqlite3.Error _ | Sqlite3.SqliteError _ -> raise Failed);
      List.rev !rows)

let open_ro uri =
  match Sqlite3.db_open ~mode:`READONLY ~uri:true uri with
  | db ->
      Sqlite3.busy_timeout db 1000;
      Some db
  | exception (Sqlite3.Error _ | Sqlite3.SqliteError _) -> None

let close db = ignore (try Sqlite3.db_close db with Sqlite3.Error _ -> false)

let is_file path =
  match Unix.stat path with
  | st -> st.Unix.st_kind = Unix.S_REG
  | exception Unix.Unix_error _ -> false

(* ---------------------------------------------------------------- OpenCode *)

let nonempty getenv k = match getenv k with Some "" | None -> None | Some v -> Some v

let opencode_path ~getenv =
  let base =
    match nonempty getenv "XDG_DATA_HOME" with
    | Some d -> Filename.concat d "opencode"
    | None ->
        let home =
          match getenv "HOME" with
          | Some h -> h
          | None -> (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir
        in
        Filename.concat (Filename.concat (Filename.concat home ".local") "share") "opencode"
  in
  match nonempty getenv "OPENCODE_DB" with
  | Some named when named <> ":memory:" ->
      if String.length named > 0 && named.[0] = '/' then named
      else Filename.concat base named
  | _ -> Filename.concat base "opencode.db"

let table_name = function Mesh_history_state.V2 -> "session_message" | Mesh_history_state.V1 -> "message"

let text_id = function
  | D.TEXT s -> Some s
  | D.INT i -> Some (Int64.to_string i)
  | D.FLOAT f -> Some (float_repr f)
  | D.BLOB _ | D.NONE | D.NULL -> None

let wrap f = try f () with Failed -> raise O.Sql_error

let opencode_store ~getenv : (module O.STORE) =
  (module struct
    type t = Sqlite3.db

    let file_exists () = is_file (opencode_path ~getenv)

    let open_ () =
      let path = opencode_path ~getenv in
      if is_file path then open_ro ("file:" ^ uri_quote path ^ "?mode=ro") else None

    let close = close

    let has db name =
      query db "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?" [ D.TEXT name ] <> []

    let has_table db ~kind = wrap (fun () -> has db (table_name kind))

    let has_session_messages db ~sid =
      wrap (fun () ->
          has db "session_message"
          && query db "SELECT 1 FROM session_message WHERE session_id=? LIMIT 1" [ D.TEXT sid ] <> [])

    let session_rows db table =
      wrap (fun () ->
          let name = match table with O.Session_v2 -> "session_v2" | O.Session_v1 -> "session" in
          let cols =
            List.filter_map
              (fun r -> as_text r.(1))
              (query db (Printf.sprintf "PRAGMA table_info(%s)" name) [])
          in
          if not (List.for_all (fun c -> List.mem c cols) [ "id"; "directory"; "time_updated" ]) then None
          else
            let pick =
              String.concat ", "
                (List.map
                   (fun c -> if List.mem c cols then c else "NULL AS " ^ c)
                   [ "id"; "directory"; "title"; "version"; "time_created"; "time_updated" ])
            in
            let where = if List.mem "parent_id" cols then " WHERE parent_id IS NULL" else "" in
            Some
              (List.map
                 (fun r -> Array.to_list (Array.map sql_of r))
                 (query db (Printf.sprintf "SELECT %s FROM %s%s" pick name where) [])))

    let row_id db ~kind ~sid ~rowid =
      wrap (fun () ->
          match
            query db
              (Printf.sprintf "SELECT id FROM %s WHERE session_id=? AND rowid=?" (table_name kind))
              [ D.TEXT sid; D.INT (Int64.of_int rowid) ]
          with
          | r :: _ -> Some (Option.value ~default:"" (text_id r.(0)))
          | [] -> None)

    let count_upto db ~kind ~sid ~rowid =
      wrap (fun () ->
          match
            query db
              (Printf.sprintf "SELECT count(*) FROM %s WHERE session_id=? AND rowid<=?" (table_name kind))
              [ D.TEXT sid; D.INT (Int64.of_int rowid) ]
          with
          | r :: _ -> ( match as_int r.(0) with Some n -> n | None -> raise Failed)
          | [] -> raise Failed)

    let messages db ~kind ~sid ~after ~upto =
      wrap (fun () ->
          let v2 = kind = Mesh_history_state.V2 in
          let sql =
            Printf.sprintf "SELECT rowid, id, %s, data FROM %s WHERE session_id=? AND rowid>?%s ORDER BY rowid"
              (if v2 then "type" else "NULL")
              (table_name kind)
              (if upto = None then "" else " AND rowid<=?")
          in
          let args =
            [ D.TEXT sid; D.INT (Int64.of_int after) ]
            @ match upto with None -> [] | Some u -> [ D.INT (Int64.of_int u) ]
          in
          List.map
            (fun r ->
              let mid = r.(1) in
              {
                O.rowid = (match as_int r.(0) with Some i -> i | None -> raise Failed);
                id = Option.value ~default:"" (text_id mid);
                typ = as_text r.(2);
                data = as_data r.(3);
                parts =
                  (fun () ->
                    wrap (fun () ->
                        List.map
                          (fun p -> as_data p.(0))
                          (query db "SELECT data FROM part WHERE message_id=? ORDER BY time_created, id" [ mid ])));
              })
            (query db sql args))

    let search db q ~cancelled =
      let start = Mtime_clock.counter () in
      let over () = Mtime.Span.to_float_ns (Mtime_clock.count start) > 20e9 in
      let stop () = cancelled () || over () in
      let ids = ref [] in
      (try
         List.iter
           (fun (table, col) ->
             if cancelled () then raise Exit;
             let text = if col = "session_id" then "data" else "title" in
             match
               query ~stop db
                 (Printf.sprintf "SELECT DISTINCT %s FROM %s WHERE instr(lower(%s), lower(?)) > 0" col table text)
                 [ D.TEXT q ]
             with
             | rows -> List.iter (fun r -> Option.iter (fun i -> ids := i :: !ids) (text_id r.(0))) rows
             | exception Failed -> ())
           [ ("part", "session_id"); ("session_message", "session_id"); ("session", "id"); ("session_v2", "id") ]
       with Exit -> ());
      List.rev !ids
  end)

(* ---------------------------------------------------------------- codex *)

let codex_titles ~db =
  match open_ro ("file:" ^ db ^ "?mode=ro") with
  | None -> Error ()
  | Some con ->
      Fun.protect
        ~finally:(fun () -> close con)
        (fun () ->
          match query con "select id, title from threads where title != ''" [] with
          | rows ->
              Ok
                (List.filter_map
                   (fun r -> if truthy r.(1) then Some (py_str r.(0), py_str r.(1)) else None)
                   rows)
          | exception Failed -> Error ())
