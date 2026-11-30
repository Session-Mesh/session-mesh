(* The rebind route runs only with the owner proof its environment's guard made. *)
module Routes (E : G7b_rebind.ENV) = struct
  module R = G7b_rebind.Make (E)

  let preview () = R.rebind () ~body:"{}"
end
