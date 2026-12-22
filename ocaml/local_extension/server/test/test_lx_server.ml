(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The listener of the local session extension on a real Unix socket, with a
   mock clock for its timers: socket mode and ownership, peer user ids,
   credentials, pairing, listing, the revocation that follows the owner's
   sign-in, the bounds, and the conformance examples replayed against it. *)

module P = Lx_protocol
module B = Lx_protocol.Bounds
module S = Lx_server
module Rpc = Mesh_jsonl_rpc

let member = Yojson.Safe.Util.member

(* ------------------------------------------------------------------ setup *)

let rec remove path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun e -> remove (Filename.concat path e)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

let scratch () =
  let dir = Filename.temp_dir ~temp_dir:(Filename.get_temp_dir_name ()) "lx" "" in
  Unix.chmod dir 0o700;
  dir

type world = {
  dir : string;
  socket_path : string;
  store_path : string;
  binding : string ref;
  binding_fails : bool ref;  (** the sign-in cannot be read for now *)
  live : S.live list option ref;
  listings : int ref;
  uid : (int -> int) ref;  (** what the server is told of the peer's uid *)
  mock : Eio_mock.Clock.t;
  real : float Eio.Time.clock_ty Eio.Resource.t;
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
  logs : string list ref;
  observers : observer list ref;  (** the host double's open observations *)
  history : (P.session -> string) ref;  (** what a snapshot replays *)
  host_down : bool ref;  (** [observe] answers unavailable *)
  on_observe : (unit -> unit) ref;  (** run inside [observe], after the host answered *)
  before_answer : (unit -> unit) ref;  (** run inside [observe], before the host answers *)
  observed : int ref;  (** [observe] calls *)
  ancestors : (S.peer -> int list) ref;  (** what the server reads of the requester's ancestry *)
  mutable on_listing : unit -> unit;
  live_yields : bool ref;  (** the host's list takes a while: [live] yields first *)
  document : (P.session -> P.document_read -> (P.document_chunk, [ `Unavailable | `Out_of_scope | `Too_large ]) result) option ref;
  project_client_id : string option ref;
  project : (P.session -> (Yojson.Safe.t, [ `Unavailable | `Out_of_scope | `Too_large ]) result) ref;
  typed : (P.session * string) list ref;  (** input the host double accepted, latest first *)
  sized : (P.session * int * int) list ref;  (** sizes it applied, latest first *)
  size_owner : [ `Nobody | `Writer | `Other ] ref;  (** who owns the size on the host double *)
  input_answer : S.host_answer ref;  (** what the host answers an input it receives *)
  resize_answer : S.host_answer ref;  (** what the host answers a size claim *)
  during_attach : (unit -> unit) ref;
  during_write : (unit -> unit) ref;  (** run once a frame is begun, before the host answers *)
  writer_open : [ `Ok | `Denied | `Unavailable | `Unsupported ] ref;  (** what [write] answers *)
  writers_opened : int ref;
  writers_closed : int ref;
}

(* An observation of the host double: the test pushes its events. *)
and observer = {
  of_session : P.session;
  events : [ `Data of string | `Exit | `Closed ] Eio.Stream.t;
  mutable released : bool;
}

let alpha = Lx_vectors.alpha
let beta = Lx_vectors.beta
let alpha_again = Lx_vectors.alpha_again
let live_of sessions = Some (List.map (fun session -> { S.session; agent = Some "claude"; pid = None }) sessions)

let config w =
  {
    S.socket_path = w.socket_path;
    store_path = w.store_path;
    binding = (fun () -> if !(w.binding_fails) then None else Some !(w.binding));
    live =
      (fun () ->
        incr w.listings;
        w.on_listing ();
        if !(w.live_yields) then for _ = 1 to 20 do Eio.Fiber.yield () done;
        !(w.live));
    upload = None;
    describe_document = None;
    document = !(w.document);
    project_client_id = !(w.project_client_id);
    project = (fun session -> !(w.project) session);
    observe =
      (fun ~sw:_ session ~replay ->
        incr w.observed;
        !(w.before_answer) ();
        if !(w.host_down) then Error `Unavailable
        else
          match !(w.live) with
          | Some live when List.exists (fun (l : S.live) -> l.session = session) live ->
              let o = { of_session = session; events = Eio.Stream.create max_int; released = false } in
              let snapshot = if replay then !(w.history) session else "" in
              if snapshot <> "" then Eio.Stream.add o.events (`Data snapshot);
              w.observers := o :: !(w.observers);
              !(w.on_observe) ();
              Ok
                {
                  S.replay_bytes = String.length snapshot;
                  next = (fun () -> Eio.Stream.take o.events);
                  close =
                    (fun () ->
                      o.released <- true;
                      w.observers := List.filter (fun x -> x != o) !(w.observers));
                }
          | _ -> Error `Denied);
    peer =
      (fun fd ->
        let p = S.socket_peer fd in
        { p with S.uid = !(w.uid) p.S.uid });
    process = S.describe_process;
    ancestors = (fun peer -> !(w.ancestors) peer);
    clock = (w.mock :> float Eio.Time.clock_ty Eio.Resource.t);
    now = (fun () -> 1764950000.);
    random =
      (let state = Random.State.make [| 576 |] in
       fun n -> String.init n (fun _ -> Char.chr (Random.State.int state 256)));
    log = (fun line -> w.logs := line :: !(w.logs));
    hello_seconds = B.hello_seconds;
    pairing_seconds = float_of_int B.pairing_seconds;
    write =
      (fun ~sw:_ session ->
        !(w.during_attach) ();
        match !(w.writer_open) with
        | `Unsupported -> Error `Unsupported
        | `Denied -> Error `Denied
        | `Unavailable -> Error `Unavailable
        | `Ok -> (
            match !(w.live) with
            | Some live when List.exists (fun (l : S.live) -> l.session = session) live ->
                incr w.writers_opened;
                let closed = ref false in
                Ok
                  {
                    S.input =
                      (fun ~deadline:_ ~check data ->
                        if !closed then `Closed
                        else if not (check ()) then `Not_begun
                        else begin
                          (* the frame is begun: what follows is the host's *)
                          !(w.during_write) ();
                          match !(w.input_answer) with
                          | `Done ->
                              w.typed := (session, data) :: !(w.typed);
                              `Done
                          | other -> other
                        end);
                    resize =
                      (fun ~deadline:_ ~check ~rows ~cols ->
                        if !closed then `Closed
                        else if not (check ()) then `Not_begun
                        else begin
                          !(w.during_write) ();
                          match !(w.resize_answer) with
                          | `Done -> (
                              match !(w.size_owner) with
                              | `Other -> `Other_owner
                              | `Nobody | `Writer ->
                                  w.size_owner := `Writer;
                                  w.sized := (session, rows, cols) :: !(w.sized);
                                  `Done)
                          | answer -> answer
                        end);
                    close =
                      (fun () ->
                        if not !closed then begin
                          closed := true;
                          incr w.writers_closed
                        end);
                  }
            | _ -> Error `Denied));
  }

let with_world f =
  let dir = scratch () in
  Fun.protect
    ~finally:(fun () -> remove dir)
    (fun () ->
      Eio_main.run @@ fun env ->
      let run = Filename.concat dir "run" in
      Unix.mkdir run 0o700;
      let w =
        {
          dir;
          socket_path = Filename.concat run "session-mesh/extension-7.sock";
          store_path = Filename.concat dir "local-clients.json";
          binding = ref "binding-0";
          binding_fails = ref false;
          live = ref (live_of [ alpha; beta ]);
          listings = ref 0;
          uid = ref Fun.id;
          mock = Eio_mock.Clock.make ();
          real = (Eio.Stdenv.clock env :> float Eio.Time.clock_ty Eio.Resource.t);
          net = (Eio.Stdenv.net env :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t);
          logs = ref [];
          observers = ref [];
          history = ref (fun _ -> "");
          host_down = ref false;
          on_observe = ref ignore;
          before_answer = ref ignore;
          observed = ref 0;
          ancestors = ref (fun _ -> []);
          on_listing = (fun () -> ());
          live_yields = ref false;
          document = ref None;
          project_client_id = ref None;
          project = ref (fun _ -> Error `Unavailable);
          typed = ref [];
          sized = ref [];
          size_owner = ref `Nobody;
          input_answer = ref `Done;
          resize_answer = ref `Done;
          during_attach = ref ignore;
          during_write = ref ignore;
          writer_open = ref `Ok;
          writers_opened = ref 0;
          writers_closed = ref 0;
        }
      in
      f w)

let start ~sw w =
  match S.start ~sw (config w) with
  | Ok t -> t
  | Error message -> Alcotest.failf "start: %s" message

(* Seed the store with the examples' credential and these grants. *)
let seed ?(credential = Lx_vectors.credential) w grants =
  let store =
    {
      Lx_store.binding = !(w.binding);
      clients =
        [
          {
            Lx_store.client_id = credential.P.client_id;
            label = "example-viewer";
            secret_hash = Lx_store.hash_secret credential.P.secret;
            paired_at = 1.;
            grants = List.map (fun (session, rights) -> { Lx_store.session; rights }) grants;
          };
        ];
    }
  in
  match Lx_store.save ~path:w.store_path store with
  | Ok () -> ()
  | Error m -> Alcotest.fail m

(* ----------------------------------------------------------------- client *)

type client = {
  reader : Rpc.Reader.t;
  writer : Rpc.Writer.t;
  write_raw : string -> unit;
  w : world;
  close : unit -> unit;
}

let connect ~sw w =
  let flow = Eio.Net.connect ~sw w.net (`Unix w.socket_path) in
  {
    reader = Rpc.Reader.create ~max_line_bytes:B.response_line_bytes flow;
    write_raw = (fun data -> Eio.Flow.copy_string data flow);
    writer = Rpc.Writer.create ~max_line_bytes:(1 lsl 20) flow;
    w;
    close = (fun () -> Eio.Flow.shutdown flow `All);
  }

(* A write to a connection the server already closed is not an error here:
   what the server answered (or that it closed) is read next. *)
let send c json =
  match Rpc.Writer.write c.writer json with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "the test frame could not be written"
  | exception Eio.Io _ -> ()

(* The next frame, [`Eof] when the server closed, within 5 s of real time. *)
let recv ?(within = 5.0) c =
  match
    Eio.Time.with_timeout c.w.real within (fun () ->
        Ok
          (match Rpc.Reader.next c.reader with
          | None -> `Eof
          | Some (Mesh_jsonl_lines.Line l) -> `Frame (Yojson.Safe.from_string l)
          | Some Mesh_jsonl_lines.Too_long -> `Too_long
          | exception Eio.Io _ -> `Eof))
  with
  | Ok r -> r
  | Error `Timeout -> `Silent

let frame c =
  match recv c with
  | `Frame j -> j
  | `Eof -> Alcotest.fail "the server closed the connection"
  | `Silent -> Alcotest.fail "no answer within 5 s"
  | `Too_long -> Alcotest.fail "an answer over the bound"

let closed c =
  match recv c with
  | `Eof -> true
  | `Frame j -> Alcotest.failf "a frame where a close was expected: %s" (Yojson.Safe.to_string j)
  | `Silent | `Too_long -> false

let request ?(req = 1) op fields = `Assoc ([ ("v", `Int 1); ("req", `Int req); ("op", `String op) ] @ fields)
let hello ?credential ?(req = 1) () =
  request ~req "hello"
    ([ ("versions", `List [ `Int 1 ]); ("client", `String "test") ]
    @ match credential with
      | None -> []
      | Some (c : P.credential) ->
          [ ("credential", `Assoc [ ("client_id", `String c.client_id); ("secret", `String c.secret) ]) ])

let code_of j = Yojson.Safe.Util.(member "error" j |> member "code" |> to_string)
let is_ok j = member "ok" j = `Bool true

let check_code what expected j =
  Alcotest.(check string) what expected (try code_of j with _ -> Yojson.Safe.to_string j)

(* Let the server's fibers run after the mock clock moved. *)
let settle () = for _ = 1 to 50 do Eio.Fiber.yield () done

let advance w seconds =
  Eio_mock.Clock.set_time w.mock (Eio.Time.now w.mock +. seconds);
  settle ()

(* ------------------------------------------------------------------ store *)

let store_round_trip () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "local-clients.json" in
  (match Lx_store.load ~path ~binding:"b" with
  | Ok t -> Alcotest.(check int) "no file: no client" 0 (List.length t.clients)
  | Error m -> Alcotest.fail m);
  let secret = Lx_vectors.credential.P.secret in
  let t =
    {
      Lx_store.binding = "b";
      clients =
        [
          {
            Lx_store.client_id = "lx-a";
            label = "viewer";
            secret_hash = Lx_store.hash_secret secret;
            paired_at = 2.5;
            grants = [ { Lx_store.session = alpha; rights = [ P.List; P.Output ] } ];
          };
        ];
    }
  in
  (match Lx_store.save ~path t with Ok () -> () | Error m -> Alcotest.fail m);
  Alcotest.(check int) "mode 0600" 0o600 ((Unix.stat path).Unix.st_perm land 0o777);
  let text = In_channel.with_open_bin path In_channel.input_all in
  let contains needle =
    let n = String.length needle and m = String.length text in
    let rec at i = i + n <= m && (String.sub text i n = needle || at (i + 1)) in
    at 0
  in
  Alcotest.(check bool) "the secret is not written" false (contains secret);
  Alcotest.(check bool) "its SHA-256 is" true (contains (Lx_store.hash_secret secret));
  (match Lx_store.load ~path ~binding:"other" with
  | Ok back -> Alcotest.(check bool) "read back as written" true (back = t)
  | Error m -> Alcotest.fail m);
  Alcotest.(check bool) "verify: right secret" true
    (Lx_store.verify t { P.client_id = "lx-a"; secret } <> None);
  Alcotest.(check bool) "verify: wrong secret" true
    (Lx_store.verify t { P.client_id = "lx-a"; secret = String.make 43 'A' } = None);
  Alcotest.(check bool) "verify: unknown id" true
    (Lx_store.verify t { P.client_id = "lx-b"; secret } = None);
  Out_channel.with_open_bin path (fun oc -> output_string oc "{not json");
  Alcotest.(check bool) "a damaged file is an error, never overwritten" true
    (Result.is_error (Lx_store.load ~path ~binding:"b"))

(* The directory is flushed after the rename: one that can be written to but
   not opened (mode 0300) lets the rename through and fails the flush, which
   [save] reports. Without the flush, [save] answers [Ok]. *)
let save_flushes_the_directory () =
  let dir = scratch () in
  Fun.protect
    ~finally:(fun () ->
      Unix.chmod dir 0o700;
      remove dir)
  @@ fun () ->
  let path = Filename.concat dir "local-clients.json" in
  Unix.chmod dir 0o300;
  let saved = Lx_store.save ~path (Lx_store.empty ~binding:"b") in
  Unix.chmod dir 0o700;
  Alcotest.(check bool) "a directory that cannot be flushed is an error" true
    (Result.is_error saved);
  Alcotest.(check bool) "no temporary file is left" false (Sys.file_exists (path ^ ".tmp"))

(* What the operator is shown is what is enforced: a grant the policy refuses
   (output without list, past the bound) is dropped at load, not listed. *)
let refused_grants_dropped_at_load () =
  with_world @@ fun w ->
  let extra =
    List.init B.grants_per_client (fun i ->
        ({ P.name = Printf.sprintf "s%d" i; created = 10. +. float_of_int i }, [ P.List ]))
  in
  seed w ((alpha, [ P.Output ]) :: (beta, [ P.List; P.Replay ]) :: extra);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let shown =
    Yojson.Safe.Util.(member "clients" (S.state_json t) |> to_list |> List.hd |> member "grants" |> to_list)
  in
  let names = List.map (fun g -> Yojson.Safe.Util.(member "session" g |> member "name" |> to_string)) shown in
  Alcotest.(check int) "the 64 the policy holds" B.grants_per_client (List.length shown);
  Alcotest.(check bool) "output without list is not shown" false (List.mem "alpha" names);
  Alcotest.(check bool) "replay without output is not shown" false (List.mem "beta" names);
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s ->
      Alcotest.(check int) "and the file holds the same" B.grants_per_client
        (List.length (List.hd s.clients).grants)
  | Error m -> Alcotest.fail m);
  Alcotest.(check bool) "logged" true
    (List.exists (fun l -> String.starts_with ~prefix:"local extension: grants the policy refuses" l) !(w.logs));
  S.stop t

let binding_hides_the_cookie () =
  let b = Lx_store.binding ~cookie_value:"abc" in
  Alcotest.(check bool) "not the cookie value" true (b <> "abc");
  Alcotest.(check bool) "changes with it" true (b <> Lx_store.binding ~cookie_value:"abd")

(* ----------------------------------------------------------------- socket *)

let socket_mode_and_cleanup () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let st = Unix.lstat w.socket_path in
  Alcotest.(check bool) "a socket" true (st.Unix.st_kind = Unix.S_SOCK);
  Alcotest.(check int) "mode 0600" 0o600 (st.Unix.st_perm land 0o777);
  Alcotest.(check int) "owned by this user" (Unix.geteuid ()) st.Unix.st_uid;
  (match S.start ~sw (config w) with
  | Ok _ -> Alcotest.fail "a second server of the same port started"
  | Error _ -> ());
  Alcotest.(check bool) "the first socket is untouched" true (Sys.file_exists w.socket_path);
  S.stop t;
  Alcotest.(check bool) "removed on stop" false (Sys.file_exists w.socket_path);
  (* a stale socket left by a crash is replaced *)
  let fd = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.bind fd (Unix.ADDR_UNIX w.socket_path);
  Unix.close fd;
  let t = start ~sw w in
  S.stop t;
  (* a directory open to others is refused *)
  Unix.chmod (Filename.dirname w.socket_path) 0o777;
  (match S.start ~sw (config w) with
  | Ok _ -> Alcotest.fail "served in a directory open to others"
  | Error _ -> ());
  Unix.chmod (Filename.dirname w.socket_path) 0o700;
  (* a path the platform cannot bind is refused before anything is made *)
  let long = { (config w) with S.socket_path = Filename.concat w.dir (String.make 120 'x' ^ ".sock") } in
  match S.start ~sw long with
  | Ok _ -> Alcotest.fail "a socket path over sun_path was accepted"
  | Error _ -> ()

let stop_keeps_a_replaced_socket () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  Unix.unlink w.socket_path;
  let fd = Unix.socket Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Unix.bind fd (Unix.ADDR_UNIX w.socket_path);
  S.stop t;
  Alcotest.(check bool) "another socket at the path is left alone" true (Sys.file_exists w.socket_path);
  Unix.close fd

let foreign_uid_refused () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  List.iter
    (fun (what, uid) ->
      w.uid := uid;
      let c = connect ~sw w in
      send c (hello ());
      Alcotest.(check bool) (what ^ ": closed without a frame") true (closed c))
    [ ("another user", fun u -> u + 1); ("an unreadable uid", fun _ -> -1) ];
  w.uid := Fun.id;
  let c = connect ~sw w in
  send c (hello ());
  Alcotest.(check bool) "this user: served" true (is_ok (frame c));
  S.stop t

(* ---------------------------------------------------------- credentials *)

let unauthenticated_indistinguishable () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let answer credential =
    let c = connect ~sw w in
    send c (hello ~credential ());
    let j = frame c in
    Yojson.Safe.to_string j
  in
  let good = Lx_vectors.credential in
  let wrong_secret = answer { good with P.secret = String.make 43 'A' } in
  let unknown_id = answer { good with P.client_id = "lx-nobody" } in
  Alcotest.(check string) "unknown id = wrong secret" wrong_secret unknown_id;
  check_code "unauthenticated" "unauthenticated" (Yojson.Safe.from_string wrong_secret);
  (match S.unpair t ~client_id:good.P.client_id with Ok () -> () | Error _ -> Alcotest.fail "unpair");
  Alcotest.(check string) "an unpaired client = an unknown one" unknown_id (answer good);
  (* before hello, every operation is unauthenticated *)
  let c = connect ~sw w in
  send c (request "sessions.list" []);
  check_code "before hello" "unauthenticated" (frame c);
  send c (request "ping" []);
  check_code "ping before hello" "unauthenticated" (frame c);
  (* without a credential: not_paired for what needs one *)
  send c (hello ~req:2 ());
  Alcotest.(check bool) "hello without credential" true (member "paired" (frame c) = `Bool false);
  send c (request ~req:3 "sessions.list" []);
  check_code "list unpaired" "not_paired" (frame c);
  send c (request ~req:4 "output.open"
            [ ("session", `Assoc [ ("name", `String "alpha"); ("created", `Float alpha.created) ]);
              ("replay", `String "none") ]);
  check_code "output unpaired" "not_paired" (frame c);
  S.stop t

let not_found_indistinguishable () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List ]) ];
  w.live := live_of [ alpha; beta ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  ignore (frame c);
  let open_ req (s : P.session) =
    send c
      (request ~req "output.open"
         [ ("session", `Assoc [ ("name", `String s.name); ("created", `Float s.created) ]);
           ("replay", `String "none") ]);
    member "error" (frame c)
  in
  let ungranted = open_ 2 beta and absent = open_ 3 Lx_vectors.absent in
  Alcotest.(check string) "ungranted = absent" (Yojson.Safe.to_string absent) (Yojson.Safe.to_string ungranted);
  Alcotest.(check string) "list only: forbidden" "forbidden"
    (Yojson.Safe.Util.(open_ 4 alpha |> member "code" |> to_string));
  (* granted output: admitted, a stream *)
  (match S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Output ] with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "grant");
  send c
    (request ~req:5 "output.open"
       [ ("session", `Assoc [ ("name", `String "alpha"); ("created", `Float alpha.created) ]);
         ("replay", `String "none") ]);
  settle ();
  List.iter (fun o -> Eio.Stream.add o.events (`Data "x")) !(w.observers);
  Alcotest.(check bool) "admitted: a stream" true (member "event" (frame c) = `String "output.data");
  send c (request ~req:51 "cancel" [ ("target", `Int 5) ]);
  ignore (frame c);
  ignore (frame c);
  (* a snapshot needs the replay right: output alone never gives the history *)
  let snapshot req =
    send c
      (request ~req "output.open"
         [ ("session", `Assoc [ ("name", `String "alpha"); ("created", `Float alpha.created) ]);
           ("replay", `String "snapshot") ]);
    member "error" (frame c)
  in
  Alcotest.(check string) "snapshot without replay: forbidden" "forbidden"
    (Yojson.Safe.Util.(snapshot 7 |> member "code" |> to_string));
  (match S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Output; P.Replay ] with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "grant replay");
  w.history := (fun _ -> "h");
  send c
    (request ~req:8 "output.open"
       [ ("session", `Assoc [ ("name", `String "alpha"); ("created", `Float alpha.created) ]);
         ("replay", `String "snapshot") ]);
  Alcotest.(check bool) "with replay: admitted" true (member "replay" (frame c) = `Bool true);
  send c (request ~req:81 "cancel" [ ("target", `Int 8) ]);
  ignore (frame c);
  ignore (frame c);
  Alcotest.(check bool) "replay needs output" true
    (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Replay ]
     = Error `Replay_without_output);
  w.live := None;
  send c (request ~req:6 "sessions.list" []);
  check_code "host gone" "unavailable" (frame c);
  S.stop t

let with_upload_client w credential upload f =
  Eio.Switch.run @@ fun sw ->
  let t = match S.start ~sw { (config w) with upload = Some upload } with
    | Ok t -> t | Error reason -> Alcotest.fail reason in
  let c = connect ~sw w in
  send c (hello ~credential ());
  ignore (frame c);
  let call req op fields =
    let session = `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ] in
    send c (request ~req op (("session", session) :: fields));
    frame c
  in
  let begin_file req name =
    let reply = call req "uploads.begin"
        [ ("approval", `String (String.make 43 'A')); ("name", `String name); ("size", `Int 1) ] in
    Alcotest.(check bool) "opened" true (member "offset" reply = `Int 0)
  in
  let part req = call req "uploads.part" [ ("offset", `Int 0); ("data", `String "YQ==") ] in
  f sw t c call begin_file part

let upload_pending_input () =
  with_world @@ fun w ->
  let credential = Lx_vectors.credential in
  seed w [ (alpha, [ P.List ]) ];
  w.project_client_id := Some credential.client_id;
  let links = ref 0 and aborted = ref 0 in
  let upload _ _ _ = Some S.{
    append = ignore;
    commit = (fun ~publish -> publish (fun () -> incr links); "/file");
    abort = (fun () -> incr aborted);
  } in
  with_upload_client w credential upload @@ fun _ t c call begin_file part ->
  let pending req suffix =
    begin_file req "pending";
    ignore (part (req + 1));
    let session = `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ] in
    let commit = request ~req:(req + 2) "uploads.commit" [ ("session", session) ] in
    (* A single write lets the reader consume bytes past the commit line. *)
    c.write_raw (Yojson.Safe.to_string commit ^ "\n" ^ suffix);
    check_code "unexpected input" "unavailable" (frame c);
    Alcotest.(check int) "not linked" 0 !links
  in
  pending 2 "\n";
  pending 5 " ";
  c.write_raw "\n";
  Alcotest.(check int) "staging released" 2 !aborted;
  begin_file 8 "fresh";
  ignore (part 9);
  ignore (call 10 "uploads.commit" []);
  Alcotest.(check int) "normal commit still works" 1 !links;
  S.stop t

let upload_high_descriptor () =
  with_world @@ fun w ->
  let credential = Lx_vectors.credential in
  seed w [ (alpha, [ P.List ]) ];
  w.project_client_id := Some credential.client_id;
  let fillers = ref [] in
  Fun.protect ~finally:(fun () -> List.iter Unix.close !fillers) @@ fun () ->
  let rec fill n =
    if n = 0 then true
    else match Unix.openfile "/dev/null" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
      | fd -> fillers := fd :: !fillers; fill (n - 1)
      | exception Unix.Unix_error (Unix.EMFILE, _, _) -> false
  in
  if not (fill 1100) then print_endline "skipped: descriptor limit below 1100"
  else
    (* Leave room for the listener, connection and store on tight limits. *)
    let rec reserve n =
      match !fillers with
      | fd :: rest when n > 0 -> fillers := rest; Unix.close fd; reserve (n - 1)
      | _ -> ()
    in
    reserve 64;
    let linked = ref false in
    let upload _ _ _ = Some S.{
      append = ignore;
      commit = (fun ~publish -> publish (fun () -> linked := true); "/file");
      abort = ignore;
    } in
    with_upload_client w credential upload @@ fun _ t _ call begin_file part ->
    begin_file 2 "file";
    ignore (part 3);
    let result = call 4 "uploads.commit" [] in
    Alcotest.(check bool) "published" true !linked;
    Alcotest.(check bool) "path returned" true (member "path" result = `String "/file");
    S.stop t

let staged_upload_cleanup ~during_begin () =
  with_world @@ fun w ->
  let credential = Lx_vectors.credential in
  seed w [ (alpha, [ P.List ]) ];
  w.project_client_id := Some credential.client_id;
  let aborted = ref 0 in
  let inside, notify = Eio.Promise.create () in
  let resume, release = Eio.Promise.create () in
  let pause () = Eio.Promise.resolve notify (); Eio.Promise.await resume in
  let upload _ name _ =
    if during_begin && name = "pending" then pause ();
    Some S.{
    append = (fun _ -> if not during_begin && name = "pending" then pause ());
    commit = (fun ~publish -> publish ignore; "/file");
    abort = (fun () -> incr aborted);
  } in
  with_upload_client w credential upload @@ fun _ t c call begin_file part ->
  let grant rights =
    Alcotest.(check bool) "grant updated" true
      (S.set_grant t ~client_id:credential.client_id alpha rights = Ok ())
  in
  begin_file 2 "idle";
  ignore (part 3);
  grant [];
  Alcotest.(check int) "idle staging released without another request" 1 !aborted;
  grant [ P.List ];
  if not during_begin then begin_file 4 "pending";
  let session = `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ] in
  if during_begin then
    send c (request ~req:5 "uploads.begin"
      [ ("session", session); ("approval", `String (String.make 43 'A'));
        ("name", `String "pending"); ("size", `Int 1) ])
  else
    send c (request ~req:5 "uploads.part"
      [ ("session", session); ("offset", `Int 0); ("data", `String "YQ==") ]);
  Eio.Promise.await inside;
  grant [];
  Alcotest.(check int) "active operation retains ownership" 1 !aborted;
  Eio.Promise.resolve release ();
  check_code "staging ended" "revoked" (frame c);
  Alcotest.(check int) "operation releases staging on return" 2 !aborted;
  grant [ P.List ];
  begin_file 6 "fresh";
  ignore (part 7);
  Alcotest.(check bool) "connection still usable" true
    (member "path" (call 8 "uploads.commit" []) = `String "/file");
  S.stop t

let failed_upload_releases_handle () =
  with_world @@ fun w ->
  let credential = Lx_vectors.credential in
  seed w [ (alpha, [ P.List ]) ];
  w.project_client_id := Some credential.client_id;
  let aborted = ref 0 in
  let inside, started = Eio.Promise.create () in
  let leave, release = Eio.Promise.create () in
  let before_link, notify = Eio.Promise.create () in
  let proceed, resume = Eio.Promise.create () in
  let withdrawn = ref false in
  let upload _ name _ =
    Some S.{
      append = (fun _ -> if name = "part" then failwith "append failed");
      commit = (fun ~publish ->
        if name = "inside" then
          publish (fun () -> Eio.Promise.resolve started (); Eio.Promise.await leave);
        if name = "next" then begin
          Eio.Promise.resolve notify true;
          Eio.Promise.await proceed;
          (try publish ignore with Invalid_argument _ -> withdrawn := true)
        end;
        failwith "commit failed");
      abort = (fun () -> incr aborted);
    }
  in
  with_upload_client w credential upload @@ fun sw t c call begin_file part ->
  begin_file 2 "part";
  check_code "append failed" "unavailable" (part 3);
  Alcotest.(check int) "append released" 1 !aborted;
  begin_file 4 "commit";
  Alcotest.(check bool) "accepted" true (member "offset" (part 5) = `Int 1);
  check_code "commit failed" "unavailable" (call 6 "uploads.commit" []);
  Alcotest.(check int) "commit released" 2 !aborted;
  begin_file 7 "next";
  ignore (part 8);
  send c (request ~req:9 "uploads.commit"
      [ ("session", `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ]) ]);
  Alcotest.(check bool) "current before storage" true (Eio.Promise.await before_link);
  Alcotest.(check bool) "remove List" true
    (S.set_grant t ~client_id:credential.client_id alpha [] = Ok ());
  Eio.Promise.resolve resume ();
  check_code "grant ended" "revoked" (frame c);
  Alcotest.(check bool) "withdrawal reached the storage hook" true !withdrawn;
  Alcotest.(check int) "withdrawal released staging" 3 !aborted;
  let grant rights = S.set_grant t ~client_id:credential.client_id alpha rights = Ok () in
  Alcotest.(check bool) "restore List" true (grant [ P.List ]);
  begin_file 10 "inside";
  ignore (part 11);
  send c (request ~req:12 "uploads.commit"
      [ ("session", `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ]) ]);
  Eio.Promise.await inside;
  let done_, resolve = Eio.Promise.create () in
  Eio.Fiber.fork ~sw (fun () -> Eio.Promise.resolve resolve (grant []));
  Eio.Fiber.yield ();
  let waited = not (Eio.Promise.is_resolved done_) in
  Eio.Promise.resolve release ();
  Alcotest.(check bool) "waited for active publication" true waited;
  Alcotest.(check bool) "withdrawal acknowledged" true (Eio.Promise.await done_);
  check_code "grant ended during link" "revoked" (frame c);
  S.stop t

let scoped_projection_requires_dedicated_list_grant () =
  with_world @@ fun w ->
  let credential = Lx_vectors.credential in
  seed w [ (alpha, [ P.List ]) ];
  let row = `Assoc [ ("kind", `String "mesh"); ("id", `String alpha.name);
    ("name", `String alpha.name); ("created", `Float alpha.created) ] in
  w.project := (fun session -> if session = alpha then Ok row else Error `Out_of_scope);
  let request_row c req session =
    send c (request ~req "sessions.project"
      [ ("session", `Assoc [ ("name", `String session.P.name);
          ("created", `Float session.P.created) ]) ]);
    frame c
  in
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  request_row c 1 alpha |> check_code "before hello" "unauthenticated";
  send c (hello ~req:2 ~credential ());
  ignore (frame c);
  request_row c 3 alpha |> check_code "disabled by default" "forbidden";
  S.stop t;
  w.project_client_id := Some credential.client_id;
  w.document := Some (fun _ _ ->
      w.live := live_of [ beta ];
      Eio.Fiber.yield ();
      Ok { P.bytes = "sample"; total = 6; revision = String.make 64 'a' });
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential ());
  ignore (frame c);
  let projected = request_row c 2 alpha in
  Alcotest.(check bool) "exact row" true (member "row" projected = row);
  send c (request ~req:21 "sessions.list" []);
  check_code "dedicated client cannot list globally" "forbidden" (frame c);
  request_row c 3 beta |> check_code "other incarnation" "forbidden";
  send c (request ~req:29 "documents.read"
      [ ("session", `Assoc [ ("name", `String alpha.name); ("created", `Float alpha.created) ]);
        ("approval", `String (String.make 43 'A'));
        ("target", `String "/sample"); ("capability", `String "fixture"); ("offset", `Int 0) ]);
  check_code "session removed during document read" "revoked" (frame c);
  w.live := live_of [ alpha; beta ];
  w.project := (fun _ ->
    w.live := live_of [ beta ];
    Eio.Fiber.yield ();
    Ok row);
  request_row c 30 alpha |> check_code "gone while projecting" "revoked";
  w.live := live_of [ alpha; beta ];
  w.project := (fun _ ->
    w.live := None;
    Eio.Fiber.yield ();
    Ok row);
  request_row c 301 alpha |> check_code "host down while projecting" "unavailable";
  w.live := live_of [ alpha; beta ];
  w.project := (fun _ -> Ok row);
  Alcotest.(check bool) "extra Output grant" true
    (S.set_grant t ~client_id:credential.client_id alpha [ P.List; P.Output ] = Ok ());
  request_row c 31 alpha |> check_code "only List grant accepted" "forbidden";
  Alcotest.(check bool) "revoked" true
    (S.set_grant t ~client_id:credential.client_id alpha [] = Ok ());
  request_row c 4 alpha |> check_code "after revoke" "forbidden";
  S.stop t

(* --------------------------------------------------------------- pairing *)

let pair c ~req label =
  send c (request ~req "pair.request" [ ("label", `String label) ]);
  let pending = frame c in
  Alcotest.(check string) "pair.pending" "pair.pending" Yojson.Safe.Util.(member "event" pending |> to_string);
  Alcotest.(check int) "expires_in" 120 Yojson.Safe.Util.(member "expires_in" pending |> to_int);
  Yojson.Safe.Util.(member "code" pending |> to_string)

let pairing_approve_refuse_expire () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ());
  ignore (frame c);
  let code = pair c ~req:2 "viewer one" in
  Alcotest.(check int) "8 characters" 8 (String.length code);
  let state = S.state_json t in
  let pending = Yojson.Safe.Util.(member "pending" state |> to_list) in
  Alcotest.(check int) "shown to the operator" 1 (List.length pending);
  Alcotest.(check string) "with its label" "viewer one"
    Yojson.Safe.Util.(member "label" (List.hd pending) |> to_string);
  (match S.decide t ~code ~approve:true with Ok () -> () | Error _ -> Alcotest.fail "approve");
  let paired = frame c in
  Alcotest.(check bool) "approved" true (is_ok paired);
  let credential =
    Yojson.Safe.Util.
      {
        P.client_id = member "credential" paired |> member "client_id" |> to_string;
        secret = member "credential" paired |> member "secret" |> to_string;
      }
  in
  Alcotest.(check int) "a 256-bit secret" 43 (String.length credential.secret);
  let text = In_channel.with_open_bin w.store_path In_channel.input_all in
  Alcotest.(check bool) "the secret is not stored" false
    (try ignore (Str.search_forward (Str.regexp_string credential.secret) text 0); true with Not_found -> false);
  Alcotest.(check bool) "the state shows no secret" false
    (try ignore (Str.search_forward (Str.regexp_string credential.secret)
                   (Yojson.Safe.to_string (S.state_json t)) 0); true
     with Not_found -> false);
  Alcotest.(check bool) "a decided request is gone" true (S.decide t ~code ~approve:true = Error `Not_found);
  let code = pair c ~req:3 "viewer two" in
  (match S.decide t ~code ~approve:false with Ok () -> () | Error _ -> Alcotest.fail "refuse");
  check_code "refused" "pair_refused" (frame c);
  let code = pair c ~req:4 "viewer three" in
  advance w 119.;
  Alcotest.(check bool) "still waiting at 119 s" true (recv ~within:0.3 c = `Silent);
  advance w 2.;
  check_code "expired" "pair_expired" (frame c);
  Alcotest.(check bool) "an expired request cannot be approved" true
    (S.decide t ~code ~approve:true = Error `Not_found);
  (* the credential survives a restart of the server *)
  S.stop t;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential ());
  Alcotest.(check bool) "paired after a restart" true (member "paired" (frame c) = `Bool true);
  S.stop t

let pairing_bounds_and_disconnect () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ());
  ignore (frame c);
  let codes = List.init B.pending_pairings (fun i -> pair c ~req:(10 + i) "waiting") in
  Alcotest.(check int) "distinct codes" B.pending_pairings (List.length (List.sort_uniq compare codes));
  send c (request ~req:20 "pair.request" [ ("label", `String "one more") ]);
  check_code "a fifth waiting request" "limit" (frame c);
  List.iter (fun code -> ignore (S.decide t ~code ~approve:false)) codes;
  for _ = 1 to B.pending_pairings do check_code "refused" "pair_refused" (frame c) done;
  (* a pairing whose requester left is withdrawn *)
  let code = pair c ~req:30 "leaving" in
  c.close ();
  settle ();
  Alcotest.(check bool) "withdrawn with its connection" true
    (S.decide t ~code ~approve:true = Error `Not_found);
  Alcotest.(check int) "no client was stored" 0
    (List.length Yojson.Safe.Util.(member "clients" (S.state_json t) |> to_list));
  S.stop t

let shutting_down () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ());
  ignore (frame c);
  ignore (pair c ~req:2 "waiting");
  S.stop t;
  check_code "a waiting request ends" "shutting_down" (frame c);
  Alcotest.(check bool) "then the connection closes" true (closed c);
  Alcotest.(check bool) "the socket is gone" false (Sys.file_exists w.socket_path)

(* --------------------------------------------------------------- listing *)

let rows j = Yojson.Safe.Util.(member "sessions" j |> to_list)

let listing_and_incarnations () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]) ];
  w.live := live_of [ alpha; beta ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  ignore (frame c);
  send c (request ~req:2 "sessions.list" []);
  let j = frame c in
  Alcotest.(check int) "only the granted incarnation" 1 (List.length (rows j));
  let row = List.hd (rows j) in
  Alcotest.(check (list string)) "the closed row" [ "agent"; "created"; "name"; "rights" ]
    (List.sort compare (List.map fst (Yojson.Safe.Util.to_assoc row)));
  (* alpha restarts: the new incarnation is not granted *)
  w.live := live_of [ alpha_again; beta ];
  send c (request ~req:3 "sessions.list" []);
  Alcotest.(check int) "a new incarnation is not listed" 0 (List.length (rows (frame c)));
  let state = Yojson.Safe.to_string (S.state_json t) in
  Alcotest.(check bool) "the ended incarnation's grant is dropped" false
    (try ignore (Str.search_forward (Str.regexp_string "1764950400.25") state 0); true
     with Not_found -> false);
  Alcotest.(check bool) "granting a session that is not live is refused" true
    (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List ] = Error `Not_found);
  w.live := None;
  Alcotest.(check bool) "no grant without the host" true
    (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha_again [ P.List ] = Error `Unavailable);
  S.stop t

let unpair_and_grant_bounds () =
  with_world @@ fun w ->
  seed w [];
  let sessions = List.init (B.grants_per_client + 1) (fun i -> { P.name = Printf.sprintf "s%d" i; created = 10. +. float_of_int i }) in
  w.live := live_of sessions;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let id = Lx_vectors.credential.client_id in
  List.iteri
    (fun i s ->
      let r = S.set_grant t ~client_id:id s [ P.List ] in
      if i < B.grants_per_client then Alcotest.(check bool) "granted" true (r = Ok ())
      else Alcotest.(check bool) "the 65th grant" true (r = Error `Limit))
    sessions;
  let update expected_rights rights = S.set_grant ~expected_rights t ~client_id:id (List.hd sessions) rights in
  Alcotest.(check bool) "add input" true (update [ P.List ] [ P.List; P.Input ] = Ok ());
  Alcotest.(check bool) "stale removal cannot overwrite an intervening edit" true
    (update [ P.List ] [] = Error `Changed);
  Alcotest.(check bool) "compare as a set and preserve the current grant after a conflict" true
    (update [ P.Input; P.List ] [ P.List ] = Ok ());
  Alcotest.(check bool) "output needs list" true
    (S.set_grant t ~client_id:id (List.hd sessions) [ P.Output ] = Error `Output_without_list);
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  ignore (frame c);
  (match S.unpair t ~client_id:id with Ok () -> () | Error _ -> Alcotest.fail "unpair");
  Alcotest.(check bool) "the client's connections are closed" true (closed c);
  Alcotest.(check bool) "unknown afterwards" true (S.unpair t ~client_id:id = Error `Not_found);
  S.stop t

(* A revocation is written before it is acknowledged: it holds after a
   restart. *)
let revocations_persist () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]); (beta, [ P.List ]) ];
  let id = Lx_vectors.credential.client_id in
  let listed () =
    Eio.Switch.run @@ fun sw ->
    let t = start ~sw w in
    let c = connect ~sw w in
    send c (hello ~credential:Lx_vectors.credential ());
    let j = frame c in
    let names =
      if not (is_ok j) then None
      else begin
        send c (request ~req:2 "sessions.list" []);
        Some (List.map (fun r -> Yojson.Safe.Util.(member "name" r |> to_string)) (rows (frame c)))
      end
    in
    S.stop t;
    names
  in
  Alcotest.(check (option (list string))) "both granted" (Some [ "alpha"; "beta" ]) (listed ());
  (Eio.Switch.run @@ fun sw ->
   let t = start ~sw w in
   Alcotest.(check bool) "grant removed" true (S.set_grant t ~client_id:id alpha [] = Ok ());
   S.stop t);
  Alcotest.(check (option (list string))) "the removed grant stays removed" (Some [ "beta" ]) (listed ());
  (Eio.Switch.run @@ fun sw ->
   let t = start ~sw w in
   Alcotest.(check bool) "unpaired" true (S.unpair t ~client_id:id = Ok ());
   S.stop t);
  Alcotest.(check (option (list string))) "the unpaired client stays unpaired" None (listed ())

(* A store that cannot be read safely gives no authorisation. *)
let unsafe_store_fails_closed () =
  List.iter
    (fun (what, spoil) ->
      with_world @@ fun w ->
      seed w [ (alpha, [ P.List ]) ];
      spoil w.store_path;
      Eio.Switch.run @@ fun sw ->
      let t = start ~sw w in
      let c = connect ~sw w in
      send c (hello ~credential:Lx_vectors.credential ());
      check_code (what ^ ": no authorisation") "unauthenticated" (frame c);
      Alcotest.(check bool) (what ^ ": set aside") true (Sys.file_exists (w.store_path ^ ".rejected"));
      Alcotest.(check bool) (what ^ ": logged") true
        (List.exists (fun l -> String.starts_with ~prefix:"local extension: starting with no paired client" l) !(w.logs));
      S.stop t)
    [
      ("readable by others", fun p -> Unix.chmod p 0o644);
      ("damaged", fun p -> Out_channel.with_open_bin p (fun oc -> output_string oc "{\"version\":1,"));
      ("a symbolic link", fun p ->
         let target = p ^ ".target" in
         Unix.rename p target;
         Unix.symlink target p);
    ]

(* ---------------------------------------------------- owner's sign-in *)

let logout_all_revokes () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  ignore (frame c);
  let u = connect ~sw w in
  send u (hello ());
  ignore (frame u);
  ignore (pair u ~req:2 "waiting");
  (* a logout of every device moves the cookie generation *)
  w.binding := "binding-1";
  advance w 1.;
  Alcotest.(check bool) "paired connections closed" true (closed c);
  check_code "a waiting pairing refused" "pair_refused" (frame u);
  let d = connect ~sw w in
  send d (hello ~credential:Lx_vectors.credential ());
  check_code "the credential is gone" "unauthenticated" (frame d);
  S.stop t;
  (* and a stopped server forgets them at its next start *)
  seed w [];
  w.binding := "binding-2";
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let d = connect ~sw w in
  send d (hello ~credential:Lx_vectors.credential ());
  check_code "forgotten at start" "unauthenticated" (frame d);
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s -> Alcotest.(check int) "and on disk" 0 (List.length s.clients)
  | Error m -> Alcotest.fail m);
  S.stop t

(* A read of the sign-in that fails (EMFILE, EINTR, a permission) is not a
   logout: nothing is forgotten, credentials wait, and the next read that
   succeeds decides. *)
let unreadable_binding_keeps_clients () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  ignore (frame c);
  w.binding_fails := true;
  advance w 1.;
  advance w 1.;
  send c (request ~req:2 "sessions.list" []);
  Alcotest.(check int) "the paired connection stays" 1 (List.length (rows (frame c)));
  let d = connect ~sw w in
  send d (hello ~credential:Lx_vectors.credential ());
  check_code "a credential waits" "unavailable" (frame d);
  let u = connect ~sw w in
  send u (hello ());
  ignore (frame u);
  send u (request ~req:2 "pair.request" [ ("label", `String "x") ]);
  check_code "a pairing waits" "unavailable" (frame u);
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s -> Alcotest.(check int) "the store is kept" 1 (List.length s.clients)
  | Error m -> Alcotest.fail m);
  w.binding_fails := false;
  advance w 1.;
  let e = connect ~sw w in
  send e (hello ~credential:Lx_vectors.credential ());
  Alcotest.(check bool) "readable again: accepted" true (is_ok (frame e));
  (* the sign-in moved while it could not be read: the next read forgets *)
  w.binding_fails := true;
  advance w 1.;
  w.binding := "binding-1";
  advance w 1.;
  Alcotest.(check bool) "not while unreadable" true (recv ~within:0.3 c = `Silent);
  w.binding_fails := false;
  advance w 1.;
  Alcotest.(check bool) "then forgotten" true (closed c);
  S.stop t;
  (* at start: an unreadable sign-in keeps a store of another binding *)
  seed w [ (alpha, [ P.List ]) ];
  w.binding := "binding-2";
  w.binding_fails := true;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let d = connect ~sw w in
  send d (hello ~credential:Lx_vectors.credential ());
  check_code "waits at start" "unavailable" (frame d);
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s -> Alcotest.(check int) "not forgotten at start" 1 (List.length s.clients)
  | Error m -> Alcotest.fail m);
  w.binding_fails := false;
  advance w 1.;
  let e = connect ~sw w in
  send e (hello ~credential:Lx_vectors.credential ());
  check_code "forgotten once read" "unauthenticated" (frame e);
  S.stop t

(* An approval whose requester is gone, even before the server noticed it,
   stores no client. *)
let approval_of_a_gone_requester () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (hello ());
  ignore (frame c);
  let code = pair c ~req:2 "leaving" in
  (* closed, then approved with no yield in between: the server has not
     seen the end of the connection *)
  c.close ();
  Alcotest.(check bool) "answered gone" true (S.decide t ~code ~approve:true = Error `Gone);
  Alcotest.(check int) "no client shown" 0
    (List.length Yojson.Safe.Util.(member "clients" (S.state_json t) |> to_list));
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s -> Alcotest.(check int) "none on disk" 0 (List.length s.clients)
  | Error m -> Alcotest.fail m);
  S.stop t

(* ---------------------------------------------------------------- bounds *)

let line_and_connection_bounds () =
  with_world @@ fun w ->
  seed w [];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  send c (request "ping" [ ("pad", `String (String.make B.request_line_bytes 'a')) ]);
  check_code "a line over 16 KiB" "bad_request" (frame c);
  (* four connections not yet paired, at most *)
  let more = List.init (B.connections_unpaired - 1) (fun _ -> connect ~sw w) in
  List.iter (fun d -> send d (request "ping" []); ignore (frame d)) more;
  let fifth = connect ~sw w in
  check_code "a fifth unpaired connection" "limit" (frame fifth);
  Alcotest.(check bool) "closed" true (closed fifth);
  (* four per client *)
  List.iter (fun d -> send d (hello ~req:2 ~credential:Lx_vectors.credential ()); ignore (frame d)) (c :: more);
  let sixth = connect ~sw w in
  send sixth (hello ~credential:Lx_vectors.credential ());
  check_code "a fifth connection of one client" "limit" (frame sixth);
  Alcotest.(check int) "five connections served" 5 (S.connections t);
  S.stop t

let credential_of i = { P.client_id = Printf.sprintf "lx-client-%d" i; secret = String.make 43 (Char.chr (65 + i)) }

let total_connections () =
  with_world @@ fun w ->
  let clients = List.init 4 credential_of in
  let store =
    {
      Lx_store.binding = !(w.binding);
      clients =
        List.map
          (fun (c : P.credential) ->
            { Lx_store.client_id = c.client_id; label = "x"; secret_hash = Lx_store.hash_secret c.secret;
              paired_at = 1.; grants = [] })
          clients;
    }
  in
  (match Lx_store.save ~path:w.store_path store with Ok () -> () | Error m -> Alcotest.fail m);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  List.iter
    (fun credential ->
      for _ = 1 to B.connections_per_client do
        let c = connect ~sw w in
        send c (hello ~credential ());
        Alcotest.(check bool) "paired" true (is_ok (frame c))
      done)
    clients;
  Alcotest.(check int) "16 connections" B.connections_total (S.connections t);
  let extra = connect ~sw w in
  check_code "a 17th connection" "limit" (frame extra);
  Alcotest.(check bool) "closed" true (closed extra);
  S.stop t

let hello_timeout () =
  with_world @@ fun w ->
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  settle ();
  advance w 4.9;
  Alcotest.(check bool) "open at 4.9 s" true (recv ~within:0.3 c = `Silent);
  advance w 0.2;
  check_code "no hello within 5 s" "timeout" (frame c);
  Alcotest.(check bool) "closed" true (closed c);
  S.stop t


(* --------------------------------------------------------------- streams *)

(* The host double's side: bytes, exit or a close for every observer of an
   incarnation. *)
let host_event w session event =
  List.iter
    (fun o -> if o.of_session = session then Eio.Stream.add o.events event)
    !(w.observers)

let emit w session data = host_event w session (`Data data)
let observing w session = List.length (List.filter (fun o -> o.of_session = session) !(w.observers))

let session_json (s : P.session) = `Assoc [ ("name", `String s.name); ("created", `Float s.created) ]
let observed_of t = Yojson.Safe.to_string (member "observed" (S.state_json t))

let output_open c ~req ?(replay = "none") session =
  send c (request ~req "output.open" [ ("session", session_json session); ("replay", `String replay) ])

let paired ~sw w =
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  Alcotest.(check bool) "paired" true (is_ok (frame c));
  c

type chunk = { seq : int; replay : bool; data : string }

(* The frames of stream [req] up to its final frame. A frame of another
   request fails the test unless [others] collects it. *)
let collect ?(within = 5.0) ?others c ~req =
  let rec go acc =
    match recv ~within c with
    | `Frame j when member "req" j = `Int req -> (
        match member "event" j with
        | `String "output.data" ->
            let data =
              Base64.decode_exn Yojson.Safe.Util.(member "data" j |> to_string)
            in
            go
              ({
                 seq = Yojson.Safe.Util.(member "seq" j |> to_int);
                 replay = member "replay" j = `Bool true;
                 data;
               }
              :: acc)
        | _ -> (List.rev acc, `Final j))
    | `Frame j -> (
        match others with
        | Some list ->
            list := j :: !list;
            go acc
        | None -> Alcotest.failf "a frame of another request: %s" (Yojson.Safe.to_string j))
    | `Eof -> (List.rev acc, `Eof)
    | `Silent -> Alcotest.failf "stream %d: no frame within %.1f s" req within
    | `Too_long -> Alcotest.fail "a frame over the bound"
  in
  go []

let final_of = function
  | `Final j -> j
  | `Eof -> Alcotest.fail "the connection closed before the final frame"

(* seq from 0 without a gap, replay chunks first, each at most 32 KiB. *)
let check_order what chunks =
  List.iteri
    (fun i ch ->
      if ch.seq <> i then Alcotest.failf "%s: seq %d at position %d" what ch.seq i;
      if String.length ch.data = 0 || String.length ch.data > B.chunk_bytes then
        Alcotest.failf "%s: a chunk of %d bytes" what (String.length ch.data))
    chunks;
  let rec replay_first seen_live = function
    | [] -> ()
    | ch :: rest ->
        if ch.replay && seen_live then Alcotest.failf "%s: a replay chunk after live output" what;
        replay_first (seen_live || not ch.replay) rest
  in
  replay_first false chunks

let bytes_of chunks = String.concat "" (List.map (fun ch -> ch.data) chunks)

let contains text needle =
  try
    ignore (Str.search_forward (Str.regexp_string needle) text 0);
    true
  with Not_found -> false

let full = [ P.List; P.Output; P.Replay ]
let id = Lx_vectors.credential.P.client_id

let stream_order_and_cancel () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  w.history := (fun _ -> "$ make\r\n");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  emit w alpha "ok\r\n";
  let first = frame c and second = frame c in
  Alcotest.(check bool) "the replay first" true (member "replay" first = `Bool true && member "seq" first = `Int 0);
  Alcotest.(check bool) "then live output" true (member "replay" second = `Bool false && member "seq" second = `Int 1);
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  let final = frame c and answer = frame c in
  Alcotest.(check string) "the stream ends first, cancelled" {|{"v":1,"req":2,"ok":true,"reason":"cancelled"}|}
    (Yojson.Safe.to_string final);
  Alcotest.(check string) "then cancel is answered" {|{"v":1,"req":3,"ok":true}|} (Yojson.Safe.to_string answer);
  settle ();
  Alcotest.(check int) "the host's observer is released" 0 (observing w alpha);
  (* without a snapshot, nothing of the history *)
  output_open c ~req:4 alpha;
  settle ();
  emit w alpha "live";
  let first = frame c in
  Alcotest.(check bool) "live only" true
    (member "replay" first = `Bool false && Base64.decode_exn Yojson.Safe.Util.(member "data" first |> to_string) = "live");
  send c (request ~req:5 "cancel" [ ("target", `Int 99) ]);
  Alcotest.(check string) "a cancel of no stream is answered at once" {|{"v":1,"req":5,"ok":true}|}
    (Yojson.Safe.to_string (frame c));
  S.stop t

(* The history needs [replay], at the request and again once the host
   answered. *)
let no_replay_without_the_right () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]) ];
  w.history := (fun _ -> "secret history");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  check_code "forbidden at the request" "forbidden" (frame c);
  Alcotest.(check int) "the host was not asked" 0 !(w.observed);
  (* granted at the request, withdrawn while the host answers *)
  (match S.set_grant t ~client_id:id alpha full with Ok () -> () | Error _ -> Alcotest.fail "grant");
  w.on_observe :=
    (fun () ->
      w.on_observe := ignore;
      ignore (S.set_grant t ~client_id:id alpha [ P.List; P.Output ]));
  output_open c ~req:3 ~replay:"snapshot" alpha;
  let j = frame c in
  check_code "forbidden at admission" "forbidden" j;
  Alcotest.(check string) "the replay message" "replay is not granted for this session"
    Yojson.Safe.Util.(member "error" j |> member "message" |> to_string);
  settle ();
  Alcotest.(check int) "the host's observer is released" 0 (observing w alpha);
  (* the output right withdrawn while the host answers *)
  w.on_observe :=
    (fun () ->
      w.on_observe := ignore;
      ignore (S.set_grant t ~client_id:id alpha [ P.List ]));
  output_open c ~req:4 alpha;
  check_code "output withdrawn meanwhile" "forbidden" (frame c);
  S.stop t

(* A replay larger than a stream's queue (1 MiB) reaches a reading client
   whole, in chunks of at most 32 KiB, before live output. *)
let large_replay_whole () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  let history = String.init (1536 * 1024 + 7) (fun i -> Char.chr (97 + (i * 7 mod 26))) in
  w.history := (fun _ -> history);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  emit w alpha "after";
  host_event w alpha `Exit;
  let chunks, final = collect c ~req:2 in
  check_order "large replay" chunks;
  let replayed = bytes_of (List.filter (fun ch -> ch.replay) chunks) in
  Alcotest.(check int) "the whole history" (String.length history) (String.length replayed);
  Alcotest.(check bool) "byte for byte" true (replayed = history);
  Alcotest.(check string) "then live output" "after" (bytes_of (List.filter (fun ch -> not ch.replay) chunks));
  Alcotest.(check string) "then ended" {|{"v":1,"req":2,"ok":true,"reason":"ended"}|}
    (Yojson.Safe.to_string (final_of final));
  S.stop t

let flood w session ~total ~piece =
  let sent = ref 0 in
  while !sent < total do
    let n = min piece (total - !sent) in
    emit w session (String.make n 'f');
    sent := !sent + n;
    settle ()
  done

(* A revocation ends the stream before it is acknowledged: the output the
   server still held is dropped, and nothing written after it reaches the
   client, the marker included. [revoke] performs the revocation. *)
let revoked_mid_stream ~what ?(rights = [ P.List; P.Output ]) ?(expect_eof = false) revoke_it =
  with_world @@ fun w ->
  seed w [ (alpha, rights); (beta, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "before\r\n";
  let first = frame c in
  Alcotest.(check bool) (what ^ ": streaming") true (member "event" first = `String "output.data");
  Alcotest.(check bool) (what ^ ": observed while streaming") true (observed_of t <> "[]");
  (* the client stops reading: the kernel's buffers fill, the server queues *)
  let produced = 700 * 1024 in
  flood w alpha ~total:produced ~piece:(10 * 1024);
  revoke_it t w;
  Alcotest.(check string) (what ^ ": not observed once acknowledged") "[]" (observed_of t);
  (* acknowledged: anything the host writes from now on is never sent *)
  emit w alpha "AFTER-REVOKE";
  settle ();
  let chunks, final = collect c ~req:2 in
  let received = bytes_of chunks in
  Alcotest.(check bool) (what ^ ": the marker never arrives") false (contains received "AFTER-REVOKE");
  Alcotest.(check bool) (what ^ ": queued output was dropped") true (String.length received < produced);
  check_order what ({ seq = 0; replay = false; data = "before\r\n" } :: chunks);
  let final = final_of final in
  check_code (what ^ ": revoked") "revoked" final;
  Alcotest.(check string) (what ^ ": its message") "the grant for this session was revoked"
    Yojson.Safe.Util.(member "error" final |> member "message" |> to_string);
  if expect_eof then Alcotest.(check bool) (what ^ ": then the connection closes") true (closed c)
  else begin
    send c (request ~req:3 "sessions.list" []);
    let listed = frame c in
    Alcotest.(check bool) (what ^ ": no data frame after the final one") true (member "req" listed = `Int 3)
  end;
  settle ();
  Alcotest.(check int) (what ^ ": the host's observer is released") 0 (observing w alpha);
  S.stop t

let revocations_end_streams () =
  revoked_mid_stream ~what:"grant removed" (fun t _ ->
      Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [] = Ok ()));
  revoked_mid_stream ~what:"output removed" (fun t _ ->
      Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [ P.List ] = Ok ()));
  revoked_mid_stream ~what:"unpaired" ~expect_eof:true (fun t _ ->
      Alcotest.(check bool) "acknowledged" true (S.unpair t ~client_id:id = Ok ()));
  revoked_mid_stream ~what:"logout of every device" ~expect_eof:true (fun t w ->
      w.binding := "binding-after-logout";
      S.check_binding t)

(* Removing [replay] ends a stream that is still sending its history: the
   history not yet written is never sent. *)
let replay_withdrawn_mid_history () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  let history = String.make (900 * 1024) 'h' in
  w.history := (fun _ -> history);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [ P.List; P.Output ] = Ok ());
  let chunks, final = collect c ~req:2 in
  Alcotest.(check bool) "part of the history only" true (String.length (bytes_of chunks) < String.length history);
  check_code "revoked" "revoked" (final_of final);
  S.stop t

(* Removing [replay], then granting it again while the history still waits
   (in the server's queue, and in part still with the host, past the
   stream's bound): the stream ends at the removal, and the history is never
   completed. A stream that has sent its history goes on. *)
let replay_withdrawn_then_restored () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  let history = String.make (1536 * 1024) 'h' ^ "END-OF-HISTORY" in
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let done_ = paired ~sw w in
  w.history := (fun _ -> "short history");
  output_open done_ ~req:2 ~replay:"snapshot" alpha;
  let first = frame done_ in
  Alcotest.(check bool) "the short history is sent" true (member "replay" first = `Bool true);
  w.history := (fun _ -> history);
  let c = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  Alcotest.(check bool) "withdrawn" true (S.set_grant t ~client_id:id alpha [ P.List; P.Output ] = Ok ());
  Alcotest.(check bool) "granted again" true (S.set_grant t ~client_id:id alpha full = Ok ());
  let chunks, final = collect ~within:2. c ~req:2 in
  Alcotest.(check bool) "the history is never completed" false (contains (bytes_of chunks) "END-OF-HISTORY");
  check_code "revoked at the removal" "revoked" (final_of final);
  emit w alpha "live after";
  let live = frame done_ in
  Alcotest.(check string) "a stream past its history goes on" "live after"
    (Base64.decode_exn Yojson.Safe.Util.(member "data" live |> to_string));
  S.stop t

(* Removing [replay] while the history waits, then the incarnation leaves
   the list before the writer takes the next chunk: the retired stream does
   not send the rest of the history. *)
let replay_withdrawn_then_retired () =
  with_world @@ fun w ->
  seed w [ (alpha, full); (beta, [ P.List ]) ];
  let history = String.make (900 * 1024) 'h' ^ "END-OF-HISTORY" in
  w.history := (fun _ -> history);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w and other = paired ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  Alcotest.(check bool) "withdrawn" true (S.set_grant t ~client_id:id alpha [ P.List; P.Output ] = Ok ());
  w.live := live_of [ beta ];
  send other (request ~req:2 "sessions.list" []);
  Alcotest.(check int) "alpha left the list" 1 (List.length (rows (frame other)));
  host_event w alpha `Exit;
  let chunks, final = collect ~within:2. c ~req:2 in
  Alcotest.(check bool) "the history is never completed" false (contains (bytes_of chunks) "END-OF-HISTORY");
  check_code "revoked" "revoked" (final_of final);
  S.stop t

(* A logout of every device ends the streams of every paired client before
   it is acknowledged, even when the sign-in cannot be read at that moment:
   an owner decision does not depend on the read. *)
let logout_all_fails_closed () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "before";
  ignore (frame c);
  flood w alpha ~total:(700 * 1024) ~piece:(10 * 1024);
  w.binding_fails := true;
  S.logout_all t;
  emit w alpha "AFTER-LOGOUT";
  settle ();
  let chunks, final = collect c ~req:2 in
  Alcotest.(check bool) "the marker never arrives" false (contains (bytes_of chunks) "AFTER-LOGOUT");
  check_code "revoked" "revoked" (final_of final);
  Alcotest.(check bool) "then the connection closes" true (closed c);
  (match Lx_store.load ~path:w.store_path ~binding:"x" with
  | Ok s -> Alcotest.(check int) "forgotten on disk" 0 (List.length s.clients)
  | Error m -> Alcotest.fail m);
  w.binding_fails := false;
  advance w 1.;
  let d = connect ~sw w in
  send d (hello ~credential:Lx_vectors.credential ());
  check_code "the credential is gone" "unauthenticated" (frame d);
  S.stop t

(* A client that stops reading loses its stream with slow_consumer; the
   same client's other connection, reading, receives every byte; the host
   double is never held up (its queue is unbounded and read at once). *)
let slow_consumer_isolated () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  w.history := (fun _ -> "tick 1\r\n");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let slow = paired ~sw w and fast = paired ~sw w in
  output_open slow ~req:2 alpha;
  output_open fast ~req:2 alpha;
  settle ();
  Alcotest.(check int) "two observers" 2 (observing w alpha);
  let total = 2 * 1024 * 1024 in
  let got = ref (Error "not finished") in
  Eio.Fiber.both
    (fun () -> got := Ok (collect ~within:20. fast ~req:2))
    (fun () ->
      flood w alpha ~total ~piece:(64 * 1024);
      emit w alpha "end-of-flood";
      host_event w alpha `Exit);
  (match !got with
  | Ok (chunks, final) ->
      check_order "reading client" chunks;
      Alcotest.(check int) "every byte to the reading client" (total + 12) (String.length (bytes_of chunks));
      Alcotest.(check string) "and its end" {|{"v":1,"req":2,"ok":true,"reason":"ended"}|}
        (Yojson.Safe.to_string (final_of final))
  | Error m -> Alcotest.fail m);
  let chunks, final = collect slow ~req:2 in
  check_order "slow client" chunks;
  Alcotest.(check bool) "the slow client lost the rest" true (String.length (bytes_of chunks) < total);
  let final = final_of final in
  check_code "slow_consumer" "slow_consumer" final;
  Alcotest.(check string) "its message" "the stream was not read fast enough"
    Yojson.Safe.Util.(member "error" final |> member "message" |> to_string);
  S.stop t

(* The ways a stream ends from the host's side. *)
let host_endings () =
  let case what ~setup ~expect =
    with_world @@ fun w ->
    seed w [ (alpha, full) ];
    Eio.Switch.run @@ fun sw ->
    let t = start ~sw w in
    let c = paired ~sw w in
    output_open c ~req:2 alpha;
    settle ();
    emit w alpha (String.make (100 * 1024) 'p');
    setup w;
    let chunks, final = collect c ~req:2 in
    let final = final_of final in
    (match expect with
    | `Ended ->
        Alcotest.(check int) (what ^ ": pending output first") (100 * 1024) (String.length (bytes_of chunks));
        Alcotest.(check string) (what ^ ": ended") {|{"v":1,"req":2,"ok":true,"reason":"ended"}|}
          (Yojson.Safe.to_string final)
    | `Code code -> check_code what code final);
    settle ();
    Alcotest.(check int) (what ^ ": released") 0 (observing w alpha);
    S.stop t
  in
  case "exit" ~setup:(fun w -> host_event w alpha `Exit) ~expect:`Ended;
  case "a new incarnation" ~expect:`Ended ~setup:(fun w ->
      w.live := live_of [ alpha_again ];
      host_event w alpha `Closed);
  case "the host gone" ~expect:(`Code "unavailable") ~setup:(fun w ->
      w.live := None;
      host_event w alpha `Closed);
  case "cut by the host while live" ~expect:(`Code "slow_consumer") ~setup:(fun w -> host_event w alpha `Closed);
  (* refusals of the host *)
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  w.host_down := true;
  output_open c ~req:2 alpha;
  check_code "the host does not answer observe" "unavailable" (frame c);
  w.host_down := false;
  w.on_observe := (fun () -> w.on_observe := ignore);
  w.live := live_of [ alpha_again ];
  (match S.set_grant t ~client_id:id alpha_again [ P.List; P.Output ] with Ok () -> () | Error _ -> Alcotest.fail "grant");
  output_open c ~req:3 alpha;
  check_code "an incarnation that ended" "not_found" (frame c);
  S.stop t

(* An incarnation that leaves the list while its stream drains: its grant is
   retired, and the stream still ends with ended, its output delivered. *)
let retired_while_draining () =
  with_world @@ fun w ->
  seed w [ (alpha, full); (beta, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w and other = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  flood w alpha ~total:(400 * 1024) ~piece:(16 * 1024);
  w.live := live_of [ beta ];
  send other (request ~req:2 "sessions.list" []);
  Alcotest.(check int) "alpha left the list" 1 (List.length (rows (frame other)));
  Alcotest.(check string) "a retired incarnation is not observed" "[]" (observed_of t);
  host_event w alpha `Exit;
  let chunks, final = collect c ~req:2 in
  Alcotest.(check int) "every byte" (400 * 1024) (String.length (bytes_of chunks));
  Alcotest.(check string) "ended, not revoked" {|{"v":1,"req":2,"ok":true,"reason":"ended"}|}
    (Yojson.Safe.to_string (final_of final));
  S.stop t

(* A revocation also ends a stream whose incarnation was already retired:
   no data frame begins after its acknowledgement, live or retired. *)
let retired_then_revoked () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]); (beta, [ P.List ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w and other = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  let produced = 700 * 1024 in
  flood w alpha ~total:produced ~piece:(10 * 1024);
  w.live := live_of [ beta ];
  send other (request ~req:2 "sessions.list" []);
  Alcotest.(check int) "alpha left the list" 1 (List.length (rows (frame other)));
  Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [] = Ok ());
  emit w alpha "AFTER-REVOKE";
  host_event w alpha `Exit;
  let chunks, final = collect c ~req:2 in
  let received = bytes_of chunks in
  Alcotest.(check bool) "the marker never arrives" false (contains received "AFTER-REVOKE");
  Alcotest.(check bool) "queued output was dropped" true (String.length received < produced);
  check_code "revoked" "revoked" (final_of final);
  settle ();
  Alcotest.(check int) "released" 0 (observing w alpha);
  S.stop t

(* A stop while an ended stream still drains, the client reading: the stop
   returns, and the stream ends with shutting_down, its pending output
   dropped. The writer used to loop without yielding: the alarm turns that
   hang into a failure. *)
let without_hang what f =
  let previous =
    Sys.signal Sys.sigalrm
      (Sys.Signal_handle
         (fun _ ->
           Printf.eprintf "%s: no progress within 30 s\n%!" what;
           exit 2))
  in
  ignore (Unix.alarm 30);
  Fun.protect
    ~finally:(fun () ->
      ignore (Unix.alarm 0);
      Sys.set_signal Sys.sigalrm previous)
    f

let stop_while_ended_drains () =
  without_hang "stop while an ended stream drains" @@ fun () ->
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  let produced = 800 * 1024 in
  flood w alpha ~total:produced ~piece:(32 * 1024);
  host_event w alpha `Exit;
  settle ();
  let got = ref None in
  Eio.Fiber.both
    (fun () -> got := Some (collect ~within:10. c ~req:2))
    (fun () -> S.stop t);
  match !got with
  | None -> Alcotest.fail "no frames"
  | Some (chunks, final) ->
      check_order "stopped stream" chunks;
      Alcotest.(check bool) "pending output dropped" true (String.length (bytes_of chunks) < produced);
      check_code "shutting_down" "shutting_down" (final_of final);
      settle ();
      Alcotest.(check int) "released" 0 (observing w alpha)

(* A cancel of an ended stream that still drains: cancelled, the rest of its
   output dropped, then the cancel is answered. *)
let cancel_while_ended_drains () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  let produced = 800 * 1024 in
  flood w alpha ~total:produced ~piece:(32 * 1024);
  host_event w alpha `Exit;
  settle ();
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  settle ();
  let others = ref [] in
  let chunks, final = collect ~others c ~req:2 in
  check_order "cancelled stream" chunks;
  Alcotest.(check bool) "pending output dropped" true (String.length (bytes_of chunks) < produced);
  Alcotest.(check string) "cancelled" {|{"v":1,"req":2,"ok":true,"reason":"cancelled"}|}
    (Yojson.Safe.to_string (final_of final));
  let answer = match !others with [ j ] -> j | _ -> frame c in
  Alcotest.(check string) "then cancel is answered" {|{"v":1,"req":3,"ok":true}|} (Yojson.Safe.to_string answer);
  settle ();
  Alcotest.(check int) "released" 0 (observing w alpha);
  S.stop t

(* A host that delays its answer to [observe] until [release] is called;
   [stubborn]: the delay cannot be interrupted, the host answers whatever
   happens meanwhile. *)
let delay_host ?(stubborn = false) w =
  let released, release = Eio.Promise.create () in
  w.before_answer :=
    (fun () ->
      w.before_answer := ignore;
      if stubborn then Eio.Cancel.protect (fun () -> Eio.Promise.await released)
      else Eio.Promise.await released);
  fun () -> ignore (Eio.Promise.try_resolve release ())

let cancelled_2 = {|{"v":1,"req":2,"ok":true,"reason":"cancelled"}|}
let cancel_ok_3 = {|{"v":1,"req":3,"ok":true}|}

(* Nothing more arrives on the connection for a moment. *)
let quiet what c =
  match recv ~within:0.3 c with
  | `Silent -> ()
  | `Frame j -> Alcotest.failf "%s: an unexpected frame: %s" what (Yojson.Safe.to_string j)
  | `Eof -> Alcotest.failf "%s: the connection closed" what
  | `Too_long -> Alcotest.failf "%s: a frame over the bound" what

(* A cancel of an output.open still waiting for the host: the open ends
   with cancelled and no data frame, then the cancel is answered; the host's
   later answer changes nothing. *)
let cancel_while_opening () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  w.history := (fun _ -> "$ history\r\n");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  let release = delay_host w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  Alcotest.(check int) "the host is asked" 1 !(w.observed);
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  Alcotest.(check string) "the open ends, cancelled, with no data" cancelled_2 (Yojson.Safe.to_string (frame c));
  Alcotest.(check string) "then cancel is answered" cancel_ok_3 (Yojson.Safe.to_string (frame c));
  release ();
  settle ();
  emit w alpha "late output\r\n";
  quiet "after the cancel" c;
  Alcotest.(check int) "no observer is held" 0 (observing w alpha);
  Alcotest.(check string) "nothing observed" "[]" (observed_of t);
  (* the open ended: a cancel naming it again is answered at once *)
  send c (request ~req:4 "cancel" [ ("target", `Int 2) ]);
  Alcotest.(check string) "an ended target is answered at once" {|{"v":1,"req":4,"ok":true}|}
    (Yojson.Safe.to_string (frame c));
  (* the same req opens a new stream *)
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "fresh";
  let first = frame c in
  Alcotest.(check bool) "a later open of the same req streams" true
    (member "req" first = `Int 2 && member "event" first = `String "output.data");
  S.stop t

(* The host answers after the cancel, with an observation or a refusal: the
   open still ends with cancelled, the observation is closed before the
   cancel is answered, and no data frame is written. *)
let cancel_before_a_late_host_answer ~refuse () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  w.history := (fun _ -> "$ history\r\n");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  let release = delay_host ~stubborn:true w in
  (* a failure releases the host: its wait is not interruptible *)
  Fun.protect ~finally:release @@ fun () ->
  output_open c ~req:2 ~replay:"snapshot" alpha;
  settle ();
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  settle ();
  quiet "while the host has not answered" c;
  if refuse then w.host_down := true;
  let observers = ref [] in
  w.on_observe := (fun () -> observers := !(w.observers));
  release ();
  Alcotest.(check string) "the open ends, cancelled, with no data" cancelled_2 (Yojson.Safe.to_string (frame c));
  Alcotest.(check string) "then cancel is answered" cancel_ok_3 (Yojson.Safe.to_string (frame c));
  Alcotest.(check int) "no observer is held" 0 (observing w alpha);
  Alcotest.(check bool) "the host's observation is closed" true (List.for_all (fun o -> o.released) !observers);
  Alcotest.(check int) "the host answered with an observation unless it refused" (if refuse then 0 else 1)
    (List.length !observers);
  emit w alpha "late output\r\n";
  quiet "after the cancel" c;
  S.stop t

(* The host refuses an output.open while another stream of the connection
   holds the writer (its client does not read); a cancel of that open comes
   while the refusal waits for the writer: the open ends with cancelled, not
   with the refusal, and the cancel is answered after it. *)
(* The next [n] frames of other requests than [req], whose frames are
   skipped. *)
let frames_besides ~req c n =
  let rec go acc =
    match recv c with
    | `Frame j when member "req" j = `Int req -> go acc
    | `Frame j ->
        let acc = Yojson.Safe.to_string j :: acc in
        if List.length acc = n then List.rev acc else go acc
    | `Eof -> Alcotest.fail "the server closed the connection"
    | `Silent -> Alcotest.fail "no answer within 5 s"
    | `Too_long -> Alcotest.fail "an answer over the bound"
  in
  go []

(* Read every line to the end of the connection, [delay] of real time after
   each data frame; a line cut by the close fails the test. The frames that
   are not data frames are returned. *)
let read_whole ~delay w c =
  let others = ref [] in
  let rec go () =
    match recv ~within:10. c with
    | `Frame j when member "event" j = `String "output.data" ->
        if delay > 0. then Eio.Time.sleep w.real delay;
        go ()
    | `Frame j ->
        others := j :: !others;
        go ()
    | `Eof -> ()
    | `Silent -> Alcotest.fail "the connection stays open after the stop"
    | `Too_long -> Alcotest.fail "a frame over the bound"
    | exception Yojson.Json_error m -> Alcotest.failf "a line cut by the stop: %s" m
  in
  go ();
  List.rev !others

(* The cancellation reply can overtake queued data from stream 2. Keep
   reading during shutdown: the drain deadline uses the frozen test clock,
   and a small socket buffer cannot hold the remaining frames. *)
let stop_with_reader w t c =
  Eio.Fiber.both
    (fun () -> S.stop t)
    (fun () ->
      match read_whole ~delay:0. w c with
      | [ final ] ->
          Alcotest.(check bool) "only the flooded stream remains" true (member "req" final = `Int 2);
          check_code "flooded stream ends" "shutting_down" final
      | frames -> Alcotest.failf "expected one shutdown frame, got %d" (List.length frames))

let cancel_while_a_refusal_waits_for_the_writer () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  (* the client reads nothing: the stream's writer blocks, holding the lock *)
  flood w alpha ~total:(600 * 1024) ~piece:(32 * 1024);
  w.host_down := true;
  output_open c ~req:5 alpha;
  settle ();
  Alcotest.(check int) "the host was asked" 2 !(w.observed);
  send c (request ~req:6 "cancel" [ ("target", `Int 5) ]);
  Eio.Time.sleep w.real 0.3;
  settle ();
  (* the client reads: the stream's frames, then the open's end, then the
     cancel's answer *)
  Alcotest.(check (list string)) "cancelled, then the cancel's answer"
    [ {|{"v":1,"req":5,"ok":true,"reason":"cancelled"}|}; {|{"v":1,"req":6,"ok":true}|} ]
    (frames_besides ~req:2 c 2);
  stop_with_reader w t c

(* The same for a stream whose host ended it while its final frame waits
   for the writer: a cancel then replaces that ending, and the stream ends
   with cancelled before the cancel is answered. *)
let cancel_while_an_ended_final_waits_for_the_writer () =
  with_world @@ fun w ->
  seed w [ (alpha, full); (beta, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  output_open c ~req:3 beta;
  settle ();
  flood w alpha ~total:(600 * 1024) ~piece:(32 * 1024);
  host_event w beta `Exit;
  settle ();
  send c (request ~req:4 "cancel" [ ("target", `Int 3) ]);
  Eio.Time.sleep w.real 0.3;
  settle ();
  Alcotest.(check (list string)) "cancelled, then the cancel's answer"
    [ {|{"v":1,"req":3,"ok":true,"reason":"cancelled"}|}; {|{"v":1,"req":4,"ok":true}|} ]
    (frames_besides ~req:2 c 2);
  stop_with_reader w t c

(* ------------------------------------------------------ output.admitted *)

let data_frame j = member "event" j = `String "output.data"
let data_of j = Base64.decode_exn Yojson.Safe.Util.(member "data" j |> to_string)

let admitting ?(features = `List [ `String "output.admitted"; `String "later.feature" ]) ~sw w =
  let c = connect ~sw w in
  let hello =
    match hello ~credential:Lx_vectors.credential () with
    | `Assoc fields -> `Assoc (fields @ [ ("features", features) ])
    | j -> j
  in
  send c hello;
  let answer = frame c in
  (c, answer)

let admitted_frame req ?(replay = false) (s : P.session) =
  Yojson.Safe.to_string
    (P.encode_event (Some (`Int req)) (P.Output_admitted { session = s; replay }))

(* The hello reply names the features enabled, only to a hello that named
   some; a connection without the feature never receives output.admitted. *)
let admitted_negotiated () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c, answer = admitting ~sw w in
  Alcotest.(check string) "the known feature, the unknown one ignored"
    {|{"v":1,"req":1,"ok":true,"version":1,"paired":true,"features":["output.admitted"]}|}
    (Yojson.Safe.to_string answer);
  c.close ();
  let c, answer = admitting ~features:(`List []) ~sw w in
  Alcotest.(check string) "an empty list is answered with an empty list"
    {|{"v":1,"req":1,"ok":true,"version":1,"paired":true,"features":[]}|} (Yojson.Safe.to_string answer);
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "x";
  Alcotest.(check bool) "without the feature, data comes first" true (data_frame (frame c));
  c.close ();
  let c = connect ~sw w in
  send c (hello ~credential:Lx_vectors.credential ());
  Alcotest.(check string) "a hello without features: the reply has none"
    {|{"v":1,"req":1,"ok":true,"version":1,"paired":true}|} (Yojson.Safe.to_string (frame c));
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "y";
  Alcotest.(check bool) "nor for a client that never asked" true (data_frame (frame c));
  S.stop t

(* A silent terminal: the admission is still visible, then nothing until the
   cancel. *)
let admitted_silent_terminal () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c, _ = admitting ~sw w in
  output_open c ~req:2 alpha;
  Alcotest.(check string) "admitted, before any output" (admitted_frame 2 alpha)
    (Yojson.Safe.to_string (frame c));
  quiet "a silent terminal" c;
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  Alcotest.(check string) "cancelled" cancelled_2 (Yojson.Safe.to_string (frame c));
  Alcotest.(check string) "then the cancel's answer" cancel_ok_3 (Yojson.Safe.to_string (frame c));
  S.stop t

(* The replay right granted: admitted with replay true, the history after it;
   an incarnation that exits at once: admitted, its output, then ended. *)
let admitted_then_data () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  w.history := (fun _ -> "$ make\r\n");
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c, _ = admitting ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  Alcotest.(check string) "admitted with the history" (admitted_frame 2 ~replay:true alpha)
    (Yojson.Safe.to_string (frame c));
  let first = frame c in
  Alcotest.(check bool) "then the history" true (data_frame first && member "replay" first = `Bool true
                                                && member "seq" first = `Int 0);
  c.close ();
  let c, _ = admitting ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "bye";
  host_event w alpha `Exit;
  settle ();
  Alcotest.(check string) "admitted first" (admitted_frame 2 alpha) (Yojson.Safe.to_string (frame c));
  let data = frame c in
  Alcotest.(check bool) "its output" true (data_frame data && data_of data = "bye");
  Alcotest.(check string) "then ended" {|{"v":1,"req":2,"ok":true,"reason":"ended"}|}
    (Yojson.Safe.to_string (frame c));
  S.stop t

(* Refusals keep their error frames and are never admitted: at the request
   (replay denied, not found) and at admission (output withdrawn while the
   host answers). *)
let refused_never_admitted () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c, _ = admitting ~sw w in
  output_open c ~req:2 ~replay:"snapshot" alpha;
  Alcotest.(check string) "replay denied"
    {|{"v":1,"req":2,"ok":false,"error":{"code":"forbidden","message":"replay is not granted for this session"}}|}
    (Yojson.Safe.to_string (frame c));
  output_open c ~req:3 beta;
  check_code "not found" "not_found" (frame c);
  w.on_observe :=
    (fun () ->
      w.on_observe := ignore;
      ignore (S.set_grant t ~client_id:id alpha [ P.List ]));
  output_open c ~req:4 alpha;
  check_code "output withdrawn while the host answers" "forbidden" (frame c);
  quiet "after the refusals" c;
  Alcotest.(check int) "no observer is held" 0 (observing w alpha);
  S.stop t

(* A cancel, a revocation or a stop before admission ends the request
   without output.admitted. *)
let ended_before_admission () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c, _ = admitting ~sw w in
  let release = delay_host w in
  output_open c ~req:2 alpha;
  settle ();
  send c (request ~req:3 "cancel" [ ("target", `Int 2) ]);
  Alcotest.(check string) "cancelled, not admitted" cancelled_2 (Yojson.Safe.to_string (frame c));
  Alcotest.(check string) "then the cancel's answer" cancel_ok_3 (Yojson.Safe.to_string (frame c));
  release ();
  settle ();
  quiet "after the cancel" c;
  (* output revoked while the host answers: refused at admission *)
  let release = delay_host w in
  output_open c ~req:4 alpha;
  settle ();
  (match S.set_grant t ~client_id:id alpha [ P.List ] with Ok () -> () | Error _ -> Alcotest.fail "revoke");
  release ();
  check_code "revoked before admission: refused" "forbidden" (frame c);
  quiet "after the refusal" c;
  (* a stop while the host answers *)
  (match S.set_grant t ~client_id:id alpha [ P.List; P.Output ] with Ok () -> () | Error _ -> Alcotest.fail "grant");
  let release = delay_host w in
  output_open c ~req:5 alpha;
  settle ();
  Eio.Fiber.both
    (fun () -> S.stop t)
    (fun () ->
      settle ();
      release ();
      (* the stop closes the connection; never an admission *)
      match recv c with
      | `Eof -> ()
      | `Frame j -> check_code "a stop before admission" "shutting_down" j
      | `Silent | `Too_long -> Alcotest.fail "neither a final frame nor a close")

let disconnect_releases () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  output_open c ~req:3 ~replay:"snapshot" alpha;
  settle ();
  Alcotest.(check int) "two observers" 2 (observing w alpha);
  let observers = !(w.observers) in
  c.close ();
  settle ();
  Alcotest.(check int) "released with the connection" 0 (observing w alpha);
  Alcotest.(check bool) "closed on the host's side" true (List.for_all (fun o -> o.released) observers);
  Alcotest.(check int) "the connection is gone" 0 (S.connections t);
  S.stop t

let stop_ends_streams () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  emit w alpha "x";
  ignore (frame c);
  S.stop t;
  let chunks, final = collect c ~req:2 in
  Alcotest.(check int) "no more data" 0 (List.length chunks);
  check_code "shutting_down" "shutting_down" (final_of final);
  Alcotest.(check bool) "then closed" true (closed c);
  settle ();
  Alcotest.(check int) "released" 0 (observing w alpha)

(* A stop while the server is still writing output to a client that is
   behind: the stream's queue is dropped, the frame being written and the
   final frame are not. [stop_with_backlog] opens a stream, floods it while
   the client does not read, then stops the server while [client] runs. *)
let stop_with_backlog what client =
  without_hang what @@ fun () ->
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  flood w alpha ~total:(800 * 1024) ~piece:(32 * 1024);
  let stopped = ref false in
  Eio.Fiber.both
    (fun () ->
      S.stop t;
      stopped := true)
    (fun () -> client w c stopped);
  Alcotest.(check bool) "the stop returned" true !stopped;
  settle ();
  Alcotest.(check int) "released" 0 (observing w alpha);
  Alcotest.(check int) "no connection left" 0 (S.connections t)

let shutting_down_whole what = function
  | [ final ] -> check_code what "shutting_down" final
  | others ->
      Alcotest.failf "%s: one final frame was expected, got %d" what (List.length others)

(* A client that reads slowly, but reads: every line whole, then
   shutting_down, then the close. *)
let stop_slow_reader () =
  stop_with_backlog "stop with a slow reader" @@ fun w c _stopped ->
  shutting_down_whole "slow reader" (read_whole ~delay:0.005 w c)

(* A client that reads nothing for a while (less than the stop's bound),
   then reads: the same. *)
let stop_paused_reader () =
  stop_with_backlog "stop with a paused reader" @@ fun w c stopped ->
  Eio.Time.sleep w.real 0.3;
  Alcotest.(check bool) "the stop waits for the reader" false !stopped;
  shutting_down_whole "paused reader" (read_whole ~delay:0. w c)

(* A client that reads nothing until the stop's bound: its connection is
   closed then, without a final frame; its last line may be incomplete. *)
let stop_reader_paused_past_bound () =
  stop_with_backlog "stop with a reader paused past the bound" @@ fun w c stopped ->
  advance w (B.stop_drain_seconds -. 0.1);
  Alcotest.(check bool) "still waiting just before the bound" false !stopped;
  advance w 0.2;
  (* the close itself goes through the event loop: a little real time *)
  let rec wait n = if (not !stopped) && n > 0 then (Eio.Time.sleep w.real 0.01; wait (n - 1)) in
  wait 200;
  Alcotest.(check bool) "stopped at the bound" true !stopped;
  let rec drain () =
    match recv c with
    | `Frame j when is_ok j || member "error" j <> `Null ->
        Alcotest.fail "a final frame to a client that did not read"
    | `Frame _ -> drain ()
    | `Eof -> ()
    | `Silent -> Alcotest.fail "the connection stays open"
    | `Too_long -> Alcotest.fail "a frame over the bound"
    | exception Yojson.Json_error _ -> Alcotest.(check bool) "then the end" true (recv c = `Eof)
  in
  drain ()

let stream_bounds () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let a = paired ~sw w and b = paired ~sw w and c = paired ~sw w in
  for req = 1 to B.streams_per_connection do output_open a ~req:(10 + req) alpha done;
  settle ();
  output_open a ~req:20 alpha;
  check_code "a fifth stream on one connection" "limit" (frame a);
  output_open b ~req:11 alpha;
  settle ();
  output_open b ~req:11 alpha;
  check_code "a req already naming a stream" "bad_request" (frame b);
  for req = 12 to 14 do output_open b ~req alpha done;
  settle ();
  Alcotest.(check int) "eight streams" B.streams_per_client (observing w alpha);
  output_open c ~req:11 alpha;
  check_code "a ninth stream of one client" "limit" (frame c);
  S.stop t

(* A client that reads nothing for 10 s while output waits loses its
   connection: the writer does not stay blocked on it. *)
let writer_stall () =
  with_world @@ fun w ->
  seed w [ (alpha, full) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  output_open c ~req:2 alpha;
  settle ();
  flood w alpha ~total:(600 * 1024) ~piece:(32 * 1024);
  advance w 9.;
  Alcotest.(check int) "still served at 9 s" 1 (S.connections t);
  advance w 1.5;
  (* the cut may fall inside a line: the last one is then incomplete *)
  let rec drain () =
    match recv c with
    | `Frame j when is_ok j || member "error" j <> `Null -> Alcotest.fail "a final frame after the stall"
    | `Frame _ -> drain ()
    | `Eof -> ()
    | `Silent -> Alcotest.fail "the connection stays open"
    | `Too_long -> Alcotest.fail "a frame over the bound"
    | exception Yojson.Json_error _ -> Alcotest.(check bool) "then the end" true (recv c = `Eof)
  in
  drain ();
  settle ();
  Alcotest.(check int) "released" 0 (observing w alpha);
  S.stop t

(* ------------------------------------------------------------- vectors *)

(* ------------------------------------------------------- operator's view *)

let observed_is what t expected =
  let expected =
    `List
      (List.map
         (fun (s, n) -> `Assoc [ ("session", session_json s); ("clients", `Int n) ])
         expected)
  in
  Alcotest.(check string) what (Yojson.Safe.to_string expected)
    (Yojson.Safe.to_string (member "observed" (S.state_json t)))

(* [observed] counts distinct clients per incarnation while their streams
   read it: two connections of one client are one client, another client
   adds one, a cancelled or ended stream no longer counts. *)
let observed_counts () =
  with_world @@ fun w ->
  let second = credential_of 1 in
  let client (c : P.credential) label =
    {
      Lx_store.client_id = c.P.client_id;
      label;
      secret_hash = Lx_store.hash_secret c.P.secret;
      paired_at = 1.;
      grants =
        [ { Lx_store.session = alpha; rights = full }; { Lx_store.session = beta; rights = full } ];
    }
  in
  (match
     Lx_store.save ~path:w.store_path
       { Lx_store.binding = !(w.binding);
         clients = [ client Lx_vectors.credential "one"; client second "two" ] }
   with
  | Ok () -> ()
  | Error m -> Alcotest.fail m);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  observed_is "nothing read yet" t [];
  let a = paired ~sw w and b = paired ~sw w in
  let other = connect ~sw w in
  send other (hello ~credential:second ());
  Alcotest.(check bool) "second client paired" true (is_ok (frame other));
  output_open a ~req:2 alpha;
  output_open b ~req:2 alpha;
  settle ();
  observed_is "one client on two connections" t [ (alpha, 1) ];
  output_open other ~req:2 alpha;
  output_open other ~req:3 beta;
  settle ();
  observed_is "two clients on alpha, one on beta" t [ (alpha, 2); (beta, 1) ];
  send other (request ~req:4 "cancel" [ ("target", `Int 2) ]);
  ignore (frame other);
  ignore (frame other);
  observed_is "a cancelled stream no longer counts" t [ (alpha, 1); (beta, 1) ];
  host_event w beta `Exit;
  ignore (frame other);
  settle ();
  observed_is "an ended stream no longer counts" t [ (alpha, 1) ];
  a.close ();
  b.close ();
  settle ();
  observed_is "a disconnect releases" t [];
  S.stop t

(* A pairing request names the live incarnation the requester runs inside:
   the nearest ancestor that is the process of a live incarnation. *)
let pending_inside_session () =
  with_world @@ fun w ->
  w.live :=
    Some
      [
        { S.session = alpha; agent = Some "claude"; pid = Some 4242 };
        { S.session = beta; agent = None; pid = Some 5151 };
      ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let inside_of label =
    let c = connect ~sw w in
    send c (hello ());
    ignore (frame c);
    let code = pair c ~req:2 label in
    settle ();
    let p =
      List.find
        (fun p -> member "code" p = `String code)
        Yojson.Safe.Util.(member "pending" (S.state_json t) |> to_list)
    in
    ignore (S.decide t ~code ~approve:false);
    ignore (frame c);
    c.close ();
    member "session" p
  in
  w.ancestors := (fun _ -> [ 9001; 5151; 4242; 1 ]);
  Alcotest.(check string) "the nearest ancestor's incarnation"
    (Yojson.Safe.to_string (session_json beta)) (Yojson.Safe.to_string (inside_of "nested"));
  w.ancestors := (fun _ -> [ 9001; 77 ]);
  Alcotest.(check string) "outside every session" "null" (Yojson.Safe.to_string (inside_of "outside"));
  w.ancestors := (fun _ -> [ 4242 ]);
  w.live := None;
  Alcotest.(check string) "the host does not answer" "null" (Yojson.Safe.to_string (inside_of "no host"));
  S.stop t

(* The chain read from /proc starts at the process itself, then its parent. *)
let ancestors_of_this_process () =
  if Sys.file_exists "/proc/self/stat" then begin
    let chain = S.process_ancestors { S.uid = Unix.getuid (); pid = Unix.getpid () } in
    (match chain with
    | self :: parent :: _ ->
        Alcotest.(check int) "itself first" (Unix.getpid ()) self;
        Alcotest.(check int) "then its parent" (Unix.getppid ()) parent
    | _ -> if Unix.getppid () > 1 then Alcotest.fail "no parent read");
    Alcotest.(check bool) "never pid 1" false (List.mem 1 chain)
  end;
  Alcotest.(check (list int)) "an unknown process" [] (S.process_ancestors { S.uid = 0; pid = -1 })

(* Naming the requester's session asks the host, which takes a while: the
   bound of 4 waiting requests holds however many requests arrive meanwhile. *)
let pairing_bound_while_the_host_answers () =
  with_world @@ fun w ->
  w.ancestors := (fun _ -> [ 4242 ]);
  w.live_yields := true;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let greeted () =
    let c = connect ~sw w in
    send c (hello ());
    ignore (frame c);
    c
  in
  let first = greeted () in
  List.iter (fun req -> ignore (pair first ~req (Printf.sprintf "first %d" req))) [ 2; 3; 4 ];
  let racers = List.init 3 (fun _ -> greeted ()) in
  List.iteri
    (fun i c -> send c (request ~req:2 "pair.request" [ ("label", `String (Printf.sprintf "racer %d" i)) ]))
    racers;
  let answers = List.map frame racers in
  let waiting = List.filter (fun j -> member "event" j = `String "pair.pending") answers in
  Alcotest.(check int) "one more request waits" 1 (List.length waiting);
  List.iter
    (fun j -> if member "event" j <> `String "pair.pending" then check_code "the others" "limit" j)
    answers;
  Alcotest.(check int) "never more than 4 waiting" 4
    (List.length Yojson.Safe.Util.(member "pending" (S.state_json t) |> to_list));
  S.stop t

let setups =
  [
    ("hello-list", ([ alpha; beta ], [ (alpha, [ P.List; P.Output ]) ]));
    ("not-found-forbidden", ([ alpha; beta ], [ (alpha, [ P.List ]) ]));
    ("replay-not-granted", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("input-refused", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("malformed-fields", ([ alpha ], []));
    ("stream-cancel", ([ alpha ], [ (alpha, full) ]));
    ("revoke-mid-stream", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("slow-consumer", ([ alpha ], [ (alpha, full) ]));
    ("session-end", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("version-mismatch", ([], []));
    ("pairing", ([], []));
    ("restart-credential", ([ alpha_again ], [ (alpha, [ P.List; P.Output ]) ]));
    ("admitted-silent", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("admitted-refused", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("admitted-replay", ([ alpha ], [ (alpha, full) ]));
    ("admitted-cancel-first", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("write-refused", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("write-granted", ([ alpha ], [ (alpha, [ P.List; P.Input; P.Resize ]) ]));
    ("write-lease-held", ([ alpha ], [ (alpha, [ P.List; P.Input ]) ]));
    ("write-revoked", ([ alpha ], [ (alpha, [ P.List; P.Output; P.Input ]) ]));
  ]

(* Values the server makes up: the credential and the pairing code. *)
let normalise = function
  | `Assoc fields ->
      `Assoc
        (List.map
           (fun (k, v) ->
             match k with
             | "credential" -> (k, `String "<generated>")
             | "code" when List.mem_assoc "event" fields -> (k, `String "<generated>")
             | _ -> (k, v))
           fields)
  | j -> j

let is_data j = member "event" j = `String "output.data"
let decoded j = Base64.decode_exn Yojson.Safe.Util.(member "data" j |> to_string)

(* Output frames are produced by the host double from the examples
   themselves: a snapshot replays the data of the replay events that follow
   the request, and the host writes each live event's data when the example
   expects it. After the client "stops reading", the host writes more than
   1 MiB, and the data frames that reach the client before the final frame
   are skipped. *)
let replay_vector w json =
  let id = Yojson.Safe.Util.(member "id" json |> to_string) in
  let live, grants = List.assoc id setups in
  w.live := live_of live;
  seed w grants;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  let last_code = ref "" in
  let skipping = ref false in
  let release = ref ignore in
  let steps = Yojson.Safe.Util.(member "steps" json |> to_list) in
  let rec walk = function
    | [] -> ()
    | step :: rest ->
        (match Yojson.Safe.Util.(member "from" step |> to_string) with
        | "client" -> (
            match member "frame" step with
            | `Null ->
                (* stops reading while more than 1 MiB is pending *)
                skipping := true;
                flood w alpha ~total:(1536 * 1024) ~piece:(64 * 1024)
            | frame ->
                if member "op" frame = `String "output.open" && member "replay" frame = `String "snapshot"
                then begin
                  let req = member "req" frame in
                  let rec replayed = function
                    | s :: more ->
                        let f = member "frame" s in
                        if member "req" f = req && member "event" f = `String "output.admitted" then
                          replayed more
                        else if member "req" f = req && is_data f && member "replay" f = `Bool true then
                          decoded f ^ replayed more
                        else ""
                    | [] -> ""
                  in
                  let history = replayed rest in
                  w.history := fun _ -> history
                end;
                send c frame)
        | "server" ->
            let expected = member "frame" step in
            if is_data expected && member "replay" expected = `Bool false then begin
              settle ();
              emit w alpha (decoded expected)
            end;
            let rec next () =
              let got = frame c in
              if !skipping && is_data got && member "req" got = member "req" expected then next ()
              else got
            in
            let got = next () in
            if not (is_data expected) then skipping := false;
            (match member "event" got with
            | `String "pair.pending" -> last_code := Yojson.Safe.Util.(member "code" got |> to_string)
            | _ -> ());
            if normalise expected <> normalise got then
              Alcotest.failf "%s: expected %s, got %s" id
                (Yojson.Safe.to_string expected) (Yojson.Safe.to_string got)
        | "operator" -> (
            let action = Yojson.Safe.Util.(member "action" step |> to_string) in
            if String.starts_with ~prefix:"revoke" action then
              Alcotest.(check bool) (id ^ ": revoked") true
                (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [] = Ok ())
            else if action = "sets the rights of alpha for this client to list+output" then
              Alcotest.(check bool) (id ^ ": reduced") true
                (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Output ] = Ok ())
            else
              let approve = String.starts_with ~prefix:"approves" action in
              match S.decide t ~code:!last_code ~approve with
              | Ok () -> ()
              | Error _ -> Alcotest.failf "%s: %s" id action)
        | "host" ->
            let action = Yojson.Safe.Util.(member "action" step |> to_string) in
            if String.starts_with ~prefix:"120 s pass" action then advance w 120.
            else if action = "the PTY host stops answering" then release := delay_host w
            else if action = "the PTY host answers again" then begin
              settle ();
              !release ()
            end
            else if action = "alpha exits" then begin
              settle ();
              w.live := live_of [];
              host_event w alpha `Exit
            end
            else if action = "another writer holds alpha's input" then
              w.input_answer := `Refused "switch_input_fenced"
            else if action = "the other writer releases alpha's input" then w.input_answer := `Done
            else if action = "assert: alpha's terminal was resized" then
              Alcotest.(check bool) (id ^ ": resized") true (!(w.sized) <> [])
            else if String.starts_with ~prefix:"assert: alpha received the input lines: " action then begin
              let prefix = "assert: alpha received the input lines: " in
              let lines =
                String.sub action (String.length prefix) (String.length action - String.length prefix)
                |> Str.split (Str.regexp_string ", ")
              in
              Alcotest.(check (list string)) (id ^ ": typed") (List.map (fun l -> l ^ "\n") lines) (List.rev_map snd !(w.typed))
            end
            else if action = "assert: the PTY host received no input and no resize" then begin
              Alcotest.(check bool) (id ^ ": nothing typed") true (!(w.typed) = []);
              Alcotest.(check bool) (id ^ ": no size") true (!(w.sized) = [])
            end
        | other -> Alcotest.failf "%s: a step from %s" id other);
        walk rest
  in
  walk steps;
  S.stop t;
  remove w.store_path

(* ---------------------------------------------------------------- writers *)

let write_features = [ P.feature_input_send; P.feature_terminal_resize ]

let hello_writing ?(features = write_features) () =
  request "hello"
    [
      ("versions", `List [ `Int 1 ]);
      ("client", `String "test");
      ( "credential",
        `Assoc
          [
            ("client_id", `String Lx_vectors.credential.P.client_id);
            ("secret", `String Lx_vectors.credential.P.secret);
          ] );
      ("features", `List (List.map (fun f -> `String f) features));
    ]

let writing ~sw w =
  let c = connect ~sw w in
  send c (hello_writing ());
  let reply = frame c in
  Alcotest.(check bool) "paired" true (is_ok reply);
  Alcotest.(check bool) "the write features are enabled" true
    (member "features" reply = `List (List.map (fun f -> `String f) write_features));
  c

let session_json (s : P.session) = `Assoc [ ("name", `String s.name); ("created", `Float s.created) ]

let input_send c ~req session data =
  send c
    (request ~req "input.send"
       [ ("session", session_json session); ("data", `String (Base64.encode_string data)) ])

let resize c ~req session rows cols =
  send c
    (request ~req "terminal.resize"
       [ ("session", session_json session); ("rows", `Int rows); ("cols", `Int cols) ])

let projection_cannot_write () =
  with_world @@ fun w ->
  w.project_client_id := Some Lx_vectors.credential.P.client_id;
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  input_send c ~req:2 alpha "test";
  check_code "projection excludes input" "forbidden" (frame c);
  resize c ~req:3 alpha 24 80;
  check_code "projection excludes resize" "forbidden" (frame c);
  S.stop t

let typed w = List.rev_map snd !(w.typed)
let message_of j = Yojson.Safe.Util.(member "error" j |> member "message" |> to_string)

(* An answer to [req], in any order with the answers to other requests. *)
let answers c reqs =
  let rec go acc =
    if List.for_all (fun r -> List.mem_assoc r acc) reqs then acc
    else
      let f = frame c in
      match member "req" f with
      | `Int r -> go ((r, f) :: acc)
      | _ -> Alcotest.failf "a frame without req: %s" (Yojson.Safe.to_string f)
  in
  go []

(* Without the features, the operations are unknown, as before they existed,
   whatever their fields; a granted [input] is not shown in the list. *)
let write_operations_gated () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = paired ~sw w in
  input_send c ~req:2 alpha "ls\n";
  let f = frame c in
  check_code "unknown" "unknown_op" f;
  Alcotest.(check string) "the message of a server without it" {|unknown operation "input.send"|}
    (message_of f);
  send c
    (request ~req:3 "input.send"
       [ ("session", session_json alpha); ("data", `String (Base64.encode_string (String.make 9000 'x'))) ]);
  check_code "unknown, whatever its size" "unknown_op" (frame c);
  send c (request ~req:4 "terminal.resize" [ ("rows", `String "x") ]);
  check_code "unknown, whatever its fields" "unknown_op" (frame c);
  send c (request ~req:5 "sessions.list" []);
  let rights = Yojson.Safe.Util.(member "sessions" (frame c) |> to_list |> List.hd |> member "rights") in
  Alcotest.(check string) "rights it does not know are not shown" {|["list"]|} (Yojson.Safe.to_string rights);
  (* a feature named alone turns on its operation alone *)
  let one = connect ~sw w in
  send one (hello_writing ~features:[ P.feature_input_send ] ());
  ignore (frame one);
  resize one ~req:2 alpha 24 80;
  check_code "resize stays unknown" "unknown_op" (frame one);
  send one (request ~req:3 "sessions.list" []);
  let rights = Yojson.Safe.Util.(member "sessions" (frame one) |> to_list |> List.hd |> member "rights") in
  Alcotest.(check string) "input shown, resize not" {|["list","input"]|} (Yojson.Safe.to_string rights);
  Alcotest.(check (list string)) "nothing typed" [] (typed w);
  Alcotest.(check int) "no writer opened" 0 !(w.writers_opened);
  S.stop t

(* Each right is its own: output never gives input, list alone gives
   neither, and an incarnation the client may not list is not_found. *)
let write_rights () =
  with_world @@ fun w ->
  seed w [ (alpha, full); (beta, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  input_send c ~req:2 alpha "ls\n";
  let f = frame c in
  check_code "output and replay give no input" "forbidden" f;
  Alcotest.(check string) "message" "input is not granted for this session" (message_of f);
  resize c ~req:3 beta 30 100;
  let f = frame c in
  check_code "input gives no resize" "forbidden" f;
  Alcotest.(check string) "message" "resize is not granted for this session" (message_of f);
  input_send c ~req:4 Lx_vectors.absent "ls\n";
  check_code "absent" "not_found" (frame c);
  input_send c ~req:5 beta "echo typed\n";
  let f = frame c in
  Alcotest.(check bool) "written" true (is_ok f);
  Alcotest.(check string) "an empty answer" {|{"v":1,"req":5,"ok":true}|} (Yojson.Safe.to_string f);
  Alcotest.(check (list string)) "the host received it" [ "echo typed\n" ] (typed w);
  Alcotest.(check bool) "input needs list" true
    (S.set_grant t ~client_id:id alpha [ P.Input ] = Error `Input_without_list);
  Alcotest.(check bool) "resize needs list" true
    (S.set_grant t ~client_id:id alpha [ P.Resize ] = Error `Resize_without_list);
  Alcotest.(check bool) "list and resize, without output" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Resize ] = Ok ());
  resize c ~req:6 alpha 30 100;
  Alcotest.(check bool) "resized" true (is_ok (frame c));
  Alcotest.(check bool) "applied" true (!(w.sized) = [ (alpha, 30, 100) ]);
  w.size_owner := `Other;
  resize c ~req:7 alpha 40 120;
  let f = frame c in
  check_code "another client owns the size" "busy" f;
  Alcotest.(check string) "message" "another client owns the terminal size; nothing was applied"
    (message_of f);
  resize c ~req:8 alpha 1 100;
  check_code "rows out of bounds" "bad_request" (frame c);
  send c
    (request ~req:9 "input.send"
       [ ("session", session_json beta); ("data", `String (Base64.encode_string (String.make 8193 'x'))) ]);
  check_code "over 8 KiB" "limit" (frame c);
  send c (request ~req:10 "input.send" [ ("session", session_json beta); ("data", `String "not base64!") ]);
  check_code "not base64" "bad_request" (frame c);
  send c (request ~req:11 "input.send" [ ("session", session_json beta); ("data", `String "") ]);
  check_code "empty" "bad_request" (frame c);
  Alcotest.(check int) "one writer per incarnation" 2 !(w.writers_opened);
  S.stop t

(* A revocation while a frame is being written: the frame already begun
   completes and gets the host's answer; a request still waiting ends with
   [revoked] before the revocation is acknowledged, and its bytes never reach
   the host, even once the right is granted again. *)
let write_revoked_mid_write () =
  let scenario ?(after = fun _ _ -> ()) ?(stopping = false) ~what ~revoke ~expect () =
    with_world @@ fun w ->
    seed w [ (alpha, [ P.List; P.Input ]) ];
    Eio.Switch.run @@ fun sw ->
    let t = start ~sw w in
    let c = writing ~sw w in
    let hold, release = Eio.Promise.create () in
    let begun = ref false in
    w.during_write :=
      (fun () ->
        begun := true;
        Eio.Promise.await hold);
    input_send c ~req:2 alpha "first";
    input_send c ~req:3 alpha "second";
    input_send c ~req:4 alpha "third";
    let rec wait n = if (not !begun) && n > 0 then (settle (); wait (n - 1)) in
    wait 100;
    Alcotest.(check bool) (what ^ ": the first frame is begun") true !begun;
    (* the requests behind it reach the server and wait *)
    Eio.Time.sleep w.real 0.2;
    settle ();
    revoke ~sw t w;
    (* acknowledged: nothing more may begin *)
    w.during_write := ignore;
    let got =
      if stopping then (
        (* Stop must answer the queue while the host still holds request 2. *)
        let queued =
          Fun.protect ~finally:(fun () -> Eio.Promise.resolve release ())
            (fun () -> answers c [ 3; 4 ])
        in
        Alcotest.(check bool) "no early host reply" false (List.mem_assoc 2 queued);
        answers c [ 2 ] @ queued)
      else (
        Eio.Promise.resolve release ();
        answers c [ 2; 3; 4 ])
    in
    Alcotest.(check bool) (what ^ ": the begun frame is answered by the host") true
      (is_ok (List.assoc 2 got));
    check_code (what ^ ": waiting") expect (List.assoc 3 got);
    check_code (what ^ ": waiting") expect (List.assoc 4 got);
    Alcotest.(check (list string)) (what ^ ": the host received the begun frame only") [ "first" ] (typed w);
    after t c;
    S.stop t
  in
  scenario ~what:"input removed" ~expect:"revoked"
    ~revoke:(fun ~sw:_ t _ ->
      Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [ P.List ] = Ok ()))
    ~after:(fun t c ->
  input_send c ~req:5 alpha "after";
  check_code "after the revocation" "forbidden" (frame c);
  Alcotest.(check bool) "granted again" true (S.set_grant t ~client_id:id alpha [ P.List; P.Input ] = Ok ());
  input_send c ~req:6 alpha "regranted";
      Alcotest.(check bool) "a new request is written" true (is_ok (frame c)))
    ();
  scenario ~what:"grant removed" ~expect:"revoked"
    ~revoke:(fun ~sw:_ t _ ->
      Alcotest.(check bool) "acknowledged" true (S.set_grant t ~client_id:id alpha [] = Ok ()))
    ();
  scenario ~what:"unpaired" ~expect:"revoked"
    ~revoke:(fun ~sw:_ t _ -> Alcotest.(check bool) "acknowledged" true (S.unpair t ~client_id:id = Ok ()))
    ();
  scenario ~what:"logout of every device" ~expect:"revoked" ~revoke:(fun ~sw:_ t _ -> S.logout_all t) ();
  scenario ~stopping:true ~what:"stop" ~expect:"shutting_down" ~revoke:(fun ~sw t _ ->
      (* the stop waits for the answer of the frame begun: it runs beside *)
      Eio.Fiber.fork ~sw (fun () -> S.stop t))
    ()

(* Removing [resize] leaves [input] working, and the other way round: each
   right ends only its own requests. *)
let write_rights_independent () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Output; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  input_send c ~req:2 alpha "a";
  Alcotest.(check bool) "input" true (is_ok (frame c));
  Alcotest.(check bool) "resize removed" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Output; P.Input ] = Ok ());
  input_send c ~req:3 alpha "b";
  Alcotest.(check bool) "input goes on" true (is_ok (frame c));
  resize c ~req:4 alpha 24 80;
  check_code "resize ends" "forbidden" (frame c);
  Alcotest.(check bool) "input removed, output kept" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Output ] = Ok ());
  input_send c ~req:5 alpha "c";
  check_code "input ends" "forbidden" (frame c);
  settle ();
  Alcotest.(check int) "the writer is closed with its last right" 1 !(w.writers_closed);
  Alcotest.(check (list string)) "typed" [ "a"; "b" ] (typed w);
  S.stop t

(* A writer whose size claim applied may own the terminal size until its
   attachment closes: removing [resize] closes it, even though [input]
   remains, so the size is released; the next input opens a new writer. *)
let write_size_released () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  w.during_write :=
    (fun () ->
      Alcotest.(check bool) "resize removed during claim" true
        (S.set_grant t ~client_id:id alpha [ P.List; P.Input ] = Ok ()));
  resize c ~req:2 alpha 24 80;
  Alcotest.(check bool) "applied" true (is_ok (frame c));
  w.during_write := ignore;
  settle ();
  Alcotest.(check int) "the writer that owned the size is closed" 1 !(w.writers_closed);
  input_send c ~req:3 alpha "a";
  Alcotest.(check bool) "input goes on through a new writer" true (is_ok (frame c));
  Alcotest.(check (list string)) "typed" [ "a" ] (typed w);
  (* a claim reported busy may still have applied (another size change
     between the claim and its answer): its writer is closed all the same *)
  Alcotest.(check bool) "resize granted again" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Input; P.Resize ] = Ok ());
  w.size_owner := `Other;
  resize c ~req:4 alpha 30 90;
  check_code "reported busy" "busy" (frame c);
  Alcotest.(check bool) "resize removed again" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Input ] = Ok ());
  settle ();
  Alcotest.(check int) "that writer is closed too" 2 !(w.writers_closed);
  S.stop t

let stop_with_unanswered_input () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  let hold, release = Eio.Promise.create () in
  let begun, started = Eio.Promise.create () in
  w.during_write := (fun () -> Eio.Promise.resolve started (); Eio.Promise.await hold);
  input_send c ~req:2 alpha "first";
  Eio.Promise.await begun;
  Eio.Fiber.fork ~sw (fun () -> S.stop t);
  settle ();
  advance w (B.stop_drain_seconds /. 2.);
  let reply = Fun.protect ~finally:(fun () -> Eio.Promise.resolve release ()) (fun () -> frame c) in
  check_code "begun frame has an uncertain outcome" "unavailable" reply;
  Alcotest.(check string) "the client must not assume it can retry"
    "the PTY host did not answer in time; the request may have been applied" (message_of reply);
  Alcotest.(check bool) "no duplicate reply" true (closed c)

let cleanup_failure_retires_writer () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  w.input_answer := `Detached `Done;
  input_send c ~req:2 alpha "accepted";
  Alcotest.(check bool) "input remains acknowledged" true (is_ok (frame c));
  w.input_answer := `Detached (`Refused "input_pending");
  input_send c ~req:3 alpha "refused";
  check_code "refusal preserved" "slow_consumer" (frame c);
  w.input_answer := `Done;
  input_send c ~req:4 alpha "fresh";
  Alcotest.(check bool) "fresh writer acknowledged" true (is_ok (frame c));
  Alcotest.(check int) "each failed cleanup requires a new writer" 3 !(w.writers_opened);
  Alcotest.(check int) "failed cleanups retire both attachments" 2 !(w.writers_closed);
  S.stop t

let dropped_size_claim () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  resize c ~req:2 alpha 24 80;
  Alcotest.(check bool) "size claimed" true (is_ok (frame c));
  w.input_answer := `Closed;
  input_send c ~req:3 alpha "x";
  check_code "attachment lost" "unavailable" (frame c);
  w.input_answer := `Done;
  input_send c ~req:4 alpha "y";
  Alcotest.(check bool) "new attachment" true (is_ok (frame c));
  Alcotest.(check bool) "resize removed" true
    (S.set_grant t ~client_id:id alpha [ P.List; P.Input ] = Ok ());
  settle ();
  Alcotest.(check int) "only the lost attachment closed" 1 !(w.writers_closed);
  S.stop t

(* The host refuses: another writer holds the input (an account switch),
   its queue is full, or it takes no new writer. Each is an explicit error;
   nothing is written. *)
let write_lease_held () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  w.input_answer := `Refused "switch_input_fenced";
  input_send c ~req:2 alpha "x";
  let f = frame c in
  check_code "fenced" "busy" f;
  Alcotest.(check string) "message" "another writer holds the terminal's input; nothing was written"
    (message_of f);
  w.input_answer := `Refused "input_pending";
  input_send c ~req:3 alpha "x";
  check_code "the terminal does not read" "slow_consumer" (frame c);
  w.input_answer := `Refused "stale_incarnation";
  input_send c ~req:4 alpha "x";
  check_code "the incarnation moved on" "not_found" (frame c);
  w.input_answer := `Timeout;
  let at_write = ref (-1) in
  w.during_write := (fun () -> at_write := !(w.listings));
  input_send c ~req:5 alpha "x";
  let f = frame c in
  Alcotest.(check int) "no second host request after timeout" !at_write !(w.listings);
  check_code "no answer" "unavailable" f;
  Alcotest.(check string) "it says the outcome is unknown"
    "the PTY host did not answer in time; the request may have been applied" (message_of f);
  w.input_answer := `Closed;
  let listing, started = Eio.Promise.create () in
  w.during_write := (fun () ->
      advance w (B.host_ack_seconds -. 0.25);
      w.on_listing <- (fun () -> Eio.Promise.resolve started (); Eio.Time.sleep w.mock 5.));
  input_send c ~req:50 alpha "x";
  Eio.Time.with_timeout_exn w.real 5. (fun () -> Eio.Promise.await listing);
  advance w 0.3;
  let closed = frame c in
  w.on_listing <- (fun () -> ());
  check_code "late disconnect does not add another listing timeout" "unavailable" closed;
  Alcotest.(check string) "late disconnect preserves uncertainty" (message_of f) (message_of closed);
  let before = !(w.live) in
  List.iter
    (fun (req, answer, listing, code) ->
      w.input_answer := answer;
      w.during_write := (fun () -> w.live := listing);
      input_send c ~req alpha "x";
      let reply = frame c in
      w.live := before;
      check_code "liveness after lost acknowledgement" code reply;
      if listing = None then
        Alcotest.(check string) "unknown liveness preserves the warning"
          (message_of f) (message_of reply))
    [ (51, `Timeout, None, "unavailable"); (52, `Closed, None, "unavailable");
      (53, `Closed, Some [], "not_found") ];
  w.during_write := (fun () -> ());
  w.input_answer := `Done;
  w.writer_open := `Denied;
  input_send c ~req:6 alpha "x";
  check_code "no new writer" "busy" (frame c);
  w.writer_open := `Unavailable;
  input_send c ~req:7 alpha "x";
  let unavailable = frame c in
  check_code "host unavailable" "unavailable" unavailable;
  Alcotest.(check string) "transport failure" "the PTY host is not available" (message_of unavailable);
  w.writer_open := `Unsupported;
  input_send c ~req:71 alpha "x";
  let unsupported = frame c in
  check_code "no acknowledged input on the host" "unavailable" unsupported;
  Alcotest.(check string) "missing capability" "the PTY host does not offer acknowledged input"
    (message_of unsupported);
  w.writer_open := `Ok;
  input_send c ~req:8 alpha "y";
  Alcotest.(check bool) "then written" true (is_ok (frame c));
  Alcotest.(check (list string)) "only the accepted input" [ "y" ] (typed w);
  S.stop t

let late_resize_refusal_with_stalled_listing () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input; P.Resize ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  w.resize_answer := `Not_applied;
  let listing, started = Eio.Promise.create () in
  w.during_write := (fun () ->
      advance w (B.host_ack_seconds -. 0.25);
      w.on_listing <- (fun () -> Eio.Promise.resolve started (); Eio.Time.sleep w.mock 5.));
  let answer, set_answer = Eio.Promise.create () in
  Eio.Fiber.fork ~sw (fun () -> Eio.Promise.resolve set_answer (frame c));
  resize c ~req:2 alpha 24 80;
  Eio.Time.with_timeout_exn w.real 5. (fun () -> Eio.Promise.await listing);
  advance w 0.3;
  let refused = Eio.Time.with_timeout_exn w.real 5. (fun () -> Eio.Promise.await answer) in
  check_code "a stalled liveness check does not exceed the host deadline" "busy" refused;
  Alcotest.(check string) "expiry preserves the explicit resize refusal"
    "the terminal size cannot be claimed now; nothing was applied" (message_of refused);
  w.on_listing <- (fun () -> ());
  S.stop t

(* The rates of a connection and of a client, and the count of incarnations
   written to: past them, [limit], and nothing is written or charged. *)
let write_bounds () =
  with_world @@ fun w ->
  let sessions =
    List.init 9 (fun i -> { P.name = Printf.sprintf "w%d" i; created = 100. +. float_of_int i })
  in
  w.live := live_of sessions;
  seed w (List.map (fun s -> (s, [ P.List; P.Input; P.Resize ])) sessions);
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let s0 = List.hd sessions in
  let c = writing ~sw w in
  let chunk = String.make B.input_bytes 'k' in
  for i = 1 to B.input_rate_connection / B.input_bytes do
    input_send c ~req:(100 + i) s0 chunk;
    Alcotest.(check bool) "within the rate" true (is_ok (frame c))
  done;
  input_send c ~req:2 s0 "x";
  let f = frame c in
  check_code "over the connection's rate" "limit" f;
  Alcotest.(check string) "message" "input over 65536 bytes per second on this connection" (message_of f);
  let d = writing ~sw w in
  for i = 1 to B.input_rate_connection / B.input_bytes do
    input_send d ~req:(100 + i) s0 chunk;
    Alcotest.(check bool) "another connection" true (is_ok (frame d))
  done;
  let e = writing ~sw w in
  input_send e ~req:2 s0 "x";
  let f = frame e in
  check_code "over the client's rate" "limit" f;
  Alcotest.(check string) "message" "input over 131072 bytes per second for this client" (message_of f);
  advance w 1.0;
  input_send c ~req:3 s0 "x";
  Alcotest.(check bool) "a second later" true (is_ok (frame c));
  for i = 1 to B.resize_rate_connection do
    resize c ~req:(200 + i) s0 24 80;
    Alcotest.(check bool) "resizes within the rate" true (is_ok (frame c))
  done;
  resize c ~req:4 s0 24 80;
  check_code "over the resize rate" "limit" (frame c);
  advance w 1.0;
  List.iteri
    (fun i s ->
      if i > 0 && i < B.writers_per_connection then begin
        input_send c ~req:(300 + i) s "x";
        Alcotest.(check bool) "writers within the bound" true (is_ok (frame c))
      end)
    sessions;
  input_send c ~req:5 (List.nth sessions B.writers_per_connection) "x";
  check_code "too many incarnations on a connection" "limit" (frame c);
  List.iteri
    (fun i s ->
      (* [d] writes to w0 already: three more reach its bound *)
      if i >= 4 && i < 7 then begin
        input_send d ~req:(400 + i) s "x";
        Alcotest.(check bool) "writers of another connection" true (is_ok (frame d))
      end)
    sessions;
  input_send e ~req:6 (List.nth sessions 7) "x";
  Alcotest.(check bool) "eighth distinct session" true (is_ok (frame e));
  input_send e ~req:7 (List.hd sessions) "x";
  Alcotest.(check bool) "shared session at capacity" true (is_ok (frame e));
  input_send e ~req:8 (List.nth sessions 8) "x";
  let f = frame e in
  check_code "too many incarnations for the client" "limit" f;
  Alcotest.(check string) "message" "too many sessions written to by this client" (message_of f);
  S.stop t

(* A grant names an incarnation: the next one of the same name is not
   granted, and the writer of the old one ends with it. An idle writer is
   closed and a later request opens a new one. *)
let write_incarnations_and_idle () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  input_send c ~req:2 alpha "a";
  Alcotest.(check bool) "written" true (is_ok (frame c));
  advance w (B.writer_idle_seconds +. 1.);
  Alcotest.(check int) "the idle writer is closed" 1 !(w.writers_closed);
  input_send c ~req:3 alpha "b";
  Alcotest.(check bool) "written again" true (is_ok (frame c));
  Alcotest.(check int) "by a new writer" 2 !(w.writers_opened);
  w.live := live_of [ alpha_again; beta ];
  send c (request ~req:4 "sessions.list" []);
  ignore (frame c);
  input_send c ~req:5 alpha_again "c";
  check_code "a new incarnation is not granted" "not_found" (frame c);
  input_send c ~req:6 alpha "c";
  check_code "the old one is gone" "not_found" (frame c);
  settle ();
  Alcotest.(check int) "its writer is closed" 2 !(w.writers_closed);
  Alcotest.(check (list string)) "typed" [ "a"; "b" ] (typed w);
  S.stop t

let write_waiting_revocation ~attaching () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  let d = writing ~sw w in
  let hold, release = Eio.Promise.create () in
  let begun = ref false in
  (if attaching then w.during_attach else w.during_write) :=
    (fun () -> begun := true; Eio.Promise.await hold);
  Fun.protect ~finally:(fun () -> Eio.Promise.resolve release ()) (fun () ->
      input_send c ~req:2 alpha "first";
      let rec wait n = if not !begun && n > 0 then (settle (); wait (n - 1)) in
      wait 100;
      Alcotest.(check bool) "blocked at host" true !begun;
      input_send d ~req:2 alpha "second";
      Eio.Time.sleep w.real 0.1;
      Alcotest.(check int) "no concurrent attachment" (if attaching then 0 else 1) !(w.writers_opened);
      Alcotest.(check bool) "withdraw input" true
        (S.set_grant t ~client_id:id alpha [ P.List ] = Ok ());
      check_code "waiting on other connection" "revoked" (frame d);
      if attaching then check_code "attaching" "revoked" (frame c));
  if not attaching then Alcotest.(check bool) "first committed" true (is_ok (frame c));
  settle ();
  Alcotest.(check (list string)) "only committed input" (if attaching then [] else [ "first" ]) (typed w);
  S.stop t

(* A client that disconnects releases its writers. *)
let write_disconnect_releases () =
  with_world @@ fun w ->
  seed w [ (alpha, [ P.List; P.Input ]) ];
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = writing ~sw w in
  input_send c ~req:2 alpha "a";
  Alcotest.(check bool) "written" true (is_ok (frame c));
  c.close ();
  let rec wait n = if !(w.writers_closed) = 0 && n > 0 then (Eio.Time.sleep w.real 0.01; wait (n - 1)) in
  wait 100;
  Alcotest.(check int) "released" 1 !(w.writers_closed);
  S.stop t

let vectors_replayed () =
  let lines =
    In_channel.with_open_bin "vectors-v1.jsonl" In_channel.input_all
    |> String.split_on_char '\n'
    |> List.filter (( <> ) "")
    |> List.map Yojson.Safe.from_string
  in
  let ids = List.map (fun j -> Yojson.Safe.Util.(member "id" j |> to_string)) lines in
  Alcotest.(check (list string)) "every example is replayed"
    (List.sort compare ids)
    (List.sort compare (List.map fst setups));
  List.iter (fun json -> with_world (fun w -> replay_vector w json)) lines

let () =
  Alcotest.run "local_extension_server"
    [
      ( "store",
        [
          Alcotest.test_case "round trip, hashed, 0600" `Quick store_round_trip;
          Alcotest.test_case "binding" `Quick binding_hides_the_cookie;
          Alcotest.test_case "the directory is flushed" `Quick save_flushes_the_directory;
          Alcotest.test_case "refused grants dropped at load" `Quick refused_grants_dropped_at_load;
        ] );
      ( "socket",
        [
          Alcotest.test_case "mode, ownership, lock, cleanup" `Quick socket_mode_and_cleanup;
          Alcotest.test_case "stop keeps another socket" `Quick stop_keeps_a_replaced_socket;
          Alcotest.test_case "foreign uid refused" `Quick foreign_uid_refused;
        ] );
      ( "credentials",
        [
          Alcotest.test_case "unauthenticated is one answer" `Quick unauthenticated_indistinguishable;
          Alcotest.test_case "not_found is one answer" `Quick not_found_indistinguishable;
          Alcotest.test_case "upload errors release the handle" `Quick failed_upload_releases_handle;
          Alcotest.test_case "scoped row requires dedicated List grant" `Quick scoped_projection_requires_dedicated_list_grant;
          Alcotest.test_case "staged upload cleanup during begin" `Quick (staged_upload_cleanup ~during_begin:true);
          Alcotest.test_case "staged upload cleanup during append" `Quick (staged_upload_cleanup ~during_begin:false);
          Alcotest.test_case "upload with pending input" `Quick upload_pending_input;
          Alcotest.test_case "upload above FD_SETSIZE" `Quick upload_high_descriptor;
        ] );
      ( "pairing",
        [
          Alcotest.test_case "approve, refuse, expire, restart" `Quick pairing_approve_refuse_expire;
          Alcotest.test_case "the session a requester runs inside" `Quick pending_inside_session;
          Alcotest.test_case "ancestors of a process" `Quick ancestors_of_this_process;
          Alcotest.test_case "the bound holds while the host answers" `Quick pairing_bound_while_the_host_answers;
          Alcotest.test_case "stop: shutting_down" `Quick shutting_down;
        ] );
      ( "listing",
        [
          Alcotest.test_case "granted incarnations only" `Quick listing_and_incarnations;
          Alcotest.test_case "unpair, grant bounds" `Quick unpair_and_grant_bounds;
          Alcotest.test_case "logout of every device" `Quick logout_all_revokes;
          Alcotest.test_case "an unreadable sign-in forgets nothing" `Quick unreadable_binding_keeps_clients;
          Alcotest.test_case "approval of a gone requester" `Quick approval_of_a_gone_requester;
          Alcotest.test_case "revocations persist across restarts" `Quick revocations_persist;
          Alcotest.test_case "an unsafe store fails closed" `Quick unsafe_store_fails_closed;
        ] );
      ( "bounds",
        [
          Alcotest.test_case "lines, unpaired and per-client connections" `Quick line_and_connection_bounds;
          Alcotest.test_case "16 connections in all" `Quick total_connections;
          Alcotest.test_case "waiting pairings, withdrawal" `Quick pairing_bounds_and_disconnect;
          Alcotest.test_case "hello timeout" `Quick hello_timeout;
        ] );
      ( "streams",
        [
          Alcotest.test_case "order, replay first, cancel" `Quick stream_order_and_cancel;
          Alcotest.test_case "no replay without the right" `Quick no_replay_without_the_right;
          Alcotest.test_case "a replay over 1 MiB, whole" `Quick large_replay_whole;
          Alcotest.test_case "revocations end streams" `Quick revocations_end_streams;
          Alcotest.test_case "replay withdrawn mid-history" `Quick replay_withdrawn_mid_history;
          Alcotest.test_case "replay withdrawn, then granted again" `Quick replay_withdrawn_then_restored;
          Alcotest.test_case "replay withdrawn, then retired" `Quick replay_withdrawn_then_retired;
          Alcotest.test_case "logout of every device, sign-in unreadable" `Quick logout_all_fails_closed;
          Alcotest.test_case "slow consumer, isolated" `Quick slow_consumer_isolated;
          Alcotest.test_case "endings from the host" `Quick host_endings;
          Alcotest.test_case "retired while draining" `Quick retired_while_draining;
          Alcotest.test_case "retired, then revoked" `Quick retired_then_revoked;
          Alcotest.test_case "stop while an ended stream drains" `Quick stop_while_ended_drains;
          Alcotest.test_case "cancel while an ended stream drains" `Quick cancel_while_ended_drains;
          Alcotest.test_case "cancel while the host is asked" `Quick cancel_while_opening;
          Alcotest.test_case "cancel, then the host answers" `Quick
            (cancel_before_a_late_host_answer ~refuse:false);
          Alcotest.test_case "cancel, then the host refuses" `Quick
            (cancel_before_a_late_host_answer ~refuse:true);
          Alcotest.test_case "cancel while a refusal waits for the writer" `Quick
            cancel_while_a_refusal_waits_for_the_writer;
          Alcotest.test_case "cancel while an ended final waits for the writer" `Quick
            cancel_while_an_ended_final_waits_for_the_writer;
          Alcotest.test_case "admitted: negotiated in hello" `Quick admitted_negotiated;
          Alcotest.test_case "admitted: a silent terminal" `Quick admitted_silent_terminal;
          Alcotest.test_case "admitted: before any data" `Quick admitted_then_data;
          Alcotest.test_case "admitted: never after a refusal" `Quick refused_never_admitted;
          Alcotest.test_case "admitted: not when ended first" `Quick ended_before_admission;
          Alcotest.test_case "disconnect releases" `Quick disconnect_releases;
          Alcotest.test_case "observed: distinct clients, live streams" `Quick observed_counts;
          Alcotest.test_case "stop: shutting_down" `Quick stop_ends_streams;
          Alcotest.test_case "stop: a slow reader gets every frame" `Quick stop_slow_reader;
          Alcotest.test_case "stop: a paused reader gets every frame" `Quick stop_paused_reader;
          Alcotest.test_case "stop: a reader paused past the bound" `Quick stop_reader_paused_past_bound;
          Alcotest.test_case "stream bounds" `Quick stream_bounds;
          Alcotest.test_case "writer stall" `Quick writer_stall;
        ] );
      ( "writers",
        [
          Alcotest.test_case "projection stays read-only" `Quick projection_cannot_write;
          Alcotest.test_case "gated by hello features" `Quick write_operations_gated;
          Alcotest.test_case "rights of their own" `Quick write_rights;
          Alcotest.test_case "revoked mid-write" `Quick write_revoked_mid_write;
          Alcotest.test_case "input and resize independent" `Quick write_rights_independent;
          Alcotest.test_case "revoke attaching" `Quick (write_waiting_revocation ~attaching:true);
          Alcotest.test_case "serialize connections" `Quick (write_waiting_revocation ~attaching:false);
          Alcotest.test_case "size released with resize" `Quick write_size_released;
          Alcotest.test_case "failed cleanup retires attachment" `Quick cleanup_failure_retires_writer;
          Alcotest.test_case "size claim ends with attachment" `Quick dropped_size_claim;
          Alcotest.test_case "stop with unanswered input" `Quick stop_with_unanswered_input;
          Alcotest.test_case "lease held, refusals" `Quick write_lease_held;
          Alcotest.test_case "late resize refusal bounds liveness" `Quick
            late_resize_refusal_with_stalled_listing;
          Alcotest.test_case "rates and counts" `Quick write_bounds;
          Alcotest.test_case "incarnations, idle" `Quick write_incarnations_and_idle;
          Alcotest.test_case "disconnect releases" `Quick write_disconnect_releases;
        ] );
      ("vectors", [ Alcotest.test_case "replayed against the listener" `Quick vectors_replayed ]);
    ]
