(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Queue = Mesh_agent_wake.Codex_queue
module Pt = Mesh_discover.Process_table
module Agents = Mesh_discover.Agents

type json = Yojson.Safe.t

type deps = {
  conf_dir : string;
  getenv : string -> string option;
  host_list : unit -> json option;
  blocking : 'a. (unit -> 'a) -> 'a;
  log : string -> unit;
}

type t = { deps : deps; queue : Queue.t; enabled : bool }

(* ptyhost._KEEP_ENV *)
let keep_env =
  [
    "HOME"; "USER"; "LOGNAME"; "PATH"; "SHELL"; "LANG"; "LC_ALL"; "LC_CTYPE";
    "XDG_RUNTIME_DIR"; "MESH_RUNTIME_DIR"; "XDG_CONFIG_HOME"; "XDG_DATA_HOME";
    "DBUS_SESSION_BUS_ADDRESS"; "DISPLAY"; "WAYLAND_DISPLAY"; "SSH_AUTH_SOCK";
    "EDITOR"; "VISUAL";
  ]

let clean_env getenv =
  let env = List.filter_map (fun k -> Option.map (fun v -> (k, v)) (getenv k)) keep_env in
  let env =
    List.filter (fun (k, _) -> k <> "TERM" && k <> "COLORTERM") env
    @ [ ("TERM", "xterm-256color"); ("COLORTERM", "truecolor") ]
  in
  let home =
    match getenv "HOME" with
    | Some h -> h
    | None -> ( try (Unix.getpwuid (Unix.getuid ())).pw_dir with Not_found -> "/")
  in
  let local_bin = Filename.concat (Filename.concat home ".local") "bin" in
  let path = List.assoc_opt "PATH" env in
  let entries = String.split_on_char ':' (Option.value path ~default:"") in
  if List.mem local_bin entries then env
  else
    let value = local_bin ^ ":" ^ Option.value path ~default:"/usr/bin:/bin" in
    match path with
    | Some _ -> List.map (fun (k, v) -> if k = "PATH" then (k, value) else (k, v)) env
    | None -> env @ [ ("PATH", value) ]

(* shutil.which(name, path=path), kept only when absolute *)
let which ~path name =
  let usable file =
    match Unix.stat file with
    | exception Unix.Unix_error _ -> false
    | st -> st.st_kind <> Unix.S_DIR && (try Unix.access file [ Unix.X_OK ]; true with Unix.Unix_error _ -> false)
  in
  List.find_map
    (fun dir ->
      let file = if dir = "" then name else Filename.concat dir name in
      if usable file then Some file else None)
    (String.split_on_char ':' path)
  |> Fun.flip Option.bind (fun f -> if Filename.is_relative f then None else Some f)

(* --------------------------------------------------------- /proc: the thread *)

(* <home>/sessions/YYYY/MM/DD/rollout-*.jsonl anywhere in the path
   (re.search of /sessions/[0-9]{4}/[0-9]{2}/[0-9]{2}/rollout-[^/]*\.jsonl) *)
let is_rollout path =
  let n = String.length path in
  let digits i k =
    i + k <= n && String.for_all (fun c -> c >= '0' && c <= '9') (String.sub path i k)
  in
  let lit i s = i + String.length s <= n && String.sub path i (String.length s) = s in
  let contains_jsonl i =
    (* [^/]*\.jsonl from i: ".jsonl" before the next '/' *)
    let stop = match String.index_from_opt path i '/' with Some j -> j | None -> n in
    let rec find j = j + 6 <= stop && (lit j ".jsonl" || find (j + 1)) in
    find i
  in
  let rec from i =
    i < n
    && ((lit i "/sessions/"
        && digits (i + 10) 4
        && lit (i + 14) "/"
        && digits (i + 15) 2
        && lit (i + 17) "/"
        && digits (i + 18) 2
        && lit (i + 20) "/rollout-"
        && contains_jsonl (i + 29))
       || from (i + 1))
  in
  from 0

(* (cwd, is_subagent, id) of a rollout's first line; a first line that is not
   an object is a sub-agent's (skipped) *)
let rollout_meta path =
  match In_channel.with_open_bin path In_channel.input_line with
  | exception Sys_error _ -> None
  | None -> None
  | Some line -> (
      match Yojson.Safe.from_string line with
      | exception Yojson.Json_error _ -> None
      | `Assoc _ as first ->
          let p = match Yojson.Safe.Util.member "payload" first with `Assoc _ as p -> p | _ -> `Assoc [] in
          let sub = match Yojson.Safe.Util.member "source" p with `Assoc _ -> true | _ -> false in
          if sub then None else Some (Yojson.Safe.Util.member "id" p)
      | _ -> None)

(* _newest_top_level: the id of the most recently written top-level rollout *)
let newest_top_level paths =
  List.fold_left
    (fun best path ->
      match rollout_meta path with
      | None -> best
      | Some id -> (
          match Unix.stat path with
          | exception Unix.Unix_error _ -> best
          | st -> (
              match best with
              | Some (m, _) when not (st.st_mtime > m) -> best
              | Some _ | None -> Some (st.st_mtime, id))))
    None (List.sort_uniq compare paths)
  |> Option.map snd

let table () =
  match Mesh_platform.snapshot () with
  | Error _ -> None
  | Ok procs ->
      Some
        (Pt.of_list
           (List.map
              (fun (p : Mesh_platform.process) ->
                ( p.pid,
                  {
                    Pt.comm = p.comm;
                    state = String.make 1 p.state;
                    ppid = p.ppid;
                    pgrp = p.pgrp;
                    sid = p.sid;
                    tty_nr = 0;
                    tpgid = p.tpgid;
                  } ))
              procs))

let cmdline pid = match Mesh_platform.command_line pid with Ok a -> a | Error _ -> []

(* discover.describe(procs, sid)["agent"] for an exact Codex: its thread when
   the agent is Codex, in the foreground, holding its rollout open *)
let exact_thread procs sid =
  match Agents.session_agent procs ~cmdline sid with
  | Some (pid, Agents.Codex) -> (
      match Mesh_platform.open_file_paths pid with
      | Error _ -> None
      | Ok files -> (
          let rollouts = List.filter is_rollout (List.map snd files) in
          match newest_top_level rollouts with
          | Some (`String thread) when Queue.is_thread thread ->
              let foreground =
                match (Pt.find procs sid, Pt.find procs pid) with
                | Some leader, Some agent -> agent.pgrp = leader.tpgid
                | _ -> false
              in
              if foreground then Some thread else None
          | Some _ | None -> None))
  | Some
      ( _,
        ( Agents.Claude | Agents.Pi | Agents.Opencode | Agents.Gemini | Agents.Agy
        | Agents.Vibe | Agents.Copilot ) )
  | None ->
      None

let number = function `Int n -> Some (float_of_int n) | `Float f -> Some f | _ -> None

(* _codex_threads(listed, wanted) *)
let threads listed wanted =
  match table () with
  | None -> []
  | Some procs ->
      List.filter_map
        (fun item ->
          let get k = Yojson.Safe.Util.member k item in
          match (get "name", number (get "created"), get "pid") with
          | `String name, Some created, `Int pid
            when List.exists (fun (n, c) -> n = name && Float.equal c created) wanted -> (
              match exact_thread procs pid with
              | Some thread -> Some (name, created, thread)
              | None -> None)
          | _ -> None)
        listed

(* ------------------------------------------------------------ the process *)

let close_quiet fd = try Unix.close fd with Unix.Unix_error _ -> ()

(* _run: true only for exit 0 within the time and output limits *)
let run_queue ~timeout ~binary ~thread ~environment =
  let argv = [| binary; "queue"; "--thread"; thread; "--message"; Queue.queue_text |] in
  let env = Array.of_list (List.map (fun (k, v) -> k ^ "=" ^ v) environment) in
  match
    let devnull = Unix.openfile "/dev/null" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
    let out_r, out_w = Unix.pipe ~cloexec:true () in
    let err_r, err_w = Unix.pipe ~cloexec:true () in
    (devnull, out_r, out_w, err_r, err_w)
  with
  | exception Unix.Unix_error _ -> false
  | devnull, out_r, out_w, err_r, err_w -> (
      let pid =
        match Unix.fork () with
        | 0 -> (
            try
              ignore (Unix.setsid ());
              Unix.dup2 devnull Unix.stdin;
              Unix.dup2 out_w Unix.stdout;
              Unix.dup2 err_w Unix.stderr;
              Unix.chdir "/";
              Unix.execve binary argv env
            with _ -> Unix._exit 127)
        | pid -> Some pid
        | exception Unix.Unix_error _ -> None
      in
      List.iter close_quiet [ devnull; out_w; err_w ];
      match pid with
      | None ->
          close_quiet out_r;
          close_quiet err_r;
          false
      | Some pid ->
          let deadline = Unix.gettimeofday () +. timeout in
          let chunk = Bytes.create 4096 in
          let seen = Hashtbl.create 2 in
          (* both streams to their end, each within QUEUE_OUTPUT_MAX *)
          let rec drain open_fds =
            if open_fds = [] then `Closed
            else
              let left = deadline -. Unix.gettimeofday () in
              if left <= 0. then `Failed
              else
                match Unix.select open_fds [] [] left with
                | exception Unix.Unix_error (Unix.EINTR, _, _) -> drain open_fds
                | exception Unix.Unix_error _ -> `Failed
                | [], _, _ -> `Failed
                | ready, _, _ ->
                    let rec step fds = function
                      | [] -> drain fds
                      | fd :: rest -> (
                          match Unix.read fd chunk 0 (Bytes.length chunk) with
                          | exception Unix.Unix_error (Unix.EINTR, _, _) -> step fds (fd :: rest)
                          | exception Unix.Unix_error _ -> `Failed
                          | 0 -> step (List.filter (fun f -> f <> fd) fds) rest
                          | n ->
                              let total = n + Option.value (Hashtbl.find_opt seen fd) ~default:0 in
                              Hashtbl.replace seen fd total;
                              if total > Queue.output_max then `Failed else step fds rest)
                    in
                    step open_fds ready
          in
          let rec wait () =
            match Unix.waitpid [ Unix.WNOHANG ] pid with
            | exception Unix.Unix_error (Unix.EINTR, _, _) -> wait ()
            | exception Unix.Unix_error _ -> `Failed
            | 0, _ ->
                if Unix.gettimeofday () >= deadline then `Failed
                else (
                  Unix.sleepf 0.01;
                  wait ())
            | _, Unix.WEXITED code -> `Exited code
            | _, (Unix.WSIGNALED _ | Unix.WSTOPPED _) -> `Exited (-1)
          in
          let outcome =
            match drain [ out_r; err_r ] with
            | `Failed -> `Failed
            | `Closed -> wait ()
          in
          match outcome with
          | `Exited code ->
              close_quiet out_r;
              close_quiet err_r;
              code = 0
          | `Failed ->
              (* the whole group at once; the streams are still read so that a
                 full pipe does not hold it, within 2 s *)
              (try Unix.kill (-pid) Sys.sigkill with Unix.Unix_error _ -> ());
              (try Unix.kill pid Sys.sigkill with Unix.Unix_error _ -> ());
              let until = Unix.gettimeofday () +. 2. in
              let rec discard fds =
                let left = until -. Unix.gettimeofday () in
                if fds <> [] && left > 0. then
                  match Unix.select fds [] [] left with
                  | exception Unix.Unix_error _ -> ()
                  | [], _, _ -> ()
                  | ready, _, _ ->
                      discard
                        (List.filter
                           (fun fd ->
                             not
                               (List.mem fd ready
                               &&
                               match Unix.read fd chunk 0 (Bytes.length chunk) with
                               | 0 -> true
                               | _ -> false
                               | exception Unix.Unix_error _ -> true))
                           fds)
              in
              discard [ out_r; err_r ];
              close_quiet out_r;
              close_quiet err_r;
              (try ignore (Unix.waitpid [] pid) with Unix.Unix_error _ -> ());
              false)

(* ------------------------------------------------------------------- owner *)

let create deps =
  let enabled = Queue.enabled deps.getenv in
  {
        deps;
        enabled;
        queue =
          Queue.create ~enabled ~limit:(Queue.limit deps.getenv)
            {
              Queue.path = Filename.concat deps.conf_dir "codex-queue-wakes.json";
              base_environment = (fun () -> clean_env deps.getenv);
              verify =
                (fun ~name ~created ->
                  let name = Mesh_mail_ids.Name.to_string name
                  and created = Mesh_mail_ids.Stamp.to_float created in
                  (* _codex_thread: the host's list now, then /proc *)
                  match deps.host_list () with
                  | Some (`List listed) ->
                      List.find_map
                        (fun (n, c, th) -> if n = name && Float.equal c created then Some th else None)
                        (deps.blocking (fun () -> threads listed [ (name, created) ]))
                  | Some _ | None -> None);
              run =
                (fun ~binary ~thread ~environment ->
                  let timeout = Queue.timeout_seconds deps.getenv in
                  deps.blocking (fun () -> run_queue ~timeout ~binary ~thread ~environment));
              which_codex = (fun ~path -> which ~path "codex");
              clock = Unix.gettimeofday;
              monotonic =
                (fun () ->
                  Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9);
              log = deps.log;
            };
  }

let enabled t = t.enabled

let exact_for t ~listed ~live =
  if not t.enabled then []
  else begin
    let pair item =
      let get k = Yojson.Safe.Util.member k item in
      match (get "name", number (get "created")) with
      | `String n, Some c -> Some (n, c)
      | _ -> None
    in
    Queue.retain t.queue (List.filter_map pair listed);
    let codex_live =
      List.filter_map
        (fun identity ->
          let get k = Yojson.Safe.Util.member k identity in
          match (get "agent", get "id", number (get "created")) with
          | `String "codex", `String id, Some created -> Some (id, created)
          | _ -> None)
        live
    in
    let path =
      match List.assoc_opt "PATH" (clean_env t.deps.getenv) with
      | Some p when p <> "" -> p
      | _ -> "/usr/bin:/bin"
    in
    if codex_live = [] || which ~path "codex" = None then []
    else t.deps.blocking (fun () -> threads listed codex_live)
  end

let post t (request : Mesh_agent_wake.request) ~wake =
  let thread =
    match wake with
    | Some (`Assoc _ as w) -> (
        match Yojson.Safe.Util.member "thread" w with `String s -> Some s | _ -> None)
    | Some _ | None -> None
  in
  Queue.post t.queue request ~thread

let unconfirmed t = Queue.unconfirmed t.queue
let note_inbox_read t ~name ~created = Queue.note_inbox_read t.queue ~name ~created
