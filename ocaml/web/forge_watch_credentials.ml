(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Api = Mesh_forge_watch_api

type host = Github | Gitlab
type selection = { host : host; account : Api.account option; revision : string }
type renewal = Replace_github of string | Rotate_gitlab
type gitlab_metadata = {
  active : bool;
  expires_at : string option;
  scopes : string list;
  self_rotate : bool;
}

type error =
  | Not_found
  | Busy
  | Changed
  | Github_identity_unverified
  | Github_token_rejected
  | Github_account_mismatch
  | Gitlab_rotation_rejected
  | Gitlab_rotation_unknown
  | Gitlab_shared_credential
  | Write_failed
  | Durability_unknown
  | Gitlab_recovery_required
  | Gitlab_marker_cleanup_required
  | Account_exists
  | Account_token_rejected
  | Gitlab_identity_unverified
  | Gitlab_token_rejected
  | Gitlab_account_mismatch
  | Gitlab_rotation_required

let response_error = function
  | Not_found -> (404, "not_found")
  | Busy -> (409, "renewal_busy")
  | Changed -> (409, "credential_changed")
  | Github_identity_unverified -> (422, "github_identity_unverified")
  | Github_token_rejected -> (422, "github_token_rejected")
  | Github_account_mismatch -> (422, "github_account_mismatch")
  | Gitlab_rotation_rejected -> (422, "gitlab_rotation_rejected")
  | Gitlab_rotation_unknown -> (502, "gitlab_rotation_unknown")
  | Gitlab_shared_credential -> (409, "gitlab_shared_credential")
  | Write_failed -> (503, "credential_write_failed")
  | Durability_unknown -> (503, "credential_durability_unknown")
  | Gitlab_recovery_required -> (503, "gitlab_recovery_required")
  | Gitlab_marker_cleanup_required -> (503, "gitlab_marker_cleanup_required")
  | Account_exists -> (409, "account_exists")
  | Account_token_rejected -> (422, "account_token_rejected")
  | Gitlab_identity_unverified -> (422, "gitlab_identity_unverified")
  | Gitlab_rotation_required -> (409, "gitlab_rotation_required")
  | Gitlab_token_rejected -> (422, "gitlab_token_rejected")
  | Gitlab_account_mismatch -> (422, "gitlab_account_mismatch")

let host_name = function Github -> "github.com" | Gitlab -> "gitlab.com"

let credential_bytes = 4096

let token_valid text =
  String.length text > 0 && String.length text < credential_bytes
  && String.for_all (fun c -> c >= '!' && c <= '~') text

let github_pat text =
  token_valid text
  && List.exists
       (fun prefix -> String.starts_with ~prefix text && String.length text > String.length prefix)
       [ "github_pat_"; "ghp_" ]

type backend = {
  list : unit -> selection list;
  add : host:string -> account:Api.account option -> token:string -> (unit, error) result;
  inspect_gitlab : account:Api.account option -> revision:string -> gitlab_metadata option;
  replace_gitlab : account:Api.account option -> revision:string -> token:string -> (unit, error) result;
  renew : account:Api.account option -> revision:string -> renewal -> (unit, error) result;
}

(* The production transport accepts only these three operations and never
   sends them through the watch connector or the polling cache. *)
type operation = Github_user | Gitlab_self | Gitlab_rotate of string
type transport = operation -> token:string -> (int * string, unit) result

let request = function
  | Github_user ->
      (`GET, "https://api.github.com/user", None,
       fun token ->
         [ ("Authorization", "Bearer " ^ token); ("Accept", "application/vnd.github+json");
           ("X-GitHub-Api-Version", "2022-11-28") ])
  | Gitlab_self ->
      (`GET, "https://gitlab.com/api/v4/personal_access_tokens/self", None,
       fun token -> [ ("PRIVATE-TOKEN", token) ])
  | Gitlab_rotate date ->
      let body = Yojson.Safe.to_string (`Assoc [ ("expires_at", `String date) ]) in
      (`POST, "https://gitlab.com/api/v4/personal_access_tokens/self/rotate", Some body,
       fun token -> [ ("PRIVATE-TOKEN", token); ("Content-Type", "application/json") ])

let os f fallback =
  try f () with Unix.Unix_error _ | Sys_error _ -> fallback

let safe_dir_stat st =
  st.Unix.st_kind = Unix.S_DIR && st.st_uid = Unix.geteuid ()
  && st.st_perm land 0o022 = 0

let safe_dir path = os (fun () -> safe_dir_stat (Unix.lstat path)) false

let private_regular_stat st =
  st.Unix.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid ()
  && st.st_perm land 0o077 = 0 && st.st_perm land 0o400 <> 0

let private_stat path =
  os
    (fun () ->
      let st = Unix.lstat path in
      if private_regular_stat st && st.st_size > 0 && st.st_size <= credential_bytes
      then Some st else None)
    None

(* Read access can change atime. Inode and metadata describe the version
   listed to the browser without hashing the credential itself. *)
let revision ~account host st =
  let alias = Option.fold ~none:"" ~some:Api.account_name account in
  let data =
    Printf.sprintf "%s:%s:%d:%d:%d:%d:%d:%h:%h" (host_name host) alias
      st.Unix.st_dev st.st_ino st.st_uid st.st_perm st.st_size st.st_mtime st.st_ctime
  in
  Digestif.SHA256.(to_hex (digest_string data))

let object_fields text =
  match Mesh_jsonl_value.decode_no_duplicates
    { max_bytes = 65536; max_depth = 32; invalid_utf8 = Reject } text with
  | Ok (`Assoc fields) -> fields
  | Ok _ | Error _ -> []

let github_user send token =
  match send Github_user ~token with
  | Ok (200, body) -> (
      match List.assoc_opt "id" (object_fields body) with
      | Some (`Int id) when id > 0 -> Some id
      | _ -> None)
  | Ok _ | Error () -> None

let gitlab_ready send token =
  match send Gitlab_self ~token with
  | Ok (200, body) -> (
      let fields = object_fields body in
      match List.assoc_opt "active" fields, List.assoc_opt "scopes" fields with
      | Some (`Bool true), Some (`List scopes) ->
          List.exists (function `String ("self_rotate" | "api") -> true | _ -> false) scopes
      | _ -> false)
  | Ok _ | Error () -> false

let gitlab_metadata send token =
  match send Gitlab_self ~token with
  | Ok (200, body) ->
      let fields = object_fields body in
      let known_scopes = [
        "api"; "read_api"; "read_repository"; "write_repository"; "read_registry";
        "write_registry"; "self_rotate"; "read_virtual_registry"; "write_virtual_registry";
        "create_runner"; "manage_runner"; "ai_features"; "k8s_proxy"; "admin_mode";
        "read_service_ping"; "sudo"; "read_user"
      ] in
      let expires_at = match List.assoc_opt "expires_at" fields with
        | Some (`String date) when Forge_watch_expiry.valid_date date -> Some (Some date)
        | Some `Null -> Some None
        | _ -> None in
      (match List.assoc_opt "active" fields, List.assoc_opt "scopes" fields, expires_at with
      | Some (`Bool active), Some (`List values), Some expires_at
        when List.for_all (function `String _ -> true | _ -> false) values ->
          (* Only documented scope names may cross the browser boundary. *)
          let scopes = List.filter_map (function
              | `String scope when List.mem scope known_scopes -> Some scope
              | _ -> None) values |> List.sort_uniq String.compare in
          let self_rotate = active && List.exists (fun scope -> scope = "self_rotate" || scope = "api") scopes in
          Some { active; expires_at; scopes; self_rotate }
      | _ -> None)
  | Ok _ | Error () -> None

let gitlab_principal fields =
  match List.assoc_opt "active" fields, List.assoc_opt "user_id" fields with
  | Some (`Bool true), Some (`Int id) when id > 0 -> Some id
  | _ -> None

let gitlab_identity send token =
  match send Gitlab_self ~token with
  | Ok (200, body) -> gitlab_principal (object_fields body)
  | Ok _ | Error () -> None

let gitlab_manual_identity send token =
  match send Gitlab_self ~token with
  | Ok (200, body) ->
      let fields = object_fields body in
      (match gitlab_principal fields, List.assoc_opt "scopes" fields with
      | Some id, Some (`List scopes)
        when List.for_all (function `String _ -> true | _ -> false) scopes ->
          if List.exists (function `String ("self_rotate" | "api") -> true | _ -> false) scopes
          then Error Gitlab_rotation_required else Ok id
      | _ -> Error Gitlab_identity_unverified)
  | Ok _ | Error () -> Error Gitlab_identity_unverified

let token_active send host token =
  match send (if host = "github.com" then Github_user else Gitlab_self) ~token with
  | Ok (200, body) ->
      let fields = object_fields body in
      if host = "github.com" then
        (match List.assoc_opt "id" fields with Some (`Int id) when id > 0 -> true | _ -> false)
      else (match List.assoc_opt "active" fields, List.assoc_opt "user_id" fields with
        | Some (`Bool true), Some (`Int id) when id > 0 -> true
        | _ -> false)
  | Ok _ | Error () -> false

let close fd = os (fun () -> Unix.close fd) ()
let remove path = os (fun () -> Unix.unlink path) ()

let stage_matches ?(links = 1) fd path =
  let safe st =
    st.Unix.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid ()
    && st.st_perm = 0o600 && st.st_nlink = links
  in
  os
    (fun () ->
      let opened = Unix.fstat fd and current = Unix.lstat path in
      safe opened && safe current && opened.st_ino = current.st_ino
      && opened.st_dev = current.st_dev)
    false

let remove_stage fd path =
  if stage_matches fd path then remove path

let write_all fd text =
  let rec finish offset =
    let remaining = String.length text - offset in
    if remaining > 0 then
      match Unix.single_write_substring fd text offset remaining with
      | 0 -> raise (Sys_error "Unable to write the replacement credential")
      | written -> finish (offset + written)
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> finish offset
  in
  finish 0

let write_replacement ~sync_file fd token =
  let text = token ^ "\n" in
  ignore (Unix.lseek fd 0 Unix.SEEK_SET);
  write_all fd text;
  Unix.ftruncate fd (String.length text);
  sync_file fd

let reservation_header = "\000Mesh GitLab renewal reservation (not a credential)\000"

let reserve_marker fd =
  (* A real, bounded write also reserves space on systems that compress
     repeated bytes. The last NUL keeps a partial overwrite invalid. *)
  let bytes = credential_bytes - String.length reservation_header - 1 in
  let padding =
    In_channel.with_open_bin "/dev/urandom" (fun channel ->
        match In_channel.really_input_string channel bytes with
        | Some data -> data
        | None -> raise (Sys_error "Unable to write the GitLab renewal reservation"))
  in
  write_all fd (reservation_header ^ padding ^ "\000")

let open_stage path =
  Unix.openfile path [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ] 0o600

let open_dir path =
  Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0

let open_lock tokens_dir =
  let path = Filename.concat tokens_dir ".renewal.lock" in
  let safe st =
    st.Unix.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid ()
    && st.st_perm land 0o077 = 0 && st.st_nlink = 1
  in
  let existing =
    try safe (Unix.lstat path) with Unix.Unix_error (Unix.ENOENT, _, _) -> true
  in
  if not existing then Error Write_failed
  else
    let fd = Unix.openfile path
        [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0o600 in
    match
      (try
         let opened = Unix.fstat fd and current = Unix.lstat path in
         if not (safe opened && safe current && opened.st_ino = current.st_ino
                 && opened.st_dev = current.st_dev)
         then Error Write_failed
         else (Unix.lockf fd Unix.F_TLOCK 0; Ok fd)
       with
       | Unix.Unix_error ((Unix.EAGAIN | Unix.EACCES), _, _) -> Error Busy
       | Unix.Unix_error _ -> Error Write_failed)
    with
    | Ok _ as result -> result
    | Error _ as result -> close fd; result

let make ?(sync_dir = Unix.fsync) ?(sync_file = Unix.fsync) ?(unlink_marker = Unix.unlink)
    ?(unlink_stage = Unix.unlink)
    ~tokens_dir ~read ~now
    ~(identity : G4_routes.backends) (send : transport) =
  let ( let* ) = Result.bind in
  let path ~account host =
    Forge_watch_provider.token_path ~tokens_dir ~account (host_name host)
  in
  let dirs ~account =
    not (Filename.is_relative tokens_dir)
    && safe_dir tokens_dir
    && (account = None || safe_dir (Forge_watch_provider.token_dir ~tokens_dir account))
  in
  let accounts () =
    None ::
    (Sys.readdir tokens_dir |> Array.to_list |> List.sort String.compare
     |> List.filter_map (fun name ->
          if String.starts_with ~prefix:"@" name then
            Option.map Option.some (Api.account (String.sub name 1 (String.length name - 1)))
          else None))
  in
  let list () =
    identity.blocking (fun () ->
        if not (dirs ~account:None) then []
        else
          List.concat_map
            (fun account ->
              if dirs ~account then
                List.filter_map
                  (fun host ->
                    Option.map (fun st -> { host; account; revision = revision ~account host st })
                      (private_stat (path ~account host)))
                  [ Github; Gitlab ]
              else [])
            (os accounts [ None ]))
  in
  let gitlab_is_dedicated ~account token =
    let lstat path =
      try Some (Unix.lstat path)
      with Unix.Unix_error ((Unix.ENOENT | Unix.ENOTDIR), _, _) -> None
    in
    let same_token other =
      let safe_account =
        other = None
        || Option.fold ~none:false ~some:safe_dir_stat
             (lstat (Forge_watch_provider.token_dir ~tokens_dir other))
      in
      safe_account
      && match lstat (path ~account:other Gitlab) with
         | Some st when private_regular_stat st ->
             (match read ~account:other (host_name Gitlab) with
             | Ok value -> value = token
             | Error () -> raise (Sys_error "Unable to check a configured GitLab credential"))
         | _ -> false
    in
    identity.blocking (fun () ->
        os (fun () ->
            if List.exists (fun other -> other <> account && same_token other) (accounts ())
            then Error Gitlab_shared_credential
            else Ok ())
          (Error Write_failed))
  in
  let snapshot ~account ~expected host =
    identity.blocking (fun () ->
        let target = path ~account host in
        let revision = revision ~account host in
        if not (dirs ~account) then Error Not_found
        else
          match private_stat target with
          | None -> Error Not_found
          | Some st when revision st <> expected -> Error Changed
          | Some _ ->
              let data = read ~account (host_name host) in
              if Option.map revision (private_stat target) <> Some expected then Error Changed
              else Result.map (fun token -> (expected, token))
                  (Result.map_error (fun () -> Not_found) data))
  in
  let unchanged ~account host (expected, token) =
    dirs ~account
    && read ~account (host_name host) = Ok token
    && Option.map (revision ~account host) (private_stat (path ~account host)) = Some expected
  in
  let install ~account host original ~dir_fd ~target token =
    os
      (fun () ->
        let stage, out =
          Filename.open_temp_file ~temp_dir:(Filename.dirname target) ~perms:0o600
            ("." ^ host_name host ^ ".") ".renewal" in
        let fd = Unix.descr_of_out_channel out in
        Fun.protect
          ~finally:(fun () -> remove_stage fd stage; close_out_noerr out)
          (fun () ->
            Unix.fchmod fd 0o600;
            write_replacement ~sync_file fd token;
            if not (stage_matches fd stage) then Error Write_failed
            else if not (unchanged ~account host original) then Error Changed
            else (
              Unix.rename stage target;
              (* The replacement is visible, but confirming its directory entry
                 is a separate step. *)
              os (fun () -> sync_dir dir_fd; Ok ()) (Error Durability_unknown))))
      (Error Write_failed)
  in
  let active = ref false in
  let create_account_dir account =
    match account with
    | None -> if safe_dir tokens_dir then Ok () else Error Write_failed
    | Some _ ->
        let target = Forge_watch_provider.token_dir ~tokens_dir account in
        os
          (fun () ->
            let* () =
              match Unix.lstat target with
              | st when safe_dir_stat st -> Ok ()
              | _ -> Error Write_failed
              | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Unix.mkdir target 0o700; Ok ()
            in
            (* A failed parent sync can leave a newly created account directory visible on retry. *)
            let parent = open_dir tokens_dir in
            Fun.protect ~finally:(fun () -> close parent) (fun () ->
                sync_dir parent;
                if safe_dir target then Ok () else Error Write_failed))
          (Error Write_failed)
  in
  let install_new ~account host token =
    let target_host = if host = "github.com" then Github else Gitlab in
    let target = path ~account target_host in
    let dir = Filename.dirname target in
    identity.blocking (fun () ->
        match create_account_dir account with
        | Error _ as result -> result
        | Ok () ->
            (match os (fun () -> let _ = Unix.lstat target in `Exists) `Missing with
            | `Exists -> Error Account_exists
            | `Missing ->
                os
                  (fun () ->
                    let stage, out = Filename.open_temp_file ~temp_dir:dir ~perms:0o600
                        ("." ^ host ^ ".") ".new" in
                    let fd = Unix.descr_of_out_channel out in
                    Fun.protect ~finally:(fun () -> remove_stage fd stage; close_out_noerr out)
                      (fun () ->
                        Unix.fchmod fd 0o600;
                        write_replacement ~sync_file fd token;
                        let dir_fd = open_dir dir in
                        Fun.protect ~finally:(fun () -> close dir_fd) (fun () ->
                            if not (stage_matches fd stage) then Error Write_failed
                            else
                              try
                                Unix.link stage target;
                                (* Once linked, publication is visible. A leftover second
                                   link also makes the target unreadable by the provider. *)
                                let unlinked = os (fun () -> unlink_stage stage; true) false in
                                if unlinked then
                                  os (fun () -> sync_dir dir_fd; Ok ()) (Error Durability_unknown)
                                else (
                                  (* Only retry while both names still identify the opened file.
                                     A failed first unlink always leaves publication uncertain. *)
                                  if stage_matches ~links:2 fd target && stage_matches ~links:2 fd stage then
                                    os (fun () -> unlink_stage stage) ();
                                  os (fun () -> sync_dir dir_fd) ();
                                  Error Durability_unknown)
                              with Unix.Unix_error (Unix.EEXIST, _, _) -> Error Account_exists)))
                  (Error Write_failed)))
  in
  let add ~host ~account ~token =
    if not (List.mem host [ "github.com"; "gitlab.com" ]) || not (token_valid token)
       || (host = "github.com" && not (github_pat token))
    then Error Account_token_rejected
    else if !active then Error Busy
    else (
      active := true;
      Fun.protect ~finally:(fun () -> active := false) (fun () ->
          let* lock_fd = identity.blocking (fun () ->
              if not (safe_dir tokens_dir) || not (Option.fold ~none:true
                  ~some:(fun a -> Option.is_some (Api.account (Api.account_name a))) account)
              then Error Write_failed
              else os (fun () -> open_lock tokens_dir) (Error Write_failed)) in
          Fun.protect ~finally:(fun () -> identity.blocking (fun () -> close lock_fd))
            (fun () ->
              let target = path ~account (if host = "github.com" then Github else Gitlab) in
              let exists = identity.blocking (fun () ->
                  try ignore (Unix.lstat target); Ok true with
                  | Unix.Unix_error (Unix.ENOENT, _, _) -> Ok false
                  | Unix.Unix_error _ -> Error Write_failed) in
              let* exists = exists in
              if exists then Error Account_exists
              else if not (token_active send host token) then Error Account_token_rejected
              else install_new ~account host token)))
  in
  let inspect_gitlab ~account ~revision:expected =
    match snapshot ~account ~expected Gitlab with
    | Error _ -> None
    | Ok original ->
        let metadata = gitlab_metadata send (snd original) in
        if identity.blocking (fun () -> unchanged ~account Gitlab original) then metadata else None
  in
  let marker_clear ~account =
    let marker = Filename.concat (Filename.dirname (path ~account Gitlab)) ".gitlab.com.renewal" in
    try
      ignore (Unix.lstat marker);
      Error Gitlab_recovery_required
    with
    | Unix.Unix_error (Unix.ENOENT, _, _) -> Ok ()
    | Unix.Unix_error _ -> Error Write_failed
  in
  let replace_gitlab ~account ~revision:expected ~token =
    if not (token_valid token) then Error Gitlab_token_rejected
    else if !active then Error Busy
    else (
      active := true;
      Fun.protect ~finally:(fun () -> active := false) (fun () ->
          let* lock_fd = identity.blocking (fun () ->
              if not (dirs ~account) then Error Not_found
              else os (fun () -> open_lock tokens_dir) (Error Write_failed)) in
          Fun.protect ~finally:(fun () -> identity.blocking (fun () -> close lock_fd))
            (fun () ->
              let* () = identity.blocking (fun () -> marker_clear ~account) in
              let* original = snapshot ~account ~expected Gitlab in
              let old = snd original in
              if old = token then Error Gitlab_token_rejected
              else
                let* old_id = gitlab_manual_identity send old in
                let* new_id = Option.to_result ~none:Gitlab_token_rejected (gitlab_identity send token) in
                if old_id <> new_id then Error Gitlab_account_mismatch
                else
                    identity.blocking (fun () ->
                        let* () = marker_clear ~account in
                        if not (unchanged ~account Gitlab original) then Error Changed
                        else
                          os
                            (fun () ->
                              let dir = Filename.dirname (path ~account Gitlab) in
                              let dir_fd = open_dir dir in
                              Fun.protect ~finally:(fun () -> close dir_fd) (fun () ->
                                  install ~account Gitlab original ~dir_fd
                                    ~target:(path ~account Gitlab) token))
                            (Error Write_failed)))))
  in
  let github ~account token original =
    let* () = if token = snd original then Error Github_token_rejected else Ok () in
    let* old_id = Option.to_result ~none:Github_identity_unverified (github_user send (snd original)) in
    let* new_id = Option.to_result ~none:Github_token_rejected (github_user send token) in
    if old_id <> new_id then Error Github_account_mismatch
    else
      identity.blocking (fun () ->
          let target = path ~account Github in
          let dir = Filename.dirname target in
          if not (unchanged ~account Github original) then Error Changed
          else
            os
              (fun () ->
                let dir_fd = open_dir dir in
                Fun.protect ~finally:(fun () -> close dir_fd) (fun () ->
                    install ~account Github original ~dir_fd ~target token))
              (Error Write_failed))
  in
  let gitlab ~account original =
    let target = path ~account Gitlab in
    let dir = Filename.dirname target in
    let marker = Filename.concat dir ".gitlab.com.renewal" in
    let old = snd original in
    let marker_unchanged fd expected =
      stage_matches fd marker
      && Option.fold ~none:true
           ~some:(fun before ->
             let current = Unix.fstat fd in
             current.st_size = before.Unix.st_size
             && current.st_mtime = before.st_mtime && current.st_ctime = before.st_ctime)
           expected
    in
    let cleanup dir_fd fd expected ~failure result =
      os
        (fun () ->
          if marker_unchanged fd expected then (
            unlink_marker marker;
            sync_dir dir_fd;
            result)
          else Error failure)
        (Error failure)
    in
    let preflight () =
      identity.blocking (fun () ->
          if not (unchanged ~account Gitlab original) then Error Changed
          else
            os
              (fun () ->
                let dir_fd = open_dir dir in
                match open_stage marker with
                | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
                    close dir_fd;
                    Error Gitlab_recovery_required
                | exception _ ->
                    close dir_fd;
                    Error Write_failed
                | fd ->
                    let expected = ref None in
                    match
                      Unix.fchmod fd 0o600;
                      reserve_marker fd;
                      let snapshot = Unix.fstat fd in
                      expected := Some snapshot;
                      sync_file fd;
                      sync_dir dir_fd;
                      snapshot
                    with
                    | snapshot -> Ok (dir_fd, fd, snapshot)
                    | exception (Unix.Unix_error _ | Sys_error _) ->
                        let result =
                          cleanup dir_fd fd !expected ~failure:Gitlab_recovery_required (Error Write_failed)
                        in
                        close fd;
                        close dir_fd;
                        result)
              (Error Write_failed))
    in
    (* A successful rotate invalidates the old token immediately. Keep the
       private marker on uncertain outcomes and retain any recovered token
       until the replacement's directory entry has been synced. *)
    Eio.Cancel.protect (fun () ->
        let* () = identity.blocking (fun () -> marker_clear ~account) in
        let* () = gitlab_is_dedicated ~account old in
        let* dir_fd, fd, snapshot = preflight () in
        let expected = Some snapshot in
        let close_marker () = identity.blocking (fun () -> close fd; close dir_fd) in
        let discard error =
          identity.blocking (fun () ->
              cleanup dir_fd fd expected ~failure:Gitlab_recovery_required (Error error))
        in
        Fun.protect ~finally:close_marker (fun () ->
            if not (gitlab_ready send old) then discard Gitlab_rotation_rejected
            else
              let ready =
                let* () = gitlab_is_dedicated ~account old in
                identity.blocking (fun () ->
                    os
                      (fun () ->
                        if not (marker_unchanged fd expected) then Error Write_failed
                        else if not (unchanged ~account Gitlab original) then Error Changed
                        else Ok ())
                      (Error Write_failed))
              in
              match ready with
              | Error error -> discard error
              | Ok () ->
                  let utc = Unix.gmtime (now () +. (90. *. 86400.)) in
                  let date = Printf.sprintf "%04d-%02d-%02d"
                      (utc.tm_year + 1900) (utc.tm_mon + 1) utc.tm_mday in
                  match send (Gitlab_rotate date) ~token:old with
                  | Ok ((400 | 401 | 403 | 404 | 405), _) -> discard Gitlab_rotation_rejected
                  | Ok (200, body) -> (
                      match List.assoc_opt "token" (object_fields body) with
                      | Some (`String replacement) when token_valid replacement && replacement <> old ->
                          identity.blocking (fun () ->
                              os
                                (fun () ->
                                  if not (marker_unchanged fd expected) then Error Gitlab_recovery_required
                                  else (
                                    write_replacement ~sync_file fd replacement;
                                    let recovered = Some (Unix.fstat fd) in
                                    match install ~account Gitlab original ~dir_fd ~target replacement with
                                    | Ok () ->
                                        cleanup dir_fd fd recovered ~failure:Gitlab_marker_cleanup_required (Ok ())
                                    | Error fault ->
                                        Error (if fault = Durability_unknown then fault
                                               else Gitlab_recovery_required)))
                                (Error Gitlab_recovery_required))
                      | _ -> Error Gitlab_rotation_unknown)
                  | Ok _ | Error () -> Error Gitlab_rotation_unknown))
  in
  let renew ~account ~revision operation =
    let host =
      match operation with
      | Replace_github _ -> Github
      | Rotate_gitlab -> Gitlab
    in
    if !active then Error Busy
    else (
      active := true;
      Fun.protect ~finally:(fun () -> active := false) (fun () ->
          Eio.Cancel.protect (fun () ->
              (* The same GitLab token may be configured under several aliases.
                 Serialize across aliases and processes that share tokens/. *)
              let* fd = identity.blocking (fun () ->
                  if not (dirs ~account) then Error Not_found
                  else os (fun () -> open_lock tokens_dir) (Error Write_failed)) in
              Fun.protect ~finally:(fun () -> identity.blocking (fun () -> close fd))
                (fun () ->
                  let* original = snapshot ~account ~expected:revision host in
                  match operation with
                  | Replace_github token -> github ~account token original
                  | Rotate_gitlab -> gitlab ~account original))))
  in
  { list; add; inspect_gitlab; replace_gitlab; renew }
