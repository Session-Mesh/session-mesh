(* Evidence read from disk is not matched until the recovery checked it. *)
let matched (e : G7b_action_routes.unchecked G7b_action_routes.Evidence.t) :
    G7b_action_routes.matched G7b_action_routes.Evidence.t =
  e
