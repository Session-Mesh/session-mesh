(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type output = Whole | Bounded of { limit : int } | First_line of { limit : int }
type outcome = Exited of { code : int; output : string } | No_answer

exception Over_limit

let read_all ?limit flow =
  let buf = Buffer.create 4096 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | n ->
        if Option.fold ~none:false ~some:(fun limit -> Buffer.length buf + n > limit) limit then raise Over_limit;
        Buffer.add_string buf (Cstruct.to_string ~off:0 ~len:n chunk);
        loop ()
    | exception (End_of_file | Eio.Io _) -> Buffer.contents buf
  in
  loop ()

(* asyncio's readline: the line with its newline, or what came before the end;
   a newline found past [limit] bytes, or [limit] bytes without one, is
   refused *)
let read_line ~limit flow =
  let buf = Buffer.create 4096 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | n -> (
        let piece = Cstruct.to_string ~off:0 ~len:n chunk in
        match String.index_opt piece '\n' with
        | Some i ->
            if Buffer.length buf + i > limit then raise Over_limit;
            Buffer.add_string buf (String.sub piece 0 (i + 1));
            Buffer.contents buf
        | None ->
            Buffer.add_string buf piece;
            if Buffer.length buf > limit then raise Over_limit;
            loop ())
    | exception (End_of_file | Eio.Io _) -> Buffer.contents buf
  in
  loop ()

let drain flow =
  let chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | _ -> loop ()
    | exception (End_of_file | Eio.Io _) -> ()
  in
  loop ()

let code_of = function `Exited c -> c | `Signaled s -> -s

module For_testing = struct
  type event = Reading | Await_exit | Timed_out

  let observer : (event -> unit) Eio.Fiber.key = Eio.Fiber.create_key ()
  let observe_whole notify fn = Eio.Fiber.with_binding observer notify fn

  let notify output event =
    match output with
    | Whole -> (match Eio.Fiber.get observer with Some f -> f event | None -> ())
    | First_line _ | Bounded _ -> ()
end

let run ~mgr ~clock ~env ~executable ~args ~stdin ~timeout output =
  Eio.Switch.run @@ fun sw ->
  let in_r, in_w = Eio_unix.pipe sw and out_r, out_w = Eio_unix.pipe sw in
  let null =
    Eio_unix.Fd.of_unix ~sw ~close_unix:true
      (Unix.openfile "/dev/null" [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0)
  in
  match (Eio_unix.Resource.fd_opt in_r, Eio_unix.Resource.fd_opt out_w) with
  | None, _ | _, None -> No_answer
  | Some in_fd, Some out_fd -> (
      let stdin_fd = match stdin with Some _ -> in_fd | None -> null in
      let own_group =
        match output with First_line _ | Bounded _ -> true | Whole -> false
      in
      let spawned =
        try
          Ok
            (Eio_unix.Process.spawn_unix ~sw mgr
               ?pgid:(if own_group then Some 0 else None)
               ~env:(Eio.Process.Env.of_bindings env)
               ~fds:
                 [
                   (0, stdin_fd, `Blocking);
                   (1, out_fd, `Blocking);
                   (2, null, `Blocking);
                 ]
               ~executable (executable :: args))
        with Eio.Io _ | Unix.Unix_error _ -> Error ()
      in
      Eio_unix.Fd.close in_fd;
      Eio_unix.Fd.close out_fd;
      match spawned with
      | Error () -> No_answer
      | Ok process ->
          let pid = Eio.Process.pid process in
          let exited = ref false in
          let finish () =
            (match output with
            | First_line _ | Bounded _ -> (
                try Unix.kill (-pid) Sys.sigkill with Unix.Unix_error _ -> ())
            | Whole -> (
                if not !exited then
                  try Unix.kill pid Sys.sigkill with Unix.Unix_error _ -> ()));
            Eio.Cancel.protect (fun () ->
                ignore
                  (Eio.Time.with_timeout clock 5. (fun () ->
                       Ok (Eio.Process.await process))))
          in
          Fun.protect ~finally:finish (fun () ->
              (try
                 (match stdin with
                 | Some bytes -> Eio.Flow.copy_string bytes in_w
                 | None -> ());
                 Eio.Flow.close in_w
               with _ -> ());
              match
                Eio.Time.with_timeout clock timeout (fun () ->
                    match output with
                    | Whole | Bounded _ ->
                        let limit = match output with Bounded { limit } -> Some limit | Whole | First_line _ -> None in
                        For_testing.notify output Reading;
                        let out = read_all ?limit out_r in
                        For_testing.notify output Await_exit;
                        let status = Eio.Process.await process in
                        exited := true;
                        Ok (code_of status, out)
                    | First_line { limit } ->
                        let line = read_line ~limit out_r in
                        let status =
                          Eio.Fiber.first
                            (fun () ->
                              drain out_r;
                              Eio.Fiber.await_cancel ())
                            (fun () -> Eio.Process.await process)
                        in
                        exited := true;
                        Ok (code_of status, line))
              with
              | exception Over_limit -> No_answer
              | Error `Timeout ->
                  For_testing.notify output Timed_out;
                  No_answer
              | Ok (code, output) -> Exited { code; output }))
