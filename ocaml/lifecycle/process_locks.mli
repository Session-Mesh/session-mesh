(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The process-wide thread locks of the Python modules that own the files of
    [MESH_CONF_DIR]: one lock per module, as Python's module-level
    [threading.Lock], whichever part of the server takes it. The listing
    producer ([front_listing]) and the lifecycle routes ([front_lifecycle])
    write the same files from system threads; with a lock each they would
    interleave their read-modify-write cycles. Not reentrant. *)

val organize : Mutex.t
(** [organize._lock]: taken before the BSD lock of [mesh.json.lock]. *)

val respawn : Mutex.t
(** [respawn._lock]: the recovery snapshot ([sessions-snapshot.json]). *)

val identity : Mutex.t
(** [respawn._identity_thread_lock]: the identity registry
    ([session-identities.json]), before its [lockf]. *)
