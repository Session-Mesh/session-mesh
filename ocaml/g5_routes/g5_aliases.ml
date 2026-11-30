(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t

let get k l = List.assoc_opt k l

let label_ok s =
  let n = G5_json.py_len s in
  n > 0 && n <= 24

let backend_labels_keys = [ "claude"; "codex"; "opencode-v2"; "pi" ]

module Alias = struct
  type t = {
    id : G5_ids.Profile_id.t;
    label : string;
    claude_config_dir : G5_ids.Folder.t option;
    codex_home : G5_ids.Folder.t option;
    backend_labels : (G5_ids.Backend.t * string) list option;
  }

  let member_folder d field =
    match get field d with
    | None | Some `Null -> Ok None
    | Some (`String s) -> (
        match G5_ids.Folder.of_string s with
        | Some f -> Ok (Some f)
        | None -> Error ())
    | Some _ -> Error ()

  let of_tree : tree -> (t, string) result = function
    | `Assoc d -> (
        let id =
          match get "id" d with
          | Some (`String s) -> G5_ids.Profile_id.of_string s
          | _ -> None
        in
        let label =
          match get "label" d with
          | Some (`String s) when label_ok s -> Some s
          | _ -> None
        in
        match
          ( id,
            label,
            member_folder d "claude_config_dir",
            member_folder d "codex_home" )
        with
        | Some id, Some label, Ok claude_config_dir, Ok codex_home -> (
            let unexpected = Error "unexpected backend labels" in
            match get "backend_labels" d with
            | None ->
                Ok
                  {
                    id;
                    label;
                    claude_config_dir;
                    codex_home;
                    backend_labels = None;
                  }
            | Some (`Assoc l) ->
                if
                  List.for_all
                    (fun (k, v) ->
                      List.mem k backend_labels_keys
                      && match v with `String s -> label_ok s | _ -> false)
                    l
                then
                  Ok
                    {
                      id;
                      label;
                      claude_config_dir;
                      codex_home;
                      backend_labels =
                        Some
                          (List.filter_map
                             (fun (k, v) ->
                               match (G5_ids.Backend.of_string k, v) with
                               | Some b, `String s -> Some (b, s)
                               | _ -> None)
                             l);
                    }
                else unexpected
            | Some _ -> unexpected)
        | _ -> Error "unexpected answer")
    | _ -> Error "unexpected answer"

  let folder a = function
    | G5_env.Claude -> a.claude_config_dir
    | G5_env.Codex -> a.codex_home
end

module Launch_profile = struct
  type t = {
    backend : G5_ids.Backend.t;
    id : G5_ids.Profile_id.t;
    label : string;
  }

  let list_of_tree ~accounts : tree -> (t list, string) result = function
    | `List l when List.length l <= 128 -> (
        let unexpected = Error "unexpected launch inventory" in
        let rec go acc = function
          | [] -> Ok (List.rev acc)
          | `Assoc p :: rest
            when G5_json.has_exact_keys p [ "backend"; "id"; "label" ] -> (
              match (get "backend" p, get "id" p, get "label" p) with
              | Some (`String b), Some (`String i), Some (`String lb) -> (
                  match
                    (G5_ids.Backend.of_string b, G5_ids.Profile_id.of_string i)
                  with
                  | Some backend, Some id when label_ok lb ->
                      if
                        List.exists
                          (fun x -> x.backend = backend && x.id = id)
                          acc
                      then Error "duplicate launch profile"
                      else go ({ backend; id; label = lb } :: acc) rest
                  | _ -> unexpected)
              | _ -> unexpected)
          | _ -> unexpected
        in
        match go [] l with
        | Error e -> Error e
        | Ok profiles ->
            let aliases =
              List.concat_map
                (fun (a : Alias.t) ->
                  List.map
                    (fun (b, lb) -> (b, a.id, lb))
                    (Option.value a.backend_labels ~default:[]))
                accounts
            in
            let key ((b : G5_ids.Backend.t), (i : G5_ids.Profile_id.t), lb) =
              ((G5_ids.Backend.to_string b, (i :> string)), lb)
            in
            let indexed =
              List.map (fun (p : t) -> key (p.backend, p.id, p.label)) profiles
            in
            let sort = List.sort_uniq compare in
            (* A dict of the aliases' pairs: a later duplicate replaces the earlier. *)
            let dedup l =
              List.fold_left
                (fun acc ((k, _) as x) -> x :: List.remove_assoc k acc)
                [] l
            in
            if sort indexed = sort (dedup (List.map key aliases)) then
              Ok profiles
            else Error "launch inventory disagrees with aliases")
    | _ -> Error "unexpected launch inventory"
end

type declared = {
  accounts : Alias.t list;
  protected_roots : G5_ids.Folder.t list;
  launch_profiles : Launch_profile.t list option;
}

let declared_of_answer ~native : tree -> (declared, string) result = function
  | `Assoc a -> (
      let accounts =
        match get "accounts" a with
        | None | Some `Null -> Ok []
        | Some (`List l) ->
            List.fold_right
              (fun v acc ->
                match (acc, Alias.of_tree v) with
                | Error e, _ -> Error e
                | Ok rest, Ok x -> Ok (x :: rest)
                | Ok _, Error e -> Error e)
              l (Ok [])
        | Some _ -> Error "unexpected answer"
      in
      match accounts with
      | Error e -> Error e
      | Ok accounts -> (
          if native && get "protected_roots" a = None then
            Error "missing native protected roots"
          else
            let roots =
              match get "protected_roots" a with
              | None -> Ok []
              | Some (`List l) ->
                  List.fold_right
                    (fun v acc ->
                      match (acc, v) with
                      | Ok rest, `String s -> (
                          match G5_ids.Folder.of_string s with
                          | Some f -> Ok (f :: rest)
                          | None -> Error "unexpected protected roots")
                      | _ -> Error "unexpected protected roots")
                    l (Ok [])
              | Some _ -> Error "unexpected protected roots"
            in
            match roots with
            | Error e -> Error e
            | Ok protected_roots -> (
                match get "launch_profiles" a with
                | Some v -> (
                    match Launch_profile.list_of_tree ~accounts v with
                    | Ok p ->
                        Ok
                          {
                            accounts;
                            protected_roots;
                            launch_profiles = Some p;
                          }
                    | Error e -> Error e)
                | None ->
                    if native then Error "missing native launch inventory"
                    else
                      Ok { accounts; protected_roots; launch_profiles = None }))
      )
  | _ -> Error "unexpected answer"

let protected_max = 1024

let parse_stored_protected : tree -> string list = function
  | `List l ->
      List.filter_map
        (function
          | `String s when G5_ids.Folder.of_string s <> None -> Some s
          | _ -> None)
        l
  | _ -> []

let dedup l =
  List.rev
    (List.fold_left
       (fun acc x -> if List.mem x acc then acc else x :: acc)
       [] l)

let merge_protected ~known ~accounts ~profile_roots =
  let of_alias (a : Alias.t) =
    List.filter_map
      (fun m ->
        Option.map
          (fun (f : G5_ids.Folder.t) -> (f :> string))
          (Alias.folder a m))
      [ G5_env.Claude; G5_env.Codex ]
  in
  let declared =
    dedup
      (List.concat_map of_alias accounts
      @ List.map (fun (f : G5_ids.Folder.t) -> (f :> string)) profile_roots)
  in
  let history =
    List.filter (fun p -> not (List.mem p declared)) (dedup known)
  in
  let keep = max 0 (protected_max - List.length declared) in
  let skip = max 0 (List.length history - keep) in
  List.filteri (fun i _ -> i >= skip) history @ declared

type state = {
  accounts : Alias.t list;
  launch_profiles : Launch_profile.t list option;
}

let projection st : tree =
  let offered =
    match st.launch_profiles with
    | Some profiles
      when List.exists
             (fun (p : Launch_profile.t) ->
               p.backend = G5_ids.Backend.Opencode_v2
               || p.backend = G5_ids.Backend.Pi)
             profiles ->
        Some
          (fun b (id : G5_ids.Profile_id.t) ->
            List.exists
              (fun (p : Launch_profile.t) -> p.backend = b && p.id = id)
              profiles)
    | _ -> None
  in
  let labels (a : Alias.t) =
    `Assoc
      (List.map
         (fun (b, s) -> (G5_ids.Backend.to_string b, `String s))
         (Option.value a.backend_labels ~default:[]))
  in
  `List
    (List.map
       (fun (a : Alias.t) ->
         let id = `String (a.id :> string) and lb = `String a.label in
         match offered with
         | Some o ->
             `Assoc
               [
                 ("id", id);
                 ("label", lb);
                 ("claude", `Bool (o G5_ids.Backend.Claude a.id));
                 ("codex", `Bool (o G5_ids.Backend.Codex a.id));
                 ("opencode", `Bool (o G5_ids.Backend.Opencode_v2 a.id));
                 ("pi", `Bool (o G5_ids.Backend.Pi a.id));
                 ("backend_labels", labels a);
               ]
         | None ->
             `Assoc
               ([
                  ("id", id);
                  ("label", lb);
                  ("claude", `Bool (a.claude_config_dir <> None));
                  ("codex", `Bool (a.codex_home <> None));
                ]
               @
               if a.backend_labels <> None then [ ("backend_labels", labels a) ]
               else []))
       st.accounts)

let label st ~account ~backend =
  let backend =
    match backend with Some "opencode" -> Some "opencode-v2" | b -> b
  in
  match
    List.find_opt (fun (a : Alias.t) -> (a.id :> string) = account) st.accounts
  with
  | None -> account
  | Some a -> (
      let specific =
        match backend with
        | None -> None
        | Some b ->
            Option.bind (G5_ids.Backend.of_string b) (fun b ->
                Option.bind a.backend_labels (List.assoc_opt b))
      in
      match specific with Some l -> l | None -> a.label)

let session_account : tree -> G5_ids.Account_id.t option = function
  | `Assoc s -> (
      match get "meta" s with
      | Some (`Assoc m) -> (
          match get "account" m with
          | Some (`String a) -> G5_ids.Account_id.of_string a
          | _ -> None)
      | _ -> None)
  | _ -> None

let account_folder st ~account ~kind =
  match
    ( G5_env.member_of_string kind,
      List.find_opt
        (fun (a : Alias.t) -> (a.id :> string) = account)
        st.accounts )
  with
  | Some m, Some a -> Alias.folder a m
  | _ -> None

let with_account command environment =
  if environment = [] then command
  else
    let unset =
      List.concat_map
        (fun (variable, _) ->
          List.map (fun n -> "-u " ^ n) (G5_env.account_overrides variable))
        environment
    in
    let assigned =
      List.map (fun (n, v) -> n ^ "=" ^ G5_http.shlex_quote v) environment
    in
    String.concat " " ("env" :: (unset @ assigned @ [ command ]))

type refusal = { status : int; text : string }

let account_environment ~declared ~prepare ~account ~agent =
  match account with
  | None -> Ok []
  | Some account -> (
      match G5_env.member_of_string agent with
      | None -> Error { status = 400; text = G5_env.agents_only }
      | Some member -> (
          if
            not
              (List.exists
                 (fun (a : Alias.t) -> (a.id :> string) = account)
                 declared)
          then Error { status = 400; text = G5_env.unknown }
          else
            let refused = Error { status = 400; text = G5_env.refused } in
            match prepare account with
            | None -> refused
            | Some t -> (
                match Alias.of_tree t with
                | Error _ -> refused
                | Ok prepared -> (
                    match Alias.folder prepared member with
                    | None ->
                        Error
                          {
                            status = 400;
                            text =
                              Printf.sprintf
                                "The account alias %s has no %s folder"
                                prepared.label
                                (G5_env.member_shown member);
                          }
                    | Some f -> Ok [ (G5_env.member_variable member, f) ]))))

module Launch_context = struct
  type t = {
    backend : G5_ids.Backend.t;
    id : string;
    label : string;
    env : (string * G5_ids.Folder.t) list;
    unset : string list;
    roots : (string * G5_ids.Folder.t) list;
    registry_revision : G5_ids.Digest.t;
    context_revision : G5_ids.Digest.t;
  }
end

type context_answer = Answered of tree | Unavailable of string option

let changed =
  { status = 409; text = "Account profile context changed; resume refused" }

let same_set a b = List.sort_uniq compare a = List.sort_uniq compare b

let folders_of l =
  List.fold_right
    (fun (k, v) acc ->
      match (acc, v) with
      | Some rest, `String s -> (
          match G5_ids.Folder.of_string s with
          | Some f -> Some ((k, f) :: rest)
          | None -> None)
      | _ -> None)
    l (Some [])

let validate_context ~agent ~backend ~account (t : tree) :
    Launch_context.t option =
  let ( let* ) = Option.bind in
  match t with
  | `Assoc c
    when G5_json.has_exact_keys c
           [
             "backend";
             "id";
             "label";
             "env";
             "unset";
             "roots";
             "registry_revision";
             "context_revision";
           ] ->
      let str k = match get k c with Some (`String s) -> Some s | _ -> None in
      let* b = str "backend" in
      let* () = if b = backend then Some () else None in
      let* i = str "id" in
      let* () = if i = account then Some () else None in
      let* label = str "label" in
      let* registry_revision =
        Option.bind (str "registry_revision") G5_ids.Digest.of_string
      in
      let* context_revision =
        Option.bind (str "context_revision") G5_ids.Digest.of_string
      in
      let* env_l =
        match get "env" c with Some (`Assoc l) -> Some l | _ -> None
      in
      let* () =
        if same_set (List.map fst env_l) (G5_env.launch_variables agent) then
          Some ()
        else None
      in
      let* roots_l =
        match get "roots" c with Some (`Assoc l) -> Some l | _ -> None
      in
      let* () =
        if same_set (List.map fst roots_l) (G5_env.launch_roles agent) then
          Some ()
        else None
      in
      let* unset =
        match get "unset" c with
        | Some (`List l) ->
            List.fold_right
              (fun v acc ->
                match (acc, v) with
                | Some r, `String s -> Some (s :: r)
                | _ -> None)
              l (Some [])
        | _ -> None
      in
      let* () =
        if List.length unset = List.length (List.sort_uniq compare unset) then
          Some ()
        else None
      in
      let first = fst (List.hd env_l) in
      let expected_unset =
        G5_env.provider_overrides
        @ G5_env.account_overrides first
        @ G5_env.profile_overrides agent
      in
      let* () = if same_set unset expected_unset then Some () else None in
      let* env = folders_of env_l in
      let* roots = folders_of roots_l in
      let* () =
        if
          List.for_all
            (fun (role, variable) ->
              match
                (List.assoc_opt variable env, List.assoc_opt role roots)
              with
              | Some a, Some b -> a = b
              | _ -> false)
            (G5_env.role_variable agent)
        then Some ()
        else None
      in
      let* backend = G5_ids.Backend.of_string b in
      let id = i in
      Some
        {
          Launch_context.backend;
          id;
          label;
          env;
          unset;
          roots;
          registry_revision;
          context_revision;
        }
  | _ -> None

let profile_launch_context ~native ~account ~agent ~expected_revision ~fetch =
  if expected_revision = Some "legacy" then
    if native then Error changed else Ok None
  else if account <> None && agent = "pi" && not native then
    Error { status = 409; text = G5_env.pi_unavailable }
  else
    match account with
    | None -> if expected_revision <> None then Error changed else Ok None
    | Some _ when not native ->
        if expected_revision <> None then Error changed else Ok None
    | Some account -> (
        match G5_env.launch_agent_of_string agent with
        | None -> Error { status = 400; text = G5_env.agents_only }
        | Some launch_agent -> (
            let backend = if agent = "opencode" then "opencode-v2" else agent in
            match expected_revision with
            | Some e when G5_ids.Digest.of_string e = None ->
                Error
                  {
                    status = 409;
                    text = "Account profile context unknown; resume refused";
                  }
            | _ -> (
                let refused = Error { status = 400; text = G5_env.refused } in
                match fetch ~backend ~account ~expected_revision with
                | Unavailable (Some "profile-context-changed") -> Error changed
                | Unavailable _ -> refused
                | Answered t -> (
                    match
                      validate_context ~agent:launch_agent ~backend ~account t
                    with
                    | None -> refused
                    | Some ctx -> (
                        match expected_revision with
                        | Some e when (ctx.context_revision :> string) <> e ->
                            Error changed
                        | _ -> Ok (Some ctx))))))

let carry_native_id ~request : tree -> (string, unit) result = function
  | `Assoc _ as t -> (
      let lineage = match t with `Assoc l -> get "lineage" l | _ -> None in
      match lineage with
      | Some (`Assoc l) ->
          let req k = List.assoc_opt k request in
          let expected =
            [
              ("logical_id", "logical_id");
              ("epoch", "epoch");
              ("source_profile", "from_account");
              ("target_profile", "to_account");
              ("parent_native_id", "conversation");
            ]
          in
          let epoch_int =
            match get "epoch" l with
            | Some v -> G5_json.is_int v
            | None -> false
          in
          if
            epoch_int
            && List.for_all
                 (fun (k, rk) ->
                   match (get k l, req rk) with
                   | Some a, Some b -> a = b
                   | _ -> false)
                 expected
          then
            match (get "native_id" l, req "conversation") with
            | Some (`String id), conversation ->
                let n = String.length id in
                let tail_ok =
                  n >= 5 && n <= 99
                  && String.sub id 0 4 = "ses_"
                  && String.for_all
                       (fun c ->
                         (c >= 'a' && c <= 'z')
                         || (c >= 'A' && c <= 'Z')
                         || (c >= '0' && c <= '9'))
                       (String.sub id 4 (n - 4))
                in
                if tail_ok && Some (`String id) <> conversation then Ok id
                else Error ()
            | _ -> Error ()
          else Error ()
      | _ -> Error ())
  | _ -> Error ()

let carry_error_code = function
  | Some
      (( "transfer_invalid_input" | "profile-context-changed"
       | "opencode-profile-busy" | "transfer_pending" | "transfer_busy"
       | "transfer_unsupported_state" | "transfer_unsupported_version" ) as c)
    ->
      c
  | _ -> "transfer_uncertain"
