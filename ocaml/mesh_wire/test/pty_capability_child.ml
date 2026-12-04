(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Disposable PTY probe child of pty_capability: fixed metadata and markers,
   never owner data. It reports its own process identity, then either says
   nothing more ("withhold") or answers PING with PONG. *)

external getsid : unit -> int = "pty_capability_getsid"
external getpgrp : unit -> int = "pty_capability_getpgrp"

let () =
  let tty = Unix.openfile "/dev/tty" [ Unix.O_RDONLY ] 0 in
  let metadata =
    `Assoc
      [
        ("pid", `Int (Unix.getpid ()));
        ("sid", `Int (getsid ()));
        ("pgid", `Int (getpgrp ()));
        ("cwd", `String (Sys.getcwd ()));
        ( "tty",
          `Bool
            (Unix.isatty Unix.stdin && Unix.isatty Unix.stdout
           && Unix.isatty Unix.stderr) );
        ("controlling_tty", `Bool (Unix.isatty tty));
      ]
  in
  print_endline (Yojson.Safe.to_string metadata);
  Unix.close tty;
  if Array.length Sys.argv > 1 && Sys.argv.(1) = "withhold" then Unix.sleepf 30.
  else (
    print_endline "READY";
    if input_line stdin <> "PING" then exit 2;
    print_endline "PONG";
    Unix.sleepf 30.)
