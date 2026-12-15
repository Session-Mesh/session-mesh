(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Round = Mesh_agent_round
module Discover = Mesh_agent_discover

type json = Yojson.Safe.t

type t = {
  discover : Discover.t;
  claude_root : string -> string option;
  registry : Client_registry.t;
  clients : (string * Client_registry.instance) list;
  self_pid : int;
  test_instance : bool;
  fixture_parent : int option;
  mutable host_pids : int list;
  lock : Mutex.t;
}

let make ~registry ~claude_root ~home ~cache_dir ~getenv ~self_pid =
  let environment : Client_intf.environment = { home; cache_dir; getenv } in
  let clients = Client_registry.declarations registry |> List.map (fun declaration ->
    let instance = Client_registry.instantiate declaration environment in
    Client_registry.name instance, instance) in
  { discover = Discover.create ~home ~cache_dir ~getenv; claude_root; registry; clients;
    self_pid; test_instance = getenv "MESH_TEST_INSTANCE" = Some "1";
    fixture_parent = Option.bind (getenv "MESH_TEST_TERMINAL_PARENT") int_of_string_opt;
    host_pids = []; lock = Mutex.create () }

let create ~claude_root ~home ~cache_dir ~getenv ~self_pid =
  make ~registry:Mesh_clients.registry ~claude_root ~home ~cache_dir ~getenv ~self_pid
let create_with_registry ~registry ~home ~cache_dir ~getenv ~self_pid =
  make ~registry ~claude_root:(fun _ -> None) ~home ~cache_dir ~getenv ~self_pid
let client_capabilities t = Client_registry.client_capabilities t.registry
let known_client t = Client_registry.known t.registry
let known_notice t code = Option.is_some (Client_registry.notice_message t.registry ~code)

type round = { table : Round.t; views : (string * Client_registry.view) list }

(* discover's own reads of /proc: the command line split as Python splits it
   (a last word without its final NUL dropped), the folder by readlink *)
let platform =
  {
    Mesh_pty_processes.live with
    command_line = (fun pid -> Ok (Mesh_agent_discover_fs.proc_cmdline pid));
  }

let round_of_table t table =
  { table; views = List.map (fun (name, state) ->
      name, Client_registry.view state table) t.clients }

let round t ~sessions:_ =
  match Round.read platform with
  | Error _ -> failwith "listing: the process table cannot be read"
  | Ok table -> round_of_table t table

let finish t = List.iter (fun (_, state) -> Client_registry.flush state) t.clients

let note_host_parents t r raw =
  List.iter
    (fun s ->
      match Listing_rows.member "pid" s with
      | `Int pid -> (
          match Round.find r.table pid with
          | Some p ->
              Mutex.protect t.lock (fun () ->
                  if not (List.mem p.ppid t.host_pids) then
                    t.host_pids <- p.ppid :: t.host_pids)
          | None -> ())
      | _ -> ())
    raw

let describe t r ~account ~pid =
  let claude_profile =
    match (Mesh_platform.platform, account) with
    | (Mesh_platform.Macos | Mesh_platform.Other _), _ -> None
    | Mesh_platform.Linux, (`Null | `String "" | `String "default") -> None
    | Mesh_platform.Linux, `String id ->
        Some (fun pid -> Option.bind (t.claude_root id) (fun root -> Listing_routes.claude_profile ~root pid))
    | Mesh_platform.Linux, _ -> Some (fun _ -> None)
  in
  let frame = Mesh_agent_session.frame ~classify:(Client_registry.classify t.registry) r.table ~sid:pid in
  Discover.describe_frame r.table frame ~sid:pid
    ~info:(fun ~pid ~kind -> Client_registry.describe ?claude_profile (List.assoc kind r.views) ~pid)

let read_file path =
  match In_channel.with_open_bin path In_channel.input_all with
  | text -> Some text
  | exception Sys_error _ -> None

let proc_start pid = Mesh_agent_discover_fs.(start_value (proc_start pid))

(* discover.tty_of on Linux *)
let tty_of pid =
  match Unix.readlink (Printf.sprintf "/proc/%d/fd/0" pid) with
  | t when String.starts_with ~prefix:"/dev/pts/" t -> Some t
  | _ -> None
  | exception Unix.Unix_error _ -> None

(* discover.HOSTS *)
let hosts =
  [
    ("terminator", "Terminator");
    ("sshd-session", "SSH");
    ("sshd", "SSH");
    ("kitty", "kitty");
    ("tmux: server", "tmux");
    ("alacritty", "Alacritty");
    ("konsole", "Konsole");
    ("gnome-terminal-", "GNOME Terminal");
    ("wezterm-gui", "WezTerm");
    ("foot", "foot");
    ("xterm", "xterm");
    ("code", "VS Code");
    ("zellij", "zellij");
  ]

(* accountswitch.process_environment(pid, {"MESH_TEST_INSTANCE"}): the value
   of one variable of an owned process, None when unavailable *)
let test_instance pid =
  let folder = Printf.sprintf "/proc/%d" pid in
  let owned () =
    match Unix.stat folder with
    | s -> s.Unix.st_uid = Unix.geteuid ()
    | exception Unix.Unix_error _ -> false
  in
  if pid <= 0 || not (owned ()) then None
  else
    match read_file (folder ^ "/environ") with
    | None -> None
    | Some raw when String.length raw > 2_000_000 -> None
    | Some raw -> (
        let values =
          String.split_on_char '\000' raw
          |> List.filter_map (fun part ->
              match String.index_opt part '=' with
              | Some i when String.sub part 0 i = "MESH_TEST_INSTANCE" ->
                  Some (String.sub part (i + 1) (String.length part - i - 1))
              | Some _ | None -> None)
        in
        match values with [ v ] -> Some v | [] | _ :: _ :: _ -> None)

(* _test_terminal_parent: whether the fixture host's ancestors carry
   MESH_TEST_INSTANCE=1 *)
let test_terminal_parent table pid marked =
  let chain = ref [] in
  let rec walk pid =
    if
      pid > 1
      && Option.is_some (Round.find table pid)
      && (not (List.mem pid !chain))
      && not (Hashtbl.mem marked pid)
    then begin
      chain := pid :: !chain;
      if test_instance pid = Some "1" then begin
        Hashtbl.replace marked pid true;
        pid
      end
      else match Round.find table pid with Some p -> walk p.ppid | None -> pid
    end
    else pid
  in
  let last = walk pid in
  let result = Option.value ~default:false (Hashtbl.find_opt marked last) in
  List.iter (fun p -> Hashtbl.replace marked p result) !chain;
  result

let external_sessions t r =
  let fixture_terminal pid =
    match Round.find r.table pid with
    | Some parent ->
        t.fixture_parent = Some parent.ppid
        && Mesh_agent_session.name_text parent.comm = "script"
    | None -> false
  in
  if t.test_instance && t.fixture_parent = None then [] else
  let excluded = Mutex.protect t.lock (fun () -> t.self_pid :: t.host_pids) in
  let marked = Hashtbl.create 8 in
  List.filter_map
    (fun (p : Round.process) ->
      if t.test_instance && not (fixture_terminal p.ppid) then None
      else if p.sid <> p.pid || List.mem p.ppid excluded then None
      else
        match tty_of p.pid with
        | None -> None
        | Some tty -> (
            let pcomm =
              match Round.find r.table p.ppid with
              | Some parent -> Mesh_agent_session.name_text parent.comm
              | None -> "?"
            in
            if
              (pcomm = "mesh-ptyhost" || pcomm = "mesh_ptyhost_ma")
              && test_terminal_parent r.table p.ppid marked
            then None
            else
              let host =
                match List.assoc_opt pcomm hosts with
                | Some h -> Some h
                | None ->
                    let comm = Mesh_agent_session.name_text p.comm in
                    if
                      List.mem comm [ "bash"; "zsh"; "fish"; "sh" ]
                      || Option.is_some
                           (frame t r ~sid:p.pid).agent
                    then Some pcomm
                    else None
              in
              match host with
              | None -> None
              | Some host -> (
                  let d = describe t r ~account:`Null ~pid:p.pid in
                  match d with
                  | `Assoc fields ->
                      Some
                        (`Assoc
                           (fields
                           @ [
                               ("id", `String (Printf.sprintf "t%d" p.pid));
                               ("pid", `Int p.pid);
                               ("tty", `String tty);
                               ("kind", `String "external");
                               ("host", `String host);
                             ]))
                  | other -> Some other)))
    (Round.processes r.table)
