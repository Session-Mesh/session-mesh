(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type program_answer =
  | Helper_unavailable
  | Answered of { code : int; output : string }

type history = Read_only | Write

type t = {
  hub : Front_config.t;
  history : history;
  conf_dir : string;
  list_accounts : unit -> program_answer;
  apply : string list -> unit;
  sleep : float -> unit;
  log : string -> unit;
}

let unavailable_text = "Protected folder unavailable"

let create ~hub ~history ~conf_dir ~list_accounts ~apply ~sleep ~log =
  { hub; history; conf_dir; list_accounts; apply; sleep; log }

let file t name = Filename.concat t.conf_dir name

(* _accounts_signature: what changes when the alias files change, compared
   only; None when none of them exists *)
let signature t =
  let describe path =
    match Unix.LargeFile.lstat path with
    | st ->
        Some
          (Printf.sprintf "%d/%Ld/%h/%h/%d/%d" st.st_ino st.st_size st.st_mtime
             st.st_ctime st.st_perm st.st_nlink)
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None
    | exception Unix.Unix_error (e, _, _) ->
        Some ("unreadable " ^ Unix.error_message e)
  in
  let files =
    List.map describe
      [
        file t "backend-profiles.json";
        file t "backend-profiles.migrated";
        file t "accounts.json";
      ]
  in
  if List.for_all Option.is_none files then None
  else
    let custody =
      match Unix.LargeFile.lstat t.conf_dir with
      | st ->
          Printf.sprintf "%d/%d/%d/%d/%d/%h" st.st_dev st.st_ino st.st_uid
            st.st_gid st.st_perm st.st_ctime
      | exception Unix.Unix_error (e, _, _) ->
          "unreadable " ^ Unix.error_message e
    in
    Some
      (String.concat "|"
         (custody :: List.map (function Some s -> s | None -> "absent") files))

let lexists path =
  match Unix.lstat path with _ -> true | exception Unix.Unix_error _ -> false

(* _native_profile_mode *)
let native_mode t =
  lexists (file t "backend-profiles.json")
  || lexists (file t "backend-profiles.migrated")

type unavailable = { reason : string; helper_unavailable : bool }

(* _accounts_program("list", ...): the answer object, or AccountsUnavailable *)
let answer_of = function
  | Helper_unavailable ->
      Error
        { reason = "mesh-platform gave no answer"; helper_unavailable = true }
  | Answered { code; output } -> (
      match G5_json.decode output with
      | None -> Error { reason = "not JSON"; helper_unavailable = false }
      | Some (`Assoc _ as answer) when code = 0 -> Ok answer
      | Some answer ->
          let field name =
            match answer with
            | `Assoc fields -> List.assoc_opt name fields
            | _ -> None
          in
          let reason =
            match field "error" with
            | Some (`String s) -> s
            | Some _ | None -> "refused"
          in
          Error
            {
              reason;
              helper_unavailable =
                (match field "code" with
                | Some (`String "helper-unavailable") -> true
                | _ -> false);
            })

(* the file's folders, as _protected_folders reads them; [] when missing or
   unreadable (only the earlier runs' folders are lost, never this run's) *)
let stored_protected t =
  let path = file t "accounts-protected.json" in
  match In_channel.with_open_bin path In_channel.input_all with
  | text -> (
      match G5_json.decode text with
      | Some tree -> G5_aliases.parse_stored_protected tree
      | None ->
          t.log "accounts-protected.json unreadable: not JSON";
          [])
  | exception Sys_error message ->
      if Sys.file_exists path then
        t.log ("accounts-protected.json unreadable: " ^ message);
      []

let dedup list =
  List.rev
    (List.fold_left
       (fun acc x -> if List.mem x acc then acc else x :: acc)
       [] list)

(* _protected_folders, as server.py runs it: the folders of the last refresh,
   or the file's the first time; the file replaced when they change *)
let written_protected t ~cached ~accounts ~profile_roots =
  let known =
    match cached with Some known -> known | None -> stored_protected t
  in
  let merged = G5_aliases.merge_protected ~known ~accounts ~profile_roots in
  (if merged <> known then
     let text = G5_json.dumps (`List (List.map (fun p -> `String p) merged)) in
     match
       Launch_settings.atomic_write
         (file t "accounts-protected.json")
         text 0o600
     with
     | Ok () -> ()
     | Error e ->
         t.log
           ("accounts-protected.json not written: " ^ Launch_settings.message e));
  merged

(* a reader beside server.py, which owns the file: what the file holds now,
   the folders protected before and the declared ones; never fewer folders
   than were protected before, also a folder the file lost *)
let read_protected t ~cached ~accounts ~profile_roots =
  let before = Option.value cached ~default:[] in
  let known = dedup (stored_protected t @ before) in
  let merged = G5_aliases.merge_protected ~known ~accounts ~profile_roots in
  dedup (List.filter (fun p -> not (List.mem p merged)) before @ merged)

let read_declared t =
  let rec attempt n =
    match answer_of (t.list_accounts ()) with
    | Ok answer -> Ok answer
    | Error e when e.helper_unavailable && n < 2 ->
        t.sleep (0.05 *. (2. ** float_of_int n));
        attempt (n + 1)
    | Error e -> Error e
  in
  match attempt 0 with
  | Error e -> Error e
  | Ok answer -> (
      match G5_aliases.declared_of_answer ~native:(native_mode t) answer with
      | Ok declared -> Ok declared
      | Error reason -> Error { reason; helper_unavailable = false })

let refresh_now t =
  let signature = signature t in
  let cache = Front_config.call t.hub Front_config.Accounts in
  if Front_config.Signature signature <> cache.signature then begin
    let accounts, profile_roots, launch_profiles, file, transient =
      match signature with
      | None -> ([], [], None, Front_config.Absent, false)
      | Some _ -> (
          match read_declared t with
          | Ok (declared : G5_aliases.declared) ->
              ( declared.accounts,
                declared.protected_roots,
                declared.launch_profiles,
                Front_config.Read_whole,
                false )
          | Error e ->
              t.log ("accounts.json refused, no alias offered: " ^ e.reason);
              ([], [], None, Front_config.Refused, e.helper_unavailable))
    in
    let protected =
      (match t.history with
      | Write -> written_protected
      | Read_only -> read_protected)
        t ~cached:cache.protected ~accounts ~profile_roots
    in
    t.apply protected;
    Front_config.call t.hub
      (Front_config.Set_accounts
         {
           Front_config.signature =
             (if transient then Front_config.Not_read
              else Front_config.Signature signature);
           file;
           declared = accounts;
           launch_profiles;
           protected = Some protected;
         })
  end

let refresh_traced _trace t =
  (* one at a time; an exception leaves the lock usable and is raised again,
     and the next refresh starts over *)
  (Front_config.with_accounts_refresh t.hub (fun () ->
      (refresh_now t [@mesh.profile (_trace, "accounts.lock_held")]))
   [@mesh.profile (_trace, "accounts.lock_total")]);
  let file = (Front_config.call t.hub Front_config.Accounts [@mesh.profile (_trace, "accounts.state")]).file in
  if native_mode t && file <> Front_config.Read_whole then
    Error `Protection_unavailable
  else Ok ()

let refresh t = refresh_traced (None [@mesh.profile.trace]) t

let accounts t = Front_config.call t.hub Front_config.Accounts
let aliases_for_wake t =
  Front_config.with_accounts_refresh t.hub (fun () ->
      refresh_now t;
      let cache = accounts t in
      if cache.signature = Front_config.Not_read
         || (native_mode t && cache.file <> Front_config.Read_whole)
      then Error `Unavailable
      else Ok cache.declared)

let native_profile_mode = native_mode

let run_program ~mgr ~clock ~command ~env ~conf_dir () =
  match command with
  | None -> Helper_unavailable
  | Some executable -> (
      match
        Helper_process.run ~mgr ~clock ~env ~executable
          ~args:[ "accounts"; "list"; Filename.concat conf_dir "accounts.json" ]
          ~stdin:None ~timeout:10. Helper_process.Whole
      with
      | Helper_process.No_answer -> Helper_unavailable
      | Helper_process.Exited { code; output } -> Answered { code; output })
