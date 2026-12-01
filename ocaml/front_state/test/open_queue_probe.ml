(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test probe (native probe MESH_OPEN_QUEUE_PROBE): one operation of the open
   queue per input line, as JSON; one line out per operation, its result and
   the queue then ({"result": ..., "queue": [...]}).
   tests/front-open-queue-vectors.test.ts runs the same lines through
   opens.py. *)

let field json key =
  match json with `Assoc l -> List.assoc_opt key l | _ -> None

let num json key =
  match field json key with
  | Some (`Int i) -> float_of_int i
  | Some (`Float f) -> f
  | _ -> failwith ("number expected: " ^ key)

let str json key =
  match field json key with Some (`String s) -> s | _ -> failwith ("text expected: " ^ key)

let () =
  let queue = ref None in
  let get () = match !queue with Some q -> q | None -> failwith "create first" in
  try
    while true do
      let line = input_line stdin in
      let op = Yojson.Safe.from_string line in
      let now = num op "now" in
      let result : Yojson.Safe.t =
        match str op "op" with
        | "create" ->
            queue := Some (Open_queue.create ~now);
            `Null
        | "record" ->
            let command =
              match str op "kind" with
              | "board-open" -> Open_queue.Board_open
              | "board-refresh" -> Open_queue.Board_refresh
              | "demo-scene-open" ->
                  Open_queue.Demo_open
                    (match field op "demo_id" with Some (`String d) -> Some d | _ -> None)
              | other -> failwith other
            in
            `Bool
              (Open_queue.record (get ()) ~now ~session:(str op "session")
                 ~identity:(num op "identity") command)
        | "discard" ->
            let family =
              match str op "family" with
              | "board" -> Open_queue.Board
              | "demo" -> Open_queue.Demo
              | other -> failwith other
            in
            let identity =
              match field op "identity" with
              | Some `Null | None -> None
              | Some _ -> Some (num op "identity")
            in
            Open_queue.discard (get ()) ~now family ~session:(str op "session") ~identity;
            `Null
        | "document" ->
            Open_queue.record_document (get ()) ~now (fun seq ->
                `Assoc
                  [
                    ("kind", `String "file");
                    ("target", `String (str op "target"));
                    ("seq", `Int seq);
                    ("at", `Float now);
                    ("session", `Null);
                    ("reload", `Bool false);
                    ("watch", `Bool false);
                  ]);
            `Null
        | "snapshot" ->
            let live =
              match field op "live" with
              | Some (`List pairs) ->
                  Some
                    (List.map
                       (function
                         | `List [ `String n; c ] -> (n, num (`Assoc [ ("c", c) ]) "c")
                         | _ -> failwith "live")
                       pairs)
              | _ -> None
            in
            `List (Open_queue.snapshot (get ()) ~now ~live)
        | other -> failwith other
      in
      let queue =
        match !queue with
        | Some q -> `List (Open_queue.snapshot q ~now ~live:None)
        | None -> `Null
      in
      print_endline
        (Yojson.Safe.to_string (`Assoc [ ("result", result); ("queue", queue) ]))
    done
  with End_of_file -> ()
