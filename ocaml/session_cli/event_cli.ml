(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module T = Event_translate

let max_stdin = 1024 * 1024
let total_timeout = 1.9

type env = {
  getenv : string -> string option;
  read_stdin : max:int -> string;
  print : string -> unit;
  eprint : string -> unit;
  now : unit -> float;
  monotonic : unit -> float;
  post :
    timeout:float -> port:Mesh_paths.port -> token:string -> body:string -> unit;
}

let limits : Mesh_jsonl_value.limits =
  { max_bytes = max_stdin; max_depth = 990; invalid_utf8 = Reject }

let decode_text text =
  match Mesh_jsonl_value.decode limits text with
  | Ok v -> Some v
  | Error _ -> None

(* json.detect_encoding on bytes, then the text json.loads reads. *)
let utf8_of_code_point buffer cp =
  Buffer.add_utf_8_uchar buffer (Uchar.of_int cp)

let transcode raw ~width ~little =
  let n = String.length raw in
  if n mod width <> 0 then None
  else
    let unit i =
      let byte k = Char.code raw.[(i * width) + k] in
      if width = 2 then
        if little then byte 0 lor (byte 1 lsl 8) else (byte 0 lsl 8) lor byte 1
      else if little then
        byte 0 lor (byte 1 lsl 8) lor (byte 2 lsl 16) lor (byte 3 lsl 24)
      else (byte 0 lsl 24) lor (byte 1 lsl 16) lor (byte 2 lsl 8) lor byte 3
    in
    let count = n / width in
    let buffer = Buffer.create n in
    let rec go i =
      if i >= count then Some (Buffer.contents buffer)
      else
        let u = unit i in
        if width = 4 then
          if Uchar.is_valid u then (
            utf8_of_code_point buffer u;
            go (i + 1))
          else None
        else if u >= 0xD800 && u < 0xDC00 then
          if i + 1 < count && unit (i + 1) >= 0xDC00 && unit (i + 1) < 0xE000
          then (
            utf8_of_code_point buffer
              (0x10000 + ((u - 0xD800) lsl 10) + (unit (i + 1) - 0xDC00));
            go (i + 2))
          else None
        else if u >= 0xDC00 && u < 0xE000 then None
        else (
          utf8_of_code_point buffer u;
          go (i + 1))
    in
    go 0

let decode_hook raw =
  let n = String.length raw in
  let byte i = Char.code raw.[i] in
  let starts p = String.starts_with ~prefix:p raw in
  let text =
    if starts "\xff\xfe\x00\x00" then
      transcode (String.sub raw 4 (n - 4)) ~width:4 ~little:true
    else if starts "\x00\x00\xfe\xff" then
      transcode (String.sub raw 4 (n - 4)) ~width:4 ~little:false
    else if starts "\xff\xfe" then
      transcode (String.sub raw 2 (n - 2)) ~width:2 ~little:true
    else if starts "\xfe\xff" then
      transcode (String.sub raw 2 (n - 2)) ~width:2 ~little:false
    else if starts "\xef\xbb\xbf" then Some (String.sub raw 3 (n - 3))
    else if n >= 4 && byte 0 = 0 then
      if byte 1 <> 0 then transcode raw ~width:2 ~little:false
      else transcode raw ~width:4 ~little:false
    else if n >= 4 && byte 1 = 0 then
      if byte 2 <> 0 || byte 3 <> 0 then transcode raw ~width:2 ~little:true
      else transcode raw ~width:4 ~little:true
    else if n = 2 && byte 0 = 0 then transcode raw ~width:2 ~little:false
    else if n = 2 && byte 1 = 0 then transcode raw ~width:2 ~little:true
    else Some raw
  in
  match text with
  | Some t when not (String.starts_with ~prefix:"\xef\xbb\xbf" t) ->
      decode_text t
  | Some _ | None -> None

let read_hook env =
  let raw = env.read_stdin ~max:(max_stdin + 1) in
  if String.length raw > max_stdin then None else decode_hook raw

let session_token env =
  match Mesh_environment.read ~getenv:env.getenv Mesh_environment.session_token with
  | None -> ""
  | Some v -> Mesh_python_text.unicode_strip v

let local_port env =
  match Mesh_paths.port env.getenv with
  | Ok port -> port
  | Error _ ->
      raise
        (T.Hook_failure "MESH_PORT must be a port number between 1 and 65535")

let send env ~token ~remaining event =
  let port = local_port env in
  env.post ~timeout:remaining ~port ~token ~body:(T.to_text event)

let main env args =
  let at = env.now () in
  let deadline = env.monotonic () +. total_timeout in
  let command = T.command_of_args args in
  let agy_payload =
    match command with
    | T.Agy hook ->
        let payload = read_hook env in
        env.print (T.agy_answer hook);
        payload
    | T.Claude | T.Gemini | T.Vibe | T.Copilot _ | T.Codex _ | T.Unknown -> None
  in
  let token = session_token env in
  if token <> "" then begin
    let event =
      match command with
      | T.Claude -> T.claude (read_hook env) ~at
      | T.Gemini -> T.gemini (read_hook env) ~at
      | T.Agy hook -> T.agy ~hook agy_payload ~at
      | T.Copilot hook -> T.copilot ~hook (read_hook env) ~at
      | T.Vibe -> T.vibe (read_hook env) ~at
      | T.Codex notification -> T.codex (decode_text notification) ~at
      | T.Unknown -> None
    in
    let remaining = deadline -. env.monotonic () in
    match event with
    | Some event when remaining > 0. -> send env ~token ~remaining event
    | Some _ | None -> ()
  end

let run env args =
  try main env args with
  | T.Hook_failure message ->
      if Mesh_environment.read ~getenv:env.getenv Mesh_environment.event_debug then
        env.eprint ("mesh-event: " ^ message)
  | Stack_overflow | Out_of_memory -> ()
  | exn ->
      if Mesh_environment.read ~getenv:env.getenv Mesh_environment.event_debug then
        env.eprint ("mesh-event: " ^ Printexc.to_string exn)
