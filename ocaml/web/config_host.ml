(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Pyjson = Mesh_project_reads.Pyjson

external peer_pid : Unix.file_descr -> int = "mesh_web_peer_pid"

let linux =
  match View_policy.platform with
  | View_policy.Linux -> true
  | View_policy.Darwin | View_policy.Other -> false

let read_file path = In_channel.with_open_bin path In_channel.input_all

(* int(stat.rsplit(")", 1)[1].split()[19]): the start time, in ticks *)
let start_ticks stat =
  match String.rindex_opt stat ')' with
  | None -> None
  | Some i -> (
      let rest = String.sub stat (i + 1) (String.length stat - i - 1) in
      let words =
        String.split_on_char ' ' rest
        |> List.concat_map (String.split_on_char '\n')
        |> List.concat_map (String.split_on_char '\t')
        |> List.filter (( <> ) "")
      in
      match List.nth_opt words 19 with
      | Some w
        when String.for_all (function '0' .. '9' -> true | _ -> false) w ->
          int_of_string_opt w
      | Some _ | None -> None)

let identity ~socket =
  if not linux then None
  else
    let fd = Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 in
    Fun.protect ~finally:(fun () -> Unix.close fd) @@ fun () ->
    match
      Unix.set_nonblock fd;
      Unix.connect fd (Unix.ADDR_UNIX socket)
    with
    | exception Unix.Unix_error _ -> None
    | () -> (
        let pid = peer_pid fd in
        if pid <= 0 then None
        else
          match read_file (Printf.sprintf "/proc/%d/stat" pid) with
          | exception Sys_error _ -> None
          | stat -> (
              match start_ticks stat with
              | Some start -> Some (Printf.sprintf "%d:%d" pid start)
              | None -> None))

let exe_name pid =
  match int_of_string_opt pid with
  | None -> None
  | Some pid -> (
      match Unix.readlink (Printf.sprintf "/proc/%d/exe" pid) with
      | exception Unix.Unix_error _ -> None
      | target ->
          (* os.path.basename: what follows the last slash, maybe empty *)
          let name =
            match String.rindex_opt target '/' with
            | Some i -> String.sub target (i + 1) (String.length target - i - 1)
            | None -> target
          in
          if name = "" then None else Some name)

let answer (module Pty : Term_session.PTY) ~clock : G5_config_view.host_answer =
  let exchange () : G5_config_view.host_answer =
    Eio.Switch.run @@ fun sw ->
    match Pty.connect ~sw with
    | Error `Host_unreachable -> G5_config_view.Not_reached
    | Ok conn -> (
        Fun.protect ~finally:(fun () -> Pty.close conn) @@ fun () ->
        match
          Pty.send conn
            {
              Mesh_wire.kind = 'C';
              payload = Pyjson.dumps_default (`Assoc [ ("op", `String "list") ]);
            }
        with
        | Error `Closed -> G5_config_view.Failed
        | Ok () -> (
            match Pty.recv conn with
            | Error `Closed -> G5_config_view.Failed
            | Ok { kind = 'C'; payload } -> (
                match
                  Pyjson.decode ~max_bytes:(String.length payload + 1) payload
                with
                | Error (Pyjson.Too_large | Pyjson.Invalid) ->
                    G5_config_view.Bad_reply
                | Ok reply -> (
                    match Host_request.judge reply with
                    | Host_request.Reply listed -> G5_config_view.Listed listed
                    | Host_request.Refused _ -> G5_config_view.Failed
                    | Host_request.Unreachable -> G5_config_view.Failed
                    | Host_request.Refused_not_text ->
                        failwith "a PTY host refusal that is not text"))
            | Ok _ -> G5_config_view.Bad_reply))
  in
  match
    Eio.Time.with_timeout clock Host_request.timeout (fun () ->
        Ok (exchange ()))
  with
  | Ok answer -> answer
  | Error `Timeout -> G5_config_view.Failed

let report ~socket ~pty ~clock =
  let identity = identity ~socket in
  let executable =
    match identity with
    | None -> None
    | Some id -> exe_name (List.hd (String.split_on_char ':' id))
  in
  G5_config_view.host_report ~identity ~executable (answer pty ~clock)
