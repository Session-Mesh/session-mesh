(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* sessionrequests.py, statement for statement. O_NOFOLLOW is not in Unix:
   O_CREAT with O_EXCL never follows a symbolic link (EEXIST), and an
   existing path is then checked with lstat. *)

(* Sqlite3.Rc.t and Sqlite3.Data.t are external variants of many
   constructors: the matches below name the ones they act on. *)
[@@@warning "-4"]

type json = Yojson.Safe.t

exception Store_failed of string

type open_error = Refused of string | Unusable of string | Held of string

let max_active_requests = 128
let max_active_per_source = 16
let max_terminal_requests = 256
let ttl = 15. *. 60.
let claim_ttl = 45.

(* Older servers must never pick up an operator restart as a plain approved
   agent request. They would skip its conversation and process bindings. *)
let approved_states = [ "approved"; "approved_options_v1"; "settings_approved"; "native_approved"; "configured_approved"; "folder_approved"; "titled_approved"; "placed_approved"; "operator_restart_approved"; "yolo_approved" ]
let executing_states = [ "executing"; "settings_executing"; "native_executing"; "configured_executing"; "folder_executing"; "titled_executing"; "placed_executing"; "operator_restart_executing"; "yolo_executing" ]
let active_states = [ "pending"; "claimed" ] @ approved_states @ executing_states

let terminal_states = [ "rejected"; "completed"; "failed"; "execution_unknown" ]
let switchable_agents = [ "claude"; "codex"; "pi"; "opencode" ]
let settings_agents = [ "claude"; "codex" ]
let settings_efforts = [ "low"; "medium"; "high" ]
let file conf = Filename.concat (Lifecycle_stores.conf_dir_path conf) "session-requests.sqlite3"

(* ---- the regular expressions (ASCII classes, fullmatch) ---- *)

let all p s = String.for_all p s
let lower c = c >= 'a' && c <= 'z'
let upper c = c >= 'A' && c <= 'Z'
let digit c = c >= '0' && c <= '9'
let alnum c = lower c || upper c || digit c
let len_between s a b = String.length s >= a && String.length s <= b
let model_re s = len_between s 1 128 && alnum s.[0] && all (fun c -> alnum c || String.contains "._:/-" c) s
let name_re s = len_between s 1 48 && all (fun c -> alnum c || c = '_' || c = '-') s
let tab_nonce_re s = String.length s = 32 && all (fun c -> digit c || (c >= 'a' && c <= 'f')) s
let account_re s = len_between s 1 32 && all (fun c -> lower c || digit c || c = '-') s
let context_revision_re s = String.length s = 64 && all (fun c -> digit c || (c >= 'a' && c <= 'f')) s
let conversation_re s = len_between s 8 64 && alnum s.[0] && all (fun c -> alnum c || c = '_' || c = '-') s
let ses_re s = len_between s 5 100 && String.sub s 0 4 = "ses_" && all alnum (String.sub s 4 (String.length s - 4))
let agent_start_re s = len_between s 1 20 && all digit s

(* ---- JSON as the store writes and reads it ---- *)

let encode v = Py_json.dumps ~ensure_ascii:false ~sort_keys:true ~compact:true v

let decode = function
  | Sqlite3.Data.TEXT s -> ( try Yojson.Safe.from_string s with Yojson.Json_error m -> raise (Store_failed m))
  | _ -> `Null

let get j k = match j with `Assoc l -> ( match List.assoc_opt k (List.rev l) with Some v -> Some v | None -> None) | _ -> None
let mem j k = match j with `Assoc l -> List.mem_assoc k l | _ -> false
let keys j = match j with `Assoc l -> List.sort_uniq String.compare (List.map fst l) | _ -> []
let get_null j k = Option.value (get j k) ~default:`Null
let str_in l = function `String s -> List.mem s l | _ -> false

(* ---- SQLite ---- *)

type kind = Operational | Damaged

exception Sql of kind * string

let classify (rc : Sqlite3.Rc.t) =
  match rc with
  | ERROR | PERM | ABORT | BUSY | LOCKED | READONLY | INTERRUPT | IOERR | FULL | CANTOPEN | PROTOCOL | EMPTY | SCHEMA
  | NOMEM | MISUSE | RANGE ->
      Operational
  | _ -> Damaged

let fail db rc = raise (Sql (classify rc, Sqlite3.errmsg db))
let check db rc = match (rc : Sqlite3.Rc.t) with OK | DONE | ROW -> () | rc -> fail db rc

type param = P of string | F of float | I of int | N

let to_data = function
  | P s -> Sqlite3.Data.TEXT s
  | F f -> Sqlite3.Data.FLOAT f
  | I i -> Sqlite3.Data.INT (Int64.of_int i)
  | N -> Sqlite3.Data.NULL

(* every statement: prepared, bound, stepped to its end, finalised *)
let query db sql params =
  let stmt = try Sqlite3.prepare db sql with Sqlite3.Error _ -> fail db (Sqlite3.errcode db) in
  Fun.protect
    ~finally:(fun () -> ignore (Sqlite3.finalize stmt))
    (fun () ->
      List.iteri (fun i p -> check db (Sqlite3.bind stmt (i + 1) (to_data p))) params;
      let rec rows acc =
        match Sqlite3.step stmt with
        | ROW -> rows (Array.init (Sqlite3.column_count stmt) (Sqlite3.column stmt) :: acc)
        | DONE -> List.rev acc
        | rc -> fail db rc
      in
      rows [])

let exec db sql params = ignore (query db sql params)

type t = {
  path : string;
  clock : unit -> float;
  token : int -> string;
  retain : string -> bool;
  lock : Mutex.t;
  mutable db : Sqlite3.db option;
  mutable owner : Unix.file_descr option;
}

let db t = match t.db with Some db -> db | None -> raise (Store_failed "Cannot operate on a closed database.")

(* [_Transaction]: the lock, BEGIN IMMEDIATE, COMMIT or ROLLBACK on an exception *)
let transaction t f =
  Mutex.lock t.lock;
  Fun.protect
    ~finally:(fun () -> Mutex.unlock t.lock)
    (fun () ->
      let db = db t in
      exec db "BEGIN IMMEDIATE" [];
      match f db with
      | v ->
          exec db "COMMIT" [];
          v
      | exception e ->
          (try exec db "ROLLBACK" [] with Sql _ -> ());
          raise e)

let sql_failed f = try f () with Sql (_, m) -> raise (Store_failed m)

(* ---- files ---- *)

exception Custody of string

let private_file path =
  let info = Unix.lstat path in
  if info.st_kind <> Unix.S_REG then raise (Custody ("Request storage is not a regular file: " ^ path));
  if info.st_uid <> Unix.geteuid () || info.st_perm land 0o077 <> 0 then
    raise (Custody ("Request storage is not private: " ^ path))

let lexists p = match Unix.lstat p with _ -> true | exception Unix.Unix_error (Unix.ENOENT, _, _) -> false

let rec mkdir_parents path mode =
  match Unix.mkdir path mode with
  | () -> ()
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      mkdir_parents (Filename.dirname path) 0o777;
      Unix.mkdir path mode

let private_directory parent =
  (try mkdir_parents parent 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
  let info = Unix.lstat parent in
  if info.st_kind <> Unix.S_DIR then raise (Custody ("Invalid configuration directory: " ^ parent));
  if info.st_uid <> Unix.geteuid () || info.st_perm land 0o077 <> 0 then
    raise (Custody ("Configuration directory is not private: " ^ parent))

(* The BSD flock binding of mesh_worklog: sessionrequests.py takes fcntl.flock
   on the same file, and Unix.lockf is a different lock on Linux. *)
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

exception Owned of string

let lock_file path = path ^ ".lock"

(* [sessionrequests._owner_lock]: the store has one owner at a time (mesh-web
   or server.py, never both on one configuration directory), because opening it
   turns every in-flight row into execution_unknown. A non-blocking exclusive
   flock on <store>.lock, held until [close]: it belongs to the open file
   description, so it dies with the process (a crash leaves no stale lock) and
   O_CLOEXEC keeps it from children. The file is created 0600 with O_EXCL (which
   never follows a link) and never removed; an existing one must be this user's
   private regular file, the very one opened (no symbolic link, dangling or not). *)
let owner_lock path =
  let lock = lock_file path in
  private_directory (Filename.dirname path);
  let not_regular () = raise (Custody ("Request storage lock is not a regular file: " ^ lock)) in
  let fd =
    match Unix.openfile lock [ O_RDWR; O_CREAT; O_EXCL; O_CLOEXEC ] 0o600 with
    | fd -> fd
    | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
        if (Unix.lstat lock).st_kind <> Unix.S_REG then not_regular ();
        Unix.openfile lock [ O_RDWR; O_CLOEXEC ] 0
  in
  match
    let opened = Unix.fstat fd and named = Unix.lstat lock in
    if
      opened.st_kind <> Unix.S_REG || named.st_kind <> Unix.S_REG || opened.st_dev <> named.st_dev
      || opened.st_ino <> named.st_ino || opened.st_nlink <> 1
    then not_regular ();
    if opened.st_uid <> Unix.geteuid () || opened.st_perm land 0o077 <> 0 then
      raise (Custody ("Request storage lock is not private: " ^ lock));
    if not (flock_try fd) then
      raise (Owned ("another process owns the session-request store (lock " ^ lock ^ " is held)"))
  with
  | () -> fd
  | exception e ->
      (try Unix.close fd with Unix.Unix_error _ -> ());
      raise e

let prepare_private_database path =
  private_directory (Filename.dirname path);
  (match Unix.openfile path [ O_CREAT; O_EXCL; O_WRONLY; O_CLOEXEC ] 0o600 with
  | fd -> Unix.close fd
  | exception Unix.Unix_error (Unix.EEXIST, _, _) -> private_file path);
  List.iter (fun suffix -> if lexists (path ^ suffix) then private_file (path ^ suffix)) [ "-wal"; "-shm" ]

let keep_set_aside = 3

(* [int(digits)] as an ordered key: no leading zero, then shorter is smaller *)
let stamp_key digits =
  let n = String.length digits in
  let rec first i = if i < n - 1 && digits.[i] = '0' then first (i + 1) else i in
  let d = String.sub digits (first 0) (n - first 0) in
  (String.length d, d)

let prune_set_aside path =
  let dir = Filename.dirname path and base = Filename.basename path in
  let prefix = base ^ ".corrupt-" in
  let stamp name =
    let n = String.length prefix in
    if String.length name > n && String.sub name 0 n = prefix then
      let rest = String.sub name n (String.length name - n) in
      let digits, suffix =
        match String.index_opt rest '-' with
        | Some i -> (String.sub rest 0 i, String.sub rest i (String.length rest - i))
        | None -> (rest, "")
      in
      if digits <> "" && all digit digits && (suffix = "" || suffix = "-wal" || suffix = "-shm") then
        Some (stamp_key digits, name)
      else None
    else None
  in
  let copies = Array.to_list (Sys.readdir dir) |> List.filter_map stamp in
  let stamps = List.sort_uniq compare (List.map fst copies) in
  let drop = List.length stamps - keep_set_aside in
  List.iteri
    (fun i s ->
      if i < drop then
        List.iter
          (fun (s', name) -> if s = s' then try Sys.remove (Filename.concat dir name) with Sys_error _ -> ())
          copies)
    stamps

let set_aside path message =
  let ns = Printf.sprintf "%.0f" (Unix.gettimeofday () *. 1e9) in
  let aside = path ^ ".corrupt-" ^ ns in
  List.iter (fun suffix -> if Sys.file_exists (path ^ suffix) then Unix.rename (path ^ suffix) (aside ^ suffix)) [ ""; "-wal"; "-shm" ];
  Printf.eprintf
    "sessionrequests: %s is not a usable database (%s); moved to %s, starting with no pending session requests\n%!" path
    message aside;
  prune_set_aside path

(* ---- rows ---- *)

let columns =
  "id, action, source_json, preset, requested_name, model, state, created_at, result_json, claim_tab_nonce, \
   claim_nonce, claim_expires_at, decision, decided_claim_nonce, terminal_at, account, from_account, effort, \
   conversation, approved_options_json, approved_options_revision, switch_binding_json, cwd, command, initial_prompt, folder, requested_title"

let c_id = 0
let c_action = 1
let c_source = 2
let c_preset = 3
let c_name = 4
let c_model = 5
let c_state = 6
let c_created = 7
let c_result = 8
let c_tab = 9
let c_nonce = 10
let c_expires = 11
let c_decision = 12
let c_decided = 13
let c_account = 15
let c_from = 16
let c_effort = 17
let c_conversation = 18
let c_options = 19
let c_binding = 21
let c_cwd = 22
let c_command = 23
let c_initial_prompt = 24
let c_folder = 25
let c_title = 26

let value : Sqlite3.Data.t -> json = function
  | TEXT s -> `String s
  | FLOAT f -> `Float f
  | INT i -> `Int (Int64.to_int i)
  | NULL | NONE -> `Null
  | BLOB s -> `String s

let text (row : Sqlite3.Data.t array) i = match row.(i) with TEXT s -> Some s | _ -> None
let real (row : Sqlite3.Data.t array) i = match row.(i) with FLOAT f -> Some f | INT i -> Some (Int64.to_float i) | _ -> None

let public_state = function
  | state when List.mem state approved_states -> "approved"
  | state when List.mem state executing_states -> "executing"
  | s -> s

let configured_row row =
  (text row c_action = Some "create"
     && List.exists (fun i -> text row i <> None)
          [ c_cwd; c_command; c_initial_prompt; c_effort; c_account; c_title; c_folder ])

(* [Requests._row] *)
let row_json (row : Sqlite3.Data.t array) =
  let action = value row.(c_action) in
  let settings = action = `String "settings" in
  let details =
    if not (configured_row row) then []
    else
      List.filter_map
        (fun (key, i) -> Option.map (fun v -> (key, `String v)) (text row i))
        [ ("cwd", c_cwd); ("command", c_command); ("initial_prompt", c_initial_prompt); ("effort", c_effort); ("title", c_title); ("folder", c_folder) ]
  in
  `Assoc
    ([
       ("id", value row.(c_id)); ("action", action); ("source", decode row.(c_source)); ("preset", value row.(c_preset));
       ("name", value row.(c_name)); ("model", value row.(c_model));
     ]
    @ (if settings then [ ("effort", value row.(c_effort)); ("conversation", value row.(c_conversation)) ] else [])
    @ (if action = `String "assign_folder" then [ ("folder", value row.(c_folder)) ] else [])
    @ details
    @ [
        ("account", value row.(c_account)); ("from_account", value row.(c_from));
        ("state", match text row c_state with Some s -> `String (public_state s) | None -> value row.(c_state));
        ("created_at", value row.(c_created)); ("result", decode row.(c_result));
        ("lease_expires_at", value row.(c_expires));
      ]
    @ match row.(c_binding) with NULL | NONE -> [] | b -> [ ("switch_binding", decode b) ])

let select db id = match query db ("SELECT " ^ columns ^ " FROM session_requests WHERE id = ?") [ P id ] with r :: _ -> Some r | [] -> None
let slots l = String.concat "," (List.map (fun _ -> "?") l)
let strings l = List.map (fun s -> P s) l

(* [_prune_locked] *)
let prune db now =
  exec db
    "UPDATE session_requests SET state = 'pending', claim_tab_nonce = NULL, claim_nonce = NULL, claim_expires_at = \
     NULL WHERE state = 'claimed' AND claim_expires_at <= ?"
    [ F now ];
  exec db
    ("UPDATE session_requests SET state = 'failed', result_json = ?, terminal_at = ? WHERE state IN ("
    ^ slots approved_states ^ ") AND created_at + ? <= ?")
    ([ P (encode (`Assoc [ ("error", `String "Authorization expired before execution") ])); F now ]
    @ strings approved_states @ [ I (int_of_float ttl); F now ]);
  exec db
    "DELETE FROM session_requests WHERE (state IN ('pending', 'claimed') AND created_at + ? <= ?) OR (state IN \
     ('rejected', 'completed', 'failed', 'execution_unknown')  AND terminal_at + ? <= ? AND NOT \
     mesh_retain_terminal(id))"
    [ I (int_of_float ttl); F now; I (int_of_float ttl); F now ];
  exec db
    ("DELETE FROM session_requests WHERE id IN (SELECT id FROM session_requests WHERE state IN ("
    ^ slots terminal_states
    ^ ") AND NOT mesh_retain_terminal(id) ORDER BY terminal_at DESC, id DESC LIMIT -1 OFFSET ?)")
    (strings terminal_states @ [ I max_terminal_requests ])

(* ---- opening ---- *)

let umask_lock = Mutex.create ()

let token_urlsafe n = Mesh_secrets.token_urlsafe (Mesh_secrets.urandom n)

let connect t =
  t.db <- None;
  prepare_private_database t.path;
  Mutex.lock umask_lock;
  let old_mask = Unix.umask 0o077 in
  let restore () =
    ignore (Unix.umask old_mask);
    Mutex.unlock umask_lock
  in
  (match
     let db = Sqlite3.db_open t.path in
     t.db <- Some db;
     Sqlite3.busy_timeout db 5000;
     Sqlite3.create_fun1 db "mesh_retain_terminal" (fun id ->
         let id = match id with TEXT s -> s | other -> Sqlite3.Data.to_string_debug other in
         Sqlite3.Data.INT (if t.retain id then 1L else 0L));
     exec db "PRAGMA foreign_keys = ON" [];
     exec db "PRAGMA journal_mode = WAL" [];
     exec db "PRAGMA synchronous = FULL" [];
     (match query db "PRAGMA quick_check" [] with
     | [| TEXT "ok" |] :: _ -> ()
     | [| check |] :: _ -> raise (Sql (Damaged, "quick_check: " ^ Sqlite3.Data.to_string_coerce check))
     | _ -> raise (Sql (Damaged, "quick_check: no result")));
     exec db
       "CREATE TABLE IF NOT EXISTS session_requests (\n\
       \                        id TEXT PRIMARY KEY,\n\
       \                        action TEXT NOT NULL,\n\
       \                        source_json TEXT NOT NULL,\n\
       \                        preset TEXT,\n\
       \                        requested_name TEXT,\n\
       \                        model TEXT,\n\
       \                        state TEXT NOT NULL,\n\
       \                        created_at REAL NOT NULL,\n\
       \                        result_json TEXT,\n\
       \                        claim_tab_nonce TEXT,\n\
       \                        claim_nonce TEXT,\n\
       \                        claim_expires_at REAL,\n\
       \                        decision INTEGER,\n\
       \                        decided_claim_nonce TEXT,\n\
       \                        terminal_at REAL\n\
       \                    )"
       [];
     let present = List.filter_map (fun r -> match r.(1) with Sqlite3.Data.TEXT s -> Some s | _ -> None) (query db "PRAGMA table_info(session_requests)" []) in
     List.iter
       (fun column ->
         if not (List.mem column present) then exec db ("ALTER TABLE session_requests ADD COLUMN " ^ column ^ " TEXT") [])
       [
         "account"; "from_account"; "effort"; "conversation"; "approved_options_json"; "approved_options_revision";
         "switch_binding_json"; "cwd"; "command"; "initial_prompt"; "folder"; "requested_title";
       ];
     exec db
       "\n\
       \                    CREATE TRIGGER IF NOT EXISTS session_requests_require_create_snapshot\n\
       \                    BEFORE UPDATE OF state ON session_requests\n\
       \                    WHEN NEW.action = 'create' AND NEW.state = 'approved'\n\
       \                    BEGIN\n\
       \                        SELECT RAISE(ABORT, 'create approval requires bound launch options');\n\
       \                    END\n\
       \                "
       []
   with
  | () -> restore ()
  | exception e ->
      restore ();
      raise e);
  List.iter (fun suffix -> if lexists (t.path ^ suffix) then private_file (t.path ^ suffix)) [ ""; "-wal"; "-shm" ];
  transaction t (fun db ->
      exec db "CREATE TABLE IF NOT EXISTS session_yolo_grants (source_json TEXT PRIMARY KEY NOT NULL)" [];
      exec db
        "CREATE TRIGGER IF NOT EXISTS yolo_legacy_approval BEFORE UPDATE OF state ON session_requests
         WHEN (NEW.preset = 'codex-yolo' OR NEW.action = 'allow_yolo') AND NEW.state IN
         ('approved', 'approved_options_v1', 'configured_approved', 'titled_approved', 'executing', 'configured_executing', 'titled_executing', 'placed_approved', 'placed_executing')
         BEGIN SELECT RAISE(ABORT, 'YOLO requires a compatible approval'); END" [];
      List.iter
        (fun operation ->
          let trigger = if operation = "INSERT" then "settings_legacy_insert" else "settings_legacy_update" in
          exec db
            ("CREATE TRIGGER IF NOT EXISTS " ^ trigger ^ " BEFORE " ^ operation
           ^ " ON session_requests WHEN NEW.action = 'settings' AND NEW.state IN ('approved', 'executing') BEGIN \
              SELECT RAISE(ABORT, 'settings action requires a compatible server'); END")
            [])
        [ "INSERT"; "UPDATE OF state, action" ];
      List.iter
        (fun operation ->
          let trigger = if operation = "INSERT" then "native_switch_legacy_insert" else "native_switch_legacy_update" in
          exec db
            ("CREATE TRIGGER IF NOT EXISTS " ^ trigger ^ " BEFORE " ^ operation
           ^ " ON session_requests WHEN NEW.action = 'switch_account' AND NEW.switch_binding_json IS NOT NULL AND \
              NEW.state IN ('approved', 'executing') BEGIN SELECT RAISE(ABORT, 'native switch requires a compatible \
              server'); END")
            [])
        [ "INSERT"; "UPDATE OF state, action, switch_binding_json" ];
      List.iter
        (fun operation ->
          let trigger = if operation = "INSERT" then "configured_legacy_insert" else "configured_legacy_update" in
          exec db
            ("CREATE TRIGGER IF NOT EXISTS " ^ trigger ^ " BEFORE " ^ operation
           ^ " ON session_requests WHEN (NEW.action = 'create' AND \
              (NEW.cwd IS NOT NULL OR NEW.command IS NOT NULL OR NEW.initial_prompt IS NOT NULL OR \
               NEW.effort IS NOT NULL OR NEW.account IS NOT NULL)) AND \
              NEW.state IN ('approved', 'approved_options_v1', 'executing') BEGIN \
              SELECT RAISE(ABORT, 'configured session request requires a compatible server'); END")
            [])
        [ "INSERT"; "UPDATE OF state, action, cwd, command, initial_prompt, effort, account" ];
      exec db
        "CREATE TRIGGER IF NOT EXISTS title_legacy_approval BEFORE UPDATE OF state ON session_requests
         WHEN NEW.requested_title IS NOT NULL AND NEW.state IN
         ('approved', 'approved_options_v1', 'executing', 'configured_approved', 'configured_executing') BEGIN
         SELECT RAISE(ABORT, 'session title requires a compatible server'); END" [];
      exec db
        "CREATE TRIGGER IF NOT EXISTS create_folder_legacy_approval BEFORE UPDATE OF state ON session_requests \
         WHEN NEW.action = 'create' AND NEW.folder IS NOT NULL AND NEW.state IN \
         ('approved', 'approved_options_v1', 'executing', 'configured_approved', 'configured_executing', \
         'titled_approved', 'titled_executing') BEGIN \
         SELECT RAISE(ABORT, 'session list folder requires a compatible server'); END" [];
      exec db
        "CREATE TRIGGER IF NOT EXISTS folder_legacy_approval BEFORE UPDATE OF state ON session_requests \
         WHEN NEW.action = 'assign_folder' AND NEW.state IN ('approved', 'executing') BEGIN \
         SELECT RAISE(ABORT, 'folder assignment requires a compatible server'); END" [];
      exec db
        "UPDATE session_requests SET state = 'native_approved' WHERE action = 'switch_account' AND \
         switch_binding_json IS NOT NULL AND state = 'approved'"
        [];
      exec db
        "UPDATE session_requests SET state = 'failed', result_json = ?, terminal_at = ? WHERE action = 'settings' AND \
         state = 'approved'"
        [ P (encode (`Assoc [ ("error", `String "Settings approval invalidated during upgrade") ])); F (t.clock ()) ];
      exec db
        "UPDATE session_requests SET state = 'completed', terminal_at = ? \
         WHERE state IN ('titled_executing', 'placed_executing', 'yolo_executing') AND result_json IS NOT NULL"
        [ F (t.clock ()) ];
      exec db
        ("UPDATE session_requests SET state = 'execution_unknown', result_json = ?, terminal_at = ? WHERE state IN ("
        ^ slots executing_states ^ ")")
        ([ P (encode (`Assoc [ ("error", `String "Execution result unknown after restart") ])); F (t.clock ()) ]
        @ strings executing_states);
      prune db (t.clock ()))

let close_db t =
  match t.db with
  | Some db ->
      ignore (Sqlite3.db_close db);
      t.db <- None
  | None -> ()

let open_once t =
  try connect t
  with e ->
    close_db t;
    raise e

let release_owner t =
  match t.owner with
  | Some fd ->
      t.owner <- None;
      (try Unix.close fd with Unix.Unix_error _ -> ())
  | None -> ()

let open_unlocked t path =
  let attempt () =
    try
      open_once t;
      Ok t
    with
    | Custody m -> Error (Refused m)
    | Sql (Operational, m) -> Error (Unusable m)
    | Unix.Unix_error (e, f, a) -> Error (Unusable (Printf.sprintf "%s: %s (%s)" f (Unix.error_message e) a))
    | Sys_error m | Sqlite3.Error m -> Error (Unusable m)
  in
  match attempt () with
  | exception Sql (Damaged, m) -> (
      match set_aside path m with
      | () -> ( try attempt () with Sql (Damaged, m) -> Error (Unusable m))
      | exception (Unix.Unix_error _ | Sys_error _) -> Error (Unusable m))
  | r -> r

let open_store ?(clock = Unix.gettimeofday) ?(token = token_urlsafe) ~retain_terminal path =
  let t = { path; clock; token; retain = retain_terminal; lock = Mutex.create (); db = None; owner = None } in
  (* the owner lock first: before the file is created, set aside or rewritten *)
  match owner_lock path with
  | exception Owned m -> Error (Held m)
  | exception Custody m -> Error (Refused m)
  | exception Unix.Unix_error (e, f, a) -> Error (Unusable (Printf.sprintf "%s: %s (%s)" f (Unix.error_message e) a))
  | exception Sys_error m -> Error (Unusable m)
  | fd -> (
      t.owner <- Some fd;
      match open_unlocked t path with
      | Ok _ as r -> r
      | Error _ as r ->
          release_owner t;
          r
      | exception e ->
          release_owner t;
          raise e)

let close t =
  Mutex.lock t.lock;
  Fun.protect
    ~finally:(fun () -> Mutex.unlock t.lock)
    (fun () -> Fun.protect ~finally:(fun () -> release_owner t) (fun () -> close_db t))

(* ---- validation (Requests._switch, _switch_binding, create) ---- *)

exception Value_error of string

let invalid m = raise (Value_error m)
let positive_int = function `Int i -> i > 0 | `Intlit s -> String.length s > 0 && s.[0] <> '-' | _ -> false

let switch_binding_exn binding ~source ~from_account ~account =
  let required = [ "agent_pid"; "agent_start"; "backend"; "conversation"; "source"; "target" ] in
  let ks = keys binding in
  (match binding with `Assoc _ -> () | _ -> invalid "Invalid switch binding");
  if not (ks = required || ks = List.sort String.compare ("initiator" :: required)
          || (ks = List.sort String.compare ("interrupt" :: "initiator" :: required)
              && get_null binding "interrupt" = `Bool true && get_null binding "backend" <> `String "opencode")) then invalid "Invalid switch binding";
  if mem binding "initiator" && not (G7b_py.eq (get_null binding "initiator") (`String "operator")) then
    invalid "Invalid switch binding";
  (match (get_null binding "conversation", get_null binding "agent_pid", get_null binding "agent_start") with
  | `String c, pid, `String start when conversation_re c && positive_int pid && agent_start_re start -> ()
  | _ -> invalid "Invalid switch binding");
  let backend = get_null binding "backend" in
  if (not (G7b_py.eq backend (get_null source "agent"))) || not (str_in switchable_agents backend) then
    invalid "Invalid switch binding";
  if backend = `String "opencode" then begin
    let conversation = match get_null binding "conversation" with `String c -> c | _ -> "" in
    if G7b_py.eq from_account (`String "default") || G7b_py.eq account (`String "default") || not (ses_re conversation)
    then invalid "Invalid OpenCode switch binding"
  end;
  List.iter
    (fun (key, expected) ->
      let part = get_null binding key in
      match part with
      | `Assoc _
        when keys part = [ "context_revision"; "id" ]
             && G7b_py.eq (get_null part "id") expected
             && match get_null part "context_revision" with `String r -> context_revision_re r | _ -> false ->
          ()
      | _ -> invalid "Invalid switch binding")
    [ ("source", from_account); ("target", account) ];
  binding

let switch_binding binding ~source ~from_account ~account =
  match switch_binding_exn binding ~source ~from_account ~account with b -> Some b | exception Value_error _ -> None

let optional_model = function
  | `Null -> None
  | `String m when model_re m -> Some m
  | _ -> invalid "Invalid model"

let optional_text body key ~limit ~valid ~message =
  match get_null body key with
  | `Null -> `Null
  | `String s as v
    when len_between s 1 limit && String.trim s <> "" && String.is_valid_utf_8 s && valid s ->
      v
  | _ -> invalid message

let absolute_cwd s = not (Filename.is_relative s) && G7b_pystr.is_printable s

let prompt_text s =
  String.map (function '\n' | '\t' -> ' ' | c -> c) s |> G7b_pystr.is_printable

let validate source body ~enabled_agent ~resumable ~current_account ~conversation ~switch_binding =
  (match body with
  | `Assoc l
    when List.length l = List.length (keys body)
         && List.for_all
              (fun (k, _) ->
                List.mem k [ "action"; "preset"; "name"; "model"; "account"; "effort"; "cwd"; "command"; "initial_prompt"; "folder"; "identifier"; "title" ])
              l ->
      ()
  | _ -> invalid "Invalid request fields");
  let action = get_null body "action" in
  let action =
    match action with
    | `String (("create" | "restart" | "switch_account" | "settings" | "assign_folder" | "allow_yolo") as a) -> a
    | _ -> invalid "Invalid session action"
  in
  if action = "allow_yolo" then begin
    if keys body <> [ "action" ] then invalid "Invalid request fields";
    if not (enabled_agent "codex-yolo") then invalid "Unknown or disabled agent preset"
  end;
  let folder =
    if action = "assign_folder" then begin
      if keys body <> [ "action"; "folder" ] then invalid "Invalid request fields";
      match get_null body "folder" with
      | `String name when name <> "" && Lifecycle_text.clean name = name -> `String name
      | _ -> invalid "Invalid session list folder"
    end
    else if action = "create" then
      match get_null body "folder" with
      | `Null -> `Null
      | `String name when name <> "" && String.is_valid_utf_8 name && Lifecycle_text.clean name = name -> `String name
      | _ -> invalid "Invalid session list folder"
    else if mem body "folder" then invalid "Invalid request fields"
    else `Null
  in
  let agent = get_null source "agent" in
  let account, from_account, switch_binding =
    if action = "switch_account" then begin
      if keys body <> [ "account"; "action" ] then invalid "Invalid request fields";
      let account = get_null body "account" in
      (match account with `String a when account_re a -> () | _ -> invalid "Invalid account");
      if (not (str_in switchable_agents agent)) || not (match agent with `String a -> resumable a | _ -> false) then
        invalid "Account switching is unavailable for this agent";
      let current = match current_account with Some c when account_re c -> c | _ -> invalid "Invalid account" in
      if G7b_py.eq account (`String current) then invalid "This session already runs under this account";
      if agent = `String "pi" && switch_binding = None then invalid "Pi switching requires a native profile binding";
      if agent = `String "opencode" && switch_binding = None then
        invalid "OpenCode switching requires a native profile binding";
      let binding =
        Option.map (fun b -> switch_binding_exn b ~source ~from_account:(`String current) ~account) switch_binding
      in
      (account, `String current, binding)
    end
    else if switch_binding <> None then invalid "Only an account switch has a binding"
    else if action = "create" then
      let account = get_null body "account" in
      (match account with
      | `Null -> ()
      | `String a when account_re a -> ()
      | _ -> invalid "Invalid account");
      (account, `Null, None)
    else if mem body "account" then invalid "Only an account switch names an account"
    else (`Null, `Null, None)
  in
  let model = optional_model (get_null body "model") in
  let effort = get_null body "effort" in
  if action = "settings" then begin
    if (not (str_in settings_agents agent)) || (match conversation with None | Some "" -> true | Some _ -> false) then
      invalid "Settings changes require an exact conversation for a supported agent";
    if List.exists (fun k -> not (List.mem k [ "action"; "model"; "effort" ])) (keys body) then
      invalid "Settings requests specify only a model or reasoning effort";
    if mem body "effort" && not (str_in settings_efforts effort) then invalid "Unsupported reasoning effort";
    if (mem body "model" && model = None) || (model = None && effort = `Null) then
      invalid "Specify a model or reasoning effort"
  end
  else if action = "create" then begin
    if effort <> `Null && not (str_in settings_efforts effort) then invalid "Unsupported reasoning effort"
  end
  else if mem body "effort" then invalid "Only a settings request selects a reasoning effort";
  let cwd, command, initial_prompt, title =
    match action with
    | "create" ->
        let title = match get_null body "title" with
          | `Null -> `Null
          | `String text when String.is_valid_utf_8 text ->
              let title = Lifecycle_text.clean text |> Mesh_python_text.collapse_spaces in
              if title = "" then invalid "Invalid session title";
              `String title
          | _ -> invalid "Invalid session title"
        in
        ( optional_text body "cwd" ~limit:4096 ~valid:absolute_cwd ~message:"Working directory must be an absolute path",
          optional_text body "command" ~limit:4096 ~valid:G7b_pystr.is_printable ~message:"Invalid session command",
          optional_text body "initial_prompt" ~limit:8192 ~valid:prompt_text ~message:"Invalid initial prompt", title )
    | _ ->
        if List.exists (mem body) [ "cwd"; "command"; "initial_prompt"; "identifier"; "title" ] then invalid "Invalid request fields";
        (`Null, `Null, `Null, `Null)
  in
  let preset, name =
    match action with
    | "switch_account" | "assign_folder" | "allow_yolo" -> (agent, `Null)
    | "create" ->
        let preset = match get_null body "preset" with `String p -> p | _ -> invalid "Unknown or disabled agent preset" in
        if preset = "codex-yolo" && command <> `Null then invalid "Invalid request fields";
        if not (enabled_agent preset) then invalid "Unknown or disabled agent preset";
        let name =
          match (get_null body "identifier", get_null body "name") with
          | `Null, name | name, `Null -> name
          | identifier, name when identifier = name -> identifier
          | _ -> invalid "Session identifier conflicts with name"
        in
        (match name with `Null -> () | `String n when name_re n -> () | _ -> invalid "Invalid session name");
        (`String preset, name)
    | _ ->
        if get_null body "preset" <> `Null || get_null body "name" <> `Null then
          invalid "A resume can only target the current session";
        if not (match agent with `String a -> resumable a | _ -> false) then invalid "This agent does not support resume";
        (agent, `Null)
  in
  (action, preset, name, model, effort, account, from_account, switch_binding, cwd, command, initial_prompt, folder, title)

let opt_param = function `String s -> P s | `Null -> N | j -> P (Yojson.Safe.to_string j)
let state_params = strings active_states

let create_request ~operator_restart t ~source body ~enabled_agent ~resumable ?current_account ?conversation ?yolo_options
    ?switch_binding ?(unique_active_switch = false) () =
  match validate source body ~enabled_agent ~resumable ~current_account ~conversation ~switch_binding with
  | exception Value_error m -> Error m
  | action, preset, name, model, effort, account, from_account, binding, cwd, command, initial_prompt, folder, title -> (
      let now = t.clock () and request_id = t.token 18 in
      let source_json = encode source in
      sql_failed @@ fun () ->
      match
        transaction t (fun db ->
            prune db now;
            let count db sql params = match query db sql params with [| INT n |] :: _ -> Int64.to_int n | _ -> 0 in
            let active = count db ("SELECT count(*) FROM session_requests WHERE state IN (" ^ slots active_states ^ ")") state_params in
            let for_source =
              count db
                ("SELECT count(*) FROM session_requests WHERE state IN (" ^ slots active_states ^ ") AND source_json = ?")
                (state_params @ [ P source_json ])
            in
            if unique_active_switch || operator_restart then begin
              let states =
                if operator_restart then approved_states @ executing_states else active_states
              in
              let rows =
                query db
                  ("SELECT source_json FROM session_requests WHERE action = ? AND state IN (" ^ slots states ^ ")")
                  (P (if operator_restart then "restart" else "switch_account") :: strings states)
              in
              if
                List.exists
                  (fun row ->
                    let stored = decode row.(0) in
                    List.for_all (fun k -> G7b_py.eq (get_null stored k) (G7b_py.item source k)) [ "id"; "created"; "agent" ])
                  rows
              then
                invalid
                  (if operator_restart then "A restart is already in progress for this session"
                   else "An account switch is already pending for this session")
            end;
            if active >= max_active_requests then invalid "Too many active session requests";
            if for_source >= max_active_per_source then invalid "Too many active requests for this session";
            let delegated =
              action = "create" && preset = `String "codex-yolo"
              && folder = `Null && Option.is_some yolo_options
              && query db "SELECT source_json FROM session_yolo_grants WHERE source_json = ?" [ P source_json ] <> []
            in
            exec db
              "INSERT INTO session_requests (id, action, source_json, preset, requested_name, model, account, \
               from_account, effort, conversation, switch_binding_json, cwd, command, initial_prompt, folder, requested_title, state, created_at) VALUES (?, ?, ?, ?, ?, ?, \
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
              [
                P request_id; P action; P source_json; opt_param preset; opt_param name;
                (match model with Some m -> P m | None -> N); opt_param account; opt_param from_account;
                opt_param effort; (match conversation with Some c -> P c | None -> N);
                (match binding with Some b -> P (encode b) | None -> N);
                opt_param cwd; opt_param command; opt_param initial_prompt; opt_param folder; opt_param title;
                P (if operator_restart then "operator_restart_approved" else "pending"); F now;
              ];
            if delegated then begin
              let revision, options = Option.get yolo_options in
              exec db
                "UPDATE session_requests SET state = 'yolo_approved', decision = 1, approved_options_json = ?, approved_options_revision = ? WHERE id = ?"
                [ P (encode (`List (List.map (fun option -> `String option) options))); P revision; P request_id ]
            end;
            select db request_id)
      with
      | Some row -> Ok (row_json row)
      | None -> raise (Store_failed "inserted row missing")
      | exception Value_error m -> Error m)

let create = create_request ~operator_restart:false

let approve_operator_restart t ~source ~resumable =
  create_request ~operator_restart:true t ~source (`Assoc [ ("action", `String "restart") ])
    ~enabled_agent:(fun _ -> false) ~resumable ()

let read_row t id = sql_failed @@ fun () -> Option.map row_json (transaction t (fun db -> prune db (t.clock ()); select db id))

let own t id source =
  match read_row t id with Some item when G7b_py.eq (G7b_py.item item "source") source -> Some item | _ -> None

let status t id = read_row t id

let listing ?(params = []) t sql =
  sql_failed @@ fun () ->
  List.map row_json (transaction t (fun db -> prune db (t.clock ()); query db sql params))

let pending t =
  listing t ("SELECT " ^ columns ^ " FROM session_requests WHERE state IN ('pending', 'claimed') ORDER BY created_at, id")

let approved t =
  listing ~params:(strings approved_states) t
    ("SELECT " ^ columns ^ " FROM session_requests WHERE state IN (" ^ slots approved_states ^ ") ORDER BY created_at, id")

type claim = { request : json; tab_nonce : string; claim_nonce : string; lease_expires_at : json }

let claim_json c =
  `Assoc
    [
      ("request", c.request); ("tab_nonce", `String c.tab_nonce); ("claim_nonce", `String c.claim_nonce);
      ("lease_expires_at", c.lease_expires_at);
    ]

(* secrets.compare_digest on bytes: the time does not depend on where they differ *)
let compare_digest a b = Eqaf.equal a b

let claim t request_id ~tab_nonce ~claim_nonce =
  if not (tab_nonce_re tab_nonce) then Error "Invalid tab identity"
  else
    let now = t.clock () in
    sql_failed @@ fun () ->
    Ok
      (transaction t (fun db ->
           prune db now;
           match select db request_id with
           | None -> None
           | Some row -> (
               match text row c_state with
               | Some "claimed" -> (
                   match (claim_nonce, text row c_tab, text row c_nonce) with
                   | Some presented, Some tab, Some held when tab = tab_nonce && compare_digest held presented ->
                       Some { request = row_json row; tab_nonce; claim_nonce = presented; lease_expires_at = value row.(c_expires) }
                   | _ -> None)
               | Some "pending" -> (
                   match claim_nonce with
                   | Some _ -> None
                   | None -> (
                       let secret = t.token 24 in
                       let created = Option.value (real row c_created) ~default:0. in
                       let expires = Float.min (now +. claim_ttl) (created +. ttl) in
                       exec db
                         "UPDATE session_requests SET state = 'claimed', claim_tab_nonce = ?, claim_nonce = ?, \
                          claim_expires_at = ? WHERE id = ? AND state = 'pending'"
                         [ P tab_nonce; P secret; F expires; P request_id ];
                       if Sqlite3.changes db <> 1 then None
                       else
                         match select db request_id with
                         | Some row -> Some { request = row_json row; tab_nonce; claim_nonce = secret; lease_expires_at = `Float expires }
                         | None -> None))
               | _ -> None)))

let decided row ~approve ~claim_nonce =
  text row c_decided = Some claim_nonce
  && match row.(c_decision) with INT d -> Int64.to_int d = if approve then 1 else 0 | _ -> false

let existing_decision t request_id ~approve ~claim_nonce =
  sql_failed @@ fun () ->
  transaction t (fun db ->
      prune db (t.clock ());
      match select db request_id with Some row when decided row ~approve ~claim_nonce -> Some (row_json row) | _ -> None)

let decide t request_id ~approve ~claim_nonce ~approved_options ~options_revision =
  let now = t.clock () in
  sql_failed @@ fun () ->
  transaction t (fun db ->
      prune db now;
      match select db request_id with
      | None -> Error `Missing
      | Some row when decided row ~approve ~claim_nonce -> Ok (row_json row)
      | Some row -> (
          let action = text row c_action in
          let create = action = Some "create" in
          let held =
            text row c_state = Some "claimed"
            && text row c_nonce = Some claim_nonce
            && match real row c_expires with Some e -> not (e <= now) | None -> false
          in
          if not held then
            (* a row some lease already decided is closed to this one; any other row is claimable again *)
            if text row c_decided <> None then Error `Conflict else Error `Lease_lost
          else
            match (approve && create, approved_options, options_revision) with
            | true, None, _ | true, _, (`Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _) -> Error `Invalid
            | _ ->
                let state =
                  if not approve then "rejected"
                  else if action = Some "allow_yolo" then "completed"
                  else if text row c_preset = Some "codex-yolo" then "yolo_approved"
                  else if action = Some "assign_folder" then "folder_approved"
                  else if create && text row c_folder <> None then "placed_approved"
                  else if text row c_title <> None then "titled_approved"
                  else if configured_row row then "configured_approved"
                  else if create then "approved_options_v1"
                  else if action = Some "settings" then "settings_approved"
                  else if action = Some "switch_account" && row.(c_binding) <> NULL then "native_approved"
                  else "approved"
                in
                let options, revision =
                  if approve && create then
                    ( P (encode (`List (List.map (fun s -> `String s) (Option.get approved_options)))),
                      opt_param options_revision )
                  else (N, N)
                in
                exec db
                  "UPDATE session_requests SET state = ?, decision = ?, decided_claim_nonce = ?, terminal_at = ?, \
                   approved_options_json = ?, approved_options_revision = ? WHERE id = ?"
                  [
                    P state; I (if approve then 1 else 0); P claim_nonce; (if approve && state <> "completed" then N else F now); options;
                    revision; P request_id;
                  ];
                if approve && action = Some "allow_yolo" then begin
                  exec db "INSERT OR IGNORE INTO session_yolo_grants (source_json) VALUES (?)" [ P (Option.get (text row c_source)) ];
                  exec db "UPDATE session_requests SET result_json = ? WHERE id = ?"
                    [ P (encode (`Assoc [ ("allow_yolo", `Bool true) ])); P request_id ]
                end;
                if not approve then prune db now;
                (* a rejection the terminal budget evicts at once leaves no row to answer with *)
                Option.fold ~none:(Error `Missing) ~some:(fun row -> Ok (row_json row)) (select db request_id)))

let begin_execution t request_id =
  sql_failed @@ fun () ->
  transaction t (fun db ->
      prune db (t.clock ());
      exec db
        ("UPDATE session_requests SET state = CASE WHEN state = 'yolo_approved' THEN 'yolo_executing' WHEN state = 'placed_approved' THEN 'placed_executing' WHEN state = 'titled_approved' THEN 'titled_executing' WHEN state = 'configured_approved' THEN 'configured_executing' WHEN state = 'folder_approved' THEN 'folder_executing' WHEN action = 'settings' THEN 'settings_executing' WHEN state = \
          'native_approved' THEN 'native_executing' WHEN state = 'operator_restart_approved' THEN \
          'operator_restart_executing' ELSE 'executing' END WHERE id = ? AND state IN (" ^ slots approved_states ^ ")")
        (P request_id :: strings approved_states);
      if Sqlite3.changes db <> 1 then None
      else
        match select db request_id with
        | None -> None
        | Some row -> (
            match row_json row with
            | `Assoc l when text row c_action = Some "create" -> Some (`Assoc (l @ [ ("_approved_options", decode row.(c_options)) ]))
            | item -> Some item))

let record_launch_receipt t request_id result =
  sql_failed @@ fun () ->
  transaction t (fun db ->
      exec db
        "UPDATE session_requests SET result_json = ? WHERE id = ? AND state IN ('titled_executing', 'placed_executing', 'yolo_executing')"
        [ P (encode result); P request_id ];
      Sqlite3.changes db = 1)

let persist_terminal t request_id ~state ~value =
  let now = t.clock () in
  sql_failed @@ fun () ->
  transaction t (fun db ->
      exec db
        ("UPDATE session_requests SET state = ?, result_json = ?, terminal_at = ? WHERE id = ? AND state IN ("
        ^ slots executing_states ^ ")")
        ([ P state; P (encode value); F now; P request_id ] @ strings executing_states);
      if Sqlite3.changes db <> 1 then None
      else begin
        prune db now;
        Option.map row_json (select db request_id)
      end)

let finish t request_id ~result ~error ~detail =
  let state, value =
    match error with
    | None -> ("completed", Option.value result ~default:`Null)
    | Some e ->
        (* {**detail, "error": e}: a key keeps its first place and takes its last value *)
        let merged =
          List.fold_left
            (fun acc (k, v) -> if List.mem_assoc k acc then List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) acc else acc @ [ (k, v) ])
            [] (detail @ [ ("error", `String e) ])
        in
        ("failed", `Assoc merged)
  in
  persist_terminal t request_id ~state ~value

let finish_unknown t request_id ~error =
  persist_terminal t request_id ~state:"execution_unknown" ~value:(`Assoc [ ("error", `String error) ])
