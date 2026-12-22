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

(* The parent of [pid] read from /proc/<pid>/stat: the fields after the
   command name, which ends at the last ')', are "state ppid ...". *)
let parent_of pid =
  match
    In_channel.with_open_bin (Printf.sprintf "/proc/%d/stat" pid) In_channel.input_all
  with
  | exception Sys_error _ -> None
  | text -> (
      match String.rindex_opt text ')' with
      | None -> None
      | Some i -> (
          let rest = String.sub text (i + 1) (String.length text - i - 1) in
          match String.split_on_char ' ' (String.trim rest) with
          | _state :: ppid :: _ -> int_of_string_opt ppid
          | _ -> None))

let process_ancestors peer =
  let rec walk pid depth acc =
    if pid <= 1 || depth >= 64 || List.mem pid acc then List.rev acc
    else
      let acc = pid :: acc in
      match parent_of pid with Some ppid -> walk ppid (depth + 1) acc | None -> List.rev acc
  in
  if peer.pid <= 0 then [] else walk peer.pid 0 []

type live = { session : P.session; agent : string option; pid : int option }

type observation = {
  replay_bytes : int;
  next : unit -> [ `Data of string | `Exit | `Closed ];
  close : unit -> unit;
}

type upload = {
  append : string -> unit;
  commit : publish:((unit -> unit) -> unit) -> string;
  abort : unit -> unit;
}
type host_answer =
  [ `Done
  | `Not_begun
  | `Refused of string
  | `Detached of [ `Done | `Refused of string ]
  | `Other_owner
  | `Not_applied
  | `Closed
  | `Timeout ]

type host_writer = {
  input : deadline:float -> check:(unit -> bool) -> string -> host_answer;
  resize : deadline:float -> check:(unit -> bool) -> rows:int -> cols:int -> host_answer;
  close : unit -> unit;
}

type config = {
  upload : (string -> string -> int -> upload option) option;
  socket_path : string;
  store_path : string;
  binding : unit -> string option;
  live : unit -> live list option;
  describe_document : (P.session -> string -> string -> string list ->
    (string * string, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option;
  document : (P.session -> P.document_read -> (P.document_chunk, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option;
  project_client_id : string option;
  project : P.session -> (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result;
  observe :
    sw:Eio.Switch.t ->
    P.session ->
    replay:bool ->
    (observation, [ `Denied | `Unavailable ]) result;
  peer : Unix.file_descr -> peer;
  process : peer -> string option;
  ancestors : peer -> int list;
  clock : float Eio.Time.clock_ty Eio.Resource.t;
  now : unit -> float;
  random : int -> string;
  log : string -> unit;
  hello_seconds : float;
  pairing_seconds : float;
  write :
    sw:Eio.Switch.t -> P.session -> (host_writer, [ `Denied | `Unavailable | `Unsupported ]) result;
}

type state = Fresh | Unpaired | Paired of string

type ending =
  | Ended  (** the incarnation exited: pending data is sent first *)
  | Cancelled
  | Failed of P.code * string
      (** [revoked], [slow_consumer], [unavailable], [shutting_down]: pending
          data is dropped *)

type publication = Available | Linking of unit Eio.Promise.t | Withdrawn of unit Eio.Promise.t option

(* During a yielding begin or append the request owns cleanup. Between
   requests the connection owns the file and can release it immediately. *)
type upload_state = Staging of P.session | Ready of P.session * int * upload

type conn = {
  mutable publication : (P.session * publication Atomic.t) option;
  peer_present : unit -> bool;
  mutable upload_state : upload_state option;
  id : int;
  peer_of : peer;
  sink : Eio.Flow.sink_ty Eio.Resource.t;
  lock : Eio.Mutex.t;  (** one line at a time; the per-chunk check runs under it *)
  mutable broken : bool;  (** a write failed or stalled: nothing more is written *)
  shutdown : unit -> unit;
  mutable state : state;
  mutable features : string list;  (** enabled by its [hello] *)
  mutable in_flight : int;
  mutable streams : stream list;
  mutable openings : opening list;
      (** [output.open] requests waiting for the host or for their admission:
          open from the client's point of view, so [cancel] finds them *)
  mutable queued : int;  (** bytes pending in all its streams *)
  space : Eio.Condition.t;  (** a chunk was sent or dropped *)
  input_rate : bucket;  (** bytes of [input.send] *)
  resize_rate : bucket;  (** [terminal.resize] requests *)
  mutable answers : unit Eio.Promise.t list;
      (** the answers of its [input.send] and [terminal.resize] requests
          still to be written: an unpairing closes the connection after them *)
}

and opening = {
  opening_req : Yojson.Safe.t option;
  cancel_requested : unit Eio.Promise.t * unit Eio.Promise.u;
  answered : unit Eio.Promise.t * unit Eio.Promise.u;
      (** its final frame is written (or will never be), or it became a
          stream *)
}

(* The writer of one connection to one incarnation: [input.send] and
   [terminal.resize] requests, served one at a time on one host attachment
   ([config.write]), opened at the first request and closed after
   [B.writer_idle_seconds] without one. *)
and writer = {
  wconn : conn;
  wclient : string;
  wsession : P.session;
  jobs : job Queue.t;  (** waiting, in order *)
  mutable wclosed : bool;
      (** decided: no frame is begun any more, and no job is queued *)
  serial_write : Eio.Mutex.t;  (** shared across connections of this client and incarnation *)
  mutable waiting : job option;  (** dequeued, but the host frame has not begun *)
  mutable begun : job option;  (** host frame started, acknowledgement outstanding *)
  mutable wsized : bool;
      (** a size claim of this writer applied: it may own the terminal size *)
  wake : Eio.Condition.t;
}

and job = {
  jreq : Yojson.Safe.t option;
  action : [ `Input of string | `Resize of int * int ];
  ticket : Lx_grants.ticket;  (** the grant of [input] or [resize] *)
  result : (P.reply, P.code * string) result Eio.Promise.t
    * (P.reply, P.code * string) result Eio.Promise.u;
}

and bucket = { mutable tokens : float; mutable at : float; rate : float }

and stream = {
  req : Yojson.Safe.t option;
  owner : conn;
  client : string;
  session : P.session;
  ticket : Lx_grants.ticket;
  chunks : (bool * string) Queue.t;  (** replay or live, at most 32 KiB each *)
  mutable pending : int;  (** bytes in [chunks] *)
  mutable seq : int;  (** of the next data frame *)
  mutable ending : ending option;  (** decided; then no new chunk is queued *)
  mutable retired : bool;
      (** its incarnation left the host's list and its grant was retired:
          the host ends the stream, [ended], not a revocation *)
  snapshot : bool;  (** admitted with its history *)
  mutable admitted_due : bool;
      (** its [output.admitted] is still to be written (the connection enabled
          it): no data frame comes before it *)
  mutable replay_unsent : int;
      (** bytes of the replay not yet begun in a data frame, those the host
          has not passed on yet included: while it is above 0, removing
          [replay] ends the stream *)
  changed : Eio.Condition.t;
  final_written : unit Eio.Promise.t * unit Eio.Promise.u;
      (** the final frame is written, or will never be *)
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
  mutable inside : P.session option;
      (** the live incarnation whose process is an ancestor of the requester;
          filled by a fiber of its own once the request is waiting *)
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
  sw : Eio.Switch.t;
  socket : socket;
  mutable store : Lx_store.t;
  mutable grants : Lx_grants.t;
  mutable conns : conn list;
  mutable pending : pending list;
  mutable answering : int;  (** pairing requests not yet answered *)
  answered : Eio.Condition.t;  (** [answering] went down *)
  mutable next_id : int;
  mutable stopping : bool;
  mutable binding_unknown : bool;
      (** the last read of the sign-in failed: credentials and pairings wait *)
  stopped : unit Eio.Promise.t * unit Eio.Promise.u;
  mutable writers : writer list;
  rates : (string, bucket * bucket) Hashtbl.t;
      (** per client: bytes of input, resize requests *)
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

(* ----------------------------------------------------------------- writer *)

(* Every frame of a connection goes through [write_line]: one line at a time
   under the connection's lock. [make] runs under the lock, right before the
   write starts, with no yield in between: a data frame's grant check and its
   [seq] are decided there ([None]: nothing is written). A write that makes
   no progress for 10 s, or fails, breaks the connection: it is shut down and
   nothing more is written to it. [Rpc.Writer] is not used: it holds its lock
   protected from cancellation, so a timeout could not end a stalled write. *)
let rec break_conn (conn : conn) =
  if not conn.broken then begin
    conn.broken <- true;
    conn.shutdown ();
    (* no final frame can reach this client any more *)
    List.iter
      (fun s ->
        Queue.clear s.chunks;
        conn.queued <- conn.queued - s.pending;
        s.pending <- 0;
        if s.ending = None then s.ending <- Some (Failed (P.Internal, "the connection broke"));
        ignore (Eio.Promise.try_resolve (snd s.final_written) ());
        Eio.Condition.broadcast s.changed)
      conn.streams;
    Eio.Condition.broadcast conn.space
  end

and write_line t (conn : conn) ?req make =
  Eio.Mutex.lock conn.lock;
  Fun.protect
    ~finally:(fun () -> Eio.Mutex.unlock conn.lock)
    (fun () ->
      if conn.broken then false
      else
        match make () with
        | None -> false
        | Some frame -> (
            let text, written =
              match Mesh_jsonl_value.encode ~max_bytes:B.response_line_bytes frame with
              | Ok text -> (text, true)
              | Error Mesh_jsonl_value.Too_large ->
                  ( Yojson.Safe.to_string
                      (P.encode_error req P.Too_large "the response is over 128 KiB"),
                    false )
              | Error (Mesh_jsonl_value.Too_deep | Mesh_jsonl_value.Invalid _) ->
                  ( Yojson.Safe.to_string
                      (P.encode_error req P.Internal "the response could not be encoded"),
                    false )
            in
            match
              Eio.Time.with_timeout t.config.clock B.writer_stall_seconds (fun () ->
                  Eio.Flow.copy_string (text ^ "\n") conn.sink;
                  Ok ())
            with
            | Ok () -> written
            | Error `Timeout ->
                break_conn conn;
                false
            | exception (Eio.Cancel.Cancelled _ as e) ->
                (* a line may be half written: the connection is unusable *)
                break_conn conn;
                raise e
            | exception _ ->
                break_conn conn;
                false))

(* [true] when the frame was written. *)
let deliver t conn ?req frame = write_line t conn ?req (fun () -> Some frame)

let send t conn ?req frame = ignore (deliver t conn ?req frame)
let fail t conn req code message = send t conn ?req (P.encode_error req code message)
let reply t conn req value = send t conn ?req (P.encode_reply req value)

(* ---------------------------------------------------------------- streams *)

let msg_revoked = "the grant for this session was revoked"
let msg_slow = "the stream was not read fast enough"
let msg_stopping = "the web server is stopping"
let msg_host_gone = "the PTY host is not available"

let drop_pending s =
  let conn = s.owner in
  Queue.clear s.chunks;
  conn.queued <- conn.queued - s.pending;
  s.pending <- 0;
  Eio.Condition.broadcast conn.space

(* Decide how a stream ends. Only [Ended] keeps the pending data, sent before
   the final frame; every other ending drops it. [Ended] is the one decision
   that can still be replaced, by any other ending (a revocation, a stop, a
   cancel): no data is written after a revocation's acknowledgement, and a
   stop always ends a stream that is still draining. Every other decision
   stands. *)
let finish s ending =
  match (s.ending, ending) with
  | (None | Some Ended), (Cancelled | Failed _) | None, Ended ->
      s.ending <- Some ending;
      (match ending with Ended -> () | Cancelled | Failed _ -> drop_pending s);
      Eio.Condition.broadcast s.changed;
      Eio.Condition.broadcast s.owner.space
  | Some Ended, Ended | Some (Cancelled | Failed _), _ -> ()

let revoke s = finish s (Failed (P.Revoked, msg_revoked))

let all_streams t = List.concat_map (fun c -> c.streams) t.conns

(* After any change of the grants: a stream whose grant no longer holds
   [output] (revoked, reduced, unpaired, forgotten) ends with [revoked], at
   once, before the change is acknowledged. A stream whose incarnation was
   retired ends with the host's own end instead, unless the owner revokes
   that incarnation for its client ([set_grant]) or unpairs the client.

   The same holds for writers: a waiting [input.send] or [terminal.resize]
   whose grant no longer holds its right ends with [revoked] here, and a
   writer whose client holds neither [input] nor [resize] on its incarnation
   any more is closed, so that no frame of it is begun after the change is
   acknowledged. A request whose frame was already begun gets the host's
   answer. *)
(* Invalidate the whole batch before yielding to an in-flight link. A second
   withdrawal observes the same promise until that link has finished. *)
let withdraw_publication c =
  let rec withdraw gate =
    match Atomic.get gate with
    | Withdrawn pending -> pending
    | (Available | Linking _) as current ->
        let pending = match current with Linking p -> Some p | _ -> None in
        if Atomic.compare_and_set gate current (Withdrawn pending) then pending
        else withdraw gate
  in
  Option.bind c.publication (fun (_, gate) -> withdraw gate)

let await_links = List.iter Eio.Promise.await

let publish_once gate peer_present link =
  let done_, notify = Eio.Promise.create () in
  let linking = Linking done_ in
  if not (Atomic.compare_and_set gate Available linking) then
    invalid_arg "upload no longer current";
  Fun.protect
    ~finally:(fun () ->
      ignore (Atomic.compare_and_set gate linking Available);
      Eio.Promise.resolve notify ())
    (fun () ->
       if not (peer_present ()) || Atomic.get gate != linking then
         invalid_arg "upload no longer current";
       link ())

let finish_enforcement (pending, discarded) =
  Eio.Cancel.protect (fun () ->
    List.iter (fun file -> try file.abort () with _ -> ()) discarded);
  await_links pending

let resolve_job job result = ignore (Eio.Promise.try_resolve (snd job.result) result)

let close_writer ?waiting_error w error =
  if not w.wclosed then begin
    w.wclosed <- true;
    let waiting_error = Option.value waiting_error ~default:error in
    Option.iter (fun j -> resolve_job j (Error waiting_error)) w.waiting;
    Queue.iter (fun j -> resolve_job j (Error error)) w.jobs;
    Queue.clear w.jobs;
    Eio.Condition.broadcast w.wake
  end

let enforce t =
  let discarded = ref [] in
  let pending = List.filter_map (fun c ->
    match c.state, c.upload_state with
    | Paired client, Some (Staging session | Ready (session, _, _)) ->
        let has right = Lx_grants.check t.grants ~client ~live:true session right = Ok () in
        if has P.List && not (has P.Output || has P.Replay) then None
        else if Option.is_some c.publication then withdraw_publication c
        else begin
          (match c.upload_state with
           | Some (Ready (_, _, file)) -> discarded := file :: !discarded
           | Some (Staging _) | None -> ());
          c.upload_state <- None;
          None
        end
    | _ -> None) t.conns in
  List.iter
    (fun s ->
      if (not s.retired) && not (Lx_grants.still_admitted t.grants s.ticket) then revoke s)
    (all_streams t);
  List.iter
    (fun w ->
      Option.iter
        (fun (j : job) ->
          if not (Lx_grants.still_admitted t.grants j.ticket) then
            resolve_job j (Error (P.Revoked, msg_revoked)))
        w.waiting;
      let kept = Queue.create () in
      Queue.iter
        (fun j ->
          if Lx_grants.still_admitted t.grants j.ticket then Queue.push j kept
          else resolve_job j (Error (P.Revoked, msg_revoked)))
        w.jobs;
      Queue.clear w.jobs;
      Queue.transfer kept w.jobs;
      let holds right =
        Lx_grants.check t.grants ~client:w.wclient ~live:true w.wsession right = Ok ()
      in
      (* a writer that may own the size keeps it until its attachment closes:
         without [resize], it closes, and the host releases the size *)
      if (not (holds P.Input || holds P.Resize)) || (w.wsized && not (holds P.Resize)) then
        close_writer w (P.Revoked, msg_revoked))
    t.writers;
  pending, !discarded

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

(* The client's streams end with [revoked], and each connection is closed
   once their final frames are written (a stalled writer breaks it within
   10 s anyway). The caller has already removed the client's grants. *)
let close_client_connections t client_id =
  let pending = List.filter_map (fun c ->
    if c.state = Paired client_id then withdraw_publication c else None) t.conns in
  List.iter
    (fun c ->
      if c.state = Paired client_id then begin
        c.state <- Unpaired;
        List.iter revoke c.streams;
        List.iter (fun w -> if w.wconn == c then close_writer w (P.Revoked, msg_revoked)) t.writers;
        let finals = List.map (fun s -> fst s.final_written) c.streams @ c.answers in
        if finals = [] then c.shutdown ()
        else
          Eio.Fiber.fork ~sw:t.sw (fun () ->
              List.iter Eio.Promise.await finals;
              c.shutdown ())
      end)
    t.conns;
  await_links pending

(* Forget every paired client: an owner decision (logout of every device or a
   new token revokes local clients), kept in this one function. *)
let forget_all t ~binding ~reason =
  let n = List.length t.store.clients in
  let store = Lx_store.empty ~binding in
  (match Lx_store.save ~path:t.config.store_path store with
  | Ok () -> ()
  | Error message ->
      t.config.log ("local extension: cannot save the local clients: " ^ message));
  (* in memory whatever the disk said: the file's binding is stale, and the
     next start forgets its clients again *)
  let forgotten = t.store.clients in
  Hashtbl.clear t.rates;
  t.store <- store;
  t.grants <-
    List.fold_left
      (fun g (c : Lx_store.client) -> Lx_grants.revoke_client g ~client:c.client_id)
      t.grants forgotten;
  let pending = List.filter_map withdraw_publication t.conns in
  List.iter (fun (c : Lx_store.client) -> close_client_connections t c.client_id) forgotten;
  await_links pending;
  let waiting = t.pending in
  t.pending <- [];
  List.iter (fun p -> p.resolve Refused) waiting;
  if n > 0 then
    t.config.log
      (Printf.sprintf
         "local extension: %d paired client(s) forgotten: %s"
         n reason)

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
      if not (String.equal binding t.store.binding) then forget_all t ~binding ~reason:"the sign-in changed"

(* The owner's logout of every device (the page's "All devices…"), once
   it succeeded: every paired client is forgotten at once, its streams ended
   with [revoked] and its connections closed, whatever the read of the
   sign-in says. A read that fails does not delay an owner decision: the
   store is emptied under its current binding, and credentials and pairings
   wait, as after any failed read, for a read that succeeds. *)
let logout_all t =
  match t.config.binding () with
  | Some binding ->
      t.binding_unknown <- false;
      forget_all t ~binding ~reason:"a logout of every device"
  | None ->
      t.binding_unknown <- true;
      forget_all t ~binding:t.store.binding ~reason:"a logout of every device"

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

(* [features]: those the [hello] names that this server knows, in its
   order; echoed only to a [hello] that named [features], whose client reads
   them. *)
let hello t conn req ~versions ~credential ~features =
  let enabled =
    List.filter (fun f -> List.mem f (Option.value features ~default:[])) P.features
  in
  let welcome paired =
    conn.features <- enabled;
    reply t conn req
      (P.Hello_ok { version = P.version; paired; features = Option.map (fun _ -> enabled) features })
  in
  if not (List.mem P.version versions) then
    fail t conn req P.Unsupported_version "this host speaks version 1"
  else
    match credential with
    | None ->
        conn.state <- Unpaired;
        welcome false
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
              welcome true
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

(* The live incarnation the requester runs inside: the nearest of its
   ancestors (itself included) that is the process of a live incarnation.
   Informative, like [process]; nothing when the chain or the host's list
   cannot be read. *)
let inside_session t peer =
  match t.config.ancestors peer with
  | [] -> None
  | chain -> (
      match t.config.live () with
      | None -> None
      | Some live ->
          List.find_map
            (fun pid ->
              List.find_map
                (fun (l : live) -> if l.pid = Some pid then Some l.session else None)
                live)
            chain)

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
        inside = None;
        deadline = Eio.Time.now t.config.clock +. t.config.pairing_seconds;
        conn_id = conn.id;
        resolve;
      }
    in
    t.pending <- t.pending @ [ p ];
    conn.in_flight <- conn.in_flight + 1;
    t.answering <- t.answering + 1;
    (* Asking the host suspends: done once the request is counted, so that
       the bounds above hold however many requests arrive meanwhile, and
       without delaying [pair.pending]. *)
    Eio.Fiber.fork_daemon ~sw (fun () ->
        (match inside_session t conn.peer_of with
        | inside -> p.inside <- inside
        | exception (Eio.Cancel.Cancelled _ as e) -> raise e
        | exception _ -> ());
        `Stop_daemon);
    Eio.Fiber.fork_daemon ~sw (fun () ->
        Fun.protect
          ~finally:(fun () ->
            ignore (remove_pending t code);
            (* an approval whose credential was not written is undone *)
            (match Eio.Promise.peek promise with
            | Some (Approved (_, delivered)) -> ignore (Eio.Promise.try_resolve delivered false)
            | _ -> ());
            conn.in_flight <- conn.in_flight - 1;
            t.answering <- t.answering - 1;
            Eio.Condition.broadcast t.answered)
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
  let sessions = List.map (fun (l : live) -> l.session) live in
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
    | Ok () ->
        (* a stream of an incarnation that left the list is ended by the
           host ([ended], its pending output delivered), not revoked *)
        List.iter
          (fun s -> if not (List.exists (same s.session) sessions) then s.retired <- true)
          (all_streams t);
        (* Retirement withdraws the ticket already taken by the writer. Queued
           requests name an incarnation that no longer exists. *)
        List.iter
          (fun w ->
            if not (List.exists (same w.wsession) sessions) then
              close_writer ~waiting_error:(P.Revoked, msg_revoked) w (P.Not_found, msg_no_session))
          t.writers;
        t.grants <- Lx_grants.retain_live t.grants ~live:sessions;
        finish_enforcement (enforce t)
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
                  (List.find_opt (fun (l : live) -> same l.session session) live)
                  (fun l -> l.agent)
              in
              (* a right a connection did not turn on is not shown: a client
                 written before it existed reads the rows it knows *)
              let rights =
                List.filter
                  (fun r ->
                    match P.right_feature r with
                    | None -> true
                    | Some feature -> List.mem feature conn.features)
                  rights
              in
              { P.session; agent; rights })
            (Lx_grants.visible t.grants ~client
               ~live:(List.map (fun (l : live) -> l.session) live))
        in
        reply t conn req (P.Sessions rows)

let scoped_request t conn req client session produce =
  if Some client <> t.config.project_client_id then
    fail t conn req P.Forbidden "scoped projection is not granted to this client"
  else
    match t.config.live () with
    | None -> fail t conn req P.Unavailable "the PTY host is not available"
    | Some live ->
        retire t live;
        let current live =
          conn.state = Paired client
          && not t.stopping
          && Lx_grants.check t.grants ~client
               ~live:(List.exists (fun (item : live) -> same item.session session) live)
               session P.List = Ok ()
          && Lx_grants.check t.grants ~client ~live:true session P.Output <> Ok ()
          && Lx_grants.check t.grants ~client ~live:true session P.Replay <> Ok ()
        in
        if not (current live) then fail t conn req P.Forbidden "the incarnation is not authorized"
        else
          let projected =
            try produce () with
            | Eio.Cancel.Cancelled _ as e -> raise e
            | _ -> Error `Unavailable
          in
          ignore (write_line t conn ?req (fun () ->
            let frame =
              (* The producer may yield while projecting. Re-read the host
                 before writing; a stale pre-projection live list must not
                 authorize a row after the incarnation has disappeared. *)
              match t.config.live () with
              | None -> P.encode_error req P.Unavailable "the PTY host is not available"
              | Some latest when not (current latest) ->
                  P.encode_error req P.Revoked "the incarnation is no longer authorized"
              | Some _ -> (match projected with
                  | Ok payload -> P.encode_reply req payload
                  | Error `Unavailable -> P.encode_error req P.Unavailable "the listing is unavailable"
                  | Error `Out_of_scope -> P.encode_error req P.Forbidden "the incarnation is out of scope"
                  | Error `Too_large -> P.encode_error req P.Too_large "the scoped response is too large")
            in Some frame))

let msg_replay = "replay is not granted for this session"

let msg_not_paired = "this client is not paired"

(* [Output], and [Replay] too for a snapshot: the history is its own right,
   which output alone never gives. *)
let readable t ~client ~live session replay =
  match Lx_grants.check t.grants ~client ~live session P.Output with
  | Error `Not_found -> Error (P.Not_found, msg_no_session)
  | Error `Forbidden -> Error (P.Forbidden, msg_forbidden)
  | Ok () when replay = P.Snapshot
               && Lx_grants.check t.grants ~client ~live session P.Replay <> Ok () ->
      Error (P.Forbidden, msg_replay)
  | Ok () -> Ok ()

let client_streams t client =
  List.length (List.filter (fun s -> String.equal s.client client) (all_streams t))

let stream_bounds t conn req client =
  if req <> None && List.exists (fun s -> s.req = req) conn.streams then
    Error (P.Bad_request, "req already names an open stream on this connection")
  else if List.length conn.streams >= B.streams_per_connection then
    Error (P.Limit, "too many streams on this connection")
  else if client_streams t client >= B.streams_per_client then
    Error (P.Limit, "too many streams for this client")
  else Ok ()

let open_ending = function None | Some Ended -> true | Some (Cancelled | Failed _) -> false

(* Queue one chunk of at most 32 KiB. Live output is never waited for: past
   the stream's or the connection's bound the stream ends with
   [slow_consumer], so neither the PTY host nor another stream is held up.
   The replay, which the host has already sent whole, waits for room
   instead: it is bounded (the host's replay buffer) and never cut. *)
let push s ~replay data =
  let conn = s.owner and n = String.length data in
  let rec room () =
    if s.ending <> None then false
    else if s.pending + n <= B.stream_queue_bytes && conn.queued + n <= B.connection_queue_bytes
    then true
    else if replay then begin
      Eio.Condition.await_no_mutex conn.space;
      room ()
    end
    else begin
      finish s (Failed (P.Slow_consumer, msg_slow));
      false
    end
  in
  room ()
  && begin
       Queue.push (replay, data) s.chunks;
       s.pending <- s.pending + n;
       conn.queued <- conn.queued + n;
       Eio.Condition.broadcast s.changed;
       true
     end

let feed s ~replay data =
  let length = String.length data in
  let rec from off =
    off >= length
    ||
    let n = min B.chunk_bytes (length - off) in
    push s ~replay (String.sub data off n) && from (off + n)
  in
  from 0

(* The host's side of a stream: its bytes, the first [replay_bytes] of which
   are the replay, then live output, then X. The host closing without X
   means one of three things, told apart by its list: the incarnation is gone
   (a new one began, or it failed): [ended]; the host is gone:
   [unavailable]; the incarnation is still live: the host cut this observer
   because its own queue overflowed, which only a stream held up by its
   client causes: [slow_consumer]. *)
let read_host t s obs =
  let replay_left = ref obs.replay_bytes in
  let rec loop () =
    match obs.next () with
    | `Data data ->
        let n = String.length data in
        let r = min n !replay_left in
        replay_left := !replay_left - r;
        if
          feed s ~replay:true (String.sub data 0 r)
          && feed s ~replay:false (String.sub data r (n - r))
        then loop ()
    | `Exit -> finish s Ended
    | `Closed -> (
        if s.ending = None then
          match t.config.live () with
          | None -> finish s (Failed (P.Unavailable, msg_host_gone))
          | Some live when List.exists (fun (l : live) -> same l.session s.session) live ->
              finish s (Failed (P.Slow_consumer, msg_slow))
          | Some _ -> finish s Ended)
  in
  loop ()

(* The client's side: chunks in order, each checked right before it is
   written (under the connection's lock: no yield between the check and the
   write) against the grant it was admitted under, the [replay] right for a
   replay chunk, the pairing and the server's state; then the final frame. *)
let write_stream t s =
  let conn = s.owner in
  let admitted ~replay =
    conn.state = Paired s.client
    && (not t.stopping)
    && (s.retired
       || Lx_grants.still_admitted t.grants s.ticket
          && ((not replay)
             || Lx_grants.check t.grants ~client:s.client ~live:true s.session P.Replay = Ok ()))
  in
  let refuse_chunk () =
    if t.stopping then finish s (Failed (P.Shutting_down, msg_stopping)) else revoke s
  in
  let rec loop () =
    if conn.broken then ()
    else if s.admitted_due && open_ending s.ending then begin
      (* [output.admitted] first, checked and written under the lock as a
         chunk is: a cancel, a revocation or a stop decided before it ends
         the request without it *)
      if not (admitted ~replay:false) then refuse_chunk ()
      else if
        not
          (write_line t conn ?req:s.req (fun () ->
               if s.admitted_due && open_ending s.ending && admitted ~replay:false then begin
                 s.admitted_due <- false;
                 Some
                   (P.encode_event s.req
                      (P.Output_admitted { session = s.session; replay = s.snapshot }))
               end
               else None))
      then Eio.Fiber.yield ();
      loop ()
    end
    else
      match Queue.peek_opt s.chunks with
      | Some (replay, _) when open_ending s.ending ->
          if not (admitted ~replay) then begin
            (* the paths that change a grant end its streams at once; this
               is the check before each chunk. The ending decided here drops
               the pending chunks (an [Ended] still draining is replaced),
               so the loop goes on to the final frame *)
            refuse_chunk ()
          end
          else begin
            if
              not
                (write_line t conn ?req:s.req (fun () ->
                   match Queue.peek_opt s.chunks with
                   | Some (replay, data) when open_ending s.ending && admitted ~replay ->
                       ignore (Queue.pop s.chunks);
                       s.pending <- s.pending - String.length data;
                       conn.queued <- conn.queued - String.length data;
                       if replay then s.replay_unsent <- s.replay_unsent - String.length data;
                       let seq = s.seq in
                       s.seq <- seq + 1;
                       Some (P.encode_event s.req (P.Output_data { seq; replay; data }))
                   | _ -> None))
            then
              (* nothing written: the state changed while the lock was
                 awaited; the next turn decides again, after a yield, so
                 this loop never runs without progress or a yield *)
              Eio.Fiber.yield ();
            Eio.Condition.broadcast conn.space
          end;
          loop ()
      | _ -> (
          match s.ending with
          | None ->
              Eio.Condition.await_no_mutex s.changed;
              loop ()
          | Some decided ->
              (* the frame is chosen under the lock: while it was awaited, a
                 cancel, a revocation or a stop can replace [Ended] *)
              ignore
                (write_line t conn ?req:s.req (fun () ->
                     match Option.value s.ending ~default:decided with
                     | Ended -> Some (P.encode_reply s.req (P.Output_end P.Ended))
                     | Cancelled -> Some (P.encode_reply s.req (P.Output_end P.Cancelled))
                     | Failed (code, message) -> Some (P.encode_error s.req code message))))
  in
  loop ();
  ignore (Eio.Promise.try_resolve (snd s.final_written) ())

(* The opening is no longer open: it became a stream, or its final frame is
   written (or will never be). *)
let forget_opening conn o =
  conn.openings <- List.filter (fun x -> x != o) conn.openings;
  ignore (Eio.Promise.try_resolve (snd o.answered) ())

(* An [output.open] is registered in [conn.openings] from its request on, so
   that a [cancel] naming it while the host is asked, or before its
   admission, ends it: the host's call is abandoned (an observation it still
   returns is closed at once), and the request's final frame is [cancelled],
   with no data frame before it. *)
let open_stream t conn o client session replay =
  let req = o.opening_req in
  let cancelled () = Eio.Promise.is_resolved (fst o.cancel_requested) in
  let end_cancelled () = send t conn ?req (P.encode_reply req (P.Output_end P.Cancelled)) in
  (* Decide under the writer lock: a cancel can arrive while a refusal is
     waiting to write its final frame. *)
  let refuse (code, message) =
    ignore
      (write_line t conn ?req (fun () ->
           Some
             (if cancelled () then P.encode_reply req (P.Output_end P.Cancelled)
              else P.encode_error req code message)))
  in
  match t.config.live () with
  | None -> refuse (P.Unavailable, msg_host_gone)
  | Some live -> (
      let live = List.exists (fun (l : live) -> same l.session session) live in
      if conn.state <> Paired client then refuse (P.Not_paired, msg_not_paired)
      else
        match readable t ~client ~live session replay with
        | Error refusal -> refuse refusal
        | Ok () when cancelled () -> end_cancelled ()
        | Ok () -> (
            Eio.Switch.run @@ fun sw ->
            let returned = ref None in
            let host =
              Eio.Fiber.first
                (fun () ->
                  let answer = t.config.observe ~sw session ~replay:(replay = P.Snapshot) in
                  (match answer with Ok obs -> returned := Some obs | Error _ -> ());
                  `Answer answer)
                (fun () ->
                  Eio.Promise.await (fst o.cancel_requested);
                  `Cancelled)
            in
            match host with
            | `Cancelled ->
                (* an observation the host returned all the same is released
                   before the final frame *)
                Option.iter (fun (obs : observation) -> obs.close ()) !returned;
                end_cancelled ()
            | `Answer (Error `Denied) -> refuse (P.Not_found, msg_no_session)
            | `Answer (Error `Unavailable) -> refuse (P.Unavailable, msg_host_gone)
            | `Answer (Ok obs) ->
                Fun.protect ~finally:(obs : observation).close @@ fun () ->
                (* admission, after the host answered: everything is read
                   again, and nothing yields until the stream is registered *)
                let admission =
                  (* [refuse] answers [cancelled] for it *)
                  if cancelled () then Error (P.Internal, "cancelled")
                  else if t.stopping then Error (P.Shutting_down, msg_stopping)
                  else if conn.state <> Paired client then Error (P.Not_paired, msg_not_paired)
                  else
                    match Lx_grants.admit t.grants ~client ~live:true session with
                    | Error `Not_found -> Error (P.Not_found, msg_no_session)
                    | Error `Forbidden -> Error (P.Forbidden, msg_forbidden)
                    | Ok ticket -> (
                        match readable t ~client ~live:true session replay with
                        | Error refusal -> Error refusal
                        | Ok () -> (
                            match stream_bounds t conn req client with
                            | Error refusal -> Error refusal
                            | Ok () -> Ok ticket))
                in
                match admission with
                | Error refusal -> refuse refusal
                | Ok ticket ->
                    let s =
                      {
                        req;
                        owner = conn;
                        client;
                        session;
                        ticket;
                        chunks = Queue.create ();
                        pending = 0;
                        seq = 0;
                        ending = None;
                        retired = false;
                        snapshot = replay = P.Snapshot;
                        admitted_due = List.mem P.feature_output_admitted conn.features;
                        replay_unsent = obs.replay_bytes;
                        changed = Eio.Condition.create ();
                        final_written = Eio.Promise.create ();
                      }
                    in
                    conn.streams <- conn.streams @ [ s ];
                    (* from here on, [cancel] finds the stream *)
                    forget_opening conn o;
                    Fun.protect
                      ~finally:(fun () ->
                        conn.streams <- List.filter (fun o -> o != s) conn.streams;
                        drop_pending s;
                        ignore (Eio.Promise.try_resolve (snd s.final_written) ()))
                      (fun () ->
                        Eio.Fiber.first
                          (fun () -> write_stream t s)
                          (fun () ->
                            read_host t s obs;
                            Eio.Fiber.await_cancel ()))))

(* Served in a fiber of its own, counted in progress until its final frame:
   the connection goes on reading requests ([cancel] included). *)
let output_open t ~sw conn req client session replay =
  match stream_bounds t conn req client with
  | Error (code, message) -> fail t conn req code message
  | Ok () when req <> None && List.exists (fun o -> o.opening_req = req) conn.openings ->
      fail t conn req P.Bad_request "req already names an open stream on this connection"
  | Ok () ->
      (* registered before anything yields: a [cancel] read next finds it *)
      let o =
        { opening_req = req; cancel_requested = Eio.Promise.create (); answered = Eio.Promise.create () }
      in
      conn.openings <- conn.openings @ [ o ];
      conn.in_flight <- conn.in_flight + 1;
      Eio.Fiber.fork_daemon ~sw (fun () ->
          Fun.protect
            ~finally:(fun () ->
              forget_opening conn o;
              conn.in_flight <- conn.in_flight - 1)
            (fun () -> open_stream t conn o client session replay);
          `Stop_daemon)

(* [cancel] ends the stream with [cancelled] and answers once its final frame
   is written. An [output.open] still being opened is an open stream: it ends
   with [cancelled] too, and the answer follows that final frame. A [target]
   naming no open stream (never seen, or whose final frame is written) is
   answered at once. *)
let cancel t ~sw conn req target =
  let answer_after promise =
    conn.in_flight <- conn.in_flight + 1;
    Eio.Fiber.fork_daemon ~sw (fun () ->
        Fun.protect
          ~finally:(fun () -> conn.in_flight <- conn.in_flight - 1)
          (fun () ->
            Eio.Promise.await promise;
            reply t conn req P.Cancel_ok);
        `Stop_daemon)
  in
  match List.find_opt (fun s -> s.req = Some target) conn.streams with
  | Some s ->
      finish s Cancelled;
      answer_after (fst s.final_written)
  | None -> (
      match List.find_opt (fun o -> o.opening_req = Some target) conn.openings with
      | Some o ->
          ignore (Eio.Promise.try_resolve (snd o.cancel_requested) ());
          answer_after (fst o.answered)
      | None -> reply t conn req P.Cancel_ok)

let with_upload conn file operation =
  try operation () with exn ->
    conn.upload_state <- None;
    file.abort ();
    raise exn

let stage_upload conn session offset run =
  conn.upload_state <- Some (Staging session);
  match run () with
  | Some file when Option.is_some conn.upload_state ->
      conn.upload_state <- Some (Ready (session, offset, file));
      Ok (P.Upload_offset offset)
  | Some file -> file.abort (); Error `Out_of_scope
  | None -> conn.upload_state <- None; Error `Out_of_scope
  | exception exn -> conn.upload_state <- None; raise exn

(* ---------------------------------------------------------------- writers *)

let msg_input_forbidden = "input is not granted for this session"
let msg_resize_forbidden = "resize is not granted for this session"
let msg_input_held = "another writer holds the terminal's input; nothing was written"
let msg_writer_refused =
  "the terminal takes no new writer now (another writer holds its input, or every writer slot \
   is in use); nothing was written"
let msg_size_owned = "another client owns the terminal size; nothing was applied"
let msg_size_not_applied = "the terminal size cannot be claimed now; nothing was applied"
let msg_input_slow = "the terminal is not reading its input; nothing was written"
let msg_no_ack = "the PTY host did not answer in time; the request may have been applied"
let msg_host_refused = "the PTY host refused the request"
let msg_input_unsupported = "the PTY host does not offer acknowledged input"

let bucket rate = { tokens = rate; at = neg_infinity; rate }

(* Refill for the time elapsed (at most one second's worth), then whether [n]
   fits. Nothing is taken. *)
let room t b n =
  let now = Eio.Time.now t.config.clock in
  if b.at = neg_infinity then b.tokens <- b.rate
  else b.tokens <- Float.min b.rate (b.tokens +. ((now -. b.at) *. b.rate));
  b.at <- now;
  b.tokens >= n

let take b n = b.tokens <- b.tokens -. n

let client_rates t client =
  match Hashtbl.find_opt t.rates client with
  | Some pair -> pair
  | None ->
      let pair =
        (bucket (float_of_int B.input_rate_client), bucket (float_of_int B.resize_rate_client))
      in
      Hashtbl.replace t.rates client pair;
      pair

(* The bounds of a request that passed its checks: the rates of the
   connection and of the client, then the count of incarnations written to.
   Nothing is charged unless every bound holds. *)
let admit_write t conn client session action =
  let conn_bucket, client_bucket, n, over_conn, over_client =
    match action with
    | `Input data ->
        ( conn.input_rate,
          fst (client_rates t client),
          float_of_int (String.length data),
          Printf.sprintf "input over %d bytes per second on this connection" B.input_rate_connection,
          Printf.sprintf "input over %d bytes per second for this client" B.input_rate_client )
    | `Resize _ ->
        ( conn.resize_rate,
          snd (client_rates t client),
          1.,
          Printf.sprintf "more than %d resizes per second on this connection"
            B.resize_rate_connection,
          Printf.sprintf "more than %d resizes per second for this client" B.resize_rate_client )
  in
  let existing =
    List.find_opt
      (fun w -> w.wconn == conn && (not w.wclosed) && same w.wsession session)
      t.writers
  in
  let open_writers p = List.length (List.filter (fun w -> (not w.wclosed) && p w) t.writers) in
  if not (room t conn_bucket n) then Error over_conn
  else if not (room t client_bucket n) then Error over_client
  else if existing = None && open_writers (fun w -> w.wconn == conn) >= B.writers_per_connection
  then Error "too many sessions written to on this connection"
  else if
    existing = None
    && (let sessions =
          List.fold_left
            (fun acc w ->
              if w.wclosed || not (String.equal w.wclient client) || List.exists (same w.wsession) acc
              then acc else w.wsession :: acc)
            [] t.writers
        in
        not (List.exists (same session) sessions) && List.length sessions >= B.writers_per_client)
  then Error "too many sessions written to by this client"
  else begin
    take conn_bucket n;
    take client_bucket n;
    Ok existing
  end

(* What a request whose frame was not begun ends with: the server's stop, or
   a withdrawn grant (a revocation, a reduction, an unpairing). *)
let not_begun t = if t.stopping then (P.Shutting_down, msg_stopping) else (P.Revoked, msg_revoked)

let live_now t session =
  match t.config.live () with
  | None -> None
  | Some live -> Some (List.exists (fun (l : live) -> same l.session session) live)

(* The host's answer, as the client reads it. An answer that leaves the
   attachment in doubt ([`Closed], [`Timeout], a refusal outside the known
   reasons) closes it: the next request opens a new one. *)
let rec answer_of t w job ~deadline (answer : host_answer) =
  let gone_or ?(unknown = msg_host_gone) code message =
    match live_now t w.wsession with
    | Some false -> (P.Not_found, msg_no_session)
    | None -> (P.Unavailable, unknown)
    | Some true -> (code, message)
  in
  match (answer, job.action) with
  | `Detached result, _ ->
      (fst (answer_of t w job ~deadline (result :> host_answer)), true)
  | `Done, `Input _ -> (Ok P.Written, false)
  | `Done, `Resize _ -> (Ok P.Resized, false)
  | `Not_begun, _ -> (Error (not_begun t), false)
  | `Refused "switch_input_fenced", _ -> (Error (P.Busy, msg_input_held), false)
  | `Refused "input_pending", _ -> (Error (P.Slow_consumer, msg_input_slow), false)
  | `Refused "stale_incarnation", _ -> (Error (P.Not_found, msg_no_session), true)
  | `Refused _, _ -> (Error (P.Internal, msg_host_refused), true)
  | `Other_owner, _ -> (Error (P.Busy, msg_size_owned), false)
  | `Not_applied, _ ->
      (* A refusal is already an explicit, safe answer. Liveness may refine
         it to not_found only while time remains in the original host budget. *)
      let left = deadline -. Eio.Time.now t.config.clock in
      let refused = (P.Busy, msg_size_not_applied) in
      let reason =
        if left <= 0. then refused
        else
          match Eio.Time.with_timeout t.config.clock left (fun () ->
              Ok
                (match live_now t w.wsession with
                | Some false -> (P.Not_found, msg_no_session)
                | Some true | None -> refused)) with
          | Ok reason -> reason
          | Error `Timeout -> refused
      in
      (Error reason, true)
  (* The host has already consumed the acknowledgement budget. A listing
     would delay the reply and cannot establish whether the frame ran. *)
  | `Timeout, _ -> (Error (P.Unavailable, msg_no_ack), true)
  | `Closed, _ ->
      (* A late disconnect leaves only the remainder of the original budget
         to distinguish a vanished session from an uncertain write. *)
      let left = deadline -. Eio.Time.now t.config.clock in
      let uncertain = (P.Unavailable, msg_no_ack) in
      let reason =
        if left <= 0. then uncertain
        else
          match Eio.Time.with_timeout t.config.clock left (fun () ->
              Ok (gone_or ~unknown:msg_no_ack P.Unavailable msg_no_ack)) with
          | Ok reason -> reason
          | Error `Timeout -> uncertain
      in
      (Error reason, true)

(* One writer's fiber: its jobs in order, each checked right before its frame
   is begun ([check] runs with no yield before the host write starts):
   against the grant it was authorized under, the pairing, the writer and the
   server's state. A job whose frame was begun gets the host's answer, even if
   a revocation came meanwhile. *)
let run_writer t w =
  Fun.protect
    ~finally:(fun () ->
      w.wclosed <- true;
      Option.iter (fun j -> resolve_job j (Error (P.Unavailable, msg_host_gone))) w.waiting;
      Queue.iter (fun j -> resolve_job j (Error (P.Unavailable, msg_host_gone))) w.jobs;
      Queue.clear w.jobs;
      t.writers <- List.filter (fun o -> o != w) t.writers)
  @@ fun () ->
  Eio.Switch.run @@ fun wsw ->
  let host = ref None in
  let drop_host () =
    Option.iter (fun h -> h.close ()) !host;
    host := None;
    w.wsized <- false
  in
  let allowed job () =
    (not w.wclosed) && (not t.stopping) && (not w.wconn.broken)
    && w.wconn.state = Paired w.wclient
    && (not (Eio.Promise.is_resolved (fst job.result)))
    && Lx_grants.still_admitted t.grants job.ticket
  in
  let serve job =
    if not (allowed job ()) then resolve_job job (Error (not_begun t))
    else
      let opened =
        match !host with
        | Some h -> Ok h
        | None -> (
            match t.config.write ~sw:wsw w.wsession with
            | Ok h ->
                host := Some h;
                Ok h
            | Error `Unavailable -> Error (P.Unavailable, msg_host_gone)
            | Error `Unsupported -> (
                match live_now t w.wsession with
                | Some false -> Error (P.Not_found, msg_no_session)
                | Some true -> Error (P.Unavailable, msg_input_unsupported)
                | None -> Error (P.Unavailable, msg_host_gone))
            | Error `Denied -> (
                match live_now t w.wsession with
                | Some false -> Error (P.Not_found, msg_no_session)
                | Some true -> Error (P.Busy, msg_writer_refused)
                | None -> Error (P.Unavailable, msg_host_gone)))
      in
      match opened with
      | Error refusal ->
          (* the grant may have been withdrawn while the host was asked *)
          if allowed job () then resolve_job job (Error refusal)
          else resolve_job job (Error (not_begun t))
      | Ok h ->
          let check () =
            if not (allowed job ()) then false
            else begin
              w.waiting <- None;
              w.begun <- Some job;
              (match job.action with `Resize _ -> w.wsized <- true | `Input _ -> ());
              true
            end
          in
          let deadline = Eio.Time.now t.config.clock +. B.host_ack_seconds in
          let answer =
            match job.action with
            | `Input data -> h.input ~deadline ~check data
            | `Resize (rows, cols) -> h.resize ~deadline ~check ~rows ~cols
          in
          let result, drop = answer_of t w job ~deadline answer in
          if drop then drop_host ();
          resolve_job job result;
          w.begun <- None
  in
  let rec loop () =
    if w.wclosed then ()
    else
      match Queue.take_opt w.jobs with
      | Some job ->
          w.waiting <- Some job;
          (* Eio use_ro takes the exclusive lock and unlocks without poisoning on cancellation. *)
          Eio.Mutex.use_ro w.serial_write (fun () -> serve job);
          w.waiting <- None;
          loop ()
      | None -> (
          match
            Eio.Time.with_timeout t.config.clock B.writer_idle_seconds (fun () ->
                Eio.Condition.await_no_mutex w.wake;
                Ok ())
          with
          | Ok () -> loop ()
          | Error `Timeout -> if Queue.is_empty w.jobs then w.wclosed <- true else loop ())
  in
  Fun.protect ~finally:drop_host loop

let write_request t ~sw conn req client session action =
  let right, forbidden =
    match action with
    | `Input _ -> (P.Input, msg_input_forbidden)
    | `Resize _ -> (P.Resize, msg_resize_forbidden)
  in
  match t.config.live () with
  | None -> fail t conn req P.Unavailable msg_host_gone
  | Some live -> (
      let is_live = List.exists (fun (l : live) -> same l.session session) live in
      (* the connection may have been unpaired while the host answered *)
      if conn.state <> Paired client then fail t conn req P.Not_paired msg_not_paired
      else if t.stopping then fail t conn req P.Shutting_down msg_stopping
      else
        match Lx_grants.authorize t.grants ~client ~live:is_live session right with
        | Error `Not_found -> fail t conn req P.Not_found msg_no_session
        | Error `Forbidden -> fail t conn req P.Forbidden forbidden
        | Ok ticket -> (
            match admit_write t conn client session action with
            | Error message -> fail t conn req P.Limit message
            | Ok existing ->
                let w =
                  match existing with
                  | Some w -> w
                  | None ->
                      let w =
                        {
                          wconn = conn;
                          wclient = client;
                          wsession = session;
                          jobs = Queue.create ();
                          wclosed = false;
                          waiting = None;
                          begun = None;
                          serial_write =
                            (match List.find_opt
                               (fun other -> String.equal other.wclient client && same other.wsession session)
                               t.writers with
                            | Some other -> other.serial_write
                            | None -> Eio.Mutex.create ());
                          wsized = false;
                          wake = Eio.Condition.create ();
                        }
                      in
                      t.writers <- t.writers @ [ w ];
                      Eio.Fiber.fork_daemon ~sw (fun () ->
                          run_writer t w;
                          `Stop_daemon);
                      w
                in
                let job = { jreq = req; action; ticket; result = Eio.Promise.create () } in
                Queue.push job w.jobs;
                Eio.Condition.broadcast w.wake;
                conn.in_flight <- conn.in_flight + 1;
                t.answering <- t.answering + 1;
                let answered, answer_written = Eio.Promise.create () in
                conn.answers <- answered :: conn.answers;
                Eio.Fiber.fork_daemon ~sw (fun () ->
                    Fun.protect
                      ~finally:(fun () ->
                        conn.answers <- List.filter (fun p -> p != answered) conn.answers;
                        Eio.Promise.resolve answer_written ();
                        conn.in_flight <- conn.in_flight - 1;
                        t.answering <- t.answering - 1;
                        Eio.Condition.broadcast t.answered)
                      (fun () ->
                        match Eio.Promise.await (fst job.result) with
                        | Ok value -> reply t conn job.jreq value
                        | Error (code, message) -> fail t conn job.jreq code message);
                    `Stop_daemon)))

let handle t ~sw ~reader conn line =
  match P.decode_request_line ~enabled:(fun op -> List.mem op conn.features) limits line with
  | Error (req, error) -> send t conn ?req (E.error req error)
  | Ok (envelope, request) -> (
      let req = envelope.E.req in
      if conn.in_flight >= B.in_flight_per_connection then
        fail t conn req P.Limit "too many requests in progress"
      else
        match (conn.state, request) with
        | Fresh, P.Hello { versions; credential; features; client = _ } ->
            hello t conn req ~versions ~credential ~features
        | Fresh,
          ( P.Ping | P.Pair_request _ | P.Sessions_list | P.Sessions_project _ | P.Documents_describe _
          | P.Documents_read _ | P.Upload_begin _ | P.Upload_part _ | P.Upload_commit _ | P.Output_open _ | P.Cancel _
          | P.Input_send _ | P.Terminal_resize _ ) ->
            fail t conn req P.Unauthenticated "hello is the first request"
        | (Unpaired | Paired _), P.Hello _ ->
            fail t conn req P.Bad_request "hello was already sent"
        | (Unpaired | Paired _), P.Ping -> reply t conn req P.Pong
        | Paired client,
          ( P.Pair_request _ | P.Sessions_list | P.Output_open _ | P.Cancel _
          | P.Input_send _ | P.Terminal_resize _ )
          when Some client = t.config.project_client_id ->
            fail t conn req P.Forbidden "this client is scoped to session projection"
        | (Unpaired | Paired _), P.Pair_request { label } ->
            pair_request t ~sw conn req ~label
        | (Unpaired | Paired _), P.Cancel { target } -> cancel t ~sw conn req target
        | Unpaired,
          ( P.Sessions_list | P.Sessions_project _ | P.Documents_describe _ | P.Documents_read _
          | P.Upload_begin _ | P.Upload_part _ | P.Upload_commit _ | P.Output_open _ | P.Input_send _
          | P.Terminal_resize _ ) ->
            fail t conn req P.Not_paired msg_not_paired
        | Paired client, P.Sessions_list -> sessions_list t conn req client
        | Paired client, P.Sessions_project session ->
            scoped_request t conn req client session (fun () ->
                Result.map (fun row -> P.Projected_row row) (t.config.project session))
        | Paired client, P.Documents_describe (session, approval, target, bases) -> (
            match t.config.describe_document with
            | None -> fail t conn req P.Forbidden "document descriptions are disabled"
            | Some describe ->
                scoped_request t conn req client session (fun () ->
                    Result.map (fun (url, ext) -> P.Document_link (url, ext))
                      (describe session approval target bases)))
        | Paired client, P.Upload_begin (session, approval, name, size) ->
            scoped_request t conn req client session (fun () ->
                match conn.upload_state, t.config.upload with
                | None, Some start ->
                    stage_upload conn session 0 (fun () -> start approval name size)
                | _ -> Error `Out_of_scope)
        | Paired client, P.Upload_part (session, offset, data) ->
            scoped_request t conn req client session (fun () ->
                match conn.upload_state with
                | Some (Ready (original, at, file)) when same original session && at = offset ->
                    stage_upload conn original (at + String.length data) (fun () ->
                      with_upload conn file (fun () -> file.append data);
                      Some file)
                | _ -> Error `Out_of_scope)
        | Paired client, P.Upload_commit session ->
            scoped_request t conn req client session (fun () ->
                match conn.upload_state with
                | Some (Ready (original, _, file)) when same original session ->
                    let valid = Atomic.make Available in
                    conn.publication <- Some (session, valid);
                    (* The loop cannot read again until commit returns. Snapshot
                       read-ahead here, before handing publication to storage. *)
                    let pending = Rpc.Reader.has_buffered_input reader in
                    let publish = publish_once valid (fun () -> not pending && conn.peer_present ()) in
                    let path = Fun.protect ~finally:(fun () -> conn.publication <- None)
                        (fun () -> with_upload conn file (fun () -> file.commit ~publish)) in
                    conn.upload_state <- None;
                    Ok (P.Uploaded path)
                | _ -> Error `Out_of_scope)
        | Paired client, P.Documents_read (session, doc) -> (
            match t.config.document with
            | None -> fail t conn req P.Forbidden "document reads are disabled"
            | Some read ->
                scoped_request t conn req client session (fun () ->
                    Result.map (fun chunk -> P.Document_chunk chunk) (read session doc)))
        | Paired client, P.Output_open { session; replay } ->
            output_open t ~sw conn req client session replay
        | Paired client, P.Input_send { session; data } ->
            write_request t ~sw conn req client session (`Input data)
        | Paired client, P.Terminal_resize { session; rows; cols } ->
            write_request t ~sw conn req client session (`Resize (rows, cols)))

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
    let shutdown () =
      try Eio.Flow.shutdown flow `All with
      | Eio.Cancel.Cancelled _ as e -> raise e
      | _ -> ()
    in
    t.next_id <- t.next_id + 1;
    let conn =
      {
        id = t.next_id;
        peer_of = peer;
        sink = (flow :> Eio.Flow.sink_ty Eio.Resource.t);
        lock = Eio.Mutex.create ();
        broken = false;
        shutdown;
        state = Fresh;
        features = [];
        publication = None;
        (* The runner waits for a commit reply without pipelining. A disconnected
           peer or any unexpected pending input cancels publication. *)
        peer_present = (fun () ->
          match Eio_unix.Resource.fd_opt flow with
          | None -> false
          | Some fd ->
              Eio_unix.Fd.use_exn "upload peer" fd (fun socket ->
                not (Mesh_platform.poll socket ~write:false ~timeout_ms:0)));
        upload_state = None;
        in_flight = 0;
        streams = [];
        openings = [];
        queued = 0;
        space = Eio.Condition.create ();
        input_rate = bucket (float_of_int B.input_rate_connection);
        resize_rate = bucket (float_of_int B.resize_rate_connection);
        answers = [];
      }
    in
    if t.stopping then fail t conn None P.Shutting_down "the web server is stopping"
    else if List.length t.conns >= B.connections_total then
      fail t conn None P.Limit "too many connections"
    else if unpaired_count t >= B.connections_unpaired then
      fail t conn None P.Limit "too many connections not yet paired"
    else begin
      t.conns <- conn :: t.conns;
      Fun.protect
        ~finally:(fun () ->
          t.conns <- List.filter (fun c -> c.id <> conn.id) t.conns;
          match conn.upload_state with
          | Some (Ready (_, _, file)) -> file.abort ()
          | Some (Staging _) | None -> ())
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
                    if String.trim line <> "" then handle t ~sw ~reader conn line;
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
              sw;
              socket;
              store = loaded;
              grants;
              conns = [];
              pending = [];
              answering = 0;
              answered = Eio.Condition.create ();
              next_id = 0;
              stopping = false;
              binding_unknown = false;
              stopped = Eio.Promise.create ();
              writers = [];
              rates = Hashtbl.create 4;
            }
          in
          (match read with
          | Some _ -> if not (String.equal loaded.binding binding) then forget_all t ~binding ~reason:"the sign-in changed"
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

(* A stop ends every stream with [shutting_down] and gives the last frames
   (the streams' final frames, the answers to pairing requests, a frame
   being written) [B.stop_drain_seconds] to be written; each connection is
   then closed between two lines, under its lock. A client that reads within
   that time gets every frame whole. A connection still not done at the bound
   is closed as it is: its client did not read, and its last line may be
   incomplete. *)
let stop t =
  if not t.stopping then begin
    t.stopping <- true;
    let pending = List.filter_map withdraw_publication t.conns in
    let waiting = t.pending in
    t.pending <- [];
    List.iter (fun p -> p.resolve Shutting_down) waiting;
    let streams = all_streams t in
    List.iter (fun s -> finish s (Failed (P.Shutting_down, msg_stopping))) streams;
    List.iter (fun w -> close_writer w (P.Shutting_down, msg_stopping)) t.writers;
    let drain () =
      await_links pending;
      List.iter (fun s -> Eio.Promise.await (fst s.final_written)) streams;
      (* no yield between the check and the wait *)
      while t.answering > 0 do
        Eio.Condition.await_no_mutex t.answered
      done;
      List.iter
        (fun (c : conn) ->
          Eio.Mutex.lock c.lock;
          Fun.protect ~finally:(fun () -> Eio.Mutex.unlock c.lock) c.shutdown)
        t.conns;
      Ok ()
    in
    (* Give outstanding host acknowledgements half the drain window, reserving
       the rest for delivery of an uncertain result. try_resolve keeps a late
       acknowledgement from generating a second reply. *)
    let begun = List.filter_map (fun w -> w.begun) t.writers in
    let drain_with_replies () =
      match begun with
      | [] -> drain ()
      | jobs ->
          Eio.Fiber.first drain (fun () ->
              Eio.Time.sleep t.config.clock (B.stop_drain_seconds /. 2.);
              List.iter (fun job -> resolve_job job (Error (P.Unavailable, msg_no_ack))) jobs;
              Eio.Fiber.await_cancel ())
    in
    (match Eio.Time.with_timeout t.config.clock B.stop_drain_seconds drain_with_replies with
    | Ok () | Error `Timeout -> ());
    (* at the bound: a connection with no frame being written is closed
       between two lines; one whose write is stuck, as it is *)
    List.iter
      (fun (c : conn) ->
        if Eio.Mutex.try_lock c.lock then
          Fun.protect ~finally:(fun () -> Eio.Mutex.unlock c.lock) c.shutdown
        else c.shutdown ())
      t.conns;
    Eio.Promise.resolve (snd t.stopped) ();
    release_socket t.socket
  end

let connections t = List.length t.conns

(* ---------------------------------------------------------------- operator *)

let session_json (s : P.session) =
  `Assoc [ ("name", `String s.name); ("created", `Float s.created) ]

(* The incarnations a stream is reading now, and how many paired clients read
   each: a stream whose end is decided (revoked, cancelled, ended, cut) or
   whose incarnation was retired no longer counts. *)
let observed t =
  let pairs =
    List.fold_left
      (fun acc s ->
        let pair = (s.session, s.client) in
        if s.ending <> None || s.retired || List.mem pair acc then acc else acc @ [ pair ])
      [] (all_streams t)
  in
  List.sort_uniq compare (List.map fst pairs)
  |> List.map (fun session ->
         (session, List.length (List.filter (fun (s, _) -> s = session) pairs)))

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
                   ("session", match p.inside with Some s -> session_json s | None -> `Null);
                   ("expires_in", `Int (max 0 (int_of_float (Float.ceil (p.deadline -. now)))));
                 ])
             t.pending) );
      ( "observed",
        `List
          (List.map
             (fun (session, clients) ->
               `Assoc [ ("session", session_json session); ("clients", `Int clients) ])
             (observed t)) );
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

let set_grant ?expected_rights t ~client_id session rights =
  if not (P.valid_session session) then Error `Invalid
  else if not (known t client_id) then Error `Not_found
  else
    match t.config.live () with
    | None -> Error `Unavailable
    | Some live -> (
        (* from here on nothing yields: the client and the policy are read
           again after the host's answer, and changed in one step *)
        let is_live = List.exists (fun (l : live) -> same l.session session) live in
        let next =
          if not (known t client_id) then Error `Not_found
          else if
            Option.fold ~none:false
              ~some:(fun expected ->
                List.sort compare expected
                <> List.sort compare (Lx_grants.rights t.grants ~client:client_id session))
              expected_rights
          then Error `Changed
          else if rights = [] then Ok (Lx_grants.revoke t.grants ~client:client_id session)
          else if not is_live then Error `Not_found
          else
            (* the policy decides validity and bounds; the store follows it *)
            match Lx_grants.grant t.grants ~client:client_id session rights with
            | Ok g -> Ok g
            | Error
                ( `Invalid | `Output_without_list | `Replay_without_output | `Input_without_list
                | `Resize_without_list | `Limit ) as e ->
                e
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
                let pending = enforce t in
                (* Before the acknowledgement, on this client's streams of
                   this incarnation: a stream of a retired incarnation has no
                   grant left to check, so the owner's revocation ends it
                   here; and without [replay], a stream that has not begun
                   all of its history ends too, live or retired, so that
                   granting [replay] again (or the incarnation leaving the
                   list, which stops the per-chunk check) never lets the rest
                   of the history out. A stream past its history goes on. *)
                let kept = Lx_grants.rights grants ~client:client_id session in
                List.iter
                  (fun s ->
                    if
                      String.equal s.client client_id && same s.session session
                      && ((s.retired && not (List.mem P.Output kept))
                         || (s.replay_unsent > 0 && not (List.mem P.Replay kept)))
                    then revoke s)
                  (all_streams t);
                finish_enforcement pending;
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
        Hashtbl.remove t.rates client_id;
        close_client_connections t client_id;
        Ok ()

module For_test = struct
  let withdrawal_probe t =
    let pending =
      List.concat_map
        (fun w -> Option.to_list w.waiting @ List.of_seq (Queue.to_seq w.jobs))
        t.writers
    in
    fun () ->
      List.for_all
        (fun (j : job) ->
          Lx_grants.still_admitted t.grants j.ticket
          || Eio.Promise.is_resolved (fst j.result))
        pending
end
