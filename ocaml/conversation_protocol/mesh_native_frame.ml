(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type source = In_process | Command of string | Missing

(* helper_command("mesh-history"): an explicit override must be an absolute
   path to a file (os.path.isfile follows links) *)
let resolve_source getenv =
  match Mesh_environment.read ?getenv Mesh_environment.history_helper with
  | None -> In_process
  | Some command -> (
      if Filename.is_relative command then Missing
      else
        match (Unix.stat command).Unix.st_kind with
        | Unix.S_REG -> Command command
        | _ -> Missing
        | exception (Unix.Unix_error _ | Invalid_argument _) -> Missing)

let source ~getenv = resolve_source (Some getenv)

let required ~what = Printf.sprintf "mesh-history with %s support is required" what
let close_quiet fd = try Unix.close fd with Unix.Unix_error _ -> ()

let rec write_all fd bytes off len =
  if len > 0 then
    match Unix.write fd bytes off len with
    | n -> write_all fd bytes (off + n) (len - n)
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> write_all fd bytes off len

let read_all fd =
  let buffer = Buffer.create 4096 and chunk = Bytes.create 65536 in
  let rec loop () =
    match Unix.read fd chunk 0 (Bytes.length chunk) with
    | 0 -> Buffer.contents buffer
    | n ->
        Buffer.add_subbytes buffer chunk 0 n;
        loop ()
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> loop ()
  in
  loop ()

let rec wait pid =
  match Unix.waitpid [] pid with
  | _, Unix.WEXITED code -> code
  | _, (Unix.WSIGNALED _ | Unix.WSTOPPED _) -> -1
  | exception Unix.Unix_error (Unix.EINTR, _, _) -> wait pid

(* subprocess.run([command, flag], input=body + b"\n", stdout=PIPE,
   stderr=DEVNULL, cwd="/", pass_fds=(life_read,), env=...): the exit code and
   the whole of stdout *)
let run ~command ~flag ~conf_dir body =
  let life_read, life_write = Unix.pipe ~cloexec:true () in
  Fun.protect
    ~finally:(fun () ->
      close_quiet life_read;
      close_quiet life_write)
    (fun () ->
      let st = Unix.fstat life_read in
      (* OCaml's Unix.fstat gives the helper the same tagged ints *)
      let env =
        [|
          "PATH=/usr/bin:/bin";
          "MESH_CONF_DIR=" ^ conf_dir;
          Printf.sprintf "MESH_CONVERSATION_LIFELINE=%d:%d:%d"
            (Obj.magic life_read : int)
            st.Unix.st_dev st.Unix.st_ino;
        |]
      in
      let in_r, in_w = Unix.pipe ~cloexec:true () in
      let out_r, out_w =
        try Unix.pipe ~cloexec:true ()
        with e ->
          close_quiet in_r;
          close_quiet in_w;
          raise e
      in
      let devnull =
        try Unix.openfile "/dev/null" [ Unix.O_WRONLY; Unix.O_CLOEXEC ] 0
        with e ->
          List.iter close_quiet [ in_r; in_w; out_r; out_w ];
          raise e
      in
      let pid =
        match Unix.fork () with
        | 0 -> (
            try
              Unix.dup2 ~cloexec:false in_r Unix.stdin;
              Unix.dup2 ~cloexec:false out_w Unix.stdout;
              Unix.dup2 ~cloexec:false devnull Unix.stderr;
              (* only the read end crosses the exec; the write end stays
                 here, so its end tells the helper this server is gone *)
              Unix.clear_close_on_exec life_read;
              Unix.chdir "/";
              Unix.execve command [| command; flag |] env
            with _ -> Unix._exit 127)
        | pid -> pid
        | exception e ->
            List.iter close_quiet [ in_r; in_w; out_r; out_w; devnull ];
            raise e
      in
      List.iter close_quiet [ in_r; out_w; devnull ];
      (* the helper reads its frame before it answers: write it all, then
         read to the end *)
      let data = Bytes.of_string (body ^ "\n") in
      (try write_all in_w data 0 (Bytes.length data)
       with Unix.Unix_error (Unix.EPIPE, _, _) -> ());
      close_quiet in_w;
      let output =
        Fun.protect ~finally:(fun () -> close_quiet out_r) (fun () -> read_all out_r)
      in
      (wait pid, output))

let count_newlines s =
  String.fold_left (fun n c -> if c = '\n' then n + 1 else n) 0 s

let exchange ~command ~flag ~what ~conf_dir body =
  let invalid = Printf.sprintf "invalid mesh-history %s response" what in
  match run ~command ~flag ~conf_dir body with
  | exception Unix.Unix_error (e, _, _) ->
      (* subprocess.run's OSError *)
      Error (Printf.sprintf "cannot start %s: %s" command (Unix.error_message e))
  | 75, _ -> Error (Printf.sprintf "mesh-history %s lifetime signal unavailable" what)
  | code, frame ->
      if code <> 0 || (not (String.ends_with ~suffix:"\n" frame)) || count_newlines frame <> 1
      then Error invalid
      else (
        match Yojson.Safe.from_string frame with
        | exception Yojson.Json_error _ -> Error invalid
        | `Assoc fields as reply when List.assoc_opt "version" fields = Some (`Int 1) -> Ok reply
        | _ -> Error (Printf.sprintf "incompatible mesh-history %s response" what))

let conversation_failed = "mesh-history conversation-name operation failed or helper is incompatible"

(* response == {"version": 1, "error": "registry_unreadable"}: a dict
   comparison, whatever the order of the members *)
let registry_unreadable = function
  | `Assoc fields ->
      List.sort compare fields
      = [ ("error", `String "registry_unreadable"); ("version", `Int 1) ]
  | _ -> false

let conversation ?getenv ~conf_dir request =
  let what = "conversation-name" in
  match resolve_source getenv with
  | In_process -> (
      match
        Conversation_protocol.execute ~path:(Filename.concat conf_dir "conversation-names.json") request
      with
      | reply -> Ok reply
      | exception (Unix.Unix_error _ | Sys_error _ | Invalid_argument _ | Failure _) -> Error conversation_failed)
  | Missing -> Error (required ~what)
  | Command command -> (
      match Yojson.Safe.to_string request with
      | exception (Yojson.Json_error _ | Invalid_argument _) -> Error conversation_failed
      | text -> exchange ~command ~flag:"--conversation-names" ~what ~conf_dir text)

let board ?getenv ~conf_dir ~in_process frame =
  match resolve_source getenv with
  | In_process -> in_process frame
  | Missing -> None
  | Command command -> (
      match exchange ~command ~flag:"--board-store" ~what:"board-store" ~conf_dir frame with
      | Ok reply -> Some (Yojson.Safe.to_string reply)
      | Error _ -> None)
