(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

module Client_key = struct
  type t = string

  (* Base64 of 16 bytes is 22 significant characters and "==": decoding then
     re-encoding must give the same text, which refuses any other alphabet,
     missing padding and non-zero trailing bits. *)
  let of_header key =
    if String.length key <> 24 then Error `Invalid_key
    else
      match Base64.decode ~pad:true key with
      | Ok raw
        when String.length raw = 16 && Base64.encode_string ~pad:true raw = key
        ->
          Ok key
      | Ok _ | Error _ -> Error `Invalid_key

  let accept key =
    Digestif.SHA1.(digest_string (key ^ guid) |> to_raw_string)
    |> Base64.encode_string ~pad:true
end

type refusal =
  | Not_get
  | Not_http_1_1
  | No_websocket_upgrade
  | No_connection_upgrade
  | Unsupported_version
  | Invalid_key

let is_blank c = c = ' ' || c = '\t'

let trim s =
  let n = String.length s in
  let i = ref 0 and j = ref n in
  while !i < n && is_blank s.[!i] do
    incr i
  done;
  while !j > !i && is_blank s.[!j - 1] do
    decr j
  done;
  String.sub s !i (!j - !i)

let tokens values =
  List.concat_map (String.split_on_char ',') values
  |> List.map (fun v -> String.lowercase_ascii (trim v))

let ( let* ) = Result.bind
let require cond refusal = if cond then Ok () else Error refusal

let check ~meth ~version headers =
  let all name = Http.Header.get_multi headers name in
  let* () = require (meth = `GET) Not_get in
  let* () = require (version = `HTTP_1_1) Not_http_1_1 in
  let* () =
    require
      (match all "upgrade" with
      | [ v ] -> String.lowercase_ascii (trim v) = "websocket"
      | [] | _ :: _ :: _ -> false)
      No_websocket_upgrade
  in
  let* () =
    require
      (List.mem "upgrade" (tokens (all "connection")))
      No_connection_upgrade
  in
  let* () =
    require
      (match all "sec-websocket-version" with
      | [ v ] -> trim v = "13"
      | [] | _ :: _ :: _ -> false)
      Unsupported_version
  in
  match all "sec-websocket-key" with
  | [ key ] ->
      Client_key.of_header (trim key)
      |> Result.map_error (fun `Invalid_key -> Invalid_key)
  | [] | _ :: _ :: _ -> Error Invalid_key

let response_headers key =
  [
    ("upgrade", "websocket");
    ("connection", "Upgrade");
    ("sec-websocket-accept", Client_key.accept key);
  ]
