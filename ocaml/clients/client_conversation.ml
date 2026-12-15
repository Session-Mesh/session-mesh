(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type error = Missing_root of string | Invalid_profile

module type S = sig
  type context
  val configuration_layout : (string * string) option
  val context : home:string -> environ:(string * string) list -> Yojson.Safe.t ->
    (context, error) result
  val exists : context -> sid:string -> bool
  val found_in_root : root:string option -> sid:string -> bool
end

let field name = function `Assoc fields -> List.assoc_opt name fields | _ -> None
let root name json =
  match Option.bind (field "roots" json) (field name) with
  | Some (`String path) -> Ok path
  | _ -> Error (Missing_root name)

module Configuration (D : sig
  val name : string
  val configuration_layout : (string * string) option
end) : S = struct
  type context = string
  let configuration_layout = D.configuration_layout
  let context ~home:_ ~environ:_ json = root "config" json
  let found_in_root ~root ~sid = Restore_launch.conversation_found_in_root ~root ~kind:D.name ~sid
  let exists path ~sid = found_in_root ~root:(Some path) ~sid
end

module Claude = Configuration (struct
  let name = "claude"
  let configuration_layout = Some ("CLAUDE_CONFIG_DIR", ".claude")
end)
module Codex = Configuration (struct
  let name = "codex"
  let configuration_layout = Some ("CODEX_HOME", ".codex")
end)
module Unsupported = Configuration (struct
  let name = ""
  let configuration_layout = None
end)

module Pi : S = struct
  type context = { home : string; environ : (string * string) list; history : string }
  let configuration_layout = None
  let context ~home ~environ json =
    Result.map (fun history -> { home; environ; history }) (root "history" json)
  let exists context ~sid =
    Restore_launch.pi_session_path ~environ:context.environ ~home:context.home sid (Some context.history) <> None
  let found_in_root ~root:_ ~sid:_ = false
end

module Opencode : S = struct
  type context = { home : string; environ : (string * string) list }
  let configuration_layout = None
  let context ~home ~environ json =
    match Launch_effects.profile_of_json json with
    | None -> Error Invalid_profile
    | Some profile -> Ok { home; environ = Launch_effects.profile_environ ~environ profile }
  let exists context ~sid =
    Mesh_agent_discover.opencode_session_exists ~home:context.home ~environ:context.environ sid
  let found_in_root ~root:_ ~sid:_ = false
end
