(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let member key = function
  | `Assoc fields -> Option.value ~default:`Null (List.assoc_opt key fields)
  | _ -> `Null

let live_of_listing = function
  | `List rows ->
      Some
        (List.filter_map
           (fun row ->
             let created =
               match member "created" row with
               | `Float f -> Some f
               | `Int i -> Some (float_of_int i)
               | _ -> None
             in
             match (member "name" row, created) with
             | `String name, Some created ->
                 let session = { Lx_protocol.name; created } in
                 if not (Lx_protocol.valid_session session) then None
                 else
                   let agent =
                     match member "known_agent" (member "meta" row) with
                     | `String kind when Client_registry.known Mesh_clients.registry kind -> Some kind
                     | _ -> None
                   in
                   let pid =
                     match member "pid" row with `Int p when p > 1 -> Some p | _ -> None
                   in
                   Some { Lx_server.session; agent; pid }
             | _ -> None)
           rows)
  | _ -> None

let binding ~conf_dir token () =
  match
    Mesh_generation.read ~warn:ignore (Filename.concat conf_dir Mesh_generation.file_name)
  with
  | Ok generation ->
      Some (Lx_store.binding ~cookie_value:(Master_token.cookie_value token generation))
  (* a missing or damaged file is created or repaired by [read], which then
     answers its new generation: an [Error] is a read that failed (a
     permission, too many open files), not a change of the sign-in *)
  | Error _ -> None

(* The PTY host's [observe] on a connection of its own, held by [sw]: one C
   frame, its C answer within the host's request timeout, then D frames and
   X. *)
let observe (module Pty : Term_session.PTY) ~clock ~sw (session : Lx_protocol.session) ~replay =
  match Pty.connect ~sw with
  | Error `Host_unreachable -> Error `Unavailable
  | Ok conn -> (
      let close () = Pty.close conn in
      let request =
        `Assoc
          [
            ("op", `String "observe");
            ("name", `String session.name);
            ("created", `Float session.created);
            ("replay", `String (if replay then "snapshot" else "none"));
          ]
      in
      let answer () =
        match Pty.send conn { Mesh_wire.kind = 'C'; payload = Yojson.Safe.to_string request } with
        | Error `Closed -> Error `Unavailable
        | exception Invalid_argument _ -> Error `Denied
        | Ok () -> (
            match Pty.recv conn with
            | Ok { kind = 'C'; payload } -> (
                match Yojson.Safe.from_string payload with
                | `Assoc fields when List.assoc_opt "ok" fields = Some (`Bool true) ->
                    let replay_bytes =
                      match List.assoc_opt "replay_bytes" fields with
                      | Some (`Int n) when n >= 0 -> Some n
                      | _ -> None
                    in
                    Option.fold ~none:(Error `Unavailable) ~some:(fun n -> Ok n) replay_bytes
                | `Assoc _ -> Error `Denied
                | _ -> Error `Unavailable
                | exception Yojson.Json_error _ -> Error `Unavailable)
            | Ok _ | Error `Closed -> Error `Unavailable)
      in
      match Eio.Time.with_timeout clock Host_request.timeout (fun () -> Ok (answer ())) with
      | Ok (Ok replay_bytes) ->
          let next () =
            match Pty.recv conn with
            | Ok { kind = 'D'; payload } -> `Data payload
            | Ok { kind = 'X'; _ } -> `Exit
            | Ok _ | Error `Closed -> `Closed
          in
          Ok { Lx_server.replay_bytes; next; close }
      | Ok (Error _ as refused) ->
          close ();
          refused
      | Error `Timeout ->
          close ();
          Error `Unavailable)

let random_bytes n =
  In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n)

let start ~sw ~net ~clock (config : Front_env.t) ~socket_path ~project_client_id ~upload ~describe_document ~document ~project =
  match Front_auth.read_token (Filename.concat config.conf_dir "token") with
  | Error message -> Error message
  | Ok token ->
      let pty = Term_session.unix_pty ~net config.pty_socket in
      Lx_server.start ~sw
        {
          Lx_server.socket_path;
          store_path = Filename.concat config.conf_dir "local-clients.json";
          binding = binding ~conf_dir:config.conf_dir token;
          live =
            (fun () ->
              match Host_request.request pty ~clock (`Assoc [ ("op", `String "list") ]) with
              | Host_request.Reply listing -> live_of_listing listing
              | Host_request.Refused _ | Host_request.Refused_not_text
              | Host_request.Unreachable ->
                  None);
          upload;
          describe_document;
          document;
          project_client_id;
          project;
          observe = observe pty ~clock;
          peer = Lx_server.socket_peer;
          process = Lx_server.describe_process;
          ancestors = Lx_server.process_ancestors;
          clock;
          now = Unix.gettimeofday;
          random = random_bytes;
          log = prerr_endline;
          hello_seconds = Lx_protocol.Bounds.hello_seconds;
          pairing_seconds = float_of_int Lx_protocol.Bounds.pairing_seconds;
        }
