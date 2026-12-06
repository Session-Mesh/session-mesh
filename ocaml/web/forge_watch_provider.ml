(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let target uri =
  let host = Uri.host uri in
  if Uri.scheme uri <> Some "https" || Uri.userinfo uri <> None
     || Uri.fragment uri <> None || Uri.query uri <> [] || Uri.port uri <> None
  then None
  else
    match host, String.split_on_char '/' (Uri.path uri) with
    | Some host, [ ""; owner; repo; "pull"; number ] ->
        Option.bind (int_of_string_opt number) (fun n ->
            if string_of_int n = number then Mesh_forge_reads.github ~host ~owner ~repo n else None)
    | Some host, "" :: rest -> (
        match List.rev rest with
        | number :: "merge_requests" :: "-" :: project ->
            Option.bind (int_of_string_opt number) (fun n ->
                if string_of_int n = number then
                  Mesh_forge_reads.gitlab ~host ~project:(String.concat "/" (List.rev project)) n
                else None)
        | _ -> None)
    | _ -> None

let make uri =
  Option.map
    (fun destination ~token execute ->
      match Mesh_forge_reads.read destination ~token execute with
      | Ok snapshot -> Ok (snapshot.title, Mesh_forge_notices.occurrences snapshot)
      | Error _ -> Error ())
    (target uri)
