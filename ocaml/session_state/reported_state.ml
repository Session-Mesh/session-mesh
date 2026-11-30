(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Y = Yojson.Safe

let agy_quiet_default = 30.
let agy_quiet_range = (1., 600.)

(* Python's float(text): surrounding whitespace, an optional sign, digits with
   an optional fraction and exponent, inf and nan; underscores between digits.
   Only the finite values matter here. *)
let agy_quiet_seconds = function
  | None -> agy_quiet_default
  | Some raw ->
      if String.trim raw = "" then agy_quiet_default
      else
        let t = String.trim raw in
        (* digits may be grouped with single underscores: 1_0 is 10 *)
        let n = String.length t in
        let digit i = i >= 0 && i < n && t.[i] >= '0' && t.[i] <= '9' in
        let ok_underscores = ref true in
        String.iteri (fun i c -> if c = '_' && not (digit (i - 1) && digit (i + 1)) then ok_underscores := false) t;
        let t = if !ok_underscores then String.concat "" (String.split_on_char '_' t) else t in
        let plain =
          String.length t > 0
          && String.for_all (fun c -> (c >= '0' && c <= '9') || c = '.' || c = '-' || c = '+' || c = 'e' || c = 'E') t
          && (t.[String.length t - 1] <> '.' || String.length t > 1)
        in
        let value = if plain then float_of_string_opt t else None in
        (match value with
        | Some v when Float.is_finite v && fst agy_quiet_range <= v && v <= snd agy_quiet_range -> v
        | _ -> agy_quiet_default)

let uuid s =
  String.length s = 36
  && List.for_all Fun.id
       (List.init 36 (fun i ->
            if i = 8 || i = 13 || i = 18 || i = 23 then s.[i] = '-' else Jx.is_hex s.[i]))

let opencode s =
  let n = String.length s in
  n >= 12 && n <= 64 && String.sub s 0 4 = "ses_"
  && String.for_all Jx.is_alnum (String.sub s 4 (n - 4))

let agy s =
  let n = String.length s in
  n >= 8 && n <= 64 && Jx.is_alnum s.[0]
  && String.for_all (fun c -> Jx.is_alnum c || c = '_' || c = '-') (String.sub s 1 (n - 1))

let session_re = function
  | "pi" | "gemini" | "vibe" -> Some uuid
  | "opencode" -> Some opencode
  | "agy" -> Some agy
  | _ -> None

let accounts_digest = function
  | `String s -> String.length s = 64 && String.for_all Jx.is_hex s
  | _ -> false

let status_of_hook = function
  | "working" -> Some ("busy", `Null)
  | "done" -> Some ("idle", `Null)
  | "waiting_permission" -> Some ("waiting", `String "permission prompt")
  | "waiting_question" -> Some ("waiting", `String "input needed")
  | _ -> None

let set_state agent (status, waiting_for) =
  Jx.set "waiting_for" waiting_for (Jx.set "status" (`String status) agent)

let predates_process agent hook =
  match Jx.get "started" agent with
  | (`Int _ | `Float _ | `Intlit _) as s -> (
      match Jx.num s with
      | Some started -> started > 0. && Jx.num_or_zero (Jx.get "received" hook) < started -. 2.
      | None -> false)
  | _ -> false

let agy_waits_for_you ~now ~agy_quiet entry hook =
  let last = Float.max (Jx.num_or_zero (Jx.get "received" hook)) (Jx.num_or_zero (Jx.get "activity" entry)) in
  last > 0. && now -. last >= agy_quiet

let set_agent entry agent = Jx.set "agent" agent entry

let hook_type hook = match Jx.get "type" hook with `String s -> Some s | _ -> None

let is_dict = function `Assoc _ -> true | _ -> false

let apply_one ~now ~agy_quiet entry =
  let agent = Jx.get "agent" entry and hook = Jx.get "hook" entry in
  let kind = match (is_dict agent, Jx.get "type" agent) with true, `String k -> Some k | _ -> None in
  match kind with
  | Some kind when session_re kind <> None && is_dict hook ->
      let re = Option.get (session_re kind) in
      if predates_process agent hook then entry
      else if kind = "pi" then (
        let detail = match Jx.get "detail" hook with `Assoc _ as d -> d | _ -> `Assoc [] in
        let session = Jx.get "session" detail and pid = Jx.get "pid" detail in
        let pid_matches =
          match (pid, Jx.get "pid" agent) with
          | `Int p, `Int q -> p > 0 && p = q
          | `Int p, `Float q -> p > 0 && float_of_int p = q
          | _ -> false
        in
        match session with
        | `String s
          when Jx.get "source" detail = `String "pi" && pid_matches
               && Jx.get "foreground" agent = `Bool true && re s ->
            let agent =
              Jx.set "identity_source" (`String "pi_hook") (Jx.set "session_id" (`String s) agent)
            in
            let agent =
              match (Jx.get "seq" detail, Jx.get "hook" detail) with
              | `Int seq, `String "pi_activity"
                when seq > 0
                     && (match Jx.get "account" entry with `Null | `String "default" -> false | _ -> true)
                     && accounts_digest (Jx.get "account_context_revision" entry) -> (
                  match Option.bind (hook_type hook) status_of_hook with
                  | Some st -> set_state agent st
                  | None -> agent)
              | _ -> agent
            in
            set_agent entry agent
        | _ -> entry)
      else
        let agent =
          match Option.bind (hook_type hook) status_of_hook with
          | Some st -> set_state agent st
          | None -> agent
        in
        let agent =
          if kind = "agy" && hook_type hook = Some "working" && agy_waits_for_you ~now ~agy_quiet entry hook then
            set_state agent ("waiting", `Null)
          else agent
        in
        let session = Jx.get "session" (Jx.get "detail" hook |> function `Assoc _ as d -> d | _ -> `Assoc []) in
        let replaces = kind = "opencode" || Jx.get "session_id" agent = `Null in
        let agent =
          match session with
          | `String s when replaces && re s ->
              Jx.set "identity_source" (`String (kind ^ "_hook")) (Jx.set "session_id" (`String s) agent)
          | _ -> agent
        in
        set_agent entry agent
  | _ -> entry

let apply_reported_state ~now ~agy_quiet mesh = List.map (apply_one ~now ~agy_quiet) mesh

let apply_copilot_one entry =
  let agent = Jx.get "agent" entry and hook = Jx.get "hook" entry in
  if not (is_dict agent && Jx.get "type" agent = `String "copilot" && is_dict hook) then entry
  else if predates_process agent hook then entry
  else
    let agent =
      match Option.bind (hook_type hook) status_of_hook with Some st -> set_state agent st | None -> agent
    in
    let detail = match Jx.get "detail" hook with `Assoc _ as d -> d | _ -> `Assoc [] in
    let agent =
      match Jx.get "session" detail with
      | `String s when uuid s ->
          Jx.set "identity_source" (`String "copilot_hooks") (Jx.set "session_id" (`String s) agent)
      | _ -> agent
    in
    set_agent entry agent

let apply_copilot_hooks mesh = List.map apply_copilot_one mesh
