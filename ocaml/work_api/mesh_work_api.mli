(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The owner's relay to the native work programs and to the project host.

    {b Work} ([POST /api/work/v1]): the request body is the standard input of
    [work-read --request], or of [work-write --request] for a write
    operation, and the program's one JSON line is the reply. A write is
    accepted only from the owner's signed-in browser and with a JSON content
    type; the programs check the rest themselves.
    {b pre} the {!caller} says what the front proved: no [Authorization]
    header and a valid owner cookie, or not.
    {b post} the program ran from the installation (never [PATH]), in a
    private process group killed on every path out, with the environment of
    {!child_env} (no token, no session variable), under a deadline and a 2 MiB
    line bound, at most four at a time.
    {b violators} a write from a bearer or without the cookie, a program found
    through [PATH]. *)

type json = Yojson.Safe.t

type reply = { status : int; content_type : string; cache_control : string option; body : string }
(** [content_type] is the whole [Content-Type] value aiohttp writes: with
    [; charset=utf-8] for [web.json_response] and a text, without it for
    [web.Response(body=..., content_type="application/json")]. *)

(** {1 The caller} *)

type caller = private { owner_browser : bool; content_type : string }

val caller : authorization_header:bool -> owner_cookie:bool -> content_type_header:string option -> caller
(** [owner_browser] is [_require_owner_cookie]'s condition: no
    [Authorization] header at all, even an empty one, and the owner cookie.
    [content_type] is aiohttp's [request.content_type]: the lower-cased MIME
    type without parameters, [application/octet-stream] when absent. *)

(** {1 Programs} *)

type program = Work_read | Work_write

val program_name : program -> string

val write_ops : string list
(** The operations that are writes. *)

type refusal =
  | Unauthorized  (** 401, empty body: a write without the owner's browser. *)
  | Unsupported_media_type  (** 415. *)

val program_of_body : caller -> string -> (program, refusal) result
(** [work_program]: a body whose [op] is a write operation selects
    [work-write] (and requires the owner's browser and [application/json]);
    anything else, including a body that is not an object, [work-read] (the
    program refuses it). *)

val child_env : getenv:(string -> string option) -> (string * string) list
val child_env_read : getenv:(string -> string option) -> (string * string) list
(** [HOME] and [WL_HOME] when set, and the absolute entries of [PATH] (when
    there is one). *)

(** {1 Finding the program} *)

type installation = {
  getenv : string -> string option;
  home : string;  (** [Path.home()], for the default opam root. *)
  install_dir : string;  (** The directory of the server's modules. *)
}

val runtime_bin : installation -> (string, [ `Not_absolute ]) result
(** [agentmcp.runtime_bin]: [MESH_BIN_DIR] normalised, which must be absolute;
    else [<install_dir>/bin]. *)

val switch_bin : installation -> string
(** [agentmcp.switch_bin]. *)

val helper_command : installation -> string -> (string option, [ `Not_absolute ]) result
(** [fsutil.helper_command]: [MESH_<PROGRAM>_CMD] when set (an absolute
    regular file or nothing), else the first of the runtime bin and, when
    [MESH_BIN_DIR] is unset, the switch bin that holds the program. *)

(** {1 The route} *)

type t

val create : clock:_ Eio.Time.clock -> mgr:_ Eio_unix.Process.mgr -> installation -> t
(** Four slots; the deadline from [MESH_WORK_READ_TIMEOUT] ([\d{1,5}(\.\d+)?],
    else 5 seconds), at least 30 seconds for a write. *)

val body_max : int
(** 16384. *)

val timeout_of : (string -> string option) -> float
(** The deadline of a read from [MESH_WORK_READ_TIMEOUT]: [\d{1,5}(\.\d+)?], else (or zero) 5 seconds. *)

type outcome = Reply of reply | Refused of refusal | Internal_error

val relay : t -> caller -> body:string -> outcome
(** [api_work] after the body was read ([body] has at most [body_max + 1]
    bytes; one more is refused unread): 400 [invalid_input] unless it starts
    with ['{'] after white space; the refusals of {!program_of_body}; 503
    [not_available] when the program is not installed; 503 [busy]; then the
    program's line with the status of its exit code (0: 200, 2: 400, 3: 404,
    8: 409, other: 502), 502 [internal] without a complete line or after a
    signal, 502 [output_too_large], 504 [timeout], 503 [not_available] when it
    cannot start. [Internal_error] is the unhandled [ValueError] of a
    [MESH_BIN_DIR] that is not absolute (a 500). *)

val exit_status : int -> int
(** The HTTP status of an exit code. *)

(** {1 The project host relay} *)

module Projects : sig
  val body_max : int
  (** 128 KiB. *)

  val host_ops : string list

  type host_error = { http_status : int; text : string }

  type outcome =
    | Reply of reply
    | Rejected of reply  (** 400 or 413. *)
    | Host_failed of host_error

  val relay : host:(json -> (json, host_error) result) -> body:string -> outcome
  (** [api_projects]: a body of at most 128 KiB, one JSON object whose [op] is
      one of {!host_ops}, answered with the host's reply as JSON. *)
end
