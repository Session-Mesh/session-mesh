(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Port = struct
  type t = int

  let of_string s =
    let digits =
      s <> ""
      && String.length s <= 5
      && String.for_all (function '0' .. '9' -> true | _ -> false) s
    in
    match if digits then int_of_string_opt s else None with
    | Some n when n >= 1 && n <= 65535 -> Ok n
    | Some _ | None ->
        Error
          (Printf.sprintf
             "MESH_PORT must be a port number between 1 and 65535 (got %S)" s)

  let to_int t = t
end

module Listen_host = struct
  type t = { host : string; loopback : bool }
  type refusal = Not_loopback of string

  (* Python's IPv4Address: four decimal parts of 1 to 3 digits, no leading
     zero, each at most 255. *)
  let ipv4_parts s =
    match String.split_on_char '.' s with
    | [ _; _; _; _ ] as parts ->
        let part p =
          let n = String.length p in
          if
            n >= 1 && n <= 3
            && String.for_all (function '0' .. '9' -> true | _ -> false) p
            && (n = 1 || p.[0] <> '0')
          then
            match int_of_string p with v when v <= 255 -> Some v | _ -> None
          else None
        in
        let parsed = List.map part parts in
        if List.for_all Option.is_some parsed then
          Some (List.filter_map Fun.id parsed)
        else None
    | _ -> None

  (* Exactly ::1, in any spelling inet_pton reads; no scope id. *)
  let is_ipv6_loopback s =
    String.contains s ':'
    && (not (String.contains s '%'))
    &&
    match Unix.inet_addr_of_string s with
    | addr -> addr = Unix.inet6_addr_loopback
    | exception Failure _ -> false

  let loopback host =
    host = "localhost"
    || (match ipv4_parts host with Some (127 :: _) -> true | _ -> false)
    || is_ipv6_loopback host

  let check ~allow_non_loopback host =
    if loopback host then Ok { host; loopback = true }
    else if allow_non_loopback then Ok { host; loopback = false }
    else Error (Not_loopback host)

  let to_string t = t.host
  let is_loopback t = t.loopback
end

module Backend_socket = struct
  type t = string

  let make ~(runtime_dir : Mesh_platform.runtime_dir) port =
    Filename.concat runtime_dir.path
      (Filename.concat "session-mesh"
         (Printf.sprintf "web-%d.sock" (Port.to_int port)))

  let path t = t
end

type t = {
  port : Port.t;
  host : Listen_host.t;
  backend : Backend_socket.t;
  pty_socket : string;
  conf_dir : string;
  trust_proxy : bool;
  local_extension : string option;
}

type error =
  | Bad_port of string
  | Refused_host of Listen_host.refusal
  | No_runtime_dir of string
  | Bad_conf_dir of string

let error_message = function
  | Bad_port message -> message
  | Refused_host (Listen_host.Not_loopback host) ->
      Printf.sprintf
        "refusing MESH_HOST=%S: not a loopback address (127.0.0.0/8, ::1, \
         localhost); set MESH_ALLOW_NON_LOOPBACK=1 to override"
        host
  | No_runtime_dir message | Bad_conf_dir message -> message

let read ~getenv =
  let ( let* ) = Result.bind in
  let* port =
    Port.of_string (Option.value (getenv "MESH_PORT") ~default:"7690")
    |> Result.map_error (fun m -> Bad_port m)
  in
  let* host =
    Listen_host.check
      ~allow_non_loopback:(getenv "MESH_ALLOW_NON_LOOPBACK" = Some "1")
      (Option.value (getenv "MESH_HOST") ~default:"127.0.0.1")
    |> Result.map_error (fun r -> Refused_host r)
  in
  let* runtime_dir =
    Mesh_platform.runtime_dir ~getenv ()
    |> Result.map_error (fun m -> No_runtime_dir m)
  in
  let* conf_dir =
    Mesh_paths.conf_dir getenv |> Result.map_error (fun m -> Bad_conf_dir m)
  in
  Ok
    {
      port;
      host;
      backend = Backend_socket.make ~runtime_dir port;
      pty_socket = Mesh_platform.socket_path runtime_dir;
      conf_dir;
      trust_proxy = getenv "MESH_TRUST_PROXY" = Some "1";
      local_extension =
        (if getenv "MESH_LOCAL_EXTENSION" = Some "1" then
           Some
             (Filename.concat runtime_dir.path
                (Filename.concat "session-mesh"
                   (Printf.sprintf "extension-%d.sock" (Port.to_int port))))
         else None);
    }
