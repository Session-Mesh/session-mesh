(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type threshold = Seven_days | One_day | Six_hours | One_hour
type warning = { expiry_date : string; threshold : threshold; due_at : float }
type account = { host : string; alias : string option }
type t

val threshold_name : threshold -> string
val valid_date : string -> bool
val make : path:string -> t
val make_with_sync_dir : path:string -> sync_dir:(Unix.file_descr -> unit) -> t
val retry_pending_sync : t -> unit
val due : now:float -> expiry_date:string -> warning option
(** Visible warning, independent of delivery state. *)
val warnings : t -> now:float -> account:account -> expiry_date:string -> warning list
val recipients : t -> account:account -> expiry_date:string -> threshold -> string list option
val mark_recipient : t -> account:account -> expiry_date:string -> threshold -> string -> (unit, [ `Unavailable ]) result
val mark_sent : t -> account:account -> expiry_date:string -> threshold -> (unit, [ `Unavailable ]) result
