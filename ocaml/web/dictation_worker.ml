(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

type disabled =
  | Not_configured
  | Invalid_configuration
  | Runtime_unavailable
  | Startup_timeout
  | Worker_failed

let reason = function
  | Not_configured -> "not_configured"
  | Invalid_configuration -> "invalid_configuration"
  | Runtime_unavailable -> "runtime_unavailable"
  | Startup_timeout -> "startup_timeout"
  | Worker_failed -> "worker_failed"

type refusal = Generation_changed | Unavailable

type worker = {
  socket : string;
  key : string;
  mutable confirmed : string option;
}

type exchange =
  socket:string ->
  meth:[ `Get | `Post ] ->
  path:string ->
  headers:(string * string) list ->
  body:Reverse_proxy.private_body ->
  (int * string, [ `Unavailable ]) result

type t = {
  mutable worker : (worker, disabled) result;
  mutable stop : unit -> unit;
  generation : unit -> Mesh_generation.t option;
  slots : Eio.Semaphore.t;
  sync_lock : Eio.Mutex.t;
  await_slot : unit -> (unit, [ `Timeout ]) result;
  timeout_sync :
    float -> (unit -> (unit, refusal) result) -> (unit, refusal) result;
  exchange : exchange;
}

let response_max = 128 * 1024
let state t = Result.map (fun _ -> ()) t.worker
let generation t = t.generation ()
let shutdown t = t.stop ()

exception Launch_failed of disabled

let launch_directory path =
  let name = Filename.basename path in
  String.starts_with ~prefix:"mesh-dictation-" name
  && path = Filename.concat "/tmp" name

let owned ~kind ~mode path =
  let stat = Unix.lstat path in
  if
    stat.Unix.st_kind = kind
    && stat.st_uid = Unix.getuid ()
    && stat.st_perm = mode
  then stat
  else raise (Launch_failed Worker_failed)

let cleanup_directory = function
  | None -> ()
  | Some (path, device, inode) -> (
      try
        let stat = owned ~kind:Unix.S_DIR ~mode:0o700 path in
        if stat.Unix.st_dev = device && stat.st_ino = inode then (
          let socket = Filename.concat path "worker.sock" in
          (try Unix.unlink socket
           with Unix.Unix_error (Unix.ENOENT, _, _) -> ());
          Unix.rmdir path)
      with Unix.Unix_error _ | Launch_failed _ -> ())

let principal key (generation : Mesh_generation.t) =
  Digestif.SHA256.hmac_string ~key
    (Printf.sprintf "mesh:%d" (generation :> int))
  |> Digestif.SHA256.to_hex

let credential_headers key principal =
  [
    ("X-Mesh-Bridge", Cstruct.to_hex_string (Cstruct.of_string key));
    ("X-Mesh-Principal", principal);
  ]

let handshake_field br field =
  let line = Eio.Buf_read.line br in
  if line = "invalid_configuration" then
    raise (Launch_failed Invalid_configuration);
  match Pyjson.decode_unique ~max_bytes:256 line with
  | Ok (`Assoc [ (key, `String value) ]) when key = field -> value
  | Ok _ | Error _ -> raise (Launch_failed Worker_failed)

let within clock seconds run =
  match Eio.Time.with_timeout clock seconds (fun () -> Ok (run ())) with
  | Ok result -> result
  | Error `Timeout -> raise (Launch_failed Startup_timeout)

let close flow = try Eio.Flow.close flow with Eio.Io _ -> ()

let spawn ~sw ~mgr ~clock ~install_dir ~inventory ~node ~env ~key ~principal use
    =
  let in_r, in_w = Eio_unix.pipe sw and out_r, out_w = Eio_unix.pipe sw in
  let null =
    Eio_unix.Fd.of_unix ~sw ~close_unix:true
      (Unix.openfile "/dev/null" [ Unix.O_WRONLY; Unix.O_CLOEXEC ] 0)
  in
  let fd flow =
    match Eio_unix.Resource.fd_opt flow with
    | Some fd -> fd
    | None -> raise (Launch_failed Runtime_unavailable)
  in
  let process =
    try
      Eio_unix.Process.spawn_unix ~sw mgr ~env
        ~fds:
          [
            (0, fd in_r, `Blocking);
            (1, fd out_w, `Blocking);
            (2, null, `Blocking);
          ]
        [ node; Filename.concat install_dir "backend/dictation-service.cjs" ]
    with Eio.Io _ | Unix.Unix_error _ ->
      raise (Launch_failed Runtime_unavailable)
  in
  let directory = ref None in
  let finish () =
    Eio.Cancel.protect (fun () ->
        close in_w;
        let await seconds =
          Eio.Time.with_timeout clock seconds (fun () ->
              Ok (Eio.Process.await process))
        in
        Fun.protect
          ~finally:(fun () -> cleanup_directory !directory)
          (fun () ->
            match await 3. with
            | Ok _ -> ()
            | Error `Timeout ->
                (* The child can exit after the timeout and before the signal. *)
                (try Eio.Process.signal process Sys.sigkill
                 with Unix.Unix_error (Unix.ESRCH, _, _) -> ());
                ignore (await 1.)))
  in
  Fun.protect ~finally:finish (fun () ->
      close in_r;
      close out_w;
      Eio_unix.Fd.close null;
      let bootstrap =
        Pyjson.wire
          (`Assoc
             [
               ("inventory", `String inventory);
               ("parent", `Int (Unix.getpid ()));
               ( "secret",
                 `String (Cstruct.to_hex_string (Cstruct.of_string key)) );
               ("principal", `String principal);
             ])
        ^ "\n"
      in
      (* Even if stdin has closed, read the worker's bounded configuration
         verdict before classifying it as a generic failure. *)
      let pipe_failed =
        try
          within clock 1. (fun () -> Eio.Flow.copy_string bootstrap in_w);
          false
        with Eio.Io _ -> true
      in
      let br = Eio.Buf_read.of_flow ~max_size:257 out_r in
      let path = within clock 5. (fun () -> handshake_field br "directory") in
      if not (launch_directory path) then raise (Launch_failed Worker_failed);
      let stat = owned ~kind:Unix.S_DIR ~mode:0o700 path in
      directory := Some (path, stat.st_dev, stat.st_ino);
      if pipe_failed then raise (Launch_failed Worker_failed);
      let socket = within clock 5. (fun () -> handshake_field br "socket") in
      if socket <> Filename.concat path "worker.sock" then
        raise (Launch_failed Worker_failed);
      ignore (owned ~kind:Unix.S_SOCK ~mode:0o600 socket);
      use process socket)

let start ~sw ~mgr ~net ~clock ~install_dir ~inventory ~getenv ~environ
    ~generation ~random_bytes =
  let slots = Eio.Semaphore.make 32 in
  let t =
    {
      worker = Error Not_configured;
      stop = ignore;
      generation;
      slots;
      sync_lock = Eio.Mutex.create ();
      await_slot =
        (fun () ->
          Eio.Time.with_timeout clock 0.05 (fun () ->
              Eio.Semaphore.acquire slots;
              Ok ()));
      timeout_sync =
        (fun seconds run ->
          match Eio.Time.with_timeout clock seconds (fun () -> Ok (run ())) with
          | Ok answer -> answer
          | Error `Timeout -> Error Unavailable);
      exchange =
        (fun ~socket ~meth ~path ~headers ~body ->
          Reverse_proxy.private_json ~net ~clock ~socket ~meth ~path ~headers
            ~body ~max:response_max);
    }
  in
  let disable why =
    t.worker <- Error why;
    prerr_endline ("mesh-web: dictation disabled: " ^ reason why)
  in
  (match getenv "MESH_WHISPER_URL" with
  | None | Some "" -> ()
  | Some _ ->
      let ready, notify_ready = Eio.Promise.create () in
      let stop, request_stop = Eio.Promise.create () in
      let stopped, notify_stopped = Eio.Promise.create () in
      t.stop <-
        (fun () ->
          Eio.Promise.try_resolve request_stop () |> ignore;
          Eio.Promise.await stopped);
      Eio.Fiber.fork_daemon ~sw (fun () ->
          Fun.protect
            ~finally:(fun () ->
              ignore (Eio.Promise.try_resolve notify_ready ());
              Eio.Promise.resolve notify_stopped ())
            (fun () ->
              try
                let candidate =
                  match getenv "MESH_NODE" with
                  | None -> "node"
                  | Some path when not (Filename.is_relative path) -> path
                  | Some _ -> raise (Launch_failed Invalid_configuration)
                in
                let env =
                  environ |> Array.to_list
                  |> List.filter (fun entry ->
                      String.starts_with ~prefix:"PATH=" entry
                      || String.starts_with ~prefix:"MESH_WHISPER_" entry)
                  |> Array.of_list |> Eio.Process.Env.of_array
                in
                let key =
                  try random_bytes 32
                  with Failure _ -> raise (Launch_failed Worker_failed)
                in
                if String.length key <> 32 then
                  raise (Launch_failed Worker_failed);
                let initial =
                  match generation () with
                  | Some g -> principal key g
                  | None -> raise (Launch_failed Worker_failed)
                in
                Eio.Switch.run @@ fun child_sw ->
                spawn ~sw:child_sw ~mgr ~clock ~install_dir ~inventory
                  ~node:candidate ~env ~key ~principal:initial
                  (fun process socket ->
                    t.worker <- Ok { socket; key; confirmed = Some initial };
                    Eio.Promise.resolve notify_ready ();
                    match
                      Eio.Fiber.first
                        (fun () ->
                          ignore (Eio.Process.await process);
                          `Exited)
                        (fun () ->
                          Eio.Promise.await stop;
                          `Stopping)
                    with
                    | `Exited -> disable Worker_failed
                    | `Stopping -> t.worker <- Error Worker_failed)
              with
              | Launch_failed why -> disable why
              | End_of_file | Eio.Buf_read.Buffer_limit_exceeded | Eio.Io _
              | Unix.Unix_error _ ->
                  disable Worker_failed);
          `Stop_daemon);
      Eio.Promise.await ready);
  t

let stable t expected = generation t = Some expected

let exchange t worker ~meth ~path ~headers ~body =
  match t.exchange ~socket:worker.socket ~meth ~path ~headers ~body with
  | Error `Unavailable -> Error Unavailable
  | Ok (status, data) -> (
      match Pyjson.decode_unique ~max_bytes:response_max data with
      | Ok json -> Ok (status, json)
      | Error _ -> Error Unavailable)

let uuid s =
  String.length s = 36
  && String.to_seqi s
     |> Seq.for_all (fun (i, c) ->
         if List.mem i [ 8; 13; 18; 23 ] then c = '-'
         else match c with '0' .. '9' | 'a' .. 'f' -> true | _ -> false)

let principal_hex =
  Pyjson.is_ascii_set ~min:64 ~max:64 (function
    | '0' .. '9' | 'a' .. 'f' -> true
    | _ -> false)

let epoch_state = function
  | Ok (200, `Assoc fields) -> (
      match List.sort compare fields with
      | [ ("epoch", `String epoch); ("principal", `String principal) ]
        when uuid epoch && principal_hex principal ->
          Some (epoch, principal)
      | _ -> None)
  | Ok _ | Error _ -> None

let sync t expected ~seconds =
  t.timeout_sync seconds (fun () ->
      (* A timeout leaves [confirmed] unset, so the lock remains usable. *)
      Eio.Mutex.use_ro t.sync_lock (fun () ->
          if not (stable t expected) then Error Generation_changed
          else
            match t.worker with
            | Error _ -> Error Unavailable
            | Ok worker ->
                let selected = principal worker.key expected in
                if worker.confirmed = Some selected then Ok ()
                else (
                  worker.confirmed <- None;
                  let headers =
                    credential_headers worker.key selected
                    @ [ ("Content-Type", "application/json") ]
                  in
                  let exchange meth body =
                    exchange t worker ~meth ~path:"/internal/principal" ~headers
                      ~body:(Reverse_proxy.Bytes body)
                  in
                  let rec rotate attempts =
                    if not (stable t expected) then Error Generation_changed
                    else if attempts = 0 then Error Unavailable
                    else
                      match epoch_state (exchange `Get "") with
                      | Some (epoch, _) when stable t expected -> (
                          let body =
                            Pyjson.wire
                              (`Assoc [ ("expected_epoch", `String epoch) ])
                          in
                          match epoch_state (exchange `Post body) with
                          | Some (next, written)
                            when written = selected && next <> epoch
                                 && stable t expected ->
                              worker.confirmed <- Some selected;
                              Ok ()
                          | _ -> rotate (attempts - 1))
                      | _ -> rotate (attempts - 1)
                  in
                  rotate 2)))

let sync_principal t generation = sync t generation ~seconds:2.

let confirm_current t =
  match generation t with
  | None -> ()
  | Some expected -> ignore (sync t expected ~seconds:1.)

type slot = { supervisor : t; mutable active : bool }

let with_slot t run =
  match t.await_slot () with
  | Error `Timeout -> Error `Busy
  | Ok () ->
      let slot = { supervisor = t; active = true } in
      Fun.protect
        ~finally:(fun () ->
          slot.active <- false;
          Eio.Semaphore.release t.slots)
        (fun () -> Ok (run slot))

type upload_claim = Upload_claim of string
type commit_claim = Commit_claim of string

let claim phase = function
  | `Assoc fields -> (
      match List.sort compare fields with
      | [ ("claim", `String claim); ("next", `String next) ]
        when next = phase
             && Pyjson.is_ascii_set ~min:1 ~max:512
                  (function
                    | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' ->
                        true
                    | _ -> false)
                  claim ->
          Some claim
      | _ -> None)
  | _ -> None

let upload_claim payload =
  Option.map (fun s -> Upload_claim s) (claim "upload" payload)

let commit_claim payload =
  Option.map (fun s -> Commit_claim s) (claim "commit" payload)

type operation =
  | Config
  | Lookup_request of string
  | Job of string
  | Cancel of string
  | Settle of string
  | Prepare
  | Upload of upload_claim
  | Commit of commit_claim

let endpoint = function
  | Config -> (`Get, "/api/transcribe/config", [])
  | Lookup_request id -> (`Get, "/api/transcribe/request/" ^ id, [])
  | Job id -> (`Get, "/api/transcribe/" ^ id, [])
  | Cancel id -> (`Post, "/api/transcribe/" ^ id ^ "/cancel", [])
  | Settle id -> (`Post, "/api/transcribe/" ^ id ^ "/settle", [])
  | Prepare -> (`Post, "/internal/relay/start", [])
  | Upload (Upload_claim claim) ->
      (`Post, "/internal/relay/upload", [ ("X-Mesh-Relay-Claim", claim) ])
  | Commit (Commit_claim claim) ->
      (`Post, "/internal/relay/commit", [ ("X-Mesh-Relay-Claim", claim) ])

let relay slot expected operation ~headers ~body =
  let t = slot.supervisor in
  if not slot.active then Error Unavailable
  else if not (stable t expected) then Error Generation_changed
  else
    match t.worker with
    | Error _ -> Error Unavailable
    | Ok worker ->
        let current = principal worker.key expected in
        if worker.confirmed <> Some current then Error Unavailable
        else
          let meth, path, extra = endpoint operation in
          let headers =
            List.filter_map
              (fun (name, value) ->
                match String.lowercase_ascii name with
                | ( "content-type" | "x-mesh-dictation-client"
                  | "x-mesh-session" | "x-mesh-created" | "x-mesh-request-id" )
                  as safe ->
                    Some (safe, value)
                | _ -> None)
              headers
          in
          let headers =
            (* aiohttp supplies this media type when its body payload does
               not name one. The worker distinguishes it from a missing
               Content-Type on an upload. *)
            if List.mem_assoc "content-type" headers then headers
            else ("content-type", "application/octet-stream") :: headers
          in
          let body =
            match body with
            | None -> Reverse_proxy.Bytes ""
            | Some source -> Reverse_proxy.Pieces_from source
          in
          let answer =
            exchange t worker ~meth ~path ~body
              ~headers:(credential_headers worker.key current @ headers @ extra)
          in
          if stable t expected then answer else Error Generation_changed
