(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let command ~getenv =
  match getenv "MESH_HISTORY_CMD" with Some "" | None -> None | Some c -> Some c

let close_quiet fd = try Unix.close fd with Unix.Unix_error _ -> ()

(* poll(2) on one descriptor (history_db_poll.c): ready, or false once the
   timeout in milliseconds passes *)
external poll : Unix.file_descr -> bool -> int -> bool = "mesh_history_poll"

module Make (C : sig
  val command : string
  val config : History_db_local.config
end) =
struct
  (* A name without a slash is the file in the working directory, the one
     History_db_local.enabled checked: Unix.create_process_env would look it
     up in PATH instead. *)
  let command =
    if String.contains C.command '/' then C.command
    else Filename.concat Filename.current_dir_name C.command

  type t = {
    pid : int;
    input : Unix.file_descr;  (** its stdin, non-blocking *)
    output : Unix.file_descr;  (** its stdout *)
    buf : Buffer.t;  (** what it wrote after the last line taken *)
    mutable late : int;  (** replies of abandoned reads still to come *)
    mutable status : Unix.process_status option;
    mutable input_open : bool;
    mutable output_open : bool;
  }

  type failure = Timeout | Read_timeout | Eof | Io of string | Bad_reply

  (* os.environ with MESH_HISTORY_DB *)
  let environment () =
    let own =
      List.filter
        (fun kv ->
          not (String.length kv >= 16 && String.sub kv 0 16 = "MESH_HISTORY_DB="))
        (Array.to_list (Unix.environment ()))
    in
    Array.of_list (own @ [ "MESH_HISTORY_DB=" ^ C.config.database ])

  let start () =
    if not (History_db_local.enabled C.config) then `No_helper
    else
      match Unix.pipe ~cloexec:true () with
      | exception Unix.Unix_error (e, _, _) -> `Cannot_start (Unix.error_message e)
      | in_r, in_w -> (
          match Unix.pipe ~cloexec:true () with
          | exception Unix.Unix_error (e, _, _) ->
              close_quiet in_r;
              close_quiet in_w;
              `Cannot_start (Unix.error_message e)
          | out_r, out_w -> (
              match
                Unix.create_process_env command [| command |] (environment ())
                  in_r out_w Unix.stderr
              with
              | exception Unix.Unix_error (e, _, _) ->
                  List.iter close_quiet [ in_r; in_w; out_r; out_w ];
                  `Cannot_start (Printf.sprintf "%s: %s" command (Unix.error_message e))
              | pid ->
                  close_quiet in_r;
                  close_quiet out_w;
                  Unix.set_nonblock in_w;
                  `Started
                    {
                      pid;
                      input = in_w;
                      output = out_r;
                      buf = Buffer.create 4096;
                      late = 0;
                      status = None;
                      input_open = true;
                      output_open = true;
                    }))

  (* each descriptor closed once: its number may be reused afterwards *)
  let close_input t =
    if t.input_open then (
      t.input_open <- false;
      close_quiet t.input)

  let close_output t =
    if t.output_open then (
      t.output_open <- false;
      close_quiet t.output)

  (* proc.poll() is None. A helper found gone has its pipes closed: the sync
     layer starts the next one without stopping this one. *)
  let alive t =
    match t.status with
    | Some _ -> false
    | None -> (
        match Unix.waitpid [ Unix.WNOHANG ] t.pid with
        | 0, _ -> true
        | _, status ->
            t.status <- Some status;
            close_input t;
            close_output t;
            false
        | exception Unix.Unix_error (e, _, _) ->
            (* no child of that pid any more: never signal the number again *)
            if e = Unix.ECHILD then t.status <- Some (Unix.WEXITED 255);
            close_input t;
            close_output t;
            false)

  exception Fail of failure

  (* ready before the deadline; poll and not Unix.select, which refuses a
     descriptor at or above FD_SETSIZE *)
  let rec select_until ~read fd deadline =
    let left = deadline -. Unix.gettimeofday () in
    if left <= 0. then false
    else
      let ms = int_of_float (Float.ceil (Float.min (left *. 1000.) 3_600_000.)) in
      match poll fd (not read) (max 1 ms) with
      | ready -> ready
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> select_until ~read fd deadline
      | exception Unix.Unix_error (e, _, _) -> raise (Fail (Io (Unix.error_message e)))

  (* _write: a helper that does not read is a failure *)
  let write t data deadline =
    let rec loop off =
      if off < Bytes.length data then
        if not (select_until ~read:false t.input deadline) then raise (Fail Timeout)
        else
          match Unix.write t.input data off (min (Bytes.length data - off) 65536) with
          | n -> loop (off + n)
          | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EWOULDBLOCK | Unix.EINTR), _, _) ->
              loop off
          | exception Unix.Unix_error (e, _, _) -> raise (Fail (Io (Unix.error_message e)))
    in
    loop 0

  (* the first line in buf, the rest kept there *)
  let line_in_buf t =
    let all = Buffer.contents t.buf in
    match String.index_opt all '\n' with
    | None -> None
    | Some i ->
        Buffer.clear t.buf;
        Buffer.add_substring t.buf all (i + 1) (String.length all - i - 1);
        Some (String.sub all 0 i)

  (* _db_take_line: the next line, None when the deadline passes first. Only
     the bytes of each new chunk are searched for the newline. *)
  let take_line t deadline =
    match line_in_buf t with
    | Some _ as line -> line
    | None ->
        let chunk = Bytes.create 65536 in
        let rec loop () =
          if not (select_until ~read:true t.output deadline) then None
          else
            match Unix.read t.output chunk 0 (Bytes.length chunk) with
            | 0 -> raise (Fail Eof)
            | n -> (
                match Bytes.index_from_opt chunk 0 '\n' with
                | Some i when i < n ->
                    Buffer.add_subbytes t.buf chunk 0 i;
                    let line = Buffer.contents t.buf in
                    Buffer.clear t.buf;
                    Buffer.add_subbytes t.buf chunk (i + 1) (n - i - 1);
                    Some line
                | Some _ | None ->
                    Buffer.add_subbytes t.buf chunk 0 n;
                    loop ())
            | exception Unix.Unix_error ((Unix.EAGAIN | Unix.EINTR), _, _) -> loop ()
            | exception Unix.Unix_error (e, _, _) -> raise (Fail (Io (Unix.error_message e)))
        in
        loop ()

  (* _db_exchange *)
  let exchange t ~timeout ~read request =
    if not (t.input_open && t.output_open) then Error Eof
    else
    let deadline = Unix.gettimeofday () +. timeout in
    try
      while t.late > 0 do
        match take_line t deadline with
        | None -> raise (Fail (if read then Read_timeout else Timeout))
        | Some _ -> t.late <- t.late - 1
      done;
      write t (Bytes.of_string (Yojson.Safe.to_string request ^ "\n")) deadline;
      match take_line t deadline with
      | None ->
          if read then (
            t.late <- t.late + 1;
            Error Read_timeout)
          else Error Timeout
      | Some line -> (
          match Yojson.Safe.from_string line with
          | `Assoc _ as reply -> Ok reply
          | _ | (exception Yojson.Json_error _) -> Error Bad_reply)
    with Fail f -> Error f

  let reap t =
    if t.status = None then
      match Unix.waitpid [] t.pid with
      | _, status -> t.status <- Some status
      | exception Unix.Unix_error _ -> ()

  (* proc.kill(); proc.wait() *)
  let stop t =
    close_input t;
    close_output t;
    if t.status = None then (
      (try Unix.kill t.pid Sys.sigkill with Unix.Unix_error _ -> ());
      reap t)

  (* proc.stdin.close(); proc.wait(timeout=10), else proc.kill() *)
  let shutdown t =
    close_input t;
    let deadline = Unix.gettimeofday () +. 10. in
    let rec wait () =
      if alive t then
        if Unix.gettimeofday () >= deadline then stop t
        else (
          Unix.sleepf 0.05;
          wait ())
    in
    wait ();
    close_output t
end
