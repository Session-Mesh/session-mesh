(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

(* ------------------------------------------------------------ helper *)

let unavailable_helper = { G7b_switch.message = "account carry helper unavailable"; code = Some "helper-unavailable"; candidates = None }

exception Invalid_helper

(* [_carry_helper_snapshot(path, max_bytes)]: the helper's real path, its identity and the SHA-256 of its bytes *)
let helper_snapshot ?(max_bytes = 128 * 1024 * 1024) path =
  match path with
  | None | Some "" ->
      Error { G7b_switch.message = "mesh-platform not found"; code = Some "helper-unavailable"; candidates = None }
  | Some path -> (
      try
        let path = match Launch_settings.realpath ~strict:true path with Ok p -> p | Error _ -> raise Invalid_helper in
        let named = Unix.lstat path in
        if named.Unix.st_kind <> Unix.S_REG then raise Invalid_helper;
        let fd = Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 in
        Fun.protect ~finally:(fun () -> Unix.close fd) @@ fun () ->
        let before = Unix.fstat fd in
        if before.st_kind <> Unix.S_REG || before.st_size > max_bytes || (before.st_dev, before.st_ino) <> (named.st_dev, named.st_ino)
        then raise Invalid_helper;
        let hash = ref Digestif.SHA256.empty and chunk = Bytes.create (1024 * 1024) and total = ref 0 in
        let rec loop () =
          match Unix.read fd chunk 0 (Bytes.length chunk) with
          | 0 -> ()
          | n ->
              total := !total + n;
              if !total > max_bytes then raise Invalid_helper;
              hash := Digestif.SHA256.feed_bytes !hash ~off:0 ~len:n chunk;
              loop ()
        in
        loop ();
        let after = Unix.fstat fd in
        let identity (s : Unix.stats) =
          `List [ `Int s.st_dev; `Int s.st_ino; `Int s.st_size; `Float s.st_mtime; `Float s.st_ctime ]
        in
        if not (Yojson.Safe.equal (identity before) (identity after)) then raise Invalid_helper;
        Ok (`List [ `String path; identity after; `String Digestif.SHA256.(to_hex (get !hash)) ])
      with Invalid_helper | Unix.Unix_error _ | Sys_error _ -> Error unavailable_helper)

(* [_carry_env(kind)]: the carry's environment, the server's (work_child_env) with the default account's folder
   variable when it is absolute *)
let carry_env ~child_env ~getenv kind =
  let base = List.map (fun (k, v) -> (k, `String v)) child_env in
  if kind = "pi" then base
  else
    let variable = match kind with "claude" -> "CLAUDE_CONFIG_DIR" | "codex" -> "CODEX_HOME" | _ -> raise (G7b_py.Crash ("KeyError: " ^ kind)) in
    match getenv variable with
    | Some configured when configured <> "" && not (Filename.is_relative configured) ->
        List.filter (fun (k, _) -> k <> variable) base @ [ (variable, `String configured) ]
    | Some _ | None -> base

(* ------------------------------------------------------ legacy switch *)

(* _LEGACY_SWITCH_MUTEX: one legacy switch at a time in this process (taken without blocking; released by
   whichever thread ends the switch, so a flag rather than a Mutex) *)
let legacy_held = Atomic.make false
let try_take () = Atomic.compare_and_set legacy_held false true
let give_back () = Atomic.set legacy_held false

type lease = {
  lock : Unix.file_descr;
  directory : Unix.file_descr;
  conf : string;
  root : int * int;
  marker : string;
  identity : int * int;
  contents : string;
  phase : G7b_launch.Phase.t;
}

let busy = conflict "Account migration or switch is busy; nothing was stopped"

exception Changed

(* _legacy_verify_directory: the held directory is still the one named CONF_DIR *)
let verify directory conf (dev, ino) =
  let current = Unix.fstat directory and named = Unix.lstat conf in
  if
    current.st_kind <> Unix.S_DIR || named.st_kind <> Unix.S_DIR
    || (current.st_dev, current.st_ino) <> (dev, ino)
    || (named.st_dev, named.st_ino) <> (dev, ino)
  then raise Changed

let phase_check directory conf root () =
  match verify directory conf root with
  | () -> Ok ()
  | exception (Changed | Unix.Unix_error _) -> Error (conflict "Account migration or switch context changed; inspect the session")

(* [_legacy_switch_begin(item, raw)]: the migration lock held and the durable marker written, under the process's
   mutex. Paths are checked against the held directory before and after each step (OCaml's Unix has no dir_fd). *)
let legacy_switch_begin ~conf ~request_id ~name ~created =
  if not (try_take ()) then Error busy
  else
    let directory = ref None and lock = ref None in
    let release () =
      Option.iter Unix.close !lock;
      Option.iter Unix.close !directory;
      give_back ()
    in
    try
      let dir = Unix.openfile conf [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
      directory := Some dir;
      let s = Unix.fstat dir in
      let root = (s.st_dev, s.st_ino) in
      verify dir conf root;
      let lock_path = Filename.concat conf ".backend-profiles.lock" in
      (* as Mesh_backend_migration.acquire_migration_lock: an existing lock is opened only when it is a private regular
         file, and an absent one is created O_EXCL, so a link planted meanwhile is never followed into a creation *)
      let open_existing () = Unix.openfile lock_path [ Unix.O_RDWR; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 in
      let private_file (st : Unix.stats) =
        st.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid () && st.st_perm land 0o077 = 0 && st.st_nlink = 1
      in
      let fd =
        match Unix.lstat lock_path with
        | st -> if private_file st then open_existing () else raise Changed
        | exception Unix.Unix_error (Unix.ENOENT, _, _) -> (
            try Unix.openfile lock_path [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_EXCL; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0o600
            with Unix.Unix_error (Unix.EEXIST, _, _) -> raise Changed)
      in
      lock := Some fd;
      let valid_lock () =
        let opened = Unix.fstat fd and named = Unix.lstat lock_path and euid = Unix.geteuid () in
        if
          not
            (opened.st_kind = Unix.S_REG && named.st_kind = Unix.S_REG && opened.st_uid = euid && named.st_uid = euid
            && opened.st_perm land 0o7777 = 0o600 && named.st_perm land 0o7777 = 0o600
            && opened.st_nlink = 1 && named.st_nlink = 1
            && (opened.st_dev, opened.st_ino) = (named.st_dev, named.st_ino))
        then raise Changed
      in
      valid_lock ();
      Unix.lockf fd Unix.F_TLOCK 0;
      verify dir conf root;
      valid_lock ();
      List.iter
        (fun n ->
          match Unix.lstat (Filename.concat conf n) with
          | _ -> raise Changed
          | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ())
        [ "backend-profiles.json"; "backend-profiles.migrated"; ".backend-profiles.migration-intent" ];
      let marker = Filename.concat conf ".backend-profiles.legacy-switch" in
      let contents =
        Py_json.dumps ~compact:true
          (`Assoc [ ("version", `Int 1); ("request_id", request_id); ("name", name); ("created", created) ])
      in
      (* an incomplete or uncertain marker is deliberately left in place *)
      let m = Unix.openfile marker [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0o600 in
      let identity =
        Fun.protect ~finally:(fun () -> Unix.close m) @@ fun () ->
        let i = Unix.fstat m in
        ignore (Unix.write_substring m contents 0 (String.length contents));
        Unix.fsync m;
        (i.st_dev, i.st_ino)
      in
      Unix.fsync dir;
      verify dir conf root;
      Ok { lock = fd; directory = dir; conf; root; marker; identity; contents; phase = G7b_launch.Phase.make ~check:(phase_check dir conf root) }
    with
    | (Changed | Unix.Unix_error _ | Sys_error _) ->
        release ();
        Error busy
    | e ->
        release ();
        raise e

let legacy_phase lease = lease.phase

(* [_legacy_switch_end(lease, completed)]: a completed switch removes its marker only when it is still the one this
   switch wrote; the lock, the directory and the mutex are released whatever happens *)
let legacy_switch_end lease ~completed =
  Fun.protect
    ~finally:(fun () ->
      (try Unix.close lease.lock with Unix.Unix_error _ -> ());
      (try Unix.close lease.directory with Unix.Unix_error _ -> ());
      give_back ())
  @@ fun () ->
  if not completed then Ok ()
  else
    try
      verify lease.directory lease.conf lease.root;
      let fd = Unix.openfile lease.marker [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 in
      let current, text =
        Fun.protect ~finally:(fun () -> Unix.close fd) @@ fun () ->
        let current = Unix.fstat fd in
        let b = Bytes.create (String.length lease.contents + 1) in
        let rec fill off = match Unix.read fd b off (Bytes.length b - off) with 0 -> off | n -> fill (off + n) in
        let n = fill 0 in
        (current, Bytes.sub_string b 0 n)
      in
      let named = Unix.lstat lease.marker in
      if
        current.st_kind <> Unix.S_REG || current.st_uid <> Unix.geteuid ()
        || current.st_perm land 0o7777 <> 0o600 || current.st_nlink <> 1
        || (current.st_dev, current.st_ino) <> lease.identity
        || (named.st_dev, named.st_ino) <> lease.identity
        || text <> lease.contents
      then raise Changed;
      Unix.unlink lease.marker;
      Unix.fsync lease.directory;
      Ok ()
    with (Changed | Unix.Unix_error _) as e ->
      Error (Os_error (match e with Changed -> "switch marker changed" | e -> Printexc.to_string e))
