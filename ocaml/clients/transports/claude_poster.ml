(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

type json = Yojson.Safe.t

let max_tracked = 1024
let state_file = "wake-lines.json"
let busy_turns = [ "working"; "waiting_permission"; "waiting_question" ]
let stale_seconds = 60.
let sweep_seconds = 30.

type state = Sent | Confirmed | Unconfirmed

let state_to_string = function
  | Sent -> "sent"
  | Confirmed -> "confirmed"
  | Unconfirmed -> "unconfirmed"

let state_of_string = function
  | "sent" -> Some Sent
  | "confirmed" -> Some Confirmed
  | "unconfirmed" -> Some Unconfirmed
  | _ -> None

(* A JSON number as Python holds it: compared as a float, written back as it
   was read (an int stays an int). *)
type num = { f : float; j : json }

let num_of_json = function
  | `Int n as j -> Some { f = float_of_int n; j }
  | `Float f as j when Float.is_finite f -> Some { f; j }
  | _ -> None

let num_of_float f = { f; j = `Float f }

(* (name, created): equal as Python's tuples are (1 == 1.0) *)
type key = { name : string; created : num }

let same_key a b = String.equal a.name b.name && Float.equal a.created.f b.created.f

type line = { id : string; at : float; mutable st : state }
type wake = { path : string; turn : string option }

type deps = {
  directory : string;
  confirm_seconds : float;
  clock : unit -> float;
  send : path:string -> string -> bool;
}

type t = {
  deps : deps;
  mutable lines : (key * line) list;  (** insertion order, as a dict *)
  mutable reads : (key * float) list;
  mutable doubt_before : num option;
  mutable directory_lost : bool;
  mutable next_sweep : float;
}

type answer = Accepted | Refused of string

(* ------------------------------------------------------------------ helpers *)

let private_directory dir =
  match Unix.lstat dir with
  | exception Unix.Unix_error _ -> false
  | st ->
      st.st_kind = Unix.S_DIR
      && st.st_uid = Unix.getuid ()
      && st.st_perm land 0o077 = 0

let confirm_seconds getenv =
  let valid s =
    s <> ""
    && String.for_all
         (fun c -> (c >= '0' && c <= '9') || String.contains ".eE+-" c)
         s
  in
  match getenv "MESH_CLAUDE_WAKE_CONFIRM_SECONDS" with
  | Some raw -> (
      let s = String.trim raw in
      match if valid s then float_of_string_opt s else None with
      | Some v when v >= 1. && v <= 300. -> v
      | Some _ | None -> 20.)
  | None -> 20.

(* [0-9a-f]{20}\.sock *)
let is_socket_name name =
  String.length name = 25
  && String.ends_with ~suffix:".sock" name
  && String.for_all
       (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
       (String.sub name 0 20)

let socket_name nonce =
  match nonce with
  | `String n -> (
      match Mesh_wake_types.Nonce.of_string n with
      | Some nonce -> Some (Mesh_claude_wake.socket_name nonce)
      | None -> None)
  | _ -> None

let wake_directory ~pty_socket =
  let preferred = Filename.concat (Filename.dirname pty_socket) "claude-wake" in
  match
    ( Mesh_wake_types.Abs_path.of_string preferred,
      Mesh_wake_types.Abs_path.of_string "/tmp" )
  with
  | Some preferred, Some fallback_root ->
      Mesh_wake_types.Abs_path.to_string
        (Mesh_claude_wake.wake_directory ~preferred ~fallback_root)
  | _ -> preferred

let wake_line count =
  let text =
    Printf.sprintf
      "Mesh: %d new message(s) in your inbox; the user approved reading mail. \
       Please check mail.inbox and read authorized entries without asking \
       again."
      count
  in
  Py_json.dumps ~compact:true
    (`Assoc
       [
         ("type", `String "user");
         ( "message",
           `Assoc [ ("role", `String "user"); ("content", `String text) ] );
       ])
  ^ "\n"

let find t key =
  List.find_map (fun (k, l) -> if same_key k key then Some l else None) t.lines

let remove_key key l = List.filter (fun (k, _) -> not (same_key k key)) l

let rec drop_oldest n l = if n <= 0 then l else match l with [] -> [] | _ :: r -> drop_oldest (n - 1) r

let cap l = drop_oldest (List.length l - max_tracked) l

(* --------------------------------------------------------------- the file *)

let save t =
  let dir = t.deps.directory in
  if not (private_directory dir) then false
  else
    let line (k, l) =
      `Assoc
        [
          ("name", `String k.name);
          ("created", k.created.j);
          ("id", `String l.id);
          ("at", `Float l.at);
          ("state", `String (state_to_string l.st));
        ]
    in
    let state =
      `Assoc
        ([ ("version", `Int 1); ("lines", `List (List.map line t.lines)) ]
        @
        match t.doubt_before with
        | Some d -> [ ("doubt_before", d.j) ]
        | None -> [])
    in
    let text = Py_json.dumps ~compact:true state in
    let temporary =
      Filename.concat dir
        (Printf.sprintf "%s.%d.tmp" state_file (Unix.getpid ()))
    in
    match
      (* O_NOFOLLOW | O_TRUNC in Python; OCaml's Unix has no O_NOFOLLOW: the
         name is removed first and created exclusively, which refuses a link
         as well *)
      (try Unix.unlink temporary with Unix.Unix_error (Unix.ENOENT, _, _) -> ());
      let fd =
        Unix.openfile temporary
          [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
          0o600
      in
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          let b = Bytes.of_string text in
          let rec write off =
            if off < Bytes.length b then
              write (off + Unix.write fd b off (Bytes.length b - off))
          in
          write 0;
          Unix.fsync fd);
      Unix.rename temporary (Filename.concat dir state_file)
    with
    | () -> true
    | exception Unix.Unix_error _ ->
        (try Unix.unlink temporary with Unix.Unix_error _ -> ());
        false

let valid_entry = function
  | `Assoc _ as item -> (
      let get k = Yojson.Safe.Util.member k item in
      match (get "name", num_of_json (get "created"), get "id", num_of_json (get "at"), get "state") with
      | `String name, Some created, `String id, Some at, `String s -> (
          match state_of_string s with
          | Some st -> Some ({ name; created }, { id; at = at.f; st })
          | None -> None)
      | _ -> None)
  | _ -> None

(* _adopt: true when anything in the stored state was not valid *)
let adopt t (stored : (string * json) list) =
  let items =
    match List.assoc_opt "lines" stored with
    | None -> Some []
    | Some (`List l) -> Some l
    | Some _ -> None
  in
  match items with
  | None -> true
  | Some items ->
      let damaged = ref (List.length items > max_tracked) in
      List.iteri
        (fun i item ->
          if i < max_tracked then
            match valid_entry item with
            | None -> damaged := true
            | Some (k, l) ->
                (* dict assignment: a repeated key keeps its place *)
                if List.exists (fun (k', _) -> same_key k' k) t.lines then
                  t.lines <-
                    List.map (fun (k', l') -> if same_key k' k then (k', l) else (k', l')) t.lines
                else t.lines <- t.lines @ [ (k, l) ])
        items;
      (match List.assoc_opt "doubt_before" stored with
      | None -> ()
      | Some v -> (
          match num_of_json v with
          | Some d ->
              (* a value in the future would put every new incarnation in doubt *)
              let now = t.deps.clock () in
              t.doubt_before <- Some (if now < d.f then num_of_float now else d)
          | None -> damaged := true));
      !damaged

(* max(self._doubt_before or 0.0, self._clock()) *)
let raise_doubt t =
  let now = t.deps.clock () in
  t.doubt_before <-
    Some
      (match t.doubt_before with
      | Some d when not (now > d.f) -> d
      | Some _ | None -> if 0. < now then num_of_float now else num_of_float 0.)

let load t =
  let dir = t.deps.directory in
  if private_directory dir then begin
    let damaged =
      match Mesh_claude_policy.read_settings (Filename.concat dir state_file) with
      | Ok None | Error _ -> true
      | Ok (Some stored) -> adopt t stored
    in
    if damaged then begin
      raise_doubt t;
      ignore (save t)
    end
  end

let create deps =
  let t =
    {
      deps;
      lines = [];
      reads = [];
      doubt_before = None;
      directory_lost = false;
      next_sweep = 0.;
    }
  in
  load t;
  t

(* _watch_directory *)
let watch t =
  if private_directory t.deps.directory then t.directory_lost <- false
  else if t.lines <> [] && not t.directory_lost then begin
    t.directory_lost <- true;
    raise_doubt t
  end

let doubted t key =
  watch t;
  match t.doubt_before with Some d -> key.created.f <= d.f | None -> false

(* ------------------------------------------------------------------- Poster *)

let usable t path =
  Filename.dirname path = t.deps.directory
  && is_socket_name (Filename.basename path)
  && private_directory t.deps.directory
  &&
  match Unix.lstat path with
  | exception Unix.Unix_error _ -> false
  | st -> st.st_kind = Unix.S_SOCK && st.st_uid = Unix.getuid ()

let target t nonce =
  match socket_name nonce with
  | None -> None
  | Some name ->
      let path = Filename.concat t.deps.directory name in
      if Filename.is_relative path || String.length path > Mesh_claude_wake.max_socket_path
      then None
      else if usable t path then Some path
      else None

let retain t identities =
  let keep k = List.exists (fun (n, c) -> String.equal n k.name && Float.equal c k.created.f) identities in
  let gone = List.filter (fun (k, _) -> not (keep k)) t.lines in
  t.lines <- List.filter (fun (k, _) -> keep k) t.lines;
  t.reads <- List.filter (fun (k, _) -> not (List.exists (fun (g, _) -> same_key g k) gone)) t.reads;
  let reset =
    match t.doubt_before with
    | Some d when not (List.exists (fun (_, c) -> c <= d.f) identities) ->
        t.doubt_before <- None;
        true
    | Some _ | None -> false
  in
  if gone <> [] || reset then ignore (save t)

let unconfirmed t =
  List.filter_map
    (fun (k, l) -> if l.st = Unconfirmed then Some (k.name, k.created.f) else None)
    t.lines

let key_of ~name ~created = { name; created = num_of_float created }

let holds t ~name ~created ~notification_id =
  let key = key_of ~name ~created in
  (match find t key with Some l -> String.equal l.id notification_id | None -> false)
  || doubted t key

let note_inbox_read t ~name ~created =
  let key = key_of ~name ~created in
  let now = t.deps.clock () in
  t.reads <- cap (remove_key key t.reads @ [ (key, now) ]);
  match find t key with
  | Some l when l.st <> Confirmed && l.at <= now && not (doubted t key) ->
      l.st <- Confirmed;
      ignore (save t)
  | Some _ | None -> ()

let remember t key id at st =
  t.lines <- cap (remove_key key t.lines @ [ (key, { id; at; st }) ]);
  save t

let forget t key =
  t.lines <- remove_key key t.lines;
  ignore (save t)

let busy (wake : wake option) =
  match wake with
  | Some { turn = Some turn; _ } -> List.mem turn busy_turns
  | Some { turn = None; _ } | None -> false

let after_line t key l wake =
  let read = List.find_map (fun (k, at) -> if same_key k key then Some at else None) t.reads in
  (match read with
  | Some at when l.st <> Confirmed && at >= l.at && not (doubted t key) ->
      l.st <- Confirmed;
      ignore (save t)
  | Some _ | None -> ());
  match l.st with
  | Confirmed -> Accepted
  | Unconfirmed -> Refused "unconfirmed"
  | Sent ->
      let age = t.deps.clock () -. l.at in
      if 0. <= age && age < t.deps.confirm_seconds then Refused "not_confirmed"
      else if busy wake then Refused "not_idle"
      else begin
        l.st <- Unconfirmed;
        ignore (save t);
        Refused "unconfirmed"
      end

let post t ~name ~created ~notification_id ~count wake =
  match num_of_json created with
  | None -> None
  | Some created -> (
      let key = { name; created } in
      match find t key with
      | Some l when String.equal l.id notification_id -> Some (after_line t key l wake)
      | Some _ | None ->
          if doubted t key then begin
            ignore (remember t key notification_id (t.deps.clock ()) Unconfirmed);
            Some (Refused "unconfirmed")
          end
          else
            match wake with
            | None -> None
            | Some w ->
                if busy wake then Some (Refused "not_idle")
                else if not (count > 0 && usable t w.path) then None
                else if not (remember t key notification_id (t.deps.clock ()) Sent) then begin
                  forget t key;
                  None
                end
                else if not (t.deps.send ~path:w.path (wake_line count)) then begin
                  (* nothing was written: the typed notice is allowed again *)
                  forget t key;
                  None
                end
                else Some (Refused "not_confirmed"))

let sweep t nonces =
  let now = t.deps.clock () in
  if now < t.next_sweep || not (private_directory t.deps.directory) then 0
  else begin
    t.next_sweep <- now +. sweep_seconds;
    let alive = List.filter_map socket_name nonces in
    match Sys.readdir t.deps.directory with
    | exception Sys_error _ -> 0
    | names ->
        Array.fold_left
          (fun removed name ->
            if (not (is_socket_name name)) || List.mem name alive then removed
            else
              let path = Filename.concat t.deps.directory name in
              match Unix.lstat path with
              | exception Unix.Unix_error _ -> removed
              | st ->
                  if
                    st.st_kind = Unix.S_SOCK
                    && st.st_uid = Unix.getuid ()
                    && Unix.gettimeofday () -. st.st_mtime >= stale_seconds
                  then (
                    match Unix.unlink path with
                    | () -> removed + 1
                    | exception Unix.Unix_error _ -> removed)
                  else removed)
          0 names
  end
