(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

let crash m = raise (G7b_py.Crash m)
let str = function `String s -> s | other -> G7b_py.to_str other

(* /proc, as accountswitch reads it *)
module Proc = struct
  let euid = Unix.geteuid

  let stat path =
    match Unix.stat path with
    | s -> Ok { Account_context.uid = s.Unix.st_uid; dev = s.st_dev; ino = s.st_ino; is_dir = s.st_kind = Unix.S_DIR }
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other

  let read path ~max =
    match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Account_context.Not_found
    | exception Unix.Unix_error _ -> Error Account_context.Other
    | fd ->
        Fun.protect
          ~finally:(fun () -> Unix.close fd)
          (fun () ->
            let b = Buffer.create 4096 and chunk = Bytes.create 65536 in
            let rec loop () =
              if Buffer.length b >= max then Ok (Buffer.contents b)
              else
                match Unix.read fd chunk 0 (min 65536 (max - Buffer.length b)) with
                | 0 -> Ok (Buffer.contents b)
                | k ->
                    Buffer.add_subbytes b chunk 0 k;
                    loop ()
                | exception Unix.Unix_error _ -> Error Account_context.Other
            in
            loop ())

  let list_dir path =
    match Sys.readdir path with names -> Ok (Array.to_list names) | exception Sys_error _ -> Error Account_context.Other
end

module Ctx = Account_context.Make (Proc)

let environ_json pairs = `Assoc (List.map (fun (k, v) -> (k, `String v)) pairs)
let environ_of_json = function `Assoc l -> List.map (fun (k, v) -> (k, str v)) l | _ -> []

(* [_profile_environ(context, agent)] *)
let profile_environ ~process_env context =
  match Launch_effects.profile_of_json context with
  | Some p -> Launch_effects.profile_environ ~environ:process_env p
  | None -> crash "KeyError: a launch context without its env and unset"

(* accountswitch.opencode_profiles_idle(roots): os.stat of a root that is not a path is a TypeError *)
let profiles_idle roots =
  let roots = List.map (function `String r -> r | _ -> crash "TypeError: stat: path should be string") roots in
  Ctx.opencode_profiles_idle ~proc_root:"/proc" ~roots

(* agentmcp.opencode_resolved(environ): (executable, int(version.split(".", 1)[0])) *)
let resolved lh cache environ =
  let env = Lh_types.Env.of_list environ in
  match Lh_opencode.resolved lh cache env with
  | None, _ -> (`Null, `Null)
  | Some exe, Lh_opencode.V1 -> (`String exe, `Int 1)
  | Some exe, Lh_opencode.V2 -> (`String exe, `Int 2)
  | Some exe, (Lh_opencode.Not_found | Lh_opencode.Unreadable) -> (`String exe, `Null)
  | Some exe, Lh_opencode.Unsupported -> (
      match Lh_opencode.version lh cache exe env with
      | None -> (`String exe, `Null)
      | Some v ->
          let first = match String.index_opt v '.' with Some i -> String.sub v 0 i | None -> v in
          (`String exe, match int_of_string_opt first with Some n -> `Int n | None -> `Intlit first))

(* agentmcp.opencode_version(executable, environ): os.path.realpath of a value that is not a path raises *)
let version lh cache executable environ =
  match executable with
  | `String exe -> (
      match Lh_opencode.version lh cache exe (Lh_types.Env.of_list environ) with Some v -> `String v | None -> `Null)
  | _ -> crash "TypeError: expected str, bytes or os.PathLike object"

let fsync_dir dir =
  let fd = Unix.openfile dir [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
  Fun.protect ~finally:(fun () -> Unix.close fd) (fun () -> Unix.fsync fd)

(* the scratch runtime is the server's own folder: a link inside is removed, never followed; a folder the helper
   left closed is opened to its owner first, as TemporaryDirectory's cleanup does *)
let rec remove_tree path =
  match Unix.lstat path with
  | { st_kind = Unix.S_DIR; st_perm; _ } ->
      if st_perm land 0o700 <> 0o700 then Unix.chmod path (st_perm lor 0o700);
      Array.iter (fun name -> remove_tree (Filename.concat path name)) (Sys.readdir path);
      Unix.rmdir path
  | { st_kind = Unix.S_REG | Unix.S_LNK | Unix.S_CHR | Unix.S_BLK | Unix.S_FIFO | Unix.S_SOCK; _ } -> Unix.unlink path
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> ()

let log line =
  print_endline line;
  flush stdout

(* [_carry_fenced_opencode]'s storage: the receipts folder (private, of this user, not a link), CONF_DIR synced,
   then a TemporaryDirectory holding source and target, removed when the carry returned *)
let with_transfer_storage ~conf_dir f =
  let blocking g = Eio_unix.run_in_systhread ~label:"opencode-transfer" g in
  let made =
    blocking (fun () ->
        try
          let receipts = Filename.concat conf_dir "opencode-transfer-receipts" in
          (try Unix.mkdir receipts 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
          let info = Unix.lstat receipts in
          if info.st_kind <> Unix.S_DIR || info.st_uid <> Unix.geteuid () || info.st_perm land 0o077 <> 0 then
            failwith "invalid receipt directory";
          fsync_dir conf_dir;
          let runtime = Filename.temp_dir ~perms:0o700 "mesh-opencode-transfer-" "" in
          match
            List.iter (fun d -> Unix.mkdir (Filename.concat runtime d) 0o700) [ "source"; "target" ]
          with
          | () -> Some (receipts, runtime)
          | exception e ->
              (try remove_tree runtime with Unix.Unix_error _ | Sys_error _ -> ());
              raise e
        with Unix.Unix_error _ | Sys_error _ | Failure _ -> None)
  in
  match made with
  | None -> None
  | Some (receipts, runtime) ->
      let cleanup () =
        try blocking (fun () -> remove_tree runtime)
        with (Unix.Unix_error _ | Sys_error _) as e ->
          log ("switch: OpenCode transfer runtime not removed: " ^ Printexc.to_string e)
      in
      Some
        (Fun.protect ~finally:(fun () -> Eio.Cancel.protect cleanup) (fun () ->
             f (receipts, Filename.concat runtime "source", Filename.concat runtime "target")))

let binding_json (b : Account_context.binding) =
  `Assoc [ ("process_pid", `Int b.pid); ("process_start", `String b.process_start) ]

(* accountswitch.process_environment(pid, selected) *)
let process_environment pid ~selected =
  match pid with
  | `Int p when p > 0 -> (
      match Ctx.process_environment ~proc_root:"/proc" ~pid:p ~selected with
      | Ok (values, b) -> Some (environ_json values, binding_json b)
      | Error _ -> None)
  | _ -> None

(* accountswitch.read_opencode_route(address, identity) *)
let read_route address identity =
  let field k = if G7b_py.is_dict identity then G7b_py.get_or_null identity k else `Null in
  match (address, field "process_pid", field "process_start") with
  | `String address, `Int pid, `String process_start when not (Filename.is_relative address) -> (
      match Listing_routes.read_opencode_route ~address ~pid ~process_start with
      | Some { Listing_routes.session; activity } ->
          let activity =
            match activity with
            | None -> `Null
            | Some `Idle -> `String "idle"
            | Some `Running -> `String "running"
            | Some `Pending -> `String "pending"
          in
          `List [ `String session; activity ]
      | None -> `Null)
  | _ -> `Null

(* accountswitch.opencode_resume_peer_matches(identity, observed, shell_pid, profile_environment, unset) *)
let peer_matches ~identity ~observed ~shell_pid ~env ~unset =
  let pid = G7b_py.item identity "process_pid" in
  let get k = G7b_py.get_or_null observed k in
  let shape =
    G7b_py.eq (get "pid") pid
    && G7b_py.eq (get "sid") shell_pid
    && G7b_py.eq (get "comm") (`String "opencode")
    && (match get "pgrp" with `Int p -> p > 0 | _ -> false)
    && G7b_py.eq (get "pgrp") (get "tpgid")
    && G7b_py.eq (get "incarnation") (G7b_py.item identity "process_start")
  in
  shape
  &&
  let expected = environ_of_json env in
  let unset = List.map str unset in
  match process_environment pid ~selected:(List.map fst expected @ unset) with
  | None -> false
  | Some (values, current) ->
      let value k = match G7b_py.get_or_null values k with `String v -> Some v | _ -> None in
      G7b_py.eq current identity
      && List.for_all (fun (k, v) -> value k = Some v) expected
      && not (List.exists (fun k -> match value k with Some v -> v <> "" | None -> false) unset)

let random_hex n =
  let raw = In_channel.with_open_bin "/dev/urandom" (fun ic -> really_input_string ic n) in
  String.concat "" (List.init n (fun i -> Printf.sprintf "%02x" (Char.code raw.[i])))

(* fsutil.atomic_write(path, text, mode=0o600, sync_dir=True) *)
let write_atomic path text =
  let dir = Filename.dirname path in
  (try Unix.mkdir dir 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
  let tmp = Filename.concat dir (Printf.sprintf ".%s.%s" (Filename.basename path) (random_hex 6)) in
  let fd = Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ] 0o600 in
  match
    Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
        let n = String.length text in
        let rec write off = if off < n then write (off + Unix.write_substring fd text off (n - off)) in
        write 0;
        Unix.fsync fd);
    Unix.chmod tmp 0o600;
    Unix.rename tmp path
  with
  | () -> fsync_dir dir
  | exception e ->
      (try Unix.unlink tmp with Unix.Unix_error _ -> ());
      raise e

(* ------------------------------------------------ opencode_resume_listener *)

external peer_credentials : Unix.file_descr -> int * int = "mesh_front_listing_peer_credentials"

(* asyncio's readuntil(b"\n") under limit=512, within [seconds]: the line with its newline, or None *)
let read_line fd ~seconds =
  let wire = Buffer.create 128 and chunk = Bytes.create 512 in
  let rec loop () =
    match String.index_opt (Buffer.contents wire) '\n' with
    | Some i -> Some (Buffer.sub wire 0 (i + 1))
    | None when Buffer.length wire > 512 -> None
    | None -> (
        match Unix.read fd chunk 0 512 with
        | 0 -> None
        | k ->
            Buffer.add_subbytes wire chunk 0 k;
            loop ()
        | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EWOULDBLOCK), _, _) ->
            Eio_unix.await_readable fd;
            loop ()
        | exception Unix.Unix_error (Unix.EINTR, _, _) -> loop ()
        | exception Unix.Unix_error _ -> None)
  in
  Eio.Fiber.first (fun () -> loop ()) (fun () ->
      Eio_unix.sleep seconds;
      None)

let resume_listener ?(read_seconds = 1.5) ?(report_seconds = 15.) ~operation ~conversation ~verify_peer body =
  let directory = Filename.temp_dir ~perms:0o700 "mesh-oc-" "" in
  let address = Filename.concat directory "resume.sock" in
  let socket = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
  Fun.protect
    ~finally:(fun () ->
      (try Unix.close socket with Unix.Unix_error _ -> ());
      try remove_tree directory with Unix.Unix_error _ | Sys_error _ -> ())
  @@ fun () ->
  Unix.bind socket (Unix.ADDR_UNIX address);
  Unix.listen socket 16;
  Unix.chmod address 0o600;
  Unix.set_nonblock socket;
  let report, resolve = Eio.Promise.create () in
  let checking = Eio.Mutex.create () in
  let euid = Unix.geteuid () in
  let receive fd =
    Fun.protect ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ()) @@ fun () ->
    try
    let pid, uid = peer_credentials fd in
    if uid = euid && pid > 0 then
      match read_line fd ~seconds:read_seconds with
      | Some wire when Account_context.resume_report_matches ~operation ~conversation wire -> (
          match Eio_unix.run_in_systhread ~label:"opencode-resume" (fun () -> process_environment (`Int pid) ~selected:[]) with
          | None -> ()
          | Some (_, identity) ->
              Eio.Mutex.use_ro checking (fun () ->
                  if
                    (not (Eio.Promise.is_resolved report))
                    && (match verify_peer identity with Ok verified -> verified | Error _ -> false)
                    && not (Eio.Promise.is_resolved report)
                  then (
                    (* a check that ended after the switch gave up (its checkpoint written under protection) is not
                       acknowledged: asyncio.shield raises the cancellation once the shielded write ended *)
                    Eio.Fiber.check ();
                    (try ignore (Unix.write_substring fd "ok\n" 0 3) with Unix.Unix_error _ -> ());
                    Eio.Promise.resolve resolve identity)))
      | Some _ | None -> ()
    with
    | Eio.Cancel.Cancelled _ as e -> raise e
    | e -> log ("switch: OpenCode resume report not read: " ^ Printexc.to_string e)
  in
  Eio.Switch.run @@ fun sw ->
  let rec accept () =
    match Unix.accept ~cloexec:true socket with
    | fd, _ ->
        Unix.set_nonblock fd;
        Eio.Fiber.fork_daemon ~sw (fun () ->
            receive fd;
            `Stop_daemon);
        accept ()
    | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EWOULDBLOCK | Unix.EINTR | Unix.ECONNABORTED), _, _) ->
        Eio_unix.await_readable socket;
        accept ()
    | exception Unix.Unix_error (e, _, _) ->
        (* as asyncio's server: logged, and the socket kept listening *)
        log ("switch: OpenCode resume listener: " ^ Unix.error_message e);
        Eio_unix.sleep 0.1;
        accept ()
  in
  Eio.Fiber.fork_daemon ~sw accept;
  match body address with
  | Error e -> Error e
  | Ok () ->
      Eio.Fiber.first
        (fun () ->
          ignore (Eio.Promise.await report);
          Ok ())
        (fun () ->
          Eio_unix.sleep report_seconds;
          Error (G7b_error.Crash "TimeoutError"))
