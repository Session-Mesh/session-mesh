(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)


(* The doubles of G7b_new, G7b_adopt and G7b_rebind, scripted as the Python
   extension of tests/g7b-launch-adopt-vectors.test.ts scripts server.py. *)

open Double

let strs = function `List l -> List.filter_map (function `String s -> Some s | _ -> None) l | _ -> []
let starts p s = String.length s >= String.length p && String.sub s 0 (String.length p) = p
let default_presets = [ ("claude", [ "claude" ]); ("codex", [ "codex" ]); ("codex-yolo", [ "codex"; "--yolo" ]);
  ("opencode", [ "opencode" ]); ("pi", [ "pi" ]); ("gemini", [ "gemini" ]) ]

let presets () =
  match field !case "presets" with `Assoc l -> List.map (fun (k, v) -> (k, strs v)) l | _ -> default_presets

let launch_new_session ~(extra : G7b_session.extra) start =
  record
    [ `String "new_session_extra";
      `Assoc
        [ ("pi_runtime", Option.value extra.pi_runtime ~default:`Null);
          ("opencode", match extra.opencode with Some (c, n) -> `List [ `String c; str_opt n ] | None -> `Null);
          ("managed_profile", Option.value extra.managed_profile ~default:`Null) ] ];
  match Relaunch_vectors.Env.new_session start with
  | Error (G7b_error.Crash "crash") -> Error (G7b_error.Crash "ValueError('crash')")
  | Error (G7b_error.Os_error "oserror") -> Error (G7b_error.Os_error "OSError('oserror')")
  | other -> other

let is_dir p =
  record [ `String "isdir"; `String p ];
  not (starts "/missing" p)

let allows_cwd p = not (starts "/outside" p)

module New_env = struct
  let expand_user p = if p = "~" || starts "~/" p then "/home/user" ^ String.sub p 1 (String.length p - 1) else p
  let is_dir = is_dir
  let allows_cwd = allows_cwd
  let agent_presets () = List.map fst (presets ())
  let preset_command k = Option.map G7b_py.shlex_join (List.assoc_opt k (presets ()))

  let resumable () =
    match field !case "resumable" with `List _ as l -> strs l | _ -> [ "claude"; "codex"; "opencode"; "pi" ]

  let agent_type k = if k = "codex-yolo" then "codex" else k

  let listed name args =
    record (`String name :: args);
    Result.map (function `List _ as l -> Some (strs l) | _ -> None) (outcome (stub name))

  let parse_launch_options kind v = Result.map (Option.value ~default:[]) (listed "parse_launch_options" [ `String kind; v ])
  let stored_options kind = Result.map (Option.value ~default:[]) (listed "stored_options" [ `String kind ])
  let jl l = `List (List.map (fun s -> `String s) l)

  let effective_launch kind stored per =
    Result.map
      (Option.value ~default:((kind :: stored) @ per))
      (listed "effective_launch" [ `String kind; jl stored; jl per ])

  let new_uuid () =
    record [ `String "new_uuid" ];
    match outcome (stub "new_uuid") with Ok (`String s) when s <> "" -> s | _ -> "11111111-2222-4333-8444-555555555555"

  let new_session = launch_new_session
  let record_recent_folder cwd = record [ `String "record_recent_folder"; `String cwd ]
end

module Adopt_env = struct
  include Host

  let wall = Clock.wall
  let sleep = Clock.sleep

  let sessions () =
    record [ `String "sessions" ];
    Result.map
      (fun d -> if G7b_py.truthy d then d else `Assoc [ ("mesh", `List []); ("external", `List []) ])
      (outcome (stub "sessions"))

  let home () = "/home/user"
  let is_dir = is_dir
  let allows_cwd = allows_cwd
  let is_home_directory p = p = "/home/user"
  let resume_argv agent = Restore_vectors.Env.resume_argv agent None

  let opencode_command command ~cwd =
    record [ `String "opencode_command"; `String command; `String cwd; `Null; `Bool false ];
    match outcome (stub "opencode_command") with
    | Ok (`List [ `String c; n ]) -> Ok (c, match n with `String s -> Some s | _ -> None)
    | Ok _ -> Ok (command ^ " --oc", None)
    | Error e -> Error e

  let pi_runtime () =
    record [ `String "pi_runtime"; `Null ];
    Result.map (function `Null -> `String "runtime" | v -> v) (outcome (stub "pi_runtime"))

  let prepare_vibe command ~cwd =
    record [ `String "prepare_vibe"; `String command; `String cwd ];
    match outcome (stub "prepare_vibe") with
    | Ok (`List [ `String c; h ]) -> Ok { G7b_launch.vibe_command = c; hooks = (match h with `String s -> Some s | _ -> None) }
    | Ok _ -> Ok { G7b_launch.vibe_command = command ^ " --vibe"; hooks = None }
    | Error e -> Error e

  let terminate pid =
    record [ `String "terminate"; pid ];
    match raw_outcome (stub "terminate") with
    | `Raise (`String "gone") -> Ok `Gone
    | `Raise r -> Error (error_of r)
    | `Ok _ -> Ok `Sent

  let read_stat pid =
    record [ `String "read_stat"; pid ];
    outcome (stub "read_stat")

  let new_session = launch_new_session

  let save_pending j =
    record [ `String "save_pending"; j ];
    unit_of (stub "save_pending")

  let log _ = ()
end

module Rebind_env = struct
  type owner = unit

  let with_restore_lock f = with_lock "restore" f
  let with_organisation_lock f = with_lock "organisation" f

  let legacy_rebind_offers () =
    record [ `String "legacy_rebind_offers" ];
    Result.map (fun o -> if G7b_py.truthy o then o else `List []) (outcome (stub "legacy_rebind_offers"))

  let parse_expected raw =
    match raw with
    | `Assoc _ when (match field raw "name" with `String _ -> true | _ -> false) -> Ok (Ok raw)
    | _ -> Ok (Error "expected: an object")

  let lost_entry name =
    record [ `String "lost_entry"; name ];
    outcome (stub "lost_entry")

  let offer_mismatch entry _ =
    record [ `String "offer_mismatch"; (match field entry "agent" with `Assoc _ as a -> field a "session_id" | _ -> `Null) ];
    Result.map
      (function `List l -> `List (List.filter (function `String _ -> true | _ -> false) l) | _ -> `List [])
      (outcome (stub "offer_mismatch"))

  let restore_identity entry =
    record [ `String "restore_identity"; field entry "name" ];
    match outcome (stub "restore_identity") with
    | Ok (`List [ a; b ]) -> Ok (a, match b with `String _ -> b | _ -> `Null)
    | Ok _ -> Ok (entry, `Null)
    | Error e -> Error e

  let profile_launch_context ~account ~agent ~revision =
    record [ `String "profile_launch_context"; `String account; agent; revision ];
    outcome (stub "profile_launch_context")

  let conversation_found_in_root ~root ~data ~pattern =
    record [ `String "conversation_found_in_root"; root; `String data; `List (List.map (fun p -> `String p) pattern) ];
    Result.map G7b_py.truthy (outcome (stub "conversation_found_in_root"))

  let rebind_offer (r : G7b_rebind.Revalidated.t) =
    record [ `String "rebind_offer"; r.expected; r.entry; `String r.account; r.revision ];
    match raw_outcome (stub "rebind_offer") with
    | `Raise (`String "lookup") -> Ok `Lookup_error
    | `Raise e -> Error (error_of e)
    | `Ok _ -> Ok `Rebound
end

module N = G7b_new.Make (New_env)
module A = G7b_adopt.Make (Adopt_env)
module B = G7b_rebind.Make (Rebind_env)

let state_json st = [ ("pending", G7b_adopt.pending_json st); ("done", G7b_adopt.done_json st) ]

let run_adopt c : json =
  reset c;
  let a = field c "args" in
  let st = G7b_adopt.create () in
  let pending = match field c "pending" with `Assoc _ as p -> Yojson.Safe.to_string p | _ -> "{}" in
  ignore (G7b_adopt.load_pending st (fun () -> Ok (Some pending)));
  List.iter (G7b_adopt.mark_resuming st) (match field c "resuming_pids" with `List l -> l | _ -> []);
  let finish key v = `Assoc [ ("trace", `List (List.rev !trace)); (key, v) ] in
  match Relaunch_vectors.s c "fn" with
  | ("new" | "adopt") as fn ->
      let r = if fn = "new" then N.api_new ~body:(body_of a) else A.adopt st ~body:(body_of a) in
      record [ `String "state"; `Assoc (state_json st) ];
      finish "reply" (G7b_body.reply_json r)
  | "watch_one" ->
      let streak =
        G7b_adopt.streak_of_list
          (match field a "streak" with
          | `Assoc l -> List.filter_map (fun (k, v) -> match (G7b_pystr.int_of_string k, v) with Some k, `Int n -> Some (k, n) | _ -> None) l
          | _ -> [])
      in
      let r = A.watch_one st streak (field a "pid") (field a "data") in
      finish "result"
        (result_json (Result.map (fun () -> `Assoc (state_json st @ [ ("streak", G7b_adopt.streak_json streak) ])) r))
  | "watch" ->
      let streak = G7b_adopt.new_streak () in
      let rounds = match field a "rounds" with `Int n -> n | _ -> 0 in
      let rec loop n =
        if n = 0 then (
          record [ `String "sleep"; `Float 5. ];
          Ok ())
        else
          match A.watch_round st streak with
          | Ok () -> loop (n - 1)
          | Error G7b_error.Cancelled -> Ok ()
          | Error e -> Error e
      in
      finish "result" (result_json (Result.map (fun () -> `Assoc (state_json st)) (loop rounds)))
  | "load" ->
      let st = G7b_adopt.create () in
      ignore (G7b_adopt.load_pending st (fun () -> Ok (Some pending)));
      let text = match field a "text" with `String t -> Some t | _ -> None in
      let r = G7b_adopt.load_pending st (fun () -> Ok text) in
      finish "result" (result_json (Result.map (fun () -> `Assoc (state_json st)) r))
  | other -> finish "result" (result_json (Error (G7b_error.Crash other)))

let run_rebind c : json =
  reset c;
  let a = field c "args" in
  record [ `String "require_owner" ];
  let reply =
    match field (stub "require_owner") "ok" with
    | `Bool false -> `Assoc [ ("status", `Int 401); ("text", `String "401: Unauthorized") ]
    | _ ->
        G7b_body.reply_json
          (match Relaunch_vectors.s c "fn" with
          | "offers" -> B.offers ()
          | _ -> B.rebind () ~body:(body_of a))
  in
  `Assoc [ ("trace", `List (List.rev !trace)); ("reply", reply) ]
