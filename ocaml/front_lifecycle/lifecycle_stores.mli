(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The real stores of the lifecycle libraries, on the files server.py uses
    under [MESH_CONF_DIR]: [mesh.json] ([organize.py]: an in-process lock,
    then a BSD [flock] on [mesh.json.lock]), [sessions-snapshot.json]
    ([respawn.py]: an in-process lock) and the conversation-name registry
    ([conversation-names.json], the protocol [mesh-history
    --conversation-names] serves, run in this process).

    Every function blocks: call it from a system thread, as server.py runs
    the modules through [asyncio.to_thread]. *)

type json = Yojson.Safe.t

(** A configuration directory: [MESH_CONF_DIR] as [meshpaths.py] reads it.
    Built once, by the front's configuration. *)
type conf_dir

val conf_dir : string -> conf_dir
val conf_dir_path : conf_dir -> string

val log : string -> unit
(** [print(..., flush=True)]: a line on standard output. *)

(** {1 organize.py} *)

module Organize_store : Organize_core.STORE with type t = conf_dir
module Wall_clock : Organize_core.CLOCK
(** [time.time()]. *)

module Organize : module type of Organize_core.Make (Organize_store) (Wall_clock)

(** {1 respawn.py's snapshot} *)

module Respawn_store : Respawn_snapshot.STORE with type t = conf_dir
module Respawn : module type of Respawn_snapshot.Make (Respawn_store)

(** {1 The conversation-name registry ([fsutil.conversation_optional])} *)

type conversation =
  | Result of json  (** [{"version": 1, "result": ...}]: the result. *)
  | Registry_unreadable
      (** [ConversationRegistryUnreadable]: logged, the operation skipped,
          the file preserved ([conversation_optional] returns [None]). *)

val conversation : conf_dir -> op:string -> (string * json) list -> (conversation, string) result
(** [fsutil.conversation_optional(op, **fields)]: the request
    [{"version": 1, "op": op, **fields}] written as [native_frame] writes
    it ([json.dumps(..., ensure_ascii=False, allow_nan=False,
    separators=(",", ":"))]) and served by [Conversation_protocol.handle]
    on [<conf_dir>/conversation-names.json]. [Error] is the [RuntimeError]
    of a reply of another shape (a failed or uncertain write). *)
