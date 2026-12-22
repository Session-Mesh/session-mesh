(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The traces of lx_input.qnt replayed on the listener.

   Each trace drives a fresh Lx_server on a real Unix socket, with two paired
   clients and a host double for the PTY host's writers ([config.write]),
   along the model's [step]: an input.send, the writer's check and the frame
   begun on the host, the host's answer, a change of a grant, an unpairing,
   the logout of every device, a relaunch of the session followed by a
   sessions.list, a stop. The host double holds every input it receives at
   two gates: before it calls [check] (the model's [begin]) and before it
   answers (the model's [answer]); a step opens one gate. Each input carries
   the model's request number <K n>.

   The comparison at each step is the model's [obs]: the answer of the step,
   for each request the answer its client read ("" while none), the
   requests whose frame the host saw begun, in order, and those whose bytes
   it accepted. A frame begun on another incarnation than the request's is a
   failure of the replay.

   The traces are checked in beside the model and regenerated from it by
   tools/check-local-extension-input.ts. *)

open Ocaml_quint_connect
module P = Lx_protocol
module B = Lx_protocol.Bounds
module S = Lx_server
module Rpc = Mesh_jsonl_rpc

let spec = "lx_input.qnt"

let traces =
  [
    "lx_input_revokeInHand.itf.json";
    "lx_input_regrantNoRevive.itf.json";
    "lx_input_regrantWhileBegun.itf.json";
    "lx_input_newGrantWrites.itf.json";
    "lx_input_reductionResolvesQueue.itf.json";
    "lx_input_relaunchNoCarry.itf.json";
    "lx_input_retireWhileAttaching.itf.json";
    "lx_input_outputAlone.itf.json";
    "lx_input_revokeWhileBegun.itf.json";
    "lx_input_unpairMidWrite.itf.json";
    "lx_input_stopAnswersAll.itf.json";
    "lx_input_logoutAll.itf.json";
    "lx_input_random_0.itf.json";
    "lx_input_random_1.itf.json";
    "lx_input_random_2.itf.json";
    "lx_input_random_3.itf.json";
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

type env = {
  sw : Eio.Switch.t;
  real : float Eio.Time.clock_ty Eio.Resource.t;
  net : [ `Generic | `Unix ] Eio.Net.ty Eio.Resource.t;
}

let current_env : env option ref = ref None

let incarnation = function 1 -> Lx_vectors.alpha | _ -> Lx_vectors.alpha_again

let credential c =
  { P.client_id = "lx-model-" ^ c; secret = String.make B.secret_length (if c = "a" then 'A' else 'B') }

(* An input held by the host double: [start] lets it call [check], [answer]
   lets it answer (true: the host takes the bytes). *)
type gate = {
  g_session : P.session;
  start : unit Eio.Promise.u;
  answer : bool Eio.Promise.u;
}

type client = {
  name : string;
  mutable reader : Rpc.Reader.t option;
  mutable writer : Rpc.Writer.t option;
  mutable close : unit -> unit;
  mutable next_req : int;
}

type t = {
  env : env;
  dir : string;
  binding : string ref;
  live : S.live list ref;
  mock : Eio_mock.Clock.t;
  gates : (int, gate) Hashtbl.t;  (** by model request *)
  begun : int list ref;  (** the frames the host saw begun, latest first *)
  typed : int list ref;  (** the inputs the host accepted *)
  server : S.t;
  socket_path : string;
  clients : client list;
  by_req : (string * int, int) Hashtbl.t;  (** (client, req) -> model request *)
  seen : (int, string) Hashtbl.t;  (** the answer each client read *)
  mutable result : string;
  mutable stopped : bool;
}

let marker n = Printf.sprintf "<K%d>" n

let request_of data =
  try Scanf.sscanf data "<K%d>" Fun.id with _ -> failf "an input without a marker: %S" data

let config ~socket_path ~store_path ~binding ~live ~gates ~begun ~typed ~mock =
  let is_live session = List.exists (fun (l : S.live) -> l.session = session) !live in
  {
    S.socket_path;
    store_path;
    binding = (fun () -> Some !binding);
    live = (fun () -> Some !live);
    project_client_id = None;
    upload = None;
    describe_document = None;
    document = None;
    project = (fun _ -> Error `Unavailable);
    observe = (fun ~sw:_ _ ~replay:_ -> Error `Denied);
    peer = S.socket_peer;
    process = (fun _ -> None);
    ancestors = (fun _ -> []);
    clock = (mock :> float Eio.Time.clock_ty Eio.Resource.t);
    now = (fun () -> 1764950000.);
    random =
      (let state = Random.State.make [| 630 |] in
       fun n -> String.init n (fun _ -> Char.chr (Random.State.int state 256)));
    log = ignore;
    hello_seconds = B.hello_seconds;
    pairing_seconds = float_of_int B.pairing_seconds;
    write =
      (fun ~sw:_ session ->
        if not (is_live session) then Error `Denied
        else
          Ok
            {
              S.input =
                (fun ~deadline:_ ~check data ->
                  let k = request_of data in
                  let started, start = Eio.Promise.create () in
                  let answered, answer = Eio.Promise.create () in
                  Hashtbl.replace gates k { g_session = session; start; answer };
                  Eio.Promise.await started;
                  if not (check ()) then begin
                    Hashtbl.remove gates k;
                    `Not_begun
                  end
                  else begin
                    (* the frame is begun: what follows is the host's *)
                    begun := k :: !begun;
                    let ok = Eio.Promise.await answered in
                    Hashtbl.remove gates k;
                    if not ok then `Refused "input_pending"
                    else if is_live session then begin
                      typed := k :: !typed;
                      `Done
                    end
                    else `Closed
                  end);
              resize =
                (fun ~deadline:_ ~check:_ ~rows:_ ~cols:_ -> failwith "the model sends no resize");
              close = ignore;
            });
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

let input_result line =
  let limits =
    { Mesh_jsonl_value.max_bytes = P.Bounds.response_line_bytes;
      max_depth = 32; invalid_utf8 = Mesh_jsonl_value.Reject }
  in
  match Mesh_jsonl_rpc_envelope.decode_frame limits line with
  | Error _ -> Error "invalid reply envelope"
  | Ok frame -> (
      match P.decode_frame ~op:"input.send" frame with
      | Ok (P.Reply P.Written) -> Ok "written"
      | Ok (P.Failure (code, _)) -> Ok (P.code_to_string code)
      | Ok _ -> Error "expected a final input.send reply"
      | Error reason -> Error reason)

let disconnected c =
  c.reader <- None;
  c.writer <- None

(* An answer to an input.send (other frames are ignored); one answer per
   request. *)
let dispatch w c line =
  let j = Yojson.Safe.from_string line in
  match member "req" j with
  | `Int req -> (
      match Hashtbl.find_opt w.by_req (c.name, req) with
      | Some k ->
          if Hashtbl.mem w.seen k then failf "request %d answered twice: %s" k (Yojson.Safe.to_string j);
          (match input_result line with
          | Ok result -> Hashtbl.replace w.seen k result
          | Error reason -> failf "request %d: %s" k reason)
      | None -> ())
  | _ -> ()

let read_frames w c ~quiet ~until_eof =
  match c.reader with
  | None -> ()
  | Some reader ->
      let rec go () =
        match
          Eio.Time.with_timeout w.env.real quiet (fun () ->
              Ok
                (match Rpc.Reader.next reader with
                | None -> `Eof
                | Some (Mesh_jsonl_lines.Line l) -> `Frame l
                | Some Mesh_jsonl_lines.Too_long -> failwith "a frame over the bound"
                | exception Eio.Io _ -> `Eof))
        with
        | Ok (`Frame j) ->
            dispatch w c j;
            go ()
        | Ok `Eof -> disconnected c
        | Error `Timeout ->
            if until_eof then failf "client %s: the connection stays open after the stop" c.name
      in
      go ()

let pump_all w =
  settle w.env;
  List.iter (fun c -> read_frames w c ~quiet:0.1 ~until_eof:false) w.clients

let connect w c =
  let flow = Eio.Net.connect ~sw:w.env.sw w.env.net (`Unix w.socket_path) in
  c.reader <- Some (Rpc.Reader.create ~max_line_bytes:B.response_line_bytes flow);
  c.writer <- Some (Rpc.Writer.create ~max_line_bytes:(1 lsl 20) flow);
  c.close <- (fun () -> try Eio.Flow.shutdown flow `All with Eio.Io _ -> ());
  let cred = credential c.name in
  ignore
    (request c "hello"
       [
         ("versions", `List [ `Int 1 ]);
         ("client", `String "model");
         ("credential", `Assoc [ ("client_id", `String cred.client_id); ("secret", `String cred.secret) ]);
         ("features", `List [ `String P.feature_input_send; `String P.feature_terminal_resize ]);
       ]);
  settle w.env

(* ------------------------------------------------------------- creation *)

let create () =
  let env = match !current_env with Some e -> e | None -> failwith "no Eio environment" in
  let dir = Filename.temp_dir ~temp_dir:(Filename.get_temp_dir_name ()) "lxi" "" in
  Unix.chmod dir 0o700;
  let run = Filename.concat dir "run" in
  Unix.mkdir run 0o700;
  let store_path = Filename.concat dir "local-clients.json" in
  let binding = ref "binding-0" in
  (* a holds input and resize on the first incarnation; b holds output only *)
  let client c rights =
    let cred = credential c in
    {
      Lx_store.client_id = cred.client_id;
      label = "model-" ^ c;
      secret_hash = Lx_store.hash_secret cred.secret;
      paired_at = 1.;
      grants = [ { Lx_store.session = incarnation 1; rights } ];
    }
  in
  (match
     Lx_store.save ~path:store_path
       {
         Lx_store.binding = !binding;
         clients = [ client "a" [ P.List; P.Input; P.Resize ]; client "b" [ P.List; P.Output ] ];
       }
   with
  | Ok () -> ()
  | Error m -> failwith m);
  let live = ref [ { S.session = incarnation 1; agent = Some "claude"; pid = None } ] in
  let gates = Hashtbl.create 8 and begun = ref [] and typed = ref [] in
  let mock = Eio_mock.Clock.make () in
  let socket_path = Filename.concat run "session-mesh/extension-7.sock" in
  let server =
    match
      S.start ~sw:env.sw (config ~socket_path ~store_path ~binding ~live ~gates ~begun ~typed ~mock)
    with
    | Ok t -> t
    | Error m -> failwith m
  in
  let w =
    {
      env;
      dir;
      binding;
      live;
      mock;
      gates;
      begun;
      typed;
      server;
      socket_path;
      clients =
        List.map (fun name -> { name; reader = None; writer = None; close = ignore; next_req = 0 }) [ "a"; "b" ];
      by_req = Hashtbl.create 8;
      seen = Hashtbl.create 8;
      result = "ok";
      stopped = false;
    }
  in
  List.iter (connect w) w.clients;
  w

(* every input still held at the host double goes on, and the host takes it *)
let release_all w =
  Hashtbl.iter
    (fun _ g ->
      ignore (Eio.Promise.try_resolve g.start ());
      ignore (Eio.Promise.try_resolve g.answer true))
    (Hashtbl.copy w.gates)

let close w =
  List.iter (fun c -> c.close ()) w.clients;
  release_all w;
  settle w.env;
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
      List.filter
        (fun r -> List.mem (Itf.Value.Str (P.right_to_string r)) l)
        [ P.List; P.Output; P.Replay; P.Input; P.Resize ]
  | _ -> failwith "a set of rights was expected"

let act_of (step : Itf.Step.t) =
  match
    List.find_opt (fun (k, _) -> k = "act" || String.ends_with ~suffix:"::act" k) step.Itf.Step.bindings
  with
  | Some (_, Itf.Value.Record fields) -> fields
  | _ -> failwith "the step has no act"

let gate w k =
  match Hashtbl.find_opt w.gates k with
  | Some g -> g
  | None -> failf "request %d is not held at the host" k

let do_step w (step : Itf.Step.t) =
  let a = act_of step in
  let name = str (field a "name") in
  let withdrawn = S.For_test.withdrawal_probe w.server in
  w.result <- "ok";
  (match name with
  | "init" -> ()
  | "send" ->
      let c = client w (str (field a "client")) in
      let k = int (field a "req") in
      let session = incarnation (int (field a "inc")) in
      let req =
        request c "input.send"
          [
            ("session", `Assoc [ ("name", `String session.name); ("created", `Float session.created) ]);
            ("data", `String (Base64.encode_string (marker k)));
          ]
      in
      Hashtbl.replace w.by_req (c.name, req) k
  | "begin" ->
      let k = int (field a "req") in
      let g = gate w k in
      if g.g_session <> incarnation (int (field a "inc")) then
        failf "request %d reached the host on another incarnation" k;
      Eio.Promise.resolve g.start ()
  | "answer" ->
      let k = int (field a "req") in
      let g = gate w k in
      if not (List.mem k !(w.begun)) then failf "request %d answered by the host before its frame" k;
      Eio.Promise.resolve g.answer (bool (field a "ok"))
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
  | "relaunch" ->
      let next = int (field a "inc") in
      w.live := [ { S.session = incarnation next; agent = Some "claude"; pid = None } ];
      (* the listing that retires the old incarnation, by a paired client *)
      let lister = str (field a "client") in
      if lister <> "" then ignore (request (client w lister) "sessions.list" [])
  | "stop" ->
      w.stopped <- true;
      Eio.Fiber.both
        (fun () -> S.stop w.server)
        (fun () ->
          settle w.env;
          release_all w;
          Eio.Fiber.List.iter (fun c -> read_frames w c ~quiet:10. ~until_eof:true) w.clients)
  | other -> failf "unknown action %s" other);
  (match name with
  | "grant" | "unpair" | "logout_all" when not (withdrawn ()) ->
      failf "%s returned before resolving withdrawn requests" name
  | _ -> ());
  pump_all w;
  (* A waiting host callback has already entered the writer. Two such
     callbacks for one client and incarnation must never overlap, even
     when the first writer was closed by a grant change. *)
  let active = Hashtbl.create 4 in
  Hashtbl.iter
    (fun (client, _) k ->
      match Hashtbl.find_opt w.gates k with
      | None -> ()
      | Some gate ->
          let key = (client, gate.g_session) in
          if Hashtbl.mem active key then
            failf "requests %d and %d overlap at the host" (Hashtbl.find active key) k;
          Hashtbl.add active key k)
    w.by_req

(* A hang blocks every fiber, timers included: the alarm turns it into a
   failure of the replay. *)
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
  let answers =
    Hashtbl.fold
      (fun _ k acc ->
        (Model_value.int k, Model_value.str (Option.value (Hashtbl.find_opt w.seen k) ~default:"")) :: acc)
      w.by_req []
  in
  [
    ( "obs",
      Model_value.record
        [
          ("result", Model_value.str w.result);
          ("answers", Model_value.map answers);
          ("begun", Model_value.list (List.rev_map Model_value.int !(w.begun)));
          ("typed", Model_value.set (List.map Model_value.int !(w.typed)));
        ] );
  ]

let projection = [ ("obs", Projection.whole) ]

let () =
  if Result.is_ok (input_result {|{"v":1,"req":1}|}) then
    failwith "a request number alone cannot confirm a write";
  Sys.set_signal Sys.sigalrm
    (Sys.Signal_handle
       (fun _ ->
         prerr_endline "lx_input replay: a step made no progress within 60 s";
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
  | Ok () -> Printf.printf "lx_input: %d model traces replayed on the listener\n%!" (List.length traces)
  | Error message ->
      prerr_endline message;
      exit 1
