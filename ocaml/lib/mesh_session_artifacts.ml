(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

(* Trusted callers supply an already authenticated incarnation. No public API
   accepts observations directly from an agent. *)
exception Invalid
exception Publication_uncertain

let fail () = raise Invalid

let fields = function
  | `Assoc xs
    when List.length xs
         = List.length (List.sort_uniq String.compare (List.map fst xs)) ->
      xs
  | _ -> fail ()

let get k v = Option.value ~default:`Null (List.assoc_opt k (fields v))

let text limit = function
  | `String s
    when s <> ""
         && String.length s <= limit
         && not (String.exists (fun c -> Char.code c < 32 || c = '\127') s) ->
      s
  | _ -> fail ()

let string k n v = text n (get k v)

let number = function
  | `Int i -> float_of_int i
  | `Float f when Float.is_finite f -> f
  | _ -> fail ()

let exact keys v =
  let xs = fields v in
  if List.sort String.compare (List.map fst xs) <> List.sort String.compare keys
  then fail ()

let list = function `List xs -> xs | _ -> fail ()

let safe_url s =
  let uri = Uri.of_string s in
  let loopback =
    List.mem (Option.value ~default:"" (Uri.host uri)) [ "127.0.0.1"; "::1" ]
  in
  if
    Uri.userinfo uri <> None
    || Uri.host uri = None
    || Uri.host uri = Some ""
    || (not
          (Uri.scheme uri = Some "https"
          || (loopback && Uri.scheme uri = Some "http")))
    || String.contains s '\\' || String.contains s ' '
  then fail ();
  uri

let is_note r = get "link_kind" r = `String "note"

let reference_key r = (get "connector" r, get "id" r, is_note r)

let note_id url = "note-" ^ Digestif.SHA256.(to_hex (digest_string url))

let reference v =
  exact
    ([
       "connector";
       "id";
       "kind";
       "title";
       "url";
       "availability";
       "created_at";
       "updated_at";
     ]
    @ List.filter
        (fun key -> List.mem_assoc key (fields v))
        [ "generation"; "link_kind"; "note_id" ])
    v;
  (match get "generation" v with
  | `Null -> ()
  | `Int n when n >= 0 -> ()
  | _ -> fail ());
  ignore (string "connector" 80 v);
  ignore (string "id" 256 v);
  ignore (string "kind" 80 v);
  ignore (string "title" 512 v);
  let state = string "availability" 32 v in
  if not (List.mem state [ "observed-present"; "pending-target"; "revoked" ])
  then fail ();
  (match (state, get "url" v) with
  | "revoked", `Null -> ()
  | ("observed-present" | "pending-target"), `String url ->
      ignore (safe_url (text 8192 (`String url)))
  | _ -> fail ());
  let notes =
    get "connector" v = `String "notes" && get "kind" v = `String "note"
  in
  (match get "link_kind" v with
  | `Null when not (List.mem_assoc "link_kind" (fields v)) -> ()
  | `String "note" when notes && state = "observed-present" ->
      let url = string "url" 8192 v in
      let uri = safe_url url in
      if
        get "id" v <> `String (note_id url) || Uri.fragment uri <> None
        || Uri.query uri <> [] || List.mem_assoc "note_id" (fields v)
      then fail ()
  | _ -> fail ());
  (match get "note_id" v with
  | `Null when not (List.mem_assoc "note_id" (fields v)) -> ()
  | `String key
    when notes && not (is_note v)
      && String.length key = 69 && String.starts_with ~prefix:"note-" key
      && String.for_all (function '0' .. '9' | 'a' .. 'f' -> true | _ -> false)
           (String.sub key 5 64) -> ()
  | _ -> fail ());
  ignore (number (get "created_at" v));
  ignore (number (get "updated_at" v));
  v

let identity v =
  exact [ "name"; "created" ] v;
  ignore (string "name" 256 v);
  ignore (number (get "created" v));
  v

let same_created a b =
  match a, b with
  | `Int a, `Int b -> a = b
  | `Float a, `Float b -> a = b
  | (`Int i, `Float f) | (`Float f, `Int i) ->
      Float.is_integer f && f >= float_of_int min_int && f < -. (float_of_int min_int)
      && int_of_float f = i
  | _ -> false

let same a b =
  get "name" a = get "name" b
  && same_created (get "created" a) (get "created" b)

let refs entry = list (get "references" entry)
let entry id rs = `Assoc [ ("session", id); ("references", `List rs) ]
let session entry = get "session" entry

let entry_refs e rs =
  `Assoc (("references", `List rs) :: List.remove_assoc "references" (fields e))

let state entries barriers generation floor =
  `Assoc
    ([
       ("version", `Int (if floor = 0 then 3 else 4));
       ("sessions", `List entries);
       ("revocations", `List barriers);
       ("generation", `Int generation);
     ]
    @ if floor = 0 then [] else [ ("observation_floor", `Int floor) ])

let validate v =
  let version = get "version" v in
  let legacy = version = `Int 1 in
  exact
    (match version with
    | `Int 1 -> [ "version"; "sessions" ]
    | `Int (2 | 3) -> [ "version"; "sessions"; "revocations"; "generation" ]
    | `Int 4 -> [ "version"; "sessions"; "revocations"; "generation"; "observation_floor" ]
    | _ -> fail ())
    v;
  let entries = list (get "sessions" v) in
  if List.length entries > 256 then fail ();
  List.iter
    (fun e ->
      let proof = List.mem_assoc "restored_from" (fields e) in
      exact
        ([ "session"; "references" ] @ if proof then [ "restored_from" ] else [])
        e;
      ignore (identity (session e));
      if proof then (
        if not (List.mem version [ `Int 3; `Int 4 ]) then fail ();
        ignore (identity (get "restored_from" e));
        if same (session e) (get "restored_from" e) then fail ());
      let rs = refs e in
      if List.length rs > 128 then fail ();
      List.iter (fun r -> ignore (reference r)) rs;
      let keys = List.map reference_key rs in
      if List.length keys <> List.length (List.sort_uniq compare keys) then
        fail ())
    entries;
  let keys =
    List.map
      (fun e -> session e |> fun s -> (get "name" s, number (get "created" s)))
      entries
  in
  if List.length keys <> List.length (List.sort_uniq compare keys) then fail ();
  let barriers, generation =
    if legacy then
      let revoked =
        List.concat_map
          (fun e ->
            List.filter
              (fun r -> get "availability" r = `String "revoked")
              (refs e))
          entries
      in
      ( List.sort_uniq compare
          (List.map
             (fun r ->
               `Assoc
                 [
                   ("connector", get "connector" r);
                   ("id", get "id" r);
                   ("barrier", `Int 0);
                 ])
             revoked),
        0 )
    else
      ( list (get "revocations" v),
        match get "generation" v with
        | `Int n when n >= 0 && n < max_int -> n
        | _ -> fail () )
  in
  let floor =
    if version <> `Int 4 then 0
    else match get "observation_floor" v with
    | `Int floor when floor > 0 && floor <= generation -> floor
    | _ -> fail ()
  in
  if List.length barriers > 4096 then fail ();
  let fence_by_ref = Hashtbl.create (List.length barriers) in
  List.iter
    (fun r ->
      exact [ "connector"; "id"; "barrier" ] r;
      let key = (string "connector" 80 r, string "id" 256 r) in
      if Hashtbl.mem fence_by_ref key then fail ();
      match get "barrier" r with
      | `Int n when n >= 0 && n <= generation -> Hashtbl.add fence_by_ref key n
      | _ -> fail ())
    barriers;
  let entries =
    List.map
      (fun e ->
        let references =
          List.map
            (fun r ->
              let observed =
                match get "generation" r with `Int n -> n | _ -> 0
              in
              if observed > generation then fail ();
              let revoked =
                let key = (string "connector" 80 r, string "id" 256 r) in
                match
                  if is_note r then None else Hashtbl.find_opt fence_by_ref key
                with
                | Some barrier -> observed <= barrier
                | None -> false
              in
              if revoked then
                `Assoc
                  (("url", `Null)
                  :: ("availability", `String "revoked")
                  :: List.filter
                       (fun (k, _) ->
                         not (List.mem k [ "url"; "availability" ]))
                       (fields r))
              else r)
            (refs e)
        in
        entry_refs e references)
      entries
  in
  (entries, barriers, generation, floor)

let private_stat kind st =
  if
    st.Unix.st_kind <> kind
    || st.Unix.st_uid <> Unix.geteuid ()
    || st.Unix.st_perm land 0o077 <> 0
    || (kind = Unix.S_REG && st.Unix.st_nlink <> 1)
  then fail ()

let open_private path flags =
  let fd = Unix.openfile path flags 0o600 in
  try
    let a = Unix.lstat path and b = Unix.fstat fd in
    private_stat Unix.S_REG a;
    private_stat Unix.S_REG b;
    if a.Unix.st_ino <> b.Unix.st_ino || a.Unix.st_dev <> b.Unix.st_dev then
      fail ();
    fd
  with e ->
    Unix.close fd;
    raise e

let before deadline =
  Option.fold ~none:false
    ~some:(fun limit -> Mtime.compare (Mtime_clock.now ()) limit < 0)
    deadline

let lock_file ~deadline fd =
  let rec acquire () =
    try Unix.lockf fd Unix.F_TLOCK 0
    with Unix.Unix_error ((Unix.EAGAIN | Unix.EACCES), _, _) ->
      if not (before deadline) then fail ();
      Unix.sleepf 0.025;
      acquire ()
  in
  acquire ()

let catalogue_missing root =
  try
    ignore (Unix.lstat (Filename.concat root "session-artifacts.json"));
    false
  with Unix.Unix_error (Unix.ENOENT, _, _) -> true

let retry_initialization = "initial-write-not-published\n"

let legacy_initialization_retry lock =
  let length = String.length retry_initialization in
  if (Unix.fstat lock).Unix.st_size <> length then false
  else (
    let bytes = Bytes.create length in
    ignore (Unix.lseek lock 0 Unix.SEEK_SET);
    Unix.read lock bytes 0 length = length
    && Bytes.equal bytes (Bytes.of_string retry_initialization))

(* Install new locks with their pending bit already set. Empty legacy locks
   still witness prior use. *)
let pending_initialization lock =
  (Unix.fstat lock).Unix.st_perm land 0o100 <> 0

let initialization_retry lock =
  pending_initialization lock || legacy_initialization_retry lock

let seal_initialization lock =
  if legacy_initialization_retry lock then Unix.ftruncate lock 0;
  Unix.fchmod lock 0o600;
  Unix.fsync lock

let sync_directory root =
  let dir = Unix.openfile root [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
  Fun.protect ~finally:(fun () -> Unix.close dir) (fun () -> Unix.fsync dir)

let with_staged_file root prefix f =
  let prefix = Printf.sprintf "%s%d-" prefix (Unix.getpid ()) in
  let tmp, ch = Filename.open_temp_file ~temp_dir:root ~perms:0o600 prefix ".tmp" in
  let published = ref false in
  Fun.protect
    ~finally:(fun () ->
      close_out_noerr ch;
      (* Once moved, the old name may belong to another writer. *)
      if not !published then
        try Unix.unlink tmp with Unix.Unix_error (Unix.ENOENT, _, _) -> ())
    (fun () ->
      f ch (fun rename path ->
          rename tmp path;
          published := true))

let open_catalogue_lock root path =
  let flags = [ Unix.O_RDWR; Unix.O_CLOEXEC ] in
  match open_private path flags with
  | fd -> fd
  | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
      let mode = if catalogue_missing root then 0o700 else 0o600 in
      with_staged_file root ".artifacts-lock-" (fun ch publish ->
          let fd = Unix.descr_of_out_channel ch in
          (* Set the exact mode before anyone can see the lock. A concurrent
             initializer must win without its lock inode being replaced. *)
          Unix.fchmod fd mode;
          Unix.fsync fd;
          (match publish Mesh_accounts_carry.rename_noreplace path with
          | () -> sync_directory root
          | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ());
          open_private path flags)

let catalogue_uninitialized root =
  private_stat Unix.S_DIR (Unix.lstat root);
  if Unix.realpath root <> root then fail ();
  if not (catalogue_missing root) then false
  else
    let path = Filename.concat root "session-artifacts.json.lock" in
    match open_private path [ Unix.O_RDWR; Unix.O_CLOEXEC ] with
    | lock ->
        Fun.protect
          ~finally:(fun () -> Unix.close lock)
          (fun () ->
            let deadline =
              Mtime.add_span (Mtime_clock.now ()) (Mtime.Span.of_uint64_ns 2_500_000_000L)
            in
            lock_file ~deadline lock;
            catalogue_missing root && initialization_retry lock)
    | exception Unix.Unix_error (Unix.ENOENT, _, _) -> catalogue_missing root

let with_store ?(require_existing = false) root f =
  private_stat Unix.S_DIR (Unix.lstat root);
  if Unix.realpath root <> root then fail ();
  let path = Filename.concat root "session-artifacts.json" in
  if require_existing && catalogue_missing root then fail ();
  let deadline =
    Mtime.add_span (Mtime_clock.now ()) (Mtime.Span.of_uint64_ns 2_500_000_000L)
  in
  let lock_path = path ^ ".lock" in
  let lock = open_catalogue_lock root lock_path in
  Fun.protect
    ~finally:(fun () -> Unix.close lock)
    (fun () ->
      lock_file ~deadline lock;
      let retry =
        if not (initialization_retry lock) then false
        else if catalogue_missing root then true
        else (
          (* An existing file witnesses publication even if it cannot be
             decoded. Keep the evidence after a repair move. *)
          seal_initialization lock;
          false)
      in
      let stored =
        match open_private path [ Unix.O_RDONLY; Unix.O_CLOEXEC ] with
        | fd ->
            let ch = Unix.in_channel_of_descr fd in
            Fun.protect
              ~finally:(fun () -> close_in_noerr ch)
              (fun () ->
                let size = in_channel_length ch in
                if size > 4 * 1024 * 1024 then fail ();
                validate (Yojson.Safe.from_string (really_input_string ch size)))
        | exception Unix.Unix_error (Unix.ENOENT, _, _) ->
            if require_existing || not retry then fail ();
            ([], [], 0, 0)
      in
      let result, changed = f stored in
      (match changed with
      | None -> ()
      | Some (entries, barriers, generation, floor) ->
          let value = state entries barriers generation floor in
          ignore (validate value);
          let encoded = Yojson.Safe.to_string value in
          if String.length encoded > 4 * 1024 * 1024 then fail ();
          with_staged_file root ".artifacts-" (fun ch publish ->
              output_string ch encoded;
              flush ch;
              Unix.fsync (Unix.descr_of_out_channel ch);
              close_out ch;
              publish Unix.rename path;
              try
                if retry then seal_initialization lock;
                sync_directory root
              with _ -> raise Publication_uncertain));
      result)

(* Keep share observations independent for revocation, capacity and generation
   fences. Project them into their Note entry only when the same incarnation
   has a recorded Note with that identity. *)
let grouped_references rs =
  let public_reference r = `Assoc (List.remove_assoc "note_id" (fields r)) in
  let notes = List.filter is_note rs in
  let associated r note =
    not (is_note r) && get "note_id" r = get "id" note
    && get "connector" r = get "connector" note
  in
  List.filter_map
    (fun r ->
      if is_note r then
        let shares = List.filter (fun share -> associated share r) rs in
        Some
          (`Assoc (("shares", `List (List.map public_reference shares)) :: fields r))
      else if List.exists (associated r) notes then None
      else Some (public_reference r))
    rs

let catalogue root id =
  ignore (identity id);
  with_store ~require_existing:true root (fun (entries, _, _, _) ->
      let source = List.find_opt (fun e -> same id (session e)) entries in
      let rs = match source with None -> [] | Some e -> refs e in
      ( `Assoc
          [
            ("references", `List (grouped_references rs));
            ("catalogue_present", `Bool true);
            ("source_present", `Bool (Option.is_some source));
          ],
        None ))

let begin_observation root =
  with_store root (fun (entries, barriers, generation, floor) ->
      if generation >= max_int - 1 then fail ();
      ( `Assoc [ ("generation", `Int (generation + 1)) ],
        Some (entries, barriers, generation + 1, floor) ))

let tombstone r =
  `Assoc
    (("url", `Null)
    :: ("availability", `String "revoked")
    :: ("updated_at", `Float (Unix.gettimeofday ()))
    :: List.filter
         (fun (k, _) ->
           not (List.mem k [ "url"; "availability"; "updated_at" ]))
         (fields r))

let observe ?generation root id r =
  ignore (identity id);
  ignore (reference r);
  with_store root (fun (entries, barriers, counter, floor) ->
      let counter, generation =
        match generation with
        | None ->
            if counter >= max_int - 1 then fail ();
            (counter + 1, counter + 1)
        | Some n when n > floor && n <= counter -> (counter, n)
        | _ -> fail ()
      in
      let rs =
        match List.find_opt (fun e -> same id (session e)) entries with
        | None -> []
        | Some e -> refs e
      in
      let same_ref x = reference_key x = reference_key r in
      let previous = List.find_opt same_ref rs in
      let previous_generation =
        match previous with
        | Some x -> ( match get "generation" x with `Int n -> n | _ -> 0)
        | None -> 0
      in
      let created =
        match List.find_opt same_ref rs with
        | None -> get "created_at" r
        | Some x -> get "created_at" x
      in
      let r =
        `Assoc
          (("generation", `Int generation)
          :: ("created_at", created)
          :: List.filter
               (fun (k, _) -> not (List.mem k [ "generation"; "created_at" ]))
               (fields r))
      in
      let r =
        match List.find_opt same_ref barriers with
        | Some b
          when generation
               <= match get "barrier" b with `Int n -> n | _ -> fail () ->
            tombstone r
        | _ -> r
      in
      let rs =
        if previous_generation > generation then rs
        else r :: List.filter (fun x -> not (same_ref x)) rs
      in
      let others = List.filter (fun e -> not (same id (session e))) entries in
      let updated =
        match List.find_opt (fun e -> same id (session e)) entries with
        | Some e -> entry_refs e rs
        | None -> entry id rs
      in
      ( `Assoc [ ("ok", `Bool true) ],
        Some (updated :: others, barriers, counter, floor) ))

let revoke root id connector upstream_id =
  ignore (identity id);
  ignore (text 80 (`String connector));
  ignore (text 256 (`String upstream_id));
  with_store root (fun (entries, barriers, counter, floor) ->
      let same_ref r =
        not (is_note r) && get "connector" r = `String connector
        && get "id" r = `String upstream_id
      in
      let barrier =
        `Assoc
          [
            ("connector", `String connector);
            ("id", `String upstream_id);
            ("barrier", `Int counter);
          ]
      in
      let entries =
        List.map
          (fun e ->
            entry_refs e
              (List.map
                 (fun r -> if same_ref r then tombstone r else r)
                 (refs e)))
          entries
      in
      let barriers = barrier :: List.filter (fun b -> not (same_ref b)) barriers in
      (* Retiring old fences also retires every observation admitted before
         this revoke. Stored tombstones survive, and unrelated links stay visible. *)
      let barriers, floor =
        if List.length barriers > 4096 then ([ barrier ], counter)
        else (barriers, floor)
      in
      (`Assoc [ ("ok", `Bool true) ], Some (entries, barriers, counter, floor)))

let remove root id =
  ignore (identity id);
  with_store root (fun (entries, barriers, counter, floor) ->
      ( `Assoc [ ("ok", `Bool true) ],
        Some
          ( List.filter (fun e -> not (same id (session e))) entries,
            barriers,
            counter,
            floor ) ))

let transfer root before after =
  ignore (identity before);
  ignore (identity after);
  with_store ~require_existing:true root (fun (entries, barriers, counter, floor) ->
      let outcome status moved =
        `Assoc
          [
            ("transferred", `Bool moved);
            ("transfer_status", `String status);
            ("catalogue_present", `Bool true);
          ]
      in
      match List.find_opt (fun e -> same before (session e)) entries with
      | None ->
          let previous =
            List.exists
              (fun e ->
                same after (session e)
                && get "restored_from" e <> `Null
                && same before (get "restored_from" e))
              entries
          in
          ( outcome (if previous then "already-moved" else "source-absent") false,
            None )
      | Some old when refs old = [] -> (outcome "source-empty" false, None)
      | Some old ->
          if
            same before after
            || List.exists (fun e -> same after (session e)) entries
          then fail ();
          ( outcome "moved" true,
            Some
              ( `Assoc
                  (("restored_from", before) :: fields (entry after (refs old)))
                :: List.filter (fun e -> not (same before (session e))) entries,
                barriers,
                counter,
                floor ) ))

let restore_probe root id =
  let empty =
    try
      let value = catalogue root id in
      get "catalogue_present" value = `Bool true
      && get "source_present" value = `Bool true
      && get "references" value = `List []
    with _ -> false
  in
  `Assoc [ ("required", `Bool (not empty)) ]

let restore_transfer root before after =
  let value = transfer root before after in
  let complete =
    get "catalogue_present" value = `Bool true
    &&
    match (get "transfer_status" value, get "transferred" value) with
    | `String "moved", `Bool true
    | `String ("already-moved" | "source-empty"), `Bool false ->
        true
    | _ -> false
  in
  `Assoc [ ("complete", `Bool complete) ]

let notes_authorized root id nonce tool =
  try
    ignore (identity id);
    ignore (text 128 (`String nonce));
    private_stat Unix.S_DIR (Unix.lstat root);
    if Unix.realpath root <> root then fail ();
    let fd =
      open_private
        (Filename.concat root "notes-grants.json")
        [ Unix.O_RDONLY; Unix.O_CLOEXEC ]
    in
    let ch = Unix.in_channel_of_descr fd in
    let v =
      Fun.protect
        ~finally:(fun () -> close_in_noerr ch)
        (fun () ->
          let n = in_channel_length ch in
          if n > 65536 then fail ();
          Yojson.Safe.from_string (really_input_string ch n))
    in
    exact [ "version"; "sessions" ] v;
    if get "version" v <> `Int 1 then fail ();
    let grants = list (get "sessions" v) in
    if List.length grants > 256 then fail ();
    List.iter
      (fun grant ->
        exact [ "name"; "created"; "nonce"; "tools" ] grant;
        ignore (string "name" 256 grant);
        ignore (number (get "created" grant));
        ignore (string "nonce" 128 grant);
        let tools = list (get "tools" grant) in
        if List.length tools > 4 then fail ();
        List.iter
          (function
            | `String
                ("create_note" | "replace_note" | "mint_share" | "revoke_share")
              ->
                ()
            | _ -> fail ())
          tools)
      grants;
    List.exists
      (fun grant ->
        same id grant
        && get "nonce" grant = `String nonce
        && List.mem (`String tool) (list (get "tools" grant)))
      grants
  with _ -> false
