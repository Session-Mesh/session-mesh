(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The traces of lx_streams.qnt replayed on the listener.

   Each trace drives a fresh Lx_server on a real Unix socket, with a host
   double for the PTY host's observe and two paired clients, along the
   model's [replayStep]: one environment action per step (an output.open, a
   burst of output, a pause or a resumption of a client's reading, an owner
   action, an exit or a relaunch of the session, a listing, a cancel, a
   disconnection, an output.open the host answers later and that answer, a stop, with or without a client paused past its bound), after which every client that reads takes what
   arrives until the connection goes quiet. A paused client reads nothing;
   output sent to it is a flood larger than a socket holds, so the server
   queues the rest. Every burst of output and every history carries a marker
   <M n>; the comparison at each step is the model's [obs]: the answer of the
   step, and for each stream the final frame seen, whether the host's observer
   is still held, and the markers seen, in order. Every data frame is also
   checked as it arrives: seq contiguous from 0, the replay before live
   output.

   The traces are checked in beside the model and regenerated from it by
   tools/check-local-extension-streams.ts. *)

open Ocaml_quint_connect
module P = Lx_protocol
module B = Lx_protocol.Bounds
module S = Lx_server
module Rpc = Mesh_jsonl_rpc

let spec = "lx_streams.qnt"

let traces =
  [
    "lx_streams_retiredThenRevoked.itf.json";
    "lx_streams_stopWhileEndedDrains.itf.json";
    "lx_streams_stopPausedReader.itf.json";
    "lx_streams_stopPastBound.itf.json";
    "lx_streams_replayWithdrawn.itf.json";
    "lx_streams_replayRestored.itf.json";
    "lx_streams_replayRetired.itf.json";
    "lx_streams_logoutAllUnread.itf.json";
    "lx_streams_relaunchMidStream.itf.json";
    "lx_streams_stalledReaderIsolated.itf.json";
    "lx_streams_ownerActions.itf.json";
    "lx_streams_cancelWhileOpening.itf.json";
    "lx_streams_openingAdmittedOrRefused.itf.json";
    "lx_streams_admittedSilent.itf.json";
    "lx_streams_random_0.itf.json";
    "lx_streams_random_1.itf.json";
    "lx_streams_random_2.itf.json";
    "lx_streams_random_3.itf.json";
  ]

let member = Yojson.Safe.Util.member
let failf format = Printf.ksprintf failwith format

(* ------------------------------------------------------------ the world *)

let rec remove path =
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun e -> remove (Filename.concat path e)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

type observer = {
  of_session : P.session;
  events : [ `Data of string | `Exit | `Closed ] Eio.Stream.t;
  mutable released : bool;
}

type env = {
  sw : Eio.Switch.t;
  real : float Eio.Time.clock_ty Eio.Resource.t;
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
}

let current_env : env option ref = ref None

let incarnation = function 1 -> Lx_vectors.alpha | _ -> Lx_vectors.alpha_again

let credential c =
  { P.client_id = "lx-model-" ^ c; secret = String.make B.secret_length (if c = "a" then 'A' else 'B') }

type stream = {
  sid : int;
  owner : string;
  mutable observed : observer option;
  mutable answer : unit -> unit;  (** lets the host answer its output.open *)
  bytes : Buffer.t;
  mutable next_seq : int;
  mutable saw_live : bool;
  mutable admitted : bool;  (** its output.admitted arrived *)
  mutable final : string;
}

type client = {
  name : string;
  mutable reader : Rpc.Reader.t option;
  mutable writer : Rpc.Writer.t option;
  mutable close : unit -> unit;
  mutable paused : bool;
  mutable next_req : int;
}

type t = {
  env : env;
  dir : string;
  socket_path : string;
  store_path : string;
  binding : string ref;
  binding_fails : bool ref;  (** the read of the sign-in fails *)
  live : S.live list ref;
  mock : Eio_mock.Clock.t;
  observers : observer list ref;
  history : string ref;
  gate : unit Eio.Promise.t option ref;  (** the next observe waits for it *)
  server : S.t;
  clients : client list;
  streams : (int, stream) Hashtbl.t;  (** by model id *)
  by_req : (string * int, stream) Hashtbl.t;
  refusals : (string * int, string) Hashtbl.t;  (** answers to output.open *)
  mutable next_sid : int;
  mutable marks : int;
  mutable live_inc : int;
  mutable result : string;
  mutable stopped : bool;
}

let config ~socket_path ~store_path ~binding ~binding_fails ~live ~observers ~history ~gate ~mock =
  {
    S.socket_path;
    store_path;
    binding = (fun () -> if !binding_fails then None else Some !binding);
    live = (fun () -> Some !live);
    upload = None;
    describe_document = None;
    document = None;
    project_client_id = None;
    project = (fun _ -> Error `Unavailable);
    observe =
      (fun ~sw:_ session ~replay ->
        (match !gate with
        | Some answer ->
            gate := None;
            Eio.Promise.await answer
        | None -> ());
        if List.exists (fun (l : S.live) -> l.session = session) !live then begin
          let o = { of_session = session; events = Eio.Stream.create max_int; released = false } in
          let snapshot = if replay then !history else "" in
          if snapshot <> "" then Eio.Stream.add o.events (`Data snapshot);
          observers := o :: !observers;
          Ok
            {
              S.replay_bytes = String.length snapshot;
              next = (fun () -> Eio.Stream.take o.events);
              close =
                (fun () ->
                  o.released <- true;
                  observers := List.filter (fun x -> x != o) !observers);
            }
        end
        else Error `Denied);
    peer = S.socket_peer;
    process = (fun _ -> None);
    ancestors = (fun _ -> []);
    clock = (mock :> float Eio.Time.clock_ty Eio.Resource.t);
    now = (fun () -> 1764950000.);
    random =
      (let state = Random.State.make [| 579 |] in
       fun n -> String.init n (fun _ -> Char.chr (Random.State.int state 256)));
    log = ignore;
    hello_seconds = B.hello_seconds;
    pairing_seconds = float_of_int B.pairing_seconds;
    write = (fun ~sw:_ _ -> Error `Unavailable);
  }

(* Let the server's fibers run to quiescence: yields, and a little real time
   for the sockets. *)
let settle env =
  for _ = 1 to 4 do
    for _ = 1 to 200 do Eio.Fiber.yield () done;
    Eio.Time.sleep env.real 0.005
  done

(* ------------------------------------------------------------ a client *)

let send c json =
  match c.writer with
  | None -> failf "client %s has no connection" c.name
  | Some writer -> (
      match Rpc.Writer.write writer json with
      | Ok () -> ()
      | Error _ -> failf "client %s: a request could not be written" c.name
      | exception Eio.Io _ -> ())

let request c op fields =
  c.next_req <- c.next_req + 1;
  let req = c.next_req in
  send c (`Assoc ([ ("v", `Int 1); ("req", `Int req); ("op", `String op) ] @ fields));
  req

let marker n = Printf.sprintf "<M%d>" n

let markers text =
  let re = Str.regexp "<M\\([0-9]+\\)>" in
  let rec scan from acc =
    match Str.search_forward re text from with
    | i -> scan (i + 1) (int_of_string (Str.matched_group 1 text) :: acc)
    | exception Not_found -> List.rev acc
  in
  scan 0 []

let code_of j =
  match member "error" j with
  | `Null -> ( match member "reason" j with `String r -> r | _ -> "ok")
  | e -> Yojson.Safe.Util.(member "code" e |> to_string)

let disconnected c =
  c.reader <- None;
  c.writer <- None

(* One frame for the client: a data frame of a stream, its final frame, an
   answer to an output.open, or another answer (ignored). *)
let dispatch w c j =
  match member "req" j with
  | `Int req -> (
      match Hashtbl.find_opt w.by_req (c.name, req) with
      | Some s when s.final = "" -> (
          match member "event" j with
          | `String "output.admitted" ->
              if s.admitted || s.next_seq > 0 then failf "stream %d: output.admitted after the stream began" s.sid;
              s.admitted <- true
          | `String "output.data" ->
              let seq = Yojson.Safe.Util.(member "seq" j |> to_int) in
              let replay = member "replay" j = `Bool true in
              if not s.admitted then failf "stream %d: a data frame before output.admitted" s.sid;
              if seq <> s.next_seq then failf "stream %d: seq %d where %d was due" s.sid seq s.next_seq;
              if replay && s.saw_live then failf "stream %d: a replay frame after live output" s.sid;
              s.next_seq <- seq + 1;
              s.saw_live <- s.saw_live || not replay;
              Buffer.add_string s.bytes (Base64.decode_exn Yojson.Safe.Util.(member "data" j |> to_string))
          | _ -> s.final <- code_of j)
      | Some s -> failf "stream %d: a frame after its final frame: %s" s.sid (Yojson.Safe.to_string j)
      | None -> Hashtbl.replace w.refusals (c.name, req) (code_of j))
  | _ -> ()

(* Read what arrives until the connection is quiet for a moment. *)
let pump w c =
  match c.reader with
  | None -> ()
  | Some reader ->
      let rec go () =
        match
          Eio.Time.with_timeout w.env.real 0.1 (fun () ->
              Ok
                (match Rpc.Reader.next reader with
                | None -> `Eof
                | Some (Mesh_jsonl_lines.Line l) -> `Frame (Yojson.Safe.from_string l)
                | Some Mesh_jsonl_lines.Too_long -> failwith "a frame over the bound"
                | exception Eio.Io _ -> `Eof))
        with
        | Ok (`Frame j) ->
            dispatch w c j;
            go ()
        | Ok `Eof -> disconnected c
        | Error `Timeout -> ()
      in
      go ()

let pump_all w =
  settle w.env;
  List.iter (fun c -> if not c.paused then pump w c) w.clients

let connect w c =
  let flow = Eio.Net.connect ~sw:w.env.sw w.env.net (`Unix w.socket_path) in
  c.reader <- Some (Rpc.Reader.create ~max_line_bytes:B.response_line_bytes flow);
  c.writer <- Some (Rpc.Writer.create ~max_line_bytes:(1 lsl 20) flow);
  c.close <- (fun () -> try Eio.Flow.shutdown flow `All with Eio.Io _ -> ());
  c.paused <- false;
  let cred = credential c.name in
  let req =
    request c "hello"
      [
        ("versions", `List [ `Int 1 ]);
        ("client", `String "model");
        ("credential", `Assoc [ ("client_id", `String cred.client_id); ("secret", `String cred.secret) ]);
        ("features", `List [ `String P.feature_output_admitted ]);
      ]
  in
  pump_all w;
  match Hashtbl.find_opt w.refusals (c.name, req) with
  | Some "ok" -> ()
  | other -> failf "client %s: hello answered %s" c.name (Option.value other ~default:"nothing")

(* ------------------------------------------------------------- creation *)

let create () =
  let env = match !current_env with Some e -> e | None -> failwith "no Eio environment" in
  let dir = Filename.temp_dir ~temp_dir:(Filename.get_temp_dir_name ()) "lxm" "" in
  Unix.chmod dir 0o700;
  let run = Filename.concat dir "run" in
  Unix.mkdir run 0o700;
  let store_path = Filename.concat dir "local-clients.json" in
  let binding = ref "binding-0" and binding_fails = ref false in
  (* both clients paired, every right granted on the first incarnation *)
  let client c =
    let cred = credential c in
    {
      Lx_store.client_id = cred.client_id;
      label = "model-" ^ c;
      secret_hash = Lx_store.hash_secret cred.secret;
      paired_at = 1.;
      grants = [ { Lx_store.session = incarnation 1; rights = [ P.List; P.Output; P.Replay ] } ];
    }
  in
  (match Lx_store.save ~path:store_path { Lx_store.binding = !binding; clients = [ client "a"; client "b" ] } with
  | Ok () -> ()
  | Error m -> failwith m);
  let live = ref [ { S.session = incarnation 1; agent = Some "claude"; pid = None } ] in
  let observers = ref [] and history = ref "" and gate = ref None and mock = Eio_mock.Clock.make () in
  let socket_path = Filename.concat run "session-mesh/extension-7.sock" in
  let server =
    match S.start ~sw:env.sw (config ~socket_path ~store_path ~binding ~binding_fails ~live ~observers ~history ~gate ~mock) with
    | Ok t -> t
    | Error m -> failwith m
  in
  let w =
      {
        env;
        dir;
        socket_path;
        store_path;
        binding;
        binding_fails;
        live;
        mock;
        observers;
        history;
        gate;
        server;
        clients =
          List.map
            (fun name ->
              { name; reader = None; writer = None; close = ignore; paused = false; next_req = 0 })
            [ "a"; "b" ];
        streams = Hashtbl.create 4;
        by_req = Hashtbl.create 4;
        refusals = Hashtbl.create 4;
        next_sid = 0;
        marks = 0;
        live_inc = 1;
        result = "ok";
        stopped = false;
      }
  in
  List.iter (connect w) w.clients;
  w

(* The clients go first: a trace that failed may leave one paused behind a
   full socket, whose final frames the stop would wait for on the mock clock,
   which no longer moves. *)
let close w =
  List.iter (fun c -> c.close ()) w.clients;
  if not w.stopped then begin
    w.stopped <- true;
    S.stop w.server
  end;
  settle w.env;
  remove w.dir

(* ---------------------------------------------------------------- steps *)

let client w name = List.find (fun c -> c.name = name) w.clients

let field fields name =
  match List.assoc_opt name fields with Some v -> v | None -> failf "act has no %s" name

let str = function Itf.Value.Str s -> s | _ -> failwith "a string was expected"

let int = function
  | Itf.Value.Int n -> n
  | Itf.Value.BigInt s -> int_of_string s
  | _ -> failwith "an integer was expected"

let bool = function Itf.Value.Bool b -> b | _ -> failwith "a boolean was expected"

let rights = function
  | Itf.Value.Set l ->
      List.filter (fun r -> List.mem (Itf.Value.Str (P.right_to_string r)) l) [ P.List; P.Output; P.Replay ]
  | _ -> failwith "a set of rights was expected"

let act_of (step : Itf.Step.t) =
  match
    List.find_opt
      (fun (k, _) -> k = "act" || String.ends_with ~suffix:"::act" k)
      step.Itf.Step.bindings
  with
  | Some (_, Itf.Value.Record fields) -> fields
  | _ -> failwith "the step has no act"

let flood = 900 * 1024

let observers_of w session = List.filter (fun o -> o.of_session = session) !(w.observers)

let do_step w (step : Itf.Step.t) =
  let a = act_of step in
  let name = str (field a "name") in
  w.result <- "ok";
  (match name with
  | "init" -> ()
  | "open" ->
      let c = client w (str (field a "client")) in
      let snap = bool (field a "snapshot") in
      let sid = w.next_sid in
      w.history := String.make 64 'h' ^ marker (100 + sid);
      let before = !(w.observers) in
      let session = incarnation (if w.live_inc = 0 then max 1 (int (field a "inc")) else w.live_inc) in
      let req =
        request c "output.open"
          [
            ("session", `Assoc [ ("name", `String session.name); ("created", `Float session.created) ]);
            ("replay", `String (if snap then "snapshot" else "none"));
          ]
      in
      settle w.env;
      let observed = List.find_opt (fun o -> not (List.memq o before)) !(w.observers) in
      let s =
        {
          sid;
          owner = c.name;
          observed;
          answer = ignore;
          bytes = Buffer.create 64;
          next_seq = 0;
          saw_live = false;
          admitted = false;
          final = "";
        }
      in
      Hashtbl.replace w.by_req (c.name, req) s;
      pump_all w;
      (match Hashtbl.find_opt w.refusals (c.name, req) with
      | Some code ->
          Hashtbl.remove w.by_req (c.name, req);
          w.result <- code
      | None ->
          (* refused after the host answered: the answer is a final frame *)
          if s.final <> "" && s.next_seq = 0 && (not s.admitted) && observed = None then begin
            Hashtbl.remove w.by_req (c.name, req);
            w.result <- s.final
          end
          else begin
            Hashtbl.replace w.streams sid s;
            w.next_sid <- sid + 1
          end)
  | "open_pending" ->
      (* the host answers this output.open at the step "admit" *)
      let c = client w (str (field a "client")) in
      let snap = bool (field a "snapshot") in
      let sid = w.next_sid in
      w.history := String.make 64 'h' ^ marker (100 + sid);
      let session = incarnation w.live_inc in
      let answered, answer = Eio.Promise.create () in
      w.gate := Some answered;
      let req =
        request c "output.open"
          [
            ("session", `Assoc [ ("name", `String session.name); ("created", `Float session.created) ]);
            ("replay", `String (if snap then "snapshot" else "none"));
          ]
      in
      let s =
        {
          sid;
          owner = c.name;
          observed = None;
          answer = (fun () -> ignore (Eio.Promise.try_resolve answer ()));
          bytes = Buffer.create 64;
          next_seq = 0;
          saw_live = false;
          admitted = false;
          final = "";
        }
      in
      Hashtbl.replace w.by_req (c.name, req) s;
      Hashtbl.replace w.streams sid s;
      w.next_sid <- sid + 1
  | "admit" ->
      let s = Hashtbl.find w.streams (int (field a "sid")) in
      w.history := String.make 64 'h' ^ marker (100 + s.sid);
      let before = !(w.observers) in
      s.answer ();
      settle w.env;
      s.observed <- List.find_opt (fun o -> not (List.memq o before)) !(w.observers)
  | "output" -> (
      let k = int (field a "sid") in
      let s = Hashtbl.find w.streams k in
      let c = client w s.owner in
      w.marks <- w.marks + 1;
      let data =
        if c.paused then String.make flood 'f' ^ marker w.marks else "out" ^ marker w.marks
      in
      match s.observed with
      | Some o -> Eio.Stream.add o.events (`Data data)
      | None -> failf "stream %d has no observer" k)
  | "pause" -> (client w (str (field a "client"))).paused <- true
  | "resume" -> (client w (str (field a "client"))).paused <- false
  | "grant" -> (
      let c = str (field a "client") in
      match
        S.set_grant w.server ~client_id:(credential c).client_id
          (incarnation (int (field a "inc")))
          (rights (field a "rights"))
      with
      | Ok () -> ()
      | Error `Not_found -> w.result <- "not_found"
      | Error _ -> w.result <- "error")
  | "unpair" -> (
      match S.unpair w.server ~client_id:(credential (str (field a "client"))).client_id with
      | Ok () -> ()
      | Error _ -> w.result <- "error")
  | "logout_all" ->
      w.binding := "binding-after-logout";
      S.logout_all w.server
  | "logout_all_unread" ->
      (* the logout moved the generation, and the read that follows fails *)
      w.binding := "binding-after-logout";
      w.binding_fails := true;
      S.logout_all w.server
  | "exit" ->
      let session = incarnation w.live_inc in
      w.live := [];
      List.iter (fun o -> Eio.Stream.add o.events `Exit) (observers_of w session);
      w.live_inc <- 0
  | "relaunch" ->
      let next = int (field a "inc") in
      let old = w.live_inc in
      w.live := [ { S.session = incarnation next; agent = Some "claude"; pid = None } ];
      if old > 0 then List.iter (fun o -> Eio.Stream.add o.events `Closed) (observers_of w (incarnation old));
      w.live_inc <- next
  | "list" -> ignore (request (client w (str (field a "client"))) "sessions.list" [])
  | "cancel" ->
      let s = Hashtbl.find w.streams (int (field a "sid")) in
      let c = client w s.owner in
      let target = Hashtbl.fold (fun (n, req) x acc -> if n = c.name && x == s then req else acc) w.by_req 0 in
      ignore (request c "cancel" [ ("target", `Int target) ])
  | "disconnect" ->
      let c = client w (str (field a "client")) in
      c.close ();
      disconnected c
  | "reconnect" -> connect w (client w (str (field a "client")))
  | "stop" ->
      (* [client] names a paused client that does not read again before the
         stop's bound ("": none); every other client reads *)
      let late = str (field a "client") in
      let readers = List.filter (fun c -> c.name <> late) w.clients in
      let resumed = List.filter (fun c -> c.paused) readers in
      List.iter (fun c -> c.paused <- false) readers;
      w.stopped <- true;
      Eio.Fiber.both
        (fun () -> S.stop w.server)
        (fun () ->
          (* a paused client reads again a little later, within the bound *)
          if resumed <> [] then Eio.Time.sleep w.env.real 0.2;
          if late <> "" then begin
            (* the others take their last frames, then the bound passes; the
               late client's connection is closed without them *)
            List.iter (pump w) readers;
            Eio_mock.Clock.set_time w.mock (Eio.Time.now w.mock +. B.stop_drain_seconds)
          end;
          (* every other connection is read to its end: the server closes
             them *)
          Eio.Fiber.List.iter
            (fun c ->
              match c.reader with
              | None -> ()
              | Some reader ->
                  let rec go () =
                    match
                      Eio.Time.with_timeout w.env.real 10. (fun () ->
                          Ok
                            (match Rpc.Reader.next reader with
                            | None -> `Eof
                            | Some (Mesh_jsonl_lines.Line l) -> `Frame (Yojson.Safe.from_string l)
                            | Some Mesh_jsonl_lines.Too_long -> failwith "a frame over the bound"
                            | exception Eio.Io _ -> `Eof))
                    with
                    | Ok (`Frame j) ->
                        dispatch w c j;
                        go ()
                    | Ok `Eof -> disconnected c
                    | Error `Timeout -> failf "client %s: the connection stays open after the stop" c.name
                  in
                  go ())
            readers);
      if late <> "" then disconnected (client w late)
  | other -> failf "unknown action %s" other);
  pump_all w

(* A hang (a writer that turns without yielding) blocks every fiber, timers
   included: the alarm turns it into a failure of the replay. *)
let step w step =
  ignore (Unix.alarm 60);
  match do_step w step with
  | () ->
      ignore (Unix.alarm 0);
      Ok ()
  | exception Failure m ->
      ignore (Unix.alarm 0);
      Error m

module Driver = struct
  type nonrec t = t

  let create = create
  let step = step
end

let abstraction w =
  let streams =
    Hashtbl.fold
      (fun sid s acc ->
        ( Model_value.int sid,
          Model_value.record
            [
              ("final", Model_value.str s.final);
              ( "observer",
                Model_value.bool (match s.observed with Some o -> not o.released | None -> false) );
              ("seen", Model_value.list (List.map Model_value.int (markers (Buffer.contents s.bytes))));
              ("admitted", Model_value.bool s.admitted);
            ] )
        :: acc)
      w.streams []
  in
  [
    ( "obs",
      Model_value.record [ ("result", Model_value.str w.result); ("streams", Model_value.map streams) ] );
  ]

let projection = [ ("obs", Projection.whole) ]

let () =
  Sys.set_signal Sys.sigalrm
    (Sys.Signal_handle
       (fun _ ->
         prerr_endline "lx_streams replay: a step made no progress within 60 s";
         exit 2));
  Eio_main.run @@ fun stdenv ->
  Eio.Switch.run @@ fun sw ->
  current_env :=
    Some
      {
        sw;
        real = (Eio.Stdenv.clock stdenv :> float Eio.Time.clock_ty Eio.Resource.t);
        net = (Eio.Stdenv.net stdenv :> [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t);
      };
  let check = Any_check.projected_driver ~close (module Driver) projection abstraction in
  match Quint_test.run_sources spec traces check with
  | Ok () ->
      Printf.printf "lx_streams: %d model traces replayed on the listener\n%!" (List.length traces)
  | Error message ->
      prerr_endline message;
      exit 1
