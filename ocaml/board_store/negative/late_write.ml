(* Must not compile: a write deferred past the end of the transaction. *)
module Late (B : Board_store.BACKEND) = struct
  let late store state = B.with_lock store { B.run = (fun l -> fun () -> B.save l state) }
end
