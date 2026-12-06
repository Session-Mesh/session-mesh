(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = Lx_protocol
module B = Lx_protocol.Bounds
module E = Mesh_jsonl_rpc_envelope
module Rpc = Mesh_jsonl_rpc

type peer = { uid : int; pid : int }

external peer_credentials : Unix.file_descr -> int * int
  = "mesh_lx_peer_credentials"

let socket_peer fd =
  let uid, pid = peer_credentials fd in
  { uid; pid }

let describe_process peer =
  if peer.pid <= 0 then None
  else
    let comm =
      match
        In_channel.with_open_bin
          (Printf.sprintf "/proc/%d/comm" peer.pid)
          In_channel.input_all
      with
      | text ->
          let text = String.trim text in
          if
            text <> ""
            && String.for_all (fun c -> c >= ' ' && c < '\127') text
          then Some text
          else None
      | exception Sys_error _ -> None
    in
    Some
      (match comm with
      | Some c -> Printf.sprintf "process %d (%s)" peer.pid c
      | None -> Printf.sprintf "process %d" peer.pid)

type live = { session : P.session; agent : string option }

type config = {
  socket_path : string;
  store_path : string;
  binding : unit -> string option;
  live : unit -> live list option;
  peer : Unix.file_descr -> peer;
  process : peer -> string option;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  now : unit -> float;
  random : int -> string;
  log : string -> unit;
  hello_seconds : float;
  pairing_seconds : float;
}

type state = Fresh | Unpaired | Paired of string

type conn = {
  id : int;
  peer_of : peer;
  writer : Rpc.Writer.t;
  shutdown : unit -> unit;
  mutable state : state;
  mutable in_flight : int;
}

type outcome =
  | Approved of P.credential * bool Eio.Promise.u
      (** resolved once the credential was written to the requester, or not *)
  | Refused
  | Expired
  | Full
  | Shutting_down

type pending = {
  code : string;
  label : string;
  process : string option;
  deadline : float;  (** on [config.clock] *)
  conn_id : int;
  resolve : outcome -> unit;
}

type socket = {
  path : string;
  lock : Unix.file_descr;
  identity : int * int;  (** device and inode of the socket bound here *)
}

type t = {
  config : config;
  socket : socket;
  mutable store : Lx_store.t;
  mutable grants : Lx_grants.t;
  mutable conns : conn list;
  mutable pending : pending list;
  mutable answering : int;  (** pairing requests not yet answered *)
  mutable next_id : int;
  mutable stopping : bool;
  mutable binding_unknown : bool;
      (** the last read of the sign-in failed: credentials and pairings wait *)
  stopped : unit Eio.Promise.t * unit Eio.Promise.u;
}

let limits =
  {
    Mesh_jsonl_value.max_bytes = B.request_line_bytes;
    max_depth = 32;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

(* ------------------------------------------------------------------ socket *)

let lock_path socket_path =
  (if Filename.check_suffix socket_path ".sock" then
     Filename.chop_suffix socket_path ".sock"
   else socket_path)
  ^ ".lock"

(* POSIX record locks do not exclude the process that holds them, and closing
   any descriptor of the file releases them: a second server of the same port
   in this process is refused here, before the lock file is even opened. *)
let held = Hashtbl.create 1

let claim_socket path =
  let directory = Filename.dirname path in
  if Hashtbl.mem held path then
    Error "another web server holds the extension socket of this port"
  else if String.length path > Mesh_platform.max_socket_path then
    Error
      (Printf.sprintf
         "the socket path is over %d bytes; set a shorter MESH_RUNTIME_DIR"
         Mesh_platform.max_socket_path)
  else
    let opened = ref None in
    let release () =
      Option.iter (fun fd -> try Unix.close fd with Unix.Unix_error _ -> ()) !opened
    in
    try
      (try Unix.mkdir directory 0o700
       with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
      let st = Unix.lstat directory in
      (* 0700, or 0710 when the PTY host shares it with an isolated agent's
         group: never writable by anyone else *)
      if
        st.Unix.st_kind <> Unix.S_DIR
        || st.Unix.st_uid <> Unix.geteuid ()
        || st.Unix.st_perm land 0o027 <> 0
      then failwith "the runtime directory is not this user's, or is open to others";
      let lock =
        Unix.openfile (lock_path path)
          [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_CLOEXEC ]
          0o600
      in
      opened := Some lock;
      (try Unix.lockf lock Unix.F_TLOCK 0
       with Unix.Unix_error ((Unix.EAGAIN | Unix.EACCES), _, _) ->
         failwith "another web server holds the extension socket of this port");
      (match Unix.lstat path with
      | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()
      | { Unix.st_kind = Unix.S_SOCK; _ } ->
          (* under the lock: no live server of this port owns it *)
          Unix.unlink path
      | _ -> failwith "the extension socket path exists and is not a socket");
      let fd = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
      (try
         Unix.bind fd (Unix.ADDR_UNIX path);
         (* before listen: nothing can connect to a socket that does not
            listen, so it is never reachable with a wider mode *)
         Unix.chmod path 0o600;
         Unix.listen fd 16
       with e ->
         Unix.close fd;
         (try Unix.unlink path with Unix.Unix_error _ -> ());
         raise e);
      let st = Unix.lstat path in
      Hashtbl.replace held path ();
      Ok (fd, { path; lock; identity = (st.Unix.st_dev, st.Unix.st_ino) })
    with
    | Failure message ->
        release ();
        Error message
    | Unix.Unix_error (e, call, _) ->
        release ();
        Error (Printf.sprintf "%s: %s" call (Unix.error_message e))

let release_socket s =
  (match Unix.lstat s.path with
  | st when (st.Unix.st_dev, st.Unix.st_ino) = s.identity -> (
      try Unix.unlink s.path with Unix.Unix_error _ -> ())
  | _ -> ()
  | exception Unix.Unix_error _ -> ());
  (try Unix.close s.lock with Unix.Unix_error _ -> ());
  Hashtbl.remove held s.path

(* ------------------------------------------------------------------- store *)

(* The file first: the policy in memory changes only once the disk holds
   the same thing (the caller applies the same change to [t.grants]). *)
let persist t store =
  match Lx_store.save ~path:t.config.store_path store with
  | Ok () ->
      t.store <- store;
      Ok ()
  | Error message ->
      t.config.log ("local extension: cannot save the local clients: " ^ message);
      Error message

let close_client_connections t client_id =
  List.iter
    (fun c ->
      if c.state = Paired client_id then begin
        c.state <- Unpaired;
        c.shutdown ()
      end)
    t.conns

(* Forget every paired client: an owner decision (logout of every device or a
   new token revokes local clients), kept in this one function. *)
let forget_all t ~binding =
  let n = List.length t.store.clients in
  let store = Lx_store.empty ~binding in
  (match Lx_store.save ~path:t.config.store_path store with
  | Ok () -> ()
  | Error message ->
      t.config.log ("local extension: cannot save the local clients: " ^ message));
  (* in memory whatever the disk said: the file's binding is stale, and the
     next start forgets its clients again *)
  let forgotten = t.store.clients in
  t.store <- store;
  t.grants <-
    List.fold_left
      (fun g (c : Lx_store.client) -> Lx_grants.revoke_client g ~client:c.client_id)
      t.grants forgotten;
  List.iter (fun (c : Lx_store.client) -> close_client_connections t c.client_id) forgotten;
  let waiting = t.pending in
  t.pending <- [];
  List.iter (fun p -> p.resolve Refused) waiting;
  if n > 0 then
    t.config.log
      (Printf.sprintf
         "local extension: %d paired client(s) forgotten: the sign-in changed"
         n)

(* A failed read of the sign-in (a transient EMFILE or EINTR, a permission) is
   not a change of it: the store is kept, credentials and pairings wait for
   the next read that succeeds, which forgets the clients if the sign-in did
   move meanwhile. *)
let check_binding t =
  match t.config.binding () with
  | None ->
      if not t.binding_unknown then
        t.config.log
          "local extension: the sign-in could not be read; credentials wait for the next check";
      t.binding_unknown <- true
  | Some binding ->
      t.binding_unknown <- false;
      if not (String.equal binding t.store.binding) then forget_all t ~binding

(* ----------------------------------------------------------------- frames *)

(* [true] when the frame was written. *)
let deliver t conn ?req frame =
  let write frame = Rpc.Writer.write conn.writer frame in
  match
    Eio.Time.with_timeout t.config.clock B.writer_stall_seconds (fun () ->
        Ok
          (match write frame with
          | Ok () -> true
          | Error `Too_large ->
              ignore
                (write (P.encode_error req P.Too_large "the response is over 128 KiB"));
              false
          | Error `Not_json ->
              ignore (write (P.encode_error req P.Internal "the response could not be encoded"));
              false))
  with
  | Ok written -> written
  | Error `Timeout ->
      conn.shutdown ();
      false
  | exception (Eio.Cancel.Cancelled _ as e) -> raise e
  | exception _ ->
      conn.shutdown ();
      false

let send t conn ?req frame = ignore (deliver t conn ?req frame)
let fail t conn req code message = send t conn ?req (P.encode_error req code message)
let reply t conn req value = send t conn ?req (P.encode_reply req value)

let msg_no_session = "no such session"
let msg_forbidden = "output is not granted for this session"
let msg_credential = "the credential was not accepted"

(* --------------------------------------------------------------- requests *)

let unpaired_count t =
  List.length
    (List.filter
       (fun c -> match c.state with Fresh | Unpaired -> true | Paired _ -> false)
       t.conns)

let client_connections t client_id =
  List.length (List.filter (fun c -> c.state = Paired client_id) t.conns)

let hello t conn req ~versions ~credential =
  if not (List.mem P.version versions) then
    fail t conn req P.Unsupported_version "this host speaks version 1"
  else
    match credential with
    | None ->
        conn.state <- Unpaired;
        reply t conn req (P.Hello_ok { version = P.version; paired = false })
    | Some _ when t.binding_unknown ->
        fail t conn req P.Unavailable "the sign-in could not be checked; try again"
    | Some credential -> (
        match Lx_store.verify t.store credential with
        | None -> fail t conn req P.Unauthenticated msg_credential
        | Some client ->
            if client_connections t client.client_id >= B.connections_per_client
            then fail t conn req P.Limit "too many connections for this client"
            else begin
              conn.state <- Paired client.client_id;
              reply t conn req (P.Hello_ok { version = P.version; paired = true })
            end)

let alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

let fresh_code t =
  let n = String.length alphabet in
  let rec draw acc =
    if String.length acc = B.pairing_code_length then acc
    else
      let bytes = t.config.random 16 in
      let acc =
        String.fold_left
          (fun acc c ->
            let b = Char.code c in
            (* rejection sampling: no bias towards the first letters *)
            if String.length acc < B.pairing_code_length && b < 256 / n * n then
              acc ^ String.make 1 alphabet.[b mod n]
            else acc)
          acc bytes
      in
      draw acc
  in
  let rec unique () =
    let code = draw "" in
    if List.exists (fun p -> p.code = code) t.pending then unique () else code
  in
  unique ()

let b64url bytes = Base64.encode_string ~pad:false ~alphabet:Base64.uri_safe_alphabet bytes

let remove_pending t code =
  match List.find_opt (fun p -> p.code = code) t.pending with
  | None -> None
  | Some p ->
      t.pending <- List.filter (fun q -> q.code <> code) t.pending;
      Some p

let pair_request t ~sw conn req ~label =
  if t.binding_unknown then
    fail t conn req P.Unavailable "the sign-in could not be checked; try again"
  else if List.length t.store.clients >= B.clients then
    fail t conn req P.Limit "too many paired clients"
  else if List.length t.pending >= B.pending_pairings then
    fail t conn req P.Limit "too many pairing requests waiting"
  else begin
    let code = fresh_code t in
    let promise, resolver = Eio.Promise.create () in
    let resolve outcome =
      if not (Eio.Promise.is_resolved promise) then
        Eio.Promise.resolve resolver outcome
    in
    let p =
      {
        code;
        label;
        process = t.config.process conn.peer_of;
        deadline = Eio.Time.now t.config.clock +. t.config.pairing_seconds;
        conn_id = conn.id;
        resolve;
      }
    in
    t.pending <- t.pending @ [ p ];
    conn.in_flight <- conn.in_flight + 1;
    t.answering <- t.answering + 1;
    Eio.Fiber.fork_daemon ~sw (fun () ->
        Fun.protect
          ~finally:(fun () ->
            ignore (remove_pending t code);
            (* an approval whose credential was not written is undone *)
            (match Eio.Promise.peek promise with
            | Some (Approved (_, delivered)) -> ignore (Eio.Promise.try_resolve delivered false)
            | _ -> ());
            conn.in_flight <- conn.in_flight - 1;
            t.answering <- t.answering - 1)
          (fun () ->
            send t conn ?req
              (P.encode_event req
                 (P.Pair_pending
                    {
                      code;
                      expires_in = int_of_float (Float.ceil t.config.pairing_seconds);
                    }));
            Eio.Fiber.first
              (fun () -> ignore (Eio.Promise.await promise))
              (fun () ->
                Eio.Time.sleep t.config.clock t.config.pairing_seconds;
                (* no yield between the removal and the answer: the operator
                   decides before or not at all *)
                match remove_pending t code with
                | Some p -> p.resolve Expired
                | None -> ());
            match Eio.Promise.peek promise with
            | Some (Approved (credential, delivered)) ->
                let written = deliver t conn ?req (P.encode_reply req (P.Paired credential)) in
                ignore (Eio.Promise.try_resolve delivered written)
            | Some Refused -> fail t conn req P.Pair_refused "the operator refused the pairing"
            | Some Full -> fail t conn req P.Limit "too many paired clients"
            | Some Shutting_down ->
                fail t conn req P.Shutting_down "the web server is stopping"
            | Some Expired | None ->
                fail t conn req P.Pair_expired "the pairing request expired");
        `Stop_daemon)
  end

let same (a : P.session) (b : P.session) =
  String.equal a.name b.name && Float.equal a.created b.created

(* Grants of incarnations that are no longer live are dropped, on a host read
   that succeeded only: a failed read never empties the grants. *)
let retire t (live : live list) =
  let sessions = List.map (fun l -> l.session) live in
  let changed = ref false in
  let clients =
    List.map
      (fun (c : Lx_store.client) ->
        let grants =
          List.filter
            (fun (g : Lx_store.grant) ->
              List.exists (same g.session) sessions)
            c.grants
        in
        if List.length grants <> List.length c.grants then changed := true;
        { c with grants })
      t.store.clients
  in
  if !changed then
    match persist t { t.store with clients } with
    | Ok () -> t.grants <- Lx_grants.retain_live t.grants ~live:sessions
    | Error _ -> ()

let sessions_list t conn req client =
  match t.config.live () with
  | None -> fail t conn req P.Unavailable "the PTY host is not available"
  | Some live ->
      retire t live;
      (* the connection may have been revoked while the host answered *)
      if conn.state <> Paired client then fail t conn req P.Not_paired "this client is not paired"
      else
        let rows =
          List.map
            (fun ((session : P.session), rights) ->
              let agent =
                Option.bind
                  (List.find_opt (fun l -> same l.session session) live)
                  (fun l -> l.agent)
              in
              { P.session; agent; rights })
            (Lx_grants.visible t.grants ~client
               ~live:(List.map (fun l -> l.session) live))
        in
        reply t conn req (P.Sessions rows)

let msg_replay = "replay is not granted for this session"

let output_open t conn req client session replay =
  match t.config.live () with
  | None -> fail t conn req P.Unavailable "the PTY host is not available"
  | Some live -> (
      let live = List.exists (fun l -> same l.session session) live in
      if conn.state <> Paired client then fail t conn req P.Not_paired "this client is not paired"
      else
        match Lx_grants.check t.grants ~client ~live session P.Output with
        | Error `Not_found -> fail t conn req P.Not_found msg_no_session
        | Error `Forbidden -> fail t conn req P.Forbidden msg_forbidden
        | Ok () when replay = P.Snapshot
                     && Lx_grants.check t.grants ~client ~live session P.Replay <> Ok () ->
            (* the history is its own right: output alone never gives it *)
            fail t conn req P.Forbidden msg_replay
        | Ok () ->
            fail t conn req P.Unavailable "output streams are not served by this version")

let handle t ~sw conn line =
  match P.decode_request_line limits line with
  | Error (req, error) -> send t conn ?req (E.error req error)
  | Ok (envelope, request) -> (
      let req = envelope.E.req in
      if conn.in_flight >= B.in_flight_per_connection then
        fail t conn req P.Limit "too many requests in progress"
      else
        match (conn.state, request) with
        | Fresh, P.Hello { versions; credential; client = _ } ->
            hello t conn req ~versions ~credential
        | Fresh, (P.Ping | P.Pair_request _ | P.Sessions_list | P.Output_open _ | P.Cancel _) ->
            fail t conn req P.Unauthenticated "hello is the first request"
        | (Unpaired | Paired _), P.Hello _ ->
            fail t conn req P.Bad_request "hello was already sent"
        | (Unpaired | Paired _), P.Ping -> reply t conn req P.Pong
        | (Unpaired | Paired _), P.Pair_request { label } ->
            pair_request t ~sw conn req ~label
        | (Unpaired | Paired _), P.Cancel _ ->
            (* no stream is served yet: nothing to end *)
            reply t conn req P.Cancel_ok
        | Unpaired, (P.Sessions_list | P.Output_open _) ->
            fail t conn req P.Not_paired "this client is not paired"
        | Paired client, P.Sessions_list -> sessions_list t conn req client
        | Paired client, P.Output_open { session; replay } ->
            output_open t conn req client session replay)

let serve_connection t flow =
  let peer =
    match Eio_unix.Resource.fd_opt flow with
    | Some fd -> (
        match Eio_unix.Fd.use_exn "local-extension peer" fd t.config.peer with
        | peer -> peer
        | exception (Eio.Cancel.Cancelled _ as e) -> raise e
        | exception _ -> { uid = -1; pid = -1 })
    | None -> { uid = -1; pid = -1 }
  in
  (* another user, or a peer the kernel does not name: closed at once *)
  if peer.uid < 0 || peer.uid <> Unix.geteuid () then ()
  else begin
    let writer = Rpc.Writer.create ~max_line_bytes:B.response_line_bytes flow in
    let shutdown () =
      try Eio.Flow.shutdown flow `All with
      | Eio.Cancel.Cancelled _ as e -> raise e
      | _ -> ()
    in
    t.next_id <- t.next_id + 1;
    let conn =
      { id = t.next_id; peer_of = peer; writer; shutdown; state = Fresh; in_flight = 0 }
    in
    if t.stopping then fail t conn None P.Shutting_down "the web server is stopping"
    else if List.length t.conns >= B.connections_total then
      fail t conn None P.Limit "too many connections"
    else if unpaired_count t >= B.connections_unpaired then
      fail t conn None P.Limit "too many connections not yet paired"
    else begin
      t.conns <- conn :: t.conns;
      Fun.protect
        ~finally:(fun () -> t.conns <- List.filter (fun c -> c.id <> conn.id) t.conns)
        (fun () ->
          Eio.Fiber.first
            (fun () ->
              Eio.Time.sleep t.config.clock t.config.hello_seconds;
              if conn.state = Fresh then
                fail t conn None P.Timeout "no hello within 5 s"
              else Eio.Fiber.await_cancel ())
            (fun () ->
              Eio.Switch.run @@ fun sw ->
              let reader = Rpc.Reader.create ~max_line_bytes:B.request_line_bytes flow in
              let rec loop () =
                match Rpc.Reader.next reader with
                | None -> ()
                | Some Mesh_jsonl_lines.Too_long ->
                    fail t conn None P.Bad_request "the line is over 16 KiB";
                    loop ()
                | Some (Mesh_jsonl_lines.Line line) ->
                    if String.trim line <> "" then handle t ~sw conn line;
                    loop ()
                | exception (Eio.Cancel.Cancelled _ as e) -> raise e
                | exception _ -> ()
              in
              loop ()))
    end
  end

(* ------------------------------------------------------------------ start *)

(* A store that cannot be read safely is set aside and the server starts
   with no paired client: never with authorisations it cannot vouch for. *)
let load_or_reject config ~binding =
  match Lx_store.load ~path:config.store_path ~binding with
  | Ok loaded -> loaded
  | Error message ->
      let aside = config.store_path ^ ".rejected" in
      (try Unix.rename config.store_path aside with Unix.Unix_error _ -> ());
      config.log
        ("local extension: starting with no paired client: " ^ message
       ^ " (moved to " ^ Filename.basename aside ^ ")");
      Lx_store.empty ~binding

let start ~sw config =
  let read = config.binding () in
  (* unknown: the store's own binding stands until a read succeeds *)
  let binding = Option.value read ~default:"" in
  match load_or_reject config ~binding with
  | loaded -> (
      let accepted, grants = Lx_store.accepted loaded in
      let loaded =
        if accepted = loaded then loaded
        else begin
          config.log
            "local extension: grants the policy refuses were dropped from the local clients";
          (match Lx_store.save ~path:config.store_path accepted with
          | Ok () -> ()
          | Error message ->
              config.log ("local extension: cannot save the local clients: " ^ message));
          accepted
        end
      in
      match claim_socket config.socket_path with
      | Error message -> Error message
      | Ok (fd, socket) ->
          let t =
            {
              config;
              socket;
              store = loaded;
              grants;
              conns = [];
              pending = [];
              answering = 0;
              next_id = 0;
              stopping = false;
              binding_unknown = false;
              stopped = Eio.Promise.create ();
            }
          in
          (match read with
          | Some _ -> if not (String.equal loaded.binding binding) then forget_all t ~binding
          | None -> check_binding t);
          let listening = Eio_unix.Net.import_socket_listening ~sw ~close_unix:true fd in
          Eio.Fiber.fork_daemon ~sw (fun () ->
              Eio.Fiber.first
                (fun () -> Eio.Promise.await (fst t.stopped))
                (fun () ->
                  Eio.Switch.run @@ fun inner ->
                  Eio.Fiber.fork_daemon ~sw:inner (fun () ->
                      let rec watch () =
                        Eio.Time.sleep config.clock 1.0;
                        check_binding t;
                        watch ()
                      in
                      watch ());
                  let rec accept () =
                    (try
                       Eio.Net.accept_fork ~sw:inner
                         ~on_error:(fun e ->
                           config.log
                             ("local extension: connection ended: " ^ Printexc.to_string e))
                         listening
                         (fun flow _ -> serve_connection t flow)
                     with
                    | Eio.Cancel.Cancelled _ as e -> raise e
                    | Eio.Io _ | Unix.Unix_error _ -> Eio.Time.sleep config.clock 0.5);
                    accept ()
                  in
                  accept ());
              `Stop_daemon);
          Ok t)

let stop t =
  if not t.stopping then begin
    t.stopping <- true;
    let waiting = t.pending in
    t.pending <- [];
    List.iter (fun p -> p.resolve Shutting_down) waiting;
    (* let the requests write their last frame, within a bound *)
    let rec wait n =
      if t.answering > 0 && n > 0 then begin
        Eio.Fiber.yield ();
        wait (n - 1)
      end
    in
    wait 10_000;
    List.iter (fun c -> c.shutdown ()) t.conns;
    Eio.Promise.resolve (snd t.stopped) ();
    release_socket t.socket
  end

let connections t = List.length t.conns

(* ---------------------------------------------------------------- operator *)

let state_json t =
  let now = Eio.Time.now t.config.clock in
  `Assoc
    [
      ("enabled", `Bool true);
      ( "pending",
        `List
          (List.map
             (fun p ->
               `Assoc
                 [
                   ("code", `String p.code);
                   ("label", `String p.label);
                   ("process", match p.process with Some s -> `String s | None -> `Null);
                   ("expires_in", `Int (max 0 (int_of_float (Float.ceil (p.deadline -. now)))));
                 ])
             t.pending) );
      ( "clients",
        `List
          (List.map
             (fun (c : Lx_store.client) ->
               `Assoc
                 [
                   ("client_id", `String c.client_id);
                   ("label", `String c.label);
                   ("paired_at", `Float c.paired_at);
                   ( "grants",
                     `List
                       (List.map
                          (fun (g : Lx_store.grant) ->
                            `Assoc
                              [
                                ( "session",
                                  `Assoc
                                    [
                                      ("name", `String g.session.name);
                                      ("created", `Float g.session.created);
                                    ] );
                                ( "rights",
                                  `List
                                    (List.map
                                       (fun r -> `String (P.right_to_string r))
                                       g.rights) );
                              ])
                          c.grants) );
                 ])
             t.store.clients) );
    ]

let decide t ~code ~approve =
  match List.find_opt (fun p -> p.code = code) t.pending with
  | None -> Error `Not_found
  | Some p when not approve ->
      ignore (remove_pending t code);
      p.resolve Refused;
      Ok ()
  | Some _ when t.binding_unknown -> Error `Unavailable
  | Some p when not (List.exists (fun c -> c.id = p.conn_id) t.conns) ->
      (* the requester left: nobody would receive the credential *)
      ignore (remove_pending t code);
      p.resolve Refused;
      Error `Gone
  | Some p when List.length t.store.clients >= B.clients ->
      ignore (remove_pending t code);
      p.resolve Full;
      Error `Limit
  | Some p -> (
      let client_id = "lx-" ^ b64url (t.config.random 12) in
      let secret = b64url (t.config.random 32) in
      let client =
        {
          Lx_store.client_id;
          label = p.label;
          secret_hash = Lx_store.hash_secret secret;
          paired_at = t.config.now ();
          grants = [];
        }
      in
      match persist t { t.store with clients = t.store.clients @ [ client ] } with
      | Error message -> Error (`Failed message)
      | Ok () -> (
          ignore (remove_pending t code);
          let delivered, delivery = Eio.Promise.create () in
          p.resolve (Approved ({ P.client_id; secret }, delivery));
          (* the client is stored before its credential leaves; a credential
             that could not be written (the requester went away unnoticed)
             is forgotten before the operator is answered *)
          if Eio.Promise.await delivered then Ok ()
          else begin
            (match
               persist t
                 {
                   t.store with
                   clients =
                     List.filter
                       (fun (c : Lx_store.client) -> c.client_id <> client_id)
                       t.store.clients;
                 }
             with
            | Ok () | Error _ -> ());
            Error `Gone
          end))

let known t client_id =
  List.exists (fun (c : Lx_store.client) -> c.client_id = client_id) t.store.clients

let set_grant t ~client_id session rights =
  if not (P.valid_session session) then Error `Invalid
  else if not (known t client_id) then Error `Not_found
  else
    match t.config.live () with
    | None -> Error `Unavailable
    | Some live -> (
        (* from here on nothing yields: the client and the policy are read
           again after the host's answer, and changed in one step *)
        let is_live = List.exists (fun l -> same l.session session) live in
        let next =
          if not (known t client_id) then Error `Not_found
          else if rights = [] then Ok (Lx_grants.revoke t.grants ~client:client_id session)
          else if not is_live then Error `Not_found
          else
            (* the policy decides validity and bounds; the store follows it *)
            match Lx_grants.grant t.grants ~client:client_id session rights with
            | Ok g -> Ok g
            | Error (`Invalid | `Output_without_list | `Replay_without_output | `Limit) as e -> e
        in
        match next with
        | Error _ as e -> e
        | Ok grants -> (
            let edit (c : Lx_store.client) =
              if c.client_id <> client_id then c
              else
                let rights = Lx_grants.rights grants ~client:client_id session in
                let kept =
                  List.filter_map
                    (fun (g : Lx_store.grant) ->
                      if not (same g.session session) then Some g
                      else if rights = [] then None
                      else Some { g with rights })
                    c.grants
                in
                let grants =
                  if rights <> [] && not (List.exists (fun (g : Lx_store.grant) -> same g.session session) c.grants)
                  then kept @ [ { Lx_store.session; rights } ]
                  else kept
                in
                { c with grants }
            in
            match persist t { t.store with clients = List.map edit t.store.clients } with
            | Ok () ->
                t.grants <- grants;
                Ok ()
            | Error message -> Error (`Failed message)))

let unpair t ~client_id =
  if not (known t client_id) then Error `Not_found
  else
    match
      persist t
        {
          t.store with
          clients =
            List.filter (fun (c : Lx_store.client) -> c.client_id <> client_id) t.store.clients;
        }
    with
    | Error message -> Error (`Failed message)
    | Ok () ->
        t.grants <- Lx_grants.revoke_client t.grants ~client:client_id;
        close_client_connections t client_id;
        Ok ()
