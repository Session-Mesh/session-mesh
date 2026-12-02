(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Test server only, never installed: mesh-web with the History routes and
   POST /api/history/resume answered on a History owner and the native account
   profiles, for tests/web-front-history-resume-differential.test.ts. The
   launch is a stub (the lifecycle owner's new_session is not instantiated in
   the front yet) that refuses as the PTY host the test runs server.py against
   does, so the test compares every answer up to the launch. No session is
   listed: no conversation is live. *)

module Stub_launch : History_resume.LAUNCH = struct
  let new_session (_ : G7b_launch.start) =
    Error (G7b_error.bad_request "launch refused by the test host")

  let resume_command ~agent ~sid =
    Ok
      (Printf.sprintf "%s --resume %s"
         (Mesh_history_state.Agent.to_string agent)
         (Front_history.Sid.to_string sid))

  let pi_transcript ~sid:_ ~root:_ = None
  let restore_label ~name:_ ~agent:_ ~sid:_ = ()
end

module Resume = History_resume.Make (Stub_launch)

let () =
  let holds =
    Conversation_holds.create ~now:(fun () ->
        Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9)
  in
  let lock () =
    let m = Eio.Mutex.create () in
    { History_resume.locked = (fun f -> Eio.Mutex.use_rw ~protect:true m f) }
  in
  let restore_lock = lock () and organisation_lock = lock () in
  let native_history_resume ~sw ~env ~config ~install_dir ~history ~accounts =
    Resume.build ~live_where:(fun _ _ -> None) ~restore_lock ~organisation_lock
      ~holds ~sw ~env ~config ~install_dir ~history ~accounts
  in
  Front_main.run ~native_history:(fun _ _ -> None) ~native_history_resume
    ~native_events:false ()
