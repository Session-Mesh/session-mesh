(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let rec make_directory ?(mode = 0o777) directory =
  if not (Sys.file_exists directory) then (
    let parent = Filename.dirname directory in
    if parent <> directory then make_directory parent;
    try Unix.mkdir directory mode
    with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let urandom n =
  In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n)

let token_urlsafe bytes =
  Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet bytes
