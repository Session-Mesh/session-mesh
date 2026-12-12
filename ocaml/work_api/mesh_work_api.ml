(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t
type reply = { status : int; content_type : string; cache_control : string option; body : string }
type caller = { owner_browser : bool; content_type : string }

let mime_of_header = function
  | None -> "application/octet-stream"
  | Some raw ->
      let main = String.trim (List.hd (String.split_on_char ';' raw)) in
      let main = String.lowercase_ascii main in
      if main = "" then "application/octet-stream"
      else if String.contains main '/' then main
      else "text/plain"

let caller ~authorization_header ~owner_cookie ~content_type_header =
  { owner_browser = (not authorization_header) && owner_cookie; content_type = mime_of_header content_type_header }

type program = Work_read | Work_write

let program_name = function Work_read -> "work-read" | Work_write -> "work-write"
let write_ops = [ "answer" ]

type refusal = Unauthorized | Unsupported_media_type

(* A body is at most 16 KiB, so a depth bound of 20000 never refuses one: Python's [json.loads] has none
   that a body of that size can reach. *)
let limits max_bytes = { Mesh_jsonl_value.max_bytes; max_depth = 20_000; invalid_utf8 = Reject }

let is_write body =
  match Mesh_jsonl_value.decode (limits (String.length body + 1)) body with
  | Ok (`Assoc fields) -> (
      match List.assoc_opt "op" fields with Some (`String op) -> List.mem op write_ops | _ -> false)
  | Ok _ | Error _ -> false

let program_of_body caller body =
  if is_write body then
    if not caller.owner_browser then Error Unauthorized
    else if caller.content_type <> "application/json" then Error Unsupported_media_type
    else Ok Work_write
  else Ok Work_read

let child_env ~getenv =
  let present name = Option.map (fun v -> (name, v)) (getenv name) in
  let path =
    match getenv "PATH" with
    | None -> ""
    | Some p -> String.concat ":" (List.filter (fun e -> e <> "" && e.[0] = '/') (String.split_on_char ':' p))
  in
  List.filter_map present [ "HOME"; "WL_HOME" ] @ if path <> "" then [ ("PATH", path) ] else []

let child_env_read ~getenv =
  let base = child_env ~getenv in
  match getenv "MESH_WORK_INSTANCE_REGISTRATION" with
  | Some path -> ("MESH_WORK_INSTANCE_REGISTRATION", path) :: base
  | None -> base

(* ---- finding the program *)

type installation = { getenv : string -> string option; home : string; install_dir : string }

let normpath path =
  (* os.path.normpath for an absolute path: "//" is kept, three slashes are one *)
  let lead = if String.length path >= 2 && path.[0] = '/' && path.[1] = '/' && not (String.length path >= 3 && path.[2] = '/') then "//" else "/" in
  let parts =
    List.fold_left
      (fun acc part ->
        match part with
        | "" | "." -> acc
        | ".." -> ( match acc with [] -> [] | _ :: rest -> rest)
        | p -> p :: acc)
      []
      (String.split_on_char '/' path)
  in
  lead ^ String.concat "/" (List.rev parts)

let runtime_bin i =
  match i.getenv "MESH_BIN_DIR" with
  | Some configured when configured <> "" ->
      if configured.[0] <> '/' then Error `Not_absolute else Ok (normpath configured)
  | _ -> Ok (Filename.concat i.install_dir "bin")

let is_dir p = try Sys.is_directory p with Sys_error _ -> false
let exists p = Sys.file_exists p

let switch_bin i =
  let ( / ) = Filename.concat in
  match i.getenv "MESH_OPAM_SWITCH" with
  | None | Some "" -> (
      match i.getenv "OPAM_SWITCH_PREFIX" with
      | Some prefix when prefix <> "" -> prefix / "bin"
      | _ -> i.install_dir / "_opam" / "bin")
  | Some switch ->
      if switch.[0] = '/' then
        let directory = try Unix.realpath switch with Unix.Unix_error _ -> switch in
        if (not (exists (directory / "_opam"))) && is_dir (directory / "bin") then directory / "bin"
        else directory / "_opam" / "bin"
      else
        let root = match i.getenv "OPAMROOT" with Some r when r <> "" -> r | _ -> i.home / ".opam" in
        root / switch / "bin"

let is_regular p = try (Unix.stat p).Unix.st_kind = Unix.S_REG with Unix.Unix_error _ -> false

let helper_command i program =
  let var = "MESH_" ^ String.uppercase_ascii (String.map (fun c -> if c = '-' then '_' else c) program) ^ "_CMD" in
  match i.getenv var with
  | Some explicit -> Ok (if explicit <> "" && explicit.[0] = '/' && is_regular explicit then Some explicit else None)
  | None -> (
      match runtime_bin i with
      | Error e -> Error e
      | Ok runtime ->
          let dirs = runtime :: (match i.getenv "MESH_BIN_DIR" with Some d when d <> "" -> [] | _ -> [ switch_bin i ]) in
          Ok (List.find_map (fun d -> let f = Filename.concat d program in if is_regular f then Some f else None) dirs))

(* ---- the route *)

let body_max = 16384
let line_max = 2 * 1024 * 1024
let slots = 4

type t = {
  mgr : Eio_unix.Process.mgr_ty Eio.Resource.t;
  sleep_clock : float Eio.Time.clock_ty Eio.Resource.t;
  installation : installation;
  gate : Eio.Semaphore.t;
  timeout : float;
}

let timeout_of getenv =
  let valid s =
    (* \d{1,5}(\.\d+)? *)
    let digits s = s <> "" && String.for_all (function '0' .. '9' -> true | _ -> false) s in
    match String.split_on_char '.' s with
    | [ a ] -> digits a && String.length a <= 5
    | [ a; b ] -> digits a && String.length a <= 5 && digits b
    | _ -> false
  in
  let s = String.trim (Option.value (getenv "MESH_WORK_READ_TIMEOUT") ~default:"5") in
  match if valid s then float_of_string_opt s else None with Some f when f > 0. -> f | _ -> 5.

let create ~clock ~mgr installation =
  {
    mgr = (mgr :> Eio_unix.Process.mgr_ty Eio.Resource.t);
    sleep_clock = (clock :> float Eio.Time.clock_ty Eio.Resource.t);
    installation;
    gate = Eio.Semaphore.make slots;
    timeout = timeout_of installation.getenv;
  }

type outcome = Reply of reply | Refused of refusal | Internal_error

let error status code message =
  let body =
    Mesh_project_reads.Pyjson.dumps_default
      (`Assoc [ ("error", `Assoc [ ("code", `String code); ("message", `String message) ]) ])
  in
  (* web.json_response *)
  { status; content_type = "application/json; charset=utf-8"; cache_control = Some "no-store"; body }

let exit_status = function 0 -> 200 | 2 -> 400 | 3 -> 404 | 8 -> 409 | _ -> 502

let lstrip_ascii s =
  let n = String.length s in
  let i = ref 0 in
  while !i < n && (match s.[!i] with ' ' | '\t' | '\n' | '\r' | '\011' | '\012' -> true | _ -> false) do incr i done;
  String.sub s !i (n - !i)

exception Too_large
exception Cannot_start

let read_line flow =
  let buffer = Buffer.create 4096 and chunk = Cstruct.create 65536 in
  let rec loop () =
    match Eio.Flow.single_read flow chunk with
    | n -> (
        let data = Cstruct.to_string ~len:n chunk in
        match String.index_opt data '\n' with
        | Some i ->
            if Buffer.length buffer + i > line_max then raise Too_large;
            Buffer.add_string buffer (String.sub data 0 (i + 1));
            Buffer.contents buffer
        | None ->
            if Buffer.length buffer + n > line_max then raise Too_large;
            Buffer.add_string buffer data;
            loop ())
    | exception End_of_file -> Buffer.contents buffer
  in
  loop ()

(* What follows the answer line is read and dropped (up to the stream limit,
   as Python's StreamReader buffers it) so that a helper that goes on writing
   can still exit. *)
let drain flow =
  let chunk = Cstruct.create 65536 in
  let rec loop seen =
    if seen < line_max then
      match Eio.Flow.single_read flow chunk with
      | n -> loop (seen + n)
      | exception (End_of_file | Eio.Io _) -> ()
  in
  loop 0

let run t program command body =
  let name = program_name program in
  let limit = match program with Work_read -> t.timeout | Work_write -> Float.max t.timeout 30. in
  let reply_of out status = { status; content_type = "application/json"; cache_control = Some "no-store"; body = out } in
  Eio.Switch.run @@ fun sw ->
  let in_r, in_w = Eio_unix.pipe sw and out_r, out_w = Eio_unix.pipe sw in
  let null = Eio_unix.Fd.of_unix ~sw ~close_unix:true (Unix.openfile "/dev/null" [ Unix.O_WRONLY; Unix.O_CLOEXEC ] 0) in
  match (Eio_unix.Resource.fd_opt in_r, Eio_unix.Resource.fd_opt out_w) with
  | Some in_fd, Some out_fd -> (
      let spawned =
        try
          Ok
            (Eio_unix.Process.spawn_unix ~sw t.mgr ~pgid:0
               ~env:(Eio.Process.Env.of_bindings
                       ((if program = Work_read then child_env_read else child_env)
                          ~getenv:t.installation.getenv))
               ~fds:[ (0, in_fd, `Blocking); (1, out_fd, `Blocking); (2, null, `Blocking) ]
               ~executable:command [ command; "--request" ])
        with Eio.Io _ | Unix.Unix_error _ -> Error ()
      in
      Eio_unix.Fd.close in_fd;
      Eio_unix.Fd.close out_fd;
      match spawned with
      | Error () -> error 503 "not_available" (name ^ " could not start")
      | Ok process ->
          let pid = Eio.Process.pid process in
          let finish () =
            (try Unix.kill (-pid) Sys.sigkill with Unix.Unix_error _ -> ());
            Eio.Cancel.protect (fun () ->
                ignore (Eio.Time.with_timeout t.sleep_clock 5. (fun () -> Ok (Eio.Process.await process))))
          in
          Fun.protect ~finally:finish (fun () ->
              (* The body is small: the write fits the pipe, and a program that
                 does not read it only breaks it. *)
              (try
                 Eio.Flow.copy_string body in_w;
                 Eio.Flow.close in_w
               with _ -> ());
              match
                Eio.Time.with_timeout t.sleep_clock limit (fun () ->
                    let line = read_line out_r in
                    let status =
                      Eio.Fiber.first
                        (fun () ->
                          drain out_r;
                          Eio.Fiber.await_cancel ())
                        (fun () -> Eio.Process.await process)
                    in
                    Ok (line, status))
              with
              | exception Too_large -> error 502 "output_too_large" (name ^ " output too large")
              | Error `Timeout -> error 504 "timeout" (name ^ " took too long")
              | Ok (_, `Signaled _) -> error 502 "internal" (name ^ " gave no complete answer")
              | Ok (line, `Exited code) ->
                  if line = "" || line.[String.length line - 1] <> '\n' then
                    error 502 "internal" (name ^ " gave no complete answer")
                  else reply_of line (exit_status code)))
  | _ -> error 503 "not_available" (name ^ " could not start")

let relay t caller ~body =
  if String.length body > body_max || not (String.length (lstrip_ascii body) > 0 && (lstrip_ascii body).[0] = '{') then
    Reply (error 400 "invalid_input" (Printf.sprintf "a JSON object of at most %d bytes is expected" body_max))
  else
    match program_of_body caller body with
    | Error r -> Refused r
    | Ok program -> (
        match helper_command t.installation (program_name program) with
        | Error `Not_absolute -> Internal_error
        | Ok None -> Reply (error 503 "not_available" (program_name program ^ " is not installed"))
        | Ok (Some command) ->
            if Eio.Semaphore.get_value t.gate = 0 then Reply (error 503 "busy" "too many work requests")
            else begin
              Eio.Semaphore.acquire t.gate;
              Fun.protect ~finally:(fun () -> Eio.Semaphore.release t.gate) (fun () -> Reply (run t program command body))
            end)

module Projects = struct
  let body_max = 128 * 1024

  let host_ops =
    [
      "project_capabilities"; "project_list"; "project_read"; "project_create"; "project_settings";
      "project_status"; "project_observation_status"; "project_observation_start";
      "project_observation_page"; "project_observation_cancel";
    ]

  type host_error = { http_status : int; text : string }
  type nonrec outcome = Reply of reply | Rejected of reply | Host_failed of host_error

  let text status body = { status; content_type = "text/plain; charset=utf-8"; cache_control = None; body }

  let relay ~host ~body =
    if String.length body > body_max then
      Rejected (text 413 (Printf.sprintf "Maximum request body size %d exceeded." body_max))
    else
      match Mesh_jsonl_value.decode (limits body_max) body with
      | Error _ -> Rejected (text 400 "Invalid project request")
      | Ok (`Assoc fields as request) -> (
          match List.assoc_opt "op" fields with
          | Some (`String op) when List.mem op host_ops -> (
              match host request with
              | Error e -> Host_failed e
              | Ok reply ->
                  Reply
                    {
                      status = 200;
                      content_type = "application/json; charset=utf-8";
                      cache_control = Some "no-store";
                      body = Mesh_project_reads.Pyjson.dumps_default reply;
                    })
          | _ -> Rejected (text 400 "Unsupported project operation"))
      | Ok _ -> Rejected (text 400 "Unsupported project operation")
end
