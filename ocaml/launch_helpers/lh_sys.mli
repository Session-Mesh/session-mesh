(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Every effect of the launch helpers: the file system, the programs they
    probe, randomness, the process's own state, the accounts helper and
    OpenCode's conversation store. {!unix} is the real one; the tests build an
    in-memory one. Paths are the strings Python passes to the system call. *)

type kind = Regular | Directory | Symlink | Other_kind

type stat = {
  kind : kind;
  perm : int;  (** The permission bits. *)
  uid : int;
  dev : int;
  ino : int;
  size : int;
  mtime : float;
  ctime : float;
}

type 'a r = ('a, Lh_os_error.t) result

(** What [open(path, O_RDONLY | O_NONBLOCK ...)] then [fstat] found: a special
    file is never read (so a FIFO never blocks). *)
type opened =
  | Directory_fd of { fd : int }
      (** The descriptor's number: [os.fdopen] refuses a directory with
          [IsADirectoryError] naming it. *)
  | Not_regular
  | Regular of { size : int; data : string }
      (** [data]: at most [max + 1] bytes from the start. *)

type run_error =
  | Run_failed
      (** [OSError] or [SubprocessError] (a non-zero exit, a timeout). *)
  | Undecodable  (** The output is not UTF-8 ([UnicodeDecodeError]). *)

type t = {
  stat : string -> stat r;  (** Follows links. *)
  lstat : string -> stat r;
  access_x : string -> bool;  (** [os.access(path, os.X_OK)]. *)
  readlink : string -> string r;
  readdir : string -> string list r;  (** [os.listdir] order, no [.] or [..]. *)
  mkdir : string -> int -> unit r;
  chmod : string -> int -> unit r;
  symlink : target:string -> string -> unit r;
  unlink : string -> unit r;
  rmdir : string -> unit r;
  rename : string -> string -> unit r;
  open_read : string -> max:int -> opened r;
      (** Opened without blocking and without becoming the controlling terminal,
          judged on the descriptor. *)
  write_new : string -> perm:int -> string -> unit r;
      (** [O_WRONLY | O_CREAT | O_EXCL], then the bytes. [O_EXCL] never follows
          a link (what Python's extra [O_NOFOLLOW] asks). *)
  candidate_name : unit -> string;
      (** The next name of [tempfile._get_candidate_names()]: 8 characters of
          [a-z0-9_]. *)
  realpath : string -> string;  (** [os.path.realpath] (not strict). *)
  getcwd : unit -> string;
  home : unit -> string;
      (** [Path.home()]: the process's [HOME], else the password database. *)
  expanduser : string -> string option;
      (** [Path.expanduser()], from the process's [HOME]; [None] when Python
          raises [RuntimeError] (an unknown [~user]). *)
  getuid : unit -> int;
  geteuid : unit -> int;
  token_hex : int -> string;  (** [secrets.token_hex(n)]. *)
  run :
    argv:string list ->
    env:(string * string) list ->
    cwd:string ->
    timeout:float ->
    (string, run_error) result;
      (** [subprocess.run(argv, stdin=DEVNULL, capture_output=True, text=True,
           timeout=..., check=True, cwd=..., env=...)]: the standard output. *)
  accounts_capability : helper:string -> Yojson.Safe.t option;
      (** [server._accounts_program("opencode-launch-capabilities",
           program=helper)]: the helper's JSON object, [None] on
          [AccountsUnavailable]. *)
  opencode_session_exists : string -> (string * string) list -> bool;
      (** [discover.opencode_session_exists(id, environ)]: OpenCode's store
          ([Mesh_agent_discover.opencode_session_exists]; the caller provides
          it). *)
}

val unix :
  process_env:(string * string) list ->
  opencode_session_exists:(string -> (string * string) list -> bool) ->
  t
(** The real system. [process_env] is the server's [os.environ] (the accounts
    helper runs with [work_child_env()] of it). *)

val work_child_env : (string * string) list -> (string * string) list
(** [server.work_child_env]: [HOME] and [WL_HOME] when set, then [PATH] with
    only its absolute entries (left out when none is). *)

val capability_of_answer : int -> string -> Yojson.Safe.t option
(** [_accounts_program]'s reading of the helper's exit status and output: the
    decoded object when the status is 0 and the output a JSON object. *)
