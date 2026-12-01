(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's labels and folders, read for [mesh-attach -l]
    ([organize.view(sessions, prune=False)]): the file [mesh.json] of the
    configuration directory, read under the same [flock] the server takes, with
    the same side effects (the directory and [mesh.json.lock] are created; a
    file that is not a valid document is set aside as
    [mesh.json.corrupt-<seconds>]). Nothing is ever written to [mesh.json]
    itself. *)

val load : conf_dir:string -> now:(unit -> float) -> Organize_core.data
(** An unreadable or malformed file is set aside and gives the empty document.
*)

type shown = { label : string option; folder : string option }

val entries_are_objects : Organize_core.data -> bool
(** Whether every entry of the document is an object: [view] indexes them (the
    script raises on another value, before listing anything). *)

val shown : Organize_core.data -> string -> shown
(** What [mesh-attach -l] shows beside a session of this name: the label and the
    folder when they are set (Python truthiness), as text. *)
