(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let target uri =
  let host = Uri.host uri in
  if Uri.scheme uri <> Some "https" || Uri.userinfo uri <> None
     || Uri.fragment uri <> None || Uri.query uri <> [] || Uri.port uri <> None
  then None
  else
    let number value make =
      Option.bind (int_of_string_opt value) (fun n ->
          if string_of_int n = value then make n else None)
    in
    match host, String.split_on_char '/' (Uri.path uri) with
    | Some host, [ ""; owner; repo; ("pull" | "issues" as path); value ] when host <> "gitlab.com" ->
        let object_kind = if path = "pull" then Mesh_forge_reads.Request else Issue in
        number value (Mesh_forge_reads.github ~object_kind ~host ~owner ~repo)
    | Some host, [ ""; owner; repo; "actions"; "runs"; value ] when host <> "gitlab.com" ->
        number value (Mesh_forge_reads.github ~object_kind:Pipeline ~host ~owner ~repo)
    | Some host, "" :: rest when host <> "github.com" -> (
        match List.rev rest with
        | value :: ("merge_requests" | "issues" | "pipelines" as path) :: "-" :: project ->
            let object_kind = match path with
              | "merge_requests" -> Mesh_forge_reads.Request
              | "issues" -> Issue
              | _ -> Pipeline in
            number value (Mesh_forge_reads.gitlab ~object_kind ~host ~project:(String.concat "/" (List.rev project)))
        | _ -> None)
    | _ -> None

(* A DNS name, lowercased: labels of [a-z0-9-] (1 to 63 bytes, no hyphen at
   either end), no empty label (so no trailing dot and no [..]), at most 253
   bytes, and a last label that starts with a letter, which leaves out every
   IPv4 literal, decimal or hexadecimal. A colon (IPv6, port), a slash, a
   percent sign or a NUL never passes, so the name is safe as a file name. *)
let dns_host host =
  let host = String.lowercase_ascii host in
  let label l =
    let n = String.length l in
    n > 0 && n <= 63 && l.[0] <> '-' && l.[n - 1] <> '-'
    && String.for_all (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false) l
  in
  let labels = String.split_on_char '.' host in
  if
    String.length host <= 253
    && List.for_all label labels
    && match String.get (List.nth labels (List.length labels - 1)) 0 with
       | 'a' .. 'z' -> true
       | _ -> false
  then Some host
  else None

type request = { binding : string; host : string; target : Mesh_forge_reads.target }

(* The canonical form of a request URL (the binding): https, a DNS host
   lowercased, no userinfo, port, query or fragment (not even empty ones), a
   path [target] accepts once one trailing slash is removed. *)
let canonical text =
  if String.length text = 0 || String.length text > 1024 then None
  else
    let uri = Uri.of_string text in
    let scheme = Option.map String.lowercase_ascii (Uri.scheme uri) in
    if
      scheme <> Some "https" || Uri.userinfo uri <> None || Uri.port uri <> None
      || Uri.verbatim_query uri <> None || Uri.fragment uri <> None
      || String.contains text '?' || String.contains text '#'
    then None
    else
      match Option.bind (Uri.host uri) dns_host with
      | None -> None
      | Some host -> (
          let path = Uri.path uri in
          let n = String.length path in
          let path = if n > 1 && path.[n - 1] = '/' then String.sub path 0 (n - 1) else path in
          let binding = "https://" ^ host ^ path in
          match target (Uri.of_string binding) with
          | Some target when String.length binding <= 1024 -> Some { binding; host; target }
          | Some _ | None -> None)

let binding request account = Mesh_forge_watch_api.binding ~request:request.binding account

let selection binding =
  Option.bind (Mesh_forge_watch_api.selection binding) (fun (url, account) ->
      match canonical url with
      | Some request when request.binding = url -> Some (request, account)
      | _ -> None)

let token_dir ~tokens_dir = function
  | None -> tokens_dir
  | Some account -> Filename.concat tokens_dir ("@" ^ Mesh_forge_watch_api.account_name account)

let token_path ~tokens_dir ~account host =
  Filename.concat (token_dir ~tokens_dir account) host

let poll ?optional_execute target ~token execute =
  match Mesh_forge_reads.read ?optional_execute target ~token execute with
  | Ok snapshot ->
      Ok (snapshot.state, snapshot.title, Mesh_forge_notices.occurrences snapshot, snapshot.signals)
  | Error _ -> Error ()
