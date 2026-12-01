(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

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
type observed_state = Reported | Derived
type absent_state = Unavailable | Unknown

type t =
  | Observed of { state : observed_state; source : source; value : Num.t; observed_at : Num.t; window : window }
  | Absent of { state : absent_state; source : source; observed_at : Num.t option; reason : reason }

let reported source ~value ~observed_at ~window = Observed { state = Reported; source; value; observed_at; window }
let derived source ~value ~observed_at ~window = Observed { state = Derived; source; value; observed_at; window }
let unknown ?observed_at source reason = Absent { state = Unknown; source; observed_at; reason }
let unavailable ?observed_at source reason = Absent { state = Unavailable; source; observed_at; reason }

let source_name = function
  | Management_lifecycle -> "management-lifecycle"
  | Procfs_stat -> "procfs-stat"
  | Procfs_statm -> "procfs-statm"
  | No_approved_adapter -> "no-approved-adapter"
  | Not_current_mesh_agent -> "not-current-mesh-agent"
  | Not_recognized_agent -> "not-recognized-agent"

let reason_name = function
  | First_sample -> "first-sample"
  | Not_live -> "not-live"
  | Not_collected -> "not-collected"
  | Procfs_unavailable -> "procfs-unavailable"
  | Association_changed -> "association-changed"
  | Sampling_capacity -> "sampling-capacity"
  | No_lifecycle_window -> "no-lifecycle-window"

let state_name = function
  | `Reported -> "reported"
  | `Derived -> "derived"
  | `Unavailable -> "unavailable"
  | `Unknown -> "unknown"

let window_json { start; end_ } = `Assoc [ ("start", Num.to_json start); ("end", Num.to_json end_) ]

let to_json = function
  | Observed { state; source; value; observed_at; window } ->
      `Assoc
        [
          ("state", `String (state_name (match state with Reported -> `Reported | Derived -> `Derived)));
          ("source", `String (source_name source));
          ("value", Num.to_json value);
          ("observed_at", Num.to_json observed_at);
          ("window", window_json window);
          ("reason", `Null);
        ]
  | Absent { state; source; observed_at; reason } ->
      `Assoc
        [
          ("state", `String (state_name (match state with Unavailable -> `Unavailable | Unknown -> `Unknown)));
          ("source", `String (source_name source));
          ("value", `Null);
          ("observed_at", match observed_at with Some n -> Num.to_json n | None -> `Null);
          ("window", `Null);
          ("reason", `String (reason_name reason));
        ]
