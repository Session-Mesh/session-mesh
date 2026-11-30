(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type tree = Yojson.Safe.t

module Op = struct
  type t =
    | Profiles_list
    | Profiles_create
    | Profiles_provision
    | Provision_inspect
    | Provision_acknowledge
    | Provision_receipts
    | Provision_forget_receipt
    | Consent_get
    | Consent_set_global
    | Consent_set_pair
    | Consent_remove_pair
    | Consent_reset

  let table =
    [
      ("/api/accounts/profiles", Profiles_list, "profiles.list");
      ("/api/accounts/profiles/create", Profiles_create, "profiles.create");
      ( "/api/accounts/profiles/provision",
        Profiles_provision,
        "profiles.provision" );
      ( "/api/accounts/profiles/provision-inspect",
        Provision_inspect,
        "profiles.provision-inspect" );
      ( "/api/accounts/profiles/provision-acknowledge",
        Provision_acknowledge,
        "profiles.provision-acknowledge" );
      ( "/api/accounts/profiles/provision-receipts",
        Provision_receipts,
        "profiles.provision-receipts" );
      ( "/api/accounts/profiles/provision-forget-receipt",
        Provision_forget_receipt,
        "profiles.provision-forget-receipt" );
      ("/api/accounts/consent", Consent_get, "consent.get");
      ( "/api/accounts/consent/set-global",
        Consent_set_global,
        "consent.set_global" );
      ("/api/accounts/consent/set-pair", Consent_set_pair, "consent.set_pair");
      ( "/api/accounts/consent/remove-pair",
        Consent_remove_pair,
        "consent.remove_pair" );
      ("/api/accounts/consent/reset", Consent_reset, "consent.reset");
    ]

  let of_path p =
    List.find_map
      (fun (path, op, _) -> if path = p then Some op else None)
      table

  let name op =
    match List.find_opt (fun (_, o, _) -> o = op) table with
    | Some (_, _, n) -> n
    | None -> assert false

  let all = List.map (fun (_, o, _) -> o) table
end

let get k l = List.assoc_opt k l
let is_str = function `String _ -> true | _ -> false

(* ---- shapes of the helper's data ---- *)

let digest_of = function
  | `String s -> G5_ids.Digest.of_string s <> None
  | _ -> false

let profile_id_of = function
  | `String s -> G5_ids.Profile_id.of_string s <> None
  | _ -> false

let backend_of = function
  | `String s -> G5_ids.Backend.of_string s <> None
  | _ -> false

let public_keys =
  [
    "id"; "label"; "backend"; "enabled"; "context_revision"; "switch_qualified";
  ]

let public_profile : tree -> bool = function
  | `Assoc p ->
      (G5_json.has_exact_keys p public_keys
      || G5_json.has_exact_keys p ("managed" :: public_keys)
         && get "managed" p = Some (`Bool true))
      && profile_id_of (Option.get (get "id" p))
      && is_str (Option.get (get "label" p))
      && backend_of (Option.get (get "backend" p))
      && digest_of (Option.get (get "context_revision" p))
      && (match get "enabled" p with Some (`Bool _) -> true | _ -> false)
      && get "switch_qualified" p = Some (`Bool false)
  | _ -> false

let managed_enabled_public = function
  | `Assoc p as t ->
      public_profile t
      && get "managed" p = Some (`Bool true)
      && get "enabled" p = Some (`Bool true)
  | _ -> false

let public_listing : tree -> bool = function
  | `Assoc d
    when G5_json.has_exact_keys d
           [ "configured"; "registry_revision"; "profiles" ] -> (
      (match get "configured" d with Some (`Bool _) -> true | _ -> false)
      && (match get "registry_revision" d with
        | Some `Null -> true
        | Some v -> digest_of v
        | None -> false)
      &&
      match get "profiles" d with
      | Some (`List l) -> List.for_all public_profile l
      | _ -> false)
  | _ -> false

let public_created : tree -> bool = function
  | `Assoc d when G5_json.has_exact_keys d [ "registry_revision"; "profile" ] ->
      digest_of (Option.get (get "registry_revision" d))
      && public_profile (Option.get (get "profile" d))
  | _ -> false

let hex32 s =
  String.length s = 32
  && String.for_all
       (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
       s

let proof_ok s =
  G5_json.py_len s <= 256
  &&
  match String.split_on_char ':' s with
  | [ a; b; c; d; h ] ->
      let digits x =
        x <> "" && String.for_all (fun ch -> ch >= '0' && ch <= '9') x
      in
      digits a && digits b && digits c && digits d
      && String.length h = 64
      && String.for_all
           (fun ch -> (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))
           h
  | _ -> false

let recovery ~inspect : tree -> bool = function
  | `Assoc d -> (
      G5_json.has_exact_keys d
        (if inspect then [ "proof"; "outcome"; "operation" ] else [ "outcome" ])
      && (match get "outcome" d with
        | Some (`String ("published" | "unpublished")) -> true
        | _ -> false)
      && ((not inspect)
         ||
         match get "operation" d with
         | Some `Null -> true
         | Some (`String s) -> hex32 s
         | _ -> false)
      &&
      match get "proof" d with
      | None -> true
      | Some (`String s) -> proof_ok s
      | Some _ -> false)
  | _ -> false

let receipts : tree -> bool = function
  | `Assoc d when G5_json.has_exact_keys d [ "receipts" ] -> (
      match get "receipts" d with
      | Some (`List l) ->
          List.length l <= 256
          && List.for_all (function `Assoc _ -> true | _ -> false) l
          && List.for_all (recovery ~inspect:true) l
      | _ -> false)
  | _ -> false

let forgotten : tree -> bool = function
  | `Assoc d ->
      G5_json.has_exact_keys d [ "forgotten" ]
      && get "forgotten" d = Some (`Bool true)
  | _ -> false

let capabilities_shape : tree -> bool = function
  | `Assoc d when G5_json.has_exact_keys d [ "backends"; "profiles" ] -> (
      match (get "backends" d, get "profiles" d) with
      | Some (`List values), Some (`List profiles) ->
          let strs =
            List.filter_map (function `String s -> Some s | _ -> None) values
          in
          List.length values <= 1
          && List.for_all (fun v -> v = `String "codex") values
          && List.length (List.sort_uniq compare strs) = List.length values
          && List.length profiles <= 128
          && List.for_all
               (fun p ->
                 managed_enabled_public p
                 &&
                 match p with
                 | `Assoc a -> (
                     match get "backend" a with
                     | Some (`String b) -> List.mem b strs
                     | _ -> false)
                 | _ -> false)
               profiles
          &&
          let keys =
            List.filter_map
              (function
                | `Assoc a -> Some (get "backend" a, get "id" a) | _ -> None)
              profiles
          in
          List.length (List.sort_uniq compare keys) = List.length profiles
      | _ -> false)
  | _ -> false

let consent_account : tree -> (string * string) option = function
  | `Assoc a
    when G5_json.has_exact_keys a [ "backend"; "id"; "context_revision" ]
         && backend_of (Option.get (get "backend" a))
         && profile_id_of (Option.get (get "id" a))
         && digest_of (Option.get (get "context_revision" a)) -> (
      match (get "backend" a, get "id" a) with
      | Some (`String b), Some (`String i) -> Some (b, i)
      | _ -> None)
  | _ -> None

let consent_pair : tree -> bool = function
  | `Assoc p when G5_json.has_exact_keys p [ "a"; "b"; "confirmation" ] -> (
      (match get "confirmation" p with
        | Some (`String c) -> G5_ids.Confirmation.of_string c <> None
        | _ -> false)
      &&
      match
        ( consent_account (Option.get (get "a" p)),
          consent_account (Option.get (get "b" p)) )
      with
      | Some (ba, ia), Some (bb, ib) -> ba = bb && ia <> ib
      | _ -> false)
  | _ -> false

let consent_policy : tree -> bool = function
  | `Assoc d
    when G5_json.has_exact_keys d [ "version"; "revision"; "global"; "pairs" ]
    -> (
      match get "pairs" d with
      | Some (`List pairs) ->
          G5_json.equals_int 1 (Option.get (get "version" d))
          && G5_json.is_nonneg_int (Option.get (get "revision" d))
          && (match get "global" d with
            | Some (`String g) -> G5_ids.Confirmation.of_string g <> None
            | _ -> false)
          && List.for_all consent_pair pairs
      | _ -> false)
  | _ -> false

type shape = S_op of Op.t | S_capabilities

let shape_ok shape data =
  match shape with
  | S_capabilities -> capabilities_shape data
  | S_op Op.Provision_receipts -> receipts data
  | S_op Op.Provision_forget_receipt -> forgotten data
  | S_op Op.Provision_inspect -> recovery ~inspect:true data
  | S_op Op.Provision_acknowledge -> recovery ~inspect:false data
  | S_op Op.Profiles_list -> public_listing data
  | S_op (Op.Profiles_create | Op.Profiles_provision) -> public_created data
  | S_op
      ( Op.Consent_get | Op.Consent_set_global | Op.Consent_set_pair
      | Op.Consent_remove_pair | Op.Consent_reset ) ->
      consent_policy data

(* ---- envelope ---- *)

type envelope = {
  op : Op.t;
  status : int;
  ok : bool;
  json : tree;
  raw : string;
}

let statuses = [ 200; 400; 404; 409; 413; 503 ]

let code_status = function
  | "request-too-large" -> 413
  | "consent-revision-conflict" | "profile-registry-changed"
  | "profile-context-changed" | "profile-already-exists"
  | "profile-migration-required" | "profile-provision-unavailable"
  | "consent-rule-capacity" | "consent-revision-exhausted" ->
      409
  | "unknown-profile" | "profiles-unconfigured" -> 404
  | "invalid-request" | "unsupported-request-version" | "invalid-account-pair"
  | "invalid-account-reference" | "profile-backend-mismatch"
  | "unsupported-operation" ->
      400
  | _ -> 503

let code_text_ok s =
  let n = String.length s in
  n >= 1 && n <= 64
  && String.for_all
       (fun c -> (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c = '-')
       s

let check_shape shape ~exit_code out =
  if out = "" || out.[String.length out - 1] <> '\n' then None
  else
    match G5_json.decode_unique out with
    | Some (`Assoc r as json) -> (
        if
          not
            (G5_json.equals_int 1
               (Option.value (get "version" r) ~default:`Null))
        then None
        else
          match get "ok" r with
          | Some (`Bool ok) -> (
              let status = get "http_status" r in
              if
                not
                  (G5_json.has_exact_keys r
                     [
                       "http_status";
                       "version";
                       "ok";
                       (if ok then "data" else "code");
                     ])
              then None
              else
                match status with
                | Some (`Int st) ->
                    if
                      (not (List.mem st statuses))
                      || ok <> (st = 200)
                      || exit_code <> if ok then 0 else 1
                    then None
                    else if not ok then
                      match get "code" r with
                      | Some (`String c)
                        when code_text_ok c && code_status c = st ->
                          Some (st, ok, json)
                      | _ -> None
                    else if shape_ok shape (Option.get (get "data" r)) then
                      Some (st, ok, json)
                    else None
                | _ -> None)
          | _ -> None)
    | _ -> None

let check_envelope op ~exit_code out =
  match check_shape (S_op op) ~exit_code out with
  | Some (status, ok, json) -> Some { op; status; ok; json; raw = out }
  | None -> None

let check_named name ~exit_code out =
  let shape =
    if name = "profiles.provision-capabilities" then Some S_capabilities
    else
      List.find_map
        (fun op -> if Op.name op = name then Some (S_op op) else None)
        Op.all
  in
  match shape with
  | None -> None
  | Some shape -> (
      match check_shape shape ~exit_code out with
      | Some (_, _, json) -> Some json
      | None -> None)

let replace_profiles env profiles : tree =
  match env.json with
  | `Assoc r ->
      `Assoc
        (List.map
           (fun (k, v) ->
             if k <> "data" then (k, v)
             else
               match v with
               | `Assoc d ->
                   ( k,
                     `Assoc
                       (List.map
                          (fun (dk, dv) ->
                            if dk = "profiles" then (dk, `List profiles)
                            else (dk, dv))
                          d) )
               | other -> (k, other))
           r)
  | other -> other

(* ---- invocation ---- *)

module Invocation = struct
  type managed_ref = {
    id : G5_ids.Profile_id.t;
    context_revision : G5_ids.Digest.t;
  }

  let managed_ref : tree -> managed_ref option = function
    | `Assoc r
      when G5_json.has_exact_keys r [ "backend"; "id"; "context_revision" ] -> (
        match (get "backend" r, get "id" r, get "context_revision" r) with
        | Some (`String "codex"), Some (`String i), Some (`String d) -> (
            match
              (G5_ids.Profile_id.of_string i, G5_ids.Digest.of_string d)
            with
            | Some id, Some context_revision -> Some { id; context_revision }
            | _ -> None)
        | _ -> None)
    | _ -> None

  type t =
    | Accounts of Op.t * string
    | Provision_capabilities
    | Operator_switch_list
    | Managed_launch of managed_ref

  let argv = function
    | Accounts (op, _) -> [ "--http"; Op.name op ]
    | Provision_capabilities -> [ "--http"; "profiles.provision-capabilities" ]
    | Operator_switch_list -> [ "--http"; "profiles.list" ]
    | Managed_launch _ -> []

  let stdin = function
    | Accounts (_, body) -> body
    | Provision_capabilities | Operator_switch_list -> "{}"
    | Managed_launch r ->
        G5_json.dumps
          (`Assoc
             [
               ("version", `Int 1);
               ("op", `String "profiles.managed-launch");
               ("id", `String (r.id :> string));
               ("backend", `String "codex");
               ("expected_context", `String (r.context_revision :> string));
             ])

  let operation = function
    | Accounts (op, _) -> Op.name op
    | Provision_capabilities -> "profiles.provision-capabilities"
    | Operator_switch_list -> "profiles.list"
    | Managed_launch _ -> "profiles.managed-launch"
end

(* ---- request ---- *)

type meth = Get | Post | Other_method

(* The router registers these four paths with add_get (HEAD is served as GET);
   every other accounts path is add_post. *)
let is_get_route = function
  | Op.Profiles_list | Op.Provision_inspect | Op.Provision_receipts
  | Op.Consent_get ->
      true
  | Op.Profiles_create | Op.Profiles_provision | Op.Provision_acknowledge
  | Op.Provision_forget_receipt | Op.Consent_set_global | Op.Consent_set_pair
  | Op.Consent_remove_pair | Op.Consent_reset ->
      false

let route meth path =
  match Op.of_path path with
  | None -> Error (G5_http.exn 404)
  | Some op -> (
      match (meth, is_get_route op) with
      | Get, true | Post, false -> Ok op
      | Get, false | Post, true | Other_method, _ ->
          Error (G5_http.exn 405))

type request = {
  meth : meth;
  has_authorization : bool;
  has_owner_cookie : bool;
  origin_ok : bool;
  sec_fetch_site : string option;
  has_query : bool;
  content_type : string option;
  body : string;
  op : Op.t;
}

let max_body = 16384
let max_pending = 12

let refusal ~status ~code =
  G5_http.json ~status
    (`Assoc
       [
         ("http_status", `Int status);
         ("version", `Int 1);
         ("ok", `Bool false);
         ("code", `String code);
       ])

let starts_with_brace body =
  let n = String.length body in
  let i = ref 0 in
  while !i < n && String.contains " \t\n\r\x0b\x0c" body.[!i] do
    incr i
  done;
  !i < n && body.[!i] = '{'

let check_body req =
  if G5_http.content_type req.content_type <> "application/json" then
    Error (refusal ~status:415 ~code:"unsupported-media-type")
  else if String.length req.body > max_body then
    Error (refusal ~status:413 ~code:"request-too-large")
  else if not (starts_with_brace req.body) then
    Error (refusal ~status:400 ~code:"invalid-request")
  else Ok req.body

type env = {
  run : Invocation.t -> (int * string) option;
  qualify : (tree list -> tree list) option;
  pending : int ref;
}

let with_slot pending f =
  incr pending;
  Fun.protect ~finally:(fun () -> decr pending) f

let handle env req =
  if req.has_authorization then G5_http.exn 401
  else if not req.has_owner_cookie then G5_http.exn 401
  else if
    (not req.origin_ok)
    || not
         (match req.sec_fetch_site with
         | None | Some "same-origin" | Some "none" -> true
         | Some _ -> false)
  then G5_http.exn 403
  else if req.has_query then refusal ~status:400 ~code:"invalid-request"
  else
    let body = if req.meth = Post then check_body req else Ok "{}" in
    match body with
    | Error r -> r
    | Ok body -> (
        if !(env.pending) >= max_pending then refusal ~status:503 ~code:"busy"
        else
          let ran =
            with_slot env.pending (fun () ->
                env.run (Invocation.Accounts (req.op, body)))
          in
          let reply =
            match ran with
            | Some (exit_code, out) -> check_envelope req.op ~exit_code out
            | None -> None
          in
          match reply with
          | None -> refusal ~status:503 ~code:"backend-helper-unavailable"
          | Some e -> (
              match (req.op, e.ok, env.qualify, e.json) with
              | Op.Profiles_list, true, Some qualify, `Assoc r ->
                  let profiles =
                    match get "data" r with
                    | Some (`Assoc d) -> (
                        match get "profiles" d with
                        | Some (`List l) -> l
                        | _ -> [])
                    | _ -> []
                  in
                  {
                    (G5_http.json ~status:e.status
                       (replace_profiles e (qualify profiles)))
                    with
                    no_store = true;
                  }
              | _ ->
                  {
                    G5_http.status = e.status;
                    body = Raw_json e.raw;
                    no_store = true;
                    retry_after = None;
                    cookie = None;
                  }))

(* ---- provision capabilities, managed launch ---- *)

type capabilities = { backends : string list; profiles : tree list }

let provision_capabilities ~pending ~run =
  let unavailable = { backends = []; profiles = [] } in
  if !pending >= max_pending then unavailable
  else
    let ran =
      with_slot pending (fun () -> run Invocation.Provision_capabilities)
    in
    match ran with
    | None -> unavailable
    | Some (exit_code, out) -> (
        match check_shape S_capabilities ~exit_code out with
        | Some (_, true, `Assoc r) -> (
            match get "data" r with
            | Some (`Assoc d) ->
                let backends =
                  match get "backends" d with
                  | Some (`List l) ->
                      List.filter_map
                        (function `String s -> Some s | _ -> None)
                        l
                  | _ -> []
                in
                let profiles =
                  match get "profiles" d with Some (`List l) -> l | _ -> []
                in
                { backends; profiles }
            | _ -> unavailable)
        | _ -> unavailable)

type managed_context = {
  reference : Invocation.managed_ref;
  roots : (string * G5_ids.Folder.t) list;
  executable : G5_ids.Folder.t;
  env : (string * string) list;
  unset : string list;
}

let managed_profile_refused =
  "Managed profile unavailable or changed; no session started"

let managed_launch_context ~pending ~run reference =
  if !pending >= max_pending then Error `Refused
  else
    let ran =
      with_slot pending (fun () -> run (Invocation.Managed_launch reference))
    in
    let ( let* ) o f = match o with Some x -> f x | None -> Error `Refused in
    let* exit_code, out = ran in
    let* () =
      if exit_code = 0 && out <> "" && out.[String.length out - 1] = '\n' then
        Some ()
      else None
    in
    let* reply = G5_json.decode_unique out in
    let* r =
      match reply with
      | `Assoc r when G5_json.has_exact_keys r [ "version"; "ok"; "data" ] ->
          Some r
      | _ -> None
    in
    let* () =
      if
        G5_json.equals_int 1 (Option.get (get "version" r))
        && get "ok" r = Some (`Bool true)
      then Some ()
      else None
    in
    let* d =
      match get "data" r with
      | Some (`Assoc d)
        when G5_json.has_exact_keys d [ "profile"; "roots"; "executable" ] ->
          Some d
      | _ -> None
    in
    let profile = Option.get (get "profile" d) in
    let* () = if managed_enabled_public profile then Some () else None in
    let* () =
      match profile with
      | `Assoc p
        when get "backend" p = Some (`String "codex")
             && get "id" p = Some (`String (reference.id :> string))
             && get "context_revision" p
                = Some (`String (reference.context_revision :> string)) ->
          Some ()
      | _ -> None
    in
    let folder = function
      | `String s -> G5_ids.Folder.of_string s
      | _ -> None
    in
    let* roots =
      match get "roots" d with
      | Some (`Assoc ro) when G5_json.has_exact_keys ro [ "config"; "state" ]
        -> (
          let c = folder (Option.get (get "config" ro))
          and s = folder (Option.get (get "state" ro)) in
          match (c, s) with
          | Some c, Some s -> Some [ ("config", c); ("state", s) ]
          | _ -> None)
      | _ -> None
    in
    let* executable = folder (Option.get (get "executable" d)) in
    let unset =
      List.fold_left
        (fun acc x -> if List.mem x acc then acc else acc @ [ x ])
        []
        (G5_env.provider_overrides @ G5_env.account_overrides "CODEX_HOME")
    in
    Ok
      {
        reference;
        roots;
        executable;
        env = [ ("CODEX_HOME", (List.assoc "config" roots :> string)) ];
        unset;
      }
