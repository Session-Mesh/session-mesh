(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module Fs = Mesh_agent_discover_fs
module Round = Mesh_agent_round
module Session = Mesh_agent_session
module Transcript = Mesh_discover.Transcript
module Agents = Mesh_discover.Agents

type json = Yojson.Safe.t

exception Describe_failed of string

let fail what = raise (Describe_failed what)

(* ------------------------------------------------------------- JSON as dicts *)

let get k = function `Assoc l -> Option.value ~default:`Null (List.assoc_opt k l) | _ -> `Null

let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | `Intlit s -> s <> "0" && s <> "-0"
  | _ -> true

(* json.loads, the last of a duplicated key kept; [Error `Deep] where Python
   raises RecursionError *)
let loads text =
  match
    Mesh_jsonl_value.decode
      { Mesh_jsonl_value.max_bytes = max_int; max_depth = 1000; invalid_utf8 = Mesh_jsonl_value.Reject }
      text
  with
  | Ok j -> Ok j
  | Error Mesh_jsonl_value.Too_deep -> Error `Deep
  | Error (Mesh_jsonl_value.Too_large | Mesh_jsonl_value.Invalid _) -> Error `Invalid

let loads_opt text = match loads text with Ok j -> Some j | Error (`Deep | `Invalid) -> None
let text_ignore = Mesh_jsonl_value.drop_invalid_utf8
let clip s = Mesh_python_text.clip s
let opt_clip = function Some s when s <> "" -> `String (clip s) | Some _ | None -> `Null
let now () = Unix.gettimeofday ()
let status_of mtime = `String (if now () -. mtime < 20. then "busy" else "idle")

(* a Python number of a JSON value or an SQLite column *)
let number = function
  | `Int i -> Some (float_of_int i)
  | `Float f -> Some f
  | `Bool b -> Some (if b then 1. else 0.)
  | `Intlit s -> float_of_string_opt s
  | _ -> None

(* ------------------------------------------------------------------- state *)

type meta = { mcwd : json; sub : bool; id : json }

let no_meta = { mcwd = `Null; sub = true; id = `Null }

type t = {
  home : string;
  cache_dir : string option;
  getenv : string -> string option;
  tails : Fs.tail;
  lock : Mutex.t;
  metas : (string, meta) Hashtbl.t;  (* _meta_cache *)
  stamps : (string, int list) Hashtbl.t;  (* _meta_stamp *)
  mutable stamp_order : string list;  (* its insertion order, newest first *)
  mutable stored : (string, int list * meta) Hashtbl.t option;  (* _meta_stored *)
  mutable dirty : bool;
}

let create ~home ~cache_dir ~getenv =
  {
    home;
    cache_dir;
    getenv;
    tails = Fs.tail_cache ();
    lock = Mutex.create ();
    metas = Hashtbl.create 256;
    stamps = Hashtbl.create 256;
    stamp_order = [];
    stored = None;
    dirty = false;
  }

let env t name = match t.getenv name with Some v when v <> "" -> Some v | Some _ | None -> None

(* os.path.expanduser *)
let expanduser t path =
  if path = "~" then t.home
  else if String.starts_with ~prefix:"~/" path then t.home ^ String.sub path 1 (String.length path - 1)
  else path

(* --------------------------------------------------------------- the view *)

type view = {
  round : Round.t;
  mutable rollouts : string list option;
  mutable dirs : string option list option;
  mutable held : (int * string list option) list option;
  mutable launched : (int * string list) list option;
}

let view _t round = { round; rollouts = None; dirs = None; held = None; launched = None }

let argv v pid = Round.argv v.round pid
let words v pid = List.map text_ignore (argv v pid)
let cwd pid = Fs.proc_cwd pid
let kind_of v (p : Round.process) = Session.kind_of v.round p
let processes v = Round.processes v.round

let started pid = Fs.proc_start pid

(* -------------------------------------------------------------- Claude *)

let py_str = Transcript.py_str

let claude_info t ~root ~binding pid =
  let info = [ ("type", `String "claude") ] in
  let path = Printf.sprintf "%s/sessions/%d.json" root pid in
  match In_channel.with_open_bin path In_channel.input_all with
  | exception Sys_error _ -> info
  | raw -> (
      match loads raw with
      | Error `Deep | Error `Invalid -> info
      | Ok (`Assoc _ as meta)
        when (match binding with
          | None -> true
          | Some start ->
              get "pid" meta = `Int pid && get "procStart" meta = `String start
              && (match get "sessionId" meta with
                  | `String sid -> String.length sid >= 8 && String.length sid <= 64
                    && String.for_all (function '0'..'9' | 'a'..'z' | 'A'..'Z' | '-' | '_' -> true | _ -> false) sid
                  | _ -> false)) ->
          let sid = get "sessionId" meta in
          let since =
            match get "statusUpdatedAt" meta with
            | (`Int _ | `Float _ | `Bool _ | `Intlit _) as n -> (
                match number n with Some f -> `Float (f /. 1000.) | None -> `Null)
            | _ -> `Null
          in
          let status = get "status" meta in
          let info =
            info
            @ [
                ("session_id", sid);
                ("identity_source", `String "pid_metadata");
                ("name", get "name" meta);
                ("status", status);
                ("since", since);
                ("waiting_for", if status = `String "waiting" then get "waitingFor" meta else `Null);
              ]
          in
          let paths =
            if truthy sid then Fs.glob (Printf.sprintf "%s/projects/*/%s.jsonl" root (py_str sid)) else []
          in
          (match paths with
          | [] -> info
          | first :: _ ->
              let lines, mtime, failed =
                match Fs.tail_lines t.tails first ~max_bytes:1_500_000 with
                | Some (lines, mtime) -> (lines, mtime, false)
                | None -> ([], 0., true)
              in
              let found = Transcript.claude ~lines ~mtime in
              let fields = match found with `Assoc l -> l | _ -> [] in
              let fields = List.map (fun (k, v) -> if k = "updated" && failed then (k, `Int 0) else (k, v)) fields in
              info @ fields)
      | Ok _ -> info)

(* -------------------------------------------------------------- Codex *)

let meta_file t = Option.map (fun d -> Filename.concat d "codex-rollout-meta.json") t.cache_dir

let valid_row = function
  | `List [ `Int _; `Int _; `Int _; `Int _; ((`Null | `String _) as c); `Bool s; ((`Null | `String _) as i) ] ->
      Some (c, s, i)
  | _ -> None

let ints = function `List (`Int a :: `Int b :: `Int c :: `Int d :: _) -> [ a; b; c; d ] | _ -> []

(* _stored_meta: META_FILE read once *)
let stored_meta t =
  match t.stored with
  | Some s -> s
  | None ->
      let table = Hashtbl.create 64 in
      (match meta_file t with
      | None -> ()
      | Some file -> (
          (* O_NOFOLLOW: a link is no cache *)
          match Unix.lstat file with
          | exception Unix.Unix_error _ -> ()
          | { Unix.st_kind = Unix.S_LNK; _ } -> ()
          | _ -> (
          match Unix.openfile file [ Unix.O_RDONLY; Unix.O_NONBLOCK; Unix.O_CLOEXEC ] 0 with
          | exception Unix.Unix_error _ -> ()
          | fd ->
              let data =
                Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
                    match Unix.fstat fd with
                    | { Unix.st_kind = Unix.S_REG; _ } ->
                        let b = Buffer.create 65536 and chunk = Bytes.create 65536 in
                        let rec loop () =
                          if Buffer.length b < 8_000_001 then
                            match Unix.read fd chunk 0 (min 65536 (8_000_001 - Buffer.length b)) with
                            | 0 -> ()
                            | k ->
                                Buffer.add_subbytes b chunk 0 k;
                                loop ()
                        in
                        (try loop () with Unix.Unix_error _ -> ());
                        Some (Buffer.contents b)
                    | _ -> Some ""
                    | exception Unix.Unix_error _ -> None)
              in
              match data with
              | None -> ()
              | Some data -> (
                  let text = if String.length data <= 8_000_000 then data else "null" in
                  match loads_opt text with
                  | Some (`Assoc _ as raw) -> (
                      let version_one = match get "v" raw with `Int 1 | `Bool true -> true | `Float f -> f = 1. | _ -> false in
                      match get "files" raw with
                      | `Assoc rows when version_one ->
                          List.iter
                            (fun (path, row) ->
                              match valid_row row with
                              | Some (c, s, i) -> Hashtbl.replace table path (ints row, { mcwd = c; sub = s; id = i })
                              | None -> ())
                            rows
                      | _ -> ())
                  | _ -> ()))));
      t.stored <- Some table;
      table

(* _read_rollout_meta: the stamp of the file opened, and its first line *)
let read_rollout_meta path =
  match Unix.openfile path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 with
  | exception Unix.Unix_error _ -> None
  | fd -> (
      let ic = Unix.in_channel_of_descr fd in
      Fun.protect ~finally:(fun () -> close_in_noerr ic) @@ fun () ->
      match Fs.fstat fd with
      | None -> None
      | Some st ->
          let stamp = [ st.dev; st.ino; st.size; st.mtime_ns ] in
          let line = match In_channel.input_line ic with Some l -> l | None -> "" | exception Sys_error _ -> "" in
          Some
            ( stamp,
              match loads_opt line with
              | Some (`Assoc _ as first) ->
                  let p = match get "payload" first with `Assoc _ as p -> p | _ -> `Assoc [] in
                  Some { mcwd = get "cwd" p; sub = (match get "source" p with `Assoc _ -> true | _ -> false); id = get "id" p }
              | Some _ | None -> None ))

(* _rollout_meta *)
let rollout_meta t path =
  match Mutex.protect t.lock (fun () -> Hashtbl.find_opt t.metas path) with
  | Some m -> m
  | None -> (
      match Fs.stat path with
      | None -> no_meta
      | Some st -> (
          let stamp = [ st.dev; st.ino; st.size; st.mtime_ns ] in
          let stored = Mutex.protect t.lock (fun () -> Hashtbl.find_opt (stored_meta t) path) in
          let read =
            match stored with
            | Some (s, m) when s = stamp -> Some (stamp, Some m)
            | Some _ | None -> read_rollout_meta path
          in
          match read with
          | None | Some (_, None) -> no_meta
          | Some (stamp, Some meta) ->
              Mutex.protect t.lock (fun () ->
                  Hashtbl.replace t.metas path meta;
                  if not (Hashtbl.mem t.stamps path) then t.stamp_order <- path :: t.stamp_order;
                  Hashtbl.replace t.stamps path stamp;
                  t.dirty <- t.dirty || (match stored with Some (s, _) -> s <> stamp | None -> true));
              meta))

let save_rollout_meta t =
  match meta_file t with
  | None -> ()
  | Some file ->
      let rows =
        Mutex.protect t.lock (fun () ->
            if not t.dirty then None
            else begin
              t.dirty <- false;
              Some
                (List.rev_map
                   (fun path ->
                     let stamp = Hashtbl.find t.stamps path and m = Hashtbl.find t.metas path in
                     (path, stamp, m))
                   t.stamp_order)
            end)
      in
      Option.iter
        (fun rows ->
          let rows =
            List.filter
              (fun (_, _, m) ->
                (match m.mcwd with `Null | `String _ -> true | _ -> false)
                && match m.id with `Null | `String _ -> true | _ -> false)
              rows
            |> List.stable_sort (fun (_, a, _) (_, b, _) -> compare (List.nth b 3) (List.nth a 3))
          in
          let rows = List.filteri (fun i _ -> i < 8192) rows in
          let files =
            List.map
              (fun (path, stamp, m) -> (path, `List (List.map (fun n -> `Int n) stamp @ [ m.mcwd; `Bool m.sub; m.id ])))
              rows
          in
          let text = Py_json.dumps (`Assoc [ ("v", `Int 1); ("files", `Assoc files) ]) in
          try
            let dir = Filename.dirname file in
            let rec mkdirs d =
              if not (Sys.file_exists d) then begin
                mkdirs (Filename.dirname d);
                try Unix.mkdir d 0o700 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
              end
            in
            mkdirs dir;
            let tmp = Filename.temp_file ~temp_dir:dir ("." ^ Filename.basename file ^ ".") "" in
            Out_channel.with_open_bin tmp (fun oc -> Out_channel.output_string oc text);
            Unix.chmod tmp 0o600;
            Unix.rename tmp file
          with Unix.Unix_error _ | Sys_error _ -> prerr_endline "discover: rollout cache not saved")
        rows

(* _is_rollout: /sessions/YYYY/MM/DD/rollout-[^/]*\.jsonl found anywhere *)
let is_rollout path =
  let n = String.length path in
  let digit i = i < n && path.[i] >= '0' && path.[i] <= '9' in
  let at i s = i + String.length s <= n && String.sub path i (String.length s) = s in
  let rec from i =
    match String.index_from_opt path i '/' with
    | None -> false
    | Some i ->
        (at i "/sessions/"
        && (let j = i + 10 in
            digit j && digit (j + 1) && digit (j + 2) && digit (j + 3)
            && at (j + 4) "/" && digit (j + 5) && digit (j + 6)
            && at (j + 7) "/" && digit (j + 8) && digit (j + 9)
            && at (j + 10) "/rollout-"
            &&
            let k = j + 19 in
            let stop = match String.index_from_opt path k '/' with Some s -> s | None -> n in
            let rec has m = m + 6 <= stop && (String.sub path m 6 = ".jsonl" || has (m + 1)) in
            has k))
        || from (i + 1)
  in
  from 0

let fd_dir pid = Printf.sprintf "/proc/%d/fd" pid

(* _open_rollouts *)
let open_rollouts pid =
  if Mesh_platform.platform = Mesh_platform.Macos then
    Result.to_option (Result.map (fun paths -> List.filter is_rollout (List.map snd paths))
                        (Mesh_platform.open_file_paths pid))
  else
  match Unix.opendir (fd_dir pid) with
  | exception Unix.Unix_error _ -> None
  | handle ->
      let out = ref [] in
      (try
         while true do
           let fd = Unix.readdir handle in
           if fd <> "." && fd <> ".." then
             match Fs.readlink (Filename.concat (fd_dir pid) fd) with
             | Some target when is_rollout target -> out := target :: !out
             | Some _ | None -> ()
         done
       with End_of_file | Unix.Unix_error _ -> ());
      Unix.closedir handle;
      Some (List.rev !out)

let fds_gone pid =
  if Mesh_platform.platform = Mesh_platform.Macos then
    (match Mesh_platform.process pid with Error Mesh_platform.Not_found -> true | Ok _ | Error _ -> false)
  else
  match Unix.opendir (fd_dir pid) with
  | handle ->
      Unix.closedir handle;
      false
  | exception Unix.Unix_error ((Unix.ENOENT | Unix.ESRCH), _, _) -> true
  | exception Unix.Unix_error _ -> false

let same_user pid =
  if Mesh_platform.platform = Mesh_platform.Macos then
    (match Mesh_platform.process_owner pid with Ok uid -> uid = Unix.getuid () | Error _ -> true)
  else
  match Unix.stat (Printf.sprintf "/proc/%d" pid) with
  | s -> s.Unix.st_uid = Unix.getuid ()
  | exception Unix.Unix_error _ -> true

let neighbour_rollouts pid =
  match open_rollouts pid with
  | Some r -> Some r
  | None -> if fds_gone pid || not (same_user pid) then Some [] else None

let is_codex v (p : Round.process) = p.comm = "codex" && kind_of v p = Some "codex"

let top_level_codex v (p : Round.process) =
  is_codex v p && match Round.find v.round p.ppid with Some parent -> parent.comm <> "codex" | None -> true

let descends_from v pid ancestor =
  let seen = Hashtbl.create 8 in
  let rec go pid =
    match Round.find v.round pid with
    | Some p when not (Hashtbl.mem seen pid) ->
        Hashtbl.replace seen pid ();
        p.ppid = ancestor || go p.ppid
    | Some _ | None -> false
  in
  go pid

let held_by_others v pid =
  let held =
    match v.held with
    | Some h -> h
    | None ->
        let h = List.filter_map (fun (p : Round.process) -> if is_codex v p then Some (p.pid, neighbour_rollouts p.pid) else None) (processes v) in
        v.held <- Some h;
        h
  in
  let others = List.filter (fun (other, _) -> other <> pid && not (descends_from v other pid)) held in
  if List.exists (fun (_, r) -> r = None) others then None
  else Some (List.concat_map (fun (_, r) -> Option.value ~default:[] r) others)

(* _may_name; a conversation id that is not text fails as Python's .lower() *)
let may_name words sid =
  match sid with
  | `String s -> Mesh_agent_codex_argv.may_name words (Some s)
  | _ -> fail "codex: a conversation id is not text"

let named_by_others v pid sid =
  let launched =
    match v.launched with
    | Some l -> l
    | None ->
        let l = List.filter_map (fun (p : Round.process) -> if top_level_codex v p then Some (p.pid, argv v p.pid) else None) (processes v) in
        v.launched <- Some l;
        l
  in
  List.exists (fun (other, words) -> other <> pid && may_name words sid) launched

let claimed_by_others t v pid sid =
  named_by_others v pid (`String sid)
  ||
  match held_by_others v pid with
  | None -> true
  | Some held -> List.exists (fun path -> (rollout_meta t path).id = `String sid) held

let recent_rollouts t =
  let cutoff = now () -. (30. *. 86400.) in
  List.concat_map
    (fun d ->
      match Fs.getmtime d with
      | None -> []
      | Some m when m < cutoff -> []
      | Some _ -> Fs.glob (d ^ "/rollout-*.jsonl"))
    (Fs.glob (t.home ^ "/.codex/sessions/*/*/*"))

let rollouts t v =
  match v.rollouts with
  | Some r -> r
  | None ->
      let r = recent_rollouts t in
      v.rollouts <- Some r;
      r

let mtime_exn path = match Fs.getmtime path with Some m -> m | None -> fail ("codex: no rollout " ^ path)

let dedupe paths =
  let seen = Hashtbl.create 8 in
  List.filter (fun p -> if Hashtbl.mem seen p then false else (Hashtbl.replace seen p (); true)) paths

(* _newest_top_level: (path, id) *)
let newest_top_level t paths =
  let best =
    List.fold_left
      (fun best path ->
        let m = rollout_meta t path in
        if m.sub then best
        else
          let mt = mtime_exn path in
          match best with Some (b, _, _) when not (mt > b) -> best | _ -> Some (mt, path, m.id))
      None (dedupe paths)
  in
  Option.map (fun (_, path, id) -> (path, id)) best

let here_is mcwd here = match (mcwd, here) with `Null, None -> true | `String a, Some b -> a = b | _ -> false

let codex_count v here =
  let dirs =
    match v.dirs with
    | Some d -> d
    | None ->
        let d = List.filter_map (fun (p : Round.process) -> if top_level_codex v p then Some (cwd p.pid) else None) (processes v) in
        v.dirs <- Some d;
        d
  in
  List.length (List.filter (fun d -> d = here) dirs)

let lone_codex_candidates t v pid here started =
  let candidates =
    List.filter
      (fun p ->
        let m = rollout_meta t p in
        here_is m.mcwd here && (not m.sub) && mtime_exn p >= started)
      (rollouts t v)
  in
  if candidates = [] || codex_count v here <> 1 then []
  else match held_by_others v pid with None -> [] | Some held -> List.filter (fun p -> not (List.mem p held)) candidates

let later_conversation t v pid named named_path =
  let started = Fs.start_value (started pid) and here = cwd pid in
  let named_at = Option.map mtime_exn named_path in
  let later =
    List.filter
      (fun p ->
        let m = rollout_meta t p in
        here_is m.mcwd here && (not m.sub)
        && m.id <> `String named
        && mtime_exn p >= started
        && match named_at with None -> true | Some at -> mtime_exn p > at)
      (rollouts t v)
  in
  if later = [] then false
  else
    match held_by_others v pid with
    | None -> true
    | Some held -> List.exists (fun p -> (not (List.mem p held)) && not (named_by_others v pid (rollout_meta t p).id)) later

let codex_conversation t v pid opened =
  let named = Mesh_agent_codex_argv.resumed_id (argv v pid) in
  match newest_top_level t opened with
  | Some (path, id) -> Some (Some path, id, "open_rollout")
  | None -> (
      let from_name =
        match named with
        | None -> None
        | Some named ->
            if claimed_by_others t v pid named then Some None
            else
              let named_path =
                Option.map fst (newest_top_level t (List.filter (fun p -> (rollout_meta t p).id = `String named) (rollouts t v)))
              in
              if not (later_conversation t v pid named named_path) then Some (Some (named_path, `String named, "argv_resume"))
              else None
      in
      match from_name with
      | Some None -> None
      | Some (Some found) -> Some found
      | None ->
          let here = cwd pid in
          let started = Fs.start_value (started pid) in
          Option.map (fun (path, id) -> (Some path, id, "cwd_unique")) (newest_top_level t (lone_codex_candidates t v pid here started)))

let codex_info t v pid =
  let info = [ ("type", `String "codex") ] in
  match open_rollouts pid with
  | None -> info
  | Some opened -> (
      match codex_conversation t v pid opened with
      | None -> info
      | Some (path, sid, source) ->
          let info = info @ [ ("session_id", sid); ("identity_source", `String source) ] in
          match path with
          | None -> info
          | Some path ->
              let lines, mtime, failed =
                match Fs.tail_lines t.tails path ~max_bytes:8_000_000 with
                | Some (lines, mtime) -> (lines, mtime, false)
                | None -> ([], 0., true)
              in
              let found = match Transcript.codex ~lines ~mtime with `Assoc l -> l | _ -> [] in
              info
              @ List.map
                  (fun (k, value) ->
                    match k with
                    | "updated" when failed -> (k, `Int 0)
                    | "status" -> (k, status_of mtime)
                    | _ -> (k, value))
                  found)

(* -------------------------------------------------------------- Pi *)

let runs_in pid here = cwd pid = Some here

let another_runs_in v pid here kind =
  List.exists (fun (p : Round.process) -> p.pid <> pid && kind_of v p = Some kind && runs_in p.pid here) (processes v)

let pi_header path =
  match Option.map loads (Fs.text_first_line path) with
  | Some (Ok (`Assoc _ as h)) -> (
      let version = match get "version" h with `Int 3 -> true | `Float f -> f = 3. | _ -> false in
      match (get "type" h, get "cwd" h, get "id" h) with
      | `String "session", `String c, `String id when version -> Some (c, id)
      | _ -> None)
  | Some (Ok _) | Some (Error (`Deep | `Invalid)) | None -> None

let pi_info t v pid =
  let info = [ ("type", `String "pi") ] in
  let start = Fs.start_value (started pid) in
  match cwd pid with
  | None | Some "" -> info
  | Some here -> (
      if another_runs_in v pid here "pi" then info
      else
        let base = expanduser t (Option.value (env t "PI_CODING_AGENT_DIR") ~default:(t.home ^ "/.pi/agent")) in
        let candidates =
          List.filter_map
            (fun path ->
              match pi_header path with
              | Some (c, id) when c = here -> (
                  match Fs.getmtime path with Some m when m >= start -. 2. -> Some (m, path, id) | Some _ | None -> None)
              | Some _ | None -> None)
            (Fs.glob (Fs.escape base ^ "/sessions/*/*.jsonl"))
        in
        match candidates with
        | [ (mtime, path, sid) ] ->
            let lines = match Fs.tail_lines t.tails path ~max_bytes:1_500_000 with Some (l, _) -> l | None -> [] in
            let last = ref None and said = ref None in
            List.iter
              (fun line ->
                match Transcript.json_line line with
                | Some (`Assoc _ as event) -> (
                    match get "message" event with
                    | `Assoc _ as message ->
                        let text = match get "content" message with `List _ as b -> Some (Transcript.text_blocks b) | _ -> None in
                        let text = match text with Some "" -> None | x -> x in
                        (match (get "role" message, text) with
                        | `String "user", Some s -> last := Some s
                        | `String "assistant", Some s -> said := Some s
                        | _ -> ())
                    | _ -> ())
                | Some _ | None -> ())
              lines;
            info
            @ [
                ("session_id", `String sid);
                ("identity_source", `String "unique_pi_transcript");
                ("cwd", `String here);
                ("updated", `Float mtime);
                ("status", status_of mtime);
                ("last", opt_clip !last);
                ("said", opt_clip !said);
              ]
        | _ -> info)

(* -------------------------------------------------------------- OpenCode *)

type sql = Sqlite3.Data.t

let opencode_db t =
  let base = match env t "XDG_DATA_HOME" with Some b -> b | None -> t.home ^ "/.local/share" in
  expanduser t base ^ "/opencode/opencode.db"

(* _opencode_query on the store at [db]: [] when it cannot be read *)
let query_at db sql (args : sql list) : sql list list =
  match Sqlite3.db_open ~mode:`READONLY ~uri:true ("file:" ^ db ^ "?mode=ro") with
  | exception Sqlite3.Error _ -> []
  | db ->
      Fun.protect
        ~finally:(fun () -> ignore (Sqlite3.db_close db))
        (fun () ->
          Sqlite3.busy_timeout db 500;
          match Sqlite3.prepare db sql with
          | exception Sqlite3.Error _ -> []
          | stmt ->
              Fun.protect
                ~finally:(fun () -> ignore (Sqlite3.finalize stmt))
                (fun () ->
                  let bound =
                    List.for_all Fun.id (List.mapi (fun i a -> Sqlite3.bind stmt (i + 1) a = Sqlite3.Rc.OK) args)
                  in
                  if not bound then []
                  else
                    let rows = ref [] in
                    let rec loop () =
                      match Sqlite3.step stmt with
                      | Sqlite3.Rc.ROW ->
                          rows := List.init (Sqlite3.data_count stmt) (Sqlite3.column stmt) :: !rows;
                          loop ()
                      | Sqlite3.Rc.DONE -> Some (List.rev !rows)
                      | _ -> None
                    in
                    match loop () with Some r -> r | None -> []))

(* _opencode_query: [] when the store cannot be read *)
let query t sql args = query_at (opencode_db t) sql args

(* opencode_session_exists(sid, environ): the store of [environ] (its HOME, else [home]; os.path.expanduser
   with [home]), in the 2.x table first *)
let opencode_session_exists ~home ~environ sid =
  let get k = match List.assoc_opt k environ with Some v when v <> "" -> Some v | Some _ | None -> None in
  let base = match get "XDG_DATA_HOME" with Some b -> b | None -> Option.value (get "HOME") ~default:home ^ "/.local/share" in
  let base =
    if base = "~" then home
    else if String.starts_with ~prefix:"~/" base then home ^ String.sub base 1 (String.length base - 1)
    else base
  in
  let db = base ^ "/opencode/opencode.db" in
  Agents.is_opencode_id sid
  && List.exists
       (fun table -> query_at db (Printf.sprintf "SELECT 1 FROM %s WHERE id = ?" table) [ Sqlite3.Data.TEXT sid ] <> [])
       [ "session_v2"; "session" ]

let opencode_sessions t where args =
  let rec go = function
    | [] -> []
    | table :: rest -> (
        match query t (Printf.sprintf "SELECT id, time_updated FROM %s WHERE %s" table where) args with
        | [] -> go rest
        | rows -> rows)
  in
  go [ "session_v2"; "session" ]

let json_of_sql : sql -> json = function
  | Sqlite3.Data.INT i -> `Int (Int64.to_int i)
  | Sqlite3.Data.FLOAT f -> `Float f
  | Sqlite3.Data.TEXT s -> `String s
  | Sqlite3.Data.NULL | Sqlite3.Data.NONE -> `Null
  | Sqlite3.Data.BLOB _ -> `List []

let sql_number what = function
  | Sqlite3.Data.INT i -> Int64.to_float i
  | Sqlite3.Data.FLOAT f -> f
  | _ -> fail ("opencode: " ^ what ^ " is not a number")

let opencode_texts t sid =
  let found role =
    let rows =
      if role = "user" then
        query t
          "SELECT json_extract(data,'$.text') FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT 1"
          [ sid ]
      else
        query t
          "SELECT json_extract(c.value,'$.text') FROM session_message m, json_each(m.data,'$.content') c WHERE m.session_id = ? AND m.type = 'assistant' AND json_extract(c.value,'$.type') = 'text' ORDER BY m.seq DESC, c.key DESC LIMIT 1"
          [ sid ]
    in
    let rows =
      if rows <> [] then rows
      else
        query t
          "SELECT json_extract(p.data,'$.text') FROM part p JOIN message m ON m.id = p.message_id WHERE p.session_id = ? AND json_extract(m.data,'$.role') = ? AND json_extract(p.data,'$.type') = 'text' ORDER BY p.time_created DESC LIMIT 1"
          [ sid; Sqlite3.Data.TEXT role ]
    in
    match rows with (Sqlite3.Data.TEXT s :: _) :: _ when s <> "" -> `String (clip s) | _ -> `Null
  in
  let user = found "user" in
  let assistant = found "assistant" in
  (user, assistant)

let opencode_busy t sid start =
  let since_ms = Float.max (start -. 2.) 0. *. 1000. in
  match query t "SELECT time_busy, time_idle FROM session_v2 WHERE id = ?" [ sid ] with
  | (busy :: idle :: _) :: _ -> (
      match busy with
      | Sqlite3.Data.NULL -> false
      | _ ->
          let b = sql_number "time_busy" busy in
          b >= since_ms && match idle with Sqlite3.Data.NULL -> true | i -> sql_number "time_idle" i < b)
  | _ -> (
      match
        query t
          "SELECT json_extract(data,'$.role'), json_extract(data,'$.time.completed'), time_created FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 1"
          [ sid ]
      with
      | (role :: completed :: created :: _) :: _ ->
          let open_turn =
            match (role, completed) with
            | Sqlite3.Data.TEXT "user", _ -> true
            | Sqlite3.Data.TEXT "assistant", Sqlite3.Data.NULL -> true
            | _ -> false
          in
          open_turn && sql_number "time_created" created >= since_ms
      | _ -> false)

let opencode_info t v pid =
  let start = started pid in
  let info = [ ("type", `String "opencode"); ("started", Fs.start_json start) ] in
  let start = Fs.start_value start in
  match cwd pid with
  | None | Some "" -> info
  | Some here -> (
      let rows, source =
        match Agents.argv_opencode_session (argv v pid) with
        | Some named ->
            ( opencode_sessions t "id = ? AND directory = ? AND parent_id IS NULL" [ Sqlite3.Data.TEXT named; Sqlite3.Data.TEXT here ],
              "argv_session" )
        | None ->
            let rows =
              if another_runs_in v pid here "opencode" then []
              else
                opencode_sessions t
                  "directory = ? AND parent_id IS NULL AND time_archived IS NULL AND time_updated >= ? ORDER BY time_updated DESC"
                  [ Sqlite3.Data.TEXT here; Sqlite3.Data.INT (Int64.of_float ((start -. 2.) *. 1000.)) ]
            in
            ((match rows with [ _ ] -> rows | _ -> []), "unique_opencode_session")
      in
      match rows with
      | (sid :: updated :: _) :: _ ->
          let updated = sql_number "time_updated" updated /. 1000. in
          let last, said = opencode_texts t sid in
          let busy = opencode_busy t sid start in
          info
          @ [
              ("session_id", json_of_sql sid);
              ("identity_source", `String source);
              ("cwd", `String here);
              ("updated", `Float updated);
              ("status", `String (if busy then "busy" else "idle"));
              ("last", last);
              ("said", said);
            ]
      | _ -> info)

(* ------------------------------------------------- Gemini, agy, Copilot, Vibe *)

let gemini_info pid = [ ("type", `String "gemini"); ("started", Fs.start_json (started pid)) ]

let with_cwd pid info = match cwd pid with Some "" | None -> info | Some here -> info @ [ ("cwd", `String here) ]

let agy_info v pid =
  let info = with_cwd pid [ ("type", `String "agy"); ("started", Fs.start_json (started pid)) ] in
  let words = Array.of_list (words v pid) in
  let n = Array.length words in
  let rec scan i =
    if i >= n then info
    else
      let w = words.(i) in
      let value =
        if w = "--conversation" || w = "-conversation" then if i + 1 < n then words.(i + 1) else ""
        else if String.starts_with ~prefix:"--conversation=" w || String.starts_with ~prefix:"-conversation=" w then
          let k = String.index w '=' in
          String.sub w (k + 1) (String.length w - k - 1)
        else ""
      in
      if Agents.is_agy_id value then info @ [ ("session_id", `String value); ("identity_source", `String "argv_conversation") ]
      else scan (i + 1)
  in
  scan 0

let copilot_info v pid =
  let info = with_cwd pid [ ("type", `String "copilot"); ("started", Fs.start_json (started pid)) ] in
  match Agents.argv_copilot_session (argv v pid) with
  | Some named -> info @ [ ("session_id", `String named); ("identity_source", `String "argv_session") ]
  | None -> info

(* _vibe_meta *)
let vibe_meta path =
  match Fs.text_contents path with
  | None -> None
  | Some text -> (
      match loads text with
      | Error `Invalid -> None
      | Error `Deep -> fail "vibe: meta.json nested too deep"
      | Ok (`Assoc _ as meta) -> (
          if truthy (get "parent_session_id" meta) then None
          else
            match get "session_id" meta with
            | `String sid -> (
                let environment = get "environment" meta in
                let where =
                  if not (truthy environment) then `Null
                  else match environment with `Assoc _ -> get "working_directory" environment | _ -> fail "vibe: environment is not an object"
                in
                match where with `String w when Agents.is_uuid sid -> Some (sid, w) | _ -> None)
            | _ -> None)
      | Ok _ -> None)

let vibe_info t v pid =
  let start = started pid in
  let info = [ ("type", `String "vibe"); ("started", Fs.start_json start) ] in
  let start = Fs.start_value start in
  match cwd pid with
  | None | Some "" -> info
  | Some here -> (
      match Agents.argv_vibe_session (argv v pid) with
      | Some named -> info @ [ ("session_id", `String named); ("identity_source", `String "argv_resume"); ("cwd", `String here) ]
      | None -> (
          if another_runs_in v pid here "vibe" then info
          else
            let base = expanduser t (Option.value (env t "VIBE_HOME") ~default:(t.home ^ "/.vibe")) in
            let found =
              List.filter_map
                (fun path ->
                  match Fs.getmtime path with
                  | None -> None
                  | Some written -> (
                      let meta = if written >= start -. 2. then vibe_meta path else None in
                      match meta with Some (sid, w) when w = here -> Some (written, sid) | Some _ | None -> None))
                (Fs.glob (base ^ "/logs/session/unified/*/meta.json"))
            in
            match found with
            | [ (written, sid) ] ->
                info
                @ [
                    ("session_id", `String sid);
                    ("identity_source", `String "unique_vibe_session");
                    ("cwd", `String here);
                    ("updated", `Float written);
                  ]
            | _ -> info))

(* ----------------------------------------------------------- agent_info *)

let agent_info ?claude_profile t v ~pid ~kind =
  let info =
    match kind with
    | "claude" -> (
        match claude_profile with
        | None -> claude_info t ~root:(Filename.concat t.home ".claude") ~binding:None pid
        | Some resolve -> (
            match resolve pid with
            | Some (root, start) -> claude_info t ~root ~binding:(Some start) pid
            | None -> [ ("type", `String "claude") ]))
    | "codex" -> codex_info t v pid
    | "pi" -> pi_info t v pid
    | "opencode" -> opencode_info t v pid
    | "gemini" -> gemini_info pid
    | "agy" -> agy_info v pid
    | "copilot" -> copilot_info v pid
    | "vibe" -> vibe_info t v pid
    | other -> fail ("no reader for agent " ^ other)
  in
  info @ [ ("pid", `Int pid); ("argv", `List (List.map (fun w -> `String w) (words v pid))) ]

let set k value fields = if List.mem_assoc k fields then List.map (fun (k', v') -> if k' = k then (k, value) else (k', v')) fields else fields @ [ (k, value) ]

let describe_frame round (frame : Session.frame) ~sid ~info =
  let fg = frame.foreground in
  let agent =
    match frame.agent with
    | None -> `Null
    | Some ((p : Round.process), kind) ->
        let fields = info ~pid:p.pid ~kind in
        let foreground =
          match (Round.find round sid, Round.find round p.pid) with
          | Some leader, Some state -> state.pgrp = leader.tpgid
          | _ -> false
        in
        `Assoc (set "foreground" (`Bool foreground) fields)
  in
  let first = match frame.agent with Some (p, _) -> p.pid | None -> fg in
  let cwd =
    match cwd first with
    | Some c when c <> "" -> `String (text_ignore c)
    | Some _ | None -> ( match cwd sid with Some c -> `String (text_ignore c) | None -> `Null)
  in
  let cmd =
    match Mesh_python_text.prefix ~code_points:160 (String.concat " " (List.map text_ignore (Round.argv round fg))) with
    | "" -> ( match Round.find round fg with Some p -> Session.name_text p.comm | None -> "?")
    | text -> text
  in
  `Assoc [ ("cwd", cwd); ("cmd", `String cmd); ("agent", agent) ]

let describe ?claude_profile t v ~sid =
  describe_frame v.round (Session.frame v.round ~sid) ~sid
    ~info:(agent_info ?claude_profile t v)

let describe t v ~sid =
  describe_frame v.round (Session.frame v.round ~sid) ~sid ~info:(agent_info t v)
