(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let agents = [ "claude"; "codex"; "pi"; "opencode"; "gemini"; "agy"; "copilot"; "vibe" ]

let alnum = function '0'..'9' | 'A'..'Z' | 'a'..'z' -> true | _ -> false

let field key fields = List.assoc_opt key fields
let identity fields =
  match field "agent" fields, field "id" fields with
  | Some (`String agent), Some (`String id)
    when List.mem agent agents && String.length id >= 8 && String.length id <= 64
      && alnum id.[0] && String.for_all (fun c -> alnum c || c = '_' || c = '-') id ->
      Some (agent, id)
  | _ -> None

let exact_keys fields keys =
  List.sort String.compare (List.map fst fields) = List.sort String.compare keys

let valid_pin = function
  | `Assoc fields ->
      let keys = [ "agent"; "id"; "label" ] in
      Option.is_some (identity fields)
      && (exact_keys fields keys ||
          (exact_keys fields ("guessed" :: keys) && field "guessed" fields = Some (`Bool true)))
      && (match field "label" fields with
          | Some (`String s) when String.is_valid_utf_8 s ->
              Array.fold_left (fun n c -> n + if c > 0xffff then 2 else 1) 0 (Py_unicode.code_points s) <= 256
          | _ -> false)
  | _ -> false

let reply pins = G5_http.json (`Assoc [ "pins", `List pins ])
let unavailable () = G5_http.exn 503 ~text:"Pins unavailable"

let load path =
  try
    let fd = Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
    let ic = Unix.in_channel_of_descr fd in
    Fun.protect ~finally:(fun () -> close_in_noerr ic) (fun () ->
      let bytes = In_channel.length ic in
      if bytes > 262144L then None
      else
        match Yojson.Safe.from_string (really_input_string ic (Int64.to_int bytes)) with
        | `List pins when List.length pins <= 100 && List.for_all valid_pin pins -> Some pins
        | _ -> None)
  with
  | Unix.Unix_error (Unix.ENOENT, _, _) -> Some []
  | Unix.Unix_error _ | Sys_error _ | End_of_file | Yojson.Json_error _ -> None

let handle ~dir command =
  let path = Filename.concat dir "pinned-sessions.json" in
  match load path with
  | None -> unavailable ()
  | Some pins ->
    let change key pin =
      let others = List.filter (function `Assoc fields -> identity fields <> key | _ -> true) pins in
      let next = match pin with None -> others | Some p -> p :: others in
      if List.length next > 100 then G5_http.exn 409 ~text:"Pin limit reached"
      else if next = pins then reply pins
      else match Launch_settings.atomic_write path (Yojson.Safe.to_string (`List next)) 0o600 with
        | Ok () -> reply next
        | Error _ -> unavailable ()
    in
    match command with
    | None -> reply pins
    | Some fields ->
        match field "op" fields, field "pin" fields with
        | Some (`String "pin"), Some (`Assoc values as pin)
          when exact_keys fields ["op"; "pin"] && valid_pin pin -> change (identity values) (Some pin)
        | Some (`String "rename"), Some (`Assoc values as pin)
          when exact_keys fields ["op"; "pin"] && valid_pin pin ->
            let key = identity values in
            if List.exists (function `Assoc p -> identity p = key | _ -> false) pins
            then change key (Some pin) else reply pins
        | Some (`String "unpin"), None when exact_keys fields ["op"; "agent"; "id"] && Option.is_some (identity fields) -> change (identity fields) None
        | _ -> G5_http.exn 400 ~text:"Invalid pin"
