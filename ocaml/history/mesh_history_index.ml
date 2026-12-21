(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_history_state
module Py = Mesh_history_py
module R = Mesh_history_readers

type env = {
  home : string;
  claude : string;
  codex : string;
  cache_file : string;
  conf_dir : string;
  getenv : string -> string option;
  now : unit -> float;
  now_ns : unit -> int;
  mono : unit -> float;
  rand : unit -> int;
  which : string -> bool;
  log : string -> unit;
}

let non_empty = function Some "" | None -> None | Some v -> Some v

let abs_dir variable default =
  match non_empty (Mesh_environment.read variable) with
  | None -> default
  | Some v ->
      if Filename.is_relative v then
        invalid_arg (Mesh_environment.name variable ^ " must be an absolute path")
      else v

let which_in_path name =
  match Mesh_environment.(read path) with
  | None -> false
  | Some p ->
      List.exists
        (fun d ->
          let f = Filename.concat (if d = "" then "." else d) name in
          try
            Unix.access f [ Unix.X_OK ];
            (Unix.stat f).Unix.st_kind = Unix.S_REG
          with Unix.Unix_error _ -> false)
        (String.split_on_char ':' p)

let env_of_process () =
  let home =
    match non_empty (Mesh_environment.(read home)) with
    | Some h -> h
    | None -> (Unix.getpwuid (Unix.getuid ())).Unix.pw_dir
  in
  let conf_dir = abs_dir Mesh_environment.conf_dir (home ^ "/.config/session-mesh") in
  let cache_dir = abs_dir Mesh_environment.cache_dir (home ^ "/.cache/session-mesh") in
  Random.self_init ();
  {
    home;
    claude = home ^ "/.claude";
    codex = home ^ "/.codex";
    cache_file = cache_dir ^ "/history.json";
    conf_dir;
    getenv = Mesh_environment.history_source;
    now = Unix.gettimeofday;
    now_ns = (fun () -> int_of_float (Unix.gettimeofday () *. 1e9));
    mono = (fun () -> Unix.gettimeofday ());
    rand =
      (fun () ->
        Random.bits () lor (Random.bits () lsl 30) lor (Random.bits () lsl 60));
    which = which_in_path;
    log = (fun s -> prerr_endline s);
  }

type mirror = {
  sync_one : string -> entry -> unit;
  finish : unit -> unit;
  reconcile : wait:float option -> bool;
  close : unit -> unit;
  unready : unit -> unit;
  listing :
    since:int option -> (Yojson.Safe.t list * Yojson.Safe.t list * bool) option;
  detail : Agent.t -> string -> Yojson.Safe.t option;
  search : string -> int -> string list option;
  stats : unit -> Yojson.Safe.t;
}

let no_mirror =
  {
    sync_one = (fun _ _ -> ());
    finish = (fun () -> ());
    reconcile = (fun ~wait:_ -> true);
    close = (fun () -> ());
    unready = (fun () -> ());
    listing = (fun ~since:_ -> None);
    detail = (fun _ _ -> None);
    search = (fun _ _ -> None);
    stats =
      (fun () ->
        `Assoc
          [
            ("ready", `Bool false);
            ("live", `Bool false);
            ("synced", `Int 0);
            ("refused", `Int 0);
            ("skipped", `Int 0);
          ]);
  }

type opencode = {
  oc_sync :
    now:float ->
    known:(string * entry) list ->
    broken:(string, Stamp.t) Hashtbl.t ->
    seen:(string, unit) Hashtbl.t ->
    put:(string -> entry -> unit) ->
    rand:(unit -> int) ->
    bool;
  oc_search :
    string -> cancelled:(unit -> bool) -> known:(string -> bool) -> string list;
}

let no_opencode =
  {
    oc_sync = (fun ~now:_ ~known:_ ~broken:_ ~seen:_ ~put:_ ~rand:_ -> false);
    oc_search = (fun _ ~cancelled:_ ~known:_ -> []);
  }

let opencode_of_store (module S : Mesh_history_opencode.STORE) =
  let module M = Mesh_history_opencode.Make (S) in
  {
    oc_sync =
      (fun ~now ~known ~broken ~seen ~put ~rand ->
        M.sync ~now ~known ~broken ~seen ~put ~rand);
    oc_search = (fun q ~cancelled ~known -> M.search q ~cancelled ~known);
  }

type key = Agent.t * string option

type guard = { locked : 'a. (unit -> 'a) -> 'a }

let unguarded = { locked = (fun f -> f ()) }

type t = {
  env : env;
  guard : guard;
  mutable mirror : mirror;
  opencode : opencode;
  codex_threads : db:string -> ((string * string) list, unit) result;
  files : (string, entry) Hashtbl.t;
  keys : (key, string list) Hashtbl.t; (* sorted paths *)
  mutable gone : (int * string) list; (* newest first *)
  mutable gen : int;
  mutable floor : int;
  mutable loaded : bool;
  mutable dirty : bool;
  mutable saved : float;
  stop : bool Atomic.t;
  broken_files : (string, int * int) Hashtbl.t;
  broken_oc : (string, Stamp.t) Hashtbl.t;
  failed_steps : (string, unit) Hashtbl.t;
  mutable failed_files : int;
  mutable titles_key : (string * int option * int option) list option;
  mutable titles_map : (string * string) list;
  mutable titles_gen : int;
  mutable agy_key : (string * int option) list option;
  mutable agy_map : (string * string) list;
  mutable account_roots : (Agent.t * string) list;
      (* [history._account_roots]: sorted, without repeats *)
}

let save_every = 60.
let quiet_seconds = 120.

let create ?(mirror = no_mirror) ?(opencode = no_opencode)
    ?(codex_titles = fun ~db:_ -> Error ()) ?(guard = unguarded) env =
  let gen = env.now_ns () / 1000 in
  {
    env;
    guard;
    mirror;
    opencode;
    codex_threads = codex_titles;
    files = Hashtbl.create 64;
    keys = Hashtbl.create 64;
    gone = [];
    gen;
    floor = gen;
    loaded = false;
    dirty = false;
    saved = 0.;
    stop = Atomic.make false;
    broken_files = Hashtbl.create 8;
    broken_oc = Hashtbl.create 8;
    failed_steps = Hashtbl.create 8;
    failed_files = 0;
    titles_key = None;
    titles_map = [];
    titles_gen = 0;
    agy_key = None;
    agy_map = [];
    account_roots = [];
  }

let set_mirror t m = t.mirror <- m
let request_stop t = Atomic.set t.stop true
let clear_stop t = Atomic.set t.stop false
let gen t = t.gen

(* ---- paths *)

let normalize p =
  let n = ref (String.length p) in
  while !n > 1 && p.[!n - 1] = '/' do
    decr n
  done;
  String.sub p 0 !n

let pi_root t =
  let base =
    match t.env.getenv "PI_CODING_AGENT_DIR" with
    | Some d -> d
    | None -> t.env.home ^ "/.pi/agent"
  in
  base ^ "/sessions"

let gemini_roots t =
  let own =
    (match t.env.getenv "GEMINI_CLI_HOME" with
      | Some d -> d
      | None -> t.env.home)
    ^ "/.gemini/tmp"
  in
  let mesh = t.env.conf_dir ^ "/gemini-home/.gemini/tmp" in
  if normalize own = normalize mesh then [ own ] else [ own; mesh ]

let copilot_root t =
  (match t.env.getenv "COPILOT_HOME" with
    | Some d -> d
    | None -> t.env.home ^ "/.copilot")
  ^ "/session-state"

let agy_roots t =
  [
    t.env.home ^ "/.gemini/antigravity-cli"; t.env.home ^ "/.gemini/antigravity";
  ]

let vibe_root t =
  (match t.env.getenv "VIBE_HOME" with
    | Some d -> d
    | None -> t.env.home ^ "/.vibe")
  ^ "/logs/session/unified"

let is_dir p =
  try (Unix.stat p).Unix.st_kind = Unix.S_DIR with Unix.Unix_error _ -> false

let exists p =
  try
    ignore (Unix.stat p);
    true
  with Unix.Unix_error _ -> false

let list_dir p =
  try List.sort compare (Array.to_list (Sys.readdir p)) with Sys_error _ -> []

(* a name pattern with [*] wildcards *)
let match_star pat name =
  let pl = String.length pat and nl = String.length name in
  let rec go pi ni =
    if pi = pl then ni = nl
    else if pat.[pi] = '*' then
      let rec try_ k = k <= nl && (go (pi + 1) k || try_ (k + 1)) in
      try_ ni
    else ni < nl && pat.[pi] = name.[ni] && go (pi + 1) (ni + 1)
  in
  go 0 0

type seg = Lit of string | Pat of string

(* [glob.glob] skips names that start with a dot under a [*]; [Path.glob] does not *)
let expand ~hidden base segs =
  let rec go dirs = function
    | [] -> dirs
    | seg :: rest ->
        let last = rest = [] in
        let next =
          List.concat_map
            (fun d ->
              match seg with
              | Lit n ->
                  let p = d ^ "/" ^ n in
                  if exists p && (last || is_dir p) then [ p ] else []
              | Pat pat ->
                  List.filter_map
                    (fun n ->
                      if
                        (not hidden)
                        && String.length n > 0
                        && n.[0] = '.'
                        && pat.[0] = '*'
                      then None
                      else if match_star pat n then
                        let p = d ^ "/" ^ n in
                        if last || is_dir p then Some p else None
                      else None)
                    (list_dir d))
            dirs
        in
        go next rest
  in
  go [ base ] segs

(* [history._account_globs]: the transcripts under an account's config folder *)
let account_segs = function
  | Agent.Codex ->
      [ Lit "sessions"; Pat "*"; Pat "*"; Pat "*"; Pat "rollout-*.jsonl" ]
  | Agent.Claude | Agent.Pi | Agent.Opencode | Agent.Gemini | Agent.Agy
  | Agent.Copilot | Agent.Vibe ->
      [ Lit "projects"; Pat "*"; Pat "*.jsonl" ]

(* [list(dict.fromkeys(out))]: a folder named twice is read once *)
let dedup_sources l =
  let seen = Hashtbl.create 64 in
  List.filter
    (fun x ->
      if Hashtbl.mem seen x then false
      else (
        Hashtbl.add seen x ();
        true))
    l

let sources t =
  let l agent paths = List.map (fun p -> (p, agent)) paths in
  dedup_sources
  @@ l Agent.Claude
    (expand ~hidden:false
       (t.env.claude ^ "/projects")
       [ Pat "*"; Pat "*.jsonl" ])
  @ l Agent.Codex
      (expand ~hidden:false
         (t.env.codex ^ "/sessions")
         [ Pat "*"; Pat "*"; Pat "*"; Pat "rollout-*.jsonl" ])
  @ List.concat_map
      (fun (agent, root) -> l agent (expand ~hidden:false root (account_segs agent)))
      t.account_roots
  @ l Agent.Pi (expand ~hidden:true (pi_root t) [ Pat "*"; Pat "*.jsonl" ])
  @ l Agent.Gemini
      (List.concat_map
         (fun r ->
           expand ~hidden:true r [ Pat "*"; Lit "chats"; Pat "session-*.jsonl" ])
         (gemini_roots t))
  @ l Agent.Copilot
      (expand ~hidden:true (copilot_root t) [ Pat "*"; Lit "events.jsonl" ])
  @ l Agent.Agy
      (List.concat_map
         (fun b ->
           expand ~hidden:true b
             [
               Lit "brain";
               Pat "*";
               Lit ".system_generated";
               Lit "logs";
               Lit "transcript.jsonl";
             ])
         (agy_roots t))
  @ l Agent.Vibe
      (expand ~hidden:true (vibe_root t) [ Pat "*"; Lit "meta.json" ])

(* ---- generations and keys *)

let key_of (e : entry) : key = (e.s.agent, e.s.id)

let bump t =
  t.gen <- t.gen + 1;
  t.dirty <- true;
  t.mirror.unready ();
  t.gen

let holders t k = Option.value ~default:[] (Hashtbl.find_opt t.keys k)

let unkey t path e =
  let k = key_of e in
  let paths = List.filter (fun p -> p <> path) (holders t k) in
  if paths = [] then Hashtbl.remove t.keys k else Hashtbl.replace t.keys k paths

let put t path (e : entry) =
  (match Hashtbl.find_opt t.files path with
  | Some old -> unkey t path old
  | None -> ());
  let e = { e with g = bump t } in
  Hashtbl.replace t.files path e;
  Hashtbl.replace t.keys (key_of e)
    (List.sort_uniq compare (path :: holders t (key_of e)))

let id_string (e : entry) = match e.s.id with Some i -> i | None -> "None"

let drop t path =
  match Hashtbl.find_opt t.files path with
  | None -> false
  | Some e ->
      Hashtbl.remove t.files path;
      unkey t path e;
      t.gone <-
        (bump t, Agent.to_string e.s.agent ^ ":" ^ id_string e) :: t.gone;
      true

(* ---- steps *)

let step t label ~is_file f default =
  match f () with
  | r ->
      if not is_file then Hashtbl.remove t.failed_steps label;
      r
  | exception Out_of_memory -> raise Out_of_memory
  | exception e ->
      let kind = Printexc.to_string e in
      ignore kind;
      if is_file then (
        t.failed_files <- t.failed_files + 1;
        if t.failed_files = 1 then
          t.env.log
            "history: scan step file failed, further ones in this scan are \
             counted")
      else (
        if not (Hashtbl.mem t.failed_steps label) then
          t.env.log ("history: scan step " ^ label ^ " failed");
        Hashtbl.replace t.failed_steps label ());
      default

let scan_degraded t = Hashtbl.length t.failed_steps > 0
let failed_file_count t = t.failed_files
let skipped_count t = Hashtbl.length t.broken_files + Hashtbl.length t.broken_oc

(* ---- cache *)

let big_limits : Mesh_jsonl_value.limits =
  {
    max_bytes = 1 lsl 30;
    max_depth = 1000;
    invalid_utf8 = Mesh_jsonl_value.Reject;
  }

let load_cache t =
  t.loaded <- true;
  match In_channel.with_open_bin t.env.cache_file In_channel.input_all with
  | exception Sys_error _ -> ()
  | data -> (
      match Mesh_jsonl_value.decode big_limits data with
      | Ok (`Assoc l) when List.assoc_opt "v" l = Some (`Int cache_version) -> (
          match List.assoc_opt "files" l with
          | Some (`Assoc files) ->
              let decoded =
                List.map
                  (fun (path, j) ->
                    match
                      entry_of_json
                        ~fresh_epoch:(fun () -> Epoch.fresh t.env.rand)
                        j
                    with
                    | Some e -> (path, e)
                    | None -> raise Exit)
                  files
              in
              List.iter
                (fun (path, e) -> Hashtbl.replace t.files path e)
                decoded;
              List.iter
                (fun (path, e) ->
                  Hashtbl.replace t.keys (key_of e)
                    (List.sort_uniq compare (path :: holders t (key_of e))))
                decoded;
              t.floor <- bump t
          | _ -> ()
          | exception Exit -> ())
      | _ -> ())

(* Path.mkdir(mode=0o700, parents=True, exist_ok=True): the missing parents
   take the default mode, the last directory 0700. *)
let rec mkdir_p dir =
  try Unix.mkdir dir 0o700 with
  | Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  | Unix.Unix_error (Unix.ENOENT, _, _) when Filename.dirname dir <> dir -> (
      mkdir_parents (Filename.dirname dir);
      try Unix.mkdir dir 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

and mkdir_parents dir =
  try Unix.mkdir dir 0o777 with
  | Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  | Unix.Unix_error (Unix.ENOENT, _, _) when Filename.dirname dir <> dir -> (
      mkdir_parents (Filename.dirname dir);
      try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())

let atomic_write path text =
  let dir = Filename.dirname path in
  mkdir_p dir;
  let tmp =
    Filename.concat dir
      (Printf.sprintf ".%s.%d.%d" (Filename.basename path) (Unix.getpid ())
         (Random.bits ()))
  in
  let fd =
    Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL ] 0o600
  in
  try
    let b = Bytes.of_string text in
    let rec w off =
      if off < Bytes.length b then
        w (off + Unix.write fd b off (Bytes.length b - off))
    in
    w 0;
    Unix.fsync fd;
    Unix.close fd;
    Unix.rename tmp path
  with e ->
    (try Unix.close fd with _ -> ());
    (try Unix.unlink tmp with _ -> ());
    raise e

let save_cache t =
  let files =
    Hashtbl.fold (fun p e acc -> (p, entry_to_json e) :: acc) t.files []
  in
  let text =
    Yojson.Safe.to_string
      (`Assoc
         [
           ("v", `Int cache_version); ("files", `Assoc (List.sort compare files));
         ])
  in
  t.dirty <- false;
  t.saved <- t.env.mono ();
  try atomic_write t.env.cache_file text
  with Unix.Unix_error (e, _, _) ->
    t.env.log ("history: cache not saved: " ^ Unix.error_message e)

let flush t =
  Atomic.set t.stop true;
  if t.dirty then save_cache t;
  Atomic.set t.stop false;
  t.mirror.close ()

(* ---- titles *)

let mtime_ns p =
  try Some (int_of_float (Float.round ((Unix.stat p).Unix.st_mtime *. 1e9)))
  with Unix.Unix_error _ -> None

let codex_titles t =
  let dbs =
    List.map
      (fun n -> t.env.codex ^ "/" ^ n)
      (List.filter
         (fun n -> match_star "state_*.sqlite" n)
         (list_dir t.env.codex))
  in
  let key =
    List.map (fun db -> (db, mtime_ns db, mtime_ns (db ^ "-wal"))) dbs
  in
  if Some key = t.titles_key then t.titles_map
  else
    let out = ref [] in
    List.iter
      (fun db ->
        match t.codex_threads ~db with
        | Error () -> ()
        | Ok rows ->
            List.iter
              (fun (i, title) ->
                if title <> "" then
                  out := (i, Py.clip title 160) :: List.remove_assoc i !out)
              rows)
      dbs;
    let out = List.sort compare !out in
    if out <> List.sort compare t.titles_map then t.titles_gen <- bump t;
    t.titles_key <- Some key;
    t.titles_map <- out;
    out

let agy_cwds t =
  let files =
    List.map (fun b -> b ^ "/cache/last_conversations.json") (agy_roots t)
  in
  let key = List.map (fun f -> (f, mtime_ns f)) files in
  if Some key = t.agy_key then t.agy_map
  else
    let out = ref [] in
    List.iter
      (fun f ->
        match R.read_json_file ~limit:max_int f with
        | Some (`Assoc l) ->
            List.iter
              (function
                | k, `String v when Py.has_prefix ~prefix:"/" k ->
                    out := (v, k) :: List.remove_assoc v !out
                | _ -> ())
              l
        | _ -> ())
      files;
    let out = List.sort compare !out in
    if out <> List.sort compare t.agy_map then t.titles_gen <- bump t;
    t.agy_key <- Some key;
    t.agy_map <- out;
    out

(* ---- the scan *)

let size_for t path (e : entry) =
  ignore t;
  R.size_of ~path ~sid:e.s.id e.s.agent

let parse_isolated t path agent old =
  let sig_ = R.stat_stamp path agent in
  match (sig_, Hashtbl.find_opt t.broken_files path) with
  | Some s, Some b when s = b -> old
  | _ -> (
      match R.parse ~rand:t.env.rand path agent old with
      | exception Out_of_memory -> raise Out_of_memory
      | exception _ ->
          (match sig_ with
          | Some s -> Hashtbl.replace t.broken_files path s
          | None -> ());
          t.env.log
            (Printf.sprintf "history: %s file skipped: %s"
               (Agent.to_string agent) path);
          old
      | r ->
          (match (r, old) with
          | Some e, Some o when e == o -> ()
          | Some e, _ -> e.s.bytes <- Some (size_for t path e)
          | None, _ -> ());
          Hashtbl.remove t.broken_files path;
          r)

let refresh_file t path agent seen =
  Hashtbl.replace seen path ();
  let old = Hashtbl.find_opt t.files path in
  match parse_isolated t path agent old with
  | None -> false
  | Some e when match old with Some o -> e == o | None -> false -> false
  | Some e ->
      if not (exists path) then false
      else (
        put t path e;
        t.mirror.sync_one path (Hashtbl.find t.files path);
        true)

let drop_vanished t seen =
  let gone =
    Hashtbl.fold
      (fun p _ acc -> if Hashtbl.mem seen p then acc else p :: acc)
      t.files []
  in
  List.fold_left
    (fun changed p -> drop t p || changed)
    false (List.sort compare gone)

let opencode_known t =
  Hashtbl.fold
    (fun k e acc ->
      if Py.has_prefix ~prefix:"opencode:" k then (k, e) :: acc else acc)
    t.files []

(* Each step of a scan holds the guard, one at a time: the index stays readable
   between two transcripts, as history.py's _lock is held only briefly. The
   OpenCode store is read without it (its puts take it). *)
let refresh t =
  let g f = t.guard.locked f in
  g (fun () ->
      t.failed_files <- 0;
      if not t.loaded then step t "cache" ~is_file:false (fun () -> load_cache t) ());
  let changed = ref false in
  let seen = Hashtbl.create 64 in
  let srcs =
    g (fun () ->
        step t "sources" ~is_file:false (fun () -> Some (sources t)) None)
  in
  let stopped = ref false in
  List.iter
    (fun (path, agent) ->
      if not !stopped then (
        if Atomic.get t.stop then stopped := true
        else
          let c =
            g (fun () ->
                step t ("file " ^ path) ~is_file:true
                  (fun () -> refresh_file t path agent seen)
                  false)
          in
          changed := c || !changed;
          g (fun () -> Hashtbl.replace seen path ())))
    (Option.value ~default:[] srcs);
  if !stopped then !changed
  else (
    (* OpenCode's store is read outside the guard, as _oc_sync reads it
       outside _lock: only its puts and the step's own record take it *)
    let known = g (fun () -> opencode_known t) in
    let oc =
      match
        t.opencode.oc_sync ~now:(t.env.now ()) ~known ~broken:t.broken_oc ~seen
          ~put:(fun k e -> g (fun () -> put t k e))
          ~rand:t.env.rand
      with
      | r ->
          g (fun () -> step t "opencode" ~is_file:false (fun () -> r) false)
      | exception Out_of_memory -> raise Out_of_memory
      | exception e ->
          g (fun () -> step t "opencode" ~is_file:false (fun () -> raise e) false)
    in
    changed := oc || !changed;
    g (fun () ->
        if Hashtbl.mem t.failed_steps "opencode" then
          Hashtbl.iter
            (fun k _ ->
              if Py.has_prefix ~prefix:"opencode:" k then
                Hashtbl.replace seen k ())
            t.files;
        Hashtbl.filter_map_inplace
          (fun p v -> if Hashtbl.mem seen p then Some v else None)
          t.broken_files;
        Hashtbl.filter_map_inplace
          (fun p v -> if Hashtbl.mem seen p then Some v else None)
          t.broken_oc);
    if srcs <> None then
      changed :=
        g (fun () ->
            step t "drop" ~is_file:false (fun () -> drop_vanished t seen) false)
        || !changed;
    g (fun () ->
        ignore
          (step t "codex titles" ~is_file:false (fun () -> codex_titles t) []));
    g (fun () ->
        ignore (step t "agy folders" ~is_file:false (fun () -> agy_cwds t) []));
    if not (Atomic.get t.stop) then
      g (fun () ->
          step t "database" ~is_file:false (fun () -> t.mirror.finish ()) ());
    g (fun () ->
        if t.dirty && t.env.mono () -. t.saved >= save_every then
          step t "cache save" ~is_file:false (fun () -> save_cache t) ());
    !changed)

(* ---- listing and detail *)

let public_keys =
  [
    "agent";
    "id";
    "cwd";
    "branch";
    "version";
    "title";
    "name";
    "recap";
    "first";
    "last_user";
    "last_assistant";
    "started";
    "updated";
    "n_user";
    "n_assistant";
    "models";
    "tin";
    "tout";
    "tcr";
    "tcw";
    "web";
    "bytes";
    "source";
  ]

let public_of_state (s : state) : (string * Yojson.Safe.t) list =
  match state_to_json s with
  | `Assoc l ->
      List.map
        (fun k -> (k, Option.value ~default:`Null (List.assoc_opt k l)))
        public_keys
  | _ -> []

let public_of_item item =
  List.map
    (fun k ->
      ( k,
        match item with
        | `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l)
        | _ -> `Null ))
    public_keys

let set k v l =
  if List.mem_assoc k l then
    List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) l
  else l @ [ (k, v) ]

let is_relative_to path dir =
  let comps p =
    List.filter (fun c -> c <> "" && c <> ".") (String.split_on_char '/' p)
  in
  let rec prefix a b =
    match (a, b) with
    | [], _ -> true
    | x :: a, y :: b -> x = y && prefix a b
    | _ :: _, [] -> false
  in
  prefix (comps dir) (comps path)

let mesh_gemini t path = is_relative_to path (t.env.conf_dir ^ "/gemini-home")

let decorate t d path titles cwds =
  let agent =
    match List.assoc_opt "agent" d with Some (`String a) -> a | _ -> ""
  in
  let sid =
    match List.assoc_opt "id" d with Some (`String i) -> Some i | _ -> None
  in
  let d =
    match (agent, sid) with
    | "codex", Some i -> (
        match List.assoc_opt i titles with
        | Some t when t <> "" -> set "title" (`String t) d
        | _ -> d)
    | _ -> d
  in
  let d =
    if agent = "agy" then
      let cwd =
        match Option.bind sid (fun i -> List.assoc_opt i cwds) with
        | Some c when c <> "" -> c
        | _ -> (
            match List.assoc_opt "cwd" d with Some (`String c) -> c | _ -> "")
      in
      set "cwd" (`String cwd) d
    else d
  in
  let cwd_set =
    match List.assoc_opt "cwd" d with Some v -> Py.truthy v | None -> false
  in
  let resumable = cwd_set || not (agent = "gemini" || agent = "agy") in
  let resumable =
    if agent = "gemini" then resumable && mesh_gemini t path else resumable
  in
  let deletable =
    match Agent.of_string agent with
    | Some a -> Agent.deletable a
    | None -> false
  in
  set "deletable" (`Bool deletable) (set "resumable" (`Bool resumable) d)

let by_updated items =
  let upd d =
    match List.assoc_opt "updated" d with
    | Some (`Float f) -> f
    | Some (`Int i) -> float_of_int i
    | _ -> 0.
  in
  List.stable_sort (fun a b -> compare (-.upd a) (-.upd b)) items

let find t agent sid =
  match holders t (agent, Some sid) with
  | [] -> None
  | paths ->
      let path = List.fold_left min (List.hd paths) paths in
      Option.map
        (fun (e : entry) -> (path, e.s))
        (Hashtbl.find_opt t.files path)

let safe_titles t =
  step t "codex titles" ~is_file:false (fun () -> codex_titles t) t.titles_map

let safe_cwds t =
  step t "agy folders" ~is_file:false (fun () -> agy_cwds t) t.agy_map

let from_db t item titles cwds =
  let d = public_of_item item in
  let agent =
    match List.assoc_opt "agent" d with Some (`String a) -> a | _ -> ""
  in
  let sid =
    match List.assoc_opt "id" d with Some (`String i) -> i | _ -> ""
  in
  let path =
    match item with
    | `Assoc l
      when match List.assoc_opt "path" l with
           | Some v -> Py.truthy v
           | None -> false -> (
        match List.assoc "path" l with `String p -> p | _ -> "")
    | _ ->
        if agent = "gemini" then
          match Option.bind (Agent.of_string agent) (fun a -> find t a sid) with
          | Some (p, _) -> p
          | None -> ""
        else ""
  in
  decorate t d path titles cwds

let listing t ~since =
  let titles = safe_titles t and cwds = safe_cwds t in
  let full =
    match since with
    | None -> true
    | Some s -> s < t.floor || s < t.titles_gen || s > t.gen
  in
  match t.mirror.listing ~since:(if full then None else since) with
  | Some (sessions, gone, db_full) ->
      let out =
        List.map
          (fun item ->
            let has =
              match item with
              | `Assoc l ->
                  Option.value ~default:`Null (List.assoc_opt "has_summary" l)
              | _ -> `Null
            in
            set "has_summary" has (from_db t item titles cwds))
          sessions
      in
      let out = by_updated out in
      let full = full || db_full in
      (List.map (fun d -> `Assoc d) out, (if full then [] else gone), full)
  | None ->
      let out = ref [] in
      let paths =
        List.sort compare (Hashtbl.fold (fun p _ acc -> p :: acc) t.files [])
      in
      List.iter
        (fun path ->
          let e = Hashtbl.find t.files path in
          let s = e.s in
          let skip_old =
            match (full, since) with false, Some sn -> e.g <= sn | _ -> false
          in
          if skip_old then ()
          else if
            s.sub || s.id = None
            || not
                 (s.n_user <> 0 || s.summary <> ""
                 || (s.agent = Vibe && s.title <> ""))
          then ()
          else
            let d = public_of_state s in
            let d = set "has_summary" (`Bool (s.summary <> "")) d in
            out := decorate t d path titles cwds :: !out)
        paths;
      let gone =
        match (full, since) with
        | false, Some sn ->
            List.rev
              (List.filter_map
                 (fun (g, k) -> if g > sn then Some (`String k) else None)
                 t.gone)
        | _ -> []
      in
      (List.map (fun d -> `Assoc d) (by_updated (List.rev !out)), gone, full)

let detail t agent sid =
  match t.mirror.detail agent sid with
  | Some item ->
      let d = from_db t item (safe_titles t) (safe_cwds t) in
      let get k =
        match item with
        | `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l)
        | _ -> `Null
      in
      let d =
        set "summary"
          (if Py.truthy (get "summary") then get "summary" else `String "")
          d
      in
      Some (`Assoc (set "path" (get "path") d))
  | None -> (
      match find t agent sid with
      | None -> None
      | Some (path, s) ->
          let d =
            decorate t (public_of_state s) path (safe_titles t) (safe_cwds t)
          in
          Some
            (`Assoc
               (set "path" (`String path) (set "summary" (`String s.summary) d)))
      )

let newest_for t agent ~cwd ~since ~exclude =
  let cwds = if agent = Agent.Agy then agy_cwds t else [] in
  let found =
    Hashtbl.fold
      (fun path (e : entry) acc ->
        let s = e.s in
        match s.id with
        | Some id
          when s.agent = agent && (not s.sub)
               && (not (List.mem id exclude))
               && (match s.started with
                 | Some st -> st >= since
                 | None -> false)
               && (if agent = Agent.Agy then List.assoc_opt id cwds
                   else Some s.cwd)
                  = Some cwd
               && (agent <> Agent.Gemini || mesh_gemini t path) ->
            if List.mem id acc then acc else id :: acc
        | _ -> acc)
      t.files []
  in
  match found with [ id ] -> Some id | _ -> None

let holders t k = holders t k

(* ---- delete *)

type delete_error = Not_found | Unsupported | Busy | Io of string

let plain_sid s =
  s <> ""
  && (let c = s.[0] in
      (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'))
  &&
  let ok = ref true in
  String.iter
    (fun c ->
      if
        not
          ((c >= '0' && c <= '9')
          || (c >= 'A' && c <= 'Z')
          || (c >= 'a' && c <= 'z')
          || c = '-')
      then ok := false)
    s;
  !ok

let rec rmtree path =
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> ()
  | { Unix.st_kind = Unix.S_DIR; _ } -> (
      (try
         Array.iter
           (fun n -> rmtree (Filename.concat path n))
           (Sys.readdir path)
       with Sys_error _ -> ());
      try Unix.rmdir path with Unix.Unix_error _ -> ())
  | _ -> ( try Unix.unlink path with Unix.Unix_error _ -> ())

let rmtree_top path =
  (* shutil.rmtree(ignore_errors=True) leaves a symbolic link or a file given as
     the tree itself *)
  match Unix.lstat path with
  | { Unix.st_kind = Unix.S_DIR; _ } -> rmtree path
  | _ -> ()
  | exception Unix.Unix_error _ -> ()

let delete t agent sid =
  match find t agent sid with
  | None -> Error Not_found
  | Some (path, _) ->
      if not (Agent.deletable agent) then Error Unsupported
      else if not (plain_sid sid) then Error Not_found
      else
        let result =
          match Unix.stat path with
          | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Error Not_found
          | exception Unix.Unix_error (e, _, _) ->
              Error (Io (Unix.error_message e))
          | st -> (
              if t.env.now () -. st.Unix.st_mtime < quiet_seconds then
                Error Busy
              else
                match Unix.unlink path with
                | () -> Ok ()
                | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
                    Error Not_found
                | exception Unix.Unix_error (e, _, _) ->
                    Error (Io (Unix.error_message e)))
        in
        if not (exists path) then (
          ignore (drop t path);
          ignore (t.mirror.reconcile ~wait:(Some 2.)));
        (match result with
        | Ok () when agent = Agent.Claude ->
            List.iter rmtree_top
              [
                Filename.concat (Filename.dirname path) sid;
                t.env.claude ^ "/file-history/" ^ sid;
                t.env.claude ^ "/session-env/" ^ sid;
              ]
        | Ok () | Error _ -> ());
        result

(* ---- account folders *)

let set_account_roots t roots =
  let wanted =
    List.sort_uniq
      (fun (a, r) (b, s) ->
        compare (Agent.to_string a, r) (Agent.to_string b, s))
      (List.filter
         (fun (agent, root) ->
           (agent = Agent.Claude || agent = Agent.Codex)
           && String.length root > 0
           && root.[0] = '/')
         roots)
  in
  let changed = wanted <> t.account_roots in
  t.account_roots <- wanted;
  changed

let account_detail t agent sid ~root =
  if
    (agent <> Agent.Claude && agent <> Agent.Codex)
    || String.length root = 0
    || root.[0] <> '/'
  then None
  else
    let segs =
      match agent with
      | Agent.Codex ->
          [
            Lit "sessions";
            Pat "*";
            Pat "*";
            Pat "*";
            Pat ("rollout-*-" ^ sid ^ ".jsonl");
          ]
      | Agent.Claude | Agent.Pi | Agent.Opencode | Agent.Gemini | Agent.Agy
      | Agent.Copilot | Agent.Vibe ->
          [ Lit "projects"; Pat "*"; Lit (sid ^ ".jsonl") ]
    in
    List.find_map
      (fun path ->
        if is_dir path then None
        else
          match R.parse ~rand:t.env.rand path agent None with
          | Some { s = { id = Some id; cwd; _ }; _ } when id = sid ->
              Some (cwd, path)
          | Some _ | None -> None)
      (List.sort compare (expand ~hidden:false root segs))

(* ---- search *)

let search_roots t =
  List.filter is_dir
    ([ t.env.claude ^ "/projects"; t.env.codex ^ "/sessions" ]
    @ List.map
        (fun (agent, root) ->
          root ^ if agent = Agent.Claude then "/projects" else "/sessions")
        t.account_roots
    @ [ pi_root t ]
    @ gemini_roots t
    @ [ copilot_root t ]
    @ List.map (fun b -> b ^ "/brain") (agy_roots t)
    @ [ vibe_root t ])

let search_argv t q =
  let roots = search_roots t in
  if roots = [] || q = "" || String.contains q '\n' || String.contains q '\r'
  then None
  else if t.env.which "rg" then
    Some
      ([
         "rg";
         "-l";
         "-i";
         "-F";
         "--no-messages";
         "--no-ignore";
         "--hidden";
         "-g";
         "*.jsonl";
         "-g";
         "**/chunks/*.json";
         "-e";
         q;
         "--";
       ]
      @ roots)
  else
    Some
      ([
         "grep";
         "-r";
         "-l";
         "-i";
         "-F";
         "-s";
         "--include=*.jsonl";
         "--include=*.json";
         "-e";
         q;
         "--";
       ]
      @ roots)

let normpath p =
  let parts = String.split_on_char '/' p in
  let abs = String.length p > 0 && p.[0] = '/' in
  let out =
    List.fold_left
      (fun acc c ->
        match c with
        | "" | "." -> acc
        | ".." -> (
            match acc with
            | x :: rest when x <> ".." -> rest
            | _ -> if abs then acc else ".." :: acc)
        | c -> c :: acc)
      [] parts
  in
  (if abs then "/" else "") ^ String.concat "/" (List.rev out)

let search_ids t paths =
  List.fold_left
    (fun found p ->
      let name = Filename.basename p in
      let dir = Filename.dirname p in
      let sibling =
        if Filename.basename dir = "chunks" then Some "../meta.json"
        else if name = "transcript_full.jsonl" then Some "transcript.jsonl"
        else None
      in
      let e =
        match Hashtbl.find_opt t.files p with
        | Some e -> Some e
        | None ->
            Option.bind sibling (fun sb ->
                Hashtbl.find_opt t.files (normpath (dir ^ "/" ^ sb)))
      in
      match e with
      | Some e ->
          let key = Agent.to_string e.s.agent ^ ":" ^ id_string e in
          if List.mem key found then found else found @ [ key ]
      | None -> found)
    [] paths

let search_opencode t q ~cancelled =
  t.opencode.oc_search q ~cancelled ~known:(fun k ->
      t.guard.locked (fun () -> Hashtbl.mem t.files k))

let db_search t q = t.mirror.search q 200
let db_stats t = t.mirror.stats ()
let holders_view t k = List.sort compare (holders t k)

type view = {
  v_gen : unit -> int;
  v_paths : unit -> string list;
  v_entry : string -> entry option;
  v_holders : Agent.t * string option -> string list;
  v_is_key : Agent.t * string -> bool;
  v_stopped : unit -> bool;
  v_skipped : unit -> int;
  v_cache_dir : string;
}

let view t =
  {
    v_gen = (fun () -> t.gen);
    v_paths = (fun () -> Hashtbl.fold (fun p _ acc -> p :: acc) t.files []);
    v_entry = (fun p -> Hashtbl.find_opt t.files p);
    v_holders = holders_view t;
    v_is_key = (fun (a, i) -> Hashtbl.mem t.keys (a, Some i));
    v_stopped = (fun () -> Atomic.get t.stop);
    v_skipped = (fun () -> skipped_count t);
    v_cache_dir = Filename.dirname t.env.cache_file;
  }

let merge_search ~ranked ~found ~stored =
  List.fold_left
    (fun acc x -> if List.mem x acc then acc else acc @ [ x ])
    []
    (ranked @ found @ stored)

let parse_search_output out = Py.splitlines out

let search_guard q =
  let q = Py.strip q in
  if Py.cp_length q < 3 || String.contains q '\n' || String.contains q '\r' then
    None
  else Some q
