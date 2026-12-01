(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

external peer_pid : Unix.file_descr -> int = "mesh_front_listing_peer_pid"

type t = {
  socket : string;
  list : unit -> Front_state.host_reply;
  wall : unit -> float;
  mono : unit -> float;
  mutable reads : (float * float) list;  (** order, wall clock; newest first *)
  lock : Mutex.t;
}

let create ~socket ~list ~wall ~mono =
  { socket; list; wall; mono; reads = []; lock = Mutex.create () }

let start_ticks pid =
  match
    In_channel.with_open_bin
      (Printf.sprintf "/proc/%d/stat" pid)
      In_channel.input_all
  with
  | exception Sys_error _ -> None
  | text -> (
      match String.rindex_opt text ')' with
      | None -> None
      | Some i -> (
          let rest = String.sub text (i + 1) (String.length text - i - 1) in
          let fields =
            List.filter (( <> ) "")
              (String.split_on_char ' '
                 (String.map (function '\n' | '\t' -> ' ' | c -> c) rest))
          in
          match List.nth_opt fields 19 with
          | Some f
            when f <> "" && String.for_all (fun c -> c >= '0' && c <= '9') f ->
              Some f
          | Some _ | None -> None))

let identity ~socket =
  if Sys.os_type <> "Unix" then None
  else
    match Unix.socket ~cloexec:true Unix.PF_UNIX Unix.SOCK_STREAM 0 with
    | exception Unix.Unix_error _ -> None
    | fd ->
        Fun.protect
          ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
          (fun () ->
            match Unix.connect fd (Unix.ADDR_UNIX socket) with
            | exception Unix.Unix_error _ -> None
            | () -> (
                let pid = peer_pid fd in
                if pid <= 0 then None
                else
                  match start_ticks pid with
                  | Some ticks
                    when String.length ticks <= 20 && pid < 10_000_000_000 ->
                      Some (Printf.sprintf "%d:%s" pid ticks)
                  | Some _ | None -> None))

let remember t order at =
  Mutex.protect t.lock (fun () ->
      t.reads <- List.filteri (fun i _ -> i < 64) ((order, at) :: t.reads))

let listed_at t ~order =
  Mutex.protect t.lock (fun () -> List.assoc_opt order t.reads)

let read t =
  let order = t.mono () in
  let before = identity ~socket:t.socket in
  let raw, listed =
    match t.list () with
    | Front_state.Reply reply -> (
        match Listing_rows.valid_host_list reply with
        | Some items -> (items, true)
        | None -> ([], false))
    | Front_state.Refused _ | Front_state.Refused_not_text
    | Front_state.Unreachable ->
        ([], false)
  in
  let at = t.wall () in
  remember t order at;
  let after = identity ~socket:t.socket in
  let identity =
    match (before, after) with Some b, Some a when a = b -> Some b | _ -> None
  in
  { Front_state.raw; listed; identity; order }

let socket_exists t = Sys.file_exists t.socket
