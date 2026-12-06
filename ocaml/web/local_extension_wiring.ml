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
                     | `String kind when List.mem kind Listing_rows.agent_types -> Some kind
                     | _ -> None
                   in
                   Some { Lx_server.session; agent }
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

let random_bytes n =
  In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n)

let start ~sw ~net ~clock (config : Front_env.t) ~socket_path =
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
          peer = Lx_server.socket_peer;
          process = Lx_server.describe_process;
          clock;
          now = Unix.gettimeofday;
          random = random_bytes;
          log = prerr_endline;
          hello_seconds = Lx_protocol.Bounds.hello_seconds;
          pairing_seconds = float_of_int Lx_protocol.Bounds.pairing_seconds;
        }
