(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* An in-memory Lh_sys.t: a tree of directories, files and links (absolute
   paths), the programs as OCaml functions, scripted random values. Permission
   bits are recorded, and a directory without the owner's write bit refuses
   new entries (EACCES), so the helpers' failure paths run without a disk. *)

type node = Dir of int | File of int * string | Link of string

type program =
  string list ->
  (string * string) list ->
  string ->
  (string, Lh_sys.run_error) result

type t = {
  nodes : (string, node) Hashtbl.t;
  mutable programs : (string * program) list;
      (** By the program's base name. *)
  mutable runs : (string list * (string * string) list * string) list;
      (** argv, env, cwd *)
  mutable tokens : string list;
  mutable names : string list;
  mutable capability : Yojson.Safe.t option;
  mutable sessions : string list;
  uid : int;
}

let parent p =
  match String.rindex_opt p '/' with
  | Some 0 | None -> "/"
  | Some i -> String.sub p 0 i

let base p =
  match String.rindex_opt p '/' with
  | Some i -> String.sub p (i + 1) (String.length p - i - 1)
  | None -> p

let create () =
  let nodes = Hashtbl.create 64 in
  Hashtbl.replace nodes "/" (Dir 0o755);
  {
    nodes;
    programs = [];
    runs = [];
    tokens = [];
    names = [];
    capability = None;
    sessions = [];
    uid = 1000;
  }

let rec mkdirs t p =
  if not (Hashtbl.mem t.nodes p) then begin
    mkdirs t (parent p);
    Hashtbl.replace t.nodes p (Dir 0o755)
  end

let add_dir ?(mode = 0o755) t p =
  mkdirs t (parent p);
  Hashtbl.replace t.nodes p (Dir mode)

let add_file ?(mode = 0o644) t p data =
  mkdirs t (parent p);
  Hashtbl.replace t.nodes p (File (mode, data))

let add_link t p target =
  mkdirs t (parent p);
  Hashtbl.replace t.nodes p (Link target)

let err e p = Error (Lh_os_error.make e p)

(* The path with every link followed (the last one too when [follow]). *)
let resolve t ~follow p =
  let rec go depth p =
    if depth > 40 then Error Unix.ELOOP
    else
      let p = Launch_fs.normpath p in
      if p = "/" then Ok p
      else
        match go depth (parent p) with
        | Error e -> Error e
        | Ok dir -> (
            let here = if dir = "/" then "/" ^ base p else dir ^ "/" ^ base p in
            match Hashtbl.find_opt t.nodes dir with
            | Some (Dir _) -> (
                match Hashtbl.find_opt t.nodes here with
                | Some (Link target) when follow ->
                    go (depth + 1)
                      (if String.length target > 0 && target.[0] = '/' then
                         target
                       else dir ^ "/" ^ target)
                | Some _ | None -> Ok here)
            | Some (File _ | Link _) -> Error Unix.ENOTDIR
            | None -> Error Unix.ENOENT)
  in
  go 0 p

let stat_of t p node : Lh_sys.stat =
  let kind, perm, size =
    match node with
    | Dir m -> (Lh_sys.Directory, m, 0)
    | File (m, d) -> (Lh_sys.Regular, m, String.length d)
    | Link target -> (Lh_sys.Symlink, 0o777, String.length target)
  in
  {
    kind;
    perm;
    uid = t.uid;
    dev = 1;
    ino = Hashtbl.hash p;
    size;
    mtime = 0.;
    ctime = 0.;
  }

let lookup t ~follow p =
  match resolve t ~follow p with
  | Error e -> err e p
  | Ok r -> (
      match Hashtbl.find_opt t.nodes r with
      | Some n -> Ok (r, n)
      | None -> err Unix.ENOENT p)

(* A new entry at [p]: its directory must exist and be writable. *)
let creatable t p =
  match resolve t ~follow:false p with
  | Error e -> err e p
  | Ok r -> (
      match Hashtbl.find_opt t.nodes (parent r) with
      | Some (Dir m) when m land 0o200 = 0 -> err Unix.EACCES p
      | Some (Dir _) ->
          if Hashtbl.mem t.nodes r then err Unix.EEXIST p else Ok r
      | Some (File _ | Link _) | None -> err Unix.ENOENT p)

let children t d =
  let prefix = if d = "/" then "/" else d ^ "/" in
  let n = String.length prefix in
  Hashtbl.fold
    (fun k _ acc ->
      if
        String.length k > n
        && String.sub k 0 n = prefix
        && not (String.contains (String.sub k n (String.length k - n)) '/')
      then base k :: acc
      else acc)
    t.nodes []
  |> List.sort compare

let next what = function
  | x :: rest -> (x, rest)
  | [] -> failwith ("no more " ^ what)

let sys t : Lh_sys.t =
  {
    stat =
      (fun p ->
        Result.map (fun (r, n) -> stat_of t r n) (lookup t ~follow:true p));
    lstat =
      (fun p ->
        Result.map (fun (r, n) -> stat_of t r n) (lookup t ~follow:false p));
    access_x =
      (fun p ->
        match lookup t ~follow:true p with
        | Ok (_, (File (m, _) | Dir m)) -> m land 0o100 <> 0
        | Ok (_, Link _) | Error _ -> false);
    readlink =
      (fun p ->
        match lookup t ~follow:false p with
        | Ok (_, Link target) -> Ok target
        | Ok (_, (Dir _ | File _)) -> err Unix.EINVAL p
        | Error e -> Error e);
    readdir =
      (fun p ->
        match lookup t ~follow:true p with
        | Ok (r, Dir _) -> Ok (children t r)
        | Ok (_, (File _ | Link _)) -> err Unix.ENOTDIR p
        | Error e -> Error e);
    mkdir =
      (fun p m ->
        Result.map (fun r -> Hashtbl.replace t.nodes r (Dir m)) (creatable t p));
    chmod =
      (fun p m ->
        match lookup t ~follow:true p with
        | Ok (r, Dir _) -> Ok (Hashtbl.replace t.nodes r (Dir m))
        | Ok (r, File (_, d)) -> Ok (Hashtbl.replace t.nodes r (File (m, d)))
        | Ok (_, Link _) -> Ok ()
        | Error e -> Error e);
    symlink =
      (fun ~target p ->
        match creatable t p with
        | Ok r -> Ok (Hashtbl.replace t.nodes r (Link target))
        | Error e -> Error (Lh_os_error.make ~filename2:p e.error target));
    unlink =
      (fun p ->
        match lookup t ~follow:false p with
        | Ok (_, Dir _) -> err Unix.EISDIR p
        | Ok (r, (File _ | Link _)) -> Ok (Hashtbl.remove t.nodes r)
        | Error e -> Error e);
    rmdir =
      (fun p ->
        match lookup t ~follow:false p with
        | Ok (r, Dir _) ->
            if children t r = [] then Ok (Hashtbl.remove t.nodes r)
            else err Unix.ENOTEMPTY p
        | Ok (_, (File _ | Link _)) -> err Unix.ENOTDIR p
        | Error e -> Error e);
    rename =
      (fun a b ->
        match (lookup t ~follow:false a, resolve t ~follow:false b) with
        | Ok (r, n), Ok rb ->
            Hashtbl.remove t.nodes r;
            Ok (Hashtbl.replace t.nodes rb n)
        | Error e, _ -> Error e
        | _, Error e -> err e b);
    open_read =
      (fun p ~max ->
        match lookup t ~follow:true p with
        | Ok (_, Dir _) -> Ok (Lh_sys.Directory_fd { fd = 3 })
        | Ok (_, File (m, _)) when m land 0o400 = 0 -> err Unix.EACCES p
        | Ok (_, File (_, d)) ->
            Ok
              (Lh_sys.Regular
                 {
                   size = String.length d;
                   data = String.sub d 0 (min (String.length d) (max + 1));
                 })
        | Ok (_, Link _) -> Ok Lh_sys.Not_regular
        | Error e -> Error e);
    write_new =
      (fun p ~perm data ->
        Result.map
          (fun r -> Hashtbl.replace t.nodes r (File (perm, data)))
          (creatable t p));
    candidate_name =
      (fun () ->
        let x, rest = next "names" t.names in
        t.names <- rest;
        x);
    realpath =
      (fun p ->
        match resolve t ~follow:true p with
        | Ok r -> r
        | Error _ -> Launch_fs.normpath p);
    getcwd = (fun () -> "/work");
    home = (fun () -> "/home/u");
    expanduser =
      (fun p ->
        if p = "~" then Some "/home/u"
        else if String.length p > 1 && String.sub p 0 2 = "~/" then
          Some ("/home/u" ^ String.sub p 1 (String.length p - 1))
        else if String.length p > 0 && p.[0] = '~' then None
        else Some p);
    getuid = (fun () -> t.uid);
    geteuid = (fun () -> t.uid);
    token_hex =
      (fun _ ->
        let x, rest = next "tokens" t.tokens in
        t.tokens <- rest;
        x);
    run =
      (fun ~argv ~env ~cwd ~timeout:_ ->
        t.runs <- t.runs @ [ (argv, env, cwd) ];
        match argv with
        | prog :: args -> (
            match List.assoc_opt (base prog) t.programs with
            | Some f -> f args env cwd
            | None -> Error Lh_sys.Run_failed)
        | [] -> Error Lh_sys.Run_failed);
    accounts_capability = (fun ~helper:_ -> t.capability);
    opencode_session_exists = (fun id _ -> List.mem id t.sessions);
  }

let mode t p =
  match Hashtbl.find_opt t.nodes p with
  | Some (Dir m | File (m, _)) -> Some m
  | Some (Link _) | None -> None

let data t p =
  match Hashtbl.find_opt t.nodes p with
  | Some (File (_, d)) -> Some d
  | Some (Dir _ | Link _) | None -> None

let link t p =
  match Hashtbl.find_opt t.nodes p with
  | Some (Link l) -> Some l
  | Some (Dir _ | File _) | None -> None
