(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type runtime = {
  helpers : Lh_types.config;
  clean_env : (string * string) list;
  home : string;
  resource : string -> string option;
  helper : string option;
}

type profile = {
  environment : Launch_effects.profile;
  id : string;
  revision : string;
  history : string option;
}

type request = {
  command : string;
  cwd : string;
  profile : profile option;
  fresh : bool;
  require_lock : bool;
}

type hooks = G7b_launch.hooks = { id : string option }
type prepared = G7b_launch.prepared = { command : string; notice : string option option; hooks : hooks option }
type runner = request -> prepared G7b_error.r

type activation_request = {
  command : string;
  nonce : string;
  cwd : string;
  account_env : (string * string) list;
}
type activation =
  | Keep_command
  | Optional of (unit -> string G7b_error.r)
  | Required of (unit -> string G7b_error.r)
type activator = activation_request -> activation

module type S = sig
  val create : runtime -> runner
  val activate : runtime -> activator
  val session_cleanup : runtime -> nonce:string -> (unit -> unit) option
end

let unchanged command = { command; notice = None; hooks = None }

let of_lh : 'a Lh_error.r -> 'a G7b_error.r = function
  | Ok v -> Ok v
  | Error (Lh_error.Http { status; text }) ->
      Error ((match status with
        | Lh_error.Bad_request -> G7b_error.bad_request
        | Conflict -> G7b_error.conflict
        | Service_unavailable -> G7b_error.unavailable) text)
  | Error (Lh_error.Gemini_settings_refused _ as e) ->
      Error (G7b_error.Http { status = Service_unavailable;
        text = Some (Lh_error.text e); cls = Gemini_settings_refused })
  | Error (Lh_error.Crash text) -> Error (G7b_error.Crash text)

let environment runtime (request : request) =
  let environ = Lh_types.Env.to_list runtime.helpers.process_env in
  match request.profile with
  | None -> environ
  | Some profile -> Launch_effects.profile_environ ~environ profile.environment

module Identity : S = struct
  let create _ (request : request) = Ok (unchanged request.command)
  let activate _ _ = Keep_command
  let session_cleanup _ ~nonce:_ = None
end

module Claude : S = struct
  include Identity
  let session_cleanup runtime ~nonce = Some (fun () ->
    match (Mesh_wake_types.Nonce.of_string nonce,
           Option.bind (runtime.resource "claude-wake-directory") Mesh_wake_types.Abs_path.of_string) with
    | Some nonce, Some directory ->
        (match Mesh_wake_types.Dir.check directory with
         | Some dir -> Mesh_claude_wake.clear_socket dir nonce | None -> ())
    | _ -> ())
  let activate runtime (request : activation_request) = Optional (fun () ->
    let command = request.command in
    let extra = request.account_env in
    let env = List.filter (fun (key, _) -> not (List.mem_assoc key extra)) runtime.clean_env @ extra in
    match (Launch_shlex.split command, Mesh_wake_types.Nonce.of_string request.nonce,
           Option.bind (runtime.resource "claude-wake-directory") Mesh_wake_types.Abs_path.of_string) with
    | Ok argv, Some nonce, Some directory ->
        let board =
          if Lh_common.is_executable runtime.helpers.sys (Launch_install.board runtime.helpers.install)
             && Launch_effects.claude_board_entry argv then Mesh_claude_wake.Board_entry_present
          else Mesh_claude_wake.Board_entry_absent
        in
        Ok (match Mesh_claude_wake.launch_command
          ~context:(Mesh_claude_policy.default_context ~session_env:env)
          ~command ~nonce ~directory ~cwd:request.cwd ~board with
          | Socket_added command -> command
          | Kept _ -> command)
    | Error _, _, _ | Ok _, None, _ | Ok _, Some _, None -> Ok command)
end

module Codex : S = struct
  include Identity
  let create runtime (request : request) =
    Result.map unchanged (Launch_effects.prepare_codex_hook_trust
      ~trusted_executable:(fun () ->
        Launch_effects.codex_hook_trust_executable runtime.helpers.sys runtime.clean_env)
      request.command)
end

module Gemini : S = struct
  include Identity
  let create runtime (request : request) =
    Result.map (fun (line : Lh_types.Shell_line.t) -> unchanged (line :> string))
      (of_lh (Lh_gemini.gemini_command runtime.helpers request.command))
end

module Copilot : S = struct
  include Identity
  let create runtime (request : request) =
    Result.map (fun (line : Lh_types.Shell_line.t) -> unchanged (line :> string))
      (of_lh (Lh_copilot.copilot_command runtime.helpers request.command))
end

module Vibe : S = struct
  include Identity
  let create runtime (request : request) =
    Result.map (fun (launch : Lh_vibe.launch) -> {
      command = (launch.command :> string); notice = None;
      hooks = Some { id = Option.map Lh_vibe.Launch_id.to_string launch.hooks };
    }) (of_lh (Lh_vibe.prepare_vibe runtime.helpers request.command ~cwd:request.cwd))
end

module Opencode : S = struct
  include Identity
  let create runtime =
    let cache = Lh_opencode.cache () in
    fun (request : request) ->
      let prepared = {
        (Lh_opencode.default_request runtime.helpers ~command:request.command) with
        cwd = request.cwd; env = Lh_types.Env.of_list (environment runtime request);
        fresh = request.fresh; require_v2 = Option.is_some request.profile;
        profile = Option.map (fun (profile : profile) -> {
          Lh_opencode.id = profile.id; context_revision = profile.revision;
        }) request.profile;
        require_lock = request.require_lock; helper = runtime.helper;
      } in
      Result.map (fun ((line : Lh_types.Shell_line.t), notice) -> {
        command = (line :> string);
        notice = Some (Option.map Lh_opencode.notice_to_string notice); hooks = None;
      }) (of_lh (Lh_opencode.opencode_command runtime.helpers cache prepared))
end

module Pi : S = struct
  include Identity
  let create runtime (request : request) =
    match runtime.resource "pi-extension" with
    | None -> Error (G7b_error.Crash "Missing client extension")
    | Some extension ->
        Result.bind (of_lh (Lh_pi.pi_runtime runtime.helpers
          (Lh_types.Env.of_list (environment runtime request)))) @@ fun pi ->
        Result.map unchanged (Launch_effects.pi_command ~extension
          ~selected_transcript:(Restore_launch.selected_pi_transcript
            ~environ:(Lh_types.Env.to_list runtime.helpers.process_env) ~home:runtime.home)
          ~runtime:pi ~session_dir:(Option.bind request.profile (fun p -> p.history))
          request.command)
end
