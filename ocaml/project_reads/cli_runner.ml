(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let output_bytes = 2 * 1024 * 1024
let error_bytes = 8192

type t = {
  run :
    allow_list:bool ->
    executable:string option ->
    string list ->
    (Pyjson.json, Refusal.t) result;
}

let unsupported = Error (Refusal.v Unsupported Roster_runtime_unavailable)

exception Limit

let read_bounded flow limit =
  let buffer = Buffer.create 4096 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | n ->
        if Buffer.length buffer + n > limit then raise Limit;
        Buffer.add_string buffer (Cstruct.to_string ~len:n chunk);
        loop ()
    | exception End_of_file -> Buffer.contents buffer
  in
  loop ()

let kill_group pid = try Unix.kill (-pid) Sys.sigkill with Unix.Unix_error _ -> ()

let decode ~allow_list out =
  match Pyjson.decode_unique ~max_bytes:output_bytes out with
  | Ok (`Assoc _ as v) -> Ok v
  | Ok (`List _ as v) when allow_list -> Ok v
  | Ok _ | Error _ -> Error (Refusal.v Failed Producer_invalid)

let spawn_and_read ~mgr ~allow_list executable args =
  Eio.Switch.run @@ fun sw ->
  let out_r, out_w = Eio_unix.pipe sw and err_r, err_w = Eio_unix.pipe sw in
  let null =
    Eio_unix.Fd.of_unix ~sw ~close_unix:true
      (Unix.openfile "/dev/null" [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0)
  in
  match (Eio_unix.Resource.fd_opt out_w, Eio_unix.Resource.fd_opt err_w) with
  | Some out_fd, Some err_fd -> (
      let spawned =
        try
          Ok
            (Eio_unix.Process.spawn_unix ~sw mgr ~pgid:0
               ~fds:[ (0, null, `Blocking); (1, out_fd, `Blocking); (2, err_fd, `Blocking) ]
               ~executable (executable :: args))
        with Eio.Io _ | Unix.Unix_error _ -> Error ()
      in
      Eio_unix.Fd.close out_fd;
      Eio_unix.Fd.close err_fd;
      match spawned with
      | Error () -> unsupported
      | Ok process ->
          let pid = Eio.Process.pid process in
          let finish () =
            (* The private group also owns the descendants of an exited leader. The leader is then
               reaped by the release of [sw], which never waits unprotected on a cancelled fiber. *)
            kill_group pid
          in
          Fun.protect ~finally:finish (fun () ->
              match
                let out = ref "" in
                Eio.Fiber.all
                  [
                    (fun () -> out := read_bounded out_r output_bytes);
                    (fun () -> ignore (read_bounded err_r error_bytes));
                  ];
                (!out, Eio.Process.await process)
              with
              | exception Limit -> Error (Refusal.v Failed Producer_output_limit)
              | out, `Exited 0 -> decode ~allow_list out
              | _, (`Exited _ | `Signaled _) -> Error (Refusal.v Unavailable Producer_refused)))
  | _ -> unsupported

let process ~mgr =
  let run ~allow_list ~executable args =
    match executable with
    | None | Some "" -> unsupported
    | Some executable when Filename.is_relative executable -> unsupported
    | Some executable -> spawn_and_read ~mgr ~allow_list executable args
  in
  { run }

let is_executable_file path =
  match Unix.stat path with
  | { Unix.st_kind = S_REG | S_LNK; _ } -> ( try Unix.access path [ Unix.X_OK ]; true with Unix.Unix_error _ -> false)
  | _ -> false
  | exception Unix.Unix_error _ -> false

let which ~path name =
  let path = match path with Some p -> p | None -> "/bin:/usr/bin" in
  let candidate dir = if dir = "" then name else Filename.concat dir name in
  List.find_map
    (fun dir ->
      let file = candidate dir in
      if is_executable_file file then Some file else None)
    (String.split_on_char ':' path)
