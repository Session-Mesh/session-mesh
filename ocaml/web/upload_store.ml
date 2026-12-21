(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type name = string

let name_text n = n

(* PurePosixPath(filename).name *)
let path_name filename =
  String.split_on_char '/' filename
  |> List.filter (fun part -> part <> "" && part <> ".")
  |> List.rev
  |> function
  | last :: _ -> last
  | [] -> ""

let kept c =
  Py_unicode.is_word (Uchar.of_int c)
  || c = Char.code '.'
  || c = Char.code '@'
  || c = Char.code '+'
  || c = Char.code '-'

let sanitize filename =
  let cps = Py_unicode.code_points (path_name filename) in
  (* each run of other characters becomes one '_' *)
  let out = ref [] and in_run = ref false in
  Array.iter
    (fun c ->
      if kept c then (
        out := c :: !out;
        in_run := false)
      else if not !in_run then (
        out := Char.code '_' :: !out;
        in_run := true))
    cps;
  let cps = Array.of_list (List.rev !out) in
  let strip c = c = Char.code '.' || c = Char.code '_' in
  let n = Array.length cps in
  let rec first i = if i < n && strip cps.(i) then first (i + 1) else i in
  let rec last j = if j > 0 && strip cps.(j - 1) then last (j - 1) else j in
  let i = first 0 in
  let j = max i (last n) in
  match Py_unicode.utf_8 (Array.sub cps i (j - i)) with
  | "" -> "file"
  | text -> text

type dir = string

external open_dir_nofollow : string -> Unix.file_descr
  = "mesh_web_open_dir_nofollow"

let dir ~cache_dir = Filename.concat cache_dir "uploads"
let dir_path d = d
let keep_days = 14

(* _private_dir: 0700 whatever the umask; a symbolic link raises (ELOOP) *)
let rec make_parents path =
  let parent = Filename.dirname path in
  if parent <> path && not (Sys.file_exists parent) then begin
    make_parents parent;
    try Unix.mkdir parent 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

let private_dir path =
  make_parents path;
  (try Unix.mkdir path 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
  let fd = open_dir_nofollow path in
  Fun.protect
    ~finally:(fun () -> Unix.close fd)
    (fun () -> Unix.fchmod fd 0o700)

let write_all fd data =
  let n = String.length data in
  let rec go at =
    if at < n then go (at + Unix.write_substring fd data at (n - at))
  in
  go 0

let clean_old d ~now ~log =
  let cutoff = now -. float_of_int (keep_days * 86400) in
  match Sys.readdir d with
  | exception Sys_error _ -> ()
  | entries ->
      Array.iter
        (fun entry ->
          let day = Filename.concat d entry in
          try
            let info = Unix.lstat day in
            match info.Unix.st_kind with
            | Unix.S_DIR when info.Unix.st_mtime < cutoff ->
                Array.iter
                  (fun f ->
                    let path = Filename.concat day f in
                    match (Unix.lstat path).Unix.st_kind with
                    | Unix.S_REG | Unix.S_LNK -> Unix.unlink path
                    | Unix.S_DIR | Unix.S_CHR | Unix.S_BLK | Unix.S_FIFO
                    | Unix.S_SOCK ->
                        ())
                  (try Sys.readdir day
                   with Sys_error m ->
                     raise (Unix.Unix_error (Unix.EACCES, "scandir", m)));
                Unix.rmdir day
            | Unix.S_DIR | Unix.S_REG | Unix.S_LNK | Unix.S_CHR | Unix.S_BLK
            | Unix.S_FIFO | Unix.S_SOCK ->
                ()
          with Unix.Unix_error (e, _, _) ->
            log
              (Printf.sprintf "uploads: cleanup of %s skipped (%s)" day
                 (Unix.error_message e)))
        entries

let stem_suffix name =
  match String.rindex_opt name '.' with
  | Some i when i > 0 && i < String.length name - 1 ->
      (String.sub name 0 i, String.sub name i (String.length name - i))
  | Some _ | None -> (name, "")

let prepare d day =
  let day_dir = Filename.concat d day in
  private_dir d;
  private_dir day_dir;
  day_dir

let unique day_dir name create =
  let stem, suffix = stem_suffix name in
  let rec attempt path i =
    match create path with
    | result -> (path, result)
    | exception Unix.Unix_error (Unix.EEXIST, _, _) ->
        attempt
          (Filename.concat day_dir (Printf.sprintf "%s-%d%s" stem i suffix))
          (i + 1)
  in
  attempt (Filename.concat day_dir name) 2

let store d ~day ~now ~log name data =
  let day_dir = prepare d day in
  let path, fd =
    unique day_dir name (fun path ->
        Unix.openfile path
          [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
          0o600)
  in
  let closed = ref false in
  (match
     Unix.fchmod fd 0o600;
     write_all fd data;
     closed := true;
     Unix.close fd
   with
  | () -> ()
  | exception (Unix.Unix_error _ as e) ->
      (if not !closed then try Unix.close fd with Unix.Unix_error _ -> ());
      (try Unix.unlink path with Unix.Unix_error _ -> ());
      raise e);
  clean_old d ~now ~log;
  path

type pending = {
  dir : dir;
  day_dir : string;
  name : name;
  temporary : string;
  output : out_channel;
  mutable remaining : int;
  mutable finished : bool;
}

let begin_upload dir ~day name ~size =
  if size <= 0 || size > 200 * 1024 * 1024 then invalid_arg "upload size";
  let day_dir = prepare dir day in
  let temporary, output =
    Filename.open_temp_file ~temp_dir:day_dir ~mode:[ Open_binary ] ~perms:0o600
      ".pending-" ".part"
  in
  (try Unix.fchmod (Unix.descr_of_out_channel output) 0o600 with exn ->
     close_out_noerr output;
     (try Unix.unlink temporary with Unix.Unix_error _ -> ());
     raise exn);
  { dir; day_dir; name; temporary; output; remaining = size; finished = false }

let abort file =
  if not file.finished then begin
    file.finished <- true;
    close_out_noerr file.output;
    try Unix.unlink file.temporary with Unix.Unix_error _ -> ()
  end

let append file bytes =
  if file.finished || bytes = "" || String.length bytes > file.remaining then
    invalid_arg "upload chunk";
  output_string file.output bytes;
  file.remaining <- file.remaining - String.length bytes;
  (* Return the last offset only after closing the staged data. *)
  if file.remaining = 0 then close_out file.output

let commit_guarded file ~publish ~now ~log =
  if file.finished || file.remaining <> 0 then invalid_arg "upload incomplete";
  Fun.protect ~finally:(fun () -> abort file) (fun () ->
      (* Link a complete file exclusively. A colliding name never replaces an
         existing attachment, even when two transfers finish together. *)
      let path, () = unique file.day_dir file.name (fun destination ->
          publish (fun () -> Unix.link file.temporary destination)) in
      clean_old file.dir ~now ~log;
      path)

let commit file ~now ~log = commit_guarded file ~publish:(fun link -> link ()) ~now ~log
