(* An owner route runs only with the front's owner proof. *)
module F (E : G7b_action_routes.ENV) = struct
  module R = G7b_action_routes.Make (E)

  let claim r = R.claim () r
end
