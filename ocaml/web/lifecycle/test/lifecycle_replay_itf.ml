(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The replayed scenario of the session lifecycle model
   (specs/lifecycle/traces/replay-scenario.itf.json, specs/lifecycle/README.md
   "Request-level replay") against the OCaml front with no server.py behind it
   (front_all_web.exe), on a real native PTY host, through ocaml-quint-connect.

   The implementation is a separate process, tests/lifecycle-replay-impl.ts
   (the same driver tests/lifecycle-replay.test.ts runs against the front),
   driven over the library's "ocaml-quint-connect/step v1"
   protocol: one HTTP request (or a restart of the PTY host) per step, then the
   model's [view] observed from outside: live sessions and offers by name,
   where boards and agent mail sit relative to their name, and the outcome
   class of each request. After every step the library compares that view with
   the trace's. The model never kills the implementation; its process
   lifecycle is only the one start and the close. *)

open Ocaml_quint_connect
module P = Ocaml_quint_connect_process.Process_restart

let failf format = Printf.ksprintf failwith format

let source_root () =
  match Sys.getenv_opt "DUNE_SOURCEROOT" with
  | Some root -> Filename.dirname root
  | None -> failwith "Dune did not provide its source root"

let fixture () =
  Filename.concat (source_root ()) "specs/lifecycle/traces/replay-scenario.itf.json"

let impl () = Filename.concat (source_root ()) "tests/lifecycle-replay-impl.ts"

(* The request-level actions of the model (stepReplay), each one step of the
   implementation. *)
let forwarded =
  [
    "initReplay"; "rNew"; "rKill"; "rRestartHost"; "rMail"; "rBoard";
    "rOrganize"; "rPage"; "rExact"; "rDiscard"; "rRestoreTwice"; "rRestoreKill";
    "rRestoreOrganize";
  ]

(* No fake service: every effect is the implementation's own. *)
module No_fakes = struct
  type t = unit

  let create () = ()
  let apply_effect () requested = Error ("unexpected effect " ^ Yojson.Basic.to_string requested)
  let observe () = []
  let close () = ()
end

let projection = Projection.[ ("s", fields [ ("view", whole) ]) ]

let check () =
  let config =
    P.config
      ~arguments:[ "--experimental-strip-types"; impl (); "--side"; "front" ]
      ~timeout:120.
      ~executable:(Option.value (Sys.getenv_opt "NODE") ~default:"node")
        (* The library requires a kill action; the model has none, so this one
           never occurs in the trace. *)
      ~lifecycle:{ Restart.kills = [ "implementationKill" ]; restarts = [] }
      ~forwarded ()
  in
  P.check config (module No_fakes) projection

let describe = function
  | Conformance.Conformant { steps } -> Printf.sprintf "conformant after %d steps" steps
  | Conformance.Failed { step; message } -> Printf.sprintf "failed at step %d: %s" step message
  | Conformance.Undecided { cause; step; message } ->
      Printf.sprintf "undecided (%s) at %s: %s"
        (Conformance.cause_to_string cause)
        (match step with None -> "no step" | Some value -> string_of_int value)
        message

let trace () =
  match Itf.parse_file (fixture ()) with
  | Ok [ trace ] -> trace
  | Ok _ -> failwith "the scenario must hold exactly one trace"
  | Error message -> failf "the scenario did not parse: %s" message

let test_fixture_actions () =
  List.iter
    (fun (step : Itf.Step.t) ->
      match step.action_name with
      | Some action when List.mem action forwarded -> ()
      | Some action -> Alcotest.failf "action %s is not replayed" action
      | None -> Alcotest.fail "a step without an action")
    (trace ())

(* The native PTY host: the one dune built, unless the caller chose one. *)
let ptyhost () =
  match Sys.getenv_opt "MESH_PTYHOST_CMD" with
  | Some command when String.trim command <> "" -> ()
  | Some _ | None ->
      Unix.putenv "MESH_PTYHOST_CMD"
        (Filename.concat (Sys.getcwd ()) "../../../bin/mesh_ptyhost_main.exe")

(* The state directory of the implementation is its TMPDIR, under which each
   side puts its home and the PTY host's socket: keep it short enough for a
   Unix socket path (108 bytes), whatever directory dune gives (its own
   TMPDIR already takes a third of that). *)
let short_temp_dir () =
  Unix.putenv "TMPDIR" "/tmp";
  Filename.set_temp_dir_name "/tmp"

let test_front_replay () =
  ptyhost ();
  short_temp_dir ();
  match Any_check.run ~trace_id:"replay-scenario" (check ()) (trace ()) with
  | Conformance.Conformant { steps = 22 } -> ()
  | outcome -> Alcotest.failf "the front did not replay the scenario: %s" (describe outcome)

let () =
  Alcotest.run "lifecycle-replay-itf"
    [
      ("scenario", [ Alcotest.test_case "every step is replayed" `Quick test_fixture_actions ]);
      ("front", [ Alcotest.test_case "replays the lifecycle scenario" `Slow test_front_replay ]);
    ]
