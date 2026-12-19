(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

module Claimed = struct
  type t = { session : json }
end

type claim_state = Active | Held | Other

module type ENV = sig
  include G7b_host.HOST

  type context

  val context_env : context -> json
  val context_revision : context -> string
  val context_id : context -> string
  val context_executable : context -> string
  val same_context : context -> context -> bool
  val allows_cwd : string -> bool
  val is_home_directory : string -> bool
  val client_policy : known_agent:string -> G7b_launch.client_policy
  val managed_launch_supported : known_agent:string -> bool
  val conversation_id_valid : known_agent:string -> string -> bool
  val validate_default_restore : known_agent:string option -> revision:string -> unit G7b_error.r
  val managed_launch_context : json -> context G7b_error.r

  val profile_launch_context :
    account:string option -> known_agent:string option -> revision:string option -> context option G7b_error.r

  val switch_profile_context : id:string -> known_agent:string option -> revision:string -> context G7b_error.r
  val default_launch_context : string option -> context option
  val account_environment : string option -> string option -> json G7b_error.r
  val prepare_launch : known_agent:string option -> command:string -> cwd:string ->
    context option -> fresh:bool -> G7b_launch.prepared G7b_error.r
  val new_nonce : unit -> string
  val activate_launch : known_agent:string option -> command:string -> nonce:string ->
    cwd:string -> account_env:json -> string G7b_error.r
  val profile_command : string -> context -> string option -> string
  val with_account : string -> json -> string
  val issue_token : string -> string -> string
  val mesh_reach_env : unit -> (string * json) list

  val claim_identity :
    session:json ->
    agent:string ->
    sid:string ->
    evidence:string ->
    live:json list ->
    claim_state G7b_error.r

  val forget_identity : json -> unit G7b_error.r
  val log : string -> unit
end

type extra = { managed_profile : json option }

let no_extra = { managed_profile = None }

let alnum c = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')

let managed_refused = "Managed profile unavailable or changed; no session started"
let reply_not_understood = "ptyhost reply not understood: the session may still appear"
let conversation_running = "This conversation is already running (another session): nothing was started"

(* [re.sub(r"[^A-Za-z0-9_-]+", "-", base).strip("-")[:keep] or "term"] *)
let clean_base base keep =
  let b = Buffer.create (String.length base) in
  let in_run = ref false in
  String.iter
    (fun c ->
      if alnum c || c = '_' || c = '-' then (
        in_run := false;
        Buffer.add_char b c)
      else if not !in_run then (
        in_run := true;
        Buffer.add_char b '-'))
    base;
  let s = Buffer.contents b in
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && s.[!i] = '-' do incr i done;
  while !j > !i && s.[!j - 1] = '-' do decr j done;
  let s = String.sub s !i (!j - !i) in
  let s = if keep >= 0 then String.sub s 0 (min keep (String.length s)) else String.sub s 0 (max 0 (String.length s + keep)) in
  if s = "" then "term" else s

module Make (E : ENV) = struct
  let unique_name base keep =
    let* listed = E.list () in
    guard @@ fun () ->
    let taken = List.map (fun s -> G7b_py.item s "name") listed in
    let base = clean_base base keep in
    let rec next name i =
      if List.exists (G7b_py.eq (`String name)) taken then
        let suffix = Printf.sprintf "-%d" i in
        let cut = max 0 (48 - String.length suffix) in
        next (String.sub base 0 (min cut (String.length base)) ^ suffix) (i + 1)
      else name
    in
    Ok (next base 2)

  (* [_send_new]: the host's refusal stays final, an outcome after the send is uncertain. *)
  let send_new request =
    match E.host request with
    | Ok reply -> Ok reply
    | Error (Http { cls = Host_not_reached; _ } as e) -> Error e
    | Error (Http { status = Service_unavailable; _ } as e) ->
        Error (http ~cls:Creation_uncertain ?text:(http_text e) Service_unavailable)
    | Error (Http _ as e) -> Error e
    | Error Cancelled -> Error Cancelled
    | Error _ ->
        E.log "new: ptyhost reply not understood";
        Error (http ~cls:Creation_uncertain ~text:reply_not_understood Service_unavailable)

  (* An older host may acknowledge the launch without an incarnation. Only the
     opt-in receipt, for this name, supplies an identity the browser can link. *)
  let created_receipt name = function
    | `Assoc fields -> (
        match List.sort (fun (a, _) (b, _) -> String.compare a b) fields with
        | [ ("created", created); ("name", `String acknowledged); ("ok", `Bool true) ]
          when String.equal name acknowledged -> (
            match created with
            | `Int n when n >= 0 && float_of_int n <= 9007199254740991. -> Some created
            | `Float f when f >= 0. && f <= 9007199254740991. -> Some created
            | _ -> None)
        | _ -> None)
    | _ -> None

  let forget_launch session =
    match E.forget_identity session with
    | Ok () -> Ok ()
    | Error (Os_error _) ->
        E.log "new: conversation record not dropped";
        Ok ()
    | Error e -> Error e

  let send_claimed (_ : Claimed.t) request = send_new request

  let send_launch request conversation =
    match conversation with
    | Some (agent, sid, evidence) when E.conversation_id_valid ~known_agent:agent sid -> (
        guard @@ fun () ->
        let meta = G7b_py.item request "meta" in
        let session =
          `Assoc [ ("name", G7b_py.item request "name"); ("created", `Null); ("nonce", G7b_py.item meta "nonce") ]
        in
        let* listed = E.list () in
        let live =
          List.map
            (fun s ->
              `Assoc
                [
                  ("name", G7b_py.item s "name"); ("created", G7b_py.item s "created");
                  ("nonce", G7b_py.get_or_null (G7b_py.item s "meta") "nonce");
                ])
            listed
        in
        match E.claim_identity ~session ~agent ~sid ~evidence ~live with
        | Error (Os_error _) ->
            E.log "new: conversation not recorded";
            let* () = forget_launch session in
            Error (conflict "The conversation could not be recorded: nothing was started")
        | Error e -> Error e
        | Ok Held -> Error (conflict conversation_running)
        | Ok Other ->
            let* () = forget_launch session in
            Error (conflict "This conversation is claimed by another session: nothing was started")
        | Ok Active -> (
            match send_claimed { Claimed.session } request with
            | Ok reply -> Ok reply
            | Error (Http { cls = Creation_uncertain; _ } as e) -> Error e
            | Error Cancelled -> Error Cancelled
            | Error e ->
                let* () = forget_launch session in
                Error e))
    | Some _ | None -> send_new request

  type preparation = {
    input : json;
    phase : G7b_launch.Phase.t option;
    context : E.context option;
    account : string option;
    account_env : json;
    command : string option;
    ready : G7b_launch.prepared option;
    consumed : bool Atomic.t;
  }

  let resolve_context ~managed_profile (s : G7b_launch.start) =
    let known = s.known_agent in
    let* () = if not (E.allows_cwd s.cwd) then Error (forbidden G7b_launch.outside_workspace_roots) else Ok () in
    let* () =
      match s.default_context_revision with
      | None -> Ok ()
      | Some revision ->
          if Option.is_some s.account then Error (conflict "Conflicting account contexts; resume refused")
          else E.validate_default_restore ~known_agent:known ~revision
    in
    let* () =
      match Option.bind known (fun known_agent -> (E.client_policy ~known_agent).home_refusal) with
      | Some message when E.is_home_directory s.cwd -> Error (bad_request message)
      | Some _ | None -> Ok ()
    in
    let* context, account, command =
      match managed_profile with
      | Some mp ->
          if
            not (Option.fold ~none:false ~some:(fun known_agent -> E.managed_launch_supported ~known_agent) known)
            || Option.is_some s.account || Option.is_some s.account_revision
            || Option.is_some s.default_context_revision || Option.is_some s.conversation
            || Option.is_some s.standby_phase
          then Error (conflict managed_refused)
          else
            let* c = E.managed_launch_context mp in
            Ok (Some c, Some (E.context_id c), Some (G7b_py.shlex_quote (E.context_executable c)))
      | None ->
          let* c =
            match s.account with
            | Some a when a <> "" ->
                E.profile_launch_context ~account:(Some a) ~known_agent:known ~revision:s.account_revision
            | Some _ | None -> Ok None
          in
          Ok (c, s.account, s.command)
    in
    let* context =
      match s.default_context_revision with
      | Some revision ->
          Result.map Option.some
            (E.switch_profile_context ~id:G7b_launch.default_account ~known_agent:known ~revision)
      | None when context = None && (s.account = None || s.account = Some "")
                  && not (Option.fold ~none:false ~some:G7b_py.truthy s.account_env)
                  && not (Option.fold ~none:false ~some:(fun (_, _, origin) -> origin = "launch:restore") s.conversation)
                  && Option.fold ~none:false ~some:(( <> ) "") command ->
          Ok (E.default_launch_context known)
      | None -> Ok context
    in
    Ok (context, account, command)

  let new_session_with_identity ?(extra = no_extra) ~include_created (s : G7b_launch.start) =
    guard @@ fun () ->
    let { pi_runtime; opencode; managed_profile } = extra in
    let known = s.known_agent in
    let* () = if not (E.allows_cwd s.cwd) then Error (forbidden G7b_launch.outside_workspace_roots) else Ok () in
    let* () =
      match s.default_context_revision with
      | None -> Ok ()
      | Some revision ->
          if Option.is_some s.account then Error (conflict "Conflicting account contexts; resume refused")
          else E.validate_default_restore ~known_agent:known ~revision
    in
    let* () =
      match Option.bind known (fun known_agent -> (E.client_policy ~known_agent).home_refusal) with
      | Some message when E.is_home_directory s.cwd -> Error (bad_request message)
      | Some _ | None -> Ok ()
    in
    let* context, account, command =
      match managed_profile with
      | Some mp ->
          if
            not (Option.fold ~none:false ~some:(fun known_agent -> E.managed_launch_supported ~known_agent) known)
            || Option.is_some s.account || Option.is_some s.account_revision
            || Option.is_some s.default_context_revision || Option.is_some s.conversation
            || Option.is_some s.standby_phase
          then Error (conflict managed_refused)
          else
            let* c = E.managed_launch_context mp in
            Ok (Some c, Some (E.context_id c), Some (G7b_py.shlex_quote (E.context_executable c)))
      | None ->
          let* c =
            match s.account with
            | Some a when a <> "" ->
                E.profile_launch_context ~account:(Some a) ~known_agent:known ~revision:s.account_revision
            | Some _ | None -> Ok None
          in
          Ok (c, s.account, s.command)
    in
    let* context =
      match s.default_context_revision with
      | Some revision ->
          Result.map Option.some
            (E.switch_profile_context ~id:G7b_launch.default_account ~known_agent:known ~revision)
      | None when context = None && (s.account = None || s.account = Some "")
                  && not (Option.fold ~none:false ~some:G7b_py.truthy s.account_env)
                  && not (Option.fold ~none:false ~some:(fun (_, _, origin) -> origin = "launch:restore") s.conversation)
                  && Option.fold ~none:false ~some:(( <> ) "") command ->
          Ok (E.default_launch_context known)
      | None -> Ok context
    in
    Ok (context, account, command)

  let resolve_account_env (s : G7b_launch.start)
      ~context ~account ~command =
    let has_command = match command with Some c -> c <> "" | None -> false in
    match context, s.account_env with
    | Some c, _ -> Ok (E.context_env c)
    | None, Some env -> Ok env
    | None, None -> E.account_environment account (if has_command then s.known_agent else None)

  let prepare_session (s : G7b_launch.start) =
    guard @@ fun () ->
    let* context, account, command = resolve_context ~managed_profile:None s in
    let* account_env = resolve_account_env s ~context ~account ~command in
    let* ready = match command with
      | Some command when command <> "" ->
          Result.map Option.some (E.prepare_launch ~known_agent:s.known_agent
            ~command ~cwd:s.cwd context ~fresh:s.fresh)
      | Some _ | None -> Ok None
    in
    Ok { input = G7b_launch.start_to_json s; phase = s.standby_phase;
         context; account; account_env; command;
         ready; consumed = Atomic.make false }

  let new_session ?(extra = no_extra) ?prepared (s : G7b_launch.start) =
    guard @@ fun () ->
    let { managed_profile } = extra in
    let* () = match prepared with
      | None -> Ok ()
      | Some p ->
          if not (Atomic.compare_and_set p.consumed false true) then
            Error (conflict "Launch preparation already consumed")
          else if managed_profile <> None then
            Error (conflict "Conflicting launch preparations; nothing was started")
          else Ok ()
    in
    let known = s.known_agent in
    let* context, account, command = resolve_context ~managed_profile s in
    let* () = match prepared with
      | None -> Ok ()
      | Some p ->
          let same = match p.context, context with
            | None, None -> true
            | Some before, Some after -> E.same_context before after
            | None, Some _ | Some _, None -> false
          in
          let same_phase = match p.phase, s.standby_phase with
            | None, None -> true
            | Some before, Some after -> before == after
            | None, Some _ | Some _, None -> false
          in
          if same && same_phase && p.account = account && p.command = command
             && managed_profile = None
             && Yojson.Safe.equal p.input (G7b_launch.start_to_json s)
          then Ok ()
          else Error (conflict "Launch preparation context changed; nothing was started")
    in
    let* account_env = resolve_account_env s ~context ~account ~command in
    let* () = match prepared with
      | Some p when not (Yojson.Safe.equal p.account_env account_env) ->
          Error (conflict "Launch preparation environment changed; nothing was started")
      | Some _ | None -> Ok ()
    in
    let* name =
      if s.exact then
        let* listed = E.list () in
        if List.exists (fun i -> G7b_py.eq (G7b_py.get_or_null i "name") (`String s.base)) listed then
          Error (conflict G7b_launch.name_taken)
        else Ok s.base
      else unique_name s.base s.keep
    in
    let notice = ref s.notice and vibe = ref s.vibe in
    let apply_prepared (ready : G7b_launch.prepared) =
      Option.iter (fun value -> notice := value) ready.notice;
      Option.iter (fun hooks -> vibe := Some {
        G7b_launch.vibe_command = ready.command; hooks = hooks.G7b_launch.id;
      }) ready.hooks;
      Some ready.command
    in
    let* command = match prepared, command with
      | Some { ready = Some ready; _ }, _ -> Ok (apply_prepared ready)
      | Some { ready = None; _ }, _ -> Ok command
      | None, Some command when command <> "" ->
          Result.map apply_prepared
            (E.prepare_launch ~known_agent:known ~command ~cwd:s.cwd context ~fresh:s.fresh)
      | None, (Some _ | None) -> Ok command
    in
    let nonce = match s.nonce with Some n when n <> "" -> n | Some _ | None -> E.new_nonce () in
    let* command =
      match command with
      | Some command when command <> "" ->
          Result.map Option.some (E.activate_launch ~known_agent:known ~command ~nonce ~cwd:s.cwd ~account_env)
      | Some _ | None -> Ok command
    in
    let reach_env = E.mesh_reach_env () in
    let* command, startup_env =
      match command with
      | Some c when c <> "" -> (
          let command = match context with Some ctx -> E.profile_command c ctx known | None -> E.with_account c account_env in
          Result.map
            (fun (line, env) -> (Some line, List.map (fun (key, value) -> (key, `String value)) env))
            (G7b_launch.startup_command ~env_slots:(32 - 2 - List.length reach_env) command s.startup_arguments))
      | Some _ | None -> Ok (command, [])
    in
    let* () =
      match s.account_revision with
      | Some revision ->
          Result.map ignore (E.profile_launch_context ~account ~known_agent:known ~revision:(Some revision))
      | None -> Ok ()
    in
    let* () =
      match managed_profile with
      | Some mp ->
          let* again = E.managed_launch_context mp in
          let same = match context with Some c -> E.same_context again c | None -> false in
          if same then Ok () else Error (conflict managed_refused)
      | None -> Ok ()
    in
    let* () =
      match s.default_context_revision with
      | Some revision -> E.validate_default_restore ~known_agent:known ~revision
      | None -> Ok ()
    in
    let env =
      `Assoc
        ([ ("MESH_SESSION", `String name); ("MESH_SESSION_TOKEN", `String (E.issue_token name nonce)) ]
        @ reach_env @ startup_env)
    in
    let opt = function Some v -> `String v | None -> `Null in
    let meta =
      [ ("agent", opt s.agent); ("known_agent", opt known); ("nonce", `String nonce) ]
      @ (match s.startup_arguments with
        | [] -> []
        | args -> [ ("startup_arguments_digest", `String (Startup_arguments.digest args)) ])
      @ (match !notice with Some n when n <> "" -> [ ("notice", `String n) ] | Some _ | None -> [])
      @ (if G7b_py.truthy account_env then [ ("account", opt account) ] else [])
      @ (match (context, s.default_context_revision) with
        | Some c, _ -> [ ("account_context_revision", `String (E.context_revision c)) ]
        | None, Some r -> [ ("account_context_revision", `String r) ]
        | None, None -> [])
      @
      match !vibe with
      | Some { hooks = Some h; _ } when h <> "" -> [ ("vibe_hooks", `String h) ]
      | Some _ | None -> []
    in
    let* () =
      match s.standby_phase with
      | None -> Ok ()
      | Some phase ->
          if Option.is_some s.conversation then Error (Crash "ValueError: standby must not claim a conversation")
          else
            let* () = G7b_launch.check_active s.standby_phase in
            G7b_launch.Phase.set_effect_started phase true;
            Ok ()
    in
    let request =
      `Assoc
        ([
          ("op", `String "new"); ("name", `String name); ("cwd", `String s.cwd); ("command", opt command);
          ("env", env); ("meta", `Assoc meta);
        ] @ if include_created then [ ("include_created", `Bool true) ] else [])
    in
    match send_launch request s.conversation with
    | Ok reply -> Ok (name, if include_created then created_receipt name reply else None)
    | Error (Http { cls = Host_not_reached; _ } as e) ->
        Option.iter (fun p -> G7b_launch.Phase.set_effect_started p false) s.standby_phase;
        Error e
    | Error e -> Error e

  let new_session ?extra start =
    Result.map fst (new_session_with_identity ?extra ~include_created:false start)
end

module type KILL_ENV = sig
  val observe_names : json list -> unit G7b_error.r
  val close_conversation : string -> json -> unit G7b_error.r
  val forget_killed : string -> json -> unit G7b_error.r
  val organize_apply : json -> json -> json G7b_error.r
  val organize_clean : json -> json
  val rename_folder : json -> json -> unit G7b_error.r
  val with_organisation_lock : (unit -> 'a G7b_error.r) -> 'a G7b_error.r
end

module Make_routes (H : G7b_host.HOST) (K : KILL_ENV) = struct
  let kill ~name ~body =
    if not (G7b_body.valid_name name) then Error (http Bad_request)
    else
      let created_required = bad_request "created required" in
      let* body = G7b_body.read body in
      let* created =
        match G7b_body.decode body with
        | Error _ -> Error created_required
        | Ok body -> (
            let created = match body with `Assoc _ -> G7b_py.get_or_null body "created" | _ -> `Null in
            match created with
            | (`Int _ | `Intlit _ | `Float _) when G7b_py.finite_number created -> Ok created
            | `Int _ | `Intlit _ | `Float _ | `Null | `Bool _ | `String _ | `List _ | `Assoc _ -> Error created_required)
      in
      let* listed = H.list () in
      guard @@ fun () ->
      let previous =
        List.exists
          (fun s ->
            G7b_py.eq (G7b_py.get_or_null s "name") (`String name) && G7b_py.eq (G7b_py.get_or_null s "created") created)
          listed
      in
      if not previous then Error (conflict "Session replaced or missing")
      else
        let* () = K.observe_names listed in
        let* killed =
          match H.host (G7b_host.op "kill_if" [ ("name", `String name); ("created", created) ]) with
          | Error (Http { status = Bad_request; _ }) -> Error (unavailable "ptyhost does not support conditional stop")
          | other -> other
        in
        if G7b_py.eq killed (`Assoc [ ("ok", `Bool false) ]) then
          Error (conflict "Session replaced or stop already requested")
        else if not (G7b_py.ok_true killed) then Error (unavailable "Invalid ptyhost reply")
        else
          let closed = K.close_conversation name created in
          let* () = K.forget_killed name created in
          let* () = closed in
          Ok (G7b_body.json (`Assoc [ ("ok", `Bool true) ]))

  let organize ~body =
    let* body = G7b_body.json_object body in
    K.with_organisation_lock @@ fun () ->
    let* live = H.host (G7b_host.op "list" []) in
    let* result = K.organize_apply body live in
    let* result =
      if G7b_py.eq (G7b_py.get_or_null body "op") (`String "folder-rename") then
        let old_ = K.organize_clean (G7b_py.get_or_null body "old")
        and new_ = K.organize_clean (G7b_py.get_or_null body "new") in
        match K.rename_folder old_ new_ with
        | Ok () -> (
            match result with
            | `Assoc l ->
                Ok (`Assoc (List.remove_assoc "folder_rename" l @ [ ("folder_rename", `Assoc [ ("old", old_); ("new", new_) ]) ]))
            | other -> Error (Crash ("TypeError: not a dict: " ^ Yojson.Safe.to_string other)))
        | Error (Os_error _) -> (
            match
              K.organize_apply
                (`Assoc [ ("op", `String "folder-rename"); ("old", new_); ("new", old_) ])
                live
            with
            | Ok _ -> Error (unavailable "Rename cancelled: the recovery snapshot could not be updated")
            | Error (Os_error _ | Http { status = Bad_request; _ }) ->
                Error (http ~text:"Rename interrupted: check the organization and the recovery" Internal_server_error)
            | Error e -> Error e)
        | Error e -> Error e
      else Ok result
    in
    Ok (G7b_body.json result)
end
