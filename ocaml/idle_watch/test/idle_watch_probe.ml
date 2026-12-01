(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The probe of tests/idle-watch-differential.test.ts: it answers what the
   test asks server.py's idle watcher, and prints one JSON value.

   looks              stdin [[now, agent], ...]   -> [bool, ...]
   load PATH                                      -> json.dumps of PENDING
   scenario PATH      stdin [step, ...]           -> the state at the end
   A step is {"now", "rows" (or "error"), "resume": {"ok": name} |
   {"status", "text"} | {"crash": text}}: one turn of idle_watcher. *)

open Idle_watch

let print j = print_endline (Yojson.Safe.to_string j)
let input () = Yojson.Safe.from_string (In_channel.input_all stdin)

let member k = function
  | `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l)
  | _ -> `Null

let number = function `Int n -> float_of_int n | `Float f -> f | _ -> 0.

let looks () =
  match input () with
  | `List cases ->
      print
        (`List
           (List.map
              (function
                | `List [ now; a ] -> (
                    match target_of_json (`Assoc [ ("pid", `Int 0); ("agent", a) ]) with
                    | Some { agent = Some a; _ } -> `Bool (looks_idle ~now:(number now) a)
                    | _ -> `String "undecoded")
                | _ -> `Null)
              cases))
  | _ -> exit 2

exception Crash of string

let scenario path =
  let steps = match input () with `List l -> Array.of_list l | _ -> exit 2 in
  let index = ref (-1) in
  let now = ref 0. in
  let resumes = ref [] in
  let step () = steps.(!index) in
  Eio_main.run @@ fun _ ->
  Eio.Switch.run @@ fun sw ->
  let finished, finish = Eio.Promise.create () in
  let effects =
    {
      wall = (fun () -> !now);
      sleep =
        (fun _ ->
          incr index;
          if !index >= Array.length steps then (
            ignore (Eio.Promise.try_resolve finish ());
            Eio.Fiber.await_cancel ())
          else now := number (member "now" (step ())));
      sessions =
        (fun () ->
          match member "error" (step ()) with
          | `String e -> Error e
          | _ -> (
              match member "rows" (step ()) with
              | `List rows -> Ok (List.filter_map target_of_json rows)
              | _ -> Ok []));
      resume_target =
        (fun t ->
          resumes := `Int (Pid.to_int t.pid) :: !resumes;
          let r = member "resume" (step ()) in
          match (member "ok" r, member "crash" r) with
          | `String name, _ -> Ok name
          | _, `String text -> raise (Crash text)
          | _ ->
              let status = match member "status" r with `Int s -> s | _ -> 409 in
              let text = match member "text" r with `String s -> s | _ -> "" in
              Error (resume_error_of ~status text));
      pending_file = path;
      log = (fun _ -> ());
    }
  in
  let t = create effects in
  start ~sw t;
  Eio.Promise.await finished;
  let pending = List.map (fun p -> `Int (Pid.to_int p)) (call t Pending_pids) in
  let moved =
    List.map (fun (p, n) -> `List [ `Int (Pid.to_int p); `String n ]) (call t Moved)
  in
  shutdown t;
  let file =
    match In_channel.with_open_bin path In_channel.input_all with
    | s -> `String s
    | exception Sys_error _ -> `Null
  in
  print
    (`Assoc
       [
         ("pending", `List pending);
         ("done", `List moved);
         ("resumes", `List (List.rev !resumes));
         ("file", file);
       ])

let () =
  match Array.to_list Sys.argv |> List.tl with
  | [ "looks" ] -> looks ()
  | [ "load"; path ] -> print_endline (dump_pending (load_pending path))
  | [ "scenario"; path ] -> scenario path
  | _ -> exit 2
