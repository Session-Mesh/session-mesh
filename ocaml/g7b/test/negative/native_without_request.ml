(* A native switch carries the request id its fence evidence is durable under. *)
let switch : unit G7b_relaunch.switch =
  Native { target = None; carry = Carry (fun () -> Ok ()); source_context = (); target_context = (); operator = false }
