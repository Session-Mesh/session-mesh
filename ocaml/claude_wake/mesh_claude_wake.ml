(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_wake_types

let min_version = (2, 1, 325)
let socket_option = "--messaging-socket-path"
let max_socket_path = 103
let version_seconds = 3.0
let state_file = "wake-lines.json"

let socket_name nonce =
  let digest =
    Digestif.SHA256.digest_string
      ("session-mesh/claude-wake\000" ^ Nonce.to_string nonce)
  in
  String.sub (Digestif.SHA256.to_hex digest) 0 20 ^ ".sock"

let socket_path dir nonce = Socket_path.of_name dir (socket_name nonce)

(* The names below are fixed components: [concat] cannot refuse them. *)
let component dir name =
  match Abs_path.concat dir name with Some p -> p | None -> assert false

let socket_path_fits dir nonce =
  let path = Abs_path.to_string (component dir (socket_name nonce)) in
  String.length path <= max_socket_path

(* Python hashes and returns [Path(preferred)]: the pathlib form. *)
let wake_directory ~preferred ~fallback_root =
  let preferred = Abs_path.normalize preferred in
  let probe =
    Abs_path.to_string (component preferred (String.make 20 '0' ^ ".sock"))
  in
  if String.length probe <= max_socket_path then preferred
  else
    let tag =
      String.sub
        (Digestif.SHA256.to_hex
           (Digestif.SHA256.digest_string (Abs_path.to_string preferred)))
        0 8
    in
    component fallback_root
      (Printf.sprintf "session-mesh-%d-%s" (Unix.getuid ()) tag)

(* pathlib's mkdir: the leaf gets [mode], missing ancestors the default mode. *)
let rec mkdir_p ~mode path =
  match Unix.mkdir path mode with
  | () -> ()
  | exception Unix.Unix_error (Unix.EEXIST, _, _) -> (
      match Unix.stat path with
      | { Unix.st_kind = Unix.S_DIR; _ } -> ()
      | _ -> raise (Unix.Unix_error (Unix.EEXIST, "mkdir", path))
      | exception Unix.Unix_error _ ->
          raise (Unix.Unix_error (Unix.EEXIST, "mkdir", path)))
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      let parent = Filename.dirname path in
      if parent = path then raise (Unix.Unix_error (Unix.ENOENT, "mkdir", path));
      mkdir_p ~mode:0o777 parent;
      mkdir_p ~mode path

let ensure_directory dir =
  let dir = Abs_path.normalize dir in
  let path = Abs_path.to_string dir in
  match
    mkdir_p ~mode:0o700 (Filename.dirname path);
    mkdir_p ~mode:0o700 path
  with
  | () -> Dir.check dir
  | exception Unix.Unix_error _ -> None

let clear_socket dir nonce =
  match socket_path dir nonce with
  | None -> ()
  | Some path -> (
      let path = Socket_path.to_string path in
      match Dir.check (Dir.path dir) with
      | None -> ()
      | Some _ -> (
          match Unix.lstat path with
          | { Unix.st_kind = Unix.S_SOCK; st_uid; _ }
            when st_uid = Unix.getuid () -> (
              try Unix.unlink path with Unix.Unix_error _ -> ())
          | _ -> ()
          | exception Unix.Unix_error _ -> ()))

(* ---------------------------------------------------------- the Claude binary *)

let parse_version text =
  (* "X.Y.Z (Claude Code)" and nothing else, after stripping. *)
  let text = Mesh_pycompat.strip text in
  let suffix = " (Claude Code)" in
  let sl = String.length suffix and tl = String.length text in
  if tl <= sl || String.sub text (tl - sl) sl <> suffix then None
  else
    match String.split_on_char '.' (String.sub text 0 (tl - sl)) with
    | [ a; b; c ]
      when List.for_all
             (fun p ->
               p <> "" && String.for_all (fun ch -> ch >= '0' && ch <= '9') p)
             [ a; b; c ] -> (
        try Some (int_of_string a, int_of_string b, int_of_string c)
        with Failure _ -> None)
    | _ -> None

(* What subprocess executes for [executable] (Python 3.12, POSIX): a name with
   a directory part as given, a bare name (found by [which] in an empty PATH
   entry) under each entry of the child's PATH ([os.get_exec_path(env)]),
   tried in order after the chdir, whatever error an earlier one gives. *)
let exec_candidates executable env =
  if String.contains executable '/' then [ executable ]
  else
    let path =
      match List.assoc_opt "PATH" env with Some p -> p | None -> "/bin:/usr/bin"
    in
    List.map
      (fun dir -> Mesh_pycompat.join dir executable)
      (String.split_on_char ':' path)

let close_quiet fd = try Unix.close fd with Unix.Unix_error _ -> ()

(* The descriptors of the check, every one released when a later one cannot
   be had. *)
let version_descriptors () =
  let devnull_in =
    Unix.openfile "/dev/null" [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0
  in
  match Unix.openfile "/dev/null" [ Unix.O_WRONLY; Unix.O_CLOEXEC ] 0 with
  | exception e ->
      close_quiet devnull_in;
      raise e
  | devnull_err -> (
      match Unix.pipe ~cloexec:true () with
      | exception e ->
          close_quiet devnull_in;
          close_quiet devnull_err;
          raise e
      | out_r, out_w -> (devnull_in, devnull_err, out_r, out_w))

let run_version executable env =
  let candidates = Array.of_list (exec_candidates executable env) in
  let devnull_in, devnull_err, out_r, out_w = version_descriptors () in
  let env_array = Array.of_list (List.map (fun (k, v) -> k ^ "=" ^ v) env) in
  (* The child leads a process group of its own (setsid), from [/], so that a
     deadline kills whatever it started as well. Between fork and exec it only
     makes system calls, and leaves with _exit (no at_exit, no flush). argv[0]
     stays [executable], as subprocess passes it. *)
  let pid =
    match Unix.fork () with
    | 0 -> (
        try
          ignore (Unix.setsid ());
          Unix.dup2 devnull_in Unix.stdin;
          Unix.dup2 out_w Unix.stdout;
          Unix.dup2 devnull_err Unix.stderr;
          Unix.chdir "/";
          Array.iter
            (fun file ->
              try Unix.execve file [| executable; "--version" |] env_array
              with Unix.Unix_error _ -> ())
            candidates;
          Unix._exit 127
        with _ -> Unix._exit 127)
    | pid -> Some pid
    | exception Unix.Unix_error _ -> None
  in
  close_quiet devnull_in;
  close_quiet devnull_err;
  close_quiet out_w;
  match pid with
  | None ->
      close_quiet out_r;
      None
  | Some pid -> (
      let deadline = Unix.gettimeofday () +. version_seconds in
      let buf = Buffer.create 64 and chunk = Bytes.create 512 in
      let rec read () =
        let left = deadline -. Unix.gettimeofday () in
        if left <= 0.0 then `Timeout
        else
          match Unix.select [ out_r ] [] [] left with
          | [], _, _ -> `Timeout
          | _ -> (
              match Unix.read out_r chunk 0 (Bytes.length chunk) with
              | 0 -> `Eof
              | n ->
                  Buffer.add_subbytes buf chunk 0 n;
                  if Buffer.length buf > 4096 then `Overflow else read ()
              | exception Unix.Unix_error (Unix.EINTR, _, _) -> read ()
              | exception Unix.Unix_error _ -> `Overflow)
          | exception Unix.Unix_error (Unix.EINTR, _, _) -> read ()
          | exception Unix.Unix_error _ -> `Overflow
      in
      let outcome = read () in
      close_quiet out_r;
      let kill_and_reap () =
        (* The group, while its leader is not reaped yet: its id cannot have
           been given to another process. *)
        (try Unix.kill (-pid) Sys.sigkill with Unix.Unix_error _ -> ());
        (try Unix.kill pid Sys.sigkill with Unix.Unix_error _ -> ());
        let rec reap () =
          match Unix.waitpid [] pid with
          | _ -> ()
          | exception Unix.Unix_error (Unix.EINTR, _, _) -> reap ()
          | exception Unix.Unix_error _ -> ()
        in
        reap ();
        None
      in
      (* The deadline covers the exit as well as the output: a process that
         answers, closes its output and stays is killed, and is no answer. *)
      let rec exited () =
        match Unix.waitpid [ Unix.WNOHANG ] pid with
        | 0, _ ->
            if Unix.gettimeofday () >= deadline then kill_and_reap ()
            else begin
              (try Unix.sleepf 0.01 with Unix.Unix_error _ -> ());
              exited ()
            end
        | _, status -> Some status
        | exception Unix.Unix_error (Unix.EINTR, _, _) -> exited ()
        | exception Unix.Unix_error _ -> None
      in
      match outcome with
      | `Timeout | `Overflow -> kill_and_reap ()
      | `Eof -> (
          match exited () with
          | Some (Unix.WEXITED 0) -> Some (Buffer.contents buf)
          | Some _ | None -> None))

let supported ~env =
  let lookup name = List.assoc_opt name env in
  let path =
    match lookup "PATH" with
    | Some p when p <> "" -> p
    | Some _ | None -> "/usr/bin:/bin"
  in
  match Mesh_pycompat.which ~path "claude" with
  | None -> false
  | Some executable -> (
      match Unix.stat (Mesh_pycompat.realpath executable) with
      | exception Unix.Unix_error _ -> false
      | exception _ -> false
      | _ -> (
          match run_version executable env with
          | None -> false
          | Some out -> (
              match parse_version out with
              | Some v -> compare v min_version >= 0
              | None -> false)))

type board_entry = Board_entry_present | Board_entry_absent

type kept =
  | Not_claude
  | Has_socket_option
  | Unparsable_command
  | Version_unsupported
  | No_board_entry
  | Policy_refuses of refusal
  | No_socket_path
  | Directory_not_private
  | Launch_failed

type launch = Socket_added of string | Kept of kept

let has_socket_option argv =
  let prefix = socket_option ^ "=" in
  List.exists
    (fun a ->
      a = socket_option
      || String.length a >= String.length prefix
         && String.sub a 0 (String.length prefix) = prefix)
    argv

(* The remembered-lines file is created once, so that a later absence means it was lost. *)
let initialize_state dir =
  let path = Filename.concat (Abs_path.to_string (Dir.path dir)) state_file in
  match
    Unix.openfile path
      [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
      0o600
  with
  | exception Unix.Unix_error _ -> ()
  | fd ->
      let text = "{\"version\":1,\"lines\":[]}" in
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () -> ignore (Unix.write_substring fd text 0 (String.length text)))

let launch_command ~context ~command ~nonce ~directory ~cwd ~board =
  try
    match Mesh_pycompat.shlex_split command with
    | Error _ -> Kept Unparsable_command
    | Ok [] -> Kept Not_claude
    | Ok (first :: _ as argv) -> (
        if first <> "claude" then Kept Not_claude
        else if has_socket_option argv then Kept Has_socket_option
        else if not (supported ~env:context.Mesh_claude_policy.session_env) then
          Kept Version_unsupported
        else
          match board with
          | Board_entry_absent -> Kept No_board_entry
          | Board_entry_present -> (
              match Mesh_claude_policy.evaluate context ~argv ~cwd with
              | Typed_notice refusal -> Kept (Policy_refuses refusal)
              | Delivers_automatically -> (
                  (* As Python: a path too long is known before the
                     directory is created. *)
                  if not (socket_path_fits directory nonce) then
                    Kept No_socket_path
                  else (
                      match ensure_directory directory with
                      | None -> Kept Directory_not_private
                      | Some dir -> (
                          match socket_path dir nonce with
                          | None -> Kept No_socket_path
                          | Some path ->
                              initialize_state dir;
                              Socket_added
                                (Mesh_pycompat.shlex_join
                                   (argv
                                   @ [
                                       socket_option; Socket_path.to_string path;
                                     ])))))))
  with
  (* Python's [except Exception] (which leaves KeyboardInterrupt out): a wake
     option never fails a launch. *)
  | Sys.Break as e -> raise e
  | _ -> Kept Launch_failed

let ensure_directory_if_present dir = Dir.check dir
