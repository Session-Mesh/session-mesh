(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The listener of the local session extension (docs/local-extension.md): a
    Unix socket of mode [0600] where a program of the same user pairs with the
    operator's approval, then lists the incarnations it was granted.

    Three checks stand before a request is served: the socket's mode and its
    directory (only this user can connect), the peer's user id read from the
    kernel (a peer of another user, or one whose id cannot be read, is closed
    without a word), and the client's credential. None of them is a sandbox:
    any process of the same user can read the master token and reach the PTY
    host directly (SECURITY.md).

    Requests are read with {!Lx_protocol.decode_request_line}, not with
    [Mesh_jsonl_rpc.serve]. [output.open] checks the grant as the contract says,
    then answers [unavailable]: streams are not served by this version. *)

type peer = { uid : int; pid : int }
(** [-1] when unknown. *)

val socket_peer : Unix.file_descr -> peer
(** The kernel's answer: [SO_PEERCRED] on Linux, [getpeereid] on macOS and the
    BSDs (no process id there); [uid = -1] elsewhere. *)

val describe_process : peer -> string option
(** What the page shows of the requesting process: its id, and on Linux its
    command name. Informative only. *)

type live = { session : Lx_protocol.session; agent : string option }

type config = {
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
  peer : Unix.file_descr -> peer;  (** {!socket_peer}; tests pass their own *)
  process : peer -> string option;  (** {!describe_process} *)
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  now : unit -> float;  (** wall clock, for [paired_at] *)
  random : int -> string;  (** that many bytes from a secure source *)
  log : string -> unit;
  hello_seconds : float;  (** {!Lx_protocol.Bounds.hello_seconds} *)
  pairing_seconds : float;  (** {!Lx_protocol.Bounds.pairing_seconds} *)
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
(** Waiting pairing requests end with [shutting_down], every connection is
    closed, the socket is removed (only if it is still the one bound here)
    and the lock released. Idempotent. *)

val check_binding : t -> unit
(** Compare the binding with the store's; when it moved (a logout of every
    device or a new token), every paired client is forgotten, its connections
    closed, waiting pairings refused. A binding that cannot be read is not a
    move: the clients are kept, and a credential or a pairing is answered
    [unavailable] until a read succeeds. Run each
    second by {!start}, and at once after a logout of every device. *)

val connections : t -> int

(** {1 The operator's side, for the owner routes} *)

val state_json : t -> Yojson.Safe.t
(** [{enabled: true, pending: [{code, label, process, expires_in}],
    clients: [{client_id, label, paired_at, grants: [{session, rights}]}]}]:
    never a secret nor its hash. *)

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
  t ->
  client_id:string ->
  Lx_protocol.session ->
  Lx_protocol.right list ->
  ( unit,
    [ `Not_found
    | `Invalid
    | `Output_without_list
    | `Replay_without_output
    | `Limit
    | `Unavailable
    | `Failed of string ] )
  result
(** Set the client's rights on a live incarnation; [[]] removes the grant.
    [`Not_found]: no such client, or the incarnation is not live. *)

val unpair :
  t -> client_id:string -> (unit, [ `Not_found | `Failed of string ]) result
(** Forget the client and its grants, and close its connections. *)
