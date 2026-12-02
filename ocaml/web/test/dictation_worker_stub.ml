(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* Private worker stand-in, with a successful epoch rotation whose first
   acknowledgement is lost. No inference backend or Python is involved. *)
let json = Yojson.Safe.to_string
let member = Yojson.Safe.Util.member
let string = Yojson.Safe.Util.to_string
let epoch n = Printf.sprintf "00000000-0000-0000-0000-%012x" n

let announce name value =
  print_endline (json (`Assoc [ (name, `String value) ]))

let respond oc status value =
  let body = json value in
  Printf.fprintf oc
    "HTTP/1.1 %d Test\r\n\
     Content-Type: application/json\r\n\
     Content-Length: %d\r\n\
     Connection: close\r\n\
     \r\n\
     %s"
    status (String.length body) body;
  flush oc

let header_values ic =
  let rec gather headers =
    let line = input_line ic |> String.trim in
    if line = "" then headers
    else
      match String.index_opt line ':' with
      | None -> failwith "malformed test header"
      | Some split ->
          let name = String.sub line 0 split |> String.lowercase_ascii in
          let value =
            String.sub line (split + 1) (String.length line - split - 1)
            |> String.trim
          in
          gather ((name, value) :: headers)
  in
  gather []

let listen bootstrap =
  Random.self_init ();
  let directory =
    Filename.concat "/tmp"
      (Printf.sprintf "mesh-dictation-stub-%d-%x" (Unix.getpid ())
         (Random.bits ()))
  in
  let socket = Filename.concat directory "worker.sock" in
  let listener = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.mkdir directory 0o700;
  Fun.protect
    ~finally:(fun () ->
      Unix.close listener;
      if Sys.file_exists socket then Unix.unlink socket;
      Unix.rmdir directory)
    (fun () ->
      announce "directory" directory;
      Unix.bind listener (Unix.ADDR_UNIX socket);
      Unix.chmod socket 0o600;
      Unix.listen listener 8;
      announce "socket" socket;
      let selected = ref (member "principal" bootstrap |> string) in
      let secret = member "secret" bootstrap |> string in
      let generation = ref 0 and reads = ref 0 in
      let state () =
        `Assoc
          [
            ("epoch", `String (epoch !generation));
            ("principal", `String !selected);
          ]
      in
      let serve fd =
        let ic = Unix.in_channel_of_descr fd in
        let oc = Unix.out_channel_of_descr (Unix.dup fd) in
        Fun.protect
          ~finally:(fun () ->
            close_out_noerr oc;
            close_in_noerr ic)
          (fun () ->
            let request = input_line ic |> String.trim in
            let headers = header_values ic in
            let get name = List.assoc name headers in
            let body =
              really_input_string ic (int_of_string (get "content-length"))
            in
            assert (get "x-mesh-bridge" = secret);
            let principal = get "x-mesh-principal" in
            match request with
            | "GET /internal/principal HTTP/1.1" ->
                incr reads;
                respond oc 200 (state ())
            | "POST /internal/principal HTTP/1.1" ->
                let expected =
                  Yojson.Safe.from_string body
                  |> member "expected_epoch" |> string
                in
                assert (expected = epoch !generation);
                incr generation;
                selected := principal;
                if !generation <> 1 then respond oc 200 (state ())
            | "GET /api/transcribe/config HTTP/1.1" ->
                assert (principal = !selected);
                respond oc 200
                  (`Assoc
                     [
                       ("reads", `Int !reads);
                       ("rotations", `Int !generation);
                       ("socket", `String socket);
                     ])
            | "GET /api/transcribe/exit-without-cleanup HTTP/1.1" ->
                assert (principal = !selected);
                Unix._exit 17
            | _ -> failwith "unexpected test request")
      in
      let rec loop () =
        let ready, _, _ = Unix.select [ Unix.stdin; listener ] [] [] (-1.) in
        if not (List.mem Unix.stdin ready) then (
          let fd, _ = Unix.accept ~cloexec:true listener in
          serve fd;
          loop ())
      in
      loop ())

let () =
  assert (Sys.getenv_opt "MESH_WHISPER_UNIT_TEST" = Some "yes");
  assert (Sys.getenv_opt "MESH_UNRELATED" = None);
  match Sys.getenv_opt "MESH_WHISPER_UNIT_INVALID" with
  | Some "yes" -> print_endline "invalid_configuration"
  | _ ->
      let bootstrap = read_line () |> Yojson.Safe.from_string in
      assert (
        member "parent" bootstrap |> Yojson.Safe.Util.to_int = Unix.getppid ());
      assert (
        member "inventory" bootstrap |> string = "/unused/worker-test-pty.sock");
      assert (member "secret" bootstrap |> string |> String.length = 64);
      listen bootstrap
