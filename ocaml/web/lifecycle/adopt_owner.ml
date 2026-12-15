(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* POST /api/adopt and the idle watcher: G7b_adopt.ENV on the front's effects. *)

open G7b_error

type t = {
  lifecycle : Front_lifecycle.t;
  launch : Launch_owner.t;
  sessions : unit -> Front_state.listing;
  idle : Listing_idle.t;
  pending_file : string;
  state : G7b_adopt.state;
  saves : Pending_save.t;
}

let in_thread f = Eio_unix.run_in_systhread ~label:"adopt" f

let log line =
  print_endline line;
  flush stdout

(* the listing's copy of PENDING and DONE, both keyed by str(pid) *)
let publish t =
  let pids = function
    | `Assoc l -> List.filter_map (fun (k, v) -> Option.map (fun pid -> (pid, v)) (int_of_string_opt k)) l
    | _ -> []
  in
  Listing_idle.publish t.idle
    ~pending:(List.map fst (pids (G7b_adopt.pending_json t.state)))
    ~moved:
      (List.filter_map
         (function pid, `String name -> Some (pid, name) | _, _ -> None)
         (pids (G7b_adopt.done_json t.state)))

(* discover.read_stat(pid) on Linux: None when /proc/<pid>/stat cannot be read *)
let proc_stat pid =
  match In_channel.with_open_bin (Printf.sprintf "/proc/%d/stat" pid) In_channel.input_all with
  | exception Sys_error _ -> Ok `Null
  | text -> (
      match Mesh_discover.Process_table.Proc_stat.parse (Mesh_discover.Process_table.Proc_stat.decode text) with
      | Ok st -> Ok (`List [ `String st.comm; `String st.state ])
      | Error `Malformed -> Error (Crash "ValueError: a /proc stat line that cannot be read"))

(* where /proc is absent, only kill(pid, 0) says whether the process is gone *)
let signalled_stat pid =
  match Unix.kill pid 0 with
  | () -> Ok (`List [ `String "?"; `String "?" ])
  | exception Unix.Unix_error (Unix.ESRCH, _, _) -> Ok `Null
  | exception Unix.Unix_error (Unix.EPERM, _, _) -> Ok (`List [ `String "?"; `String "?" ])
  | exception (Unix.Unix_error _ as e) -> Error (Os_error (Lifecycle_files.repr_error e))

let has_proc = lazy (Sys.file_exists "/proc/self/stat")

module Env (D : sig
  val t : t
end) : G7b_adopt.ENV = struct
  let t = D.t
  let deps = Launch_owner.deps t.launch
  let effects = Launch_owner.adopt_effects t.launch

  include (val Front_lifecycle.host t.lifecycle)

  let wall () = Unix.gettimeofday ()

  let client_policy = Client_registry.policy Mesh_clients.registry
  let idle_refusal = Client_registry.idle_refusal Mesh_clients.registry
  let looks_idle = Client_registry.looks_idle_json Mesh_clients.registry ~wall
  let resume_refusal = Client_registry.adoption_refusal Mesh_clients.registry

  let sleep seconds =
    Eio_unix.sleep seconds;
    Ok ()

  (* sessions(organisation_lock=...): {"mesh": [...], "external": [...]} of one round *)
  let sessions () =
    match t.sessions () with
    | listing ->
        Ok
          (`Assoc
            [
              ("mesh", `List listing.Front_state.rows);
              ("external", match List.assoc_opt "external" listing.top with Some e -> e | None -> `List []);
            ])
    | exception (Eio.Cancel.Cancelled _ as e) -> raise e
    | exception e -> Error (Crash ("sessions: " ^ Printexc.to_string e))

  (* str(Path.home()) *)
  let home () =
    match Launch_effects.path_home deps.process_env with
    | Some h -> h
    | None -> Mesh_pycompat.expanduser ~environ:deps.getenv "~"

  let is_dir p = try Sys.is_directory p with Sys_error _ -> false
  let allows_cwd = effects.allows_cwd
  let is_home_directory = effects.is_home_directory

  (* _resume_argv(agent): no account context *)
  let resume_argv agent =
    Launch_owner.resume_argv deps agent None

  type preparation = Launch_owner.preparation
  let prepare_session = Launch_owner.prepare_session t.launch

  (* os.kill(pid, SIGTERM): only a positive pid is signalled (0 or a negative pid would reach a process
     group); ProcessLookupError is the caught failure *)
  let terminate = function
    | `Int pid when pid > 0 -> (
        match Unix.kill pid Sys.sigterm with
        | () -> Ok `Sent
        | exception Unix.Unix_error (Unix.ESRCH, _, _) -> Ok `Gone
        | exception (Unix.Unix_error _ as e) -> Error (Os_error (Lifecycle_files.repr_error e)))
    | _ -> Error (Crash "ValueError: not a process id")

  let read_stat = function
    | `Int pid when pid > 0 -> if Lazy.force has_proc then proc_stat pid else signalled_stat pid
    | _ -> Error (Crash "TypeError: not a process id")

  let new_session ~prepared start = Launch_owner.new_prepared_session prepared start

  (* save_pending: the listing's copy first (DONE changes just before a save), then the file. The table
     written is the one in memory once the earlier writes ended (Pending_save), never the argument taken
     before: two saves at once (a request and the watcher) leave the newest table on disk. *)
  let save_pending (_ : Yojson.Safe.t) =
    publish t;
    match Pending_save.save t.saves ~snapshot:(fun () -> Py_json.dumps (G7b_adopt.pending_json t.state)) with
    | Ok () -> Ok ()
    | Error e -> Error (Os_error e)

  let log = log
end

let create ~lifecycle ~launch ~sessions ~idle () =
  let conf = Lifecycle_stores.conf_dir_path (Front_lifecycle.conf_dir lifecycle) in
  let pending_file = Filename.concat conf "pending.json" in
  let write text = in_thread (fun () -> Lifecycle_files.atomic_write ~mode:0o600 pending_file text) in
  let t =
    {
      lifecycle;
      launch;
      sessions;
      idle;
      pending_file;
      state = G7b_adopt.create ();
      saves = Pending_save.create ~write;
    }
  in
  (* load_pending: an OSError or text that is not JSON (ValueError) leaves nothing pending *)
  let read () =
    Ok
      (match in_thread (fun () -> Lifecycle_files.read_text t.pending_file) with
      | `Text text -> Some text
      | `Missing | `Unreadable -> None)
  in
  (match G7b_adopt.load_pending t.state read with
  | Ok () -> ()
  | Error e -> log ("watcher: pending.json ignored: " ^ G7b_error.message e));
  publish t;
  t

let adopt t ~body =
  let module E = Env (struct
    let t = t
  end) in
  let module A = G7b_adopt.Make (E) in
  A.adopt t.state ~body

(* idle_watcher: one bad round never ends the loop *)
let start ~sw t =
  let module E = Env (struct
    let t = t
  end) in
  let module A = G7b_adopt.Make (E) in
  let streak = G7b_adopt.new_streak () in
  Eio.Fiber.fork_daemon ~sw (fun () ->
      let rec loop () =
        match A.watch_round t.state streak with
        | Ok () -> loop ()
        | Error e when e = Cancelled -> `Stop_daemon
        | Error e ->
            log ("watcher: " ^ G7b_error.message e);
            loop ()
        | exception (Eio.Cancel.Cancelled _ as e) -> raise e
        | exception e ->
            log ("watcher: " ^ Printexc.to_string e);
            Eio_unix.sleep 5.;
            loop ()
      in
      loop ())
