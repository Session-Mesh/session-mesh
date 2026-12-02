(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

let agent_types =
  [ "agy"; "claude"; "codex"; "copilot"; "gemini"; "opencode"; "pi"; "vibe" ]

let member key = function
  | `Assoc fields -> (
      match List.assoc_opt key fields with Some v -> v | None -> `Null)
  | _ -> `Null

let finite_number = function
  | `Int i -> Some (float_of_int i)
  | `Float f when Float.is_finite f -> Some f
  | _ -> None

let num_equal a b =
  match (a, b) with
  | (`Int _ | `Float _), (`Int _ | `Float _) -> (
      match (a, b) with
      | `Int x, `Int y -> x = y
      | _ ->
          let f = function
            | `Int i -> float_of_int i
            | `Float f -> f
            | _ -> nan
          in
          f a = f b)
  | _ -> a = b

let valid_item = function
  | `Assoc _ as item -> (
      (match member "name" item with `String s -> s <> "" | _ -> false)
      && (match member "pid" item with `Int p -> p > 0 | _ -> false)
      && (match member "cwd" item with `String _ -> true | _ -> false)
      && Option.is_some (finite_number (member "created" item))
      && Option.is_some (finite_number (member "activity" item))
      && (match member "attached" item with `Int a -> a >= 0 | _ -> false)
      && match member "meta" item with `Assoc _ -> true | _ -> false)
  | _ -> false

let valid_host_list = function
  | `List items when List.for_all valid_item items -> Some items
  | _ -> None

(* [raw.get("meta") or {}]: an empty or absent meta is no field *)
let meta raw = match member "meta" raw with `Assoc fields -> fields | _ -> []

let meta_get raw key =
  Option.value ~default:`Null (List.assoc_opt key (meta raw))

let opencode_unsupported_notice = "opencode-unsupported"
let opencode_unreadable_notice = "opencode-unreadable"

let session_notice raw =
  match meta_get raw "notice" with
  | `String n as v
    when n = opencode_unsupported_notice || n = opencode_unreadable_notice ->
      v
  | _ -> `Null

(* [ptyhost.supports]: a well-formed, duplicate-free list of strings *)
let supports raw capability =
  match member "pty_capabilities" raw with
  | `List values ->
      let strings =
        List.filter_map (function `String s -> Some s | _ -> None) values
      in
      List.length strings = List.length values
      && List.length (List.sort_uniq String.compare strings)
         = List.length strings
      && List.mem capability strings
  | _ -> false

let terminal_input_capabilities raw =
  let v2 =
    match finite_number (member "created" raw) with
    | Some c when c > 0. && supports raw "acknowledged_input_v2" ->
        [ `String "acknowledged_input_v2" ]
    | Some _ | None -> []
  in
  let v1 =
    if supports raw "acknowledged_input_v1" then
      [ `String "acknowledged_input_v1" ]
    else []
  in
  `List (v2 @ v1)

type accounts = {
  label : account:string -> backend:json -> string;
  native_profile_mode : unit -> bool;
}

let no_accounts ~native_profile_mode =
  { label = (fun ~account ~backend:_ -> account); native_profile_mode }

(* ACCOUNT_ID_RE = [a-z0-9-]{1,32} *)
let account_id s =
  let n = String.length s in
  n >= 1 && n <= 32
  && String.for_all
       (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '-')
       s

(* _ACCOUNTS_DIGEST_RE = [0-9a-f]{64} *)
let accounts_digest = function
  | `String s ->
      String.length s = 64
      && String.for_all
           (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
           s
  | _ -> false

let session_account raw =
  match meta_get raw "account" with
  | `String a when account_id a -> Some a
  | _ -> None

(* Python truthiness of a JSON value *)
let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | `Intlit _ | `Bool true | `Int _ | `String _ | `List _ | `Assoc _ -> true

let account_fields accounts raw =
  let revision = meta_get raw "account_context_revision" in
  match session_account raw with
  | None ->
      if accounts_digest revision then
        [ ("default_context_revision", revision) ]
      else
        (* A fresh default launch stores no revision: derive it from the
           server environment, as the switch route re-checks it against the
           agent process. *)
        let environ =
          Array.to_list (Unix.environment ())
          |> List.filter_map (fun entry ->
                 Option.map
                   (fun i ->
                     ( String.sub entry 0 i,
                       String.sub entry (i + 1) (String.length entry - i - 1) ))
                   (String.index_opt entry '='))
        in
        (match meta_get raw "known_agent" with
         | `String kind -> (
             match Account_context.default_context kind environ with
             | Ok c -> [ ("default_context_revision", `String c.context_revision) ]
             | Error _ -> [])
         | _ -> [])
  | Some account ->
      let known = meta_get raw "known_agent" in
      let backend = if truthy known then known else meta_get raw "agent" in
      [
        ("account", `String account);
        ("account_label", `String (accounts.label ~account ~backend));
      ]
      @
      if accounts_digest revision then
        [ ("account_context_revision", revision) ]
      else []

(* NATIVE_SWITCH_QUALIFIED and OPENCODE_SWITCH_QUALIFIED hold on Linux. *)
let native_switch_available accounts kind raw =
  match member "meta" raw with
  | `Assoc _ ->
      let account = meta_get raw "account" in
      let capabilities = member "pty_capabilities" raw in
      let caps =
        match capabilities with `List values -> Some values | _ -> None
      in
      let has c =
        match caps with
        | Some values -> List.mem (`String c) values
        | None -> false
      in
      let default_account = function
        | `Null | `String "default" -> true
        | _ -> false
      in
      let bound =
        default_account account
        || (match account with `String a -> account_id a | _ -> false)
           && accounts_digest (meta_get raw "account_context_revision")
      in
      let supported =
        match kind with
        | `String ("claude" | "codex") -> true
        | `String "pi" ->
            (not (default_account account))
            && Option.is_some caps && has "agent_relaunch_pi_v1"
        | `String "opencode" -> not (default_account account)
        | _ -> false
      in
      accounts.native_profile_mode ()
      && supported && bound && Option.is_some caps && has "agent_relaunch_v1"
      && has "agent_relaunch_bound_v1"
  | _ -> false

let mesh_order rows =
  let key row =
    match member "rank" row with
    | `Int r -> (1, float_of_int r)
    | _ ->
        ( 0,
          -.(match finite_number (member "created" row) with
            | Some c -> c
            | None -> 0.) )
  in
  List.stable_sort
    (fun a b ->
      let ra, va = key a and rb, vb = key b in
      match compare ra rb with 0 -> Float.compare va vb | c -> c)
    rows

let meta_fields (m : Organize_core.meta) =
  [
    ("label", m.label);
    ("folder", m.folder);
    ("rank", match m.rank with Some r -> `Int r | None -> `Null);
  ]

let org_fields org name =
  match List.assoc_opt name org with
  | Some m -> meta_fields m
  | None ->
      (* view_of lists every live name: a missing one is Python's KeyError *)
      invalid_arg ("listing: no organisation for " ^ name)

let name_of raw = match member "name" raw with `String s -> s | _ -> ""

let member_row ~known ~org accounts raw =
  let name = name_of raw in
  let created = member "created" raw in
  let entry =
    List.find_map
      (fun ((n, c), e) ->
        if n = name && num_equal c created then Some e else None)
      known
  in
  let entry_agent, entry_cmd =
    match entry with
    | Some e -> (member "agent" e, member "cmd" e)
    | None -> (`Null, `Null)
  in
  let notice = session_notice raw in
  let kind = meta_get raw "known_agent" in
  let agent =
    match (entry_agent, notice) with
    | `Assoc fields, `Null when fields <> [] ->
        `Assoc
          (List.remove_assoc "provisional" fields
          @ [ ("provisional", `Bool true) ])
    | _ -> `Null
  in
  let agent =
    (* dict(entry["agent"], provisional=True) keeps an existing key's place *)
    match (entry_agent, agent) with
    | `Assoc fields, `Assoc _ when List.mem_assoc "provisional" fields ->
        `Assoc
          (List.map
             (fun (k, v) ->
               if k = "provisional" then (k, `Bool true) else (k, v))
             fields)
    | _ -> agent
  in
  let cmd = if truthy entry_cmd then entry_cmd else `String "" in
  `Assoc
    ([
       ("id", `String name);
       ("name", `String name);
       ("kind", `String "mesh");
       ("created", created);
       ("pid", member "pid" raw);
       ("cwd", member "cwd" raw);
       ("cmd", cmd);
       ("attached", member "attached" raw);
       ("activity", member "activity" raw);
       ("pty_capabilities", terminal_input_capabilities raw);
       ( "known_agent",
         match kind with
         | `String k when List.mem k agent_types -> kind
         | _ -> `Null );
       ("notice", notice);
       ("agent", agent);
     ]
    @ account_fields accounts raw
    @ [ ("ready", `Bool false) ]
    @ org_fields org name)
