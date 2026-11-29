(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The request of the [mesh-claude-wake] program: one JSON object on standard
    input, decoded once into a closed variant, answered by one JSON object.
    Unknown operations, unknown or duplicated fields and values of the wrong
    shape are refused ([Error] with a reason), never guessed. *)

open Mesh_wake_types

type t =
  | Delivers of {
      argv : string list;
      cwd : string;
      env : (string * string) list;
    }
  | Launch of {
      command : string;
      nonce : Nonce.t;
      directory : Abs_path.t;
      cwd : string;
      env : (string * string) list;
      board : Mesh_claude_wake.board_entry;
    }
  | Clear_socket of { directory : Abs_path.t; nonce : Nonce.t }
  | Socket_path of { directory : Abs_path.t; nonce : Nonce.t }
  | Capability of {
      agent : Mesh_agentcap.agent;
      feature : Mesh_agentcap.feature;
    }
  | Entry_args of { agent : Mesh_agentcap.agent; argv : string list }
  | Shell_command_index of { argv : string list }

val decode : string -> (t, string) result

val run : t -> Yojson.Safe.t
(** Executes the request; never raises. *)
