(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

let max_message = 256 * 1024
let max_executable = 128 * 1024 * 1024

type t = { path : string; sha256 : string }

let matches { path; sha256 } =
  try
    let fd = Unix.openfile path [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 in
    Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
        let stat = Unix.fstat fd in
        if stat.st_kind <> Unix.S_REG || stat.st_size > max_executable then false
        else
          let buffer = Bytes.create 65536 in
          let rec hash context remaining =
            match Unix.read fd buffer 0 (min (Bytes.length buffer) (remaining + 1)) with
            | 0 -> Digestif.SHA256.(to_hex (get context)) = sha256
            | count when count > remaining -> false
            | count ->
                hash (Digestif.SHA256.feed_bytes context ~len:count buffer)
                  (remaining - count)
          in
          hash (Digestif.SHA256.init ()) max_executable)
  with Unix.Unix_error _ -> false

let pin ~path ~sha256 =
  if Filename.is_relative path then Error ()
  else
    let executable = { path; sha256 } in
    if matches executable then Ok executable else Error ()

let exchange ~clock ~manager executable ~timeout input =
  let request = Yojson.Safe.to_string input ^ "\n" in
  if not (Float.is_finite timeout) || timeout <= 0.
     || String.length request > max_message || not (matches executable)
  then Error ()
  else
    try
      Eio.Time.with_timeout_exn clock timeout (fun () ->
          Eio.Switch.run ~name:"connector-exchange" (fun sw ->
              let input_r, input_w = Eio.Process.pipe ~sw manager in
              let output_r, output_w = Eio.Process.pipe ~sw manager in
              let process =
                Eio.Process.spawn ~sw manager ~env:[||] ~stdin:input_r ~stdout:output_w
                  ~stderr:Eio.Flow.null [ executable.path ]
              in
              Eio.Flow.close input_r;
              Eio.Flow.close output_w;
              let send () =
                Fun.protect
                  ~finally:(fun () -> Eio.Flow.close input_w)
                  (fun () -> Eio.Flow.copy_string request input_w)
              in
              let receive () =
                Eio.Buf_read.parse Eio.Buf_read.take_all ~max_size:max_message output_r
              in
              let (), response = Eio.Fiber.pair send receive in
              match Eio.Process.await process with
              | `Exited 0 ->
                  Result.map (fun body -> Yojson.Safe.from_string body) response
                  |> Result.map_error (fun _ -> ())
              | `Exited _ | `Signaled _ -> Error ()))
    with
    | Eio.Cancel.Cancelled _ as error -> raise error
    | Eio.Time.Timeout | Eio.Io _ | Eio.Buf_read.Buffer_limit_exceeded
    | Yojson.Json_error _ | Unix.Unix_error _ -> Error ()
