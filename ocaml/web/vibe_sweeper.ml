(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

let dirname = "mesh-vibe-hooks"
let grace = 300.
let every = 60.

let lstat path =
  match Unix.LargeFile.lstat path with
  | s -> Some s
  | exception Unix.Unix_error (Unix.ENOENT, _, _) -> None

(* chmod 0700 of a directory, refused unless the descriptor opened on [path]
   is the directory [lstat] saw: a link put there since is never followed. *)
let make_writable path (seen : Unix.LargeFile.stats) =
  let fd =
    Unix.openfile path [ Unix.O_RDONLY; O_NONBLOCK; O_NOCTTY; O_CLOEXEC ] 0
  in
  Fun.protect
    ~finally:(fun () -> Unix.close fd)
    (fun () ->
      let now = Unix.LargeFile.fstat fd in
      if
        now.st_kind <> Unix.S_DIR || now.st_dev <> seen.st_dev
        || now.st_ino <> seen.st_ino
      then raise (Unix.Unix_error (Unix.ENOTDIR, "chmod", path));
      Unix.fchmod fd 0o700)

type root = Sweep | Ignore | Refuse of string

(* What to do with the hooks root, from its [lstat] result: a missing or
   non-directory root is ignored, as Python does; a link or a directory of
   another user is refused. *)
let classify_root ~uid (s : Unix.LargeFile.stats) =
  match s.st_kind with
  | Unix.S_DIR ->
      if s.st_uid = uid then Sweep else Refuse "belongs to another user"
  | Unix.S_LNK -> Refuse "is a link"
  | Unix.S_REG | S_CHR | S_BLK | S_FIFO | S_SOCK -> Ignore

let is_dir (s : Unix.LargeFile.stats) = s.st_kind = Unix.S_DIR

let remove_tree path =
  match lstat path with
  | None -> ()
  | Some top when is_dir top ->
      let rec walk directories = function
        | [] -> directories
        | (current, seen) :: pending ->
            make_writable current seen;
            let pending =
              Array.fold_left
                (fun pending name ->
                  let entry = Filename.concat current name in
                  match lstat entry with
                  | Some s when is_dir s -> (entry, s) :: pending
                  | Some _ ->
                      Unix.unlink entry;
                      pending
                  | None -> pending)
                pending (Sys.readdir current)
            in
            walk (current :: directories) pending
      in
      List.iter Unix.rmdir (walk [] [ (path, top) ])
  | Some _ -> Unix.unlink path

(* names and errors reach the journal escaped: a newline in an entry name
   cannot forge a line *)
let describe e =
  String.escaped
    (match e with
    | Unix.Unix_error (e, f, a) ->
        Printf.sprintf "%s (%s %s)" (Unix.error_message e) f a
    | Sys_error m -> m
    | e -> Printexc.to_string e)

(* a failing logger (a closed stdout) never ends a round or the daemon;
   cancellation and fatal errors still propagate *)
let reraise_fatal = function
  | (Eio.Cancel.Cancelled _ | Out_of_memory | Stack_overflow) as e -> raise e
  | _ -> ()

let safe log line = try log line with e -> reraise_fatal e

let once_cap = 1024

(* a line is remembered once [log] has returned: a failed print is retried *)
let once log =
  let seen = Hashtbl.create 16 in
  fun line ->
    if not (Hashtbl.mem seen line) then
      try
        log line;
        if Hashtbl.length seen >= once_cap then Hashtbl.reset seen;
        Hashtbl.replace seen line ()
      with e -> reraise_fatal e

let purge ?(log = ignore) ?(remove = remove_tree) ~conf_dir ~keep ~grace ~now ()
    =
  let root = Filename.concat conf_dir dirname in
  let log = safe log in
  match lstat root with
  | None -> 0
  | exception Unix.Unix_error _ -> 0
  | Some s -> (
      match classify_root ~uid:(Unix.getuid ()) s with
      | Ignore -> 0
      | Refuse reason ->
          log
            (Printf.sprintf "vibe hooks sweep: %S %s; nothing removed" root
               reason);
          0
      | Sweep -> (
          match Sys.readdir root with
          | exception Sys_error _ -> 0
          | names ->
              Array.fold_left
                (fun removed name ->
                  let path = Filename.concat root name in
                  try
                    match lstat path with
                    | None -> removed
                    | Some s when List.mem name keep || now -. s.st_mtime < grace
                      ->
                        removed
                    | Some _ ->
                        remove path;
                        removed + 1
                  with
                  | (Out_of_memory | Stack_overflow) as e -> raise e
                  | e ->
                      (* one entry that cannot be removed must not stop the others *)
                      log
                        (Printf.sprintf "vibe hooks sweep: entry %S: %s" name
                           (describe e));
                      removed)
                0 names))

let keep_of_listing = function
  | `List items -> (
      let claim = function
        | `Assoc fields -> (
            match
              List.fold_left
                (fun last (k, v) -> if k = "meta" then Some v else last)
                None fields
            with
            | Some (`Assoc meta) -> (
                match
                  List.fold_left
                    (fun last (k, v) -> if k = "vibe_hooks" then Some v else last)
                    None meta
                with
                | Some (`String id) -> Ok (Some id)
                | Some (`List _ | `Assoc _) -> Error ()
                | Some _ | None -> Ok None)
            | Some _ | None -> Ok None)
        | _ -> Ok None
      in
      let rec go acc = function
        | [] -> Some acc
        | item :: rest -> (
            match claim item with
            | Error () -> None
            | Ok None -> go acc rest
            | Ok (Some id) -> go (id :: acc) rest)
      in
      go [] items)
  | _ -> None

type deps = {
  list : unit -> Yojson.Safe.t option;
  purge : keep:string list -> int;
  sleep : float -> unit;
  log : string -> unit;
}

let sweep d =
  match d.list () with
  | None -> 0
  | Some listing -> (
      match keep_of_listing listing with
      | None -> 0
      | Some keep -> d.purge ~keep)

let run d =
  while true do
    (try ignore (sweep d) with
    | Eio.Cancel.Cancelled _ as e -> raise e
    | e -> safe d.log (Printf.sprintf "vibe hooks sweep: %s" (describe e)));
    d.sleep every
  done;
  assert false
