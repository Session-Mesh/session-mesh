(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The request of the [mesh-claude-wake] program: one JSON object on standard
    input, decoded once into a closed variant, answered by one JSON object.
    Unknown operations, unknown or duplicated fields and values of the wrong
    shape are refused ([Error] with a reason, exit 2 with no answer), never
    guessed.

    A caller reads a delivery only from an answer [{"delivers": true}] of a
    program that exited 0; a refusal, an exit other than 0 or any other answer
    is no delivery. Likewise a launch gets the socket only from
    [{"socket": true, "command": ...}]. *)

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
      (** answered with a path only for a directory {!Dir.check} accepts *)
  | Capability of {
      agent : Mesh_agentcap.agent;
      feature : Mesh_agentcap.feature;
    }
  | Entry_args of { agent : Mesh_agentcap.agent; argv : string list }
  | Shell_command_index of { argv : string list }
  | Unrepresentable of verdict_op
      (** A [delivers] or [launch] request, valid JSON without repeated keys,
          that holds a lone surrogate escape (see
          {!Mesh_strict_json.Request_frame}): its paths cannot be read as
          Python would, so none of its fields is read. Answered with the safe
          verdict and the reason [unrepresentable_text]: [{"delivers": false}],
          or [{"socket": false}] with no command (the caller keeps its own). A
          lone surrogate in any other operation is a refusal. *)

and verdict_op = Delivers_op | Launch_op

val decode : string -> (t, string) result

val run : t -> Yojson.Safe.t
(** Executes the request; never raises. When the operation raises, the answer
    is {!failure_answer}. *)

val failure_answer : t -> exn -> Yojson.Safe.t
(** The answer to a request whose operation raised: its verdict field with the
    safe value ([delivers: false], [socket: false] with the command unchanged,
    [cleared: false], [path: null]), [reason: "error"] where a reason is
    expected, and [error] with the exception. *)
