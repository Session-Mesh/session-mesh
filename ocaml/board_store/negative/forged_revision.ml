(* Must not compile: a document stamped with a revision that did not come from [advance]. *)
let forged d = Board_document.with_revision d (Option.get (Board_ids.Revision.of_int 5))
