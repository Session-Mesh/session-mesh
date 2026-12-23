(******************************************************************************)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                  *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                           *)
(******************************************************************************)

let test () =
  List.iter
    (fun enabled ->
      Mesh_profile.set_enabled enabled;
      let _trace = (None [@mesh.profile.trace]) in
      (match Sys.getenv_opt "MESH_PROFILE_EXPECT_ENABLED" with
      | Some "1" -> Alcotest.(check bool) "activation" enabled (Option.is_some _trace)
      | Some "0" -> Alcotest.(check bool) "build erasure" false (Option.is_some _trace)
      | _ -> if not enabled then Alcotest.(check bool) "disabled" false (Option.is_some _trace));
      let count = ref 0 in
      let result = (incr count; 42) [@mesh.profile (_trace, "test.value")] in
      Alcotest.(check int) "original result" 42 result;
      Alcotest.(check int) "evaluated once" 1 !count;
      Alcotest.check_raises "exception retained" Exit (fun () ->
          (raise Exit) [@mesh.profile (_trace, "test.exception")]))
    [ false; true ]

let concurrent_records () =
  let path = Filename.temp_file "mesh-profile" ".log" in
  Fun.protect ~finally:(fun () -> Sys.remove path) (fun () ->
      let saved = Unix.dup Unix.stderr in
      let output = Unix.openfile path [ Unix.O_WRONLY; Unix.O_TRUNC ] 0o600 in
      flush stderr;
      Unix.dup2 output Unix.stderr;
      Unix.close output;
      Fun.protect
        ~finally:(fun () ->
          Mesh_profile.set_enabled false;
          flush stderr;
          Unix.dup2 saved Unix.stderr;
          Unix.close saved)
        (fun () ->
          Mesh_profile.set_enabled true;
          let threads =
            List.init 8 (fun _ -> Thread.create (fun () ->
                for _ = 1 to 1000 do
                  Mesh_profile.span (Mesh_profile.trace ()) "test.concurrent" (fun () -> ())
                done) ())
          in
          List.iter Thread.join threads);
      let seen = Hashtbl.create 8000 in
      In_channel.with_open_text path (fun input ->
          In_channel.fold_lines
            (fun () line ->
              let id =
                Scanf.sscanf line
                  "mesh-profile trace=%d span=test.concurrent start_ns=%Ld duration_ms=%f cpu_ms=%f%!"
                  (fun id _ _ _ -> id)
              in
              Hashtbl.replace seen id ()) () input);
      Alcotest.(check int) "unique complete records" 8000 (Hashtbl.length seen))

let () =
  Alcotest.run "profile"
    [ "span", [ Alcotest.test_case "preserves evaluation" `Quick test;
                Alcotest.test_case "concurrent records" `Quick concurrent_records ] ]
