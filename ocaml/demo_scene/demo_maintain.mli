(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** [mesh_demo_maintain_main]: local operator maintenance of the stored demo
    archives (it replaces the former Python maintenance script).

    [list] prints the identity and revision metadata of every archive, never
    scene content. [delete] removes exactly one archive of an inactive session
    incarnation, behind the checks of {!Demo_store}: the incarnation is not
    listed by the PTY host, its current revision is the one given and, for
    named demos, the catalog digest is the one [list] printed. It fails closed
    when the PTY host cannot list its sessions. The listing and the removal are
    not atomic together: the operator must not resume the session meanwhile.

    The command is not exposed through the web API or the MCP tools, and it is
    no barrier against shell code that runs as the same user and reads the
    store directly. *)

val usage : string

type env = {
  conf_dir : string;  (** The configuration directory, absolute; [demo-scenes.json] lives in it. *)
  sessions : unit -> Yojson.Safe.t list option;
      (** The rows of the PTY host's [list] reply; [None] when it cannot be reached or does not answer a list. *)
  out : string -> unit;  (** Standard output, text as printed (with its newlines). *)
  err : string -> unit;  (** Standard error, one line without its newline. *)
}

val run : env -> string list -> int
(** [run env args] does the whole command, with the arguments after the program
    name, and returns the exit status: 0 on success, 1 on a refused or failed
    operation, 2 on a command line that does not match {!usage}. *)
