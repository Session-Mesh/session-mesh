(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let description = function
  | Mesh_forge_reads.Comment -> "New comment"
  | Transition "closed" -> "Request closed"
  | Transition ("reopened" | "opened") -> "Request reopened"
  | Transition "merged" -> "Request merged"
  | Transition "locked" -> "Request locked"
  | Transition "ready_for_review" -> "Request ready for review"
  | Transition "convert_to_draft" -> "Request converted to draft"
  | Transition _ -> "Request status changed"

let occurrences (snapshot : Mesh_forge_reads.snapshot) =
  List.map
    (fun (event : Mesh_forge_reads.event) ->
      {
        Mesh_watch_store.key = event.stream ^ ":" ^ event.id;
        text = (match event.stream, event.kind with
          | "issue-state", Transition "closed" -> "Issue closed"
          | "issue-state", Transition ("opened" | "reopened") -> "Issue reopened"
          | _ -> description event.kind) ^ ": " ^ event.url;
      })
    snapshot.events
