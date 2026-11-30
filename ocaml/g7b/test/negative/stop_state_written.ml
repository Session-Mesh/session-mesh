(* Only stop_agent records that a fenced stop started. *)
let mark (s : G7b_relaunch.Stop_state.t) = s.started <- true
