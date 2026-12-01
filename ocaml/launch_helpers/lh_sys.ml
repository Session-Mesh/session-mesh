(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type kind = Regular | Directory | Symlink | Other_kind

type stat = {
  kind : kind;
  perm : int;
  uid : int;
  dev : int;
  ino : int;
  size : int;
  mtime : float;
  ctime : float;
}

type 'a r = ('a, Lh_os_error.t) result

type opened =
  | Directory_fd of { fd : int }
  | Not_regular
  | Regular of { size : int; data : string }

type run_error = Run_failed | Undecodable

type t = {
  stat : string -> stat r;
  lstat : string -> stat r;
  access_x : string -> bool;
  readlink : string -> string r;
  readdir : string -> string list r;
  mkdir : string -> int -> unit r;
  chmod : string -> int -> unit r;
  symlink : target:string -> string -> unit r;
  unlink : string -> unit r;
  rmdir : string -> unit r;
  rename : string -> string -> unit r;
  open_read : string -> max:int -> opened r;
  write_new : string -> perm:int -> string -> unit r;
  candidate_name : unit -> string;
  realpath : string -> string;
  getcwd : unit -> string;
  home : unit -> string;
  expanduser : string -> string option;
  getuid : unit -> int;
  geteuid : unit -> int;
  token_hex : int -> string;
  run :
    argv:string list ->
    env:(string * string) list ->
    cwd:string ->
    timeout:float ->
    (string, run_error) result;
  accounts_capability : helper:string -> Yojson.Safe.t option;
  opencode_session_exists : string -> (string * string) list -> bool;
}

let wrap ?filename2 path f =
  match f () with
  | v -> Ok v
  | exception Unix.Unix_error (e, _, _) ->
      Error (Lh_os_error.make ?filename2 e path)

let of_unix (s : Unix.LargeFile.stats) =
  {
    kind =
      (match s.st_kind with
      | Unix.S_REG -> Regular
      | S_DIR -> Directory
      | S_LNK -> Symlink
      | S_CHR | S_BLK | S_FIFO | S_SOCK -> Other_kind);
    perm = s.st_perm;
    uid = s.st_uid;
    dev = s.st_dev;
    ino = s.st_ino;
    size = Int64.to_int s.st_size;
    mtime = s.st_mtime;
    ctime = s.st_ctime;
  }

let work_child_env env =
  let keep =
    List.filter_map
      (fun k -> Option.map (fun v -> (k, v)) (List.assoc_opt k env))
      [ "HOME"; "WL_HOME" ]
  in
  let path =
    String.concat ":"
      (List.filter
         (fun p -> String.length p > 0 && p.[0] = '/')
         (String.split_on_char ':'
            (Option.value ~default:"" (List.assoc_opt "PATH" env))))
  in
  if path = "" then keep else keep @ [ ("PATH", path) ]

let urandom n =
  let ic = open_in_bin "/dev/urandom" in
  Fun.protect
    ~finally:(fun () -> close_in ic)
    (fun () -> really_input_string ic n)

let token_hex n =
  String.concat ""
    (List.map
       (fun c -> Printf.sprintf "%02x" (Char.code c))
       (List.of_seq (String.to_seq (urandom n))))

let read_all fd =
  let buf = Buffer.create 4096 and chunk = Bytes.create 65536 in
  let rec go () =
    match Unix.read fd chunk 0 (Bytes.length chunk) with
    | 0 -> ()
    | n ->
        Buffer.add_subbytes buf chunk 0 n;
        go ()
    | exception Unix.Unix_error (Unix.EINTR, _, _) -> go ()
  in
  go ();
  Buffer.contents buf

(* One child: [argv] with exactly [env], in [cwd] (the current directory when
   [None]); standard input /dev/null, or the server's own when [inherit_stdin];
   standard error read and dropped. [Some (status, stdout)], [None] when the
   program could not start or ran out of time (killed). *)
let spawn ~argv ~env ~cwd ~inherit_stdin ~timeout =
  match argv with
  | [] -> None
  | prog :: _ -> (
      let envv = Array.of_list (List.map (fun (k, v) -> k ^ "=" ^ v) env) in
      let out_r, out_w = Unix.pipe ~cloexec:true () in
      let err_r, err_w = Unix.pipe ~cloexec:true () in
      (* An exec failure is reported through this pipe, as subprocess does. *)
      let ex_r, ex_w = Unix.pipe ~cloexec:true () in
      match Unix.fork () with
      | 0 -> (
          try
            (match cwd with Some d -> Unix.chdir d | None -> ());
            if not inherit_stdin then begin
              let null = Unix.openfile "/dev/null" [ Unix.O_RDONLY ] 0 in
              Unix.dup2 ~cloexec:false null Unix.stdin
            end;
            Unix.dup2 ~cloexec:false out_w Unix.stdout;
            Unix.dup2 ~cloexec:false err_w Unix.stderr;
            if String.contains prog '/' then
              Unix.execve prog (Array.of_list argv) envv
            else Unix.execvpe prog (Array.of_list argv) envv
          with _ ->
            ignore (Unix.write_substring ex_w "x" 0 1);
            Unix._exit 127)
      | pid ->
          Unix.close out_w;
          Unix.close err_w;
          Unix.close ex_w;
          let started = Unix.read ex_r (Bytes.create 1) 0 1 = 0 in
          Unix.close ex_r;
          let deadline = Unix.gettimeofday () +. timeout in
          let out = Buffer.create 4096 and chunk = Bytes.create 65536 in
          let rec pump fds =
            if fds = [] then true
            else
              let left = deadline -. Unix.gettimeofday () in
              if left <= 0. then false
              else
                match Unix.select fds [] [] left with
                | exception Unix.Unix_error (Unix.EINTR, _, _) -> pump fds
                | [], _, _ -> pump fds
                | ready, _, _ ->
                    let fds =
                      List.filter
                        (fun fd ->
                          if not (List.mem fd ready) then true
                          else
                            match Unix.read fd chunk 0 (Bytes.length chunk) with
                            | 0 -> false
                            | n ->
                                if fd == out_r then
                                  Buffer.add_subbytes out chunk 0 n;
                                true
                            | exception Unix.Unix_error (Unix.EINTR, _, _) ->
                                true)
                        fds
                    in
                    pump fds
          in
          let finished = pump [ out_r; err_r ] in
          (if not finished then
             try Unix.kill pid Sys.sigkill with Unix.Unix_error _ -> ());
          Unix.close out_r;
          Unix.close err_r;
          let rec wait () =
            match Unix.waitpid [] pid with
            | _, status -> status
            | exception Unix.Unix_error (Unix.EINTR, _, _) -> wait ()
          in
          let status = wait () in
          if (not started) || not finished then None
          else
            Some
              ( (match status with
                | Unix.WEXITED c -> c
                | WSIGNALED _ | WSTOPPED _ -> -1),
                Buffer.contents out ))

(* text=True: the locale's UTF-8, strict, then universal newlines. *)
let text_of bytes =
  if not (String.is_valid_utf_8 bytes) then None
  else
    let b = Buffer.create (String.length bytes) in
    let n = String.length bytes in
    let rec go i =
      if i < n then
        if bytes.[i] = '\r' then begin
          Buffer.add_char b '\n';
          go (if i + 1 < n && bytes.[i + 1] = '\n' then i + 2 else i + 1)
        end
        else begin
          Buffer.add_char b bytes.[i];
          go (i + 1)
        end
    in
    go 0;
    Some (Buffer.contents b)

let capability_of_answer status out =
  match Yojson.Safe.from_string out with
  | exception Yojson.Json_error _ -> None
  | `Assoc _ as answer when status = 0 -> Some answer
  | _ -> None

let expanduser ~process_env path =
  if String.length path = 0 || path.[0] <> '~' then Some path
  else
    let first, rest =
      match String.index_opt path '/' with
      | Some i ->
          ( String.sub path 0 i,
            String.sub path (i + 1) (String.length path - i - 1) )
      | None -> (path, "")
    in
    let home =
      if first = "~" then
        match List.assoc_opt "HOME" process_env with
        | Some h -> Some h
        | None -> (
            try Some (Unix.getpwuid (Unix.getuid ())).pw_dir
            with Not_found -> None)
      else
        try
          Some
            (Unix.getpwnam (String.sub first 1 (String.length first - 1)))
              .pw_dir
        with Not_found -> None
    in
    match home with
    | None -> None
    | Some h ->
        let h =
          let rec strip s =
            if String.length s > 0 && s.[String.length s - 1] = '/' then
              strip (String.sub s 0 (String.length s - 1))
            else s
          in
          match strip h with "" -> "/" | h -> h
        in
        if String.length h > 0 && h.[0] = '~' then None
        else
          Some (Launch_fs.pathlib_str (if rest = "" then h else h ^ "/" ^ rest))

let candidate_name () =
  let alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_" in
  String.map
    (fun c -> alphabet.[Char.code c mod String.length alphabet])
    (urandom 8)

let unix ~process_env ~opencode_session_exists =
  {
    stat = (fun p -> wrap p (fun () -> of_unix (Unix.LargeFile.stat p)));
    lstat = (fun p -> wrap p (fun () -> of_unix (Unix.LargeFile.lstat p)));
    access_x =
      (fun p ->
        match Unix.access p [ Unix.X_OK ] with
        | () -> true
        | exception Unix.Unix_error _ -> false);
    readlink = (fun p -> wrap p (fun () -> Unix.readlink p));
    readdir =
      (fun p ->
        wrap p (fun () ->
            let d = Unix.opendir p in
            Fun.protect
              ~finally:(fun () -> Unix.closedir d)
              (fun () ->
                let rec go acc =
                  match Unix.readdir d with
                  | "." | ".." -> go acc
                  | name -> go (name :: acc)
                  | exception End_of_file -> List.rev acc
                in
                go [])));
    mkdir = (fun p m -> wrap p (fun () -> Unix.mkdir p m));
    chmod = (fun p m -> wrap p (fun () -> Unix.chmod p m));
    symlink =
      (fun ~target p ->
        wrap ~filename2:p target (fun () -> Unix.symlink target p));
    unlink = (fun p -> wrap p (fun () -> Unix.unlink p));
    rmdir = (fun p -> wrap p (fun () -> Unix.rmdir p));
    rename = (fun a b -> wrap ~filename2:b a (fun () -> Unix.rename a b));
    open_read =
      (fun p ~max ->
        wrap p (fun () ->
            let fd =
              Unix.openfile p
                [ Unix.O_RDONLY; O_NONBLOCK; O_NOCTTY; O_CLOEXEC ]
                0
            in
            Fun.protect
              ~finally:(fun () -> Unix.close fd)
              (fun () ->
                let s = Unix.LargeFile.fstat fd in
                if s.st_kind = Unix.S_DIR then
                  (* On Unix a descriptor is its number. *)
                  Directory_fd { fd = (Obj.magic fd : int) }
                else if s.st_kind <> Unix.S_REG then Not_regular
                else
                  let buf = Buffer.create 4096 and chunk = Bytes.create 65536 in
                  let rec go () =
                    let want =
                      min (Bytes.length chunk) (max + 1 - Buffer.length buf)
                    in
                    if want > 0 then
                      match Unix.read fd chunk 0 want with
                      | 0 -> ()
                      | n ->
                          Buffer.add_subbytes buf chunk 0 n;
                          go ()
                  in
                  go ();
                  Regular
                    {
                      size = Int64.to_int s.st_size;
                      data = Buffer.contents buf;
                    })));
    write_new =
      (fun p ~perm data ->
        wrap p (fun () ->
            let flags = Unix.[ O_WRONLY; O_CREAT; O_EXCL; O_CLOEXEC ] in
            let fd = Unix.openfile p flags perm in
            Fun.protect
              ~finally:(fun () -> Unix.close fd)
              (fun () ->
                let n = String.length data in
                let rec go off =
                  if off < n then
                    go (off + Unix.write_substring fd data off (n - off))
                in
                go 0)));
    candidate_name;
    realpath =
      (fun p ->
        match Launch_settings.realpath ~strict:false p with
        | Ok r -> r
        | Error _ -> p);
    getcwd = Sys.getcwd;
    home =
      (fun () ->
        match List.assoc_opt "HOME" process_env with
        | Some h -> h
        | None -> (
            try (Unix.getpwuid (Unix.getuid ())).pw_dir with Not_found -> "~"));
    expanduser = expanduser ~process_env;
    getuid = Unix.getuid;
    geteuid = Unix.geteuid;
    token_hex;
    run =
      (fun ~argv ~env ~cwd ~timeout ->
        match
          spawn ~argv ~env ~cwd:(Some cwd) ~inherit_stdin:false ~timeout
        with
        | Some (0, out) -> (
            match text_of out with Some s -> Ok s | None -> Error Undecodable)
        | Some _ | None -> Error Run_failed);
    accounts_capability =
      (fun ~helper ->
        match
          spawn
            ~argv:[ helper; "accounts"; "opencode-launch-capabilities" ]
            ~env:(work_child_env process_env)
            ~cwd:None ~inherit_stdin:true ~timeout:10.
        with
        | Some (status, out) -> capability_of_answer status out
        | None -> None);
    opencode_session_exists;
  }
