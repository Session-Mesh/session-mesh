(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** Web Push to the owner's browsers (port of [webpush.py]).

    Nothing here reads a clock or a random source: [now] and [random] are
    arguments, so that every function is deterministic under test. *)

(** Base64url without padding ([b64u]) and Python's lenient decoder
    ([unb64u]: characters outside the alphabet are skipped, as
    [base64.urlsafe_b64decode] does, and [+ /] are accepted). *)
module B64u : sig
  val encode : string -> string
  val decode : string -> (string, [ `Bad_padding ]) result
end

(** A push-service URL that passed [webpush.valid_endpoint]: https, no port,
    no userinfo, host equal to or under one of the browsers' push services,
    at most 1024 characters. The only way to build one is {!of_string}, so a
    value of this type is the only thing {!Deliver} will POST to.
    Invariant: [to_string e] satisfies the allowlist; [host e] is its
    lower-cased host. *)
module Endpoint : sig
  type t

  val of_string : string -> t option
  val to_string : t -> string
  val host : t -> string
end

(** A browser's PushSubscription reduced to what is kept. *)
module Subscription : sig
  type error = Invalid_subscription | Invalid_keys

  val error_message : error -> string
  (** The text [parse_subscription] raises: ["Invalid subscription"] or
      ["Invalid keys"]. *)

  type t = private { endpoint : Endpoint.t; p256dh : string; auth : string }
  (** [p256dh] and [auth] are canonical base64url: 65 bytes starting 0x04
      and 16 bytes. *)

  val parse : Yojson.Safe.t -> (t, error) result
end

(** The records of [push.json]: a bounded list, newest last. *)
module Subs : sig
  type sub
  (** A stored record: a valid endpoint, a [detail] flag (true only when
      stored as the boolean [true]) and any other field the file held
      ([p256dh], [auth], [added], ...) kept as it was. *)

  type t = sub list

  val max_subs : int
  (** 20 *)

  val endpoint : sub -> Endpoint.t
  val detail : sub -> bool

  val keys : sub -> (string * string) option
  (** [(p256dh, auth)] when both are stored strings. *)

  val of_json : Yojson.Safe.t -> t
  (** [load_subs] on a parsed file: not a list gives [[]]; elements that are
      not objects, or whose endpoint is not valid, are skipped. *)

  val of_text : string -> t
  (** [load_subs] on the file's text: unparsable gives [[]]. *)

  val to_json : t -> Yojson.Safe.t
  val to_text : t -> string

  val add : now:float -> t -> Subscription.t -> detail:bool option -> t * bool
  (** [add_sub]: replaces the record of the same endpoint, keeps the last
      [max_subs]; [detail = None] keeps the device's earlier choice (false for
      a new device). Returns the flag stored. *)

  val set_detail : t -> string -> bool -> t * bool
  (** [set_detail]: whether the endpoint was subscribed. The list is returned
      unchanged when it was not. *)

  val remove : t -> string -> t * bool
  (** [remove_sub]: whether a record was removed. *)
end

(** The VAPID key pair. *)
module Vapid_key : sig
  type t

  val generate : random:(int -> string) -> t
  val public : t -> string
  (** base64url of the uncompressed point ([public_key]). *)

  val to_pem : t -> string
  (** PKCS8 PEM, as [cryptography] writes it. *)

  val to_der : t -> string
  (** The PKCS8 PrivateKeyInfo that {!to_pem} wraps. *)

  val of_der : string -> (t, [ `Unreadable_key ]) result

  val of_pem : string -> (t, [ `Unreadable_key ]) result
  (** Reads that PEM (the form this module and [cryptography] write for
      P-256). A file in another form is an error, never replaced. *)
end

(** RFC 8291 encryption. *)
module Encrypt : sig
  val padded : string -> string
  (** [_padded]: the data, the last-record delimiter, zeros to the next
      bucket (512, 1024, 2048, 3072). *)

  type error = Bad_public_key

  val encrypt :
    random:(int -> string) ->
    ?salt:string ->
    ?sender:string ->
    ?pad:bool ->
    string ->
    Subscription.t ->
    (string, error) result
  (** [encrypt ~random payload sub]: the aes128gcm body. [salt] is 16 bytes
      and [sender] a 32-byte P-256 secret (both tests only; drawn from
      [random] otherwise). [pad] defaults to false. *)
end

(** RFC 8292. *)
module Vapid : sig
  val contact : string

  val header : Vapid_key.t -> Endpoint.t -> now:float -> string
  (** ["vapid t=<JWT ES256>, k=<public>"]; exp is [now + 12 h]. The
      signature nonce is the deterministic one of RFC 6979 (Python's is random: both
      verify, and a weak random source cannot leak the key); the computation is
      not blinded, which would need a process-wide generator (a local timing
      channel only: the server signs on the owner's machine). **)
end

val json_dumps : Yojson.Safe.t -> string
(** Python's [json.dumps(v, ensure_ascii=False)] (separators [", "] and
    [": "]), the form whose length the padding buckets see. *)

(** Sending. *)
module Deliver : sig
  module type HTTP = sig
    val post : url:string -> headers:(string * string) list -> body:string -> int
    (** The status; 0 when the service was not reached. Must not follow
        redirects. May raise: the subscription then counts as failed. *)
  end

  val gone : int list
  (** 401, 403, 404, 410: the subscription is dropped. *)

  type outcome = Sent | Refused of int | Dropped of int | Unreachable | Failed

  module Make (H : HTTP) : sig
    val send :
      random:(int -> string) ->
      key:Vapid_key.t ->
      now:float ->
      ?ttl:int ->
      Subs.sub ->
      Yojson.Safe.t ->
      int
    (** [webpush.send]: the status. Raises when the record has no usable keys
        or the key is not a point of the curve, like Python (isolated by
        {!send_all}). *)

    val send_all :
      random:(int -> string) ->
      key:Vapid_key.t ->
      now:float ->
      stored:Subs.t ->
      Subs.t ->
      Yojson.Safe.t ->
      outcome list * int * Subs.t
    (** [send_all ~random ~key ~now ~stored subs message]: sends to [subs]
        one after the other (Python gathers them; the outcomes do not
        depend on the order), returns each outcome, the count of 2xx and
        [stored] without the dropped ones. *)
  end
end

(** The files of [~/.config/session-mesh]: the callers hold the lock that
    serialises read-modify-write, as Python's [_subs_lock] did. *)
module Files : sig
  val urandom : int -> string
  (** [n] bytes of [/dev/urandom]: the [random] argument of this library. *)

  val load_subs : string -> Subs.t
  (** [load_subs]: a missing or unreadable file is [[]]. *)

  val save_subs : string -> Subs.t -> unit
  (** [fsutil.atomic_write]: the folder is created, a unique temporary file
      next to the target is written and flushed, then renamed over it, mode
      0600. *)

  val vapid_key :
    random:(int -> string) -> string -> (Vapid_key.t, [ `Unreadable_key ]) result
  (** [_private_key]: the key of [vapid.pem]; only a file that does not exist
      creates one (saved before use, mode 0600); a file that exists but is
      unreadable or corrupt is an error and is never replaced. *)
end

(** Answering from a notification ([with_actions], [api_push_act] and
    [deliveries] of [server.py]): the first two choices of a single-choice
    question become buttons, each bound by a single-use token to that session
    and that question. Time and the token's randomness are arguments. *)
module Actions : sig
  type t
  (** The tokens issued and not yet used (mutable, single owner). *)

  type entry = private {
    id : string;
    ask_id : Yojson.Safe.t;  (** the question's tool_use id *)
    choices : Yojson.Safe.t list;
    exp : float;
  }

  val create : unit -> t
  val ttl : float
  (** 600 s *)

  val size : t -> int

  val with_actions :
    t ->
    enabled:bool ->
    now:float ->
    token:(unit -> string) ->
    message:Yojson.Safe.t ->
    session:Yojson.Safe.t ->
    Yojson.Safe.t
  (** The message, with [token] and [actions] when [enabled] (the owner's
      [MESH_ANSWER_BUTTONS=1], read once at startup) and the mesh session
      waits on a single-choice question. Expired tokens are dropped. *)

  type refusal = Gone | Bad_action | Not_waiting

  val status : refusal -> int
  (** 410, 400, 409 *)

  val message : refusal -> string

  val redeem : t -> now:float -> token:string -> action:Yojson.Safe.t -> (entry * int, refusal) result
  (** The token is consumed whatever follows. [Gone]: unknown or expired;
      [Bad_action]: the action is not an index below 2 and below the number of
      choices ([int()] of Python: an integer, a decimal string, a float or a
      boolean). *)

  val confirm : entry -> Yojson.Safe.t list -> (unit, refusal) result
  (** Given the listing's mesh sessions: [Not_waiting] unless the session of
      the entry still waits for input on that very question. *)
end

val deliveries :
  message:(Yojson.Safe.t -> bool -> Yojson.Safe.t) ->
  with_actions:(Yojson.Safe.t -> Yojson.Safe.t) ->
  Yojson.Safe.t ->
  Subs.t ->
  (Yojson.Safe.t * Subs.sub list) list
(** [deliveries event subs]: the minimal message to every device
    without the details flag, the detailed one (with the answer buttons) to
    the others; a group without devices is omitted. [message] is [notify.message]
    and [with_actions] closes over {!Actions.with_actions} and the event's session. *)
