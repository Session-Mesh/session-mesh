(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type accounts = {
  declared_accounts : unit -> unit;
  cache : unit -> Front_config.accounts;
  native_profile_mode : unit -> bool;
}

(* declared_accounts() refreshes the cache and returns it; the 503 of a native profile mode whose aliases were
   not read whole is refresh_document_account_protection's, not this route's *)
let of_view view =
  {
    declared_accounts = (fun () -> ignore (View_accounts.refresh view));
    cache = (fun () -> View_accounts.accounts view);
    native_profile_mode = (fun () -> View_accounts.native_profile_mode view);
  }

let default_id = "default"
let default_label = "Default account"

let default_account =
  `Assoc [ ("id", `String default_id); ("label", `String default_label); ("claude", `Bool true); ("codex", `Bool true) ]

let file_state = function Front_config.Absent -> "absent" | Front_config.Refused -> "refused" | Front_config.Read_whole -> "ok"

let answer accounts ~source ~raw =
  guard @@ fun () ->
  accounts.declared_accounts ();
  let cache = accounts.cache () in
  let state = { G5_aliases.accounts = cache.Front_config.declared; launch_profiles = cache.launch_profiles } in
  let agent = G7b_py.item source "agent" in
  let backend = match agent with `String a -> Some a | _ -> None in
  let label account = G5_aliases.label state ~account ~backend in
  let rows =
    {
      Listing_rows.label =
        (fun ~account ~backend ->
          G5_aliases.label state ~account ~backend:(match backend with `String b -> Some b | _ -> None));
      native_profile_mode = accounts.native_profile_mode;
    }
  in
  let current =
    match G5_aliases.session_account raw with
    | Some id ->
        let id = (id :> string) in
        `Assoc
          [
            ("id", `String id);
            ("label", `String (label id));
            ( "declared",
              `Bool (List.exists (fun (a : G5_aliases.Alias.t) -> (a.id :> string) = id) cache.declared) );
          ]
    | None -> `Assoc [ ("id", `String default_id); ("label", `String default_label); ("declared", `Bool true) ]
  in
  let projection =
    match G5_aliases.projection state with `List l -> l | _ -> raise (G7b_py.Crash "accounts_projection: not a list")
  in
  Ok
    (`Assoc
      [
        ("agent", agent);
        ("switch_qualified", `Bool (Listing_rows.native_switch_available rows agent raw));
        ("accounts_file", `String (file_state cache.file));
        ("current", current);
        ("accounts", `List (default_account :: projection));
      ])

let for_source t accounts ~source =
  let* listed = Front_session_actions.list t in
  let* raw =
    guard @@ fun () ->
    Ok
      (List.find_opt
         (fun item ->
           G7b_py.eq (G7b_py.item item "name") (G7b_py.item source "id")
           && G7b_py.eq (G7b_py.item item "created") (G7b_py.item source "created"))
         listed)
  in
  match raw with
  | None -> Error (conflict "Requesting session replaced")
  | Some raw ->
      let* body = answer accounts ~source ~raw in
      Ok (G7b_body.json ~no_store:true body)

let handle t accounts proof (request : G7b_action_routes.request) =
  if request.query <> [] then Error (bad_request "This route takes no parameter")
  else
    let* _live, source = Front_session_actions.agent_source t proof in
    for_source t accounts ~source
