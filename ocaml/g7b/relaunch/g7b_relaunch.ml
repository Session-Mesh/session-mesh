(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

module Stopped = struct
  type t = { created : json }
end

module Retired = struct
  type t = { name : string; created : json }
end

module Source_gone = struct
  type t = unit
end

module Standby = struct
  type t = { item : json; nonce : string }
end

type saved
type acquired

module Fence = struct
  type 'state t = { name : json; mutable created : json; creation_receipt : string; fence_id : string }

  let to_json f : json =
    `Assoc
      [
        ("name", f.name); ("created", f.created); ("creation_receipt", `String f.creation_receipt);
        ("fence_id", `String f.fence_id);
      ]

  let fence_id f = f.fence_id
  let acquired (f : saved t) : acquired t = { f with created = f.created }
end

module Forgettable = struct
  type t = Released | Never_acquired
end

module Stop_state = struct
  type t = { mutable started : bool; mutable refused : bool }

  let stop_started s = s.started
  let stop_refused s = s.refused
end

type switch_outcome = {
  phase : string;
  id : string option;
  target_copy_remains : bool;
  target_copy_uncertain : bool;
}

let outcome_json o : json =
  `Assoc
    ((("switch_phase", `String o.phase) :: (match o.id with Some i -> [ ("id", `String i) ] | None -> []))
    @ [
        ("target_copy_remains", `Bool o.target_copy_remains);
        ("target_copy_uncertain", `Bool o.target_copy_uncertain);
      ])

module type ENV = sig
  include G7b_host.HOST
  include G7b_host.CLOCK

  type context

  val context_env : context -> json
  val context_revision : context -> string
  val context_id : context -> string
  val is_home_directory : string -> bool
  val native_profile_mode : unit -> bool
  val new_nonce : unit -> string
  val new_fence_id : unit -> string

  val restart_profile_context :
    source:json -> account:string option -> known_agent:string -> switch:bool -> context option G7b_error.r

  val profile_launch_context : account:string option -> known_agent:string -> revision:string -> unit G7b_error.r
  val account_environment : string option -> string -> json G7b_error.r
  val switch_root_identity : context -> json G7b_error.r
  val switch_profile_context : id:string -> known_agent:string -> revision:string -> unit G7b_error.r
  val default_context_revision : known_agent:string -> json -> (string, [ `Unbound ]) result

  val prepared_launch :
    known_agent:string ->
    command:string ->
    cwd:string ->
    context option ->
    (string * string option * G7b_launch.vibe option) G7b_error.r

  val claude_launch_command : command:string -> nonce:json -> cwd:string -> account_env:json -> string G7b_error.r
  val claude_clear_socket : nonce:json -> unit G7b_error.r
  val profile_command : string -> context -> string -> string
  val with_account : string -> json -> string
  val arrangement_of : string -> json -> json option G7b_error.r
  val organize_carry : source:string * json -> target:string * json -> json option -> unit G7b_error.r
  val new_session : G7b_launch.start -> string G7b_error.r
  val save_fence : request_id:string -> json -> unit G7b_error.r
  val forget_fence : request_id:string -> unit
  val log : string -> unit
end

type legacy_switch = { target : string option; carry : unit -> unit G7b_error.r }

type native_carry =
  | Carry of (unit -> unit G7b_error.r)
  | Carry_fenced of (acquired Fence.t -> (json * json) G7b_error.r)

type 'context native_switch = {
  target : string option;
  carry : native_carry;
  source_context : 'context;
  target_context : 'context;
  request_id : string;
  operator : bool;
}

type 'context switch = Legacy of legacy_switch | Native of 'context native_switch

(* ---- pure parts ---- *)

let capabilities source =
  match source with
  | `Assoc _ -> ( match G7b_py.get source "pty_capabilities" with Some (`List l) -> Some l | Some _ | None -> None)
  | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `List _ -> None

let has cap l = List.exists (G7b_py.eq (`String cap)) l

let relaunches_in_place source =
  match capabilities source with Some l -> has "agent_relaunch_v1" l | None -> false

let relaunches_bound_in_place source =
  match capabilities source with
  | Some l -> has "agent_relaunch_v1" l && has "agent_relaunch_bound_v1" l
  | None -> false

let not_seen =
  "ptyhost cannot tell what holds the terminal of session {name}: nothing was stopped. Quit the agent there, \
   then resume the conversation"

let stop_refusals =
  [
    ("agent_stop_uncertain", "The agent may have received a stop signal. Check the session before retrying");
    ("process_scan_failed", not_seen); ("no_terminal", not_seen);
    ( "no_job_control",
      "The shell of session {name} runs the agent without job control: it cannot be stopped alone, and nothing \
       was stopped. Quit the agent there, then resume the conversation" );
    ( "unsupported_foreground",
      "Another program holds the terminal of session {name}: nothing was stopped. Quit it, or bring the agent \
       back to the foreground, then ask again" );
    ( "agent_not_foreground",
      "The agent of session {name} does not hold its terminal (it runs in the background, or beside another \
       agent): nothing was stopped. Bring it to the foreground, then ask again" );
  ]

let replace_all ~sub ~by s =
  let ls = String.length sub in
  let b = Buffer.create (String.length s) in
  let i = ref 0 in
  while !i < String.length s do
    if !i + ls <= String.length s && String.sub s !i ls = sub then (
      Buffer.add_string b by;
      i := !i + ls)
    else (
      Buffer.add_char b s.[!i];
      incr i)
  done;
  Buffer.contents b

let stop_refusal_text reason ~name =
  Option.map (replace_all ~sub:"{name}" ~by:name) (List.assoc_opt reason stop_refusals)

let whole_session_reasons = [ "no_shell" ]

let before_signal =
  [
    "process_scan_failed"; "no_terminal"; "no_shell"; "no_job_control"; "unsupported_foreground";
    "agent_not_foreground"; "agent_changed"; "agent_starting"; "input_pending";
  ]

let not_started_again name =
  unavailable (Printf.sprintf "Conversation stopped; its agent could not be started again in session %s" name)

(* [re.fullmatch(r"[a-z_]{1,40}", reason)], else "refused" *)
let safe_reason = function
  | Some (`String r)
    when String.length r >= 1
         && String.length r <= 40
         && String.for_all (fun c -> (c >= 'a' && c <= 'z') || c = '_') r ->
      r
  | Some _ | None -> "refused"

let str_field j k = match G7b_py.get j k with Some (`String s) -> s | Some _ | None -> raise (G7b_py.Crash k)

(* [re.fullmatch(r"[1-9][0-9]{0,18}", s) and int(s) <= 2**63 - 1] *)
let valid_incarnation s =
  let n = String.length s in
  n >= 1
  && n <= 19
  && s.[0] >= '1'
  && s.[0] <= '9'
  && String.for_all (fun c -> c >= '0' && c <= '9') s
  && (n < 19 || String.compare s "9223372036854775807" <= 0)

let is_int = function
  | `Int _ | `Intlit _ -> true
  | `Bool _ | `Float _ | `Null | `String _ | `List _ | `Assoc _ -> false

let positive_int = function
  | `Int i -> i > 0
  | `Intlit s -> String.length s > 0 && s.[0] <> '-'
  | `Bool _ | `Float _ | `Null | `String _ | `List _ | `Assoc _ -> false

module Make (E : ENV) = struct
  let host_op name fields = E.host (G7b_host.op name fields)

  (* ---- stop and start in place ---- *)

  let incarnation_moved_on source =
    match host_op "list" [] with
    | Error (Http _) -> Ok false
    | Error e -> Error e
    | Ok listed ->
        guard (fun () ->
            let items = if G7b_py.truthy listed then G7b_py.list_items listed else [] in
            Ok
              (List.exists
                 (fun item ->
                   G7b_py.is_dict item
                   && G7b_py.eq (G7b_py.get_or_null item "name") (G7b_py.item source "name")
                   && G7b_py.eq (G7b_py.get_or_null item "pid") (G7b_py.get_or_null source "pid")
                   && not (G7b_py.eq (G7b_py.get_or_null item "created") (G7b_py.item source "created")))
                 items))

  let stop_agent ?phase ?settings_binding ?fence ~source ~known_agent () =
    guard @@ fun () ->
    let name = G7b_py.item source "name" in
    let created = G7b_py.item source "created" in
    let previous_effect = Option.map G7b_launch.Phase.effect_started phase in
    let previous_stop = Option.map (fun (_, (s : Stop_state.t)) -> s.started) fence in
    let message =
      [ ("op", `String "stop_agent_if"); ("name", name); ("created", created); ("agent", `String known_agent) ]
      @ (match fence with Some (f, _) -> [ ("fence_id", `String f.Fence.fence_id) ] | None -> [])
      @ match settings_binding with Some (`Assoc l) -> l | Some _ | None -> []
    in
    (* dict.update keeps the position of a key already there *)
    let message =
      List.fold_left
        (fun acc (k, v) -> if List.mem_assoc k acc then List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) acc else acc @ [ (k, v) ])
        [] message
    in
    Option.iter (fun (_, (s : Stop_state.t)) -> s.started <- true) fence;
    let restore () =
      (match (phase, previous_effect) with
      | Some p, Some v -> G7b_launch.Phase.set_effect_started p v
      | (Some _ | None), _ -> ());
      match (fence, previous_stop) with Some (_, s), Some v -> s.Stop_state.started <- v | (Some _ | None), _ -> ()
    in
    let* () = G7b_launch.check_active phase in
    Option.iter (fun p -> G7b_launch.Phase.set_effect_started p true) phase;
    match E.host ~timeout:15. (`Assoc message) with
    | Error (Http { cls = Host_not_reached; _ } as e) ->
        restore ();
        Error e
    | Error e when is_service_unavailable e -> (
        match incarnation_moved_on source with
        | Ok true -> Error (not_started_again (str_field source "name"))
        | Ok false -> Error e
        | Error e' -> Error e')
    | Error e -> Error e
    | Ok stopped -> (
        let dict = G7b_py.is_dict stopped in
        let ok = if dict then G7b_py.get_or_null stopped "ok" else `Null in
        if dict && G7b_py.is_true ok && G7b_py.finite_number (G7b_py.get_or_null stopped "created") then (
          let created = G7b_py.get_or_null stopped "created" in
          Option.iter (fun (f, _) -> f.Fence.created <- created) fence;
          Ok { Stopped.created })
        else
          let reason = safe_reason (if dict then G7b_py.get stopped "reason" else None) in
          let refused_first = dict && G7b_py.is_false ok && List.mem reason before_signal in
          (match (phase, previous_effect) with
          | Some p, Some v when refused_first -> G7b_launch.Phase.set_effect_started p v
          | (Some _ | None), _ -> ());
          (match fence with Some (_, s) when refused_first -> s.Stop_state.refused <- true | Some _ | None -> ());
          let name = str_field source "name" in
          if
            List.mem reason [ "agent_stop_uncertain"; "agent_still_running"; "stale_incarnation" ]
            || (Option.is_some fence && not (List.mem reason before_signal))
          then Error (unavailable "Agent stop outcome uncertain; inspect the session before resuming")
          else if List.mem reason whole_session_reasons then Error (Whole_session_only reason)
          else
            match stop_refusal_text reason ~name with
            | Some text -> Error (conflict text)
            | None -> Error (conflict (Printf.sprintf "The agent was not stopped (%s): nothing was started" reason)))

  let start_in_place ?phase ?context ?expected_identity ?(validate_default_target = false) ?(pin_cwd = false) ?fence
      ~source (stopped : Stopped.t) ~cwd ~command ~agent ~known_agent ~notice ~vibe ~account ~account_env () =
    guard @@ fun () ->
    let* () = G7b_launch.check_active phase in
    let nonce = G7b_py.get_or_null (G7b_py.meta source) "nonce" in
    let* command =
      if known_agent = "claude" then
        let* () = E.claude_clear_socket ~nonce in
        E.claude_launch_command ~command ~nonce ~cwd ~account_env
      else Ok command
    in
    let* () =
      match (expected_identity, context) with
      | None, _ -> Ok ()
      | Some _, None -> Error (Crash "TypeError: 'NoneType' object is not subscriptable")
      | Some expected, Some context -> (
          let checked =
            let* () =
              if E.context_id context = G7b_launch.default_account && not validate_default_target then
                match E.default_context_revision ~known_agent (E.context_env context) with
                | Error `Unbound -> Error Account_context_changed
                | Ok revision ->
                    if revision <> E.context_revision context then Error Account_context_changed else Ok ()
              else
                E.switch_profile_context ~id:(E.context_id context) ~known_agent
                  ~revision:(E.context_revision context)
            in
            let* identity = E.switch_root_identity context in
            if not (G7b_py.eq identity expected) then Error Account_context_changed else Ok ()
          in
          match checked with Error (Http _) -> Error Account_context_changed | other -> other)
    in
    let some k = function Some v -> [ (k, v) ] | None -> [] in
    let meta =
      [
        ("agent", match agent with Some a -> `String a | None -> `Null); ("known_agent", `String known_agent);
      ]
      @ (if G7b_py.truthy nonce then [ ("nonce", nonce) ] else [])
      @ some "notice" (Option.bind notice (fun n -> if n = "" then None else Some (`String n)))
      @ (if G7b_py.truthy account_env then
           [ ("account", match account with Some a -> `String a | None -> `Null) ]
         else [])
      @ some "account_context_revision" (Option.map (fun c -> `String (E.context_revision c)) context)
      @ some "vibe_hooks"
          (Option.bind vibe (fun (v : G7b_launch.vibe) ->
               Option.bind v.hooks (fun h -> if h = "" then None else Some (`String h))))
    in
    let command =
      match context with Some c -> E.profile_command command c known_agent | None -> E.with_account command account_env
    in
    let command = if pin_cwd then Printf.sprintf "cd %s && %s" (G7b_py.shlex_quote cwd) command else command in
    let name = G7b_py.item source "name" in
    let start =
      [
        ("op", `String "start_if"); ("name", name); ("created", stopped.created); ("command", `String command);
        ("meta", `Assoc meta);
      ]
      @ match fence with Some (f : acquired Fence.t) -> [ ("fence_id", `String f.fence_id) ] | None -> []
    in
    let* () = G7b_launch.check_active phase in
    let* started = E.host (`Assoc start) in
    if G7b_py.ok_true started then Ok () else Error (not_started_again (str_field source "name"))

  (* ---- the native-switch fence ---- *)

  let release_fence (fence : acquired Fence.t) =
    let required message = Error (Fence_recovery_required { fence = Fence.to_json fence; message; outcome = None }) in
    let rec attempt n =
      if n = 0 then required "Control input did not drain"
      else
        match
          E.host (`Assoc (("op", `String "switch_input_release") :: Yojson.Safe.Util.to_assoc (Fence.to_json fence)))
        with
        | Error Cancelled -> Error Cancelled
        | Error _ -> required "Release outcome uncertain"
        | Ok reply ->
            if G7b_py.ok_true reply then Ok Forgettable.Released
            else
              let reason = if G7b_py.is_dict reply then G7b_py.get_or_null reply "reason" else `Null in
              if G7b_py.eq reason (`String "fence_mismatch") then
                required "Fence may already be released or held by another owner"
              else if not (G7b_py.eq reason (`String "control_pending")) then required "Fence release refused"
              else
                let* () = E.sleep 0.05 in
                attempt (n - 1)
    in
    attempt 100

  let forget_fence ~request_id (_ : Forgettable.t) = E.forget_fence ~request_id

  let with_outcome outcome = function
    | Error (Fence_recovery_required r) -> Error (Fence_recovery_required { r with outcome = Some (outcome_json outcome) })
    | other -> other

  let not_stopped = { phase = "not_stopped"; id = None; target_copy_remains = false; target_copy_uncertain = false }

  let fenced ~request_id ~source inner =
    guard @@ fun () ->
    let* rows = host_op "list_bound" [] in
    let name = G7b_py.item source "name" and created = G7b_py.item source "created" in
    let matches =
      match rows with
      | `List rows ->
          List.filter
            (fun row ->
              G7b_py.is_dict row
              && G7b_py.eq (G7b_py.get_or_null row "name") name
              && G7b_py.eq (G7b_py.get_or_null row "created") created)
            rows
      | `Null | `String _ | `Intlit _ | `Bool _ | `Int _ | `Float _ | `Assoc _ -> []
    in
    match matches with
    | [ row ] -> (
        match G7b_py.get_or_null row "creation_receipt" with
        | `String creation_receipt -> (
            let (fence : saved Fence.t) =
              { Fence.name; created; creation_receipt; fence_id = E.new_fence_id () }
            in
            let* () = E.save_fence ~request_id (Fence.to_json fence) in
            let state = { Stop_state.started = false; refused = false } in
            let uncertain () =
              Error
                (Fence_recovery_required
                   {
                     fence = Fence.to_json fence;
                     message = "Acquisition outcome uncertain";
                     outcome = Some (outcome_json not_stopped);
                   })
            in
            match
              E.host
                (`Assoc (("op", `String "switch_input_acquire") :: Yojson.Safe.Util.to_assoc (Fence.to_json fence)))
            with
            | Error (Http { cls = Host_not_reached; _ } as e) ->
                forget_fence ~request_id Forgettable.Never_acquired;
                Error e
            | Error Cancelled -> Error Cancelled
            | Error _ -> uncertain ()
            | Ok reply when not (G7b_py.ok_true reply) ->
                if (not (G7b_py.is_dict reply)) || not (G7b_py.is_false (G7b_py.get_or_null reply "ok")) then
                  uncertain ()
                else
                  let reason = safe_reason (G7b_py.get reply "reason") in
                  forget_fence ~request_id Forgettable.Never_acquired;
                  Error
                    (conflict (Printf.sprintf "Session input is not quiescent (%s); nothing was stopped" reason))
            | Ok _ -> (
                let fence = Fence.acquired fence in
                match inner fence state with
                | Error (Switch_undone u) ->
                    let* released =
                      with_outcome
                        {
                          phase = "source_restart_accepted";
                          id = None;
                          target_copy_remains = u.target_copy_remains;
                          target_copy_uncertain = u.target_copy_uncertain;
                        }
                        (release_fence fence)
                    in
                    forget_fence ~request_id released;
                    Error (Switch_undone u)
                | Error Cancelled -> Error Cancelled
                | Error exc ->
                    if (not state.started) || state.refused then
                      let* released = with_outcome not_stopped (release_fence fence) in
                      forget_fence ~request_id released;
                      Error exc
                    else
                      let outcome =
                        match exc with
                        | Recovery_failed r ->
                            Some
                              (outcome_json
                                 {
                                   phase = "source_recovery_unconfirmed";
                                   id = None;
                                   target_copy_remains = r.target_copy_remains;
                                   target_copy_uncertain = r.target_copy_uncertain;
                                 })
                        | Target_start_unconfirmed id ->
                            Some
                              (outcome_json
                                 {
                                   phase = "target_start_unconfirmed";
                                   id = Some id;
                                   target_copy_remains = true;
                                   target_copy_uncertain = false;
                                 })
                        | Http _ | Cancelled | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _
                        | Switch_undone _ | Fence_recovery_required _ | Account_context_changed ->
                            None
                      in
                      Error
                        (Fence_recovery_required
                           { fence = Fence.to_json fence; message = "Switch outcome requires inspection"; outcome })
                | Ok result ->
                    let* released =
                      with_outcome
                        {
                          phase = "target_start_accepted";
                          id = Some result;
                          target_copy_remains = true;
                          target_copy_uncertain = false;
                        }
                        (release_fence fence)
                    in
                    forget_fence ~request_id released;
                    Ok result))
        | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ ->
            Error (conflict "Session identity unavailable; nothing was stopped"))
    | [] | _ :: _ :: _ -> Error (conflict "Session identity unavailable; nothing was stopped")

  (* ---- organisation carried to the restarted session ---- *)

  let carry_arrangement (source : string * json) name saved created =
    let* created =
      match created with
      | Some c -> Ok (Some c)
      | None -> (
          match E.list () with
          | Error (Http _) -> Ok None
          | Error e -> Error e
          | Ok listed ->
              guard (fun () ->
                  Ok
                    (List.find_map
                       (fun s ->
                         if G7b_py.eq (G7b_py.get_or_null s "name") (`String name) then Some (G7b_py.item s "created")
                         else None)
                       listed)))
    in
    match created with
    | Some c when c <> `Null -> (
        match E.organize_carry ~source ~target:(name, c) saved with
        | Ok () -> Ok ()
        | Error (Crash _ | Os_error _ | Http _) ->
            E.log (Printf.sprintf "organisation of %s not carried to %s" (fst source) name);
            Ok ()
        | Error e -> Error e)
    | Some _ | None -> Ok ()

  (* ---- restart in place ---- *)

  let gemini_home known_agent cwd =
    if known_agent = "gemini" && E.is_home_directory cwd then Error (bad_request G7b_launch.gemini_in_home) else Ok ()

  let relaunch_in_place ?phase ?switch ?settings_guard ?settings_binding ~source ~cwd ~command ~agent
      ~known_agent ~account () =
    guard @@ fun () ->
    let* () = gemini_home known_agent cwd in
    let name = str_field source "name" in
    let created = G7b_py.item source "created" in
    let target = match switch with Some (s : legacy_switch) -> s.target | None -> account in
    let* context = E.restart_profile_context ~source ~account ~known_agent ~switch:(Option.is_some switch) in
    let* account_env =
      match context with Some c -> Ok (E.context_env c) | None -> E.account_environment target known_agent
    in
    let* source_env =
      match switch with Some _ -> E.account_environment account known_agent | None -> Ok account_env
    in
    let* command, notice, vibe = E.prepared_launch ~known_agent ~command ~cwd context in
    let* saved = E.arrangement_of name created in
    let incarnation = (name, created) in
    let* () = match settings_guard with Some g -> g () | None -> Ok () in
    let* restart_identity =
      match context with
      | None -> Ok None
      | Some c ->
          let* () =
            match account with
            | None -> Result.map ignore (E.restart_profile_context ~source ~account ~known_agent ~switch:false)
            | Some _ -> E.profile_launch_context ~account ~known_agent ~revision:(E.context_revision c)
          in
          Result.map Option.some (E.switch_root_identity c)
    in
    let* stopped =
      match stop_agent ?phase ?settings_binding ~source ~known_agent () with
      | Error e when is_service_unavailable e ->
          let* () = carry_arrangement incarnation name saved None in
          Error e
      | other -> other
    in
    let* () = carry_arrangement incarnation name saved (Some stopped.created) in
    let launch ~context ?expected_identity ?pin_cwd ~account ~account_env () =
      start_in_place ?phase ?context ?expected_identity ?pin_cwd ~source stopped ~cwd ~command
        ~agent ~known_agent ~notice ~vibe ~account ~account_env ()
    in
    let* () =
      match switch with
      | None -> Ok ()
      | Some s -> (
          match (s : legacy_switch).carry () with
          | Error (Accounts_unavailable { message; code }) ->
              E.log (Printf.sprintf "account switch of %s undone: %s" name message);
              if carry_copy_uncertain code then Error (recovery_failed ~name ~failure_code:code ~message ())
              else (
                match launch ~context:None ~account ~account_env:source_env () with
                | Error Cancelled -> Error Cancelled
                | Error _ -> Error (recovery_failed ~name ~failure_code:code ~message ())
                | Ok () -> Error (switch_undone ~name ~code ~reason:message ()))
          | other -> other)
    in
    match
      launch ~context ?expected_identity:restart_identity ~pin_cwd:(Option.is_some settings_guard) ~account:target
        ~account_env ()
    with
    | Ok () -> Ok name
    | Error Account_context_changed -> Error (not_started_again name)
    | Error Cancelled -> Error Cancelled
    | Error e -> ( match switch with Some _ -> Error (Target_start_unconfirmed name) | None -> Error e)

  (* ---- replacement by a new session ---- *)

  let wait_source_gone (retired : Retired.t) ~standby =
    let deadline = E.monotonic () +. 15. in
    let rec loop () =
      let* listed = E.list () in
      let* listed_now =
        guard (fun () ->
            Ok
              (List.exists
                 (fun item ->
                   G7b_py.eq (G7b_py.get_or_null item "name") (`String retired.name)
                   && G7b_py.eq (G7b_py.get_or_null item "created") retired.created)
                 listed))
      in
      if not listed_now then Ok ()
      else if E.monotonic () >= deadline then
        Error (unavailable ("Conversation still active; standby session waiting: " ^ standby))
      else
        let* () = E.sleep 0.05 in
        loop ()
    in
    loop ()

  let confirm_standby replacement ~nonce =
    let* listed = E.list () in
    guard @@ fun () ->
    let found =
      List.exists
        (fun item ->
          G7b_py.eq (G7b_py.get_or_null item "name") (G7b_py.item replacement "name")
          && G7b_py.eq (G7b_py.get_or_null item "created") (G7b_py.item replacement "created")
          && G7b_py.eq (G7b_py.get_or_null (G7b_py.meta item) "nonce") (`String nonce))
        listed
    in
    if found then Ok { Standby.item = replacement; nonce }
    else Error (unavailable "Prepared standby no longer belongs to this restart")

  let kill_if name created = host_op "kill_if" [ ("name", name); ("created", created) ]

  let retire_source (_ : Standby.t) ~old_name ~old_created =
    match kill_if (`String old_name) old_created with
    | Ok killed when G7b_py.exact_ack killed true -> Ok (`Retired { Retired.name = old_name; created = old_created })
    | Ok killed -> Ok (`Not_retired killed)
    | Error e -> Error e

  let start_replacement ?phase (_ : Source_gone.t) (standby : Standby.t) ~cwd ~command ~known_agent ~account_env
      ~context ~pin_cwd =
    guard @@ fun () ->
    let replacement = standby.item in
    let* () = G7b_launch.check_active phase in
    let* command =
      if known_agent = "claude" then
        E.claude_launch_command ~command
          ~nonce:(G7b_py.get_or_null (G7b_py.item replacement "meta") "nonce")
          ~cwd ~account_env
      else Ok command
    in
    let command =
      match context with Some c -> E.profile_command command c known_agent | None -> E.with_account command account_env
    in
    let command = if pin_cwd then Printf.sprintf "cd %s && %s" (G7b_py.shlex_quote cwd) command else command in
    let* _ = confirm_standby replacement ~nonce:standby.nonce in
    let* () = G7b_launch.check_active phase in
    let* started =
      host_op "start_if"
        [
          ("name", G7b_py.item replacement "name"); ("created", G7b_py.item replacement "created");
          ("command", `String command);
        ]
    in
    if G7b_py.ok_true started then Ok ()
    else
      Error
        (unavailable
           ("Conversation stopped, but a standby session is available: "
           ^ str_field replacement "name"))

  let replace_with_new_session ?phase ?switch ?settings_guard ~old_name ~old_created ~base ~cwd ~command ~agent
      ~known_agent ~account ~source () =
    guard @@ fun () ->
    let target = match switch with Some (s : legacy_switch) -> s.target | None -> account in
    let* context = E.restart_profile_context ~source ~account ~known_agent ~switch:(Option.is_some switch) in
    let* () =
      match (context, account) with
      | Some _, None -> Error (conflict "Bound default restart requires in-place relaunch support")
      | (Some _ | None), _ -> Ok ()
    in
    let* account_env =
      match context with Some c -> Ok (E.context_env c) | None -> E.account_environment target known_agent
    in
    let* source_env =
      match switch with Some _ -> E.account_environment account known_agent | None -> Ok account_env
    in
    let* command, notice, vibe = E.prepared_launch ~known_agent ~command ~cwd context in
    let standby_nonce = E.new_nonce () in
    let* () = G7b_launch.check_active phase in
    let* name =
      E.new_session
        {
          (G7b_launch.start ~base ~cwd) with
          agent;
          known_agent = Some known_agent;
          keep = 48;
          notice;
          vibe;
          nonce = Some standby_nonce;
          account = target;
          account_env = Some account_env;
          account_revision = Option.map E.context_revision context;
          standby_phase = phase;
        }
    in
    let* listed = E.list () in
    let replacement =
      List.find_opt (fun item -> G7b_py.eq (G7b_py.get_or_null item "name") (`String name)) listed
    in
    let* replacement =
      match replacement with
      | Some r when G7b_py.eq (G7b_py.get_or_null (G7b_py.meta r) "nonce") (`String standby_nonce) -> Ok r
      | Some _ | None -> Error (unavailable "ptyhost did not confirm the prepared standby")
    in
    let replacement_created = G7b_py.item replacement "created" in
    let* saved = E.arrangement_of old_name old_created in
    let* () =
      if Option.is_some context || Option.is_some settings_guard then
        let checks =
          let* () = match settings_guard with Some g -> g () | None -> Ok () in
          match context with
          | Some c -> E.profile_launch_context ~account ~known_agent ~revision:(E.context_revision c)
          | None -> Ok ()
        in
        match checks with
        | Error (Http _ as refusal) -> (
            let* _ = confirm_standby replacement ~nonce:standby_nonce in
            let uncertain =
              Printf.sprintf
                "Account profile restart refused; standby cleanup uncertain: %s (created %s); source was not \
                 stopped by this restart"
                name
                (G7b_py.to_str replacement_created)
            in
            match kill_if (`String name) replacement_created with
            | Error Cancelled -> Error Cancelled
            | Error _ -> Error (unavailable (uncertain ^ " (kill_if reply unavailable)"))
            | Ok retired when not (G7b_py.exact_ack retired true) ->
                Error (unavailable (uncertain ^ " (kill_if refused or unconfirmed)"))
            | Ok _ -> Error refusal)
        | other -> other
      else Ok ()
    in
    let* standby = confirm_standby replacement ~nonce:standby_nonce in
    let* retired = retire_source standby ~old_name ~old_created in
    let* retired =
      match retired with
      | `Retired r -> Ok r
      | `Not_retired killed ->
          let* _ = confirm_standby replacement ~nonce:standby_nonce in
          let* cleaned = kill_if (`String name) replacement_created in
          if not (G7b_py.exact_ack cleaned true) then
            Error (unavailable "Standby cleanup unconfirmed; inspect before another action")
          else if G7b_py.exact_ack killed false then (
            Option.iter (fun p -> G7b_launch.Phase.set_effect_started p false) phase;
            Error (conflict "Session replaced or stop already requested"))
          else Error (unavailable "Source stop unconfirmed; inspect before another action")
    in
    let* () = carry_arrangement (old_name, old_created) name saved (Some replacement_created) in
    let* gone = wait_source_gone retired ~standby:name in
    let* () =
      match switch with
      | None -> Ok ()
      | Some s -> (
          match (s : legacy_switch).carry () with
          | Error (Accounts_unavailable { message; code }) -> (
              E.log (Printf.sprintf "account switch of %s undone: %s" old_name message);
              if carry_copy_uncertain code then
                Error (recovery_failed ~name:old_name ~failure_code:code ~message ())
              else
                let recovery =
                  let* _ = confirm_standby replacement ~nonce:standby_nonce in
                  let* again = E.arrangement_of name replacement_created in
                  let saved = match again with Some a when G7b_py.truthy a -> Some a | Some _ | None -> saved in
                  let* cleaned = kill_if (`String name) replacement_created in
                  let* () =
                    if not (G7b_py.exact_ack cleaned true) then
                      Error (unavailable "Standby cleanup unconfirmed; inspect before another action")
                    else Ok ()
                  in
                  let* () =
                    if E.native_profile_mode () then
                      Error (conflict "Account profile context changed; restart refused")
                    else Ok ()
                  in
                  let* resumed =
                    E.new_session
                      {
                        (G7b_launch.start ~base ~cwd) with
                        command = Some command;
                        agent;
                        known_agent = Some known_agent;
                        keep = 48;
                        account;
                        account_env = Some source_env;
                        account_revision = Some "legacy";
                      }
                  in
                  let* () = carry_arrangement (name, replacement_created) resumed saved None in
                  Ok resumed
                in
                match recovery with
                | Error Cancelled -> Error Cancelled
                | Error _ -> Error (recovery_failed ~name:old_name ~failure_code:code ~message ())
                | Ok resumed -> Error (switch_undone ~name:resumed ~code ~reason:message ()))
          | other -> other)
    in
    match
      start_replacement ?phase gone standby ~cwd ~command ~known_agent ~account_env ~context
        ~pin_cwd:(Option.is_some settings_guard)
    with
    | Ok () -> Ok name
    | Error Cancelled -> Error Cancelled
    | Error e -> ( match switch with Some _ -> Error (Target_start_unconfirmed name) | None -> Error e)

  let replace_session ?phase ?switch ?settings_guard ?settings_binding ~old_name ~old_created ~base ~cwd ~command
      ~agent ~known_agent ~account ~source () =
    let* () =
      match settings_guard with
      | Some _
        when (match settings_binding with Some b -> not (G7b_py.truthy b) | None -> true)
             || not (relaunches_bound_in_place source) ->
          Error (conflict "The PTY host cannot safely bind the agent process; nothing was stopped")
      | Some _ | None -> Ok ()
    in
    let in_place =
      if List.mem known_agent G7b_launch.in_place_agents && relaunches_in_place source then
        match
          relaunch_in_place ?phase ?switch ?settings_guard ?settings_binding ~source ~cwd ~command ~agent
            ~known_agent ~account ()
        with
        | Error (Whole_session_only reason) ->
            if Option.is_some settings_guard then
              `Done (Error (conflict "The agent cannot be safely stopped alone; nothing was stopped"))
            else (
              E.log
                (Printf.sprintf "agent of %s not stopped alone (%s): replacing the session" old_name reason);
              `Replace)
        | other -> `Done other
      else `Replace
    in
    match in_place with
    | `Done r -> r
    | `Replace ->
        replace_with_new_session ?phase ?switch ?settings_guard ~old_name ~old_created ~base ~cwd ~command ~agent
          ~known_agent ~account ~source ()

  (* ---- the foreground agent's process identity ---- *)

  let foreground_process_identity ~source agent =
    guard @@ fun () ->
    let pid = if G7b_py.is_dict agent then G7b_py.get_or_null agent "pid" else `Null in
    let unavailable_agent = conflict "The requesting foreground agent is unavailable; nothing was stopped" in
    let identity_unavailable = conflict "The agent process identity is unavailable; nothing was stopped" in
    if (not (is_int pid)) || (not (positive_int pid)) || not (G7b_py.is_true (G7b_py.get_or_null agent "foreground"))
    then Error unavailable_agent
    else
      let* reply = host_op "processes" [ ("pids", `List [ pid ]) ] in
      let rows = if G7b_py.is_dict reply then G7b_py.get_or_null reply "processes" else `Null in
      let row_ok =
        match rows with
        | `List [ row ] ->
            G7b_py.is_dict row
            && is_int (G7b_py.get_or_null row "pid")
            && G7b_py.eq (G7b_py.get_or_null row "pid") pid
            && is_int (G7b_py.get_or_null row "sid")
            && G7b_py.eq (G7b_py.get_or_null row "sid") (G7b_py.get_or_null source "pid")
        | `List _ | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `Assoc _
          ->
            false
      in
      let version = if G7b_py.is_dict reply then G7b_py.get_or_null reply "version" else `Null in
      if
        (not (G7b_py.is_dict reply))
        || (not (is_int version))
        || (not (G7b_py.eq version (`Int 1)))
        || (not (G7b_py.is_true (G7b_py.get_or_null reply "complete")))
        || (not (G7b_py.eq (G7b_py.get_or_null reply "errors") (`List [])))
        || (not (G7b_py.is_list (G7b_py.get_or_null reply "errors")))
        || not row_ok
      then Error identity_unavailable
      else
        let row = match rows with `List [ row ] -> row | _ -> `Null in
        match G7b_py.get_or_null row "incarnation" with
        | `String inc when valid_incarnation inc ->
            Ok (`Assoc [ ("agent_pid", pid); ("agent_incarnation", `String inc) ])
        | _ -> Error identity_unavailable

  let settings_process_binding ~source agent =
    let* identity = foreground_process_identity ~source agent in
    let input_at = G7b_py.get_or_null source "last_input" in
    if not (G7b_py.finite_number input_at) then
      Error (conflict "The agent process identity is unavailable; nothing was stopped")
    else Ok (`Assoc (Yojson.Safe.Util.to_assoc identity @ [ ("agent_input_at", input_at) ]))
end
