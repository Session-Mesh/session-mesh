(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The trace journal (Mesh_trace_journal.append) with two writers, one of which
   is held inside its fsync while it owns the file lock. The lock is a POSIX
   record lock, owned per process, so the writers are two processes: the child
   is forked with the hook installed. Nothing here depends on the speed of the
   disk or on a sleep: the child leaves its fsync when the parent says so. *)

module Journal = Hooked_trace_journal.Mesh_trace_journal

let temp_journal () =
  let path = Filename.temp_file "mesh-fault-journal" ".jsonl" in
  Sys.remove path;
  path

let read path = In_channel.with_open_bin path In_channel.input_all

let byte = Bytes.make 1 'x'
let send fd = ignore (Unix.write fd byte 0 1)

let receive fd =
  match Unix.read fd (Bytes.create 1) 0 1 with
  | 1 -> ()
  | _ -> Alcotest.fail "the peer closed its pipe"

let close_quietly fd = try Unix.close fd with Unix.Unix_error _ -> ()

(* A forked writer, owned by the test that started it. *)
type writer = {
  pid : int;
  ready : Unix.file_descr;  (** readable once the child is inside its fsync *)
  release : Unix.file_descr;  (** a byte, or its closing, lets the child go on *)
  mutable status : Unix.process_status option;  (** set once reaped *)
}

let rec waitpid_nohang pid =
  try Unix.waitpid [ Unix.WNOHANG ] pid
  with Unix.Unix_error (Unix.EINTR, _, _) -> waitpid_nohang pid

(* Reap [w] if it has exited, within [timeout] seconds. *)
let reap_within w timeout =
  let deadline = Unix.gettimeofday () +. timeout in
  let rec poll () =
    match w.status with
    | Some _ -> ()
    | None -> (
        match waitpid_nohang w.pid with
        | 0, _ ->
            if Unix.gettimeofday () < deadline then (
              Unix.sleepf 0.01;
              poll ())
        | _, status -> w.status <- Some status
        | exception Unix.Unix_error (Unix.ECHILD, _, _) ->
            w.status <- Some (Unix.WEXITED 255))
  in
  poll ()

(* The normal end: release the child, then require a clean exit. *)
let finish w =
  send w.release;
  reap_within w 10.0;
  match w.status with
  | Some (Unix.WEXITED 0) -> ()
  | Some _ -> Alcotest.fail "the writer process failed"
  | None -> Alcotest.fail "the writer process did not exit"

(* Whatever the test did: close the parent's ends (the child's read of [release]
   then sees end of file and its fsync returns), give it a bounded time to exit,
   then kill and reap that one pid. Never raises. *)
let cleanup w =
  close_quietly w.ready;
  close_quietly w.release;
  reap_within w 5.0;
  if w.status = None then (
    (try Unix.kill w.pid Sys.sigkill with Unix.Unix_error _ -> ());
    match Unix.waitpid [] w.pid with
    | _, status -> w.status <- Some status
    | exception Unix.Unix_error _ -> w.status <- Some (Unix.WEXITED 255))

(* Fork a writer that appends [line] with its fsync held until [release] is
   written or closed (at most 10 s); [ready] is written once it is inside the fsync, lock
   held. [f] runs in the parent; the child is reaped however [f] ends. *)
let with_held_writer path line f =
  let ready_r, ready_w = Unix.pipe ~cloexec:true ()
  and release_r, release_w = Unix.pipe ~cloexec:true () in
  match Unix.fork () with
  | 0 ->
      let code =
        try
          (* Only the child's own ends stay open: closing [release] in the
             parent is then an end of file here. *)
          Unix.close ready_r;
          Unix.close release_w;
          Journal.fsync_journal__hook_set (fun fd ->
              send ready_w;
              (* A byte, an end of file or 10 s: the hold is bounded, so a
                 parent blocked by a regression (a lock wait that is no
                 longer bounded) gets the lock and fails instead of hanging. *)
              (match Unix.select [ release_r ] [] [] 10.0 with
              | [], _, _ -> ()
              | _ -> ignore (Unix.read release_r (Bytes.create 1) 0 1));
              Journal.fsync_journal__hook_original fd);
          Journal.append path line;
          0
        with _ -> 1
      in
      Unix._exit code
  | pid ->
      Unix.close ready_w;
      Unix.close release_r;
      let w = { pid; ready = ready_r; release = release_w; status = None } in
      Fun.protect ~finally:(fun () -> cleanup w) (fun () -> f w)

let refused = function
  | Unix.Unix_error ((Unix.EACCES | Unix.EAGAIN), _, _) -> true
  | _ -> false

(* The loser is refused with the lock error, writes nothing and leaves the
   winner's line whole. *)
let test_held_fsync_drops_the_second_writer () =
  let path = temp_journal () in
  Fun.protect
    ~finally:(fun () -> try Sys.remove path with Sys_error _ -> ())
    (fun () ->
      with_held_writer path "winner\n" (fun w ->
          receive w.ready;
          (match Journal.append path "loser\n" with
          | () -> Alcotest.fail "the second writer got the lock"
          | exception e -> Alcotest.(check bool) "dropped with a lock error" true (refused e));
          finish w);
      Alcotest.(check string) "only the winner's line, whole" "winner\n" (read path))

(* Once the first writer is done, the lock is free: both lines are there, in
   order, each whole. *)
let test_sequential_writers_both_land () =
  let path = temp_journal () in
  Fun.protect
    ~finally:(fun () -> try Sys.remove path with Sys_error _ -> ())
    (fun () ->
      with_held_writer path "first\n" (fun w ->
          receive w.ready;
          finish w);
      Journal.append path "second\n";
      Alcotest.(check string) "both lines" "first\nsecond\n" (read path))

exception Assertion_failed

(* A check that fails while the child is held inside its fsync (here, the
   second writer getting the lock would) must not leave that child blocked:
   the failure propagates, and the child is gone, reaped by the helper. *)
let test_failed_check_reaps_the_held_writer () =
  let path = temp_journal () in
  Fun.protect
    ~finally:(fun () -> try Sys.remove path with Sys_error _ -> ())
    (fun () ->
      let writer = ref None in
      (match
         with_held_writer path "held\n" (fun w ->
             writer := Some w;
             receive w.ready;
             raise Assertion_failed)
       with
      | () -> Alcotest.fail "the failure was swallowed"
      | exception Assertion_failed -> ());
      let w = Option.get !writer in
      Alcotest.(check bool) "the child was reaped" true (w.status <> None);
      match Unix.waitpid [ Unix.WNOHANG ] w.pid with
      | _ -> Alcotest.fail "the child is still waitable"
      | exception Unix.Unix_error (Unix.ECHILD, _, _) -> ())

(* A failing fsync is reported to the caller, the lock is released, and the line
   written before it is whole (it stays in the file, the report is only that its
   durability is unknown). *)
let test_failed_fsync_releases_the_lock () =
  let path = temp_journal () in
  Fun.protect
    ~finally:(fun () -> try Sys.remove path with Sys_error _ -> ())
    (fun () ->
      (match
         Journal.fsync_journal__hook_with
           ~replacement:(fun _ -> raise (Unix.Unix_error (Unix.EIO, "fsync", "")))
           (fun () -> Journal.append path "kept\n")
       with
      | () -> Alcotest.fail "the fsync error was swallowed"
      | exception Unix.Unix_error (Unix.EIO, _, _) -> ());
      Journal.append path "next\n";
      Alcotest.(check string) "complete lines only" "kept\nnext\n" (read path))

let () =
  Alcotest.run "fault_journal"
    [
      ( "append",
        [
          Alcotest.test_case "held fsync drops the second writer" `Quick
            test_held_fsync_drops_the_second_writer;
          Alcotest.test_case "sequential writers both land" `Quick
            test_sequential_writers_both_land;
          Alcotest.test_case "failed fsync releases the lock" `Quick
            test_failed_fsync_releases_the_lock;
          Alcotest.test_case "failed check reaps the held writer" `Quick
            test_failed_check_reaps_the_held_writer;
        ] );
    ]
