(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(** The only metric shape of the response ([_metric]).

    {b Invariants} the closed variants make unrepresentable: a state or a
    source or a reason outside the closed sets of the module; an observed
    ([reported] or [derived]) metric without a value, a date or a window; an
    absent ([unknown] or [unavailable]) metric that carries a value or a
    window; a reason on an observed metric; a non-finite number anywhere
    ({!Num.t}). *)

type source =
  | Management_lifecycle
  | Procfs_stat
  | Procfs_statm
  | No_approved_adapter
  | Not_current_mesh_agent
  | Not_recognized_agent

type reason =
  | First_sample
  | Not_live
  | Not_collected
  | Procfs_unavailable
  | Association_changed
  | Sampling_capacity
  | No_lifecycle_window

type window = { start : Num.t; end_ : Num.t }
type t

val reported : source -> value:Num.t -> observed_at:Num.t -> window:window -> t
val derived : source -> value:Num.t -> observed_at:Num.t -> window:window -> t
val unknown : ?observed_at:Num.t -> source -> reason -> t
val unavailable : ?observed_at:Num.t -> source -> reason -> t

val to_json : t -> Yojson.Safe.t
(** Keys in the order of Python's dict: [state], [source], [value],
    [observed_at], [window], [reason]. *)
