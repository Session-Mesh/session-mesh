(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Must not compile: a snapshot entry built without valid_entry (an unchecked name and argv). *)
module R = Respawn_snapshot

let forged (org : R.org) : R.entry =
  {
    R.name = Obj.magic "--help";
    cwd = "relative";
    created = `Int 1;
    agent = None;
    cmd = None;
    lost_at = None;
    org;
    account = None;
    account_context_revision = None;
    default_context_revision = None;
    restoring = None;
  }
