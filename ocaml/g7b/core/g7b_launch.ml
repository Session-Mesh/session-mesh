(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type vibe = { vibe_command : string; hooks : string option }

module Phase = struct
  type t = { check : unit -> unit G7b_error.r; mutable started : bool }

  let make ~check = { check; started = false }
  let effect_started p = p.started
  let set_effect_started p v = p.started <- v
end

let check_active = function
  | None -> Ok ()
  | Some (p : Phase.t) -> (
      match p.check () with
      | Ok () -> Ok ()
      | Error _ -> Error (G7b_error.conflict "Account migration or switch context changed; inspect the session"))

type start = {
  base : string;
  cwd : string;
  command : string option;
  agent : string option;
  known_agent : string option;
  keep : int;
  notice : string option;
  vibe : vibe option;
  exact : bool;
  nonce : string option;
  conversation : (string * string * string) option;
  account : string option;
  account_env : Yojson.Safe.t option;
  account_revision : string option;
  default_context_revision : string option;
  fresh : bool;
  standby_phase : Phase.t option;
}

let start ~base ~cwd =
  {
    base;
    cwd;
    command = None;
    agent = None;
    known_agent = None;
    keep = 32;
    notice = None;
    vibe = None;
    exact = false;
    nonce = None;
    conversation = None;
    account = None;
    account_env = None;
    account_revision = None;
    default_context_revision = None;
    fresh = false;
    standby_phase = None;
  }

let opt f = function Some v -> f v | None -> `Null
let str s = `String s

let start_to_json s : Yojson.Safe.t =
  `Assoc
    [
      ("base", str s.base); ("cwd", str s.cwd); ("command", opt str s.command); ("agent", opt str s.agent);
      ("known_agent", opt str s.known_agent); ("keep", `Int s.keep); ("notice", opt str s.notice);
      ("vibe", opt (fun v -> `List [ str v.vibe_command; opt str v.hooks ]) s.vibe); ("exact", `Bool s.exact);
      ("nonce", opt str s.nonce);
      ("conversation", opt (fun (a, b, c) -> `List [ str a; str b; str c ]) s.conversation);
      ("account", opt str s.account); ("account_env", opt Fun.id s.account_env);
      ("account_revision", opt str s.account_revision);
      ("default_context_revision", opt str s.default_context_revision); ("fresh", `Bool s.fresh);
      ("standby_phase", `Bool (Option.is_some s.standby_phase));
    ]

let in_place_agents = [ "claude"; "codex"; "opencode"; "gemini"; "copilot"; "vibe" ]

let gemini_in_home =
  "Gemini CLI is not started in the home directory: it would take the real ~/.gemini for a project folder \
   (settings loaded twice, hooks run twice, ~/.agents/skills not found). Choose a subfolder."

let outside_workspace_roots = "Folder outside the allowed workspace roots"
let name_taken = "Name already taken"
let default_account = "default"
