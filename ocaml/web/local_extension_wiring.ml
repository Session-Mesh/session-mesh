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

(* A writer of one incarnation (docs/local-extension.md, "The PTY host side of
   a writer"): an [attach_if] of that incarnation with acknowledged input
   ([input_ack_v2], a new actor) and ["size": "claim"], without a geometry, so
   that attaching never changes the size. Its output (the terminal's replay,
   then live output) is read and dropped here: none of it reaches the client,
   which reads output only through [observe] and its own rights.

   - input: an [I] frame (a 4-byte sequence number, then the bytes), answered
     by the host with [input_ack] and, on a refusal, its reason; once
     accepted, an [H] frame reports the actor's lease clean: the extension
     holds no draft, and a lease left dirty would hold back the agent's
     wake-ups and an account switch.
   - size: an [R] frame with ["size": "claim"], which the host applies only
     while no other client owns the size, then an [I] frame with sequence 0,
     which the host answers [invalid_frame] without writing anything: the
     host reads an attachment's frames in order, so the last [S] frame
     before that answer is the one the claim caused, and none means the claim
     was not taken (a fence, an ending). *)
let write (module Pty : Term_session.PTY) ~clock ~sw (session : Lx_protocol.session) =
  match Pty.connect ~sw with
  | Error `Host_unreachable -> Error `Unavailable
  | Ok conn -> (
      let close () = Pty.close conn in
      let request =
        `Assoc
          [
            ("op", `String "attach_if");
            ("name", `String session.name);
            ("created", `Float session.created);
            ("size", `String "claim");
            ( "input_ack_v2",
              `Assoc [ ("mode", `String "new"); ("created", `Float session.created) ] );
          ]
      in
      let actor fields =
        let capabilities =
          match List.assoc_opt "pty_capabilities" fields with
          | Some (`List items) -> items
          | _ -> []
        in
        match List.assoc_opt "input_ack_v2" fields with
        | Some (`Assoc actor) when List.mem (`String "acknowledged_input_v2") capabilities -> (
            match (List.assoc_opt "slot" actor, List.assoc_opt "generation" actor) with
            | Some (`Int slot), Some (`Int generation) -> Some (slot, generation)
            | _ -> None)
        | _ -> None
      in
      let answer () =
        match Pty.send conn { Mesh_wire.kind = 'C'; payload = Yojson.Safe.to_string request } with
        | Error `Closed -> Error `Unavailable
        | exception Invalid_argument _ -> Error `Denied
        | Ok () -> (
            match Pty.recv conn with
            | Ok { kind = 'C'; payload } -> (
                match Yojson.Safe.from_string payload with
                | `Assoc fields when List.assoc_opt "ok" fields = Some (`Bool true) -> (
                    match actor fields with Some a -> Ok a | None -> Error `Unavailable)
                | `Assoc _ -> Error `Denied
                | _ -> Error `Unavailable
                | exception Yojson.Json_error _ -> Error `Unavailable)
            | Ok _ | Error `Closed -> Error `Unavailable)
      in
      match Eio.Time.with_timeout clock Host_request.timeout (fun () -> Ok (answer ())) with
      | Ok (Error _ as refused) ->
          close ();
          refused
      | Error `Timeout ->
          close ();
          Error `Unavailable
      | Ok (Ok (slot, generation)) ->
          (* the reader: acks are handed over one at a time; each carries the
             count of S frames read before it and the last one's role *)
          let acks = Eio.Stream.create max_int in
          let sizes = ref 0 and role = ref "" in
          let closed, set_closed = Eio.Promise.create () in
          Eio.Fiber.fork_daemon ~sw (fun () ->
              let rec read () =
                match Pty.recv conn with
                | Ok { kind = 'C'; payload } ->
                    (match Yojson.Safe.from_string payload with
                    | `Assoc fields -> (
                        match (List.assoc_opt "input_ack" fields, List.assoc_opt "seq" fields) with
                        | Some (`Bool ok), Some (`Int seq) ->
                            let reason =
                              match List.assoc_opt "reason" fields with
                              | Some (`String r) -> r
                              | _ -> "unknown"
                            in
                            Eio.Stream.add acks (seq, ok, reason, !sizes, !role)
                        | _ -> ())
                    | _ -> ()
                    | exception Yojson.Json_error _ -> ());
                    read ()
                | Ok { kind = 'S'; payload } ->
                    (match Yojson.Safe.from_string payload with
                    | `Assoc fields -> (
                        match List.assoc_opt "owner" fields with
                        | Some (`String owner) ->
                            incr sizes;
                            role := owner
                        | _ -> ())
                    | _ -> ()
                    | exception Yojson.Json_error _ -> ());
                    read ()
                | Ok { kind = 'X'; _ } | Error `Closed -> ()
                | Ok _ -> read ()
              in
              (try read () with Eio.Io _ -> ());
              ignore (Eio.Promise.try_resolve set_closed ());
              `Stop_daemon);
          let next_seq = ref 1 in
          let frame kind payload = Pty.send conn { Mesh_wire.kind; payload } in
          let await_ack seq =
            match
              Eio.Time.with_timeout clock Lx_protocol.Bounds.host_ack_seconds (fun () ->
                  Ok
                    (Eio.Fiber.first
                       (fun () ->
                         let rec until () =
                           let ((s, _, _, _, _) as ack) = Eio.Stream.take acks in
                           if s = seq then Some ack else until ()
                         in
                         until ())
                       (fun () ->
                         Eio.Promise.await closed;
                         None)))
            with
            | Ok (Some ack) -> `Ack ack
            | Ok None -> `Closed
            | Error `Timeout -> `Timeout
          in
          let seq_bytes n =
            String.init 4 (fun i -> Char.chr ((n lsr (8 * (3 - i))) land 0xff))
          in
          (* An input the host accepts marks this actor's lease dirty, which
             holds back the agent's wake-ups (for 600 s after a disconnect).
             Once an I frame is begun, the lease is reported clean whatever
             happens next: an accepted ack, a refusal, a timeout, or the
             cancellation of this fiber when the client goes away. The host
             reads frames in order, so the H frame comes after the I. *)
          let clean () =
            Eio.Cancel.protect (fun () ->
                ignore
                  (Eio.Time.with_timeout clock 2. (fun () ->
                       (try
                          ignore
                            (frame 'H'
                               (Yojson.Safe.to_string
                                  (`Assoc
                                     [
                                       ("slot", `Int slot);
                                       ("generation", `Int generation);
                                       ("dirty", `Bool false);
                                     ])))
                        with Eio.Io _ | Invalid_argument _ -> ());
                       Ok ())))
          in
          let input ~check data : Lx_server.host_answer =
            let seq = !next_seq in
            if not (check ()) then `Not_begun
            else
              (* no yield between the check and the start of the write *)
              Fun.protect ~finally:clean @@ fun () ->
              match frame 'I' (seq_bytes seq ^ data) with
              | Error `Closed -> `Closed
              | Ok () -> (
                  match await_ack seq with
                  | `Ack (_, true, _, _, _) ->
                      (* the host records a sequence number only when it
                         accepts the input: a refused one is used again *)
                      next_seq := seq + 1;
                      `Done
                  | `Ack (_, false, reason, _, _) -> `Refused reason
                  | (`Closed | `Timeout) as other -> other)
          in
          let resize ~check ~rows ~cols : Lx_server.host_answer =
            if not (check ()) then `Not_begun
            else
              let before = !sizes in
              let claim =
                Yojson.Safe.to_string
                  (`Assoc [ ("rows", `Int rows); ("cols", `Int cols); ("size", `String "claim") ])
              in
              match frame 'R' claim with
              | Error `Closed -> `Closed
              | Ok () -> (
                  match frame 'I' "" with
                  | Error `Closed -> `Closed
                  | Ok () -> (
                      match await_ack 0 with
                      | `Ack (_, _, _, count, owner) when count > before -> (
                          match owner with "you" -> `Done | "other" -> `Other_owner | _ -> `Not_applied)
                      | `Ack _ -> `Not_applied
                      | (`Closed | `Timeout) as other -> other))
          in
          Ok { Lx_server.input; resize; close })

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
          write = write pty ~clock;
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
