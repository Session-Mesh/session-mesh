(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* A ninth client with its own types. No builtin client is included, and no
   legacy agent/preset/history enum is extended to register this module. *)
module Client : Client_intf.CLIENT = struct
  module Host = struct
    let kernel_names = [ "fixture-cli" ]
    let argv_matches = function "fixture-cli" :: _ -> true | _ -> false
    let stop_requires_identity = true
    let idle_input = false
  end
  module Account = struct
    let profile_policy = None
    let restart_refusal ~native:_ = None
    let managed_launch = false
    let managed_reference ~preset:_ _ = false
    let default_launch_context ~environ:_ = None
    type target = string
    type source = int
    let target _ ~account:_ ~revision:_ ~configuration_only:_ = Ok "fixture-target"
    let observe_source _ ~account:_ ~revision:_ ~configuration_only:_ ~observed:_ ~source:_ = Ok 71
    let target_json target = `String target
    let source_json source = `Int source
    let profiles_idle _ ~roots:_ = false
    let receipt_peer_matches ~proc:_ ~identity:_ ~observed:_ ~shell_pid:_ ~context:_ = false
  end
  module Activity = struct
    let idle_support = Client_activity.Observable
    let idle_refusal = None
    let resource_observable = false
    let looks_idle ~now:_ ~status ~updated:_ = status = Some "fixture-rest"
    let looks_idle_json ~wall:_ agent = Ok (G7b_py.get_or_null agent "status" = `String "fixture-rest")
  end
  module Executable = Client_executable.Unsupported
  module Resume_runtime = struct
    type prepared = string
    let prepare (runtime : Client_preparation.runtime) _ = Ok runtime.home
    let command _ home ~command ~session_dir:_ = Ok (home ^ ":" ^ command)
  end
  module Conversation = struct
    type context = string
    let configuration_layout = None
    let context ~home ~environ:_ _ = Ok home
    let exists home ~sid = home = "/fixture" && sid = "owned-conversation"
    let found_in_root ~root:_ ~sid:_ = false
  end
  module Preparation = struct
    let session_cleanup _ ~nonce:_ = None
    let activate _ (request : Client_preparation.activation_request) =
      Client_preparation.Required (fun () -> Ok ("fixture-activation " ^ request.command))
    let create _ (request : Client_preparation.request) =
      Ok { Client_preparation.command = "fixture-wrapper " ^ request.command;
           notice = Some (Some "fixture-prepared"); hooks = None }
  end
  let agent = None
  let name = "fixture-cli"
  let presets = [ "fixture-cli" ]
  module Entry = struct
    let owner_mailbox = false
    let matches round (process : Mesh_agent_round.process) =
      match Mesh_agent_round.argv round process.pid with
      | "fixture-cli" :: _ -> true
      | _ -> false
    let arguments = function "fixture-cli" :: args -> Some args | _ -> None
    let capability = function
      | Mesh_agentcap.Resume -> Mesh_agentcap.Supported
      | Board_mcp | History | Structured_output -> Mesh_agentcap.Unavailable
  end
  module Launch = struct
    let policy = { G7b_launch.default_client_policy with in_place = G7b_launch.Always }
    let choose_session ~new_uuid:_ argv = argv, None
    let build _ ~preset =
      if preset = name then Ok (Option.get (Client_command.of_argv [ name; "start" ]))
      else Error (Client_intf.Unknown_preset preset)
    let refusal ~preset _ = if preset = name then None else Some "fixture_preset_mismatch"
    let inject _ argv = Ok argv
    let servers _ = []
  end
  module Resume = struct
    let manual_resume = Some [ Client_intf.Literal name; Literal "resume"; Conversation ]
    let valid_id sid = sid = "owned-conversation"
    let adoption_refusal _ = None
    let restore ?strict:_ ~install:_ ~fs:_ ~environ:_ ~home agent _ =
      match agent with
      | `Assoc fields -> (match List.assoc_opt "session_id" fields with
          | Some (`String sid) -> Ok [ name; "restore"; home; sid ]
          | _ -> Error (G7b_error.bad_request "Session ID not found"))
      | _ -> Error (G7b_error.bad_request "Session ID not found")
    let argv _ _ _ conversation =
      Ok (Option.get (Client_command.of_argv [ name; "resume"; Launch_argv.conversation_text conversation ]))
  end
  module Observation = struct
    let notices = [ "fixture-observation-unavailable", "fixture.observationUnavailable" ]
    type t = { home : string; mutable rounds : int }
    type view = { source : string; generation : int }
    let create (env : Client_intf.environment) = { home = env.home; rounds = 0 }
    let view state _ =
      state.rounds <- state.rounds + 1;
      { source = state.home; generation = state.rounds }
    let describe ?claude_profile:_ _ view ~pid =
      [ ("fixture_home", `String view.source); ("fixture_generation", `Int view.generation); ("pid", `Int pid) ]
    let flush _ = ()
    let route ~address:_ ~pid:_ ~process_start:_ = None
  end
  module Inspection = struct let adapter _ = Error "fixture_inspection_unavailable" end
  module History = struct
    let identity_from_cwd = true
    type state = { mutable lines : int }
    type entry = int
    let initial () = { lines = 0 }
    let export state = `Assoc [ ("fixture_lines", `Int state.lines) ]
    let feed_line state _ = state.lines <- state.lines + 1
    let parse ~rand:_ _ previous = previous
    let stat_stamp _ = None
    let size ~path:_ ~sid:_ = 0
    let detail _ _ = None
    let find _ _ = None
    let newest _ ~cwd:_ ~since:_ ~exclude:_ = None
    let delete _ _ = Error Mesh_history_index.Unsupported
    let holders _ _ = []
    let account_detail _ _ ~root:_ = None
  end
  module Events = struct
    let state_hooks _ = []
    let project_hooks _ = []
    let timeout _ = None
  end
  module Settings = struct
    let available = false
    let option_groups ~saved:_ _ = Error (Client_intf.Unsupported_settings name)
    let effort_choices = []
    let inspect _ = Error (Client_intf.Unsupported_settings name)
    let apply ~model:_ ~effort:_ _ = Error (Client_intf.Unsupported_settings name)
  end
  module Signal = struct
    type t = { home : string; mutable sent : int }
    let create runtime = { home = (Client_delivery.environment runtime).home; sent = 0 }
    let policy = Client_signal.Native_only (Client_extension name)
    let send state (_request : Mesh_agent_wake.request) =
      state.sent <- state.sent + 1;
      { Client_delivery.delivery = Client_signal.Received {
          Mesh_agent_wake.ok = true; accepted = true;
          reason = Some (Printf.sprintf "%s:%d" state.home state.sent);
        }; definite_refusal = false }
    let observe _ _ = ()
    let target _ _ = { Client_delivery.readiness = Ready; extras = [] }
    let unconfirmed _ = []
    let note_inbox_read _ ~name:_ ~created:_ = ()
    let sweep _ = ()
    let next_expiry _ = None
    let close _ = ()
    let connect _ _ = Error Client_delivery.Stream_unsupported
    let acknowledge _ _ _ = false
  end
module Terminal = struct
  let typed_notice = false
  let newline = Client_intf.Line_feed
  let scroll_recovery = Client_intf.Fullscreen_mouse {
    menu = "fixture.menu"; mobile = "fixture.mobile";
    replaced = "fixture.replaced"; restored = "fixture.restored" }
end
end
