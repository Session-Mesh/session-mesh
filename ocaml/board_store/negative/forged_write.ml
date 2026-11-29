(* Must not compile: a write decided outside the store, which could skip an owed upgrade. *)
let nothing : Board_store.Write.t = None
