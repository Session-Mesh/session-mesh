(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

open Client_intf

module type DEFINITION = sig
  module Preparation : Client_preparation.S
  module Conversation : Client_conversation.S
  module Resume_runtime : Client_resume_runtime.S
  module Executable : Client_executable.S
  module Activity : Client_activity.S
  val manual_resume : Client_intf.manual_argument list option
  val newline : Client_intf.newline
  val scroll_recovery : Client_intf.scroll_recovery
  val agent : Launch_agent.Agent.t
  val capability_agent : Mesh_agentcap.agent
  val history_agent : Mesh_history_state.Agent.t
  val presets : Launch_agent.Preset.t list
  val resumable : Launch_agent.Resumable.t option
  val settings : Mesh_agent_settings.backend option
  module Signal : Client_delivery.S
  val inspection : (Mesh_agent_roots.t -> Mesh_agent.adapter) option
  val owner_mailbox : bool
  val notices : (string * string) list
end

(* These kernels already contain the audited parsing and policy rules. Bind
   them once at declaration time, rather than asking every consumer to repeat
   conversions between the launch, history and capability enumerations. *)
module Make (D : DEFINITION) : CLIENT = struct
  module Preparation = D.Preparation
  module Conversation = D.Conversation
  module Resume_runtime = D.Resume_runtime
  module Executable = D.Executable
  module Activity = D.Activity
  let agent = Some D.agent
  let name = Launch_agent.Agent.to_string D.agent
  let presets = List.map Launch_agent.Preset.to_string D.presets
  module Account = Client_account.Make (struct let name = name end)
  module Host = Client_host.Make (struct let name = name end)
  let () =
    if Mesh_agentcap.agent_name D.capability_agent <> name
       || Mesh_history_state.Agent.to_string D.history_agent <> name
       || Option.fold ~none:false
            ~some:(fun kind -> Launch_agent.Resumable.to_agent kind <> D.agent) D.resumable
    then invalid_arg "Mesh_clients: inconsistent kernel binding"

  module Entry = struct
    let owner_mailbox = D.owner_mailbox
    let matches round process = Mesh_agent_session.kind_of round process = Some name
    let arguments = Mesh_agentcap.entry_args D.capability_agent
    let capability = Mesh_agentcap.status D.capability_agent
  end

  module Launch = struct
    let policy = Client_lifecycle.policy D.agent
    let choose_session ~new_uuid argv =
      if D.agent <> Launch_agent.Agent.Claude then argv, None else
      let sid = new_uuid () in
      argv @ [ "--session-id"; sid ], Some (sid, "launch:session_id")
    let build install ~preset =
      match Launch_agent.Preset.of_string preset with
      | Some kind when List.mem kind D.presets -> (
          match Launch_plan.build install kind with
          | Error _ -> Error Invalid_command
          | Ok plan -> Option.to_result ~none:Invalid_command (Client_command.of_argv (Launch_plan.command plan)))
      | Some _ | None -> Error (Unknown_preset preset)
    let refusal ~preset argv =
      match Launch_agent.Preset.of_string preset with
      | Some kind when List.mem kind D.presets -> Launch_plan.refusal kind argv
      | Some _ | None -> Some "client_preset_mismatch"
    let inject install = Launch_inject.inject install D.agent
    let servers install = Launch_install.servers install D.agent
  end

  module Resume = struct
    let manual_resume = D.manual_resume
    let valid_id = Client_conversation_id.valid D.agent
    let adoption_refusal observed =
      if D.agent = Launch_agent.Agent.Copilot
         && not (G7b_py.eq (G7b_py.get_or_null observed "identity_source") (`String "copilot_hooks"))
      then Some "The conversation of a Copilot running outside the mesh cannot be known (no hook reports it, and a /new or \
        /resume may have changed it since it started): the agent was not stopped"
      else None
    let restore ?strict ~install ~fs ~environ ~home agent context =
      match agent with
      | `Assoc fields when List.assoc_opt "type" fields = Some (`String name) ->
          Restore_launch.resume_argv ?strict ~install ~fs ~environ ~home agent context
      | _ -> Error (G7b_error.bad_request "Client resume declaration mismatch")
    let argv install fs argv conversation =
      match D.resumable with
      | None -> Error (Unsupported_resume name)
      | Some kind ->
          Result.bind
            (Result.map_error (fun error -> Resume_error error)
               (Launch_resume.resume_argv install fs kind argv conversation))
            (fun argv ->
              match Client_command.of_argv (Launch_resume.Arg.render argv) with
              | Some command -> Ok command
              | None -> Error Invalid_resume_command)
  end

  module Observation = struct
    let notices = D.notices
    type t = Mesh_agent_discover.t
    type view = Mesh_agent_discover.view
    let create { home; cache_dir; getenv } =
      Mesh_agent_discover.create ~home ~cache_dir ~getenv
    let view = Mesh_agent_discover.view
    let describe ?claude_profile state view ~pid =
      Mesh_agent_discover.agent_info ?claude_profile state view ~pid ~kind:name
    let flush = Mesh_agent_discover.save_rollout_meta
    let route ~address ~pid ~process_start =
      if D.agent = Launch_agent.Agent.Opencode then
        Client_opencode_route.read_opencode_route ~address ~pid ~process_start
      else None
  end

  module History = struct
    let identity_from_cwd = List.mem D.agent
      [ Launch_agent.Agent.Gemini; Agy; Copilot ]
    type state = Mesh_history_state.state
    type entry = Mesh_history_state.entry
    let agent = D.history_agent
    let initial () = Mesh_history_state.new_state agent
    let export = Mesh_history_state.state_to_json
    let feed_line state line = Mesh_history_readers.feed_line agent state line
    let parse ~rand path previous = Mesh_history_readers.parse ~rand path agent previous
    let stat_stamp path = Mesh_history_readers.stat_stamp path agent
    let size ~path ~sid = Mesh_history_readers.size_of ~path ~sid agent
    let detail index sid = Mesh_history_index.detail index agent sid
    let find index sid = Mesh_history_index.find index agent sid
    let newest index ~cwd ~since ~exclude = Mesh_history_index.newest_for index agent ~cwd ~since ~exclude
    let delete index sid = Mesh_history_index.delete index agent sid
    let holders index sid = List.sort compare (Mesh_history_index.holders index (agent, Some sid))
    let account_detail index sid ~root = Mesh_history_index.account_detail index agent sid ~root
  end

  module Inspection = struct
    let adapter roots =
      match D.inspection with
      | Some create -> Ok (create roots)
      | None -> Error "inspection_protocol_unavailable"
  end

  module Events = struct
    let state_hooks install = Launch_install.state_hooks install D.agent
    let project_hooks install = Launch_install.project_hooks install D.agent
    let timeout install = Launch_install.timeout install D.agent
  end

  module Settings = struct
    let available = Option.is_some D.settings
    let option_groups ~saved argv =
      match D.resumable with
      | None -> Error (Unsupported_settings name)
      | Some kind -> Ok (Launch_grammar.settings_option_groups kind ~saved argv)
    let effort_choices = match D.settings with None -> [] | Some _ -> Mesh_agent_settings.efforts
    let inspect words =
      match D.settings with
      | None -> Error (Unsupported_settings name)
      | Some backend -> Ok (Mesh_agent_settings.inspect backend words)
    let apply ~model ~effort words =
      match D.settings with
      | None -> Error (Unsupported_settings name)
      | Some backend ->
          Result.map_error (fun error -> Settings_error error)
            (Mesh_agent_settings.apply backend ~model ~effort words)
  end

  module Signal = D.Signal
  module Terminal = struct
    let newline = D.newline
    let scroll_recovery = D.scroll_recovery
    let typed_notice = Client_signal.has_terminal Signal.policy
  end

end

module Claude = Make (struct
  let owner_mailbox = true
  let notices = []
  let manual_resume = Some [ Literal "claude"; Literal "--resume"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = No_recovery
  module Activity = Client_activity.Claude
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Claude
  module Preparation = Client_preparation.Claude
  let agent = Launch_agent.Agent.Claude
  let capability_agent = Mesh_agentcap.Claude
  let history_agent = Mesh_history_state.Agent.Claude
  let presets = [ Launch_agent.Preset.Claude ]
  let resumable = Some Launch_agent.Resumable.Claude
  let settings = Some Mesh_agent_settings.Claude
  module Signal = Client_delivery.Claude
  let inspection = Some (Mesh_agent.adapter (module Mesh_agent_claude))
end)

module Codex = Make (struct
  let owner_mailbox = true
  let notices = []
  let manual_resume = Some [ Literal "codex"; Literal "resume"; Conversation ]
  let newline = Line_feed
  let scroll_recovery = Raw_scrollback_on { menu = "paneActions.action.raw"; mobile = "mobile.rawScrollback"; replaced = "terminal.codexRawRequested"; restored = "terminal.codexRawRequested" }
  module Activity = Client_activity.Codex
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Codex
  module Preparation = Client_preparation.Codex
  let agent = Launch_agent.Agent.Codex
  let capability_agent = Mesh_agentcap.Codex
  let history_agent = Mesh_history_state.Agent.Codex
  let presets = [ Launch_agent.Preset.Codex; Codex_yolo ]
  let resumable = Some Launch_agent.Resumable.Codex
  let settings = Some Mesh_agent_settings.Codex
  module Signal = Client_delivery.Codex
  let inspection = Some (Mesh_agent.adapter (module Mesh_agent_codex))
end)

module Opencode = Make (struct
  let owner_mailbox = false
  let notices = [
    "opencode-unsupported", "list.opencodeUnsupportedNotice";
    "opencode-unreadable", "list.opencodeUnreadableNotice" ]
  let manual_resume = Some [ Literal "opencode"; Literal "--session"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = Fullscreen_mouse { menu = "menu.restoreOpenCodeScroll"; mobile = "mobile.openCodeScroll"; replaced = "terminal.openCodeReplaced"; restored = "terminal.openCodeScrollRestored" }
  module Activity = Client_activity.Opencode
  module Executable = Client_executable.Opencode
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Opencode
  module Preparation = Client_preparation.Opencode
  let agent = Launch_agent.Agent.Opencode
  let capability_agent = Mesh_agentcap.Opencode
  let history_agent = Mesh_history_state.Agent.Opencode
  let presets = [ Launch_agent.Preset.Opencode ]
  let resumable = Some Launch_agent.Resumable.Opencode
  let settings = None
  module Signal = Client_delivery.Terminal
  let inspection = None
end)

module Agy = Make (struct
  let owner_mailbox = false
  let notices = []
  let manual_resume = Some [ Literal "agy"; Literal "--conversation"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = Fullscreen_mouse { menu = "menu.restoreAgyScroll"; mobile = "mobile.agyScroll"; replaced = "terminal.agyReplaced"; restored = "terminal.agyScrollRestored" }
  module Activity = Client_activity.Unsupported
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Unsupported
  module Preparation = Client_preparation.Identity
  let agent = Launch_agent.Agent.Agy
  let capability_agent = Mesh_agentcap.Agy
  let history_agent = Mesh_history_state.Agent.Agy
  let presets = [ Launch_agent.Preset.Agy ]
  let resumable = Some Launch_agent.Resumable.Agy
  let settings = None
  module Signal = Client_delivery.Unsupported
  let inspection = None
end)

module Copilot = Make (struct
  let owner_mailbox = false
  let notices = []
  let manual_resume = Some [ Literal "copilot"; Prefixed_conversation "--resume=" ]
  let newline = Ordinary
  let scroll_recovery = Fullscreen_mouse { menu = "menu.restoreCopilotScroll"; mobile = "mobile.copilotScroll"; replaced = "terminal.copilotReplaced"; restored = "terminal.copilotScrollRestored" }
  module Activity = Client_activity.Unsupported
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Unsupported
  module Preparation = Client_preparation.Copilot
  let agent = Launch_agent.Agent.Copilot
  let capability_agent = Mesh_agentcap.Copilot
  let history_agent = Mesh_history_state.Agent.Copilot
  let presets = [ Launch_agent.Preset.Copilot ]
  let resumable = Some Launch_agent.Resumable.Copilot
  let settings = None
  module Signal = Client_delivery.Unsupported
  let inspection = None
end)

module Gemini = Make (struct
  let owner_mailbox = false
  let notices = []
  let manual_resume = Some [ Literal "gemini"; Literal "--resume"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = No_recovery
  module Activity = Client_activity.Unsupported
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Unsupported
  module Preparation = Client_preparation.Gemini
  let agent = Launch_agent.Agent.Gemini
  let capability_agent = Mesh_agentcap.Gemini
  let history_agent = Mesh_history_state.Agent.Gemini
  let presets = [ Launch_agent.Preset.Gemini ]
  let resumable = Some Launch_agent.Resumable.Gemini
  let settings = None
  module Signal = Client_delivery.Terminal
  let inspection = None
end)

module Pi = Make (struct
  let owner_mailbox = true
  let notices = []
  let manual_resume = Some [ Literal "pi"; Literal "--session"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = Fullscreen_mouse { menu = "menu.restorePiScroll"; mobile = "mobile.piScroll"; replaced = "terminal.piReplaced"; restored = "terminal.piScrollRestored" }
  module Activity = Client_activity.Pi
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Pi
  module Conversation = Client_conversation.Pi
  module Preparation = Client_preparation.Pi
  let agent = Launch_agent.Agent.Pi
  let capability_agent = Mesh_agentcap.Pi
  let history_agent = Mesh_history_state.Agent.Pi
  let presets = [ Launch_agent.Preset.Pi ]
  let resumable = None
  let settings = None
  module Signal = Client_delivery.Pi
  let inspection = None
end)

module Vibe = Make (struct
  let owner_mailbox = false
  let notices = []
  let manual_resume = Some [ Literal "vibe"; Literal "--resume"; Conversation ]
  let newline = Ordinary
  let scroll_recovery = No_recovery
  module Activity = Client_activity.Unsupported
  module Executable = Client_executable.Unsupported
  module Resume_runtime = Client_resume_runtime.Unsupported
  module Conversation = Client_conversation.Unsupported
  module Preparation = Client_preparation.Vibe
  let agent = Launch_agent.Agent.Vibe
  let capability_agent = Mesh_agentcap.Vibe
  let history_agent = Mesh_history_state.Agent.Vibe
  let presets = [ Launch_agent.Preset.Vibe ]
  let resumable = Some Launch_agent.Resumable.Vibe
  let settings = None
  module Signal = Client_delivery.Terminal
  let inspection = None
end)

let registry = Client_registry.create [
  (module Claude); (module Codex); (module Opencode); (module Agy);
  (module Copilot); (module Gemini); (module Pi); (module Vibe);
]
let find agent = Client_registry.find registry agent
let named name = Client_registry.named registry name
let preset preset = Client_registry.preset registry preset
