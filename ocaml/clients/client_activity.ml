(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

type idle_support = Unavailable | Unreliable | Observable

module type S = sig
  val idle_support : idle_support
  val idle_refusal : string option
  val resource_observable : bool
  val looks_idle : now:float -> status:string option -> updated:float option -> bool
  val looks_idle_json : wall:(unit -> float) -> Yojson.Safe.t -> bool G7b_error.r
end

let quiet_seconds = 90.

(* The adoption protocol preserves legacy JSON number/error semantics. The
   typed watcher has already validated its timestamps before calling looks_idle. *)
let quiet_json ~wall agent =
  G7b_error.guard @@ fun () ->
  let updated = G7b_py.get_or_null agent "updated" in
  if not (G7b_py.truthy updated) then Ok false else
  let timestamp = match updated with
    | `Int i -> float_of_int i
    | `Intlit s -> float_of_string s
    | `Float f -> f
    | `Bool true -> 1.
    | `Bool false | `Null | `String _ | `List _ | `Assoc _ ->
        raise (G7b_py.Crash "TypeError: unsupported operand")
  in
  Ok (wall () -. timestamp > quiet_seconds)

module Unsupported = struct
  let idle_support = Unavailable
  let idle_refusal = Some "This agent does not report a reliable idle state; manual restart only"
  let resource_observable = false
  let looks_idle ~now:_ ~status:_ ~updated:_ = false
  let looks_idle_json ~wall:_ _ = Ok false
end

module Pi = struct
  include Unsupported
  let idle_support = Unreliable
  let idle_refusal = Some "Pi does not report a reliable idle state; manual restart only"
end

module Claude = struct
  let idle_support = Observable
  let idle_refusal = None
  let resource_observable = true
  let looks_idle ~now:_ ~status ~updated:_ =
    match status with Some ("idle" | "waiting") -> true | _ -> false
  let looks_idle_json ~wall:_ agent =
    G7b_error.guard @@ fun () ->
    let status = G7b_py.get_or_null agent "status" in
    Ok (G7b_py.eq status (`String "idle") || G7b_py.eq status (`String "waiting"))
end

module Codex = struct
  let idle_support = Observable
  let idle_refusal = None
  let resource_observable = true
  let looks_idle ~now ~status:_ ~updated =
    match updated with Some u when u <> 0. -> now -. u > quiet_seconds | _ -> false
  let looks_idle_json = quiet_json
end

module Opencode = struct
  let idle_support = Observable
  let idle_refusal = None
  let resource_observable = false
  let looks_idle ~now ~status ~updated =
    status = Some "idle" && Codex.looks_idle ~now ~status ~updated
  let looks_idle_json ~wall agent =
    G7b_error.guard @@ fun () ->
    if not (G7b_py.eq (G7b_py.get_or_null agent "status") (`String "idle")) then Ok false
    else quiet_json ~wall agent
end
