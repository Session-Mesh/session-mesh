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

type refusal = Account_refused | Home_mismatch
type resolution = Exact of string * string option | Refused of refusal | Awaiting

type deps = {
  conf_dir : string;
  getenv : string -> string option;
  host_list : unit -> json option;
  blocking : 'a. (unit -> 'a) -> 'a;
  account_home : string -> (string option, [ `Unavailable ]) result;
  log : string -> unit;
}

type t = {
  deps : deps;
  queue : Queue.t;
  enabled : bool;
  inspect_process : (int -> (string * string) option) option;
  mutable refused : (string * float * string) list;
      (** the refusals already logged, one line per incarnation and reason *)
}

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
   (re.search of /sessions/[0-9]{4}/[0-9]{2}/[0-9]{2}/rollout-[^/]*\.jsonl):
   the index of the first such "/sessions/", so that what precedes it is the
   Codex home the rollout was written in *)
let rollout_index path =
  let n = String.length path in
  let digits i k =
    i + k <= n
    && String.for_all (fun c -> c >= '0' && c <= '9') (String.sub path i k)
  in
  let lit i s =
    i + String.length s <= n && String.sub path i (String.length s) = s
  in
  let contains_jsonl i =
    (* [^/]*\.jsonl from i: ".jsonl" before the next '/' *)
    let stop =
      match String.index_from_opt path i '/' with Some j -> j | None -> n
    in
    let rec find j = j + 6 <= stop && (lit j ".jsonl" || find (j + 1)) in
    find i
  in
  let rec from i =
    if i >= n then None
    else if
      lit i "/sessions/"
      && digits (i + 10) 4
      && lit (i + 14) "/"
      && digits (i + 15) 2
      && lit (i + 17) "/"
      && digits (i + 18) 2
      && lit (i + 20) "/rollout-"
      && contains_jsonl (i + 29)
    then Some i
    else from (i + 1)
  in
  from 0

let is_rollout path = Option.is_some (rollout_index path)

(* the folder a rollout was written in: the part before its "/sessions/" *)
let rollout_home path =
  Option.map (fun i -> String.sub path 0 i) (rollout_index path)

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

(* _newest_top_level: the id and path of the most recently written top-level rollout *)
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
              | Some (m, _, _) when not (st.st_mtime > m) -> best
              | Some _ | None -> Some (st.st_mtime, id, path))))
    None (List.sort_uniq compare paths)
  |> Option.map (fun (_, id, path) -> (id, path))

(* A queue call can interrupt a turn, including one stopped at a permission
   prompt. Read the complete exact open rollout within a size bound. A tail
   alone cannot prove idle: an earlier started task might still be open when
   a later task finishes. An unreadable, incomplete, oversized, or uncertain
   rollout withholds the wake. *)
let rollout_idle path =
  let max_rollout = 64 * 1024 * 1024 in
  let event line =
    match Yojson.Safe.from_string line with
    | `Assoc fields -> (
        match List.assoc_opt "type" fields, List.assoc_opt "payload" fields with
        | Some (`String "session_meta"), _ -> Some `Session
        | Some (`String "event_msg"), Some (`Assoc payload) -> (
            match List.assoc_opt "type" payload, List.assoc_opt "turn_id" payload with
            | Some (`String "task_started"), Some (`String id) -> Some (`Started id)
            | Some (`String "task_complete"), Some (`String id) -> Some (`Complete id)
            | Some (`String "turn_aborted"), Some (`String id) -> Some (`Complete id)
            | Some (`String ("task_started" | "task_complete" | "turn_aborted")), _ -> Some `Unknown
            | Some (`String _), _ -> None
            | _ -> Some `Unknown)
        | Some (`String "event_msg"), _ -> Some `Unknown
        | Some (`String _), _ -> None
        | _ -> Some `Unknown)
    | _ -> Some `Unknown
  in
  try
    In_channel.with_open_bin path (fun channel ->
        let length = in_channel_length channel in
        if length = 0 || length > max_rollout then false
        else
          let contents = really_input_string channel length in
          if contents.[length - 1] <> '\n' then false
          else
            let lines = String.split_on_char '\n' contents in
            let last = List.length lines - 1 in
            let _, state =
              List.fold_left
                (fun (index, state) line ->
                  let state =
                    if line = "" then if index = last then state else `Invalid
                    else
                      match event line with
                      | Some `Session -> (match state with `No_event -> `Idle | _ -> state)
                      | Some (`Started id) -> (
                          match state with
                          | `Idle -> `Busy [ id ]
                          | `Busy ids when not (List.mem id ids) -> `Busy (id :: ids)
                          | `Busy _ | `No_event | `Invalid -> `Invalid)
                      | Some (`Complete id) -> (
                          match state with
                          | `Busy ids when List.mem id ids ->
                              let remaining = List.filter (fun open_id -> open_id <> id) ids in
                              if remaining = [] then `Idle else `Busy remaining
                          | `Busy _ | `Invalid | `Idle | `No_event -> `Invalid)
                      | Some `Unknown -> `Invalid
                      | None -> state
                  in
                  (index + 1, state))
                (0, `No_event) lines
            in
            state = `Idle)
  with Sys_error _ | End_of_file | Yojson.Json_error _ -> false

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
let exact_thread ~require_idle procs sid =
  match Agents.session_agent procs ~cmdline sid with
  | Some (pid, Agents.Codex) -> (
      match Mesh_platform.open_file_paths pid with
      | Error _ -> None
      | Ok files -> (
          let rollouts = List.filter is_rollout (List.map snd files) in
          match newest_top_level rollouts with
          | Some (`String thread, path) when Queue.is_thread thread ->
              let foreground =
                match (Pt.find procs sid, Pt.find procs pid) with
                | Some leader, Some agent -> agent.pgrp = leader.tpgid
                | _ -> false
              in
              if foreground && ((not require_idle) || rollout_idle path) then
                Some (thread, path)
              else None
          | Some _ | None -> None))
  | Some
      ( _,
        ( Agents.Claude | Agents.Pi | Agents.Opencode | Agents.Gemini | Agents.Agy
        | Agents.Vibe | Agents.Copilot ) )
  | None ->
      None

let number = function `Int n -> Some (float_of_int n) | `Float f -> Some f | _ -> None

(* ------------------------------------------------- the target's account home *)

(* The Codex home the target's account declares, as [(folder, codex_home)]:
   [folder] is what its open rollout must lie under, [codex_home] the
   CODEX_HOME [codex queue] gets ([None]: the environment as it is). The
   account is the one the session was launched under ([meta.account], as the
   session list shows it): none or ["default"] is the default account
   ([CODEX_HOME] of the server's environment when set, else [$HOME/.codex],
   as a default launch resolves it); an alias is looked up in the declared
   aliases ([account_home]), never guessed and never replaced by the default. *)
type declared = { folder : string; codex_home : string option }

let default_home getenv =
  match getenv "CODEX_HOME" with
  | Some v when v <> "" ->
      if Queue.valid_home v then Ok { folder = v; codex_home = Some v }
      else Error (`Refused "the default Codex home is not an absolute folder")
  | Some _ | None ->
      let home =
        match getenv "HOME" with
        | Some h -> h
        | None -> (
            try (Unix.getpwuid (Unix.getuid ())).pw_dir with Not_found -> "")
      in
      let folder = Filename.concat home ".codex" in
      if Queue.valid_home folder then Ok { folder; codex_home = None }
      else Error (`Refused "the default Codex home is not an absolute folder")

let declared_home ~getenv ~account_home item =
  let meta = Yojson.Safe.Util.member "meta" item in
  let account =
    match meta with `Assoc l -> List.assoc_opt "account" l | _ -> None
  in
  match account with
  | None | Some `Null | Some (`String "default") -> default_home getenv
  | Some (`String id) -> (
      match account_home id with
      | Error `Unavailable -> Error `Unavailable
      | Ok (Some home) when Queue.valid_home home ->
          Ok { folder = home; codex_home = Some home }
      | Ok (Some _ | None) ->
          Error (`Refused "its account alias is not declared with a Codex folder"))
  | Some _ -> Error (`Refused "its account is malformed")

(* the same folder once links are resolved: /proc gives resolved paths *)
let same_folder a b =
  match (Unix.realpath a, Unix.realpath b) with
  | ra, rb -> ra = rb
  | exception Unix.Unix_error _ -> false

(* _codex_threads(listed, wanted), each exact thread checked against the
   declared home: [(name, created, Ok (thread, codex_home))], or [Error
   reason] when the Codex holding the conversation does not run in the home
   its account declares. Blocking (/proc); [candidates] are
   [(name, created, pid, declared)]. *)
let threads ?inspect_process ~require_idle candidates =
  let inspect = match inspect_process with
    | Some inspect -> inspect
    | None -> (match table () with
        | None -> (fun _ -> None)
        | Some procs -> exact_thread ~require_idle:false procs)
  in
      List.map
        (fun (name, created, pid, declared) ->
          let checked, reason = match declared with
            | Error `Unavailable -> Awaiting, None
            | Error (`Refused reason) -> Refused Account_refused, Some reason
            | Ok { folder; codex_home } -> (match inspect pid with
                | None -> Awaiting, None
                | Some (thread, _) when not (Queue.is_thread thread) -> Awaiting, None
                | Some (thread, path) -> (
                    match rollout_home path with
                    | Some used when same_folder used folder ->
                        if require_idle && not (rollout_idle path) then Awaiting, None
                        else Exact (thread, codex_home), None
                    | Some _ | None ->
                        Refused Home_mismatch, Some
                          "its Codex runs in another home than its account declares"))
          in
          (name, created, checked, reason))
        candidates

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

(* The live Codex incarnations of [wanted] in the host's [listed], each with
   its declared home (read here, on the fiber: the alias cache may refresh),
   then checked against /proc in [blocking]. A refusal is logged once per
   incarnation and reason; the wake is then not offered (exact_for) or
   refused as stale (verify), and nothing is run. *)
let checked_threads ~require_idle t listed wanted =
  let candidates =
    List.filter_map
      (fun item ->
        let get k = Yojson.Safe.Util.member k item in
        match (get "name", number (get "created"), get "pid") with
        | `String name, Some created, `Int pid
          when List.exists
                 (fun (n, c) -> n = name && Float.equal c created)
                 wanted ->
            Some
              ( name,
                created,
                pid,
                declared_home ~getenv:t.deps.getenv
                  ~account_home:t.deps.account_home item )
        | _ -> None)
      listed
  in
  if candidates = [] then []
  else
    List.map
      (fun (name, created, checked, reason) ->
        (match reason with
        | None -> ()
        | Some reason ->
            let key = (name, created, reason) in
            if not (List.mem key t.refused) then (
              t.refused <- key :: t.refused;
              t.deps.log
                (Printf.sprintf "codex queue wake: %s is not woken: %s" name
                   reason)));
        (name, created, checked))
      (t.deps.blocking (fun () -> threads ?inspect_process:t.inspect_process ~require_idle candidates))

let create ?inspect_process deps =
  let enabled = Queue.enabled deps.getenv in
  let self = ref None in
  let t =
    {
      deps;
      enabled;
      inspect_process;
      refused = [];
      queue =
        Queue.create ~enabled ~limit:(Queue.limit deps.getenv)
          {
            Queue.path = Filename.concat deps.conf_dir "codex-queue-wakes.json";
            base_environment = (fun () -> clean_env deps.getenv);
            verify =
              (fun ~name ~created ->
                let name = Mesh_mail_ids.Name.to_string name
                and created = Mesh_mail_ids.Stamp.to_float created in
                (* _codex_thread: the host's list now, then /proc, and the
                   account's home again *)
                match (deps.host_list (), !self) with
                | Some (`List listed), Some t ->
                    List.find_map
                      (fun (n, c, resolution) ->
                        match resolution with
                        | Exact (th, home) when n = name && Float.equal c created -> Some (th, home)
                        | Exact _ | Refused _ | Awaiting -> None)
                      (checked_threads ~require_idle:true t listed [ (name, created) ])
                | _ -> None);
            run =
              (fun ~binary ~thread ~environment ->
                let timeout = Queue.timeout_seconds deps.getenv in
                deps.blocking (fun () ->
                    run_queue ~timeout ~binary ~thread ~environment));
            which_codex = (fun ~path -> which ~path "codex");
            clock = Unix.gettimeofday;
            monotonic =
              (fun () -> Mtime.Span.to_float_ns (Mtime_clock.elapsed ()) /. 1e9);
            log = deps.log;
          };
    }
  in
  self := Some t;
  t

let enabled t = t.enabled

let resolutions_for t ~listed ~live =
  if not t.enabled then []
  else begin
    let pair item =
      let get k = Yojson.Safe.Util.member k item in
      match (get "name", number (get "created")) with
      | `String n, Some c -> Some (n, c)
      | _ -> None
    in
    let pairs = List.filter_map pair listed in
    Queue.retain t.queue pairs;
    t.refused <-
      List.filter
        (fun (n, c, _) ->
          List.exists (fun (n', c') -> n = n' && Float.equal c c') pairs)
        t.refused;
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
    let available = which ~path "codex" <> None in
    List.map (fun (name, created, resolution) ->
      let resolution = match resolution with
        | Exact _ when not available -> Awaiting
        | Exact _ | Refused _ | Awaiting -> resolution
      in
      (name, created, resolution))
      (checked_threads ~require_idle:false t listed codex_live)
  end

let exact_for t ~listed ~live =
  List.filter_map (fun (name, created, resolution) -> match resolution with
    | Exact (thread, _) -> Some (name, created, thread)
    | Refused _ | Awaiting -> None) (resolutions_for t ~listed ~live)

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
