(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Catalogue = Mesh_session_artifacts

let guard = Eio.Mutex.create ()

(* Keep the final live check and Notes record ordered with local transfers and
   removals. Store operations also lock on disk across helper processes. *)
let serial f = Eio.Mutex.use_ro guard f

let identity name created =
  `Assoc [ ("name", `String name); ("created", created) ]

let inspect default f =
  serial (fun () ->
      Eio_unix.run_in_systhread ~label:"session-artifacts" (fun () ->
          try f ()
          with
          | Catalogue.Invalid | Unix.Unix_error _ | Sys_error _
          | Yojson.Json_error _
          ->
            default))

let lock_exists root =
  try
    ignore (Unix.lstat (Filename.concat root "session-artifacts.json.lock"));
    true
  with Unix.Unix_error (Unix.ENOENT, _, _) -> false

let required root name created =
  inspect true (fun () ->
      if Catalogue.catalogue_missing root then lock_exists root
      else
        let result = Catalogue.restore_probe root (identity name created) in
        Catalogue.get "required" result <> `Bool false)

let transfer root name created target target_created =
  inspect false (fun () ->
      let result =
        Catalogue.restore_transfer root (identity name created)
          (identity target target_created)
      in
      Catalogue.get "complete" result = `Bool true)

let remove root name created =
  inspect () (fun () ->
      if not (Catalogue.catalogue_missing root) then
        ignore (Catalogue.remove root (identity name created)))
