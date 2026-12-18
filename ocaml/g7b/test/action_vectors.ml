(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Double
module A = G7b_session_actions

module Env = struct
  include Host

  type executing = json

  let executing_json i = i

  let begin_execution id =
    record [ `String "begin_execution"; `String id ];
    Result.map (function `Null -> None | i -> Some i) (outcome (stub "begin_execution"))

  let status id =
    record [ `String "status"; `String id ];
    outcome (stub "status")

  let finish id (f : A.finish) =
    record
      [
        `String "finish"; `String id;
        (match f with
        | Done r -> `Assoc [ ("result", r) ]
        | Execution_unknown error -> `Assoc [ ("state", `String "execution_unknown"); ("error", `String error) ]
        | Failed { error; detail } ->
            `Assoc [ ("error", `String error); ("detail", match detail with Some d -> d | None -> `Null) ]);
      ];
    Ok (`Assoc [ ("finished", `String id) ])

  let new_nonce = Relaunch_vectors.Env.new_nonce

  let execute item ~create_nonce =
    record [ `String "execute"; field item "id"; str_opt create_nonce ];
    outcome (stub "execute")

  let flow_record r =
    record [ `String "flow_record"; r ];
    unit_of (stub "flow_record")

  let log _ = ()
end

module R = A.Make (Env)

let strings = function `List l -> List.filter_map (function `String s -> Some s | _ -> None) l | _ -> []

let run c : json =
  reset c;
  let a = field c "args" in
  let result =
    match Relaunch_vectors.s c "fn" with
    | "model_argv" ->
        Ok
          (`List
            (List.map (fun s -> `String s)
               (A.model_argv (strings (field a "argv")) (match field a "model" with `String m -> Some m | _ -> None))))
    | "run_once" -> R.run_once (Relaunch_vectors.s a "request_id")
    | other -> Error (G7b_error.Crash other)
  in
  `Assoc [ ("trace", `List (List.rev !trace)); ("result", result_json result) ]
