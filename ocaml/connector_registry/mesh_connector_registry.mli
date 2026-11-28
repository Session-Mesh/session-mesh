(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(** Host-owned, in-memory policy for registered connector bundles.

    Callers authenticate the owner and resolve the exact subject and resource
    before calling this module. Bundle verification supplies the digest and
    metadata. This module performs no I/O, starts no process and issues no
    credential. The host must serialize updates and dispatch authorizations. *)

type action_effect = Read | Mutate

type action = { id : string; action_effect : action_effect }

type manifest

type error =
  | Invalid_manifest
  | Unknown_bundle
  | Bundle_exists
  | Not_active
  | Already_active
  | Runtime_mismatch
  | Unknown_action
  | Invalid_grant
  | Grant_exists
  | Grant_missing
  | Denied

(** Decode the closed registration metadata subset after archive verification.
    The host projects the verified archive manifest into exactly four fields:
    [manifestVersion] (1), [id], [version], and [actions]. Each action has an
    [id] in the bundle's namespace and an [effect] of [read] or [mutation].
    The host supplies a lowercase SHA-256 digest of the verified archive. *)
val manifest : digest:string -> Yojson.Safe.t -> (manifest, error) result

type runtime = { id : string; version : string; digest : string; actions : string list }

type binding = {
  subject : string;
  project : string;
  resource : string;
}

type state = Registered | Active

type entry = {
  id : string;
  version : string;
  digest : string;
  actions : action list;
  state : state;
}

type t

val empty : t

val entries : t -> entry list

val register : t -> manifest -> (t, error) result

(** A runtime must report exactly the actions declared by the registered bundle.
    One digest per bundle ID can be active. Activating grants no access. *)
val activate : t -> runtime -> (t, error) result

(** Stops authorization and removes that bundle's grants. *)
val deactivate : t -> digest:string -> (t, error) result

val grant : t -> digest:string -> action:string -> binding -> (t, error) result

val revoke : t -> digest:string -> action:string -> binding -> (t, error) result

(** Resolve the declared action only for an exact active binding. *)
val authorize : t -> digest:string -> action:string -> binding -> (action, error) result
