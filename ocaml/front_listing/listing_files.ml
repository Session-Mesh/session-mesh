(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

module R = Respawn_snapshot
module I = Mesh_identity

type json = Yojson.Safe.t

(* The BSD flock(2) that Python's fcntl.flock takes, through the binding
   mesh_worklog links: Unix.lockf is a different lock on Linux. *)
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

(* a conversation holder carried across an agent's stop (Respawn_snapshot.Holder_carry) *)
type hold = { mutable carry : R.Holder_carry.t }

type t = {
  conf_dir : string;
  wall : unit -> float;
  mono : unit -> float;
  log : string -> unit;
  organisation_lock : Mutex.t;  (** organize._lock *)
  snapshot_lock : Mutex.t;  (** respawn._lock *)
  identity_lock : Mutex.t;  (** respawn._identity_thread_lock *)
  mutable listed : R.Listed_memo.t;  (** respawn._LAST_LISTED *)
  mutable carried : hold list;
      (** The carries {!record} keeps ({!R.Holder_carry.retained}); read and
          written under the identity lock only. *)
  integral_created : (string * float, unit) Hashtbl.t;
      (** The incarnations whose [created] the host or the registry file gave
          as an integer: Python keeps that integer, {!Mesh_identity} a float. *)
}

let conf_dir t = t.conf_dir
let path t name = Filename.concat t.conf_dir name

(* ------------------------------------------------------------ files *)

let read_text p =
  match In_channel.with_open_bin p In_channel.input_all with
  | text -> `Text text
  | exception Sys_error _ -> if Sys.file_exists p then `Unreadable else `Missing

let rec mkdir_p dir =
  if not (Sys.file_exists dir) then begin
    mkdir_p (Filename.dirname dir);
    try Unix.mkdir dir 0o777 with Unix.Unix_error (Unix.EEXIST, _, _) -> ()
  end

let random_state = lazy (Random.State.make_self_init ())

let write_all fd text =
  let b = Bytes.unsafe_of_string text in
  let rec go off =
    if off < Bytes.length b then
      go (off + Unix.write fd b off (Bytes.length b - off))
  in
  go 0

(* fsutil.atomic_write: a unique temporary file next to the target, written
   and flushed, mode 0600, renamed over it *)
let atomic_write ?(sync_dir = false) p text =
  let dir = Filename.dirname p in
  mkdir_p dir;
  let tmp =
    Filename.concat dir
      (Printf.sprintf ".%s.%d%06x" (Filename.basename p) (Unix.getpid ())
         (Random.State.bits (Lazy.force random_state) land 0xffffff))
  in
  let fd =
    Unix.openfile tmp
      [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
      0o600
  in
  (try
     Fun.protect
       ~finally:(fun () -> Unix.close fd)
       (fun () ->
         write_all fd text;
         Unix.fsync fd);
     Unix.chmod tmp 0o600;
     Unix.rename tmp p
   with e ->
     (try Unix.unlink tmp with Unix.Unix_error _ -> ());
     raise e);
  if sync_dir then begin
    let dfd = Unix.openfile dir [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
    Fun.protect ~finally:(fun () -> Unix.close dfd) (fun () -> Unix.fsync dfd)
  end

let error_text = function
  | Unix.Unix_error (e, call, _) -> call ^ ": " ^ Unix.error_message e
  | Sys_error s -> s
  | e -> Printexc.to_string e

(* ----------------------------------------------------- organisation *)

module Organisation_store = struct
  type nonrec t = t

  let file t = path t "mesh.json"

  (* organize._locked: the thread lock, then the BSD lock of mesh.json.lock;
     a folder where the lock file cannot be opened reads under the thread
     lock only *)
  let with_lock t f =
    Mutex.protect t.organisation_lock (fun () ->
        match
          mkdir_p t.conf_dir;
          Unix.openfile
            (file t ^ ".lock")
            [ Unix.O_WRONLY; Unix.O_APPEND; Unix.O_CREAT; Unix.O_CLOEXEC ]
            0o666
        with
        | exception (Unix.Unix_error _ | Sys_error _) -> f ()
        | fd ->
            Fun.protect
              ~finally:(fun () -> Unix.close fd)
              (fun () ->
                while not (flock_try fd) do
                  Unix.sleepf 0.005
                done;
                f ()))

  let read t = read_text (file t)

  let set_aside t ~now =
    try
      Unix.rename (file t)
        (Printf.sprintf "%s.corrupt-%d" (file t) (int_of_float now))
    with Unix.Unix_error _ -> ()

  let write t text =
    match atomic_write (file t) text with
    | () -> Ok ()
    | exception (Unix.Unix_error _ as e) -> Error (error_text e)
end

let organisation t ~prune ?read_at live =
  let module C = struct
    let now = t.wall
  end in
  let module O = Organize_core.Make (Organisation_store) (C) in
  O.view t ~prune ?read_at live

(* ------------------------------------------------------- snapshot *)

let snapshot_file t = path t "sessions-snapshot.json"

let snapshot_state t =
  Mutex.protect t.snapshot_lock (fun () ->
      (* respawn._load: an unreadable file is an empty snapshot *)
      match read_text (snapshot_file t) with
      | `Text _ as text -> R.load text
      | `Missing | `Unreadable -> R.load `Missing)

let provisional t = R.provisional (snapshot_state t)

(* respawn.mail_offers: read from the snapshot file, under respawn._lock *)
let mail_offers t ~now =
  Mutex.protect t.snapshot_lock (fun () ->
      R.mail_offers (read_text (snapshot_file t)) ~now)

let watch_offers t ~now =
  Mutex.protect t.snapshot_lock (fun () ->
      R.watch_offers ~intents:(read_text (path t "sessions-ordinary-intents.json")) (read_text (snapshot_file t)) ~now)
let usable cwd = try Sys.is_directory cwd with Sys_error _ -> false
let usable_entry (e : R.entry) = usable e.cwd

(* ------------------------------------------------ identity registry *)

let identity_file t = path t "session-identities.json"

(* an incarnation's [created] as Python wrote it: an integer stays one *)
let created_lock = Mutex.create ()

let note_created t name (created : Yojson.Safe.t) =
  match (name, created) with
  | `String n, `Int i -> Mutex.protect created_lock (fun () -> Hashtbl.replace t.integral_created (n, float_of_int i) ())
  | _ -> ()

let note_registry_text t text =
  match Yojson.Safe.from_string text with
  | `Assoc fields -> (
      match List.assoc_opt "entries" fields with
      | Some (`List entries) ->
          List.iter
            (fun e ->
              match Listing_rows.member "session" e with
              | `Assoc _ as s -> note_created t (Listing_rows.member "name" s) (Listing_rows.member "created" s)
              | _ -> ())
            entries
      | Some _ | None -> ())
  | _ -> ()
  | exception Yojson.Json_error _ -> ()

(* json.dumps({"version": 1, **registry}, indent=1), the integer [created] of
   an incarnation restored *)
let registry_text t registry =
  let restore = function
    | `Assoc fields as session -> (
        match (List.assoc_opt "name" fields, List.assoc_opt "created" fields) with
        | Some (`String n), Some (`Float f) when Float.is_integer f && Mutex.protect created_lock (fun () -> Hashtbl.mem t.integral_created (n, f)) ->
            `Assoc (List.map (fun (k, v) -> if k = "created" then (k, `Int (int_of_float f)) else (k, v)) fields)
        | _ -> session)
    | other -> other
  in
  let json =
    match I.to_json registry with
    | `Assoc fields ->
        `Assoc
          (List.map
             (function
               | "entries", `List entries ->
                   ( "entries",
                     `List
                       (List.map
                          (function
                            | `Assoc e -> `Assoc (List.map (fun (k, v) -> if k = "session" then (k, restore v) else (k, v)) e)
                            | other -> other)
                          entries) )
               | kv -> kv)
             fields)
    | other -> other
  in
  Py_json.dumps ~indent:1 json

(* respawn._identity_locked: the thread lock, then lockf on <file>.lock *)
let with_identity_lock t f =
  Mutex.protect t.identity_lock (fun () ->
      let fd =
        Unix.openfile
          (identity_file t ^ ".lock")
          [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_CLOEXEC ]
          0o600
      in
      Fun.protect
        ~finally:(fun () -> Unix.close fd)
        (fun () ->
          Unix.lockf fd Unix.F_LOCK 0;
          f ()))

(* respawn._read_identities: None (missing) or the registry, whether it may
   be replaced, and whether it was dropped as unreadable *)
let read_identities t : R.Registry_update.read =
  let contents fd (stats : Unix.stats) =
    if stats.st_perm land 0o077 <> 0 || stats.st_size > I.max_bytes then None
    else Some (Mesh_safe_file.read_range fd ~offset:0 ~length:(I.max_bytes + 1))
  in
  match Mesh_safe_file.with_regular (identity_file t) contents with
  | Error Mesh_safe_file.Missing -> R.Registry_update.Missing
  | Ok (Some text) when String.length text <= I.max_bytes ->
      let registry, writable, corrupt =
        if String.is_valid_utf_8 text then (note_registry_text t text; R.Registry_update.decode text)
        else (I.empty, true, true)
      in
      R.Registry_update.Read { registry; writable; dropped = corrupt }
  | Ok _
  | Error
      ( Mesh_safe_file.Not_regular | Mesh_safe_file.Changed
      | Mesh_safe_file.Unreadable _ ) ->
      R.Registry_update.Read
        { registry = I.empty; writable = true; dropped = true }

let identities t =
  match read_identities t with
  | R.Registry_update.Read { registry; _ } -> registry
  | R.Registry_update.Missing ->
      R.migrated_identities (snapshot_state t) ~now:(t.wall ())

(* respawn.update_identities with the snapshot state [before] *)
let update_identities t ~before change =
  match
    with_identity_lock t (fun () ->
        let read = read_identities t in
        match
          R.Registry_update.decide read
            ~migrated:(fun () -> R.migrated_identities before ~now:(t.wall ()))
            change
        with
        | R.Registry_update.Keep r | R.Registry_update.Refuse_newer r -> Some r
        | R.Registry_update.Write { before = r; after } -> (
            match
              atomic_write (identity_file t)
                (registry_text t after)
            with
            | () ->
                (match read with
                | R.Registry_update.Read { dropped = true; _ } ->
                    t.log "respawn: identity registry dropped and replaced"
                | R.Registry_update.Read { dropped = false; _ }
                | R.Registry_update.Missing ->
                    ());
                Some after
            | exception (Unix.Unix_error _ as e) ->
                t.log ("respawn: identity registry not written: " ^ error_text e);
                Some r))
  with
  | result -> result
  | exception (Unix.Unix_error _ as e) ->
      t.log ("respawn: identity registry not updated: " ^ error_text e);
      None

let restorable t =
  let state = snapshot_state t in
  R.public ~usable:usable_entry (identities t) state.lost

let management_lost t ~now = R.management_lost (snapshot_state t) ~now

let record t ~mesh ~host ~seen ~nonces ~order =
  let now = t.wall () in
  let read_at = now -. (t.mono () -. order) in
  let host = match host with Some h -> `String h | None -> `Null in
  List.iter (fun (n, c) -> note_created t n c) seen;
  let recorded =
    Mutex.protect t.snapshot_lock (fun () ->
        let source = read_text (snapshot_file t) in
        if not (R.readable_source source) then (
          t.log "respawn: snapshot unreadable; listing not recorded";
          None)
        else
          let old = R.load source in
          let next = R.record old ~mesh ~seen ~now ~host () in
          let durable =
            R.state_equal old next
            ||
            match atomic_write (snapshot_file t) (Py_json.dumps ~indent:1 (R.state_to_json next)) with
            | () -> true
            | exception (Unix.Unix_error _ as e) ->
                t.log ("respawn: snapshot not written: " ^ error_text e);
                false
          in
          Some (old, next, durable))
  in
  match recorded with
  | None -> ([], false)
  | Some (old, next, durable) ->
  let change ~carried = R.record_change ~carried ~mesh ~nonces ~seen ~after:next ~now ~read_at in
  let listed, _ = change ~carried:[] in
  Mutex.protect t.identity_lock (fun () ->
      t.listed <- R.Listed_memo.keep t.listed ~order ~read_at listed);
  (* the carries are read under the identity lock the change runs under: a carry written before it is kept *)
  let registry =
    match
      update_identities t ~before:old (fun r ->
          let _, change = change ~carried:(List.map (fun h -> h.carry) t.carried) in
          change r)
    with
    | Some r ->
        Mutex.protect t.identity_lock (fun () ->
            t.carried <- List.filter (fun h -> R.Holder_carry.retained r h.carry) t.carried);
        r
    | None -> identities t
  in
  (R.public ~usable:usable_entry registry next.lost, durable)

(* respawn.claim_identity(session, agent, sid, "hook", evidence, fill_only=...) *)
let claim t (c : Front_state.claim) =
  let input =
    {
      R.c_session =
        `Assoc
          [
            ("name", `String c.name);
            ("created", `Float c.created);
            ("nonce", `String c.nonce);
          ];
      c_agent = c.agent;
      c_id = c.sid;
      c_source = "hook";
      c_evidence = c.evidence;
    }
  in
  let recent =
    Mutex.protect t.identity_lock (fun () ->
        R.Listed_memo.recent t.listed ~monotonic_now:(t.mono ()))
  in
  let listed, read_at =
    match recent with Some (l, r) -> (Some l, Some r) | None -> (None, None)
  in
  match
    R.claim_change input ~live:None ~listed ~read_at ~fill_only:c.fill_only
      ~now:(t.wall ())
  with
  | None -> ()
  | Some change ->
      ignore
        (update_identities t ~before:(snapshot_state t) (fun r ->
             fst (change r)))

(* ----------------------------------------------------- management *)

module Ledger_store = struct
  type nonrec t = t

  let file t = path t "management-sessions.json"
  let lock = Mutex.create ()
  let with_lock _ f = Mutex.protect lock f

  let read t =
    match read_text (file t) with
    | `Text s -> Some s
    | `Missing | `Unreadable -> None

  let write t text =
    match atomic_write (file t) text with
    | () -> Ok ()
    | exception (Unix.Unix_error _ as e) -> Error (error_text e)
end

module Ledger = Management_ledger.Make (Ledger_store)

let ledgers : (string * Ledger.t) list ref = ref []
let ledgers_lock = Mutex.create ()

let ledger t =
  Mutex.protect ledgers_lock (fun () ->
      match List.assoc_opt t.conf_dir !ledgers with
      | Some l -> l
      | None ->
          let l = Ledger.create t in
          ledgers := (t.conf_dir, l) :: !ledgers;
          l)

let management t listing ~recovery ~now =
  Management_ledger.projection_to_json
    (Ledger.snapshot (ledger t) listing ~recovery ~now)

(* --------------------------------------------- conversation names *)

let conversation_file t = path t "conversation-names.json"

let observe_names t rows ~listed ~now =
  let sessions =
    List.map
      (fun row ->
        let agent =
          match Listing_rows.member "agent" row with
          | `Assoc _ as a -> a
          | _ -> `Assoc []
        in
        let identity =
          List.filter_map
            (fun k ->
              match Listing_rows.member k agent with
              | `String _ as v -> Some (k, v)
              | _ -> None)
            [ "type"; "session_id"; "identity_source" ]
        in
        `Assoc
          [
            ("name", Listing_rows.member "name" row);
            ("created", Listing_rows.member "created" row);
            ( "label",
              match Listing_rows.member "label" row with
              | `String _ as l -> l
              | _ -> `Null );
            ("agent", `Assoc identity);
          ])
      rows
  in
  let request =
    `Assoc
      ([
         ("version", `Int 1);
         ("op", `String "observe");
         ("sessions", `List sessions);
         ("listed", `Bool listed);
         ("project", `Bool true);
       ]
      @ match now with Some n -> [ ("now", `Float n) ] | None -> [])
  in
  let response =
    match
      Mesh_native_frame.conversation
        ~conf_dir:(Filename.dirname (conversation_file t))
        request
    with
    | Ok response -> response
    | Error message -> failwith message
  in
  let aliases =
    match response with
    | reply when Mesh_native_frame.registry_unreadable reply ->
        t.log
          "conversation names: registry unreadable; observe skipped, file \
           preserved";
        List.map (fun _ -> `List []) rows
    | `Assoc fields
      when List.length fields = 2 && List.mem_assoc "version" fields -> (
        match List.assoc_opt "result" fields with
        | Some (`List groups) -> groups
        | Some _ | None ->
            failwith "invalid mesh-history conversation-name aliases")
    | _ ->
        failwith
          "mesh-history conversation-name operation failed or helper is \
           incompatible"
  in
  if
    List.length aliases <> List.length rows
    || List.exists (function `List _ -> false | _ -> true) aliases
  then failwith "invalid mesh-history conversation-name aliases";
  List.map2
    (fun row group ->
      match row with
      | `Assoc fields ->
          `Assoc (List.remove_assoc "aliases" fields @ [ ("aliases", group) ])
      | other -> other)
    rows aliases

let create ~conf_dir ~wall ~mono ~log =
  {
    conf_dir;
    wall;
    mono;
    log;
    organisation_lock = Process_locks.organize;
    snapshot_lock = Process_locks.respawn;
    identity_lock = Process_locks.identity;
    listed = R.Listed_memo.empty;
    carried = [];
    integral_created = Hashtbl.create 16;
  }

(* ------------------------------------------------- launch claims *)

(* respawn.update_identities(change, required=True): a result not written
   (a newer version holds the file, the write or the lock failed) is an error,
   the text of Python's OSError *)
let update_identities_required t change =
  match
    with_identity_lock t (fun () ->
        let read = read_identities t in
        match
          R.Registry_update.decide read
            ~migrated:(fun () -> R.migrated_identities (snapshot_state t) ~now:(t.wall ()))
            change
        with
        | R.Registry_update.Keep r -> Ok r
        | R.Registry_update.Refuse_newer _ ->
            Error "identity registry of a newer version: not replaced"
        | R.Registry_update.Write { after; _ } -> (
            match atomic_write ~sync_dir:true (identity_file t) (registry_text t after) with
            | () ->
                (match read with
                | R.Registry_update.Read { dropped = true; _ } ->
                    t.log "respawn: identity registry dropped and replaced"
                | R.Registry_update.Read { dropped = false; _ } | R.Registry_update.Missing -> ());
                Ok after
            | exception (Eio.Cancel.Cancelled _ as c) -> raise c
            | exception e ->
                t.log ("respawn: identity registry not written: " ^ error_text e);
                Error (error_text e)))
  with
  | result -> result
  | exception (Eio.Cancel.Cancelled _ as c) -> raise c
  (* any failure, not only an OSError: the claim is not durable, so the launch is refused (409) *)
  | exception e -> Error (error_text e)

let incarnations live = List.filter_map I.incarnation_of_json live

(* respawn.claim_identity(session, agent, sid, "chosen", evidence, live=live, required=True) *)
let claim_launch t ~session ~agent ~sid ~evidence ~live =
  let live = incarnations live in
  let input = { R.c_session = session; c_agent = agent; c_id = sid; c_source = "chosen"; c_evidence = evidence } in
  match
    R.claim_change input ~live:(Some live) ~listed:(Some live) ~read_at:None ~fill_only:false
      ~now:(t.wall ())
  with
  | None -> Ok None
  | Some change ->
      let held = ref false in
      Result.map
        (fun after -> R.claim_outcome input ~held:!held after)
        (update_identities_required t (fun r ->
             let r', h = change r in
             if h then held := true;
             r'))

(* respawn.forget_identity: an update that is not required (a failed write is logged) *)
let forget_identity t ~session =
  match I.incarnation_of_json session with
  | None -> Ok ()
  | Some inc -> (
      match
        update_identities t ~before:(snapshot_state t) (fun r ->
            { r with I.entries = List.filter (fun (e : I.entry) -> not (I.same_incarnation e.session inc)) r.I.entries })
      with
      | Some _ -> Ok ()
      | None -> Error "identity registry not updated")

(* ------------------------------------------- holder across a stop *)

(* Respawn_snapshot.Holder_carry.carry, written as a launch claim is (required): the carry is retained
   by every record that follows until it is settled and its entry pruned *)
let hold_across_stop t ~stopped ~created =
  match I.incarnation_of_json stopped with
  | None -> Ok None
  | Some stopped -> (
      let added = ref None and full = ref false in
      match
        update_identities_required t (fun r ->
            match R.Holder_carry.carry r ~stopped ~created ~now:(t.wall ()) with
            | Ok (r', carry) ->
                (* under the identity lock: no record can read the carries between the write and this *)
                (match carry with
                | Some c ->
                    let h = { carry = c } in
                    added := Some h;
                    t.carried <- h :: t.carried
                | None -> added := None);
                r'
            | Error R.Holder_carry.Registry_full ->
                full := true;
                r)
      with
      | _ when !full -> Error "identity registry full: holder not carried"
      | Ok _ -> Ok !added
      | Error e ->
          (* not durable: the carry is not kept, the caller starts nothing *)
          Option.iter
            (fun h -> Mutex.protect t.identity_lock (fun () -> t.carried <- List.filter (fun h' -> h' != h) t.carried))
            !added;
          Error e)

let release_hold t h =
  Mutex.protect t.identity_lock (fun () -> t.carried <- List.filter (fun h' -> h' != h) t.carried);
  match update_identities t ~before:(snapshot_state t) (fun r -> R.Holder_carry.release r h.carry) with
  | Some _ -> ()
  | None -> t.log "respawn: carried conversation holder not released"

let keep_hold t h = Mutex.protect t.identity_lock (fun () -> h.carry <- R.Holder_carry.settled h.carry)
