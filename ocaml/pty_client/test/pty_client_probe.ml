(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The OCaml side of tests/pty-client-differential.test.ts: one step of
   Pty_client against the PTY host socket named on the command line, its
   outcome printed as one JSON line, in the form the Python side prints.

   pty_client_probe SOCKET STEP
   STEP is a JSON object:
     {"raw": REQUEST, "timeout": SECONDS?}  request_json, then server.host's
                                            judgement
     {"typed": OP, "args": {...}}           Pty_client.call of the typed op
     {"type_into": NAME, "data": TEXT}      Pty_client.type_into
   Output: {"class": CLASS, ...}: "ok" with "reply" (json.dumps of it) or
   "answer" (the caller's reading of it), else the Python exception class
   (Pty_error.python_class_name), with "text" for a 400 and for type_into. *)

open Pty_value

let fail fmt = Printf.ksprintf (fun m -> prerr_endline m; exit 2) fmt
let member k j = match member k j with Some v -> v | None -> `Null
let str k j = match member k j with `String s -> s | _ -> fail "%s: a string" k
let int k j = match member k j with `Int n -> n | _ -> fail "%s: an int" k

let name k j =
  match Name.of_string (str k j) with Some n -> n | None -> fail "%s: UTF-8" k

let created k j =
  match Created.of_json (member k j) with
  | Some c -> c
  | None -> fail "%s: a number" k

let str_opt k j = match member k j with `String s -> Some s | _ -> None

let obj_opt k j =
  match member k j with `Null -> None | v -> Json.obj_of_yojson v

let print fields = print_endline (Py_json.dumps (`Assoc fields))
let ok fields = print (("class", `String "ok") :: fields)

let error e =
  print
    (("class", `String (Pty_error.python_class_name (Pty_error.python_class e)))
    ::
    (match e with
    | Pty_error.Refused text -> [ ("text", `String text) ]
    | Pty_error.Transport _ | Pty_error.Refused_not_text
    | Pty_error.Unexpected_reply _ ->
        []))

let ack = function
  | Pty_op.Acked -> "acked"
  | Pty_op.Not_acked -> "not_acked"
  | Pty_op.Refused_because _ | Pty_op.Other_ack _ -> "other"

let fence a =
  {
    Pty_op.name = name "name" a;
    created = created "created" a;
    creation_receipt = str "creation_receipt" a;
    fence_id = str "fence_id" a;
  }

let notice = function
  | Some o -> Py_json.dumps (Json.obj_to_yojson o)
  | None -> "none"

let answer (type a) (op : a Pty_op.t) (value : a) : string =
  match op with
  | Pty_op.List ->
      Py_json.dumps
        (`List
           (List.map
              (function
                | Pty_op.Row (s : Pty_op.session) ->
                    `String
                      (Name.to_string s.name ^ "|"
                      ^ Py_json.dumps (Created.to_json s.created))
                | Pty_op.Unreadable _ -> `String "unreadable")
              value))
  | Pty_op.List_bound ->
      Py_json.dumps
        (`List
           (List.map
              (function
                | Pty_op.Row (b : Pty_op.bound) ->
                    `String
                      (Name.to_string b.name ^ "|" ^ b.creation_receipt ^ "|"
                      ^ Py_json.dumps (Created.to_json b.created))
                | Pty_op.Unreadable _ -> `String "unreadable")
              value))
  | Pty_op.New _ -> "sent"
  | Pty_op.Kill_if _ -> ack value
  | Pty_op.Start_if _ -> ack value
  | Pty_op.Switch_input_acquire _ -> ack value
  | Pty_op.Switch_input_release _ -> ack value
  | Pty_op.Stop_agent_if _ -> (
      match value with
      | Pty_op.Stopped c -> "stopped:" ^ Py_json.dumps (Created.to_json c)
      | Pty_op.Not_stopped r -> "not_stopped:" ^ r)
  | Pty_op.Cancel_submit _ -> (
      match value with
      | Pty_op.Cancelled b -> "cancelled:" ^ string_of_bool b
      | Pty_op.Cancel_stale -> "stale"
      | Pty_op.Cancel_other _ -> "other")
  | Pty_op.Notify_if _ ->
      Py_json.dumps
        (`List
           [
             `Bool value.ok;
             `Bool value.accepted;
             (match value.reason with Some r -> `String r | None -> `Null);
           ])
  | Pty_op.Processes _ -> Py_json.dumps (Json.to_yojson value)
  | Pty_op.Update_notice -> notice value
  | Pty_op.Update_notes -> notice value

let () =
  if Array.length Sys.argv <> 3 then fail "usage: pty_client_probe SOCKET STEP";
  let step = Yojson.Safe.from_string Sys.argv.(2) in
  Eio_main.run @@ fun env ->
  let clock = Eio.Stdenv.clock env in
  let module C =
    Pty_client.Make ((val Pty_client.unix ~net:(Eio.Stdenv.net env) Sys.argv.(1)))
  in
  match (step, member "raw" step, member "typed" step) with
  | _, `Assoc fields, _ -> (
      (* a long request, too long for the command line *)
      let request =
        match member "pad" step with
        | `Int n -> `Assoc (fields @ [ ("pad", `String (String.make n 'x')) ])
        | _ -> `Assoc fields
      in
      let timeout =
        match member "timeout" step with
        | `Float f -> Some f
        | `Int n -> Some (float_of_int n)
        | _ -> None
      in
      match C.request_json ~clock ?timeout request with
      | Error t -> error (Pty_error.Transport t)
      | Ok reply -> (
          match Pty_client.judge reply with
          | Ok reply -> ok [ ("reply", `String (Py_json.dumps reply)) ]
          | Error e -> error e))
  | _, _, `String op -> (
      let a = member "args" step in
      let run (type a) (op : a Pty_op.t) =
        match C.call ~clock op with
        | Ok value -> ok [ ("answer", `String (answer op value)) ]
        | Error e -> error e
      in
      match op with
      | "list" -> run Pty_op.List
      | "list_bound" -> run Pty_op.List_bound
      | "new" ->
          run
            (Pty_op.New
               {
                 name = name "name" a;
                 cwd = str "cwd" a;
                 command = str_opt "command" a;
                 env =
                   (match member "env" a with
                   | `Assoc f ->
                       List.map
                         (fun (k, v) ->
                           (k, match v with `String s -> s | _ -> fail "env"))
                         f
                   | _ -> fail "env");
                 meta =
                   (match obj_opt "meta" a with Some o -> o | None -> fail "meta");
               })
      | "kill_if" ->
          run (Pty_op.Kill_if { name = name "name" a; created = created "created" a })
      | "start_if" ->
          run
            (Pty_op.Start_if
               {
                 name = name "name" a;
                 created = created "created" a;
                 command = str "command" a;
                 meta = obj_opt "meta" a;
                 fence_id = str_opt "fence_id" a;
               })
      | "stop_agent_if" ->
          run
            (Pty_op.Stop_agent_if
               {
                 name = name "name" a;
                 created = created "created" a;
                 agent = str "agent" a;
                 fence_id = str_opt "fence_id" a;
                 process =
                   (match member "agent_pid" a with
                   | `Null -> None
                   | _ ->
                       Some
                         {
                           agent_pid = int "agent_pid" a;
                           agent_incarnation = str "agent_incarnation" a;
                           agent_input_at =
                             Created.of_json (member "agent_input_at" a);
                         });
               })
      | "cancel_submit" ->
          run
            (Pty_op.Cancel_submit
               { name = name "name" a; created = created "created" a })
      | "notify_if" ->
          run
            (Pty_op.Notify_if
               {
                 name = name "name" a;
                 created = created "created" a;
                 agent = str "agent" a;
                 notification_id = str "notification_id" a;
                 count = int "count" a;
                 through_seq = int "through_seq" a;
                 idle_since = created "idle_since" a;
               })
      | "switch_input_acquire" -> run (Pty_op.Switch_input_acquire (fence a))
      | "switch_input_release" -> run (Pty_op.Switch_input_release (fence a))
      | "processes" ->
          run
            (Pty_op.Processes
               (match member "pids" a with
               | `List l ->
                   List.map (function `Int n -> n | _ -> fail "pids") l
               | _ -> fail "pids"))
      | "update_notice" -> run Pty_op.Update_notice
      | "update_notes" -> run Pty_op.Update_notes
      | other -> fail "unknown op %s" other)
  | _ -> (
      match C.type_into ~clock (name "type_into" step) (str "data" step) with
      | Ok () -> ok []
      | Error e ->
          print
            [
              ("class", `String "unreachable");
              ("status", `Int (Pty_client.input_error_status e));
              ("text", `String (Pty_client.input_error_text e));
            ])
