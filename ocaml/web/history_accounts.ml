(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module A = Mesh_history_state.Agent

type t = {
  native : unit -> bool;
  refresh : unit -> unit;
  state : unit -> G5_aliases.state;
}

type choice = { id : string; label : string }

let empty = { G5_aliases.accounts = []; launch_profiles = None }

let none =
  { native = (fun () -> false); refresh = (fun () -> ()); state = (fun () -> empty) }

let of_state ~native ~refresh ~state = { native; refresh; state }

let of_view v =
  {
    native = (fun () -> View_accounts.native_profile_mode v);
    refresh = (fun () -> ignore (View_accounts.refresh v));
    state =
      (fun () ->
        let a = View_accounts.accounts v in
        {
          G5_aliases.accounts = a.Front_config.declared;
          launch_profiles = a.Front_config.launch_profiles;
        });
  }

let native_profile_mode t = t.native ()

let declared t =
  t.refresh ();
  t.state ()

let kind = function
  | A.Codex -> "codex"
  | A.Claude | A.Pi | A.Opencode | A.Gemini | A.Agy | A.Copilot | A.Vibe ->
      "claude"

let roots t =
  if not (t.native ()) then []
  else
    let state = declared t in
    List.concat_map
      (fun (a : G5_aliases.Alias.t) ->
        List.filter_map
          (fun agent ->
            match
              G5_aliases.account_folder state ~account:(a.id :> string)
                ~kind:(kind agent)
            with
            | Some folder -> Some (agent, (folder :> string))
            | None -> None)
          [ A.Claude; A.Codex ])
      state.accounts

let starts_with ~prefix s =
  String.length s >= String.length prefix
  && String.sub s 0 (String.length prefix) = prefix

(* [folder.rstrip("/") + "/"] *)
let folder_prefix folder =
  let n = ref (String.length folder) in
  while !n > 0 && folder.[!n - 1] = '/' do
    decr n
  done;
  String.sub folder 0 !n ^ "/"

let choices t agent ~holders =
  if (agent <> A.Claude && agent <> A.Codex) || not (t.native ()) then
    ([], true)
  else
    let state = t.state () in
    let owner path =
      List.find_map
        (fun (a : G5_aliases.Alias.t) ->
          match
            G5_aliases.account_folder state ~account:(a.id :> string)
              ~kind:(kind agent)
          with
          | Some folder
            when (folder :> string) <> ""
                 && starts_with ~prefix:(folder_prefix (folder :> string)) path
            ->
              Some (a.id :> string)
          | Some _ | None -> None)
        state.accounts
    in
    let named, outside =
      List.fold_left
        (fun (named, outside) path ->
          match owner path with
          | None -> (named, true)
          | Some id when List.exists (fun c -> c.id = id) named ->
              (named, outside)
          | Some id ->
              ( named
                @ [
                    {
                      id;
                      label =
                        G5_aliases.label state ~account:id
                          ~backend:(Some (kind agent));
                    };
                  ],
                outside ))
        ([], false) holders
    in
    (named, outside)

let choices_json (named, in_default) =
  if named = [] then []
  else
    [
      ( "accounts",
        `List
          (List.map
             (fun c -> `Assoc [ ("id", `String c.id); ("label", `String c.label) ])
             named) );
      ("in_default_account", `Bool in_default);
    ]
