(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe tests/launch-effects-vectors.test.ts runs beside server.py: a JSON
   array of cases on standard input, the array of their outcomes on standard
   output. Each case carries the environment Python sees as os.environ; the
   programs and paths it names are real (fake codex programs, symbolic links)
   and shared with the Python run. *)

let fail m =
  prerr_endline m;
  exit 2

let field k = function `Assoc f -> List.assoc_opt k f | _ -> None

let str k j =
  match field k j with Some (`String s) -> s | _ -> fail ("missing " ^ k)

let str_opt k j =
  match field k j with
  | Some (`String s) -> Some s
  | Some `Null | None -> None
  | Some _ -> fail ("not a string: " ^ k)

let strings k j =
  match field k j with
  | Some (`List l) -> List.map (function `String s -> s | _ -> fail k) l
  | _ -> []

let env_of j =
  match field "env" j with
  | Some (`List pairs) ->
      List.map
        (function
          | `List [ `String k; `String v ] -> (k, v) | _ -> fail "env pair")
        pairs
  | _ -> []

let sys_of env =
  Lh_sys.unix ~process_env:env ~opencode_session_exists:(fun _ _ -> false)

let lines path =
  match open_in_bin path with
  | exception Sys_error _ -> 0
  | ic ->
      let n = ref 0 in
      (try
         while true do
           ignore (input_line ic);
           incr n
         done
       with End_of_file -> ());
      close_in ic;
      !n

let outcome ok = function
  | Ok v -> `Assoc [ ("ok", ok v) ]
  | Error (G7b_error.Http h) ->
      `Assoc
        [
          ("status", `Int (G7b_error.code h.status));
          ("text", `String (G7b_error.text_of h));
        ]
  | Error (G7b_error.Crash m) ->
      let name =
        match String.index_opt m ':' with
        | Some i -> String.sub m 0 i
        | None -> m
      in
      `Assoc [ ("crash", `String name) ]
  | Error e -> `Assoc [ ("other", `String (G7b_error.message e)) ]

let str_json s = `String s

let pairs_json l =
  `List (List.map (fun (k, v) -> `List [ `String k; `String v ]) l)

let realpath p =
  match Launch_settings.realpath ~strict:false p with
  | Ok r -> Some r
  | Error _ -> None

let profile_of c =
  match Launch_effects.profile_of_json c with
  | Some p -> p
  | None -> fail "context"

let abs s =
  match Lh_types.Abs_path.of_string s with
  | Some p -> p
  | None -> fail "runtime"

let run case =
  let env = env_of case in
  match str "op" case with
  | "codex_exec" ->
      let r = Launch_effects.codex_hook_trust_executable (sys_of env) env in
      `Assoc [ ("ok", match r with Some s -> `String s | None -> `Null) ]
  | "codex_trust" -> (
      let log = str "log" case in
      let before = lines log in
      let r =
        Launch_effects.prepare_codex_hook_trust
          ~trusted_executable:(fun () ->
            Launch_effects.codex_hook_trust_executable (sys_of env) env)
          (str "command" case)
      in
      let ran = lines log - before in
      match outcome str_json r with
      | `Assoc f -> `Assoc (f @ [ ("ran", `Int ran) ])
      | other -> other)
  | "home" ->
      `Assoc
        [
          ( "ok",
            `Bool
              (Launch_effects.is_home_directory
                 ~home:(fun () -> Launch_effects.path_home env)
                 ~realpath (str "cwd" case)) );
        ]
  | "restore" ->
      outcome
        (fun () -> `Null)
        (Launch_effects.validate_default_restore ~environ:env
           ~known_agent:(str_opt "agent" case) ~revision:(str "revision" case))
  | "switch" ->
      outcome Fun.id
        (Launch_effects.default_switch_context ~environ:env
           ~agent:(str "agent" case)
           ~expected_revision:(str_opt "expected" case))
  | "profile_environ" ->
      let p = profile_of (Option.get (field "context" case)) in
      `Assoc
        [ ("ok", pairs_json (Launch_effects.profile_environ ~environ:env p)) ]
  | "profile_command" ->
      let p =
        match field "context" case with
        | None | Some `Null -> None
        | Some c -> Some (profile_of c)
      in
      `Assoc
        [
          ("ok", `String (Launch_effects.profile_command (str "command" case) p));
        ]
  | "pi" -> (
      let selected = strings "selected" case in
      let calls = ref [] in
      let selected_transcript p d =
        calls := `List [ `String p; `String d ] :: !calls;
        List.mem p selected
      in
      let runtime : Lh_pi.runtime =
        match field "runtime" case with
        | Some (`List [ `String e; `String o ]) ->
            { executable = abs e; overlay = abs o }
        | _ -> fail "runtime"
      in
      let r =
        Launch_effects.pi_command ~extension:(str "extension" case)
          ~selected_transcript ~runtime
          ~session_dir:(str_opt "session_dir" case)
          (str "command" case)
      in
      match outcome str_json r with
      | `Assoc f -> `Assoc (f @ [ ("calls", `List (List.rev !calls)) ])
      | other -> other)
  | "options" ->
      outcome
        (fun l -> `List (List.map str_json l))
        (Launch_effects.parse_launch_options ~enabled:(strings "enabled" case)
           ~kind:(str "kind" case) (field "value" case))
  | "board" -> `Assoc [ ("ok", `Bool (Launch_effects.claude_board_entry (strings "argv" case))) ]
  | op -> fail ("unknown op " ^ op)

let () =
  let input = In_channel.input_all stdin in
  match Yojson.Safe.from_string input with
  | `List cases ->
      print_string (Yojson.Safe.to_string (`List (List.map run cases)));
      print_newline ()
  | _ -> fail "expected an array of cases"
