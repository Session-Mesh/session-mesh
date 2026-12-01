(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The scripted environment of the differential tests: the PTY host answers
   from the case's [host] list, each other effect from its [stubs] list (then
   [defaults]); every effect is appended to the trace, in the form the Python
   driver of tests/g7b-lifecycle-vectors.test.ts records. *)

type json = Yojson.Safe.t

let trace : json list ref = ref []
let host_script : json list ref = ref []
let stubs : (string * json list) list ref = ref []
let defaults : json ref = ref (`Assoc [])
let clock = ref 0.
let case : json ref = ref `Null

let record l = trace := `List l :: !trace

(* The conversation holder carried across a stop (G7b_relaunch's
   [hold_across_stop]) is the one deliberate divergence from server.py: its
   events are kept apart from [trace], which stays compared with the Python's
   exactly, and checked by [hold_violations]. *)
let holds : string list ref = ref []

let hold_event e = holds := e :: !holds

(* Every acknowledged stop is followed at once by its carry; every carry is
   settled once before the next stop: kept after an acknowledged start or a
   start whose reply was lost (the entry stays), or released (the start
   known not to have happened), never both. A refused carry (a full
   registry) is followed by no start. *)
let hold_violations () =
  let rec go = function
    | [] -> []
    | "stop_ok" :: "hold" :: rest -> settled rest
    | "stop_ok" :: "hold_refused" :: rest -> refused rest
    | "stop_ok" :: _ -> [ "an acknowledged stop without its carry" ]
    | ("hold" | "hold_refused" | "release" | "keep") :: _ ->
        [ "a carry, a release or a keep without an acknowledged stop" ]
    | ("start_ack" | "start_uncertain") :: rest -> go rest
    | other :: _ -> [ "unknown hold event " ^ other ]
  and settled = function
    | ("start_ack" | "start_uncertain") :: rest -> after_start rest
    | "release" :: rest -> go rest
    | [] -> [ "a carry never settled" ]
    | _ :: _ -> [ "a carry not settled before the next stop" ]
  and refused = function
    | ("start_ack" | "start_uncertain") :: _ -> [ "a start after a refused carry" ]
    | rest -> go rest
  and after_start = function
    | "keep" :: rest -> go rest
    | ("start_ack" | "start_uncertain") :: rest -> after_start rest
    | "release" :: _ -> [ "a carry released after a start acknowledged or left uncertain" ]
    | [] -> [ "a started carry never settled" ]
    | _ :: _ -> [ "a started carry not settled before the next stop" ]
  in
  go (List.rev !holds)

let field j k = match j with `Assoc l -> ( try List.assoc k l with Not_found -> `Null) | _ -> `Null
let has j k = match j with `Assoc l -> List.mem_assoc k l | _ -> false

let reset c =
  case := c;
  trace := [];
  holds := [];
  clock := 0.;
  host_script := (match field c "host" with `List l -> l | _ -> []);
  stubs := (match field c "stubs" with `Assoc l -> List.map (fun (k, v) -> (k, match v with `List l -> l | _ -> [])) l | _ -> []);
  defaults := field c "defaults"

let stub name =
  match List.assoc_opt name !stubs with
  | Some (x :: rest) ->
      stubs := (name, rest) :: List.remove_assoc name !stubs;
      x
  | Some [] | None -> if has !defaults name then field !defaults name else `Assoc [ ("ok", `Null) ]

let status_of = function
  | 400 -> G7b_error.Bad_request
  | 403 -> Forbidden
  | 404 -> Not_found
  | 409 -> Conflict
  | 413 -> Payload_too_large
  | 500 -> Internal_server_error
  | _ -> Service_unavailable

let error_of (x : json) : G7b_error.t =
  match x with
  | `String "cancelled" -> Cancelled
  | `String "unbound" -> Crash "unbound"
  | `String "crash" -> Crash "crash"
  | `String ("oserror" | "lookup") -> Os_error "oserror"
  | `String "mail" -> Crash "mail"
  | `Assoc _ when has x "http" ->
      let status = match field x "http" with `Int i -> i | _ -> 500 in
      let cls : G7b_error.http_class =
        match field x "class" with
        | `String "creation_uncertain" -> Creation_uncertain
        | `String "host_not_reached" -> Host_not_reached
        | `String "gemini_settings_refused" -> Gemini_settings_refused
        | _ -> Plain
      in
      Http { status = status_of status; text = (match field x "text" with `String t -> Some t | _ -> None); cls }
  | `Assoc _ when has x "accounts" ->
      Accounts_unavailable
        {
          message = (match field x "accounts" with `String m -> m | _ -> "");
          code = (match field x "code" with `String c -> Some c | _ -> None);
        }
  | `Assoc _ when has x "fence" ->
      Fence_recovery_required
        {
          fence = `Assoc [ ("name", `String "w") ];
          message = (match field x "fence" with `String m -> m | _ -> "");
          outcome = (match field x "outcome" with `Null -> None | o -> Some o);
        }
  | `Assoc _ when has x "unconfirmed" ->
      Target_start_unconfirmed (match field x "unconfirmed" with `String n -> n | _ -> "")
  | `Assoc _ when has x "recovery" || has x "undone" ->
      let str k = match field x k with `String s -> s | _ -> "" in
      let code = match field x "code" with `String c -> Some c | _ -> None in
      let target_copy_remains = G7b_py.truthy (field x "remains") in
      if has x "recovery" then
        G7b_error.recovery_failed ~target_copy_remains ~name:(str "recovery") ~failure_code:code ~message:(str "message") ()
      else G7b_error.switch_undone ~target_copy_remains ~name:(str "undone") ~code ~reason:(str "message") ()
  | _ -> Crash "unknown"

(* An outcome: [{"ok": v}] or [{"raise": e}]. *)
let outcome o : (json, G7b_error.t) result =
  if has o "raise" then Error (error_of (field o "raise")) else Ok (field o "ok")

let raw_outcome o = if has o "raise" then `Raise (field o "raise") else `Ok (field o "ok")

let unit_of o = Result.map ignore (outcome o)

let timeout_json t = if Float.is_integer t then `Int (int_of_float t) else `Float t

module Transport = struct
  let request ?timeout req =
    record ([ `String "host"; req ] @ match timeout with Some t -> [ timeout_json t ] | None -> []);
    let o =
      match !host_script with
      | x :: rest ->
          host_script := rest;
          x
      | [] -> `Assoc [ ("fail", `String "unreachable") ]
    in
    (match (field req "op", field o "fail") with
    | `String "start_if", `String ("bad_reply" | "unreachable" | "cancelled") -> hold_event "start_uncertain"
    | `String "start_if", `Null
      when (match field (field o "reply") "error" with `String _ -> false | e -> G7b_py.truthy e) ->
        (* an error reply that is not text: the start's outcome is not read *)
        hold_event "start_uncertain"
    | _ -> ());
    match field o "fail" with
    | `String "not_sent" -> Error G7b_host.Not_sent
    | `String "bad_reply" -> Error G7b_host.Bad_reply
    | `String "unreachable" -> Error G7b_host.Unreachable
    | `String "cancelled" -> Error G7b_host.Cancelled
    | _ ->
        let reply = field o "reply" in
        (match field req "op" with
        | `String "stop_agent_if"
          when G7b_py.is_dict reply
               && G7b_py.is_true (G7b_py.get_or_null reply "ok")
               && G7b_py.finite_number (G7b_py.get_or_null reply "created") ->
            hold_event "stop_ok"
        | `String "start_if" when G7b_py.ok_true reply -> hold_event "start_ack"
        | _ -> ());
        Ok reply
end

module Host = G7b_host.Make (Transport)

module Clock = struct
  let monotonic () = !clock
  let wall () = 1_000_000. +. !clock

  let sleep d =
    record [ `String "sleep"; `Float d ];
    clock := !clock +. d;
    Ok ()
end

let str_opt = function Some s -> `String s | None -> `Null
let canon j = Yojson.Safe.to_string (Yojson.Safe.sort j)
let with_account command env = if G7b_py.truthy env then Printf.sprintf "%s <%s>" command (canon env) else command

let phase_of_case () =
  if G7b_py.truthy (field !case "phase") then
    Some
      (G7b_launch.Phase.make ~check:(fun () ->
           record [ `String "legacy_check" ];
           unit_of (stub "legacy_check")))
  else None

let result_json (r : (json, G7b_error.t) result) =
  match r with Ok v -> `Assoc [ ("ok", v) ] | Error e -> G7b_error.to_json e

let vibe_of = function
  | `List [ `String c; h ] -> Some { G7b_launch.vibe_command = c; hooks = (match h with `String s -> Some s | _ -> None) }
  | _ -> None

let with_lock name f =
  record [ `String "lock"; `String name ];
  Fun.protect ~finally:(fun () -> record [ `String "unlock"; `String name ]) f

(* A request body: [args.body], padded with spaces to [args.pad_to] bytes
   (the bodies around [BODY_MAX] are not written out in the vectors). *)
let body_of a =
  let body = match field a "body" with `String s -> s | _ -> "" in
  match field a "pad_to" with
  | `Int n when n > String.length body -> body ^ String.make (n - String.length body) ' '
  | _ -> body
