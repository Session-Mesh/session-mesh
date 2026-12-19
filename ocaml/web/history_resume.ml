(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module A = Mesh_history_state.Agent
module H = Front_history
open G7b_error

module type LAUNCH = sig
  val new_session : G7b_launch.start -> string G7b_error.r

  val resume_command :
    agent:A.t -> sid:H.Sid.t -> string G7b_error.r

  val pi_transcript : sid:H.Sid.t -> root:string option -> string option
  val restore_label : name:string -> agent:A.t -> sid:H.Sid.t -> unit
end

type location = Mesh_session of string | External_terminal
type live = { location : location; host : string option; guessed : bool }
type lock = { locked : 'a. (unit -> 'a) -> 'a }

type context = {
  history : H.t;
  accounts : History_accounts.t;
  holds : Conversation_holds.t;
  live_where : A.t -> H.Sid.t -> live option;
  restore_lock : lock;
  organisation_lock : lock;
  profile_context :
    account:string ->
    agent:string ->
    (G5_aliases.Launch_context.t option, G5_aliases.refusal) result;
  home : string;
  is_dir : string -> bool;
  grace : float;
  call_later : float -> (unit -> unit) -> unit;
  log : string -> unit;
}

let account_unknown = "Unknown account alias (accounts.json on the runner)"

let not_resumable_here = function
  | A.Gemini ->
      "Mesh starts Gemini in a private home of its own: a conversation of \
       your own ~/.gemini cannot be resumed here, only with the command on \
       the card"
  | A.Agy ->
      "Antigravity does not record this conversation's folder: resume it \
       from its folder with the command on the card"
  | A.Claude | A.Codex | A.Pi | A.Opencode | A.Copilot | A.Vibe -> ""

(* [repr(str)] for the ASCII and printable text a variable holds *)
let py_repr s =
  let quote = if String.contains s '\'' && not (String.contains s '"') then '"' else '\'' in
  let b = Buffer.create (String.length s + 2) in
  Buffer.add_char b quote;
  String.iter
    (fun c ->
      match c with
      | '\\' -> Buffer.add_string b "\\\\"
      | '\n' -> Buffer.add_string b "\\n"
      | '\r' -> Buffer.add_string b "\\r"
      | '\t' -> Buffer.add_string b "\\t"
      | c when c = quote -> Buffer.add_char b '\\'; Buffer.add_char b c
      | c when Char.code c < 32 || Char.code c = 127 ->
          Buffer.add_string b (Printf.sprintf "\\x%02x" (Char.code c))
      | c -> Buffer.add_char b c)
    s;
  Buffer.add_char b quote;
  Buffer.contents b

(* ---------------------------------------------------------------- grace *)

let grace_of_env raw =
  let default = 20. and low = 1. and high = 60. in
  match raw with
  | None -> (default, None)
  | Some r when String.trim r = "" -> (default, None)
  | Some r ->
      let t = String.trim r in
      let value =
        if String.exists (fun c -> c = 'x' || c = 'X') t then Float.nan
        else Option.value (float_of_string_opt t) ~default:Float.nan
      in
      if Float.is_finite value && low <= value && value <= high then
        (value, None)
      else
        ( default,
          Some
            (Printf.sprintf
               "MESH_HISTORY_RESUME_GRACE=%s ignored: expected a number of \
                seconds from %g to %g; using %g"
               (py_repr r) low high default) )

(* ---------------------------------------------------------------- body *)

(* [str(body.get(key))] when it can name a conversation: a string, or an
   integer whose digits do (the other values print with a character the id
   pattern refuses) *)
let printed = function
  | `String s -> Some s
  | `Int n -> Some (string_of_int n)
  | `Intlit s -> Some s
  | `Null | `Bool _ | `Float _ | `List _ | `Assoc _ -> None

let field body key = Option.value (List.assoc_opt key body) ~default:`Null

(* [Path(cwd).name] *)
let path_name cwd =
  match
    List.rev
      (List.filter (fun c -> c <> "" && c <> ".") (String.split_on_char '/' cwd))
  with
  | last :: _ -> last
  | [] -> ""

let conflict text = Error (G7b_error.conflict text)

let of_reply (r : Json_api.reply) =
  match r.status with
  | 404 -> Error (G7b_error.http ~text:r.body Not_found)
  | _ -> Error (G7b_error.unavailable r.body)

(* ---------------------------------------------------------------- accounts *)

let helper_fetch ~mgr ~clock ~command ~env ~conf_dir ~backend ~account
    ~expected_revision =
  match command with
  | None -> G5_aliases.Unavailable (Some "helper-unavailable")
  | Some executable -> (
      match
        Helper_process.run ~mgr ~clock ~env ~executable
          ~args:
            ([
               "accounts";
               "launch-context";
               Filename.concat conf_dir "accounts.json";
               backend;
               account;
             ]
            @ Option.to_list expected_revision)
          ~stdin:None ~timeout:10. Helper_process.Whole
      with
      | Helper_process.No_answer -> G5_aliases.Unavailable (Some "helper-unavailable")
      | Helper_process.Exited { code; output } -> (
          match G5_json.decode output with
          | Some (`Assoc fields) when code = 0 ->
              G5_aliases.Answered
                (Option.value (List.assoc_opt "context" fields) ~default:`Null)
          | Some (`Assoc fields) ->
              G5_aliases.Unavailable
                (match List.assoc_opt "code" fields with
                | Some (`String s) -> Some s
                | _ -> None)
          | Some _ | None -> G5_aliases.Unavailable None))

let profile_context ~accounts ~fetch ~account ~agent =
  G5_aliases.profile_launch_context
    ~native:(History_accounts.native_profile_mode accounts)
    ~account:(Some account) ~agent ~expected_revision:None ~fetch

module Make (L : LAUNCH) = struct
  let sync_roots c =
    ignore
      (H.call c.history
         (H.Set_account_roots (History_accounts.roots c.accounts))
        : bool)

  let launch_failed_uncertain = function
    | Http { cls = Creation_uncertain; _ } | Cancelled -> true
    | Http
        {
          cls =
            ( Plain | Host_not_reached | Host_bad_reply
            | Gemini_settings_refused | Released_stale_interrupt | Json_refusal );
          _;
        }
    | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _
    | Switch_undone _ | Recovery_failed _ | Target_start_unconfirmed _
    | Fence_recovery_required _ | Account_context_changed ->
        false

  (* [_resume_history] *)
  let resume_history c ~agent ~sid ~account =
    let ( let* ) = G7b_error.( let* ) in
    let name = A.to_string agent in
    let live = c.live_where agent sid in
    let* live_name =
      match live with
      | Some { guessed = true; host; _ } ->
          conflict
            (Printf.sprintf
               "%s may still be running in %s: its conversation id is only a \
                guess, check that terminal first"
               name
               (match host with Some h when h <> "" -> h | _ -> "the mesh"))
      | Some { location = Mesh_session id; _ } -> Ok (Some id)
      | Some { location = External_terminal; host; _ } ->
          conflict
            (Printf.sprintf
               "This conversation is running in %s: use \xe2\x80\x9cRestart\xe2\x80\x9d on that terminal"
               (Option.value host ~default:"None"))
      | None -> Ok None
    in
    match live_name with
    | Some id -> Ok id
    | None ->
        let* context =
          match account with
          | None -> Ok None
          | Some account -> (
              if not (List.mem agent [ A.Claude; A.Codex; A.Pi ]) then
                Error
                  (G7b_error.bad_request
                     "An account applies to Claude, Codex and Pi \
                      conversations only")
              else
                match c.profile_context ~account ~agent:name with
                | Error { G5_aliases.status = 409; text } -> conflict text
                | Error { G5_aliases.text; _ } ->
                    Error (G7b_error.bad_request text)
                | Ok None -> conflict "Account profiles are not enabled; resume refused"
                | Ok (Some context) -> Ok (Some (account, context)))
        in
        let root role context =
          Option.map
            (fun f -> (f : G5_ids.Folder.t :> string))
            (List.assoc_opt role context.G5_aliases.Launch_context.roots)
        in
        let bound =
          Option.map
            (fun (account, (ctx : G5_aliases.Launch_context.t)) ->
              (account, (ctx.context_revision :> string)))
            context
        in
        let* cwd =
          match context with
          | Some (_, ctx) when agent = A.Claude || agent = A.Codex -> (
              (* the transcript of that account's folder says where the
                 conversation ran; the index need not know it *)
              match root "config" ctx with
              | None ->
                  conflict
                    "The conversation is not in this account's folder; \
                     resume refused"
              | Some folder -> (
                  match H.call c.history (H.Account_detail (agent, sid, folder)) with
                  | None ->
                      conflict
                        "The conversation is not in this account's folder; \
                         resume refused"
                  | Some (cwd, _) -> Ok (if cwd = "" then c.home else cwd)))
          | Some _ | None -> (
              match History_routes.detail_or_refusal c.history agent sid with
              | Error reply -> of_reply reply
              | Ok detail ->
                  let flag k = List.assoc_opt k detail in
                  if
                    match flag "resumable" with
                    | Some (`Bool true) -> false
                    | Some (`Bool false) | Some `Null | None -> true
                    | Some _ -> false
                  then conflict (not_resumable_here agent)
                  else
                    Ok
                      (match flag "cwd" with
                      | Some (`String s) when s <> "" -> s
                      | _ -> c.home))
        in
        let* () =
          if c.is_dir cwd then Ok ()
          else
            Error
              (G7b_error.bad_request
                 (Printf.sprintf "The session folder no longer exists: %s" cwd))
        in
        let start ~base ~command ~agent_field ~known =
          {
            (G7b_launch.start ~base ~cwd) with
            command = Some command;
            agent = agent_field;
            known_agent = Some known;
            conversation = Some (name, H.Sid.to_string sid, "launch:history");
            account = Option.map fst bound;
            account_revision = Option.map snd bound;
          }
        in
        let* started =
          if agent = A.Pi then
            (* Pi creates a new transcript for a missing --session path:
               resolve the exact existing UUID first, never pass an unchecked
               pin as a filename *)
            match
              L.pi_transcript ~sid
                ~root:(Option.bind context (fun (_, ctx) -> root "history" ctx))
            with
            | None ->
                Error
                  (G7b_error.http ~text:"Pi transcript missing or ambiguous"
                     Not_found)
            | Some path ->
                L.new_session
                  (start
                     ~base:(path_name cwd ^ "-pi")
                     ~command:(Launch_shlex.join [ "pi"; "--session"; path ])
                     ~agent_field:None ~known:"pi")
          else
            let* command = L.resume_command ~agent ~sid in
            L.new_session
              (start
                 ~base:(path_name cwd ^ "-" ^ name)
                 ~command ~agent_field:(Some name) ~known:name)
        in
        (try L.restore_label ~name:started ~agent ~sid
         with (Failure _ | Sys_error _ | Unix.Unix_error _ | Invalid_argument _) as e ->
           (* a cancellation is not caught: the claim is released and the
              conversation remembered by the handler of the whole resume *)
           c.log
             (Printf.sprintf "history resume: label of %s not restored: %s"
                started (Printexc.to_string e)));
        Ok started

  let resume c text =
    let ( let* ) = G7b_error.( let* ) in
    let* body = G7b_body.json_object text in
    let fields = match body with `Assoc l -> l | _ -> [] in
    let* agent, sid =
      match
        ( (match field fields "agent" with
          | `String s -> A.of_string s
          | _ -> None),
          Option.bind (printed (field fields "id")) H.Sid.of_string )
      with
      | Some agent, Some sid -> Ok (agent, sid)
      | None, _ | _, None -> Error (G7b_error.http Bad_request)
    in
    (* as /api/new: absent or null is the default account, else an alias id *)
    let* account =
      match field fields "account" with
      | `Null -> Ok None
      | `String s
        when String.length s >= 1 && String.length s <= 32
             && G5_ids.Account_id.of_string s <> None ->
          Ok (Some s)
      | _ -> Error (G7b_error.bad_request account_unknown)
    in
    let key_agent = A.to_string agent and key_sid = H.Sid.to_string sid in
    if not (Conversation_holds.begin_resume c.holds ~agent:key_agent ~sid:key_sid)
    then conflict "Resume already in progress"
    else
      let release () =
        Conversation_holds.end_resume c.holds ~agent:key_agent ~sid:key_sid
      in
      let outcome =
        match
          sync_roots c;
          c.restore_lock.locked (fun () ->
              (* the order a restore takes them in: no restore in flight *)
              if List.mem key_sid (Conversation_holds.recent c.holds) then
                conflict
                  "This conversation was just restored: nothing was started"
              else
                c.organisation_lock.locked (fun () ->
                    resume_history c ~agent ~sid ~account))
        with
        | r -> r
        | exception e ->
            release ();
            (* the agent may still start: hold the conversation *)
            (match e with
            | Eio.Cancel.Cancelled _ ->
                Conversation_holds.remember c.holds [ key_sid ]
            | _ -> ());
            raise e
      in
      match outcome with
      | Error e ->
          release ();
          if launch_failed_uncertain e then
            Conversation_holds.remember c.holds [ key_sid ];
          Error e
      | Ok name ->
          (* the new agent shows up as live only once it has opened its
             transcript: hold the conversation as long as a restore does *)
          Conversation_holds.remember c.holds [ key_sid ];
          c.call_later c.grace release;
          Ok (G7b_body.json (`Assoc [ ("id", `String name) ]))

  let respond (outcome : G7b_body.reply G7b_error.r) =
    match outcome with
    | Ok { G7b_body.status; body; no_store = _ } ->
        Json_api.respond (Json_api.json_response status (Py_json.dumps body))
    | Error (Http h) -> Json_api.respond (Json_api.text (code h.status) (text_of h))
    | Error
        ( ( Cancelled | Crash _ | Os_error _ | Whole_session_only _
          | Accounts_unavailable _ | Switch_undone _ | Recovery_failed _
          | Target_start_unconfirmed _ | Fence_recovery_required _
          | Account_context_changed ) as failure ) ->
        prerr_endline
          ("mesh-web: history resume failed: " ^ G7b_error.message failure);
        raise (Failure "history resume")

  let handler c (_ : Auth.owner Auth.request) (ctx : Route_handler.context) =
    match Json_api.read_body ~cap:G7b_body.body_max ctx.body with
    | Error `Unreadable -> Json_api.unreadable
    | Ok body -> (
        match respond (resume c body.Json_api.bytes) with
        | action -> action
        | exception Failure _ ->
            Json_api.respond
              (Json_api.error ~request:ctx.request Json_api.Internal_server_error))

  let routes c =
    [ Route_handler.Native (Route_registry.post_api_history_resume, handler c) ]
  let build ~live_where ~restore_lock ~organisation_lock ~holds ~sw ~env
      ~(config : Front_env.t) ~install_dir ~history ~accounts =
    let mgr = Eio.Stdenv.process_mgr env and clock = Eio.Stdenv.clock env in
    let getenv = Sys.getenv_opt in
    let home =
      match getenv "HOME" with
      | Some h -> h
      | None -> (Unix.getpwuid (Unix.getuid ())).pw_dir
    in
    let command =
      match
        Mesh_work_api.helper_command
          { Mesh_work_api.getenv; home; install_dir }
          "mesh-platform"
      with
      | Ok found -> found
      | Error `Not_absolute -> None
    in
    let fetch =
      helper_fetch ~mgr ~clock ~command
        ~env:(Mesh_work_api.child_env ~getenv)
        ~conf_dir:config.conf_dir
    in
    let grace, message = grace_of_env (getenv "MESH_HISTORY_RESUME_GRACE") in
    Option.iter print_endline message;
    routes
      {
        history = History_web.history history;
        accounts;
        holds;
        live_where;
        restore_lock;
        organisation_lock;
        profile_context = profile_context ~accounts ~fetch;
        home;
        is_dir = (fun p -> try Sys.is_directory p with Sys_error _ -> false);
        grace;
        call_later =
          (fun delay f ->
            Eio.Fiber.fork_daemon ~sw (fun () ->
                Eio.Time.sleep clock delay;
                f ();
                `Stop_daemon));
        log = prerr_endline;
      }
end

