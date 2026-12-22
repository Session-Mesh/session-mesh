(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The listener of the local session extension (docs/local-extension.md): a
    Unix socket of mode [0600] where a program of the same user pairs with the
    operator's approval, lists the incarnations it was granted, reads their
    output and, with the [input] and [resize] rights, types into them or
    claims their size.

    Three checks stand before a request is served: the socket's mode and its
    directory (only this user can connect), the peer's user id read from the
    kernel (a peer of another user, or one whose id cannot be read, is closed
    without a word), and the client's credential. None of them is a sandbox:
    any process of the same user can read the master token and reach the PTY
    host directly (SECURITY.md).

    Requests are read with {!Lx_protocol.decode_request_line}, not with
    [Mesh_jsonl_rpc.serve].

    An output stream follows one incarnation through the PTY host's
    [observe] ([config.observe]). Its grant is checked when the request
    arrives, when the stream is admitted (after the host answered) and right
    before each chunk is written, under the connection's write lock: a
    revocation acknowledged by {!set_grant}, {!unpair}, {!logout_all} or {!check_binding}
    has already ended the stream, and no data frame is begun after it. The
    host's bytes are read as they come: live output past a stream's bound
    (1 MiB, 4 MiB for the connection) ends that stream with
    [slow_consumer] and never holds up the host or another stream; the
    replay waits for room instead and is never cut.

    An [input.send] or a [terminal.resize] goes through the writer of its
    connection and incarnation, an acknowledged attachment of the PTY host
    ([config.write]), one request at a time. Its grant is checked when it
    arrives and again right before its frame is begun ([host_writer]'s
    [check]): a revocation acknowledged by the same functions has already
    ended the requests still waiting, and no frame of them is begun after
    it; a frame already begun gets the host's answer subject to the
    shutdown deadline described in {!stop}. *)

type peer = { uid : int; pid : int }
(** [-1] when unknown. *)

val socket_peer : Unix.file_descr -> peer
(** The kernel's answer: [SO_PEERCRED] on Linux, [getpeereid] on macOS and the
    BSDs (no process id there); [uid = -1] elsewhere. *)

val describe_process : peer -> string option
(** What the page shows of the requesting process: its id, and on Linux its
    command name. Informative only. *)

val process_ancestors : peer -> int list
(** The requesting process and its ancestors, nearest first, read from
    [/proc] (at most 64; [[]] when the process id is unknown, only the process
    itself where [/proc] is absent). *)

type live = {
  session : Lx_protocol.session;
  agent : string option;
  pid : int option;  (** the process the PTY host started for it *)
}

(** One read-only stream of the PTY host ([observe], docs/local-extension.md). *)
type observation = {
  replay_bytes : int;
      (** how many of the first bytes are the replay (0 without a snapshot) *)
  next : unit -> [ `Data of string | `Exit | `Closed ];
      (** the next output bytes ([D]), the exit ([X]), or the end of the
          host's stream without [X] *)
  close : unit -> unit;  (** idempotent; the host releases its observer *)
}

type upload = {
  append : string -> unit;
  commit : publish:((unit -> unit) -> unit) -> string;
  abort : unit -> unit;
}
(** What the PTY host answered to one input or one size claim of a writer. *)
type host_answer =
  [ `Done  (** input: the host accepted the bytes; size: applied, this writer owns it *)
  | `Not_begun  (** [check] refused: no frame was begun *)
  | `Refused of string
    (** the host refused the input, with its reason: ["switch_input_fenced"]
        (another writer holds the input lease), ["input_pending"] (its queue
        is full), ["stale_incarnation"], or another *)
  | `Detached of [ `Done | `Refused of string ]  (** input answered, cleanup failed: retire this attachment *)
  | `Other_owner  (** another client owns the size: nothing applied *)
  | `Not_applied  (** the host did not take the size (a fence, an ending) *)
  | `Closed  (** the attachment ended without an answer *)
  | `Timeout  (** no answer within {!Lx_protocol.Bounds.host_ack_seconds} *) ]

(** One acknowledged writer of one incarnation on the PTY host: an
    attachment with acknowledged input (docs/local-extension.md, "The PTY
    host side of a writer"). Its calls are made one at a time. *)
type host_writer = {
  input : deadline:float -> check:(unit -> bool) -> string -> host_answer;
      (** [check] runs right before the frame is begun, with no yield in
          between: [false], nothing is sent ([`Not_begun]). All writes and the
          acknowledgement must fit before [deadline], measured on the server's
          clock. *)
  resize : deadline:float -> check:(unit -> bool) -> rows:int -> cols:int -> host_answer;
      (** a claim of the size, never a take-over; [check] and [deadline] as for
          [input] *)
  close : unit -> unit;  (** idempotent *)
}

type config = {
  upload : (string -> string -> int -> upload option) option;
  socket_path : string;
      (** [<runtime>/session-mesh/extension-<port>.sock]; the lock is the same
          path with [.lock] *)
  store_path : string;  (** [<conf dir>/local-clients.json] *)
  binding : unit -> string option;
      (** {!Lx_store.binding} of the current sign-in, read again each second;
          [None] when it cannot be read now (the store is kept, and
          credentials and pairings wait for a read that succeeds) *)
  live : unit -> live list option;
      (** the PTY host's live incarnations; [None] when it does not answer *)
  describe_document : (Lx_protocol.session -> string -> string -> string list ->
    (string * string, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option;
  document : (Lx_protocol.session -> Lx_protocol.document_read -> (Lx_protocol.document_chunk, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option;
  project_client_id : string option;
      (** Only this separately approved local client may request a scoped row.
          [None] disables [sessions.project]. *)
  project :
    Lx_protocol.session ->
    (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result;
      (** Fresh, exact-incarnation projection; called only after a current
          [List] grant. It must not include global listing fields. *)
  observe :
    sw:Eio.Switch.t ->
    Lx_protocol.session ->
    replay:bool ->
    (observation, [ `Denied | `Unavailable ]) result;
      (** the host's [observe] of this incarnation, its connection held by
          [sw]; [`Denied] when the host refuses it (not live, ending),
          [`Unavailable] when it does not answer *)
  peer : Unix.file_descr -> peer;  (** {!socket_peer}; tests pass their own *)
  process : peer -> string option;  (** {!describe_process} *)
  ancestors : peer -> int list;
      (** {!process_ancestors}: a pairing request names the live incarnation
          whose process is the nearest of them (informative only) *)
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  now : unit -> float;  (** wall clock, for [paired_at] *)
  random : int -> string;  (** that many bytes from a secure source *)
  log : string -> unit;
  hello_seconds : float;  (** {!Lx_protocol.Bounds.hello_seconds} *)
  pairing_seconds : float;  (** {!Lx_protocol.Bounds.pairing_seconds} *)
  write :
    sw:Eio.Switch.t ->
    Lx_protocol.session ->
    (host_writer, [ `Denied | `Unavailable | `Unsupported ]) result;
      (** a writer of this incarnation, its attachment held by [sw];
          [`Denied] when the host refuses it (not live, ending, its input
          held by another writer, no writer slot), [`Unavailable] when it
          does not answer, [`Unsupported] when it offers no acknowledged input *)
}

type t

val start : sw:Eio.Switch.t -> config -> (t, string) result
(** Load the store (forgetting its clients when its binding is not the
    current one; a store that is not a [0600] file of this user, or does not
    parse, is renamed [local-clients.json.rejected] and the server starts with
    no paired client), claim the socket (its directory must be this user's and
    closed to group and others' writes; a lock file excludes a second server
    of the same port; a stale socket is removed under it), bind it, set
    [0600] before [listen], and serve. [Error] with the reason, nothing left
    behind. *)

val stop : t -> unit
(** A begun write still awaiting its host answer halfway through the drain
    window gets [unavailable] with an explicit warning that the operation
    may have been applied. A later host answer cannot trigger another reply.
    Waiting pairing requests and open streams end with [shutting_down];
    their last frames get at most [Bounds.stop_drain_seconds] to be written,
    then every connection is closed (between two lines when its client read
    them; as it is otherwise), the socket is removed (only if it is still the one bound here)
    and the lock released. Idempotent. *)

val check_binding : t -> unit
(** Compare the binding with the store's; when it moved (a logout of every
    device or a new token), every paired client is forgotten, its connections
    closed, waiting pairings refused. A binding that cannot be read is not a
    move: the clients are kept, and a credential or a pairing is answered
    [unavailable] until a read succeeds. Run each
    second by {!start}. *)

val logout_all : t -> unit
(** The owner's logout of every device succeeded: every paired client is
    forgotten, its streams end with [revoked] (no data frame begins after
    this returns) and its connections close, waiting pairings are refused,
    whatever the read of the sign-in returns. When that read fails, the
    store is emptied under its current binding, and a credential or a
    pairing is answered [unavailable] until a read succeeds. *)

val connections : t -> int

(** {1 The operator's side, for the owner routes} *)

val state_json : t -> Yojson.Safe.t
(** [{enabled: true, pending: [{code, label, process, session, expires_in}],
    observed: [{session, clients}],
    clients: [{client_id, label, paired_at, grants: [{session, rights}]}]}]:
    never a secret nor its hash. A pending request's [session] is the live
    incarnation the requester runs inside, or [null] (informative). [observed]
    names each incarnation an output stream reads now (by name, then
    [created]), with the number of
    distinct clients reading it; a stream whose end is decided (a revocation
    already acknowledged included) or whose incarnation was retired is not
    counted. *)

val decide :
  t ->
  code:string ->
  approve:bool ->
  (unit, [ `Not_found | `Gone | `Limit | `Unavailable | `Failed of string ]) result
(** Answer a waiting pairing request. On approval the client is stored (only
    the hash of its secret) before the requester receives the credential, and
    the answer waits until the credential is written. [`Gone] when the
    requester left, even unnoticed until the credential could not be
    written: the client is then not kept. [`Unavailable] while the sign-in
    cannot be read. *)

val set_grant :
  ?expected_rights:Lx_protocol.right list ->
  t ->
  client_id:string ->
  Lx_protocol.session ->
  Lx_protocol.right list ->
  ( unit,
    [ `Not_found
    | `Invalid
    | `Changed
    | `Output_without_list
    | `Replay_without_output
    | `Input_without_list
    | `Resize_without_list
    | `Limit
    | `Unavailable
    | `Failed of string ] )
  result
(** Set the client's rights on a live incarnation; [[]] removes the grant.
    [expected_rights] compares the previous set after the live check. A mismatch
    returns [`Changed] without modifying any grant.
    [`Not_found]: no such client, or the incarnation is not live. *)

val unpair :
  t -> client_id:string -> (unit, [ `Not_found | `Failed of string ]) result
(** Forget the client and its grants, and close its connections. *)

module For_test : sig
  val withdrawal_probe : t -> (unit -> bool)
  (** Capture unbegun requests before an owner action. Calling the probe on
      return checks resolution of withdrawn tickets without yielding. *)
end
