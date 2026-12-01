(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Round = Mesh_agent_round
module Describe = Mesh_sessions_describe

type json = Yojson.Safe.t

exception Unsupported_agent of string

type t = {
  registry : Mesh_agent.Registry.t;
  self_pid : int;
  mutable host_pids : int list;
  lock : Mutex.t;
}

let create ~home ~self_pid =
  let roots = Mesh_agent_roots.of_home home in
  let registry =
    Mesh_agent.Registry.create
      [
        Mesh_agent.adapter (module Mesh_agent_claude) roots;
        Mesh_agent.adapter (module Mesh_agent_codex) roots;
      ]
  in
  { registry; self_pid; host_pids = []; lock = Mutex.create () }

type round = { table : Round.t }

let round t ~sessions =
  match Round.read Mesh_pty_processes.live with
  | Error _ -> failwith "listing: the process table cannot be read"
  | Ok table ->
      List.iter
        (fun adapter ->
          (* the caches keep twice the sessions listed, and the external terminals *)
          Mesh_agent.resize adapter ~sessions:(sessions + 32);
          Mesh_agent.prepare adapter table)
        (Mesh_agent.Registry.adapters t.registry);
      { table }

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

let describe t r ~name ~created ~pid =
  let row = Describe.row t.registry r.table { Mesh_agent.name; created; pid } in
  if not (Describe.supported row) then
    raise (Unsupported_agent (Option.value ~default:"?" (Describe.kind row)));
  Describe.json row

let read_file path =
  match In_channel.with_open_bin path In_channel.input_all with
  | text -> Some text
  | exception Sys_error _ -> None

let proc_start pid =
  let ticks =
    Option.bind
      (read_file (Printf.sprintf "/proc/%d/stat" pid))
      (fun text ->
        match String.rindex_opt text ')' with
        | None -> None
        | Some i ->
            let rest = String.sub text (i + 1) (String.length text - i - 1) in
            let fields =
              List.filter (( <> ) "")
                (String.split_on_char ' '
                   (String.map (function '\n' | '\t' -> ' ' | c -> c) rest))
            in
            Option.bind (List.nth_opt fields 19) int_of_string_opt)
  in
  let btime =
    Option.bind (read_file "/proc/stat") (fun text ->
        String.split_on_char '\n' text
        |> List.find_map (fun line ->
            match List.filter (( <> ) "") (String.split_on_char ' ' line) with
            | "btime" :: v :: _ -> int_of_string_opt v
            | _ -> None))
  in
  match (ticks, btime) with
  | Some t, Some b ->
      let hz =
        match Listing_observability.Proc.clock_ticks () with
        | Some hz -> hz
        | None -> 100
      in
      float_of_int b +. (float_of_int t /. float_of_int hz)
  | _ -> 0.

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
  let excluded = Mutex.protect t.lock (fun () -> t.self_pid :: t.host_pids) in
  let marked = Hashtbl.create 8 in
  List.filter_map
    (fun (p : Round.process) ->
      if p.sid <> p.pid || List.mem p.ppid excluded then None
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
                           (Mesh_agent_session.frame r.table ~sid:p.pid).agent
                    then Some pcomm
                    else None
              in
              match host with
              | None -> None
              | Some host -> (
                  let d =
                    describe t r
                      ~name:(Printf.sprintf "t%d" p.pid)
                      ~created:0. ~pid:p.pid
                  in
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
