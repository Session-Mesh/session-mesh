(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The messages of the local session extension, version 1
    (docs/local-extension.md), as closed OCaml values, and their codec on the
    frames of {!Mesh_jsonl_rpc_envelope}.

    The set is closed: a request whose [op] is not one of the eight below is
    [unknown_op]; a known operation with a missing, extra or ill-typed field is
    [bad_request]. Nothing here reads a socket or decides a permission
    ({!Lx_grants} does). *)

val version : int
(** [1], the envelope's version ({!Mesh_jsonl_rpc_envelope.version}). *)

(** The resource bounds of the contract. A server refuses past them with
    [limit], [too_large] or [slow_consumer]; it never truncates a frame. *)
module Bounds : sig
  val request_line_bytes : int
  (** 16 KiB: one client line. *)

  val response_line_bytes : int
  (** 128 KiB: one server line. *)

  val chunk_bytes : int
  (** 32 KiB: decoded bytes of one [output.data]. *)

  val streams_per_connection : int
  (** 4. *)

  val streams_per_client : int
  (** 8. *)

  val connections_per_client : int
  (** 4. *)

  val connections_total : int
  (** 16. *)

  val connections_unpaired : int
  (** 4. *)

  val in_flight_per_connection : int
  (** 8 requests in progress. *)

  val list_rows : int
  (** 256 rows in one [sessions.list]. *)

  val stream_queue_bytes : int
  (** 1 MiB pending per stream. *)

  val connection_queue_bytes : int
  (** 4 MiB pending per connection. *)

  val writer_stall_seconds : float
  (** 10 s without write progress. *)

  val stop_drain_seconds : float
  (** 3 s, on a stop, for the last frames to be written. *)

  val hello_seconds : float
  (** 5 s for the first request, [hello]. *)

  val clients : int
  (** 16 paired clients. *)

  val grants_per_client : int
  (** 64 session grants per client. *)

  val pending_pairings : int
  (** 4 pairing requests waiting. *)

  val pairing_seconds : int
  (** 120 s for the operator to answer. *)

  val pairing_code_length : int
  (** 8 characters. *)

  val label_bytes : int
  (** 64: a client's label or name. *)

  val session_name_bytes : int
  (** 256. *)

  val client_id_bytes : int
  (** 64. *)

  val secret_length : int
  (** 43: 256 bits in unpadded base64url. *)

  val input_bytes : int
  (** 8 KiB: decoded bytes of one [input.send]. *)

  val input_rate_connection : int
  (** 64 KiB of input per second on one connection. *)

  val input_rate_client : int
  (** 128 KiB of input per second for one client, all its connections. *)

  val resize_rate_connection : int
  (** 10 [terminal.resize] per second on one connection. *)

  val resize_rate_client : int
  (** 20 [terminal.resize] per second for one client. *)

  val terminal_rows : int * int
  (** 2 to 1000 rows in a [terminal.resize]. *)

  val terminal_cols : int * int
  (** 2 to 1000 columns in a [terminal.resize]. *)

  val writers_per_connection : int
  (** 4 incarnations a connection writes to at a time. *)

  val writers_per_client : int
  (** 8 incarnations a client writes to at a time. *)

  val writer_idle_seconds : float
  (** 30 s: a writer that sent nothing for this long is closed. *)

  val host_ack_seconds : float
  (** 10 s for the PTY host to answer one input or resize. *)
end

type session = { name : string; created : float }
(** One incarnation of a session: its name and its [created] time, as the PTY
    host reports them. A grant names an incarnation, never a name alone. *)

type right =
  | List  (** ["list"]: the session appears in [sessions.list]. *)
  | Output
      (** ["output"]: its live output may be read; implies [List]. *)
  | Replay
      (** ["replay"]: the retained history may be read too ([output.open]
          with ["replay": "snapshot"]), at most what the PTY host retains;
          implies [Output]. Without it, a snapshot is [forbidden]. *)
  | Input
      (** ["input"]: [input.send] may type into the incarnation; implies
          [List], and neither implies nor needs [Output]. *)
  | Resize
      (** ["resize"]: [terminal.resize] may claim its size; implies [List]. *)

val right_to_string : right -> string
val right_of_string : string -> right option

val right_feature : right -> string option
(** The feature a connection must enable to see this right in
    [sessions.list] and use it: [input.send] for [Input], [terminal.resize]
    for [Resize], none for the others. *)

type replay =
  | Snapshot
      (** ["snapshot"]: the retained screen history, then live output. *)
  | No_replay  (** ["none"]: live output only. *)

type credential = { client_id : string; secret : string }
(** What pairing returns once, and what [hello] presents afterwards. *)

val feature_output_admitted : string
(** ["output.admitted"]: the feature a client names in [hello] to receive an
    [output.admitted] event when its [output.open] is admitted. *)

val feature_input_send : string
(** ["input.send"]: turns on the operation [input.send] and the right
    [input] in [sessions.list]. *)

val feature_terminal_resize : string
(** ["terminal.resize"]: turns on the operation [terminal.resize] and the
    right [resize] in [sessions.list]. *)

val features : string list
(** The features this side knows: [output.admitted], [input.send],
    [terminal.resize]. *)

type document_read = { approval : string; capability : string; target : string; offset : int }
type document_chunk = { bytes : string; total : int; revision : string }

type request =
  | Hello of {
      versions : int list;
      client : string;
      credential : credential option;
      features : string list option;
          (** At most 16 names, each a label of 1 to 64 printable bytes; a
              name the server does not know is ignored. [None]: the field
              is absent, as for a client written before it existed. *)
    }
  | Ping
  | Pair_request of { label : string }
  | Sessions_list
  | Sessions_project of session
      (** One exact-incarnation, read-only row for a dedicated runner client. *)
  | Documents_describe of session * string * string * string list
  | Upload_begin of session * string * string * int
  | Upload_part of session * int * string
  | Upload_commit of session
  | Documents_read of session * document_read
  | Output_open of { session : session; replay : replay }
  | Cancel of { target : Yojson.Safe.t }
      (** [target]: the [req] of the stream to cancel. *)
  | Input_send of { session : session; data : string }
      (** [data]: 1 to {!Bounds.input_bytes} raw bytes (base64 on the wire),
          typed into the incarnation through the PTY host. A connection that
          did not enable {!feature_input_send} gets [unknown_op]. *)
  | Terminal_resize of { session : session; rows : int; cols : int }
      (** A claim of the terminal size: applied only while no other client
          owns it. A connection that did not enable
          {!feature_terminal_resize} gets [unknown_op]. *)

val op_name : request -> string
(** ["hello"], ["ping"], ["pair.request"], ["sessions.list"],
    ["sessions.project"], ["documents.read"], ["output.open"] or ["cancel"]. *)
(** ["hello"], ["ping"], ["pair.request"], ["sessions.list"], ["sessions.project"],
    ["documents.read"], ["output.open"], ["cancel"], ["input.send"] or ["terminal.resize"]. *)

type code =
  | Bad_request
  | Unsupported_version
  | Unknown_op
  | Too_large
  | Internal
  | Unauthenticated  (** No [hello] yet, or a wrong credential. *)
  | Not_paired  (** The operation needs a paired client. *)
  | Not_found
      (** No such incarnation, or one the client may not list: the two are
          indistinguishable. *)
  | Forbidden  (** The client may list the incarnation, not read its output. *)
  | Revoked  (** A grant the stream relied on was withdrawn. *)
  | Slow_consumer  (** The client did not read fast enough. *)
  | Limit  (** A count bound of {!Bounds} was reached. *)
  | Pair_refused
  | Pair_expired
  | Unavailable  (** The extension or the PTY host is not available. *)
  | Shutting_down
  | Timeout
  | Busy
      (** Another writer holds the terminal (an account switch holds its
          input, or another client owns its size): nothing was applied. *)

val code_to_string : code -> string
val code_of_string : string -> code option
val all_codes : code list

val error : code -> string -> Mesh_jsonl_rpc_envelope.error
(** An envelope error with this code. *)

val decode_request :
  Mesh_jsonl_rpc_envelope.request ->
  (request, Mesh_jsonl_rpc_envelope.error) result
(** A request of version 1. [Unknown_op] for an operation outside the set;
    [Bad_request] for a field that is missing, unexpected or invalid; [Limit]
    for an [input.send] whose data is over {!Bounds.input_bytes}. A repeated
    key is no longer visible here (the envelope kept the last one), nor is the
    literal of a [created] that a double does not hold exactly, and text the
    envelope read with [invalid_utf8 = Drop] has already lost its invalid bytes:
    a server reads its lines with {!decode_request_line}, not with
    [Mesh_jsonl_rpc.serve], which decodes them with the envelope alone. *)

val decode_request_line :
  ?enabled:(string -> bool) ->
  Mesh_jsonl_value.limits ->
  string ->
  ( Mesh_jsonl_rpc_envelope.request * request,
    Yojson.Safe.t option * Mesh_jsonl_rpc_envelope.error )
  result
(** A request line, as the server reads it: the envelope's checks, then a key
    repeated anywhere in the line is [Bad_request] (the envelope alone would
    keep the last one), then {!decode_request}, then, for a request naming a session, a
    [created] written with a fraction or an exponent is [Bad_request] unless it
    has at most 17 significant digits and is the double it reads as, rounded to
    that many digits ([9007199254740993.0] is refused, [1764950400.123456] is
    accepted). On error, the [req] to echo when it could be read.

    The line is always decoded with [invalid_utf8 = Reject], whatever [limits]
    says: with [Drop], a raw [0xFF] inside a session name would be removed and
    the request would name another session. The other fields of [limits] are
    used as given.

    [enabled] says whether the connection turned on the operation
    [input.send] or [terminal.resize] (its feature, named as the operation);
    one it did not is [Unknown_op], whatever its fields, as before the
    operation existed. By default both are on. *)

val encode_request : ?req:Yojson.Safe.t -> request -> Yojson.Safe.t

type row = { session : session; agent : string option; rights : right list }
(** One line of [sessions.list]: nothing else of the session is shown. *)

type end_reason = Ended | Cancelled

type event =
  | Pair_pending of { code : string; expires_in : int }
      (** ["pair.pending"]: the code the operator sees beside the request. *)
  | Output_data of { seq : int; replay : bool; data : string }
      (** ["output.data"]: [data] holds raw terminal bytes (base64 on the wire).
          [seq] starts at 0 and has no gap; replay chunks come first. *)
  | Output_admitted of { session : session; replay : bool }
      (** ["output.admitted"], on a connection whose [hello] enabled
          {!feature_output_admitted}: the [output.open] was admitted for this
          incarnation, with its snapshot ([replay = true]) or without. Sent
          once, before any [output.data]; never after a refusal, nor when a
          cancel, a revocation or a stop ended the request first. *)

type reply =
  | Hello_ok of {
      version : int;
      paired : bool;
      features : string list option;
          (** The features of the request the server enables, present only
              when the request named [features]. *)
    }
  | Pong
  | Paired of credential
  | Sessions of row list
  | Projected_row of Yojson.Safe.t
      (** The already filtered authoritative row; no global listing fields. *)
  | Document_link of string * string
  | Upload_offset of int
  | Uploaded of string
  | Document_chunk of document_chunk
  | Output_end of end_reason  (** The final frame of an [output.open]. *)
  | Cancel_ok
  | Written  (** [input.send]: the PTY host accepted the bytes. *)
  | Resized  (** [terminal.resize]: the size applied and this client owns it. *)

val encode_event : Yojson.Safe.t option -> event -> Yojson.Safe.t
val encode_reply : Yojson.Safe.t option -> reply -> Yojson.Safe.t
val encode_error : Yojson.Safe.t option -> code -> string -> Yojson.Safe.t

type frame = Event of event | Reply of reply | Failure of code * string

val decode_frame :
  op:string -> Mesh_jsonl_rpc_envelope.frame -> (frame, string) result
(** A server frame, for a client: [op] is the operation of the request the frame
    answers (its [req]). An error code outside the closed set, or a frame the
    operation cannot send, is an [Error]. *)

val valid_session : session -> bool
(** A non-empty name of at most 256 bytes of UTF-8 with no C0 or C1 control, no
    DEL, no Bidi_Control character (U+061C, U+200E, U+200F, U+202A to U+202E,
    U+2066 to U+2069), no U+2028, U+2029 or U+FEFF, and a finite positive
    [created]. *)
