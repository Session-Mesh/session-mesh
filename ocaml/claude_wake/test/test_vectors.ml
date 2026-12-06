(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Replays vectors/fixtures/vectors.json, recorded from the Python modules
   (tests/claude-wake-native.test.ts checks the program mesh-claude-wake
   against the same file): shlex, normpath, pathlib joins, str.strip,
   agentcap, the socket name and which texts json.loads takes. *)

open Yojson.Safe.Util

let vectors = Yojson.Safe.from_file "fixtures/vectors.json"
let rows name = member name vectors |> to_list
let strs j = to_list j |> List.map to_string
let opt_strs j = match j with `Null -> None | l -> Some (strs l)

let each name f =
  let n = ref 0 in
  List.iter
    (fun row ->
      incr n;
      f row)
    (rows name);
  Alcotest.(check bool) (name ^ " has vectors") true (!n > 0)

let test_shlex_split () =
  each "shlex_split" (fun r ->
      let input = member "input" r |> to_string in
      let got =
        match Mesh_pycompat.shlex_split input with
        | Ok l -> Some l
        | Error _ -> None
      in
      Alcotest.(check (option (list string)))
        (String.escaped input)
        (opt_strs (member "output" r))
        got)

let test_shlex_join () =
  each "shlex_join" (fun r ->
      let args = strs (member "args" r) in
      Alcotest.(check string)
        (String.concat "|" args)
        (member "output" r |> to_string)
        (Mesh_pycompat.shlex_join args))

let test_normpath () =
  each "normpath" (fun r ->
      let i = member "input" r |> to_string in
      Alcotest.(check string)
        i
        (member "output" r |> to_string)
        (Mesh_pycompat.normpath i))

let test_path_join () =
  each "path_join" (fun r ->
      let a = member "a" r |> to_string and b = member "b" r |> to_string in
      Alcotest.(check string)
        (a ^ " / " ^ b)
        (member "output" r |> to_string)
        (Mesh_pycompat.path_join a b))

let test_strip () =
  each "strip" (fun r ->
      let i = member "input" r |> to_string in
      Alcotest.(check string)
        (String.escaped i)
        (member "output" r |> to_string)
        (Mesh_pycompat.strip i))

let agent r =
  match Mesh_agentcap.agent_of_string (member "agent" r |> to_string) with
  | Some a -> a
  | None -> Alcotest.fail "agent"

let test_entry_args () =
  each "entry_args" (fun r ->
      let argv = strs (member "argv" r) in
      Alcotest.(check (option (list string)))
        (Mesh_agentcap.agent_name (agent r) ^ ": " ^ String.concat " " argv)
        (opt_strs (member "output" r))
        (Mesh_agentcap.entry_args (agent r) argv))

let test_shell_command_index () =
  each "shell_command_index" (fun r ->
      let argv = strs (member "argv" r) in
      Alcotest.(check (option int))
        (String.concat " " argv)
        (member "output" r |> to_int_option)
        (Mesh_agentcap.shell_command_index argv))

let test_capability () =
  each "capability" (fun r ->
      let feature =
        match
          Mesh_agentcap.feature_of_string (member "feature" r |> to_string)
        with
        | Some f -> f
        | None -> Alcotest.fail "feature"
      in
      Alcotest.(check string)
        "status"
        (member "output" r |> to_string)
        (Mesh_agentcap.status_name (Mesh_agentcap.status (agent r) feature)))

let test_socket_name () =
  each "socket_name" (fun r ->
      match Mesh_wake_types.Nonce.of_string (member "nonce" r |> to_string) with
      | Some n ->
          Alcotest.(check string)
            "name"
            (member "output" r |> to_string)
            (Mesh_claude_wake.socket_name n)
      | None -> Alcotest.fail "nonce")

(* Each text against Python's json.loads: [python] is the default call,
   [python_finite] the same with NaN, Infinity and -Infinity refused. The
   settings decoder must answer [python_finite]: those three literals are the
   one place it is stricter than Python: they are not RFC 8259 JSON, and
   refusing them is the fail-closed side. *)
let test_json_syntax () =
  each "json_syntax" (fun r ->
      let input = member "input" r |> to_string in
      let python = member "python" r |> to_bool
      and finite = member "python_finite" r |> to_bool in
      Alcotest.(check bool)
        ("finite implies accepted: " ^ String.escaped input)
        true ((not finite) || python);
      let profile = Mesh_strict_json.Settings_file in
      Alcotest.(check bool)
        (String.escaped input) finite
        (Result.is_ok (Mesh_strict_json.check profile input));
      Alcotest.(check bool)
        ("decode: " ^ String.escaped input)
        finite
        (Result.is_ok
           (Mesh_strict_json.decode profile ~max_bytes:max_int input));
      (* A request frame takes no more than a settings file, and never a lone
         surrogate escape (the two vectors that hold one). *)
      let frame = Mesh_strict_json.check Request_frame input in
      Alcotest.(check bool)
        ("frame within settings: " ^ String.escaped input)
        true
        (Result.is_error frame || finite);
      if input = {|{"a":"\ud800"}|} || input = {|{"a":"\udc00x"}|} then
        Alcotest.(check bool)
          ("frame lone surrogate: " ^ input)
          true
          (frame = Error Mesh_strict_json.Lone_surrogate))

let test_require_supported () =
  List.iter
    (fun a ->
      Alcotest.(check bool)
        "resume" true
        (Result.is_ok (Mesh_agentcap.require_supported a Mesh_agentcap.Resume));
      match
        Mesh_agentcap.require_supported a Mesh_agentcap.Structured_output
      with
      | Error { Mesh_agentcap.status = Mesh_agentcap.Unknown; _ } -> ()
      | Ok () | Error _ ->
          Alcotest.fail "structured output must fail closed as unknown")
    Mesh_agentcap.agents;
  Alcotest.(check (option bool))
    "unknown agent has no representation" None
    (Option.map (fun _ -> true) (Mesh_agentcap.agent_of_string "other"))

let () =
  Alcotest.run "claude_wake_vectors"
    [
      ( "python vectors",
        [
          Alcotest.test_case "shlex.split" `Quick test_shlex_split;
          Alcotest.test_case "shlex.join" `Quick test_shlex_join;
          Alcotest.test_case "normpath" `Quick test_normpath;
          Alcotest.test_case "pathlib join" `Quick test_path_join;
          Alcotest.test_case "strip" `Quick test_strip;
          Alcotest.test_case "entry_args" `Quick test_entry_args;
          Alcotest.test_case "shell_command_index" `Quick
            test_shell_command_index;
          Alcotest.test_case "capability matrix" `Quick test_capability;
          Alcotest.test_case "socket name" `Quick test_socket_name;
          Alcotest.test_case "json syntax" `Quick test_json_syntax;
          Alcotest.test_case "require_supported" `Quick test_require_supported;
        ] );
    ]
