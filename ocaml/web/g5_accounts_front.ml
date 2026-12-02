(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module A = G5_accounts_route

type t = { env : A.env; proxy_trust : Origin.proxy_trust }

(* ACCOUNTS_TIMEOUT, ACCOUNTS_MAX_REPLY *)
let timeout = 8.0
let max_reply = 1024 * 1024

(* ------------------------------------------------------------ qualification *)

let linux = View_policy.platform = View_policy.Linux
let darwin = View_policy.platform = View_policy.Darwin

let lexists path =
  match Unix.lstat path with _ -> true | exception Unix.Unix_error _ -> false

let native_profile_mode ~conf_dir =
  lexists (Filename.concat conf_dir "backend-profiles.json")
  || lexists (Filename.concat conf_dir "backend-profiles.migrated")

let field name = function `Assoc l -> List.assoc_opt name l | _ -> None
let is_dict = function `Assoc _ -> true | _ -> false

let account_id s =
  let n = String.length s in
  n >= 1 && n <= 32
  && String.for_all
       (function 'a' .. 'z' | '0' .. '9' | '-' -> true | _ -> false)
       s

let digest = function
  | `String s ->
      String.length s = 64
      && String.for_all
           (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false)
           s
  | _ -> false

let in_list cap = function
  | Some (`List l) -> List.exists (fun v -> v = `String cap) l
  | _ -> false

let none_or_default = function
  | None | Some `Null | Some (`String "default") -> true
  | Some _ -> false

(* _native_switch_platform_qualified *)
let platform_qualified kind =
  linux || (darwin && List.mem kind [ "codex"; "claude"; "pi" ])

(* _native_switch_available(kind, raw) *)
let native_switch_available ~conf_dir kind raw =
  match field "meta" raw with
  | Some (`Assoc _ as meta) when is_dict raw -> (
      let caps = field "pty_capabilities" raw in
      let account = field "account" meta in
      let bound =
        none_or_default account
        || (match account with Some (`String a) -> account_id a | _ -> false)
           && digest
                (Option.value
                   (field "account_context_revision" meta)
                   ~default:`Null)
      in
      match kind with
      | Some (`String kind) ->
          let supported =
            kind = "claude" || kind = "codex"
            || kind = "pi"
               && (not (none_or_default account))
               && in_list "agent_relaunch_pi_v1" caps
            || (kind = "opencode" && linux && not (none_or_default account))
          in
          platform_qualified kind
          && native_profile_mode ~conf_dir
          && supported && bound
          && in_list "agent_relaunch_v1" caps
          && in_list "agent_relaunch_bound_v1" caps
      | Some _ | None -> false)
  | Some _ | None -> false

let truthy_bool = function Some (`Bool true) -> true | _ -> false

let qualify ~conf_dir sessions profiles =
  let sessions =
    if G7b_session_actions.valid_listing sessions then
      match sessions with `List l -> l | _ -> []
    else []
  in
  let available =
    List.filter_map
      (fun item ->
        let meta =
          match field "meta" item with
          | Some (`Assoc _ as m) -> m
          | _ -> `Assoc []
        in
        let kind = field "known_agent" meta in
        if native_switch_available ~conf_dir kind item then
          match kind with Some (`String k) -> Some k | _ -> None
        else None)
      sessions
  in
  let available =
    if List.mem "opencode" available then "opencode-v2" :: available
    else available
  in
  List.map
    (fun profile ->
      let qualified =
        truthy_bool (field "enabled" profile)
        && (not
              (match field "managed" profile with
              | Some v -> v <> `Null && v <> `Bool false
              | None -> false))
        &&
        match field "backend" profile with
        | Some (`String b) -> List.mem b available
        | _ -> false
      in
      match profile with
      | `Assoc l ->
          if List.mem_assoc "switch_qualified" l then
            `Assoc
              (List.map
                 (fun (k, v) ->
                   if k = "switch_qualified" then (k, `Bool qualified)
                   else (k, v))
                 l)
          else `Assoc (l @ [ ("switch_qualified", `Bool qualified) ])
      | other -> other)
    profiles

(* ------------------------------------------------------------ the helper *)

let create ~hub ~mgr ~clock ~helper ~conf_dir ~list_sessions ~proxy_trust =
  let slots = Front_config.helper_slots hub in
  let run invocation =
    match helper () with
    | None -> None
    | Some executable ->
        Eio.Semaphore.acquire slots;
        Fun.protect
          ~finally:(fun () -> Eio.Semaphore.release slots)
          (fun () ->
            match
              Helper_process.run ~mgr ~clock
                ~env:
                  [
                    ("MESH_CONF_DIR", conf_dir);
                    ("PATH", "/usr/bin:/bin");
                    ("LANG", "C.UTF-8");
                  ]
                ~executable
                ~args:(A.Invocation.argv invocation)
                ~stdin:(Some (A.Invocation.stdin invocation))
                ~timeout
                (Helper_process.First_line { limit = max_reply })
            with
            | Helper_process.No_answer ->
                print_endline
                  (Printf.sprintf "accounts: mesh-profile %s gave no answer"
                     (A.Invocation.operation invocation));
                None
            | Helper_process.Exited { code; output } -> Some (code, output))
  in
  let qualify =
    if linux || darwin then
      Some
        (fun profiles ->
          let sessions =
            match list_sessions () with Some s -> s | None -> `List []
          in
          qualify ~conf_dir sessions profiles)
    else None
  in
  {
    env = { A.run; qualify; pending = Front_config.helper_pending hub };
    proxy_trust;
  }

let provision_capabilities t =
  A.provision_capabilities ~pending:t.env.pending ~run:t.env.run

(* ------------------------------------------------------------ the routes *)

let respond request (reply : G5_http.reply) =
  let content_type, body =
    match reply.body with
    | G5_http.Json tree ->
        ("application/json; charset=utf-8", G5_json.dumps tree)
    | G5_http.Raw_json raw -> ("application/json", raw)
    | G5_http.Text text -> ("text/plain; charset=utf-8", text)
  in
  let fields =
    [ ("Content-Type", content_type) ]
    @ (if reply.no_store then [ ("Cache-Control", "no-store") ] else [])
    @
    match reply.retry_after with
    | Some s -> [ ("Retry-After", string_of_int s) ]
    | None -> []
  in
  Static_files.answer request reply.status fields (Static_files.Text body)

let first_header (request : Http.Request.t) name =
  match Http.Header.get_multi (Http.Request.headers request) name with
  | v :: _ -> Some v
  | [] -> None

let has_query target =
  match Request_target.query target with
  | None -> false
  | Some q -> List.exists (( <> ) "") (String.split_on_char '&' q)

let handler t op (proof : Auth.browser_owner Auth.request)
    (ctx : Route_handler.context) =
  let view = Auth.view proof in
  let meth =
    match Http.Request.meth ctx.request with
    | `GET | `HEAD -> A.Get
    | `POST -> A.Post
    | _ -> A.Other_method
  in
  let request body =
    {
      (* the guard proved the owner's browser: no Authorization header, the cookie *)
      A.meth;
      has_authorization = false;
      has_owner_cookie = true;
      origin_ok = Origin.same_origin t.proxy_trust view;
      sec_fetch_site = first_header ctx.request "sec-fetch-site";
      has_query = has_query (Request_view.target view);
      content_type = first_header ctx.request "content-type";
      body;
      op;
    }
  in
  (* the body is read only where api_accounts reads it: a POST past every
     check before it, with a JSON content type *)
  let early = request "" in
  let checks_pass =
    early.origin_ok
    && (match early.sec_fetch_site with
      | None | Some "same-origin" | Some "none" -> true
      | Some _ -> false)
    && (not early.has_query) && meth = A.Post
    && G5_http.content_type early.content_type = "application/json"
  in
  if not checks_pass then respond ctx.request (A.handle t.env early)
  else
    match Json_api.read_body ~cap:A.max_body ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body -> respond ctx.request (A.handle t.env (request body.bytes))

let routes t =
  let route r path =
    match A.Op.of_path path with
    | Some op -> Route_handler.Native (r, handler t op)
    | None -> invalid_arg ("not an account route: " ^ path)
  in
  Route_registry.
    [
      route get_api_accounts_profiles "/api/accounts/profiles";
      route post_api_accounts_profiles_create "/api/accounts/profiles/create";
      route post_api_accounts_profiles_provision
        "/api/accounts/profiles/provision";
      route get_api_accounts_profiles_provision_inspect
        "/api/accounts/profiles/provision-inspect";
      route post_api_accounts_profiles_provision_acknowledge
        "/api/accounts/profiles/provision-acknowledge";
      route get_api_accounts_profiles_provision_receipts
        "/api/accounts/profiles/provision-receipts";
      route post_api_accounts_profiles_provision_forget_receipt
        "/api/accounts/profiles/provision-forget-receipt";
      route get_api_accounts_consent "/api/accounts/consent";
      route post_api_accounts_consent_set_global
        "/api/accounts/consent/set-global";
      route post_api_accounts_consent_set_pair "/api/accounts/consent/set-pair";
      route post_api_accounts_consent_remove_pair
        "/api/accounts/consent/remove-pair";
      route post_api_accounts_consent_reset "/api/accounts/consent/reset";
    ]

(* _managed_launch_context(ref): the reference is checked as _managed_profile_ref checks it *)
let managed_launch_context t reference =
  match A.Invocation.managed_ref reference with
  | None -> Error `Refused
  | Some r -> A.managed_launch_context ~pending:t.env.A.pending ~run:t.env.A.run r

(* _profile_envelope("profiles.list", *_profile_run("operator-switch",
   "profiles.list", b"{}")): on the shared slots, without the busy counter,
   which _profile_run does not count *)
let operator_profiles t =
  match t.env.A.run A.Invocation.Operator_switch_list with
  | None -> None
  | Some (exit_code, out) -> A.check_named "profiles.list" ~exit_code out
