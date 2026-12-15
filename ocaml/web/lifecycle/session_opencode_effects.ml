(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

module Proc = Client_proc
module Ctx = Account_context.Make (Proc)

let crash m = raise (G7b_py.Crash m)

let environ_json = Opencode_transfer_io.environ_json
let environ_of_json = Opencode_transfer_io.environ_of_json
let profile_environ = Opencode_transfer_io.profile_environ
let profiles_idle = Opencode_transfer_io.profiles_idle

(* agentmcp.opencode_resolved(environ): (executable, int(version.split(".", 1)[0])) *)
let resolved (resolution : Client_executable.resolution) =
  (Option.fold ~none:`Null ~some:(fun path -> `String path) resolution.executable,
   Option.fold ~none:`Null ~some:(fun first ->
     match int_of_string_opt first with Some n -> `Int n | None -> `Intlit first) resolution.major_decimal)

(* agentmcp.opencode_version(executable, environ): os.path.realpath of a value that is not a path raises *)
let executable_path executable =
  match executable with
  | `String exe -> exe
  | _ -> crash "TypeError: expected str, bytes or os.PathLike object"

let version = function Some value -> `String value | None -> `Null

let with_transfer_storage = Opencode_transfer_io.with_transfer_storage
let process_environment = Opencode_transfer_io.process_environment
let read_route = Opencode_transfer_io.read_route ~read:Listing_routes.read_opencode_route
let peer_matches = Opencode_transfer_io.peer_matches
let write_atomic = Opencode_transfer_io.write_atomic
let resume_listener = Opencode_transfer_io.resume_listener
