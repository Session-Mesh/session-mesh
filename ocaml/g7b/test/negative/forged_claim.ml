(* A launch naming a conversation needs the registry's active claim. *)
let session (c : G7b_session.Claimed.t) = c.session
