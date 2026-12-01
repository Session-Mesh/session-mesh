(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type nonce = string

let nonce_of_bytes bytes =
  String.concat ""
    (List.init (String.length bytes) (fun i ->
         Printf.sprintf "%02x" (Char.code bytes.[i])))

let nonce_to_string n = n

let fresh_nonce () =
  match Unix.openfile "/dev/urandom" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error (e, _, _) -> Error (Unix.error_message e)
  | fd ->
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          let buf = Bytes.create 16 in
          let rec fill off =
            if off >= 16 then Ok (nonce_of_bytes (Bytes.to_string buf))
            else
              match Unix.read fd buf off (16 - off) with
              | 0 -> Error "no random bytes"
              | n -> fill (off + n)
              | exception Unix.Unix_error (Unix.EINTR, _, _) -> fill off
              | exception Unix.Unix_error (e, _, _) ->
                  Error (Unix.error_message e)
          in
          fill 0)

let issue ~master ~name ~nonce =
  let key =
    Digestif.SHA256.(
      to_raw_string (hmac_string ~key:master "session-mesh/session-token/v1"))
  in
  let mac =
    Digestif.SHA256.(
      to_hex (hmac_string ~key ("ms1\000" ^ name ^ "\000" ^ nonce)))
  in
  String.concat "." [ "ms1"; name; nonce; mac ]
