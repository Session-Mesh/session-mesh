(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module P = View_path

type error =
  | Identity_unavailable
  | Outside_roots
  | Protected_document
  | Protected_folder
  | Read_denied
  | Forbidden
  | Not_found_at of string
  | Not_found_text
  | Not_found
  | Folder_not_found of string
  | Unreadable_name
  | Invalid_target
  | Web_page
  | Object_expected
  | Path_expected
  | Scope_not_recorded
  | Server_error of string

let status = function
  | Identity_unavailable | Outside_roots | Protected_document | Protected_folder | Read_denied
  | Forbidden ->
      403
  | Not_found_at _ | Not_found_text | Not_found | Folder_not_found _ | Unreadable_name -> 404
  | Invalid_target | Web_page | Object_expected | Path_expected -> 400
  | Scope_not_recorded -> 503
  | Server_error _ -> 500

let text = function
  | Identity_unavailable -> Some "Protected folder unavailable"
  | Outside_roots -> Some "Outside the allowed folders"
  | Protected_document -> Some "Document refused: protected folder"
  | Protected_folder -> Some "Protected folder"
  | Read_denied -> Some "Read denied"
  | Forbidden | Not_found | Server_error _ -> None
  | Not_found_at path -> Some ("Not found: " ^ path)
  | Not_found_text -> Some "Not found"
  | Folder_not_found target -> Some ("Folder not found: " ^ target)
  | Unreadable_name -> Some "Unreadable file name"
  | Invalid_target -> Some "Invalid target"
  | Web_page -> Some "A web page does not open in a panel; open it in a browser"
  | Object_expected -> Some "JSON object expected"
  | Path_expected -> Some "Path expected"
  | Scope_not_recorded -> Some "Document not opened: its access scope could not be recorded"

let ( let* ) = Result.bind

exception Os_error of string

(* Run an entry point: what Python lets escape becomes a typed 500. *)
let guard f =
  try f () with
  | P.Symlink_loop path -> Error (Server_error ("Symlink loop from " ^ path))
  | Os_error message -> Error (Server_error message)

(* ------------------------------------------------------------- platform *)

type platform = Linux | Darwin | Other

external platform_code : unit -> int = "mesh_view_platform"
external open_nofollow : string -> Unix.file_descr = "mesh_view_open_nofollow"
external descriptor_name : Unix.file_descr -> string option = "mesh_view_descriptor_name"
external mtime : string -> int64 * int = "mesh_view_mtime"

(* str(st_mtime_ns): seconds * 10^9 + nanoseconds (0 <= ns < 10^9) in
   decimal, without a 64-bit product that would overflow *)
let mtime_ns_text (sec, nsec) =
  let digits high low = if high = 0L then string_of_int low else Printf.sprintf "%Ld%09d" high low in
  if sec >= 0L then digits sec nsec
  else if nsec = 0 then "-" ^ digits (Int64.neg sec) 0
  else "-" ^ digits (Int64.sub (Int64.neg sec) 1L) (1_000_000_000 - nsec)

(* dict(json_object).get(k): the last value of a key given twice *)
let field fields k = List.fold_left (fun found (k', v) -> if k' = k then Some v else found) None fields

let platform = match platform_code () with 0 -> Linux | 1 -> Darwin | _ -> Other

(* ------------------------------------------------------------- constants *)

let macos_by_name =
  [
    "Library/Cookies"; "Library/HTTPStorages"; "Library/Safari";
    "Library/Containers/com.apple.Safari"; "Library/Application Support/Firefox";
    "Library/Application Support/Google/Chrome"; "Library/Application Support/Google/Chrome Beta";
    "Library/Application Support/Google/Chrome Canary"; "Library/Application Support/Chromium";
    "Library/Application Support/BraveSoftware"; "Library/Application Support/Microsoft Edge";
    "Library/Application Support/Vivaldi"; "Library/Application Support/librewolf";
    "Library/Application Support/Arc"; "Library/Application Support/com.operasoftware.Opera";
    "Library/Mail"; "Library/Containers/com.apple.mail"; "Library/Thunderbird";
    "Library/Messages"; "Library/Application Support/AddressBook"; "Library/Calendars";
    "Library/Group Containers/group.com.apple.calendar";
    "Library/Group Containers/group.com.apple.notes"; "Library/Accounts";
    "Library/Group Containers/2BUA8C4S2C.com.1password";
    "Library/Containers/com.agilebits.onepassword7"; "Library/Group Containers/2BUA8C4S2C.com.agilebits";
    "Library/Application Support/Bitwarden"; "Library/Containers/com.bitwarden.desktop";
    "Library/Application Support/Signal"; "Library/Application Support/Slack";
    "Library/Containers/com.tinyspeck.slackmacgap";
  ]

let browser_profiles =
  [
    ".mozilla"; ".config/google-chrome"; ".config/chromium"; ".config/BraveSoftware";
    ".config/microsoft-edge"; ".config/vivaldi"; ".librewolf";
    ".var/app/org.mozilla.firefox"; ".var/app/com.google.Chrome"; ".var/app/org.chromium.Chromium";
    ".var/app/com.brave.Browser"; "snap/firefox"; "snap/chromium";
  ]

let deny_under_home =
  [
    ".ssh"; ".gnupg"; ".password-store"; ".local/share/keyrings"; ".config/op";
    ".aws"; ".kube"; ".docker"; ".azure"; ".oci"; ".config/gcloud"; ".boto"; ".s3cfg";
    ".config/rclone"; ".terraform.d/credentials.tfrc.json"; ".vault-token";
    ".claude/.credentials.json"; ".claude.json"; ".codex/auth.json"; ".gemini/oauth_creds.json";
    ".pi/agent/auth.json"; ".vibe/.env"; ".copilot/config.json"; ".gemini/mcp-oauth-tokens.json";
    ".local/share/opencode/auth.json";
    ".config/gh"; ".config/glab-cli"; ".config/hub"; ".netrc"; ".git-credentials";
    ".config/git/credentials"; ".npmrc"; ".yarnrc.yml"; ".pypirc"; ".cargo/credentials.toml";
    ".cargo/credentials"; ".gem/credentials";
    ".pgpass"; ".my.cnf"; ".mylogin.cnf";
    ".bash_history"; ".zsh_history"; ".local/share/fish/fish_history"; ".python_history";
    ".node_repl_history"; ".psql_history"; ".mysql_history"; ".sqlite_history"; ".lesshst";
    ".config/containers/auth.json"; ".composer/auth.json"; ".config/composer/auth.json";
    ".config/sops/age";
  ]
  @ browser_profiles @ ("Library/Keychains" :: macos_by_name)

let deny_not_walked = browser_profiles @ macos_by_name

let account_login_files =
  [ ".credentials.json"; ".claude.json"; "auth.json"; "opencode/auth.json"; "opencode/opencode.db";
    "opencode/opencode.db-wal"; "opencode/opencode.db-shm" ]

let search_skip =
  [ "node_modules"; "_build"; "_opam"; "target"; "vendor"; "__pycache__"; "dist"; "build"; "venv";
    "env"; "site-packages"; ".git"; ".venv"; ".tox"; ".nox"; ".cache"; ".mypy_cache";
    ".pytest_cache"; ".ruff_cache"; ".direnv"; ".npm"; ".cargo"; ".rustup"; ".local"; ".opam";
    ".gradle"; ".idea"; ".next" ]

let view_ttl = 12 * 3600
let view_max_depth = 2
let file_scope_max = 2000
let file_scope_store_name = "session-opened-documents.json"
let max_path_len = 4096
let max_bases = 4
let max_depth = 64
let search_limit = 20000
let max_ancestors = 32
let md_ext = [ ".md"; ".markdown" ]
let diff_ext = [ ".diff"; ".patch" ]
let dir_scope_ext = [ ".html"; ".htm"; ".svg" ] @ md_ext
let session_file_scope_ext = [ ".html"; ".htm"; ".svg"; ".md"; ".markdown" ]

(* ------------------------------------------------------------- state *)

module Identities = Set.Make (struct
  type t = int * int

  let compare = compare
end)

type t = {
  home : string;
  view_roots : string list;  (* as configured: resolved at each use *)
  private_tmp : P.resolved P.t option;
  mutable deny : string list;  (* pathlib text *)
  mutable account_deny : string list;
  not_walked : string list;
  unreadable_reported : (string, unit) Hashtbl.t;
  now : unit -> float;
  log : string -> unit;
  store : string;
  store_owner : bool;  (* this process writes the table; a reader never does *)
  (* path -> until, in insertion order (Python dict order: an update keeps
     the place, a removal then insertion goes last) *)
  mutable markers : (string * float) list;
  mutable all_until : float;
  id_stat : string -> int * int;  (* os.stat for identities *)
  scan_dir : string -> ((string * bool) list, Unix.error) result;  (* os.scandir in the deny walk *)
}

let deny_list t = t.deny
let home t = t.home
let cwd () = try Sys.getcwd () with Sys_error _ -> "/"
let is_errno_absent = function Unix.ENOENT | Unix.ENOTDIR -> true | _ -> false
let stat_id path =
  if P.has_nul path then raise (Unix.Unix_error (Unix.EINVAL, "stat", path));
  let st = Unix.stat path in
  (st.Unix.st_dev, st.Unix.st_ino)

(* Path.exists / is_dir / is_file of Python 3.12: ENOENT, ENOTDIR, EBADF and
   ELOOP (and a NUL byte) are "no"; any other error escapes. *)
let kind path =
  if P.has_nul path then None
  else
    match Unix.stat path with
    | st -> Some st.Unix.st_kind
    | exception Unix.Unix_error ((Unix.ENOENT | Unix.ENOTDIR | Unix.EBADF | Unix.ELOOP), _, _) -> None
    | exception Unix.Unix_error (e, _, _) -> raise (Os_error (Unix.error_message e))

let exists path = kind path <> None
let is_dir path = kind path = Some Unix.S_DIR
let is_file path = kind path = Some Unix.S_REG

(* os.path.isdir (os.walk, scandir's is_dir): every error is "no" *)
let is_dir_quiet path = match kind path with Some k -> k = Unix.S_DIR | None -> false | exception Os_error _ -> false

let is_symlink path =
  (not (P.has_nul path))
  && match Unix.lstat path with
     | { Unix.st_kind = Unix.S_LNK; _ } -> true
     | _ -> false
     | exception Unix.Unix_error _ -> false

let roots t = List.map (fun root -> P.realpath ~cwd:(cwd ()) root) t.view_roots

let parts_count s = List.length (String.split_on_char '/' s |> List.filter (( <> ) ""))

(* _root_of on a path's text (pathlib form) *)
let root_of_text t path =
  List.fold_left
    (fun best root ->
      let r = P.to_string root in
      if path = r || List.mem r (List.map P.to_string (P.parents (P.lexical ~cwd:"/" path))) then
        match best with
        | Some b when parts_count (P.to_string b) >= parts_count r -> best
        | _ -> Some root
      else best)
    None (roots t)

let root_of t path = root_of_text t (P.to_string path)

(* ------------------------------------------------------------- file scope store *)

let save_file_scope t =
  let fields = List.map (fun (path, until) -> (path, View_json.Float until)) t.markers in
  let text =
    View_json.dumps
      (View_json.Object
         [ ("version", View_json.Int 1); ("all_until", View_json.Float t.all_until);
           ("paths", View_json.Object fields) ])
  in
  let dir = Filename.dirname t.store in
  let rec mkdir_p d =
    if not (Sys.file_exists d) then (
      mkdir_p (Filename.dirname d);
      try Unix.mkdir d 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ())
  in
  mkdir_p dir;
  let tmp = Filename.temp_file ~temp_dir:dir ("." ^ Filename.basename t.store ^ ".") "" in
  match
    let fd = Unix.openfile tmp [ Unix.O_WRONLY; Unix.O_TRUNC; Unix.O_CLOEXEC ] 0o600 in
    Fun.protect
      ~finally:(fun () -> Unix.close fd)
      (fun () ->
        let b = Bytes.of_string text in
        let rec write off =
          if off < Bytes.length b then write (off + Unix.write fd b off (Bytes.length b - off))
        in
        write 0;
        Unix.fsync fd);
    Unix.chmod tmp 0o600;
    Unix.rename tmp t.store
  with
  | () -> ()
  | exception e ->
      (try Unix.unlink tmp with Unix.Unix_error _ -> ());
      raise e

let finite_number = function
  | `Int _ -> true
  | `Float f -> Float.is_finite f
  | `Intlit s -> ( match float_of_string_opt s with Some f -> Float.is_finite f | None -> false)
  | _ -> false

let to_float = function
  | `Int i -> float_of_int i
  | `Float f -> f
  | `Intlit s -> float_of_string s
  | _ -> nan

let store_limits =
  { Mesh_jsonl_value.max_bytes = 64 * 1024 * 1024; max_depth = 16; invalid_utf8 = Reject }

(* The store holds file names that are not UTF-8: json.dumps writes each
   invalid byte as the lone surrogate \udcXX (surrogateescape), and
   json.loads gives it back, so Python reads the exact name again. The JSON
   decoder reads a lone surrogate as U+FFFD, which would merge distinct names
   and lose a marker; before decoding, each lone \udc80-\udcff becomes
   \u0000\u00XX and each \u0000 becomes \u0000\u0001 (a file name holds no
   NUL), and [raw_key] maps the decoded key back, byte for byte. *)
let is_hex = function '0' .. '9' | 'a' .. 'f' | 'A' .. 'F' -> true | _ -> false

let escape_at text i =
  if i + 6 <= String.length text && text.[i] = '\\' && text.[i + 1] = 'u' && is_hex text.[i + 2]
     && is_hex text.[i + 3] && is_hex text.[i + 4] && is_hex text.[i + 5]
  then Some (int_of_string ("0x" ^ String.sub text (i + 2) 4))
  else None

let protect_raw_bytes text =
  let n = String.length text in
  let b = Buffer.create (n + 16) in
  let rec go i =
    if i < n then
      if text.[i] <> '\\' then (
        Buffer.add_char b text.[i];
        go (i + 1))
      else
        match escape_at text i with
        | Some unit when unit >= 0xd800 && unit <= 0xdbff
                         && (match escape_at text (i + 6) with Some low -> low >= 0xdc00 && low <= 0xdfff | None -> false) ->
            (* a pair: one code point *)
            Buffer.add_string b (String.sub text i 12);
            go (i + 12)
        | Some unit when unit >= 0xdc80 && unit <= 0xdcff ->
            Buffer.add_string b (Printf.sprintf "\\u0000\\u%04x" (unit - 0xdc00));
            go (i + 6)
        | Some 0 ->
            Buffer.add_string b "\\u0000\\u0001";
            go (i + 6)
        | Some _ ->
            Buffer.add_string b (String.sub text i 6);
            go (i + 6)
        | None ->
            (* any other escape: the backslash and the byte it takes *)
            Buffer.add_string b (String.sub text i (min 2 (n - i)));
            go (i + 2)
  in
  go 0;
  Buffer.contents b

let raw_key key =
  let n = String.length key in
  let b = Buffer.create n in
  let rec go i =
    if i >= n then Some (Buffer.contents b)
    else if key.[i] <> '\000' then (
      Buffer.add_char b key.[i];
      go (i + 1))
    else if i + 1 < n && key.[i + 1] = '\001' then (
      Buffer.add_char b '\000';
      go (i + 2))
    else if i + 2 < n && (key.[i + 1] = '\xc2' || key.[i + 1] = '\xc3') && Char.code key.[i + 2] land 0xc0 = 0x80 then (
      (* U+0080..U+00FF in UTF-8: the byte itself *)
      Buffer.add_char b (Char.chr (((Char.code key.[i + 1] land 0x03) lsl 6) lor (Char.code key.[i + 2] land 0x3f)));
      go (i + 3))
    else None
  in
  go 0

(* _stored_file_scope: Ok (Some table), Ok None for "never marked", Error for
   anything this code did not write. *)
let stored_file_scope store =
  match is_symlink store && not (exists store) with
  | exception Os_error message -> Error message
  | true -> Error "a dangling symbolic link"
  | false ->
    match
      let fd = Unix.openfile store [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
      Fun.protect ~finally:(fun () -> Unix.close fd) (fun () ->
          In_channel.input_all (Unix.in_channel_of_descr fd))
    with
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> Ok None
    | exception Unix.Unix_error (e, _, _) -> Error (Unix.error_message e)
    | exception Sys_error message -> Error message
    | bytes -> (
        if String.length bytes > store_limits.Mesh_jsonl_value.max_bytes then Error (Mesh_jsonl_value.error_message Too_large) else
        match Mesh_jsonl_value.decode { store_limits with max_bytes = max_int } (protect_raw_bytes bytes) with
        | Error e -> Error (Mesh_jsonl_value.error_message e)
        | Ok (`Assoc fields) -> (
            let version = List.assoc_opt "version" fields in
            let version_ok =
              match version with Some (`Int 1) -> true | Some (`Float 1.0) -> true | _ -> false
            in
            if not version_ok then Error "unknown format"
            else
              let paths = List.assoc_opt "paths" fields in
              let all_until = List.assoc_opt "all_until" fields in
              match (paths, all_until) with
              | Some (`Assoc paths), Some all_until
                when finite_number all_until && List.for_all (fun (_, v) -> finite_number v) paths
                     && List.for_all (fun (name, _) -> raw_key name <> None) paths ->
                  let paths = List.map (fun (name, v) -> (Option.get (raw_key name), v)) paths in
                  let table =
                    List.fold_left
                      (fun acc (name, v) ->
                        let key = P.pathlib name in
                        if List.mem_assoc key acc then
                          List.map (fun (k, u) -> if k = key then (k, to_float v) else (k, u)) acc
                        else acc @ [ (key, to_float v) ])
                      [] paths
                  in
                  Ok (Some (table, to_float all_until))
              | _ -> Error "unknown format")
        | Ok _ -> Error "unknown format")

let load_file_scope t =
  t.markers <- [];
  t.all_until <- 0.0;
  match stored_file_scope t.store with
  | Ok None -> ()
  | Ok (Some (markers, all_until)) ->
      t.markers <- markers;
      t.all_until <- all_until
  | Error reason ->
      t.log
        (Printf.sprintf
           "session-mesh: %s is unreadable (%s): documents get no directory access for %d h" t.store
           reason (view_ttl / 3600));
      t.all_until <- t.now () +. float_of_int view_ttl;
      if t.store_owner then (try save_file_scope t with Unix.Unix_error _ | Sys_error _ -> ())

let reload_file_scope t = load_file_scope t

let file_scope_all_until t = t.all_until

let file_scope_forced t path =
  let now = t.now () in
  t.all_until > now
  || match List.assoc_opt (P.to_string path) t.markers with Some until -> until > now | None -> false

let file_scope_only t path =
  let now = t.now () and path = P.to_string path in
  t.markers <- List.filter (fun (_, until) -> until > now) t.markers;
  while (not (List.mem_assoc path t.markers)) && List.length t.markers >= file_scope_max do
    let oldest =
      List.fold_left
        (fun best (k, u) -> match best with Some (_, bu) when bu <= u -> best | _ -> Some (k, u))
        None t.markers
    in
    match oldest with
    | None -> ()
    | Some (k, u) ->
        t.markers <- List.remove_assoc k t.markers;
        t.all_until <- Float.max t.all_until u
  done;
  let until = now +. float_of_int view_ttl in
  (* a same-path update never shortens a live cutoff: after a backward
     clock step, now + VIEW_TTL can be earlier than the stored one (view.py
     overwrites it; keeping the later one only refuses more) *)
  t.markers <-
    (if List.mem_assoc path t.markers then
       List.map (fun (k, u) -> if k = path then (k, Float.max u until) else (k, u)) t.markers
     else t.markers @ [ (path, until) ]);
  match save_file_scope t with
  | () -> Ok ()
  | exception (Unix.Unix_error _ | Sys_error _) -> Error Scope_not_recorded

(* os.scandir of one directory: (name, is_dir) in the system's order, or the
   error that os.walk hands to onerror (the whole directory is skipped). *)
let scan dir =
  match Unix.opendir dir with
  | exception Unix.Unix_error (e, _, _) -> Error e
  | handle ->
      let rec loop acc =
        match Unix.readdir handle with
        | exception End_of_file -> Ok (List.rev acc)
        | exception Unix.Unix_error (e, _, _) -> Error e
        | "." | ".." -> loop acc
        | name -> loop ((name, is_dir_quiet (Filename.concat dir name)) :: acc)
      in
      Fun.protect ~finally:(fun () -> Unix.closedir handle) (fun () -> loop [])

let join_os dir name = if dir = "" then name else if dir.[String.length dir - 1] = '/' then dir ^ name else dir ^ "/" ^ name

(* ------------------------------------------------------------- configure *)

let configure ~home ~conf_dir ~env ?private_tmp ?(now = Unix.gettimeofday) ?(log = fun _ -> ())
    ?(stat = stat_id) ?(scan = scan) ?(store_owner = true) () =
  let home_path = P.pathlib home in
  let data_home =
    match env "XDG_DATA_HOME" with
    | Some v when v <> "" -> P.pathlib v
    | _ -> P.join home_path ".local/share"
  in
  let database = P.join data_home "opencode/opencode.db" in
  let databases =
    match env "OPENCODE_DB" with
    | Some configured when configured <> "" && configured <> ":memory:" ->
        let selected = P.pathlib configured in
        [ database; (if P.is_absolute selected then selected else P.join (P.join data_home "opencode") selected) ]
    | _ -> [ database ]
  in
  let database_files =
    List.concat_map (fun db -> List.map (fun suffix -> P.pathlib (db ^ suffix)) [ ""; "-wal"; "-shm" ]) databases
  in
  let deny =
    (P.pathlib conf_dir :: List.map (P.join home_path) deny_under_home)
    @ (P.join data_home "opencode/auth.json" :: database_files)
  in
  let t =
    {
      home = home_path;
      view_roots =
        [ home_path; "/tmp" ] @ (match private_tmp with Some p -> [ P.to_string p ] | None -> []);
      private_tmp;
      deny;
      account_deny = [];
      not_walked = List.map (P.join home_path) deny_not_walked;
      unreadable_reported = Hashtbl.create 4;
      now;
      log;
      store = P.join (P.pathlib conf_dir) file_scope_store_name;
      store_owner;
      markers = [];
      all_until = 0.0;
      id_stat = stat;
      scan_dir = scan;
    }
  in
  load_file_scope t;
  t

let deny_account_files t folders =
  let kept = List.filter (fun entry -> not (List.mem entry t.account_deny)) t.deny in
  t.account_deny <-
    List.concat_map (fun folder -> List.map (P.join (P.pathlib folder)) account_login_files) folders;
  t.deny <- kept @ t.account_deny

let private_tmpdir ~named ~roots ?(parent = "/private/var/folders") () =
  match named with
  | None -> None
  | Some named when P.has_nul named || not (P.is_absolute named) -> None
  | Some named -> (
      match P.realpath_strict ~cwd:(cwd ()) (P.pathlib named) with
      | None -> None
      | Some path -> (
      match Unix.stat (P.to_string path) with
      | exception Unix.Unix_error _ -> None
      | st ->
          let parent = P.pathlib parent in
          if not (List.mem parent (List.map P.to_string (P.parents path))) then None
          else if st.Unix.st_kind <> Unix.S_DIR || st.Unix.st_uid <> Unix.getuid ()
                  || st.Unix.st_perm land 0o022 <> 0 then None
          else if
            List.exists
              (fun root ->
                match P.realpath ~cwd:(cwd ()) (P.pathlib root) with
                | root -> P.under path root || P.under root path
                | exception P.Symlink_loop _ -> true)
              roots
          then None
          else Some path))

(* ------------------------------------------------------------- deny *)

let lexically_denied t path =
  let lexical = P.lexical ~cwd:(cwd ()) path in
  List.exists (fun deny -> P.under lexical (P.lexical ~cwd:(cwd ()) deny)) t.deny

(* _identity_uncertain *)
let uncertain errno = if is_errno_absent errno then Ok () else Error Identity_unavailable

(* _entry_unreadable *)
let entry_unreadable t deny errno =
  if errno <> Unix.EPERM || not (List.mem deny t.not_walked) then uncertain errno
  else (
    if not (Hashtbl.mem t.unreadable_reported deny) then (
      Hashtbl.replace t.unreadable_reported deny ();
      t.log
        (Printf.sprintf "session-mesh: %s is unreadable (%s): /view refuses it by name only" deny
           (Unix.error_message errno)));
    Ok ())

(* os.walk(top, onerror=...), topdown, links not walked into: [visit] gets
   (dirpath, dirnames, filenames) and returns the dirnames to descend into. *)
let walk ?(scan = scan) top ~on_error ~visit =
  let rec go stack =
    match stack with
    | [] -> Ok ()
    | top :: stack -> (
        match scan top with
        | Error e ->
            let* () = on_error e in
            go stack
        | Ok entries -> (
            let dirs = List.filter_map (fun (n, d) -> if d then Some n else None) entries in
            let files = List.filter_map (fun (n, d) -> if d then None else Some n) entries in
            match visit top dirs files with
            | `Stop -> Ok ()
            | `Error e -> Error e
            | `Descend dirs ->
                let next =
                  List.filter_map
                    (fun d ->
                      let p = join_os top d in
                      if is_symlink p then None else Some p)
                    dirs
                in
                go (next @ stack)))
  in
  go [ top ]

let entry_identities t deny found =
  let remember path =
    match t.id_stat path with
    | id ->
        found := Identities.add id !found;
        Ok ()
    | exception Unix.Unix_error (e, _, _) -> entry_unreadable t deny e
  in
  let* () =
    if List.mem deny t.not_walked then Ok ()
    else
      walk ~scan:t.scan_dir deny ~on_error:(entry_unreadable t deny) ~visit:(fun dirpath dirs files ->
          let rec all = function
            | [] -> `Descend dirs
            | name :: rest -> (
                match remember (join_os dirpath name) with Ok () -> all rest | Error e -> `Error e)
          in
          all (files @ dirs))
  in
  remember deny

let deny_identities t =
  let _trace = (None [@mesh.profile.trace]) in
  (let found = ref Identities.empty in
  let rec each = function
    | [] -> Ok !found
    | deny :: rest ->
        let* () = entry_identities t deny found in
        each rest
  in
  each t.deny) [@mesh.profile (_trace, "view.deny_identities")]

let denied t ?identities path =
  let text = P.to_string path in
  if lexically_denied t text then Ok true
  else if List.exists (fun deny -> P.under path (P.realpath ~cwd:(cwd ()) deny)) t.deny then Ok true
  else if P.has_nul text then Error Identity_unavailable
  else
    let* identities = match identities with Some i -> Ok i | None -> deny_identities t in
    let rec check = function
      | [] -> Ok false
      | candidate :: rest -> (
          match t.id_stat (P.to_string candidate) with
          | id -> if Identities.mem id identities then Ok true else check rest
          | exception Unix.Unix_error (e, _, _) ->
              let* () = uncertain e in
              check rest)
    in
    check (path :: P.parents path)

(* The checks of [denied] for each entry of a listed directory, with the
   identities read and the protected entries resolved once. Fail closed: an
   identity that exists but cannot be read, or a NUL byte, counts as
   protected; a symbolic link loop is judged where it leads (ELOOP: no
   identity). *)
let listed_entry_protected t =
  let* identities = deny_identities t in
  let resolved_deny = List.map (fun deny -> P.realpath ~cwd:(cwd ()) deny) t.deny in
  let seen = Hashtbl.create 16 in
  let identity_protected path =
    match Hashtbl.find_opt seen path with
    | Some protected -> protected
    | None ->
        let protected =
          match t.id_stat path with
          | id -> Identities.mem id identities
          (* a loop has no identity: nothing protected is reached through it *)
          | exception Unix.Unix_error (Unix.ELOOP, _, _) -> false
          | exception Unix.Unix_error (e, _, _) -> not (is_errno_absent e)
        in
        Hashtbl.replace seen path protected;
        protected
  in
  Ok
    (fun entry ->
      lexically_denied t entry || P.has_nul entry
      ||
      let resolved = P.realpath_unchecked ~cwd:(cwd ()) entry in
      lexically_denied t (P.to_string resolved)
      || List.exists (fun deny -> P.under resolved deny) resolved_deny
      || List.exists (fun p -> identity_protected (P.to_string p)) (resolved :: P.parents resolved))

(* ------------------------------------------------------------- capabilities *)

type mode = File | Directory
type capability = { mode : mode; expiry : int; covers : scope:string -> bool }
type signer = mode -> expiry:int -> scope:string -> string

let starts_with_dot s = String.length s > 0 && s.[0] = '.'

let dir_scope_allowed t anchor =
  match root_of t anchor with
  | None -> false
  | Some root when P.to_string root = P.to_string anchor -> false
  | Some root -> (
      match P.relative_parts anchor ~anchor:root with
      | Some parts -> not (List.exists starts_with_dot parts)
      | None -> false)

let in_dir_scope t path ~anchor =
  match P.relative_parts path ~anchor with
  | None -> false
  | Some rel ->
      dir_scope_allowed t anchor
      && List.length rel - 1 <= view_max_depth
      && not (List.exists starts_with_dot rel)

let rec take n = function [] -> [] | x :: rest -> if n <= 0 then [] else x :: take (n - 1) rest

let covers t cap path =
  match cap.mode with
  | File -> cap.covers ~scope:(P.to_string path)
  | Directory ->
      List.exists
        (fun anchor -> cap.covers ~scope:(P.to_string anchor) && in_dir_scope t path ~anchor)
        (take (view_max_depth + 1) (P.parents path))

let issue_scope t path =
  let* protected = denied t path in
  if protected then Error Protected_document
  else
    let name = P.name path in
    if
      (not (List.mem (P.lower (P.suffix name)) dir_scope_ext))
      || starts_with_dot name || file_scope_forced t path
      || not (dir_scope_allowed t (P.parent path))
    then Ok (File, path)
    else Ok (Directory, P.parent path)

(* urllib.parse.quote(text, safe="/") of UTF-8 text *)
let quote s =
  let b = Buffer.create (String.length s) in
  String.iter
    (fun c ->
      match c with
      | 'A' .. 'Z' | 'a' .. 'z' | '0' .. '9' | '_' | '.' | '-' | '~' | '/' -> Buffer.add_char b c
      | c -> Buffer.add_string b (Printf.sprintf "%%%02X" (Char.code c)))
    s;
  Buffer.contents b

let mode_letter = function File -> "f" | Directory -> "d"

let view_url ?(single_file = false) t sign path =
  let* mode, scope = issue_scope t path in
  let mode, scope = if single_file then (File, path) else (mode, scope) in
  let expiry = int_of_float (t.now ()) + view_ttl in
  if not (P.is_utf8 (P.to_string path)) then Error Unreadable_name
  else
    Ok
      (Printf.sprintf "/view/v2.%s.%d.%s%s" (mode_letter mode) expiry
         (sign mode ~expiry ~scope:(P.to_string scope))
         (quote (P.to_string path)))

(* ------------------------------------------------------------- documents *)

let home_text t = t.home

let resolve_under_root t written =
  match P.realpath ~cwd:(cwd ()) written with
  | path -> ( match root_of t path with None -> Error Outside_roots | Some _ -> Ok path)
  | exception P.Symlink_loop _ -> (
      (* A symbolic link loop: Path.resolve (Python 3.13 on) no longer raises
         and gives the path resolved as far as it goes, which is no file. The
         document is then not found (404), as for a missing file, and the
         answer names the path as written, never where the loop leads. *)
      let path = P.realpath_unchecked ~cwd:(cwd ()) written in
      match root_of t path with
      | None -> Error Outside_roots
      | Some _ -> Error (Not_found_at (P.to_string path)))

let resolve_doc t ?base target =
  let path = P.pathlib (P.expanduser ~home:(Some (home_text t)) target) in
  let path =
    if P.is_absolute path then path
    else P.join (match base with Some b when b <> "" -> b | _ -> home_text t) path
  in
  if lexically_denied t path then Error Protected_document
  else if P.has_nul path then Error Not_found_text (* ValueError: an embedded NUL byte *)
  else
    try
      let* path = resolve_under_root t path in
      let* path =
        if is_dir (P.to_string path) then resolve_under_root t (P.child path "index.html") else Ok path
      in
      if is_file (P.to_string path) then Ok path else Error (Not_found_at (P.to_string path))
    with Os_error _ -> Error Not_found_text

let private_root_text t p =
  p = P.to_string (P.realpath ~cwd:(cwd ()) (home_text t))
  || match t.private_tmp with Some tmp -> p = P.to_string tmp | None -> false

let private_root t path = private_root_text t (P.to_string path)

(* [p.resolve() if p.exists() else p], as text *)
let resolved_or_written written =
  if exists written then P.to_string (P.realpath ~cwd:(cwd ()) written) else written

let shared_root_text t text =
  List.exists (fun root -> text = P.to_string root && not (private_root t root)) (roots t)

(* _roots_around: the base, then its ancestors, lazily (the caller stops at
   the first document found). *)
let roots_around t base =
  let start = P.pathlib base in
  let start_lex = P.lexical ~cwd:(cwd ()) start in
  let ancestors () =
    if exists (P.join start ".git") then Seq.empty
    else
      let stop =
        if exists start then root_of t (P.realpath ~cwd:(cwd ()) start) else root_of t start_lex
      in
      let home_resolved = P.to_string (P.realpath ~cwd:(cwd ()) (home_text t)) in
      let rec from parents () =
        match parents with
        | [] -> Seq.Nil
        | parent :: rest ->
            let parent = P.to_string parent in
            let resolved = resolved_or_written parent in
            if shared_root_text t resolved then Seq.Nil
            else
              let stops =
                (match stop with Some s -> resolved = P.to_string s | None -> false)
                || resolved = home_resolved
                || exists (P.join parent ".git")
              in
              Seq.Cons (parent, if stops then Seq.empty else from rest)
      in
      from (take max_ancestors (P.parents start_lex))
  in
  Seq.cons start (fun () -> ancestors () ())

let in_one_subproject t target base =
  let subs =
    match scan base with
    | Error _ -> None
    | Ok entries -> (
        try
          Some
            (List.filter_map
               (fun (n, _) ->
                 let p = join_os base n in
                 if is_dir p && not (starts_with_dot n) then Some p else None)
               entries)
        with Os_error _ -> None)
  in
  match subs with
  | None -> None
  | Some subs ->
      let rec go hits = function
        | [] -> ( match hits with [ hit ] -> Some hit | _ -> None)
        | sub :: rest -> (
            match resolve_doc t ~base:sub target with
            | Error _ -> go hits rest
            | Ok hit -> if hits <> [] then None else go [ hit ] rest)
      in
      go [] subs

let git_root t path =
  let uid = Unix.getuid () in
  let rec go = function
    | [] -> None
    | p :: rest -> (
        let resolved = resolved_or_written p in
        if shared_root_text t resolved || private_root_text t resolved then None
        else
          let git = P.join p ".git" in
          match
            exists git
            && (Unix.stat git).Unix.st_uid = uid
            && (Unix.stat p).Unix.st_uid = uid
          with
          | true -> Some p
          | false -> go rest
          | exception (Unix.Unix_error _ | Os_error _) -> None)
  in
  let start = P.pathlib path in
  go (start :: take max_ancestors (List.map P.to_string (P.parents (P.lexical ~cwd:(cwd ()) start))))

let parts_of_written s =
  let anchor = if P.is_absolute s then [ (if String.length s >= 2 && s.[1] = '/' && (String.length s = 2 || s.[2] <> '/') then "//" else "/") ] else [] in
  anchor @ (String.split_on_char '/' s |> List.filter (fun c -> c <> "" && c <> "."))

let ends_with ~suffix list =
  let n = List.length suffix and m = List.length list in
  n <= m && List.filteri (fun i _ -> i >= m - n) list = suffix

let find_unique root target =
  let want = parts_of_written (P.pathlib target) in
  match List.rev want with
  | [] -> None
  | last :: _ ->
      let hits = ref [] and seen = ref 0 and ambiguous = ref false in
      let _ =
        walk root ~on_error:(fun _ -> Ok ()) ~visit:(fun dirpath dirs files ->
            let dirs = List.filter (fun d -> not (List.mem d search_skip)) dirs in
            seen := !seen + List.length dirs + List.length files;
            if List.mem last files then (
              let cand = join_os dirpath last in
              if ends_with ~suffix:want (parts_of_written (P.pathlib cand)) then hits := cand :: !hits);
            if List.length !hits > 1 then (
              ambiguous := true;
              `Stop)
            else if !seen > search_limit then `Stop
            else `Descend dirs)
      in
      if !ambiguous then None else match !hits with [ hit ] -> Some hit | _ -> None

let resolve_relative t target ~bases =
  let bases = match List.filter (fun b -> b <> "") bases with [] -> [ home_text t ] | b -> b in
  let first = List.hd bases in
  if P.is_absolute (P.expanduser ~home:(Some (home_text t)) target) then resolve_doc t ~base:first target
  else
    let first_error = ref None in
    let keep e = if !first_error = None then first_error := Some e in
    let rec per_base = function
      | [] -> None
      | base :: rest -> (
          let found =
            Seq.find_map
              (fun root ->
                match resolve_doc t ~base:root target with
                | Ok p -> Some p
                | Error e ->
                    keep e;
                    None)
              (roots_around t base)
          in
          match found with
          | Some p -> Some p
          | None -> (
              match in_one_subproject t target base with Some hit -> Some hit | None -> per_base rest))
    in
    match per_base bases with
    | Some p -> Ok p
    | None -> (
        let repos =
          List.fold_left
            (fun acc b -> match git_root t b with Some r when not (List.mem r acc) -> acc @ [ r ] | _ -> acc)
            [] bases
        in
        let rec search = function
          | [] -> ( match !first_error with Some e -> Error e | None -> Error Not_found_text)
          | repo :: rest -> (
              match find_unique repo target with Some hit -> resolve_doc t hit | None -> search rest)
        in
        search repos)

(* ------------------------------------------------------------- client arguments *)

let clean_path_arg = function
  | Some (`String s) when s <> "" && P.code_points s <= max_path_len && not (P.has_nul s) -> Some s
  | _ -> None

let clean_bases t ~base ~bases =
  let listed = match bases with Some (`List items) -> items | _ -> [] in
  let values = List.map Option.some listed @ [ base ] in
  let out =
    List.fold_left
      (fun out value ->
        match clean_path_arg value with
        | None -> out
        | Some value ->
            let path = P.expanduser ~home:(Some (home_text t)) value in
            if not (P.is_absolute (P.pathlib path)) then out
            else
              let path = P.lexical ~cwd:(cwd ()) path in
              let text = P.to_string path in
              let parts = List.length (parts_of_written text) in
              if parts > max_depth || List.mem text out then out
              else if root_of t path = None && root_of t (P.resolve path) = None then out
              else out @ [ text ])
      [] values
  in
  take max_bases out

(* ------------------------------------------------------------- describe *)

type description = {
  target : P.resolved P.t;
  url : string;
  ext : string;
  sandbox : string option;
  inert : bool;
  opens_links : bool;
  opens_sessions : bool;
  keeps_scroll : bool;
}

(* re.match(r"^https?://", target, re.IGNORECASE): "s" also matches U+017F *)
let web_url ~ignore_case target =
  let n = String.length target in
  let eq i c =
    i < n && (target.[i] = c || (ignore_case && Char.lowercase_ascii target.[i] = c))
  in
  if not (eq 0 'h' && eq 1 't' && eq 2 't' && eq 3 'p') then false
  else
    let rest i = i + 3 <= n && String.sub target i 3 = "://" in
    rest 4
    || (eq 4 's' && rest 5)
    || (ignore_case && n >= 6 && String.sub target 4 2 = "\xc5\xbf" && rest 6)

let describe_target ?(single_file = false) t sign target ~base ~bases =
  match target with
  | `String _ -> (
      match clean_path_arg (Some target) with
      | None -> Error Not_found_text
      | Some target ->
          if web_url ~ignore_case:true target then Error Web_page
          else
            let* path = resolve_relative t target ~bases:(clean_bases t ~base ~bases) in
            let name = P.name path in
            let ext = P.lower (P.suffix name) in
            let served = View_render.content_type name in
            let* url = view_url ~single_file t sign path in
            Ok
              {
                target = path;
                url;
                ext;
                sandbox = View_render.frame_sandbox served;
                inert = View_render.is_inert served;
                opens_links = List.mem ext md_ext;
                opens_sessions = List.mem ext md_ext || ext = ".html" || ext = ".htm";
                keeps_scroll = List.mem ext md_ext || View_code.language_for name <> None;
              })
  | _ -> Error Invalid_target

let describe_request t sign body =
  match body with
  | `Assoc fields ->
      let get = field fields in
      (* [body.get("bases") or []]: a falsy value and a non-list are both ignored *)
      let bases = get "bases" in
      describe_target t sign (match get "target" with Some v -> v | None -> `Null) ~base:(get "base") ~bases
  | _ -> Error Object_expected

let description_json d =
  View_json.Object
    [
      ("kind", View_json.String "file");
      ("target", View_json.String (P.to_string d.target));
      ("url", View_json.String d.url);
      ("ext", View_json.String d.ext);
      ("sandbox", match d.sandbox with Some s -> View_json.String s | None -> View_json.Null);
      ("inert", View_json.Bool d.inert);
      ("opens_links", View_json.Bool d.opens_links);
      ("opens_sessions", View_json.Bool d.opens_sessions);
      ("keeps_scroll", View_json.Bool d.keeps_scroll);
    ]

let stat_target t target =
  if web_url ~ignore_case:false target then None
  else if P.has_nul target then None
  else
    match resolve_doc t target with
    | Error _ -> None
    | Ok path -> (
        match denied t path with
        | Ok false -> ( try Some (mtime_ns_text (mtime (P.to_string path))) with Unix.Unix_error _ -> None)
        | Ok true | Error _ -> None)

(* ------------------------------------------------------------- the /view route *)

type admitted = { cap : capability; lexical : P.lexical P.t }
type located = { l_cap : capability; l_path : P.resolved P.t }
type authorized = { a_path : P.resolved P.t; protected : Identities.t }

let admit t cap ~rest =
  if P.has_nul rest then Error Forbidden
  else
    let lexical = P.lexical ~cwd:"/" (P.normpath ("/" ^ rest)) in
    if lexically_denied t (P.to_string lexical) || not (covers t cap lexical) then Error Forbidden
    else Ok { cap; lexical }

let locate t { cap; lexical } =
  match resolve_doc t (P.to_string lexical) with
  | Ok path -> Ok { l_cap = cap; l_path = path }
  | Error _ -> Error Not_found

let authorize t { l_cap; l_path } =
  let* protected = deny_identities t in
  let* is_denied = denied t ~identities:protected l_path in
  if is_denied || not (covers t l_cap l_path) then Error Forbidden
  else Ok { a_path = l_path; protected }

let authorized_path a = a.a_path

type opened = { fd : Unix.file_descr; path : P.resolved P.t; stats : Unix.stats }

let descriptor_is fd path =
  match platform with
  | Linux -> (
      let fd_num : int = Obj.magic fd in
      match Unix.readlink (Printf.sprintf "/proc/self/fd/%d" fd_num) with
      | name -> name = path
      | exception Unix.Unix_error _ -> false)
  | Darwin -> (
      match descriptor_name fd with
      | Some name when name = path -> (
          match (Unix.fstat fd, Unix.lstat path) with
          | here, there -> here.Unix.st_dev = there.Unix.st_dev && here.Unix.st_ino = there.Unix.st_ino
          | exception Unix.Unix_error _ -> false)
      | Some _ | None -> false)
  | Other -> false

(* _reached_through: a directory between the path and its root is protected.
   A stat error is an error (the caller refuses). *)
let reached_through t path identities =
  let root = root_of t path in
  let rec go = function
    | [] -> false
    | parent :: rest ->
        if Identities.mem (t.id_stat (P.to_string parent)) identities then true
        else if (match root with Some r -> P.to_string r = P.to_string parent | None -> false) then false
        else go rest
  in
  go (P.parents path)

let open_checked t { a_path; protected } =
  let path = P.to_string a_path in
  match open_nofollow path with
  | exception Unix.Unix_error _ -> Error Not_found
  | fd -> (
      let servable =
        try
        match Unix.fstat fd with
        | exception Unix.Unix_error _ -> Ok None
        | stats when stats.Unix.st_kind <> Unix.S_REG -> Ok None
        | stats -> (
            match deny_identities t with
            | Error e -> Error e
            | Ok fresh -> (
                let known = Identities.union protected fresh in
                match
                  Identities.mem (stats.Unix.st_dev, stats.Unix.st_ino) known
                  || reached_through t a_path known
                with
                | true -> Ok None
                | false -> Ok (if descriptor_is fd path then Some stats else None)
                | exception Unix.Unix_error _ -> Ok None))
        with
        | P.Symlink_loop p -> Error (Server_error ("Symlink loop from " ^ p))
        | e ->
            (* any other exception (a configured stat or scan that raises):
               the descriptor reaches no caller, so it is closed here *)
            (try Unix.close fd with Unix.Unix_error _ -> ());
            raise e
      in
      match servable with
      | Ok (Some stats) -> Ok { fd; path = a_path; stats }
      | Ok None ->
          Unix.close fd;
          Error Not_found
      | Error e ->
          Unix.close fd;
          Error e)

(* ------------------------------------------------------------- entry points

   What view.py lets escape (a symbolic link loop in a resolved path, an
   OSError of Path.exists) is a [Server_error] here, at every entry point
   that returns a result. *)

let deny_identities t = guard (fun () -> deny_identities t)
let denied t ?identities path = guard (fun () -> denied t ?identities path)
let issue_scope t path = guard (fun () -> issue_scope t path)
let view_url t sign path = guard (fun () -> view_url t sign path)
let resolve_doc t ?base target = guard (fun () -> resolve_doc t ?base target)
let resolve_relative t target ~bases = guard (fun () -> resolve_relative t target ~bases)
let clean_bases t ~base ~bases = guard (fun () -> Ok (clean_bases t ~base ~bases))
let describe_file t sign target ~bases =
  guard (fun () -> describe_target ~single_file:true t sign (`String target) ~base:None
    ~bases:(Some (`List (List.map (fun path -> `String path) bases))))

let describe_target t sign target ~base ~bases = guard (fun () -> describe_target t sign target ~base ~bases)
let describe_request t sign body = guard (fun () -> describe_request t sign body)
let stat_target t target = guard (fun () -> Ok (stat_target t target))
let admit t cap ~rest = guard (fun () -> admit t cap ~rest)
let locate t admitted = guard (fun () -> locate t admitted)
let authorize t located = guard (fun () -> authorize t located)

let open_admitted t admitted =
  guard (fun () ->
      let* located = locate t admitted in
      let* authorized = authorize t located in
      open_checked t authorized)

let read_bounded (opened : opened) ~limit =
  if limit < 0 then invalid_arg "read_bounded";
  if opened.stats.Unix.st_size > limit then Error `Too_large
  else
    let fd = opened.fd in
    ignore (Unix.lseek fd 0 Unix.SEEK_SET : int);
    let chunk = Bytes.create 65536 in
    let result = Buffer.create (min 65536 limit) in
    let rec loop remaining =
      (* Probe one byte past the budget even when the file grew after fstat. *)
      let count = if remaining < Bytes.length chunk then remaining + 1 else Bytes.length chunk in
      match Unix.read fd chunk 0 count with
      | 0 -> Ok (Buffer.contents result)
      | n when n > remaining -> Error `Too_large
      | n ->
          Buffer.add_subbytes result chunk 0 n;
          loop (remaining - n)
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> loop remaining
    in
    loop limit
