(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Api = Mesh_forge_watch_api

type host = Github | Gitlab
type selection = { host : host; account : Api.account option; revision : string }
type renewal = Replace_github of string | Rotate_gitlab

type error =
  | Not_found
  | Busy
  | Changed
  | Github_identity_unverified
  | Github_token_rejected
  | Github_account_mismatch
  | Gitlab_rotation_rejected
  | Gitlab_rotation_unknown
  | Write_failed
  | Durability_unknown
  | Gitlab_recovery_required

let response_error = function
  | Not_found -> (404, "not_found")
  | Busy -> (409, "renewal_busy")
  | Changed -> (409, "credential_changed")
  | Github_identity_unverified -> (422, "github_identity_unverified")
  | Github_token_rejected -> (422, "github_token_rejected")
  | Github_account_mismatch -> (422, "github_account_mismatch")
  | Gitlab_rotation_rejected -> (422, "gitlab_rotation_rejected")
  | Gitlab_rotation_unknown -> (502, "gitlab_rotation_unknown")
  | Write_failed -> (503, "credential_write_failed")
  | Durability_unknown -> (503, "credential_durability_unknown")
  | Gitlab_recovery_required -> (503, "gitlab_recovery_required")

let host_name = function Github -> "github.com" | Gitlab -> "gitlab.com"

let token_valid text =
  String.length text > 0 && String.length text < 4096
  && String.for_all (fun c -> c >= '!' && c <= '~') text

let github_pat text =
  token_valid text
  && List.exists
       (fun prefix -> String.starts_with ~prefix text && String.length text > String.length prefix)
       [ "github_pat_"; "ghp_" ]

type backend = {
  list : unit -> selection list;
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

let safe_dir path =
  os
    (fun () ->
      let st = Unix.lstat path in
      st.st_kind = Unix.S_DIR && st.st_uid = Unix.geteuid ()
      && st.st_perm land 0o022 = 0)
    false

let private_stat path =
  os
    (fun () ->
      let st = Unix.lstat path in
      if st.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid ()
         && st.st_perm land 0o077 = 0 && st.st_perm land 0o400 <> 0
         && st.st_size > 0 && st.st_size <= 4096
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

let close fd = os (fun () -> Unix.close fd) ()
let remove path = os (fun () -> Unix.unlink path) ()

let stage_matches fd path =
  let safe st =
    st.Unix.st_kind = Unix.S_REG && st.st_uid = Unix.geteuid ()
    && st.st_perm = 0o600 && st.st_nlink = 1
  in
  os
    (fun () ->
      let opened = Unix.fstat fd and current = Unix.lstat path in
      safe opened && safe current && opened.st_ino = current.st_ino
      && opened.st_dev = current.st_dev)
    false

let remove_stage fd path =
  if stage_matches fd path then remove path

let write fd token =
  let text = token ^ "\n" in
  let rec finish offset =
    let remaining = String.length text - offset in
    if remaining > 0 then
      match Unix.single_write_substring fd text offset remaining with
      | 0 -> raise (Sys_error "Unable to write the replacement credential")
      | written -> finish (offset + written)
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> finish offset
  in
  finish 0;
  Unix.fsync fd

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

let make ?(sync_dir = Unix.fsync) ~tokens_dir ~read ~now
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
  let list () =
    identity.blocking (fun () ->
        if not (dirs ~account:None) then []
        else
          let aliases =
            os (fun () -> Sys.readdir tokens_dir |> Array.to_list |> List.sort String.compare) []
            |> List.filter_map (fun name ->
              if String.starts_with ~prefix:"@" name then
                Option.map Option.some (Api.account (String.sub name 1 (String.length name - 1)))
              else None)
          in
          List.concat_map
            (fun account ->
              if dirs ~account then
                List.filter_map
                  (fun host ->
                    Option.map (fun st -> { host; account; revision = revision ~account host st })
                      (private_stat (path ~account host)))
                  [ Github; Gitlab ]
              else [])
            (None :: aliases))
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
            write fd token;
            if not (stage_matches fd stage) then Error Write_failed
            else if not (unchanged ~account host original) then Error Changed
            else (
              Unix.rename stage target;
              (* The replacement is visible, but confirming its directory entry
                 is a separate step. *)
              os (fun () -> sync_dir dir_fd; Ok ()) (Error Durability_unknown))))
      (Error Write_failed)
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
    let marker = Filename.concat (Filename.dirname target) ".gitlab.com.renewal" in
    let preflight () =
      identity.blocking (fun () ->
          if not (unchanged ~account Gitlab original) then Error Changed
          else
            os
              (fun () ->
                let dir_fd = open_dir (Filename.dirname target) in
                match open_stage marker with
                | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
                    close dir_fd;
                    Error Gitlab_recovery_required
                | exception _ ->
                    close dir_fd;
                    Error Write_failed
                | fd ->
                    match Unix.fchmod fd 0o600; sync_dir dir_fd with
                    | () -> Ok (dir_fd, fd)
                    | exception (Unix.Unix_error _ | Sys_error _) ->
                        remove_stage fd marker;
                        close fd;
                        close dir_fd;
                        Error Write_failed)
              (Error Write_failed))
    in
    (* A successful rotate invalidates the old token immediately. Keep the
       private marker on uncertain outcomes. Write a received replacement to
       the marker before installing it from a separate file. Keep the marker
       until the replacement's directory entry has been synced. *)
    Eio.Cancel.protect (fun () ->
        let* dir_fd, fd = preflight () in
        let retain = ref false in
        Fun.protect
          ~finally:(fun () ->
            identity.blocking (fun () ->
                if not !retain then remove_stage fd marker;
                close fd;
                close dir_fd))
          (fun () ->
            let old = snd original in
            if not (gitlab_ready send old) then Error Gitlab_rotation_rejected
            else if not (identity.blocking (fun () -> stage_matches fd marker)) then
              Error Write_failed
            else if not (identity.blocking (fun () -> unchanged ~account Gitlab original)) then
              Error Changed
            else (
              retain := true;
              let utc = Unix.gmtime (now () +. (90. *. 86400.)) in
              let date = Printf.sprintf "%04d-%02d-%02d"
                  (utc.tm_year + 1900) (utc.tm_mon + 1) utc.tm_mday in
              match send (Gitlab_rotate date) ~token:old with
              | Ok ((400 | 401 | 403 | 404 | 405), _) ->
                  retain := false;
                  Error Gitlab_rotation_rejected
              | Ok (200, body) -> (
                  match List.assoc_opt "token" (object_fields body) with
                  | Some (`String replacement) when token_valid replacement && replacement <> old ->
                      identity.blocking (fun () ->
                          os
                            (fun () ->
                              if not (stage_matches fd marker) then Error Gitlab_recovery_required
                              else (
                                write fd replacement;
                                match install ~account Gitlab original ~dir_fd ~target replacement with
                                | Ok () ->
                                    retain := false;
                                    Ok ()
                                | Error fault ->
                                    Error (if fault = Durability_unknown then fault
                                           else Gitlab_recovery_required)))
                            (Error Gitlab_recovery_required))
                  | _ -> Error Gitlab_rotation_unknown)
              | Ok _ | Error () -> Error Gitlab_rotation_unknown)))
  in
  let active = ref false in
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
  { list; renew }
