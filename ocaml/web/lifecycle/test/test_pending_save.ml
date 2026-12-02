(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Two saves of pending.json at once (a request and the idle watcher): the file ends with the newest table. *)

let overlapping () =
  Eio_main.run @@ fun _ ->
  let table = ref "{\"1\": {\"agent_pid\": 2}}" in
  let disk = ref "" and writes = ref [] in
  let first_blocked, release = Eio.Promise.create () in
  let first = ref true in
  (* the first write blocks (a slow disk) until the second save was asked for *)
  let write text =
    if !first then (
      first := false;
      Eio.Promise.await first_blocked);
    writes := text :: !writes;
    disk := text;
    Ok ()
  in
  let saves = Pending_save.create ~write in
  let snapshot () = !table in
  Eio.Fiber.both
    (fun () -> ignore (Pending_save.save saves ~snapshot))
    (fun () ->
      (* the request is cancelled while the first write is in flight *)
      table := "{}";
      Eio.Fiber.both
        (fun () -> ignore (Pending_save.save saves ~snapshot))
        (fun () -> Eio.Promise.resolve release ()));
  Alcotest.(check string) "the newest table on disk" "{}" !disk;
  Alcotest.(check (list string)) "the writes in order" [ "{\"1\": {\"agent_pid\": 2}}"; "{}" ] (List.rev !writes)

let failed_write_releases () =
  Eio_main.run @@ fun _ ->
  let calls = ref 0 in
  let saves = Pending_save.create ~write:(fun _ -> incr calls; if !calls = 1 then Error "EIO" else Ok ()) in
  Alcotest.(check (result unit string)) "the failure" (Error "EIO") (Pending_save.save saves ~snapshot:(fun () -> "{}"));
  Alcotest.(check (result unit string)) "the next save runs" (Ok ()) (Pending_save.save saves ~snapshot:(fun () -> "{}"))

let () =
  Alcotest.run "pending_save"
    [
      ( "save",
        [
          Alcotest.test_case "two saves at once" `Quick overlapping;
          Alcotest.test_case "a failed write releases" `Quick failed_write_releases;
        ] );
    ]
