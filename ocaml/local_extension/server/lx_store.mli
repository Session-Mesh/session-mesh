(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The paired clients of the local session extension and their grants, as the
    web server keeps them across restarts: [<conf dir>/local-clients.json],
    mode [0600].

    A client's secret is never stored: the file holds the SHA-256 of it. The
    secret has 256 bits of entropy, so a plain hash is enough; a slow password
    hash would add nothing. The file also holds a [binding], derived from the
    owner's sign-in credentials ({!binding}): a file whose binding is not the
    current one holds clients paired before a logout of every device or a
    replacement of the token, and the server forgets them. *)

type grant = { session : Lx_protocol.session; rights : Lx_protocol.right list }

type client = {
  client_id : string;
  label : string;
  secret_hash : string;  (** lower-case hex SHA-256 of the secret *)
  paired_at : float;  (** seconds since the epoch *)
  grants : grant list;  (** in the order they were given *)
}

type t = { binding : string; clients : client list }

val empty : binding:string -> t

val binding : cookie_value:string -> string
(** The binding of the clients to the owner's sign-in: a hash of the login
    cookie's value, which changes when every device is logged out (the cookie
    generation moves) or when the master token is replaced. The cookie value
    itself is never written: it would let a reader sign in. *)

val hash_secret : string -> string

val verify : t -> Lx_protocol.credential -> client option
(** The client whose id and secret these are. An unknown id is compared
    against a fixed hash too, and both comparisons are in constant time: a
    wrong secret and an unknown id take the same path. *)

val to_json : t -> Yojson.Safe.t
val of_json : Yojson.Safe.t -> (t, string) result

val load : path:string -> binding:string -> (t, string) result
(** The file at [path], or {!empty} when there is none. [Error] when it is
    not a regular file of this user closed to others (mode [0600] or
    narrower), or does not parse: the server then starts with no paired
    client ({!Lx_server.start}). *)

val save : path:string -> t -> (unit, string) result
(** Written to a temporary file of mode [0600] beside [path], flushed to disk,
    renamed over it, and the directory flushed so that the rename survives a
    power loss. [Error] when any step fails; after a failure to flush the
    directory, [path] may already hold [t]. *)

val accepted : t -> t * Lx_grants.t
(** The grant policy holding the grants of the file that {!Lx_grants.grant}
    accepts, and the same file without the others (a right without the one
    it needs, a client over the bound): what the server enforces and what it
    shows the operator are the same grants. *)
