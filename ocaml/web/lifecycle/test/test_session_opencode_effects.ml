(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The checks of the OpenCode resume report that tests/web-front-session-opencode.test.ts does not reach: the
   reporter's process (accountswitch.opencode_resume_peer_matches) and the listener against other reporters. *)

module E = Session_opencode_effects

let client = Filename.concat (Sys.getcwd ()) "resume_client.exe"
let operation = "op-1"
let conversation = "ses_conversation"
let line = Printf.sprintf {|{"operation": "%s", "session": "%s"}|} operation conversation ^ "\n"

(* the process identity is read from /proc (Linux only): these checks are skipped where it is absent *)
let require_proc () = if not (Sys.file_exists "/proc/self/stat") then Alcotest.skip ()

let identity_of pid =
  match E.process_environment (`Int pid) ~selected:[] with
  | Some (_, identity) -> identity
  | None -> Alcotest.fail "no process identity"

let pid_of identity = match identity with `Assoc l -> List.assoc "process_pid" l | _ -> `Null

(* ------------------------------------------------------------ peer_matches *)

let with_process ~env f =
  Eio_main.run @@ fun stdenv ->
  Eio.Switch.run @@ fun sw ->
  let mgr = Eio.Stdenv.process_mgr stdenv in
  let p = Eio.Process.spawn ~sw mgr ~env:(Array.of_list env) [ "/bin/sleep"; "30" ] in
  Fun.protect ~finally:(fun () -> Eio.Process.signal p Sys.sigkill) (fun () -> f (Eio.Process.pid p))

let observed ?(comm = "opencode") ?(pgrp = 40) ?(tpgid = 40) ?incarnation identity =
  let start = match identity with `Assoc l -> List.assoc "process_start" l | _ -> `Null in
  `Assoc
    [
      ("pid", pid_of identity); ("sid", `Int 7); ("comm", `String comm); ("pgrp", `Int pgrp); ("tpgid", `Int tpgid);
      ("incarnation", Option.value incarnation ~default:start);
    ]

let profile = `Assoc [ ("XDG_DATA_HOME", `String "/profiles/a/data") ]
let unset = [ `String "OPENAI_API_KEY" ]

let matches ?(env = profile) identity observed =
  E.peer_matches ~identity ~observed ~shell_pid:(`Int 7) ~env ~unset

let peer_matches () =
  require_proc ();
  with_process ~env:[ "PATH=/usr/bin:/bin"; "XDG_DATA_HOME=/profiles/a/data" ] (fun pid ->
      let identity = identity_of pid in
      Alcotest.(check bool) "the foreground opencode of the profile" true (matches identity (observed identity));
      Alcotest.(check bool) "another program" false (matches identity (observed ~comm:"bash" identity));
      Alcotest.(check bool) "in the background" false (matches identity (observed ~tpgid:41 identity));
      Alcotest.(check bool) "no process group" false (matches identity (observed ~pgrp:0 ~tpgid:0 identity));
      Alcotest.(check bool) "another start" false (matches identity (observed ~incarnation:(`String "1") identity));
      Alcotest.(check bool)
        "another session" false
        (E.peer_matches ~identity ~observed:(observed identity) ~shell_pid:(`Int 8) ~env:profile ~unset);
      Alcotest.(check bool)
        "another profile" false
        (matches ~env:(`Assoc [ ("XDG_DATA_HOME", `String "/profiles/b/data") ]) identity (observed identity));
      let stale = `Assoc [ ("process_pid", `Int pid); ("process_start", `String "1") ] in
      Alcotest.(check bool) "an identity of another start" false (matches stale (observed stale)));
  with_process ~env:[ "XDG_DATA_HOME=/profiles/a/data"; "OPENAI_API_KEY=sk-ambient" ] (fun pid ->
      let identity = identity_of pid in
      Alcotest.(check bool) "an ambient credential left" false (matches identity (observed identity)));
  with_process ~env:[ "XDG_DATA_HOME=/profiles/a/data"; "OPENAI_API_KEY=" ] (fun pid ->
      let identity = identity_of pid in
      Alcotest.(check bool) "an empty credential is unset" true (matches identity (observed identity)))

(* ---------------------------------------------------------- resume_listener *)

let report mgr ~sw address ?(delay = 0.) text =
  let out = Buffer.create 16 in
  let p =
    Eio.Process.spawn ~sw mgr ~stdout:(Eio.Flow.buffer_sink out) [ client; address; string_of_float delay; text ]
  in
  (Eio.Process.pid p, fun () -> ignore (Eio.Process.await p); Buffer.contents out)

let folders () =
  Sys.readdir (Filename.get_temp_dir_name ())
  |> Array.to_list
  |> List.filter (fun n -> String.length n > 8 && String.sub n 0 8 = "mesh-oc-")
  |> List.sort compare

let run ?report_seconds ~verify body =
  Eio_main.run @@ fun stdenv ->
  let mgr = Eio.Stdenv.process_mgr stdenv in
  let before = folders () in
  let result =
    Eio.Switch.run @@ fun sw ->
    E.resume_listener ~read_seconds:0.5 ?report_seconds ~operation ~conversation ~verify_peer:verify (body mgr ~sw)
  in
  Alcotest.(check (list string)) "the listener's folder removed" before (folders ());
  result

let ok = function Ok () -> true | Error _ -> false

let impostor_first () =
  require_proc ();
  let real = ref (-1) and seen = ref [] in
  let verify identity =
    seen := pid_of identity :: !seen;
    Ok (pid_of identity = `Int !real)
  in
  let answers = ref [] in
  let result =
    run ~verify (fun mgr ~sw address ->
        let mode = (Unix.stat address).st_perm in
        Alcotest.(check int) "the socket, private" 0o600 (mode land 0o777);
        let _, impostor = report mgr ~sw address line in
        let impostor = impostor () in
        let pid, wait = report mgr ~sw address line in
        real := pid;
        answers := [ impostor; wait () ];
        Ok ())
  in
  Alcotest.(check bool) "the report received" true (ok result);
  Alcotest.(check (list string)) "only the real reporter acknowledged" [ ""; "ok\n" ] !answers;
  Alcotest.(check int) "both checked" 2 (List.length !seen)

let refused_reports () =
  let checked = ref 0 in
  let verify _ =
    incr checked;
    Ok true
  in
  let answers = ref [] in
  let result =
    run ~report_seconds:0.5 ~verify (fun mgr ~sw address ->
        let ask ?delay text = (snd (report mgr ~sw address ?delay text)) () in
        answers :=
          [
            ask (String.make 600 'x' ^ "\n");
            ask ~delay:1.5 line;
            ask ({|{"operation": "op-2", "session": "ses_conversation"}|} ^ "\n");
            ask "no newline";
          ];
        Ok ())
  in
  Alcotest.(check (list string)) "none acknowledged" [ ""; ""; ""; "" ] !answers;
  Alcotest.(check int) "no reporter checked" 0 !checked;
  Alcotest.(check bool) "no report: TimeoutError" true
    (match result with Error (G7b_error.Crash "TimeoutError") -> true | _ -> false)

(* a check still running when the switch gives up (its checkpoint written under protection) is not acknowledged *)
let late_check () =
  let answer = ref "" in
  let verify _ =
    Eio.Cancel.protect (fun () -> Eio_unix.sleep 1.0);
    Ok true
  in
  let result =
    Eio_main.run @@ fun stdenv ->
    let mgr = Eio.Stdenv.process_mgr stdenv in
    Eio.Switch.run @@ fun outer ->
    let pending = ref (fun () -> "") in
    let result =
      Eio.Switch.run @@ fun sw ->
      E.resume_listener ~read_seconds:0.5 ~report_seconds:0.3 ~operation ~conversation ~verify_peer:verify
        (fun address ->
          ignore sw;
          let _, wait = report mgr ~sw:outer address line in
          pending := wait;
          Eio_unix.sleep 0.1;
          Ok ())
    in
    answer := !pending ();
    result
  in
  Alcotest.(check bool) "TimeoutError" true
    (match result with Error (G7b_error.Crash "TimeoutError") -> true | _ -> false);
  Alcotest.(check string) "not acknowledged" "" !answer

(* ------------------------------------------------------ with_transfer_storage *)

(* the runtime is removed even when the helper left a folder closed; a receipts link is refused *)
let transfer_storage () =
  Eio_main.run @@ fun _ ->
  let conf = Filename.temp_dir ~perms:0o700 "test-oc-conf-" "" in
  let seen = ref "" in
  let used =
    E.with_transfer_storage ~conf_dir:conf (fun (receipts, source, _target) ->
        seen := Filename.dirname source;
        Alcotest.(check int) "receipts, private" 0o700 ((Unix.lstat receipts).st_perm land 0o777);
        Out_channel.with_open_bin (Filename.concat source "store.db") (fun oc -> output_string oc "x");
        Unix.chmod source 0o000;
        Ok ())
  in
  Alcotest.(check bool) "used" true (used = Some (Ok ()));
  Alcotest.(check bool) "the runtime removed" false (Sys.file_exists !seen);
  let receipts = Filename.concat conf "opencode-transfer-receipts" in
  Unix.rmdir receipts;
  Unix.symlink conf receipts;
  Alcotest.(check bool) "a linked receipts folder refused" true
    (E.with_transfer_storage ~conf_dir:conf (fun _ -> Ok ()) = None);
  Unix.unlink receipts;
  Unix.rmdir conf

let executable_bridge () =
  let huge = "123456789012345678901234567890" in
  Alcotest.(check bool) "huge major retains its decimal literal" true
    (E.resolved { Client_executable.executable = Some "/selected/opencode"; major_decimal = Some huge }
     = (`String "/selected/opencode", `Intlit huge));
  Alcotest.(check bool) "missing executable is legacy null" true
    (E.resolved { Client_executable.executable = None; major_decimal = None } = (`Null, `Null));
  Alcotest.(check bool) "missing version is legacy null" true (E.version None = `Null);
  Alcotest.(check bool) "invalid executable keeps its legacy refusal" true
    (try ignore (E.executable_path (`Int 7)); false
     with G7b_py.Crash text -> text = "TypeError: expected str, bytes or os.PathLike object")

let route_identity () =
  require_proc ();
  let pid = Unix.getpid () in
  let identity = identity_of pid in
  let start = Yojson.Safe.Util.member "process_start" identity |> Yojson.Safe.Util.to_string in
  let with_route read =
    let dir = Filename.temp_dir ~temp_dir:"/tmp" ~perms:0o700 "mesh-route-" "" in
    let address = Filename.concat dir "route.sock" in
    let listener = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
    Unix.bind listener (Unix.ADDR_UNIX address);
    Unix.listen listener 1;
    let server = Domain.spawn (fun () ->
      let ready, _, _ = Unix.select [ listener ] [] [] 1. in
      if ready <> [] then begin
        let socket, _ = Unix.accept ~cloexec:true listener in
        Fun.protect ~finally:(fun () -> Unix.close socket) (fun () ->
          let text = "{\"session\":\"ses_routeProbe\",\"activity\":\"idle\"}\n" in
          let rec write offset =
            if offset < String.length text then
              let count = Unix.write_substring socket text offset (String.length text - offset) in
              if count = 0 then raise End_of_file else write (offset + count)
          in
          write 0)
      end) in
    Fun.protect
      ~finally:(fun () -> Fun.protect
        ~finally:(fun () -> Unix.close listener; Unix.unlink address; Unix.rmdir dir)
        (fun () -> Domain.join server))
      (fun () -> read address)
  in
  let normalize read address start =
    Option.map (fun (route : Client_opencode_route.route) -> route.session, route.activity)
      (read ~address ~pid ~process_start:start)
  in
  let readers = [
    "registered observation", normalize Mesh_clients.Opencode.Observation.route;
    "listing", normalize Listing_routes.read_opencode_route;
    "switch", (fun address start ->
      match E.read_route (`String address)
        (`Assoc [ "process_pid", `Int pid; "process_start", `String start ]) with
      | `List [ `String session; `String "idle" ] -> Some (session, Some `Idle)
      | `Null -> None
      | _ -> Alcotest.fail "unexpected live route shape");
  ] in
  List.iter (fun (label, read) ->
    Alcotest.(check bool) (label ^ " accepts exact owned peer") true
      (with_route (fun address -> read address start) = Some ("ses_routeProbe", Some `Idle));
    Alcotest.(check bool) (label ^ " refuses stale incarnation") true
      (with_route (fun address -> read address (start ^ "0")) = None)) readers

let () =
  Alcotest.run "session_opencode_effects"
    [
      ("executable bridge", [ Alcotest.test_case "legacy JSON and type refusal" `Quick executable_bridge ]);
      ("peer", [ Alcotest.test_case "opencode_resume_peer_matches" `Quick peer_matches ]);
      ("route", [ Alcotest.test_case "registry, listing and switch bind the same peer" `Quick route_identity ]);
      ( "listener",
        [
          Alcotest.test_case "an impostor first" `Quick impostor_first;
          Alcotest.test_case "long, slow, other and partial reports" `Quick refused_reports;
          Alcotest.test_case "a check that ends after the timeout" `Quick late_check;
        ] );
      ("storage", [ Alcotest.test_case "with_transfer_storage" `Quick transfer_storage ]);
    ]
