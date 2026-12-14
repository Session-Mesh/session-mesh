(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Store = Mesh_watch_store

type outcome = Accepted | Not_delivered | Unknown
type error = Denied | Forge_failed | Storage of Store.error

type observation = { events : Store.occurrence list; display_title : Store.display_title option }

type hooks = {
  blocking : 'a. (unit -> 'a) -> 'a;
  authorize : recipient:Mesh_mail_ids.Identity.t -> binding:string -> bool;
  read : recipient:Mesh_mail_ids.Identity.t -> binding:string -> (observation, unit) result;
  deliver : Store.subscription -> Store.delivery -> outcome;
  receipt : Store.subscription -> Store.delivery -> outcome;
}
(** [deliver] rechecks authorization with the actual mailbox write and uses the
    delivery ID as its idempotency key. [receipt] reports [Not_delivered] only
    when the mailbox can prove no old handler may still commit. *)

val register :
  hooks -> Store.t -> recipient:Mesh_mail_ids.Identity.t -> binding:string ->
  (Store.watch, error) result

val poll : hooks -> Store.t -> Store.subscription -> (unit, error) result
(** Reconcile receipts, read the forge, record the events and deliver a batch
    of pending ones. When the events would take the watch's history past its
    cap, nothing new is recorded, the pending events are delivered batch
    after batch while deliveries are accepted, then the watch is stopped
    ({!Store.stop_at_limit}, which leaves one notice for the agent), and the
    answer is [Error (Storage Limit)]. *)
