(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type json = Yojson.Safe.t

type runtime = {
  proc : (module Account_context.PROC);
  platform : string;
  process_env : (string * string) list;
  conf_dir : string;
  profile : account:string -> agent:string -> revision:string option -> json option G7b_error.r;
  bind_process : source:json -> json -> json G7b_error.r;
  query_process : request:json -> string list -> json option G7b_error.r;
  blocking_bool : label:string -> (unit -> bool) -> bool;
}

module type S = sig
  val profile_policy : G7b_launch.profile_policy option
  val restart_refusal : native:bool -> string option
  val managed_launch : bool
  val managed_reference : preset:string -> json -> bool
  val default_launch_context : environ:(string * string) list -> json option
  type target
  type source
  val target : runtime -> account:json -> revision:json -> configuration_only:bool -> target G7b_error.r
  val observe_source : runtime -> account:json -> revision:json -> configuration_only:bool ->
    observed:json -> source:json option -> source G7b_error.r
  val target_json : target -> json
  val source_json : source -> json
  val profiles_idle : runtime -> roots:string list -> bool
  val receipt_peer_matches : proc:(module Account_context.PROC) -> identity:json ->
    observed:json -> shell_pid:json -> context:json -> bool
end

open G7b_error
let str = function `String s -> s | other -> G7b_py.to_str other
let field k j = G7b_py.get_or_null j k
let crash m = raise (G7b_py.Crash m)

let root_identity ~policy context =
  let unavailable = Error (conflict "Account folder unavailable") in
  let identity role = match field role (field "roots" context) with
    | `String path -> (match (if field "id" context = `String "default" then Unix.stat path else Unix.lstat path) with
        | stat when stat.Unix.st_kind = Unix.S_DIR -> Some (`List [ `Int stat.st_dev; `Int stat.st_ino ])
        | _ -> None
        | exception Unix.Unix_error _ -> None)
    | _ -> None
  in
  let roles = match policy with
    | Some { G7b_launch.mode = Prepared_profile _; _ } -> Some [ "config"; "history" ]
    | Some { G7b_launch.mode = Receipt_profile; _ } -> Some [ "config"; "data"; "state"; "cache" ]
    | Some _ | None -> None
  in
  match roles with
  | None -> (match identity "config" with Some value -> Ok value | None -> unavailable)
  | Some roles ->
      let found = List.map identity roles in
      if List.for_all Option.is_some found then Ok (`List (List.filter_map Fun.id found)) else unavailable

(* pimcp.profile_overlay_matches: the private overlay made for this profile *)
let overlay_matches ~overlay ~conf_dir ~profile =
  let root = Filename.concat conf_dir "pi-agent-overlays" in
  let realpath p = Result.to_option (Launch_settings.realpath ~strict:true p) in
  let private_dir p =
    match Unix.lstat p with
    | s -> s.Unix.st_kind = Unix.S_DIR && s.st_uid = Unix.geteuid () && s.st_perm land 0o7777 = 0o700
    | exception Unix.Unix_error _ -> false
  in
  (not (Filename.is_relative overlay))
  && (match (realpath (Filename.dirname overlay), realpath root) with Some a, Some b -> a = b | _ -> false)
  && private_dir root && private_dir overlay
  && match Unix.readlink (Filename.concat overlay "sessions") with
     | target -> target = Filename.concat profile "sessions"
     | exception Unix.Unix_error _ -> false

exception Unbound

let pid_of observed = match field "pid" observed with `Int p when p > 0 -> p | _ -> raise Unbound

let binding_fields (b : Account_context.binding) =
  [ ("process_pid", `Int b.pid); ("process_start", `String b.process_start) ]

let merge context extra = match context with `Assoc l -> `Assoc (List.filter (fun (k, _) -> not (List.mem_assoc k extra)) l @ extra) | _ -> crash "TypeError: context"

let profile_context t ~account ~agent ~revision = t.profile ~account ~agent ~revision

let changed = conflict "Account profile context changed; nothing was stopped"

let string_list j = List.map str (G7b_py.list_items j)

let default_unavailable = conflict "Default account context is unavailable; nothing was stopped"

(* Darwin exposes only a yes/no confirmation, never the process environment. *)
let confirm_darwin_context ~configuration_only ~confirm ~kind ~context ~environ =
  match Account_context.profile_environment_keys kind with
  | Error _ -> Error default_unavailable
  | Ok (variable, overrides) ->
      let overrides = if configuration_only then [] else overrides in
      let root = str (field "config" (field "roots" context)) in
      let implicit = if kind = "claude" then
          match field "HOME" (field "env" context) with `String h -> Some h | _ -> None
        else None in
      let fallback =
        if field "id" context <> `String "default" then None
        else if kind = "claude" then implicit
        else match List.assoc_opt "HOME" environ with
          | Some home -> (match Account_context.default_context kind [ ("HOME", home) ] with
              | Ok c when c.root = root -> Some home | Ok _ | Error _ -> None)
          | None -> None
      in
      let* matched = if implicit <> None then Ok false
        else confirm ~key:variable ~expected:root ~unset:overrides in
      let* matched = if matched then Ok true else match fallback with
        | Some home -> confirm ~key:"HOME" ~expected:home ~unset:(variable :: overrides)
        | None -> Ok false
      in
      if matched then Ok () else Error default_unavailable

let darwin_switch_observation t ~configuration_only ~source ~observed ~kind ~context =
  match source with
  | None -> Error default_unavailable
  | Some source ->
      let* identity = t.bind_process ~source observed in
      let pid = field "agent_pid" identity and incarnation = field "agent_incarnation" identity in
      let confirm ~key ~expected ~unset =
        let request = `Assoc [ ("key", `String key); ("expected", `String expected);
                              ("unset", `List (List.map (fun k -> `String k) (List.sort_uniq String.compare unset))) ] in
        let* answer = t.query_process ~request [ "confirm-environment"; str pid; str incarnation ] in
        match answer with
        | Some (`Assoc [ ("matches", `Bool b) ]) -> Ok b
        | Some _ | None -> Error default_unavailable
      in
      let* () = confirm_darwin_context ~configuration_only ~confirm ~kind ~context ~environ:t.process_env in
      Ok (merge context [ ("process_pid", pid); ("process_start", incarnation) ])

let darwin_pi_profile_observation t ~source ~observed ~context ~history ~unset =
  let bound = conflict "Pi account context unavailable; nothing was stopped" in
  let fail () = raise Unbound in
  match source with
  | None -> Error bound
  | Some source ->
      let result =
        try
          let identity =
            match t.bind_process ~source observed with
            | Ok identity -> identity
            | Error _ -> fail ()
          in
          let observed_pid = pid_of observed in
          let pid =
            match field "agent_pid" identity with
            | `Int pid when pid > 0 && pid = observed_pid -> pid
            | _ -> fail ()
          in
          let incarnation =
            match field "agent_incarnation" identity with
            | `String value
              when String.length value >= 1 && String.length value <= 19
                   && value.[0] <> '0'
                   && String.for_all (fun c -> c >= '0' && c <= '9') value
                   && (match Int64.of_string_opt value with
                      | Some number -> number > 0L
                      | None -> false) ->
                value
            | _ -> fail ()
          in
          let overlay_root = Filename.concat t.conf_dir "pi-agent-overlays" in
          let request =
            `Assoc
              [ ("history", `String history);
                ("overlay_root", `String overlay_root);
                ("unset", `List (List.map (fun key -> `String key) unset)) ]
          in
          let overlay =
            match
              t.query_process ~request
                [ "observe-pi-overlay"; string_of_int pid; incarnation ]
            with
            | Ok (Some (`Assoc [ ("overlay", `String overlay) ])) -> overlay
            | Ok None | Ok (Some _) | Error _ -> fail ()
          in
          let roots = field "roots" context in
          let profile = match field "config" roots with
            | `String path -> path
            | _ -> fail ()
          in
          if
            not
              (t.blocking_bool ~label:"pi-overlay" (fun () ->
                   overlay_matches ~overlay ~conf_dir:t.conf_dir ~profile))
          then fail ();
          Ok
            (merge context
               [ ("process_pid", `Int pid);
                 ("process_start", `String incarnation) ])
        with Unbound -> Error bound
      in
      result

(* accountswitch.process_default_context of the observed foreground agent, read in [proc_root] *)
let observe_default ~proc ~platform ?(configuration_only = false) ~proc_root ~kind observed =
  let module Ctx = Account_context.Make ((val proc : Account_context.PROC)) in
  match observed with
  | None -> Ok None
  | Some observed -> (
      try
        if field "type" observed <> `String kind || field "foreground" observed <> `Bool true then raise Unbound;
        (* Darwin uses [darwin_switch_observation], without procfs. *)
        if platform = "darwin" then raise Unbound;
        let selected = if configuration_only then
            match Ctx.process_environment ~proc_root ~pid:(pid_of observed)
                    ~selected:["HOME"; (if kind = "codex" then "CODEX_HOME" else "CLAUDE_CONFIG_DIR")] with
            | Error e -> Error e
            | Ok (values, binding) -> Result.map (fun c -> c, binding) (Account_context.default_context kind values)
          else Ctx.process_default_context ~proc_root ~kind ~pid:(pid_of observed)
        in
        match selected with
        | Ok (c, b) -> Ok (Some (c, b))
        | Error _ -> raise Unbound
      with Unbound -> Error default_unavailable)

(* [_switch_profile_context(account, agent, expected_revision, observed_agent, source)] *)
let switch_context t ~account ~kind ~(revision : json) ?observed ?(source : json option)
    ?(configuration_only = false) () =
  let module Ctx = Account_context.Make ((val t.proc : Account_context.PROC)) in
  let account = match account with `String a -> a | other -> G7b_py.to_str other in
  let revision = match revision with `String r -> Some r | _ -> None in
  let environ = t.process_env in
  let result = match kind with
  | "opencode" -> (
      if account = "default" then Error (conflict "OpenCode switching requires two named profiles")
      else
        let* context = profile_context t ~account ~agent:kind ~revision in
        match (context, observed) with
        | None, _ -> Error changed
        | Some context, None -> Ok context
        | Some context, Some observed -> (
            try
              if field "type" observed <> `String "opencode" || field "foreground" observed <> `Bool true || t.platform <> "linux"
              then raise Unbound;
              let expected = match field "env" context with `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> [] in
              let unset = List.filter (fun k -> k <> "OPENCODE_CONFIG_CONTENT") (string_list (field "unset" context)) in
              match Ctx.process_environment ~proc_root:"/proc" ~pid:(pid_of observed) ~selected:(List.map fst expected @ unset) with
              | Error _ -> raise Unbound
              | Ok (values, binding) ->
                  if
                    List.exists (fun (k, v) -> List.assoc_opt k values <> Some v) expected
                    || List.exists (fun k -> match List.assoc_opt k values with Some v -> v <> "" | None -> false) unset
                  then raise Unbound;
                  Ok (merge context (binding_fields binding))
            with Unbound -> Error changed))
  | "pi" -> (
      if account = "default" then Error (conflict "Pi switching requires two named profiles")
      else
        let* context = profile_context t ~account ~agent:kind ~revision in
        guard @@ fun () ->
        let context = match context with Some c -> c | None -> crash "TypeError: 'NoneType' object is not subscriptable" in
        match observed with
        | None -> Ok context
        | Some observed -> (
            if field "type" observed <> `String "pi" || field "foreground" observed <> `Bool true then
              Error (conflict "Foreground Pi process unavailable; nothing was stopped")
            else
              let overrides = string_list (field "unset" context) in
              let roots = field "roots" context in
              try
                let history = match field "history" roots with `String h -> h | _ -> raise Unbound in
                (match t.platform with
                | "linux" ->
                    (match
                       Ctx.process_environment ~proc_root:"/proc" ~pid:(pid_of observed)
                         ~selected:(
                           [ "PI_CODING_AGENT_DIR"; "PI_CODING_AGENT_SESSION_DIR" ]
                           @ overrides)
                     with
                    | Error _ -> raise Unbound
                    | Ok (values, binding) ->
                        if
                          List.exists
                            (fun k ->
                              match List.assoc_opt k values with
                              | Some v -> v <> ""
                              | None -> false)
                            overrides
                          || List.assoc_opt "PI_CODING_AGENT_SESSION_DIR" values
                             <> Some history
                        then raise Unbound;
                        let overlay =
                          Option.value
                            (List.assoc_opt "PI_CODING_AGENT_DIR" values)
                            ~default:""
                        in
                        let config = str (field "config" roots) in
                        if
                          not
                            (t.blocking_bool ~label:"pi-overlay" (fun () ->
                                 overlay_matches ~overlay ~conf_dir:t.conf_dir
                                   ~profile:config))
                        then raise Unbound;
                        Ok (merge context (binding_fields binding)))
                | "darwin" ->
                    darwin_pi_profile_observation t ~source ~observed ~context
                      ~history ~unset:overrides
                | _ -> raise Unbound)
              with Unbound -> Error (conflict "Pi account context unavailable; nothing was stopped")))
  | ("claude" | "codex") when t.platform = "darwin" && Option.is_some observed ->
      let observed = Option.get observed in
      if field "type" observed <> `String kind || field "foreground" observed <> `Bool true then Error default_unavailable
      else
        let* context = if account = "default" then
            Launch_effects.default_switch_context ~environ ~agent:kind ~expected_revision:revision
          else let* context = profile_context t ~account ~agent:kind ~revision in
            match context with Some c -> Ok c | None -> Error changed
        in
        darwin_switch_observation t ~configuration_only ~source ~observed ~kind ~context
  | _ -> (
      let unavailable = default_unavailable in
      match observe_default ~proc:t.proc ~platform:t.platform ~configuration_only ~proc_root:"/proc" ~kind observed with
      | Error e -> Error e
      | Ok selected -> (
          if account <> "default" then
            let* context = profile_context t ~account ~agent:kind ~revision in
            guard @@ fun () ->
            match selected with
            | None -> Ok (match context with Some c -> c | None -> `Null)
            | Some ((c : Account_context.context), b) ->
                let context = match context with Some c -> c | None -> crash "TypeError: 'NoneType' object is not subscriptable" in
                if field "config" (field "roots" context) <> `String c.root then Error unavailable
                else Ok (merge context (binding_fields b))
          else
            match selected with
            | None -> Launch_effects.default_switch_context ~environ ~agent:kind ~expected_revision:revision
            | Some ((c : Account_context.context), b) ->
                (* Reuse the launch constructor with the observed store and layout,
                   never with the current service environment. *)
                let selected = match c.claude_home with
                  | Some home -> [ ("HOME", home) ]
                  | None -> [ ((if kind = "codex" then "CODEX_HOME" else "CLAUDE_CONFIG_DIR"), c.root) ]
                in
                let* context = Launch_effects.default_switch_context ~environ:selected ~agent:kind ~expected_revision:revision in
                Ok (merge context (binding_fields b))))
  in
  Result.map (fun context -> if configuration_only then Launch_effects.configuration_launch_context context else context) result

module Make (Name : sig val name : string end) : S = struct
  let restart_refusal ~native =
    if Name.name = "pi" && not native then Some G5_env.pi_unavailable else None
  let profile_policy =
    let open G7b_launch in
    match Name.name with
    | "claude" -> Some { backend = "claude"; label = "Claude";
        mode = Configuration_profile { folder_key = "claude_config_dir"; environment_key = "CLAUDE_CONFIG_DIR" } }
    | "codex" -> Some { backend = "codex"; label = "Codex";
        mode = Configuration_profile { folder_key = "codex_home"; environment_key = "CODEX_HOME" } }
    | "pi" -> Some { backend = "pi"; label = "Pi";
        mode = Prepared_profile { relaunch_capability = "agent_relaunch_pi_v1" } }
    | "opencode" -> Some { backend = "opencode-v2"; label = "OpenCode"; mode = Receipt_profile }
    | _ -> None
  let managed_launch = Name.name = "codex"
  let managed_reference ~preset reference =
    managed_launch && preset = Name.name &&
    match reference with
    | `Assoc fields when List.sort_uniq compare (List.map fst fields) = [ "backend"; "context_revision"; "id" ] ->
        G7b_py.eq (G7b_py.item reference "backend") (`String Name.name)
        && G7b_ids.accounts_id (G7b_py.item reference "id")
        && G7b_ids.accounts_digest (G7b_py.item reference "context_revision")
    | _ -> false
  let default_launch_context ~environ =
    match Launch_effects.default_switch_context ~environ ~agent:Name.name ~expected_revision:None with
    | Ok (`Assoc fields) ->
        let unset = match List.assoc_opt "unset" fields with
          | Some (`List keys) -> `List (List.filter (( = ) (`String "CLAUDE_CONFIG_DIR")) keys)
          | _ -> `List []
        in
        Some (`Assoc (List.map (fun (key, value) -> key, if key = "unset" then unset else value) fields))
    | Ok _ | Error _ -> None
  type target = Target of json
  type source = Source of json
  let target runtime ~account ~revision ~configuration_only =
    Result.map (fun context -> Target context)
      (switch_context runtime ~account ~kind:Name.name ~revision ~configuration_only ())
  let observe_source runtime ~account ~revision ~configuration_only ~observed ~source =
    Result.map (fun context -> Source context)
      (switch_context runtime ~account ~kind:Name.name ~revision ~configuration_only ~observed ?source ())
  let target_json (Target context) = context
  let source_json (Source context) = context
  let profiles_idle runtime ~roots =
    if Name.name <> "opencode" then false else
    let module Ctx = Account_context.Make ((val runtime.proc : Account_context.PROC)) in
    Ctx.opencode_profiles_idle ~proc_root:"/proc" ~roots
  let receipt_peer_matches ~proc ~identity ~observed ~shell_pid ~context =
    if Name.name <> "opencode" then false else
    let env = G7b_py.item context "env" in
    let unset = G7b_py.list_items (G7b_py.item context "unset")
      |> List.filter (fun key -> not (G7b_py.eq key (`String "OPENCODE_CONFIG_CONTENT"))) in
    let module Peer = Client_opencode_peer.Make ((val proc : Account_context.PROC)) in
    Peer.peer_matches ~identity ~observed ~shell_pid ~env ~unset
end
