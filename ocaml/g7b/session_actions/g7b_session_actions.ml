(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open G7b_error

type json = Yojson.Safe.t

type finish = Failed of { error : string; detail : json option } | Execution_unknown of string | Done of json

module type ENV = sig
  include G7b_host.HOST

  type executing

  val executing_json : executing -> json
  val begin_execution : string -> executing option G7b_error.r
  val status : string -> json G7b_error.r
  val finish : string -> finish -> json G7b_error.r
  val new_nonce : unit -> string
  val execute : executing -> create_nonce:string option -> json G7b_error.r
  val flow_record : json -> unit G7b_error.r
  val log : string -> unit
end

let carry_retryable = [ "carry_in_progress"; "target_no_space" ]
let carry_needs_operator = [ "carry_restore_failed"; "carry_rollback_incomplete" ]

(* [str(exc).rstrip('.')] *)
let rstrip_dots s =
  let n = ref (String.length s) in
  while !n > 0 && s.[!n - 1] = '.' do decr n done;
  String.sub s 0 !n

let switch_undone_text ~from_account = function
  | Switch_undone { code; reason; target_copy_remains; target_copy_uncertain; _ } ->
      if target_copy_uncertain then
        Printf.sprintf
          "The conversation resumed under account %s, but target copy cleanup is uncertain. A copy may remain; the \
           operator must inspect the target before another switch. Cause: %s: %s. Do not ask again."
          from_account code (rstrip_dots reason)
      else if target_copy_remains then
        Printf.sprintf
          "The conversation resumed under account %s, but the completed target copy remains. The operator must \
           check the target account before another switch; do not ask again."
          from_account
      else
        let advice =
          if List.mem code carry_retryable then " Asking again later may work."
          else if List.mem code carry_needs_operator then
            " The operator must check the target account's folder (see the service log) before another switch; do \
             not ask again."
          else " Asking again does not change this."
        in
        Printf.sprintf "Switch undone: the conversation resumed under account %s. Cause: %s: %s.%s" from_account code
          (rstrip_dots reason) advice
  | e -> message e

let model_argv argv = function
  | None -> argv
  | Some model ->
      let prefixed arg = String.length arg >= 8 && String.sub arg 0 8 = "--model=" in
      let rec go = function
        | ("--model" | "-m") :: _ :: rest -> go rest
        | arg :: rest when prefixed arg -> go rest
        | arg :: rest -> arg :: go rest
        | [] -> []
      in
      go argv @ [ "--model"; model ]

let positive_int = function
  | `Int i -> i > 0
  | `Intlit s -> s <> "" && s.[0] <> '-' && s <> "0"
  | `Bool _ | `Float _ | `Null | `String _ | `List _ | `Assoc _ -> false

let non_negative_int = function
  | `Int i -> i >= 0
  | `Intlit s -> s <> "" && s.[0] <> '-'
  | `Bool _ | `Float _ | `Null | `String _ | `List _ | `Assoc _ -> false

let valid_item item =
  G7b_py.is_dict item
  && (match G7b_py.get_or_null item "name" with `String s -> s <> "" | _ -> false)
  && positive_int (G7b_py.get_or_null item "pid")
  && (match G7b_py.get_or_null item "cwd" with `String _ -> true | _ -> false)
  && G7b_py.finite_number (G7b_py.get_or_null item "created")
  && G7b_py.finite_number (G7b_py.get_or_null item "activity")
  && non_negative_int (G7b_py.get_or_null item "attached")
  && G7b_py.is_dict (G7b_py.get_or_null item "meta")

let valid_listing = function
  | `List l -> List.for_all valid_item l
  | `Null | `Bool _ | `Int _ | `Intlit _ | `Float _ | `String _ | `Assoc _ -> false

let detail l : json option = Some (`Assoc l)

module Make (E : ENV) = struct
  let finish_error request_id item e =
    let from_account () = G7b_py.to_str (G7b_py.get_or_null item "from_account") in
    match e with
    | Fence_recovery_required { message; outcome; _ } ->
        let outcome =
          match outcome with
          | Some (`Assoc l) -> l
          | Some _ | None -> [ ("switch_phase", `String "unknown"); ("target_copy_uncertain", `Bool true) ]
        in
        E.finish request_id
          (Failed
             {
               error = message ^ "; inspect the session before explicit fence recovery.";
               detail =
                 detail
                   ([ ("code", `String "switch_fence_recovery"); ("retryable", `Bool false); ("operator_action", `Bool true) ]
                   @ outcome);
             })
    | Target_start_unconfirmed name ->
        E.finish request_id
          (Failed
             {
               error =
                 "The conversation was copied, but the target start failed or could not be confirmed. The target \
                  agent may be running; inspect the session and target before further action.";
               detail =
                 detail
                   [
                     ("rolled_back", `Bool false); ("target_copy_remains", `Bool true);
                     ("target_copy_uncertain", `Bool false); ("id", `String name);
                     ("code", `String "target_start_unconfirmed"); ("retryable", `Bool false);
                     ("operator_action", `Bool true);
                   ];
             })
    | Recovery_failed { name; code; message; target_copy_remains; target_copy_uncertain } ->
        E.finish request_id
          (Failed
             {
               error =
                 Printf.sprintf
                   "Account switch failed: %s: %s. Source restart failed or could not be verified; inspect the session \
                    and request status before any further action.%s"
                   code message
                   (if target_copy_uncertain then " A target copy may remain; inspect the target." else "");
               detail =
                 detail
                   [
                     ("rolled_back", `Bool false); ("target_copy_remains", `Bool target_copy_remains);
                     ("target_copy_uncertain", `Bool target_copy_uncertain); ("id", `String name);
                     ("code", `String code); ("retryable", `Bool false); ("operator_action", `Bool true);
                   ];
             })
    | Switch_undone { name; code; target_copy_remains; target_copy_uncertain; _ } ->
        E.finish request_id
          (Failed
             {
               error = switch_undone_text ~from_account:(from_account ()) e;
               detail =
                 detail
                   [
                     ("rolled_back", `Bool (not target_copy_remains)); ("target_copy_remains", `Bool target_copy_remains);
                     ("target_copy_uncertain", `Bool target_copy_uncertain); ("id", `String name);
                     ("code", `String code);
                     ("retryable", `Bool ((not target_copy_remains) && List.mem code carry_retryable));
                     ("operator_action", `Bool (target_copy_remains || List.mem code carry_needs_operator));
                   ];
             })
    | Http { cls = Creation_uncertain; _ } when G7b_py.get_or_null item "action" = `String "create" ->
        E.finish request_id (Execution_unknown "Session creation result unknown after contacting the terminal host")
    | Http ({ cls = Released_stale_interrupt; _ } as h) ->
        E.finish request_id
          (Failed { error = text_of h; detail = detail [ ("code", `String "switch_interrupt_stale") ] })
    | Http h ->
        let text = text_of h in
        E.finish request_id (Failed { error = (if text = "" then "Action failed" else text); detail = None })
    | Cancelled -> Error Cancelled
    | Crash _ | Os_error _ | Whole_session_only _ | Accounts_unavailable _ | Account_context_changed ->
        E.finish request_id (Failed { error = "Action failed"; detail = None })

  let record_creation request_id (item : json) create_nonce result =
    let attempt =
      let* listed = E.host (G7b_host.op "list" []) in
      if not (valid_listing listed) then Ok ()
      else
        guard @@ fun () ->
        let id = G7b_py.get_or_null result "id" in
        let raw =
          List.find_opt
            (fun entry ->
              G7b_py.eq (G7b_py.item entry "name") id
              && G7b_py.eq (G7b_py.get_or_null (G7b_py.item entry "meta") "nonce")
                   (match create_nonce with Some n -> `String n | None -> `Null))
            (G7b_py.list_items listed)
        in
        match raw with
        | None -> Ok ()
        | Some raw ->
            let source = G7b_py.item item "source" in
            let agent =
              match G7b_py.get_or_null item "command" with
              | `String _ -> `String "shell"
              | _ -> G7b_py.item item "preset"
            in
            E.flow_record
              (`Assoc
                [
                  ("id", `String request_id); ("kind", `String "create"); ("time", G7b_py.item raw "created");
                  ( "source",
                    `Assoc (List.map (fun k -> (k, G7b_py.item source k)) [ "id"; "created"; "agent" ]) );
                  ( "target",
                    `Assoc
                      [
                        ("id", G7b_py.item raw "name"); ("created", G7b_py.item raw "created");
                        ("agent", agent);
                      ] );
                ])
    in
    match attempt with
    | Ok () -> Ok ()
    | Error Cancelled -> Error Cancelled
    | Error _ ->
        E.log "flow: unable to record creation";
        Ok ()

  let run_once request_id =
    let* item = E.begin_execution request_id in
    match item with
    | None -> E.status request_id
    | Some executing -> (
        let item = E.executing_json executing in
        let* action = guard (fun () -> Ok (G7b_py.item item "action")) in
        let is_create = G7b_py.eq action (`String "create") in
        let create_nonce = if is_create then Some (E.new_nonce ()) else None in
        match E.execute executing ~create_nonce with
        | Error e -> finish_error request_id item e
        | Ok result ->
            let* finished = E.finish request_id (Done result) in
            let* () =
              if is_create && G7b_py.is_dict result
                 && (match G7b_py.get_or_null result "id" with `String _ -> true | _ -> false)
              then record_creation request_id item create_nonce result
              else Ok ()
            in
            Ok finished)
end
