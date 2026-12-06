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
  uid : (int -> int) ref;  (** what the server is told of the peer's uid *)
  mock : Eio_mock.Clock.t;
  real : float Eio.Time.clock_ty Eio.Resource.t;
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
  logs : string list ref;
}

let alpha = Lx_vectors.alpha
let beta = Lx_vectors.beta
let alpha_again = Lx_vectors.alpha_again
let live_of sessions = Some (List.map (fun session -> { S.session; agent = Some "claude" }) sessions)

let config w =
  {
    S.socket_path = w.socket_path;
    store_path = w.store_path;
    binding = (fun () -> if !(w.binding_fails) then None else Some !(w.binding));
    live = (fun () -> !(w.live));
    peer =
      (fun fd ->
        let p = S.socket_peer fd in
        { p with S.uid = !(w.uid) p.S.uid });
    process = S.describe_process;
    clock = (w.mock :> float Eio.Time.clock_ty Eio.Resource.t);
    now = (fun () -> 1764950000.);
    random =
      (let state = Random.State.make [| 576 |] in
       fun n -> String.init n (fun _ -> Char.chr (Random.State.int state 256)));
    log = (fun line -> w.logs := line :: !(w.logs));
    hello_seconds = B.hello_seconds;
    pairing_seconds = float_of_int B.pairing_seconds;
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
          uid = ref Fun.id;
          mock = Eio_mock.Clock.make ();
          real = (Eio.Stdenv.clock env :> float Eio.Time.clock_ty Eio.Resource.t);
          net = (Eio.Stdenv.net env :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t);
          logs = ref [];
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
  w : world;
  close : unit -> unit;
}

let connect ~sw w =
  let flow = Eio.Net.connect ~sw w.net (`Unix w.socket_path) in
  {
    reader = Rpc.Reader.create ~max_line_bytes:B.response_line_bytes flow;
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
  (* granted output: the grant is checked, then streams are not served yet *)
  (match S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Output ] with
  | Ok () -> ()
  | Error _ -> Alcotest.fail "grant");
  Alcotest.(check string) "admitted: unavailable until streams are served" "unavailable"
    (Yojson.Safe.Util.(open_ 5 alpha |> member "code" |> to_string));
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
  Alcotest.(check string) "with replay: admitted" "unavailable"
    (Yojson.Safe.Util.(snapshot 8 |> member "code" |> to_string));
  Alcotest.(check bool) "replay needs output" true
    (S.set_grant t ~client_id:Lx_vectors.credential.client_id alpha [ P.List; P.Replay ]
     = Error `Replay_without_output);
  w.live := None;
  send c (request ~req:6 "sessions.list" []);
  check_code "host gone" "unavailable" (frame c);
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

(* ------------------------------------------------------------- vectors *)

(* The examples that need output streams, which this version does not serve. *)
let needs_streams = [ "stream-cancel"; "revoke-mid-stream"; "slow-consumer"; "session-end" ]

let setups =
  [
    ("hello-list", ([ alpha; beta ], [ (alpha, [ P.List; P.Output ]) ]));
    ("not-found-forbidden", ([ alpha; beta ], [ (alpha, [ P.List ]) ]));
    ("replay-not-granted", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("input-refused", ([ alpha ], [ (alpha, [ P.List; P.Output ]) ]));
    ("malformed-fields", ([ alpha ], []));
    ("version-mismatch", ([], []));
    ("pairing", ([], []));
    ("restart-credential", ([ alpha_again ], [ (alpha, [ P.List; P.Output ]) ]));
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

let replay_vector w json =
  let id = Yojson.Safe.Util.(member "id" json |> to_string) in
  let live, grants = List.assoc id setups in
  w.live := live_of live;
  seed w grants;
  Eio.Switch.run @@ fun sw ->
  let t = start ~sw w in
  let c = connect ~sw w in
  let last_code = ref "" in
  List.iter
    (fun step ->
      match Yojson.Safe.Util.(member "from" step |> to_string) with
      | "client" -> (
          match member "frame" step with
          | `Null -> ()
          | frame -> send c frame)
      | "server" ->
          let expected = member "frame" step and got = frame c in
          (match member "event" got with
          | `String "pair.pending" -> last_code := Yojson.Safe.Util.(member "code" got |> to_string)
          | _ -> ());
          if normalise expected <> normalise got then
            Alcotest.failf "%s: expected %s, got %s" id
              (Yojson.Safe.to_string expected) (Yojson.Safe.to_string got)
      | "operator" ->
          let action = Yojson.Safe.Util.(member "action" step |> to_string) in
          let approve = String.starts_with ~prefix:"approves" action in
          (match S.decide t ~code:!last_code ~approve with
          | Ok () -> ()
          | Error _ -> Alcotest.failf "%s: %s" id action)
      | "host" ->
          let action = Yojson.Safe.Util.(member "action" step |> to_string) in
          if String.starts_with ~prefix:"120 s pass" action then advance w 120.
      | other -> Alcotest.failf "%s: a step from %s" id other)
    Yojson.Safe.Util.(member "steps" json |> to_list);
  S.stop t;
  remove w.store_path

let vectors_replayed () =
  let lines =
    In_channel.with_open_bin "vectors-v1.jsonl" In_channel.input_all
    |> String.split_on_char '\n'
    |> List.filter (( <> ) "")
    |> List.map Yojson.Safe.from_string
  in
  let ids = List.map (fun j -> Yojson.Safe.Util.(member "id" j |> to_string)) lines in
  Alcotest.(check (list string)) "every example is replayed or needs streams"
    (List.sort compare ids)
    (List.sort compare (needs_streams @ List.map fst setups));
  List.iter
    (fun json ->
      let id = Yojson.Safe.Util.(member "id" json |> to_string) in
      if not (List.mem id needs_streams) then with_world (fun w -> replay_vector w json))
    lines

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
        ] );
      ( "pairing",
        [
          Alcotest.test_case "approve, refuse, expire, restart" `Quick pairing_approve_refuse_expire;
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
      ("vectors", [ Alcotest.test_case "replayed against the listener" `Quick vectors_replayed ]);
    ]
