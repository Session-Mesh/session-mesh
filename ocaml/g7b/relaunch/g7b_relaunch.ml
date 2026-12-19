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

module Held_across_stop = struct
  type t = {
    stopped : Stopped.t;
    release : unit -> unit;
    keep : unit -> unit;
    mutable started : bool;  (** A start acknowledged. *)
    mutable start_uncertain : bool;  (** A start sent whose outcome is unknown. *)
    mutable settled : bool;
  }

  let created t = t.stopped.Stopped.created
  let stopped t = t.stopped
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
  type t = { mutable started : bool; mutable refused : bool; mutable interrupt_became_idle : bool }

  let stop_started s = s.started
  let stop_refused s = s.refused
end


module Target_ready = struct
  type t = { created : json; identity : json }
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
  val default_launch_context : string option -> context option G7b_error.r
  val switch_root_identity : context -> json G7b_error.r
  val switch_profile_context :
    id:string -> known_agent:string -> revision:string -> ?observed:json -> ?source:json -> unit -> json G7b_error.r
  val default_context_revision : known_agent:string -> json -> (string, [ `Unbound ]) result

  val prepared_launch :
    known_agent:string ->
    command:string ->
    cwd:string ->
    context option ->
    (string * string option * G7b_launch.vibe option) G7b_error.r

  val client_policy : known_agent:string -> G7b_launch.client_policy

  val activate_command : known_agent:string -> command:string -> nonce:json -> cwd:string -> account_env:json -> string G7b_error.r
  val clear_session : known_agent:string -> nonce:json -> unit G7b_error.r
  val profile_command : string -> context -> string -> string
  val with_account : string -> json -> string
  val arrangement_of : string -> json -> json option G7b_error.r
  val organize_carry : source:string * json -> target:string * json -> json option -> unit G7b_error.r
  val new_session : G7b_launch.start -> string G7b_error.r
  val save_fence : request_id:string -> json -> unit G7b_error.r
  val forget_fence : request_id:string -> unit
  val log : string -> unit

  type hold

  val hold_across_stop : source:json -> created:json -> hold G7b_error.r
  val release_hold : hold -> unit
  val keep_hold : hold -> unit

  (** {2 Native switch} *)

  val context_json : context -> json
  (** The context as the Python dict ([conversation], [process_pid],
      [process_start], [roots]...): read with Python's semantics, a missing
      key is a [KeyError]. *)

  val describe_with_hooks : json list -> json G7b_error.r
  (** [_describe_with_hooks(listed, False)]: [{"mesh": [...], ...}]. *)

  val proc_start : json -> json
  (** [discover.proc_start(pid)] (0 when it cannot be read). *)

  val process_environment : json -> (json * json, [ `Unbound | `Failed of G7b_error.t ]) result
  (** [accountswitch.process_environment(pid, {MESH_OPENCODE_ROUTE_SOCKET})]:
      [(values, identity)]; [`Unbound] for [UnboundDefault]. *)

  val read_receipt_route : known_agent:string -> json -> json -> (json, [ `Unbound | `Failed of G7b_error.t ]) result
  (** [accountswitch.read_opencode_route(address, identity)]: a
      [[conversation, state]] pair or [null]. *)

  val accounts_program : string -> json -> json G7b_error.r
  (** [_accounts_program(name, ..., request=...)] (the OpenCode lineage
      checkpoint): [Accounts_unavailable] when the helper refuses. *)

  val resume_argv : kind:string -> session_id:json -> original_command:string option -> context option -> string list G7b_error.r
  (** [_resume_argv({"type", "session_id"[, "argv": shlex.split(original_command)]}, context)]. *)

  type resume_runtime
  val prepare_resume_runtime : known_agent:string -> context -> resume_runtime G7b_error.r
  (** Prepare the selected client's private runtime under the target account. *)

  val resume_runtime_command : string -> resume_runtime -> json -> string G7b_error.r
  (** Rebuild the command with that private runtime and target history. *)

  val receipt_command : known_agent:string -> command:string -> cwd:string -> context -> (string * string option) G7b_error.r
  (** [_opencode_command(command, cwd, _profile_environ(context), require_v2=True, profile=context, require_lock=True)]. *)

  val receipt_peer_matches :
    known_agent:string -> identity:json -> observed:json -> shell_pid:json -> context -> bool G7b_error.r
  (** The selected client verifies the reporter's process and account evidence. *)

  val write_checkpoint : request_id:string -> json -> unit G7b_error.r
  (** The verified target's evidence written atomically beside the fence
      ([<fence>.checkpoint], directory synced), before the composer is
      acknowledged. *)

  val resume_listener :
    operation:string ->
    conversation:string ->
    verify_peer:(json -> bool G7b_error.r) ->
    (string -> unit G7b_error.r) ->
    unit G7b_error.r
  (** [accountswitch.opencode_resume_listener]: a private socket open while
      the body runs (given its address); once the body succeeded, waits (15
      s) for one composer report that [verify_peer] accepted. *)
end

(* An interrupt confirmation is tied to a known active state. A stale
   idle selection must never stop an agent which has since started work. *)
let operator_status_matches ~interrupt = function
  | `String "idle" -> not interrupt
  | `String ("busy" | "waiting" | "error") -> interrupt
  | _ -> false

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
  interrupt : bool;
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


(* ---- native switch: pure parts ---- *)

let sha256_hex s = Digestif.SHA256.(to_hex (digest_string s))

(* [json.dumps(v)] with its defaults: [", "] and [": "], [ensure_ascii]. *)
let py_dumps (v : json) =
  let b = Buffer.create 64 in
  let add_u cp = Buffer.add_string b (Printf.sprintf "\\u%04x" cp) in
  let string s =
    Buffer.add_char b '"';
    let n = String.length s in
    let i = ref 0 in
    while !i < n do
      let d = String.get_utf_8_uchar s !i in
      let len = Uchar.utf_decode_length d in
      let cp = Uchar.to_int (Uchar.utf_decode_uchar d) in
      (match cp with
      | 0x22 -> Buffer.add_string b "\\\""
      | 0x5c -> Buffer.add_string b "\\\\"
      | 0x0a -> Buffer.add_string b "\\n"
      | 0x0d -> Buffer.add_string b "\\r"
      | 0x09 -> Buffer.add_string b "\\t"
      | 0x08 -> Buffer.add_string b "\\b"
      | 0x0c -> Buffer.add_string b "\\f"
      | c when c < 0x20 || (c >= 0x7f && c < 0x10000) -> add_u c
      | c when c >= 0x10000 ->
          let c' = c - 0x10000 in
          add_u (0xd800 lor (c' lsr 10));
          add_u (0xdc00 lor (c' land 0x3ff))
      | c -> Buffer.add_char b (Char.chr c));
      i := !i + len
    done;
    Buffer.add_char b '"'
  in
  let rec go (v : json) =
    match v with
    | `Null -> Buffer.add_string b "null"
    | `Bool true -> Buffer.add_string b "true"
    | `Bool false -> Buffer.add_string b "false"
    | `Int i -> Buffer.add_string b (string_of_int i)
    | `Intlit l -> Buffer.add_string b l
    | `Float f ->
        Buffer.add_string b
          (if Float.is_nan f then "NaN"
           else if f = Float.infinity then "Infinity"
           else if f = Float.neg_infinity then "-Infinity"
           else G7b_py.to_str v)
    | `String s -> string s
    | `List l ->
        Buffer.add_char b '[';
        List.iteri (fun i x -> if i > 0 then Buffer.add_string b ", "; go x) l;
        Buffer.add_char b ']'
    | `Assoc l ->
        Buffer.add_char b '{';
        List.iteri (fun i (k, x) -> if i > 0 then Buffer.add_string b ", "; string k; Buffer.add_string b ": "; go x) l;
        Buffer.add_char b '}'
  in
  go v;
  Buffer.contents b

(* [discover._guessed_source] *)
let guessed_source = function
  | `String ("cwd_unique" | "history_cwd") -> true
  | `String s -> String.length s >= 7 && String.sub s 0 7 = "unique_"
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ -> false

(* [e["id"] == id and e["created"] == created] over [described["mesh"]] *)
let mesh_entry described ~id ~created =
  List.find_opt
    (fun e -> G7b_py.eq (G7b_py.item e "id") id && G7b_py.eq (G7b_py.item e "created") created)
    (G7b_py.list_items (G7b_py.item described "mesh"))

(* [_switch_conversation]: the exact conversation id of the source's agent, or [null]. *)
let switch_conversation described ~id ~created ~agent =
  match mesh_entry described ~id ~created with
  | None -> `Null
  | Some entry ->
      let a = G7b_py.get_or_null entry "agent" in
      if
        (not (G7b_py.truthy a))
        || (not (G7b_py.eq (G7b_py.get_or_null a "type") agent))
        || (not (G7b_py.truthy (G7b_py.get_or_null a "session_id")))
        || guessed_source (G7b_py.get_or_null a "identity_source")
      then `Null
      else G7b_py.item a "session_id"

(* [_session_action_entry] *)
let session_action_entry described ~id ~created ~agent =
  match mesh_entry described ~id ~created with
  | None -> None
  | Some current ->
      let a = if G7b_py.truthy current then G7b_py.get_or_null current "agent" else `Null in
      if G7b_py.truthy a && G7b_py.eq (G7b_py.get_or_null a "type") agent then Some current else None

let matches_all p s = s <> "" && String.for_all p s
let hex64 s = String.length s = 64 && matches_all (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) s

(* [re.fullmatch(r"ses_[A-Za-z0-9]{1,96}", c)] *)
let valid_opencode_conversation = function
  | `String c ->
      let n = String.length c in
      n >= 5 && n <= 100
      && String.sub c 0 4 = "ses_"
      && matches_all
           (fun c -> (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))
           (String.sub c 4 (n - 4))
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `List _ | `Assoc _ -> false

let accounts_unavailable message code = Accounts_unavailable { message; code = Some code }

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

  let stop_agent ?phase ?settings_binding ?profile_binding ?fence ~source ~known_agent () =
    guard @@ fun () ->
    let name = G7b_py.item source "name" in
    let created = G7b_py.item source "created" in
    let previous_effect = Option.map G7b_launch.Phase.effect_started phase in
    let previous_stop = Option.map (fun (_, (s : Stop_state.t)) -> s.started) fence in
    let message =
      [ ("op", `String "stop_agent_if"); ("name", name); ("created", created); ("agent", `String known_agent) ]
      @ (match fence with Some (f, _) -> [ ("fence_id", `String f.Fence.fence_id) ] | None -> [])
      @ (match settings_binding with Some (`Assoc l) -> l | Some _ | None -> [])
      @
      match profile_binding with
      | Some c -> [ ("agent_pid", G7b_py.item c "process_pid"); ("agent_incarnation", G7b_py.item c "process_start") ]
      | None -> []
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
          match E.hold_across_stop ~source ~created with
          | Error Cancelled -> Error Cancelled
          | Error e ->
              E.log
                (Printf.sprintf "restart: conversation holder of %s not carried: %s" (str_field source "name")
                   (Yojson.Safe.to_string (G7b_error.to_json e)));
              Error (not_started_again (str_field source "name"))
          | Ok hold ->
              Ok
                {
                  Held_across_stop.stopped = { Stopped.created };
                  release = (fun () -> E.release_hold hold);
                  keep = (fun () -> E.keep_hold hold);
                  started = false;
                  start_uncertain = false;
                  settled = false;
                })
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
      ~source (held : Held_across_stop.t) ~cwd ~command ~agent ~known_agent ~notice ~vibe ~account ~account_env () =
    let stopped = Held_across_stop.stopped held in
    Result.map (fun () -> held.started <- true) @@ guard @@ fun () ->
    let* () = G7b_launch.check_active phase in
    let nonce = G7b_py.get_or_null (G7b_py.meta source) "nonce" in
    let* () = E.clear_session ~known_agent ~nonce in
    let* command = E.activate_command ~known_agent ~command ~nonce ~cwd ~account_env in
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
                Result.map ignore
                  (E.switch_profile_context ~id:(E.context_id context) ~known_agent
                     ~revision:(E.context_revision context) ())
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
    let* started =
      match E.host (`Assoc start) with
      | Ok _ as reply -> reply
      | Error (Http { cls = Host_not_reached; _ } | Http { status = Bad_request; _ }) as refused ->
          (* not sent, or answered with an error: nothing was started *)
          refused
      | Error _ as unknown ->
          held.start_uncertain <- true;
          unknown
    in
    if G7b_py.ok_true started then Ok () else Error (not_started_again (str_field source "name"))

  let settle (held : Held_across_stop.t) =
    if not held.settled then (
      held.settled <- true;
      if held.started || held.start_uncertain then held.keep () else held.release ())

  (* The rest of a restart once its stop was acknowledged: the hold is
     settled however it ends. *)
  let settling held f = Fun.protect ~finally:(fun () -> settle held) (fun () -> f held)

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
            let state = { Stop_state.started = false; refused = false; interrupt_became_idle = false } in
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
                      if state.interrupt_became_idle && not state.started then
                        Error (http ~cls:Released_stale_interrupt ~text:"Foreground became idle before interruption" Conflict)
                      else Error exc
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

  let client_home known_agent cwd =
    match (E.client_policy ~known_agent).home_refusal with
    | Some message when E.is_home_directory cwd -> Error (bad_request message)
    | Some _ | None -> Ok ()

  (* ---- native switch: the checks before the stop ---- *)

  let ctx_item c k = G7b_py.item (E.context_json c) k

  let validate_native_switch ~source ~kind ~source_context ~target_context =
    let* described = E.describe_with_hooks [ source ] in
    guard @@ fun () ->
    let entry =
      List.find_opt
        (fun i ->
          G7b_py.eq (G7b_py.get_or_null i "id") (G7b_py.get_or_null source "name")
          && G7b_py.eq (G7b_py.get_or_null i "created") (G7b_py.get_or_null source "created"))
        (G7b_py.list_items (G7b_py.item described "mesh"))
    in
    let observed =
      match entry with
      | Some e when G7b_py.truthy e ->
          let a = G7b_py.get_or_null e "agent" in
          if G7b_py.truthy a then a else `Assoc []
      | Some _ | None -> `Assoc []
    in
    let foreground_changed = conflict "Foreground agent changed; nothing was stopped" in
    if
      (not (G7b_py.eq (G7b_py.get_or_null observed "type") (`String kind)))
      || not (G7b_py.is_true (G7b_py.get_or_null observed "foreground"))
    then Error foreground_changed
    else if
      (E.client_policy ~known_agent:kind).native_protocol = G7b_launch.Receipt_report
      && ((not (G7b_py.eq (G7b_py.get_or_null observed "status") (`String "idle")))
         || G7b_py.truthy (match entry with Some e -> G7b_py.get_or_null e "switch_waiting_for" | None -> `Null))
    then Error (conflict "OpenCode must be idle with no pending items; nothing was stopped")
    else
      let id = G7b_py.item source "name" and created = G7b_py.item source "created" in
      if
        not
          (G7b_py.eq
             (switch_conversation described ~id ~created ~agent:(`String kind))
             (ctx_item source_context "conversation"))
      then Error (conflict "Conversation changed since the request; nothing was stopped")
      else
        let* actual =
          E.switch_profile_context ~id:(E.context_id source_context) ~known_agent:kind
            ~revision:(E.context_revision source_context) ~observed ~source ()
        in
        if
          not
            (G7b_py.eq (G7b_py.item actual "process_pid") (ctx_item source_context "process_pid")
            && G7b_py.eq (G7b_py.item actual "process_start") (ctx_item source_context "process_start"))
        then Error foreground_changed
        else
          Result.map ignore
            (E.switch_profile_context ~id:(E.context_id target_context) ~known_agent:kind
               ~revision:(E.context_revision target_context) ())

  let operator_switch_foreground ~(state : Stop_state.t) ~interrupt ~source ~kind ~source_context =
    let* described = E.describe_with_hooks [ source ] in
    guard @@ fun () ->
    let id = G7b_py.item source "name" and created = G7b_py.item source "created" in
    let agent =
      match session_action_entry described ~id ~created ~agent:(`String kind) with
      | Some e -> G7b_py.item e "agent"
      | None -> `Assoc []
    in
    let status = G7b_py.get_or_null agent "status" in
    let changed = conflict "Operator switch: foreground conversation is no longer idle; nothing was stopped" in
    let matches = operator_status_matches ~interrupt status in
    if not matches && not (interrupt && status = `String "idle") then Error changed
    else if
      (not (G7b_py.is_true (G7b_py.get_or_null agent "foreground")))
      || (not (G7b_py.eq (G7b_py.get_or_null agent "pid") (ctx_item source_context "process_pid")))
      || (not
            (G7b_py.eq (G7b_py.get_or_null agent "started") (E.proc_start (ctx_item source_context "process_pid"))))
      || not
           (G7b_py.eq
              (switch_conversation described ~id ~created ~agent:(`String kind))
              (ctx_item source_context "conversation"))
    then Error changed
    else if matches then Ok ()
    else (
      state.interrupt_became_idle <- true;
      Error changed)

  let assert_receipt_route ~known_agent context =
    guard @@ fun () ->
    let pid = ctx_item context "process_pid" in
    let start = ctx_item context "process_start" in
    let expected = `Assoc [ ("process_pid", pid); ("process_start", start) ] in
    let* route =
      match E.process_environment pid with
      | Error `Unbound -> Ok `Null
      | Error (`Failed e) -> Error e
      | Ok (values, actual) ->
          if G7b_py.eq actual expected then
            match
              E.read_receipt_route ~known_agent (G7b_py.get_or_null values "MESH_OPENCODE_ROUTE_SOCKET") actual
            with
            | Error `Unbound -> Ok `Null
            | Error (`Failed e) -> Error e
            | Ok route -> Ok route
          else Ok `Null
    in
    if not (G7b_py.eq route (`List [ ctx_item context "conversation"; `String "idle" ])) then
      Error (conflict "OpenCode must be idle with no pending items; nothing was stopped")
    else Ok ()

  (* ---- the OpenCode lineage ---- *)

  let opencode_checkpoint request =
    match E.accounts_program "opencode-checkpoint" request with
    | Error (Accounts_unavailable _) -> Error (accounts_unavailable "OpenCode lineage unavailable" "transfer_uncertain")
    | other -> other

  let opencode_next_epoch ~creation_receipt ~profile ~native_id =
    let terminal = sha256_hex creation_receipt in
    let proposed = sha256_hex (py_dumps (`List [ `String terminal; profile; native_id ])) in
    let* reply =
      opencode_checkpoint
        (`Assoc
          [ ("terminal", `String terminal); ("logical_id", `String proposed); ("profile", profile); ("native_id", native_id) ])
    in
    guard @@ fun () ->
    let logical_id = G7b_py.get_or_null reply "logical_id" and epoch = G7b_py.get_or_null reply "epoch" in
    match (logical_id, epoch) with
    | `String l, `Int e when hex64 l && e >= 1 && e < 1 lsl 30 -> Ok (l, e)
    | _ -> Error (accounts_unavailable "Invalid OpenCode lineage epoch" "transfer_uncertain")

  let save_opencode_epoch ~creation_receipt request native_id =
    guard @@ fun () ->
    let terminal = sha256_hex creation_receipt in
    let field k = G7b_py.item request k in
    Result.map ignore
      (opencode_checkpoint
         (`Assoc
           [
             ("terminal", `String terminal); ("logical_id", field "logical_id"); ("epoch", field "epoch");
             ("from_profile", field "from_account"); ("from_native_id", field "conversation");
             ("profile", field "to_account"); ("native_id", native_id);
           ]))

  (* ---- the verified OpenCode target ---- *)

  let receipt_checkpoint_peer ~known_agent identity ~shell_pid context target_identity =
    let* process = guard (fun () -> host_op "processes" [ ("pids", `List [ G7b_py.item identity "process_pid" ]) ]) in
    guard @@ fun () ->
    let observed = if G7b_py.is_dict process then G7b_py.get_or_null process "processes" else `Null in
    match observed with
    | `List [ first ]
      when G7b_py.is_dict first
           && G7b_py.eq (G7b_py.get_or_null process "version") (`Int 1)
           && G7b_py.is_true (G7b_py.get_or_null process "complete")
           && G7b_py.eq (G7b_py.get_or_null process "errors") (`List []) ->
        let* root = E.switch_root_identity context in
        if not (G7b_py.eq root target_identity) then Ok false
        else
          E.receipt_peer_matches ~known_agent ~identity ~observed:first ~shell_pid context
    | _ -> Ok false

  let start_verified_receipt_target ~known_agent ~source (stopped : Held_across_stop.t) ~cwd ~original_command ~conversation ~context
      ~target_identity ~operation ~(fence : acquired Fence.t) ~transfer_request =
    guard @@ fun () ->
    let name = str_field source "name" in
    match conversation with
    | `String conv when valid_opencode_conversation conversation ->
        let* argv =
          E.resume_argv ~kind:known_agent ~session_id:conversation ~original_command:(Some original_command) None
        in
        let* command, notice = E.receipt_command ~known_agent ~command:(G7b_py.shlex_join argv) ~cwd context in
        let verify_peer identity =
          let checked =
            let* rows = host_op "list_bound" [] in
            guard @@ fun () ->
            let bound =
              match rows with
              | `List rows ->
                  List.exists
                    (fun row ->
                      G7b_py.is_dict row
                      && G7b_py.eq (G7b_py.get_or_null row "name") (G7b_py.item source "name")
                      && G7b_py.eq (G7b_py.get_or_null row "created") (Held_across_stop.created stopped)
                      && G7b_py.eq (G7b_py.get_or_null row "creation_receipt") (`String fence.creation_receipt))
                    rows
              | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `Assoc _ -> false
            in
            if not bound then Ok false
            else
              let shell_pid = G7b_py.item source "pid" in
              let* peer = receipt_checkpoint_peer ~known_agent identity ~shell_pid context target_identity in
              if not peer then Ok false
              else
                let transfer =
                  `Assoc
                    (List.map
                       (fun k -> (k, G7b_py.item transfer_request k))
                       [ "logical_id"; "epoch"; "from_account"; "to_account"; "conversation"; "target_revision" ])
                in
                let evidence =
                  `Assoc
                    [
                      ("fence_id", `String fence.fence_id); ("created", Held_across_stop.created stopped); ("peer", identity);
                      ("roots", target_identity); ("native_id", conversation); ("shell_pid", shell_pid);
                      ("transfer", transfer);
                    ]
                in
                (* the verified target's proof is durable before the composer is acknowledged *)
                let* () = E.write_checkpoint ~request_id:operation evidence in
                Ok true
          in
          match checked with Error (Http _ | Os_error _) -> Ok false | other -> other
        in
        E.resume_listener ~operation ~conversation:conv ~verify_peer (fun address ->
            let receipt_environment =
              [
                ("MESH_OPENCODE_RESUME_SOCKET", address); ("MESH_OPENCODE_RESUME_SESSION", conv);
                ("MESH_OPENCODE_RESUME_OPERATION", operation);
              ]
            in
            let command =
              String.concat " "
                (("env" :: List.map (fun (k, v) -> k ^ "=" ^ G7b_py.shlex_quote v) receipt_environment) @ [ command ])
            in
            start_in_place ~context ~expected_identity:target_identity ~validate_default_target:true ~fence ~source
              stopped ~cwd ~command ~agent:(Some known_agent) ~known_agent ~notice ~vibe:None
              ~account:(Some (E.context_id context)) ~account_env:(E.context_env context) ())
    | _ -> Error (Target_start_unconfirmed name)

  (* ---- native switch: the restart in place ---- *)

  (* [undo_native_switch]: the conversation resumed under the source profile in
     the incarnation the stop left. Never [Ok]: the switch is undone
     ([Switch_undone]), or its recovery failed ([Recovery_failed]). *)
  let undo_native_switch ~name ~source (stopped : Held_across_stop.t) ~fence ~source_context ~source_identity ~source_env
      ~cwd ~command ~agent ~known_agent ~notice ~vibe ~account ~code ~message ~target_copy_remains : G7b_error.t =
    let attempt =
      guard @@ fun () ->
      let* identity = E.switch_root_identity source_context in
      if not (G7b_py.eq identity source_identity) then Error (not_started_again name)
      else
        let* () =
          match account with
          | Some a when a <> "" ->
              E.profile_launch_context ~account ~known_agent ~revision:(E.context_revision source_context)
          | Some _ | None -> Ok ()
        in
        start_in_place ~context:source_context ~expected_identity:source_identity ~fence ~source stopped ~cwd
          ~command ~agent ~known_agent ~notice ~vibe ~account ~account_env:source_env ()
    in
    match attempt with
    | Error Cancelled -> Cancelled
    | Error _ -> recovery_failed ~target_copy_remains ~name ~failure_code:code ~message ()
    | Ok () -> switch_undone ~target_copy_remains ~name ~code ~reason:message ()

  (* The target started in the incarnation the stop left, once the carry
     succeeded and the target profile was revalidated ([Target_ready]). *)
  let start_native_target (ready : Target_ready.t) ~start = start ~expected_identity:ready.identity

  let relaunch_native ?settings_guard ?settings_binding ~(native : E.context native_switch) ~(fence : acquired Fence.t)
      ~(state : Stop_state.t) ~source ~cwd ~command ~agent ~known_agent ~account () =
    guard @@ fun () ->
    let* () = client_home known_agent cwd in
    let name = str_field source "name" in
    let created = G7b_py.item source "created" in
    let source_context = native.source_context and context = native.target_context in
    let account_env = E.context_env context in
    let source_env = E.context_env source_context in
    let policy = E.client_policy ~known_agent in
    let prepared_resume = policy.native_protocol = G7b_launch.Prepared_resume
    and receipt_report = policy.native_protocol = G7b_launch.Receipt_report in
    let original_command = command in
    let launch_context = match policy.preparation_context with
      | G7b_launch.Prepare_source -> source_context
      | G7b_launch.Prepare_target -> context
    in
    let* command, notice, vibe = E.prepared_launch ~known_agent ~command ~cwd (Some launch_context) in
    let* target_runtime = if prepared_resume then Result.map Option.some (E.prepare_resume_runtime ~known_agent context) else Ok None in
    let* saved = E.arrangement_of name created in
    let incarnation = (name, created) in
    let* () = match settings_guard with Some g -> g () | None -> Ok () in
    let bound_capability =
      match G7b_py.get_or_null source "pty_capabilities" with
      | `List l -> has "agent_relaunch_bound_v1" l
      | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `Assoc _ -> false
    in
    let* () =
      if not bound_capability then Error (conflict "This PTY host cannot bind the agent identity; nothing was stopped")
      else Ok ()
    in
    let* () = validate_native_switch ~source ~kind:known_agent ~source_context ~target_context:context in
    let* () =
      if receipt_report then
        match
          opencode_next_epoch ~creation_receipt:fence.creation_receipt
            ~profile:(`String (E.context_id source_context))
            ~native_id:(ctx_item source_context "conversation")
        with
        | Error (Accounts_unavailable _) ->
            Error (conflict "OpenCode conversation lineage could not be confirmed; nothing was stopped")
        | Error e -> Error e
        | Ok _ -> Ok ()
      else Ok ()
    in
    let* source_identity = E.switch_root_identity source_context in
    let* target_identity = E.switch_root_identity context in
    let* stopped =
      let attempt =
        let* () =
          match settings_binding with
          | Some _ -> Error (conflict "Conflicting restart bindings; nothing was stopped")
          | None -> Ok ()
        in
        let* () = if native.operator then operator_switch_foreground ~state ~interrupt:native.interrupt ~source ~kind:known_agent ~source_context else Ok () in
        let* () = if receipt_report then assert_receipt_route ~known_agent source_context else Ok () in
        stop_agent ~profile_binding:(E.context_json source_context) ~fence:(fence, state) ~source ~known_agent ()
      in
      match attempt with
      | Error e when is_service_unavailable e ->
          (* a late reply: the agent may be stopped all the same, the session moved on *)
          let* () = carry_arrangement incarnation name saved None in
          Error e
      | other -> other
    in
    settling stopped @@ fun stopped ->
    let* () = carry_arrangement incarnation name saved (Some (Held_across_stop.created stopped)) in
    let undo ~code ~message ~target_copy_remains =
      undo_native_switch ~name ~source stopped ~fence ~source_context ~source_identity ~source_env ~cwd ~command
        ~agent ~known_agent ~notice ~vibe ~account ~code ~message ~target_copy_remains
    in
    let carried =
      let* changed =
        match E.switch_root_identity source_context with
        | Error (Http _) -> Ok true
        | Error e -> Error e
        | Ok s when not (G7b_py.eq s source_identity) -> Ok true
        | Ok _ -> (
            match E.switch_root_identity context with
            | Error (Http _) -> Ok true
            | Error e -> Error e
            | Ok t -> Ok (not (G7b_py.eq t target_identity)))
      in
      if changed then Error (accounts_unavailable "Account folder changed" "profile-context-changed")
      else
        match (native.carry, receipt_report) with
        | Carry_fenced carry, true -> Result.map Option.some (carry fence)
        | Carry carry, false -> Result.map (fun () -> None) (carry ())
        | Carry _, true | Carry_fenced _, false -> Error (Crash "TypeError: carry called with the wrong arguments")
    in
    let* carry_result =
      match carried with
      | Error (Accounts_unavailable { message; code }) ->
          (* nothing changed under the source account: the conversation goes on there *)
          E.log (Printf.sprintf "account switch of %s undone: %s" name message);
          if carry_copy_uncertain code then Error (recovery_failed ~name ~failure_code:code ~message ())
          else Error (undo ~code ~message ~target_copy_remains:false)
      | other -> other
    in
    let* () =
      let revalidated =
        let* _ =
          E.switch_profile_context ~id:(E.context_id context) ~known_agent ~revision:(E.context_revision context) ()
        in
        let* identity = E.switch_root_identity context in
        if not (G7b_py.eq identity target_identity) then Error (not_started_again name) else Ok ()
      in
      match revalidated with
      | Error (Http _) ->
          Error
            (undo ~code:(Some "profile-context-changed") ~message:"Target account changed after carry"
               ~target_copy_remains:true)
      | other -> other
    in
    let ready = { Target_ready.created = (Held_across_stop.created stopped); identity = target_identity } in
    let* target_command =
      match target_runtime with
      | None -> Ok command
      | Some runtime -> (
          let made =
            let* argv =
              E.resume_argv ~kind:known_agent ~session_id:(ctx_item source_context "conversation") ~original_command:None
                (Some context)
            in
            E.resume_runtime_command (G7b_py.shlex_join argv) runtime (G7b_py.item (ctx_item context "roots") "history")
          in
          match made with
          | Error (Http _) ->
              Error
                (undo ~code:(Some "conversation_not_found") ~message:"Carried Pi conversation unavailable"
                   ~target_copy_remains:true)
          | other -> other)
    in
    let started =
      guard @@ fun () ->
      if receipt_report then
        let transfer_request, conversation = match carry_result with Some pair -> pair | None -> (`Null, `Null) in
        let* () =
          start_native_target ready ~start:(fun ~expected_identity ->
              start_verified_receipt_target ~known_agent ~source stopped ~cwd ~original_command ~conversation ~context
                ~target_identity:expected_identity ~operation:native.request_id ~fence ~transfer_request)
        in
        save_opencode_epoch ~creation_receipt:fence.creation_receipt transfer_request conversation
      else
        start_native_target ready ~start:(fun ~expected_identity ->
            start_in_place ~context ~expected_identity ~validate_default_target:true ~fence ~source stopped ~cwd
              ~command:target_command ~agent ~known_agent ~notice ~vibe ~account:native.target ~account_env ())
    in
    match started with
    | Ok () -> Ok name
    | Error Account_context_changed ->
        Error
          (undo ~code:(Some "profile-context-changed") ~message:"Target account changed before launch"
             ~target_copy_remains:true)
    | Error Cancelled -> Error Cancelled
    | Error _ -> Error (Target_start_unconfirmed name)

  let restart_launch_contexts ~source ~account ~known_agent ~switch =
    let* source_context = E.restart_profile_context ~source ~account ~known_agent ~switch:(Option.is_some switch) in
    match switch with
    | None -> Ok (source_context, source_context)
    | Some (s : legacy_switch) ->
        let* default = if account = None || s.target = None then E.default_launch_context (Some known_agent) else Ok None in
        let* () = match source_context, account, default with
          | Some c, None, Some d when E.context_revision c = E.context_revision d -> Ok ()
          | Some _, None, _ -> Error (conflict "Default account context changed; nothing was stopped")
          | _ -> Ok ()
        in
        Ok (source_context, if s.target = None then default else None)

  let relaunch_legacy ?phase ?switch ?settings_guard ?settings_binding ~source ~cwd ~command ~agent
      ~known_agent ~account () =
    guard @@ fun () ->
    let* () = client_home known_agent cwd in
    let name = str_field source "name" in
    let created = G7b_py.item source "created" in
    let target = match switch with Some (s : legacy_switch) -> s.target | None -> account in
    let* source_context, context = restart_launch_contexts ~source ~account ~known_agent ~switch in
    let* account_env =
      match context with Some c -> Ok (E.context_env c) | None -> E.account_environment target known_agent
    in
    let* source_env =
      match source_context, switch with
      | Some c, _ -> Ok (E.context_env c)
      | None, Some _ -> E.account_environment account known_agent
      | None, None -> Ok account_env
    in
    let* command, notice, vibe = E.prepared_launch ~known_agent ~command ~cwd context in
    let* saved = E.arrangement_of name created in
    let incarnation = (name, created) in
    let* () = match settings_guard with Some g -> g () | None -> Ok () in
    let* source_identity =
      let* () = match source_context with
        | Some c when account <> None -> E.profile_launch_context ~account ~known_agent ~revision:(E.context_revision c)
        | Some _ -> Result.map ignore (E.restart_profile_context ~source ~account ~known_agent ~switch:(Option.is_some switch))
        | None -> Ok ()
      in
      match source_context with
      | None -> Ok None
      | Some c ->
          Result.map Option.some (E.switch_root_identity c)
    in
    let* restart_identity = match switch, context with
      | None, _ -> Ok source_identity
      | Some _, None -> Ok None
      | Some _, Some c -> Result.map Option.some (E.switch_root_identity c)
    in
    let* stopped =
      match stop_agent ?phase ?settings_binding ~source ~known_agent () with
      | Error e when is_service_unavailable e ->
          let* () = carry_arrangement incarnation name saved None in
          Error e
      | other -> other
    in
    settling stopped @@ fun stopped ->
    let* () = carry_arrangement incarnation name saved (Some (Held_across_stop.created stopped)) in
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
                match launch ~context:source_context ?expected_identity:source_identity ~account ~account_env:source_env () with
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

  let relaunch_in_place ?phase ?switch ?settings_guard ?settings_binding ~source ~cwd ~command ~agent ~known_agent
      ~account () =
    match switch with
    | Some (Native native) ->
        fenced ~request_id:native.request_id ~source (fun fence state ->
            relaunch_native ?settings_guard ?settings_binding ~native ~fence ~state ~source ~cwd ~command ~agent
              ~known_agent ~account ())
    | Some (Legacy legacy) ->
        relaunch_legacy ?phase ~switch:legacy ?settings_guard ?settings_binding ~source ~cwd ~command ~agent
          ~known_agent ~account ()
    | None ->
        relaunch_legacy ?phase ?settings_guard ?settings_binding ~source ~cwd ~command ~agent ~known_agent ~account ()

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
      ~context ~pin_cwd ~expected_identity =
    guard @@ fun () ->
    let replacement = standby.item in
    let* () = G7b_launch.check_active phase in
    let* command = E.activate_command ~known_agent ~command
      ~nonce:(G7b_py.get_or_null (G7b_py.item replacement "meta") "nonce") ~cwd ~account_env in
    let command =
      match context with Some c -> E.profile_command command c known_agent | None -> E.with_account command account_env
    in
    let command = if pin_cwd then Printf.sprintf "cd %s && %s" (G7b_py.shlex_quote cwd) command else command in
    let* _ = confirm_standby replacement ~nonce:standby.nonce in
    let* () =
      match expected_identity, context with
      | None, _ -> Ok ()
      | Some expected, Some context ->
          let checked =
            let* () =
              if E.context_id context = G7b_launch.default_account then
                match E.default_context_revision ~known_agent (E.context_env context) with
                | Ok revision when revision = E.context_revision context -> Ok ()
                | Ok _ | Error `Unbound -> Error Account_context_changed
              else Result.map ignore (E.switch_profile_context ~id:(E.context_id context) ~known_agent
                                        ~revision:(E.context_revision context) ())
            in
            let* identity = E.switch_root_identity context in
            if G7b_py.eq identity expected then Ok () else Error Account_context_changed
          in
          (match checked with Error (Http _) -> Error Account_context_changed | other -> other)
      | Some _, None -> Error Account_context_changed
    in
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
    let* source_context, context = restart_launch_contexts ~source ~account ~known_agent ~switch in
    let* account_env =
      match context with Some c -> Ok (E.context_env c) | None -> E.account_environment target known_agent
    in
    let* source_env =
      match source_context, switch with
      | Some c, _ -> Ok (E.context_env c)
      | None, Some _ -> E.account_environment account known_agent
      | None, None -> Ok account_env
    in
    let* command, notice, vibe = E.prepared_launch ~known_agent ~command ~cwd context in
    let* restart_identity = match context with
      | Some c -> Result.map Option.some (E.switch_root_identity c)
      | None -> Ok None
    in
    let* source_identity = match switch, source_context with
      | Some _, Some c -> Result.map Option.some (E.switch_root_identity c)
      | _ -> Ok restart_identity
    in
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
          account_revision = (if target <> None then Option.map E.context_revision context else None);
          default_context_revision = (if target = None then Option.map E.context_revision context else None);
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
      if Option.is_some source_context || Option.is_some settings_guard then
        let checks =
          let* () = match settings_guard with Some g -> g () | None -> Ok () in
          match source_context with
          | Some c when account <> None -> E.profile_launch_context ~account ~known_agent ~revision:(E.context_revision c)
          | Some _ -> Result.map ignore (E.restart_profile_context ~source ~account ~known_agent ~switch:(Option.is_some switch))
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
                  let* () = match source_context, source_identity with
                    | Some c, Some expected ->
                        let* actual = E.switch_root_identity c in
                        if actual = expected then Ok () else Error Account_context_changed
                    | _ -> Ok ()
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
                        default_context_revision = (if account = None then Option.map E.context_revision source_context else None);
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
        ~pin_cwd:(Option.is_some settings_guard) ~expected_identity:restart_identity
    with
    | Ok () -> Ok name
    | Error Account_context_changed -> Error (not_started_again name)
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
    let native = match switch with Some (Native _) -> true | Some (Legacy _) | None -> false in
    let in_place =
      if
        (match (E.client_policy ~known_agent).in_place with
         | G7b_launch.Always -> true
         | G7b_launch.Native_only -> native
         | G7b_launch.Never -> false)
        && relaunches_in_place source
      then
        match
          relaunch_in_place ?phase ?switch ?settings_guard ?settings_binding ~source ~cwd ~command ~agent
            ~known_agent ~account ()
        with
        | Error (Whole_session_only reason) ->
            if Option.is_some settings_guard then
              `Done (Error (conflict "The agent cannot be safely stopped alone; nothing was stopped"))
            else if native then `Done (Error (conflict "Native account switch requires a shell in this session"))
            else (
              E.log
                (Printf.sprintf "agent of %s not stopped alone (%s): replacing the session" old_name reason);
              `Replace)
        | other -> `Done other
      else `Replace
    in
    match in_place with
    | `Done r -> r
    | `Replace -> (
        match switch with
        | Some (Native _) -> Error (conflict "Native account switch requires in-place relaunch support")
        | Some (Legacy legacy) ->
            replace_with_new_session ?phase ~switch:legacy ?settings_guard ~old_name ~old_created ~base ~cwd ~command
              ~agent ~known_agent ~account ~source ()
        | None ->
            replace_with_new_session ?phase ?settings_guard ~old_name ~old_created ~base ~cwd ~command ~agent
              ~known_agent ~account ~source ())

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
