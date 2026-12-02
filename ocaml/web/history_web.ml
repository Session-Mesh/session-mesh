(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type t = { history : Front_history.t; env : Mesh_history_index.env }

(* [history_db._oc_plan]'s texts: the user and assistant texts of the messages
   with [after < rowid <= upto] *)
let oc_texts (module S : Mesh_history_opencode.STORE) ~kind ~sid ~after ~upto =
  let module O = Mesh_history_opencode.Make (S) in
  match S.open_ () with
  | None -> None
  | Some con ->
      Fun.protect
        ~finally:(fun () -> S.close con)
        (fun () ->
          match O.messages con ~kind ~sid ~after ~upto:(Some upto) with
          | rows ->
              Some
                (List.concat_map
                   (fun (m : Mesh_history_opencode.message) ->
                     match m.role with
                     | Some (("user" | "assistant") as role) ->
                         List.map (fun text -> (role, text)) m.texts
                     | Some _ | None -> [])
                   rows)
          | exception Mesh_history_opencode.Sql_error -> None)

let create () =
  let env = Mesh_history_index.env_of_process () in
  let store = Mesh_history_sqlite.opencode_store ~getenv:env.getenv in
  let history =
    Front_history.create
      {
        Front_history.env;
        opencode = Mesh_history_index.opencode_of_store store;
        oc_texts = oc_texts store;
        codex_titles = Mesh_history_sqlite.codex_titles;
        database = Some (Front_history.real_database ~env);
      }
  in
  { history; env }

let history t = t.history
let start ~sw ~clock t = Front_history.start ~sw ~clock t.history
let shutdown t = Front_history.shutdown t.history

let routes ?(accounts = History_accounts.none) ~mgr ~live_where t =
  History_routes.routes
    {
      History_routes.history = t.history;
      registry = Filename.concat t.env.conf_dir "conversation-names.json";
      live_where;
      accounts;
      search = (fun argv -> Front_history.literal_search t.history ~mgr argv);
      blocking = (fun f -> Eio_unix.run_in_systhread ~label:"history-registry" f);
    }
