(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Db = Sqlite3

type error = Invalid | Storage | Limit | Revoked
type occurrence = { key : string; text : string }
type display_title = { grant : string; title : string }
type activity = { closed : bool; fingerprint : string; now : float }
type delivery = { id : string; event : occurrence }
(* A watch handle: the watch row and the activation it was read in. A stop
   then a resume starts a new activation, and a handle of an earlier one is
   refused as revoked. *)
type watch = { wid : string; generation : int64 }
type approval = string * int64

type subscription = {
  watch : watch;
  recipient : Mesh_mail_ids.Identity.t;
  binding : string;
  next_poll : float;
}

type t = { db : Db.db; lock : Mutex.t }

exception Failure of error

let check rc = if not (Db.Rc.is_success rc) then raise (Failure Storage)
let text s = Db.Data.TEXT s

let query db sql data =
  let stmt = Db.prepare db sql in
  Fun.protect
    ~finally:(fun () -> ignore (Db.finalize stmt))
    (fun () ->
      check (Db.bind_values stmt data);
      let rec rows acc =
        match Db.step stmt with
        | Db.Rc.ROW -> rows (Db.row_data stmt :: acc)
        | Db.Rc.DONE -> List.rev acc
        | _ -> raise (Failure Storage)
      in
      rows [])

let exec db sql data = ignore (query db sql data)

let protected f =
  match f () with
  | value -> Ok value
  | exception Failure error -> Error error
  | exception
      (Db.Error _ | Db.SqliteError _ | Unix.Unix_error _ | Yojson.Json_error _)
    ->
      Error Storage

let transaction t f =
  protected (fun () ->
      Mutex.protect t.lock (fun () ->
          exec t.db "BEGIN IMMEDIATE" [];
          match
            let result = f t.db in
            exec t.db "COMMIT" [];
            result
          with
          | result -> result
          | exception e ->
              ignore (Db.exec t.db "ROLLBACK");
              raise e))

let ensure_private path =
  let st = Unix.lstat path in
  if st.st_uid <> Unix.geteuid () || st.st_perm land 0o077 <> 0 then
    raise (Failure Storage);
  st.st_kind

let schema_v2 =
  "CREATE TABLE watches (id TEXT PRIMARY KEY, active INTEGER NOT NULL,recipient \
   TEXT NOT NULL, recipient_key TEXT NOT NULL, binding TEXT NOT \
   NULL,notice_consent INTEGER NOT NULL DEFAULT 0);CREATE TABLE events (watch \
   TEXT NOT NULL REFERENCES watches(id),key TEXT NOT NULL, message TEXT NOT \
   NULL, state INTEGER NOT NULL,PRIMARY KEY (watch, key));CREATE TABLE notices \
   (id TEXT PRIMARY KEY, watch TEXT NOT NULL,key TEXT NOT NULL, acknowledged \
   INTEGER NOT NULL DEFAULT 0,wake_claimed INTEGER NOT NULL DEFAULT 0, \
   wake_claimed_until REAL NOT NULL DEFAULT 0, wake_claim_token TEXT NOT NULL \
   DEFAULT '', wake_claim_generation INTEGER NOT NULL DEFAULT 0,FOREIGN KEY \
   (watch, key) REFERENCES events(watch, key));PRAGMA user_version=2"

let migrate_v1 =
  "ALTER TABLE notices ADD COLUMN wake_claimed_until REAL NOT NULL DEFAULT \
   0;ALTER TABLE notices ADD COLUMN wake_claim_token TEXT NOT NULL DEFAULT \
   '';ALTER TABLE notices ADD COLUMN wake_claim_generation INTEGER NOT NULL \
   DEFAULT 0;PRAGMA user_version=2"

(* Version 3: owner decisions per (incarnation, binding). A watch belongs to
   the grant that allowed it; titles are keyed on the grant id, so titles
   stored under the former per-file keys are dropped. State 'revoked' is a
   watch the owner stopped (it can be resumed); [stopped] records what such a
   stop still means for the row (see [asked_after_stop]). *)
let migrate_v2 =
  "CREATE TABLE grants (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, \
   recipient_key TEXT NOT NULL, binding TEXT NOT NULL, state TEXT NOT NULL \
   CHECK (state IN ('pending','granted','refused','revoked')), auto INTEGER \
   NOT NULL DEFAULT 0, created REAL NOT NULL, decided REAL, stopped INTEGER \
   NOT NULL DEFAULT 0, UNIQUE (recipient_key, binding));ALTER TABLE watches \
   ADD COLUMN grant_id \
   TEXT;CREATE TABLE IF NOT EXISTS watch_titles (watch TEXT PRIMARY KEY \
   REFERENCES watches(id), grant_key TEXT NOT NULL, title TEXT NOT \
   NULL);DELETE FROM watch_titles;PRAGMA user_version=3"

(* Version 4: the id of the current request, what the owner decides. It is
   the grant id for the first request of a pair and a new one each time the
   agent asks again after a stop, so that a decision made for an earlier
   request never applies to a later one. And the activation of a grant,
   counted up each time it becomes granted, copied to its watch when the
   watch is activated: a baseline read or a poll started before a stop and a
   resume never commits into the resumed watch. *)
let migrate_v3 =
  "ALTER TABLE grants ADD COLUMN request_id TEXT NOT NULL DEFAULT '';UPDATE \
   grants SET request_id=id;CREATE UNIQUE INDEX grants_request_id ON \
   grants(request_id);ALTER TABLE grants ADD COLUMN activation INTEGER NOT \
   NULL DEFAULT 0;ALTER TABLE watches ADD COLUMN activation INTEGER NOT NULL \
   DEFAULT 0;PRAGMA user_version=4"

(* Version 5: whether the last attempt to record a watch's events went past
   its event history cap, which stopped the watch (see [stop_at_limit_in]). *)
let migrate_v4 =
  "ALTER TABLE watches ADD COLUMN limit_reached INTEGER NOT NULL DEFAULT \
   0;PRAGMA user_version=5"

(* Version 6: an absolute deadline survives restarts. Earlier watches have
   no fingerprint and are immediately eligible for a first observation. *)
let migrate_v5 =
  "ALTER TABLE watches ADD COLUMN fingerprint TEXT NOT NULL DEFAULT '';\
   ALTER TABLE watches ADD COLUMN poll_seconds INTEGER NOT NULL DEFAULT 0;\
   ALTER TABLE watches ADD COLUMN next_poll REAL NOT NULL DEFAULT 0;\
   PRAGMA user_version=6"

(* Named bindings share the same tables. Older readers cannot interpret their
   encoded keys, so require a reader that understands them. *)
let migrate_v6 = "PRAGMA user_version=7"

let migrate_v7 =
  "CREATE TABLE watch_signals (watch TEXT NOT NULL REFERENCES watches(id) ON \
   DELETE CASCADE, stream TEXT NOT NULL, revision INTEGER NOT NULL, snapshot \
   TEXT NOT NULL, PRIMARY KEY (watch, stream));PRAGMA user_version=8"

(* A transferred watch keeps its original id. Readers that still derive the
   id from the current recipient would register a second watch for its grant. *)
let migrate_v8 =
  "CREATE UNIQUE INDEX watches_grant ON watches(grant_id);PRAGMA user_version=9"

(* An omitted-account request pins the resolved account for this URL and
   incarnation, even if the configured default subsequently changes. Every
   historical implicit binding came from an omitted-account request. *)
let migrate_v9 =
  "ALTER TABLE grants ADD COLUMN default_url TEXT;\
   UPDATE grants SET default_url=binding WHERE binding NOT LIKE '@%';\
   CREATE UNIQUE INDEX grants_default_url ON grants(recipient_key,default_url);\
   PRAGMA user_version=10"

let rec migrate db =
  match query db "PRAGMA user_version" [] with
  | [ [| Db.Data.INT 0L |] ] ->
      check (Db.exec db schema_v2);
      migrate db
  | [ [| Db.Data.INT 1L |] ] ->
      check (Db.exec db migrate_v1);
      migrate db
  | [ [| Db.Data.INT 2L |] ] ->
      check (Db.exec db migrate_v2);
      migrate db
  | [ [| Db.Data.INT 3L |] ] ->
      check (Db.exec db migrate_v3);
      migrate db
  | [ [| Db.Data.INT 4L |] ] ->
      check (Db.exec db migrate_v4);
      migrate db
  | [ [| Db.Data.INT 5L |] ] ->
      check (Db.exec db migrate_v5);
      migrate db
  | [ [| Db.Data.INT 6L |] ] ->
      check (Db.exec db migrate_v6);
      migrate db
  | [ [| Db.Data.INT 7L |] ] ->
      check (Db.exec db migrate_v7);
      migrate db
  | [ [| Db.Data.INT 8L |] ] ->
      check (Db.exec db migrate_v8);
      migrate db
  | [ [| Db.Data.INT 9L |] ] ->
      check (Db.exec db migrate_v9);
      migrate db
  | [ [| Db.Data.INT 10L |] ] -> ()
  | _ -> raise (Failure Storage)

let open_store path =
  protected (fun () ->
      let dir = Filename.dirname path in
      Mesh_mail_fs.mkdir_p dir;
      if ensure_private dir <> Unix.S_DIR then raise (Failure Storage);
      (match
         Unix.openfile path
           [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
           0o600
       with
      | fd -> Unix.close fd
      | exception Unix.Unix_error (Unix.EEXIST, _, _) -> ());
      if ensure_private path <> Unix.S_REG then raise (Failure Storage);
      let db = Db.db_open path in
      try
        Db.busy_timeout db 1000;
        check (Db.exec db "PRAGMA foreign_keys=ON");
        check (Db.exec db "BEGIN IMMEDIATE");
        migrate db;
        check
          (Db.exec db
             "CREATE TABLE IF NOT EXISTS watch_titles (watch TEXT PRIMARY KEY \
              REFERENCES watches(id), grant_key TEXT NOT NULL, title TEXT NOT NULL)");
        check (Db.exec db "COMMIT");
        { db; lock = Mutex.create () }
      with e ->
        ignore (Db.db_close db);
        raise e)

let close t = Mutex.protect t.lock (fun () -> ignore (Db.db_close t.db))
let id watch = watch.wid

let digest parts =
  `List parts |> Yojson.Safe.to_string |> Digestif.SHA256.digest_string
  |> Digestif.SHA256.to_hex

let max_watch_count = 128L
let max_event_count = 20000L
let stop_notice_prefix = "mesh/limit-reached/"
let stop_notice_pattern = stop_notice_prefix ^ "*"

let prune_stop_notices db ~watch ~withdrawn =
  exec db "DELETE FROM notices WHERE watch=? AND key GLOB ? AND (acknowledged=1 OR ?)"
    [ text watch; text stop_notice_pattern; Db.Data.INT (if withdrawn then 1L else 0L) ];
  exec db
    "DELETE FROM events WHERE watch=? AND key GLOB ? AND NOT EXISTS \
     (SELECT 1 FROM notices n WHERE n.watch=events.watch AND n.key=events.key)"
    [ text watch; text stop_notice_pattern ]
(* The native wake dispatcher backs off at most 60 seconds. Two intervals keep
   an ambiguous send from being retried immediately, while bounding recovery. *)
let wake_claim_lease_seconds = 120.

let count db sql params =
  match query db sql params with
  | [ [| Db.Data.INT n |] ] -> n
  | _ -> raise (Failure Storage)

let bounded n s = String.length s > 0 && String.length s <= n

let validate_events events =
  if List.length events > Int64.to_int max_event_count then
    raise (Failure Limit);
  if
    List.exists
      (fun e ->
        not
          (bounded 128 e.key
          && not (String.starts_with ~prefix:stop_notice_prefix e.key)
          && String.is_valid_utf_8 e.key
          && bounded 2048 e.text
          && String.is_valid_utf_8 e.text))
      events
  then raise (Failure Invalid)

(* The handle's watch is active, in the activation the handle was read in. *)
let require_active db watch =
  match
    query db "SELECT active,activation FROM watches WHERE id=?" [ text watch.wid ]
  with
  | [ [| Db.Data.INT 1L; Db.Data.INT generation |] ] when generation = watch.generation -> ()
  | _ -> raise (Failure Revoked)

(* [watch] is the row id. *)
let insert_events db watch ~state events =
  validate_events events;
  List.iter
    (fun e ->
      exec db
        "INSERT INTO events(watch,key,message,state) VALUES(?,?,?,?) ON \
         CONFLICT DO NOTHING"
        [ text watch; text e.key; text e.text; Db.Data.INT state ])
    events;
  if
    count db "SELECT count(*) FROM events WHERE watch=? AND key NOT GLOB ?"
      [ text watch; text stop_notice_pattern ]
    > max_event_count
  then raise (Failure Limit)

(* Roll back the entire observation if it crosses the event history cap.
   The enclosing transaction can still record the stop. *)
let within_history_cap db record =
  exec db "SAVEPOINT history" [];
  match record () with
  | () ->
      exec db "RELEASE history" [];
      true
  | exception Failure Limit ->
      exec db "ROLLBACK TO history" [];
      exec db "RELEASE history" [];
      false

let recipient_key (recipient : Mesh_mail_ids.Identity.t) =
  let created = Mesh_mail_ids.Stamp.to_float recipient.created in
  digest
    [
      `String (Mesh_mail_ids.Name.to_string recipient.name);
      `Float (if created = 0. then 0. else created);
      `String recipient.agent;
    ]

(* ------------------------------------------------------------ grants *)

type grant_state = [ `Pending | `Granted | `Refused | `Revoked ]

type grant = {
  grant_id : string;
  incarnation : Mesh_mail_ids.Identity.t;
  request : string;
  state : grant_state;
  automatic : bool;
  requested : float;
  request_id : string;
  activation : int64;
}

type answer = Awaiting_owner of grant | Allowed of grant | Refused

let max_pending_per_recipient = 8L
let max_pending = 64L

(* Granted rows are bounded too: under auto-approve a grant is stored before
   any forge read, and it stays when the baseline read fails. *)
let max_grants_per_recipient = 32L
let max_grants = 128L

let state_text = function
  | `Pending -> "pending"
  | `Granted -> "granted"
  | `Refused -> "refused"
  | `Revoked -> "revoked"

let state_of_text = function
  | "pending" -> `Pending
  | "granted" -> `Granted
  | "refused" -> `Refused
  | "revoked" -> `Revoked
  | _ -> raise (Failure Storage)

(* Request and grant ids are agent mail's consent identifiers. *)
let fresh_id () =
  match Mesh_mail_ids.Hex32.random () with
  | id -> Mesh_mail_ids.Hex32.to_string id
  | exception (Sys_error _ | End_of_file) -> raise (Failure Storage)

let grant_columns = "id,recipient,binding,state,auto,created,request_id,activation"

let grant_of_row = function
  | [|
      Db.Data.TEXT grant_id;
      Db.Data.TEXT recipient;
      Db.Data.TEXT request;
      Db.Data.TEXT state;
      Db.Data.INT auto;
      Db.Data.FLOAT requested;
      Db.Data.TEXT request_id;
      Db.Data.INT activation;
    |] -> (
      match Mesh_mail_ids.Identity.of_json (Yojson.Safe.from_string recipient) with
      | Some incarnation ->
          {
            grant_id;
            incarnation;
            request;
            state = state_of_text state;
            automatic = auto = 1L;
            requested;
            request_id;
            activation;
          }
      | None -> raise (Failure Storage))
  | _ -> raise (Failure Storage)

let grant_where db clause params =
  query db ("SELECT " ^ grant_columns ^ " FROM grants WHERE " ^ clause) params
  |> List.map grant_of_row

let pair_grant db ~recipient_key ~binding =
  match
    grant_where db "recipient_key=? AND binding=?"
      [ text recipient_key; text binding ]
  with
  | [] -> None
  | [ grant ] -> Some grant
  | _ -> raise (Failure Storage)

(* The row with this id while it is in state [from]: what a compare-and-set
   transition starts from. *)
let grant_in db ~id from =
  if not (Mesh_forge_watch_api.valid_grant_id id) then None
  else
    match grant_where db "id=?" [ text id ] with
    | [ grant ] when grant.state = from -> Some grant
    | _ -> None

(* The pending request with this request id. *)
let request_in db ~id =
  if not (Mesh_forge_watch_api.valid_grant_id id) then None
  else
    match grant_where db "request_id=? AND state='pending'" [ text id ] with
    | [ grant ] -> Some grant
    | _ -> None

let pair_granted db ~recipient_key ~binding =
  match pair_grant db ~recipient_key ~binding with
  | Some ({ state = `Granted; _ } as grant) -> Some grant
  | Some _ | None -> None

let finite now = if Float.is_finite now then now else raise (Failure Invalid)

(* The [stopped] column: what a stop of the owner still means for the row.
   [asked_after_stop] marks a pending request made again after the owner
   stopped the watch, which auto-approve never grants; [refused_after_stop]
   marks a stopped row whose request the owner refused, the refusal not yet
   reported to the agent. After reporting it, retain the stopped display
   when the agent asks the owner again. *)
let not_stopped = 0L
let asked_after_stop = 1L
let refused_after_stop = 2L
let reported_stop_refusal = 3L
let asked_after_stop_refusal = 4L

let restart_after_stop mark =
  mark = asked_after_stop || mark = asked_after_stop_refusal

(* Compare-and-set from the state [grant] was read in, the decision time
   recorded; [None] when the row is no longer in that state. [stopped] sets
   the column; omitted, it is kept. Each move to [`Granted] starts a new
   activation. *)
let move ?stopped db (grant : grant) ~state ~automatic ~now =
  let increment = if state = `Granted then 1L else 0L in
  exec db
    "UPDATE grants SET state=?,auto=?,decided=?,stopped=coalesce(?,stopped),\
     activation=activation+? WHERE id=? AND state=?"
    [
      text (state_text state);
      Db.Data.INT (if automatic then 1L else 0L);
      Db.Data.FLOAT now;
      (match stopped with Some mark -> Db.Data.INT mark | None -> Db.Data.NULL);
      Db.Data.INT increment;
      text grant.grant_id;
      text (state_text grant.state);
    ];
  if Db.changes db = 1 then Some { grant with state; automatic; activation = Int64.add grant.activation increment }
  else None

(* Whether the rows of the [rows] states are at their limit: [per_recipient]
   for the recipient, [total] in all. *)
let full db ~recipient_key rows ~per_recipient ~total =
  let rows =
    match rows with
    | `Pending -> "SELECT count(*) FROM grants WHERE state='pending'"
    | `Pending_or_granted ->
        "SELECT count(*) FROM grants WHERE state IN ('pending','granted')"
  in
  count db (rows ^ " AND recipient_key=?") [ text recipient_key ] >= per_recipient
  || count db rows [] >= total

let grants_full db ~recipient_key =
  full db ~recipient_key `Pending_or_granted ~per_recipient:max_grants_per_recipient
    ~total:max_grants

let pending_full db ~recipient_key =
  full db ~recipient_key `Pending ~per_recipient:max_pending_per_recipient
    ~total:max_pending

let stop_mark db (grant : grant) =
  count db "SELECT stopped FROM grants WHERE id=?" [ text grant.grant_id ]

let default_binding_in db ~recipient_key ~url =
  match query db "SELECT binding FROM grants WHERE recipient_key=? AND default_url=?"
          [ text recipient_key; text url ] with
  | [] -> None
  | [ [| Db.Data.TEXT binding |] ] -> Some binding
  | _ -> raise (Failure Storage)

let default_binding t ~recipient ~url =
  transaction t (fun db -> default_binding_in db ~recipient_key:(recipient_key recipient) ~url)

let request_selected t ~recipient ~binding ~default_url ~auto ~auto_pending ~now =
  transaction t (fun db ->
      let now = finite now in
      if not (bounded Mesh_forge_watch_api.binding_limit binding) then raise (Failure Invalid);
      let recipient_key = recipient_key recipient in
      (* The caller checked the chosen credential and policy outside the
         transaction. A competing request may have pinned another account in
         the meantime; retry through the resolver, never grant that account
         using the stale checks. *)
      Option.iter (fun url ->
          if not (bounded 1024 url)
             || Option.map fst (Mesh_forge_watch_api.selection binding) <> Some url
          then raise (Failure Invalid);
          match default_binding_in db ~recipient_key ~url with
          | Some chosen when chosen <> binding -> raise (Failure Storage)
          | _ ->
              exec db "UPDATE grants SET default_url=? WHERE recipient_key=? AND binding=?"
                [ text url; text recipient_key; text binding ]) default_url;
      let grant_auto grant =
        match move db grant ~state:`Granted ~automatic:true ~now with
        | Some grant -> Allowed grant
        | None -> raise (Failure Storage)
      in
      match pair_grant db ~recipient_key ~binding with
      | Some ({ state = `Granted; _ } as grant) -> Allowed grant
      | Some ({ state = `Revoked; _ } as grant)
        when stop_mark db grant = refused_after_stop ->
          (* The owner refused to restart this stopped watch: reported once,
             and the watch stays stopped, so the next request asks the owner
             again. *)
          exec db "UPDATE grants SET stopped=? WHERE id=?"
            [ Db.Data.INT reported_stop_refusal; text grant.grant_id ];
          Refused
      | Some ({ state = `Revoked; _ } as grant) -> (
          (* The owner stopped this watch: asking again is a request for the
             owner, never granted automatically. *)
          if grants_full db ~recipient_key || pending_full db ~recipient_key then
            raise (Failure Limit);
          let stopped =
            if stop_mark db grant = reported_stop_refusal then asked_after_stop_refusal
            else asked_after_stop
          in
          match
            move ~stopped db grant ~state:`Pending ~automatic:false ~now
          with
          | Some grant ->
              (* A new request: listed by its own time, decided by its own id.
                 Asking again while it is pending keeps both. *)
              let request_id = fresh_id () in
              exec db "UPDATE grants SET request_id=?,created=? WHERE id=?"
                [ text request_id; Db.Data.FLOAT now; text grant.grant_id ];
              Awaiting_owner { grant with request_id; requested = now }
          | None -> raise (Failure Storage))
      | Some ({ state = `Refused; _ } as grant) ->
          (* A refusal is reported once; the next request asks again. *)
          exec db "DELETE FROM grants WHERE id=?" [ text grant.grant_id ];
          Refused
      | Some ({ state = `Pending; _ } as grant) ->
          if auto && auto_pending && stop_mark db grant = not_stopped then grant_auto grant
          else Awaiting_owner grant
      | None ->
          let state = if auto then `Granted else `Pending in
          if grants_full db ~recipient_key || ((not auto) && pending_full db ~recipient_key)
          then raise (Failure Limit);
          let grant_id = fresh_id () in
          let grant =
            {
              grant_id;
              incarnation = recipient;
              request = binding;
              state;
              automatic = auto;
              requested = now;
              request_id = grant_id;
              activation = if auto then 1L else 0L;
            }
          in
          exec db
            "INSERT INTO grants(id,recipient,recipient_key,binding,state,auto,\
             created,decided,request_id,activation,default_url) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
            [
              text grant.grant_id;
              text (Yojson.Safe.to_string (Mesh_mail_ids.Identity.to_json recipient));
              text recipient_key;
              text binding;
              text (state_text state);
              Db.Data.INT (if auto then 1L else 0L);
              Db.Data.FLOAT now;
              (if auto then Db.Data.FLOAT now else Db.Data.NULL);
              text grant.request_id;
              Db.Data.INT grant.activation;
              Option.fold ~none:Db.Data.NULL ~some:text default_url;
            ];
          if auto then Allowed grant else Awaiting_owner grant)

let request t ~recipient ~binding ~auto ~now =
  request_selected t ~recipient ~binding ~default_url:None ~auto ~auto_pending:true ~now

let request_configured t ~recipient ~binding ~auto ~now =
  request_selected t ~recipient ~binding ~default_url:None ~auto ~auto_pending:false ~now

let request_default t ~recipient ~url ~binding ~auto ~auto_pending ~now =
  request_selected t ~recipient ~binding ~default_url:(Some url) ~auto ~auto_pending ~now

let granted t ~recipient ~binding =
  transaction t (fun db ->
      pair_granted db ~recipient_key:(recipient_key recipient) ~binding)

let awaiting t ~id = transaction t (fun db -> request_in db ~id)

let decide t ~id ~allow ~now =
  transaction t (fun db ->
      let now = finite now in
      Option.bind (request_in db ~id) (fun grant ->
          if allow then move ~stopped:not_stopped db grant ~state:`Granted ~automatic:false ~now
          else if restart_after_stop (stop_mark db grant) then
            (* A refusal to restart a stopped watch keeps it stopped: a later
               request needs the owner again, whatever auto-approve says. *)
            move ~stopped:refused_after_stop db grant ~state:`Revoked ~automatic:false ~now
          else move ~stopped:not_stopped db grant ~state:`Refused ~automatic:false ~now))

let delete_watch db watch =
  List.iter
    (fun table ->
      exec db (Printf.sprintf "DELETE FROM %s WHERE watch=?" table) [ text watch ])
    [ "notices"; "events"; "watch_titles" ];
  exec db "DELETE FROM watches WHERE id=?" [ text watch ]

let unregister t ~recipient ~url =
  transaction t (fun db ->
      let matches grant =
        Option.map fst (Mesh_forge_watch_api.selection grant.request) = Some url
      in
      let removed =
        grant_where db "recipient_key=? AND state='granted'"
          [ text (recipient_key recipient) ]
        |> List.filter matches
      in
      List.iter (fun grant ->
          let id = grant.grant_id in
          query db "SELECT id FROM watches WHERE grant_id=?" [ text id ]
          |> List.iter (function
              | [| Db.Data.TEXT watch |] -> delete_watch db watch
              | _ -> raise (Failure Storage));
          exec db "DELETE FROM grants WHERE id=?" [ text id ]) removed;
      removed)

let revoke_grant t ~id ~now =
  transaction t (fun db ->
      let now = finite now in
      Option.bind (grant_in db ~id `Granted) (fun grant ->
          let revoked =
            move ~stopped:not_stopped db grant ~state:`Revoked ~automatic:grant.automatic ~now
          in
          exec db "UPDATE watches SET active=0,notice_consent=0 WHERE grant_id=?" [ text id ];
          query db "SELECT id FROM watches WHERE grant_id=?" [ text id ]
          |> List.iter (function
              | [| Db.Data.TEXT watch |] -> prune_stop_notices db ~watch ~withdrawn:true
              | _ -> raise (Failure Storage));
          revoked))

(* A stopped grant whose watch row is still kept: what Session Info offers to
   resume. Once the row was evicted to make room, only a new request of the
   agent can bring the watch back. A watch stopped because its event history
   is full is not resumable either: a resume would reach the same limit at
   once. *)
let stopped_in db ~id =
  Option.bind (grant_in db ~id `Revoked) (fun grant ->
      if
        count db
          "SELECT count(*) FROM watches WHERE grant_id=? AND active=0 AND \
           limit_reached=0"
          [ text id ]
        > 0L
      then Some grant
      else None)

let resumable t ~id = transaction t (fun db -> stopped_in db ~id)

let resume_grant t ~id ~now =
  transaction t (fun db ->
      let now = finite now in
      Option.bind (stopped_in db ~id) (fun grant ->
          if grants_full db ~recipient_key:(recipient_key grant.incarnation) then
            raise (Failure Limit);
          move ~stopped:not_stopped db grant ~state:`Granted ~automatic:false ~now))

let requests t =
  transaction t (fun db ->
      grant_where db "state='pending' ORDER BY created,rowid" [])

let grants t =
  transaction t (fun db ->
      grant_where db "state='granted' ORDER BY created,rowid" [])

let bindings t =
  transaction t (fun db ->
      query db "SELECT binding FROM grants UNION SELECT binding FROM watches" []
      |> List.map (function
          | [| Db.Data.TEXT binding |] -> binding
          | _ -> raise (Failure Storage)))

let revoke_ungranted t =
  transaction t (fun db ->
      exec db
        "UPDATE watches SET active=0 WHERE active=1 AND (grant_id IS NULL OR \
         NOT EXISTS (SELECT 1 FROM grants g WHERE g.id=watches.grant_id AND \
         g.state='granted'))"
        [])

let purge_absent t ~present =
  transaction t (fun db ->
      let absent = List.filter (fun g -> not (present g.incarnation)) in
      let removed = absent (grant_where db "1 ORDER BY rowid" []) in
      List.iter
        (fun g -> exec db "DELETE FROM grants WHERE id=?" [ text g.grant_id ])
        removed;
      query db "SELECT id,recipient FROM watches WHERE active=1 OR notice_consent=1" []
      |> List.iter (function
        | [| Db.Data.TEXT watch; Db.Data.TEXT json |] -> (
            match
              Mesh_mail_ids.Identity.of_json (Yojson.Safe.from_string json)
            with
            | Some recipient when present recipient -> ()
            | Some _ | None ->
                exec db "UPDATE watches SET active=0,notice_consent=0 WHERE id=?" [ text watch ];
                prune_stop_notices db ~watch ~withdrawn:true)
        | _ -> raise (Failure Storage));
      removed)

let transfer_incarnation t ~(old_ : Mesh_mail_ids.Identity.t)
    ~(new_ : Mesh_mail_ids.Identity.t) =
  if old_.agent <> new_.agent then Error Invalid
  else if Mesh_mail_ids.Identity.equal old_ new_ then Ok ()
  else
    transaction t (fun db ->
        let old_key = text (recipient_key old_) in
        let new_key = text (recipient_key new_) in
        if
          count db
            "SELECT count(*) FROM grants a JOIN grants b ON (a.binding=b.binding OR a.default_url=b.default_url) \
             WHERE a.recipient_key=? AND b.recipient_key=?"
            [ old_key; new_key ]
          > 0L
        then raise (Failure Invalid);
        let recipient = text (Yojson.Safe.to_string (Mesh_mail_ids.Identity.to_json new_)) in
        (* The row ids identify existing grants, watches and deliveries. Only
           the recipient and activation change: old in-flight polls and wake
           handles can no longer commit into the transferred watches. *)
        exec db
          "UPDATE grants SET recipient=?,recipient_key=?,activation=activation+1 \
           WHERE recipient_key=?"
          [ recipient; new_key; old_key ];
        if
          count db
            "SELECT count(*) FROM grants WHERE recipient_key=? AND state='pending'"
            [ new_key ]
          > max_pending_per_recipient
          || count db
               "SELECT count(*) FROM grants WHERE recipient_key=? AND state IN ('pending','granted')"
               [ new_key ]
             > max_grants_per_recipient
        then raise (Failure Limit);
        exec db
          "UPDATE watches SET recipient=?,recipient_key=?,activation=activation+1 \
           WHERE recipient_key=?"
          [ recipient; new_key; old_key ])

let has_recipient t recipient =
  transaction t (fun db ->
      let key = text (recipient_key recipient) in
      count db "SELECT count(*) FROM grants WHERE recipient_key=?" [key] > 0L
      || count db
           "SELECT count(*) FROM watches WHERE recipient_key=?"
           [key] > 0L)

(* ------------------------------------------------------------ watches *)

(* A watch belongs to the grant that allowed it: a watch revoked with an
   earlier grant (or before grants existed) never blocks a later one. *)
let watch_key ~recipient_key ~binding ~grant =
  if not (bounded Mesh_forge_watch_api.binding_limit binding) then raise (Failure Invalid);
  digest [ `String recipient_key; `String binding; `String grant ]

(* A restored incarnation keeps the watch's original id, even though its
   recipient key has changed. Only a new watch derives its id. *)
let watch_for_grant db ~recipient_key ~binding ~grant =
  match query db "SELECT id FROM watches WHERE grant_id=?" [ text grant ] with
  | [ [| Db.Data.TEXT watch |] ] -> watch
  | [] -> watch_key ~recipient_key ~binding ~grant
  | _ -> raise (Failure Storage)

(* The watch row of the pair's granted row, with its activation when it is
   active. An inactive one was stopped by the owner, and its grant resumed
   since: the next register reactivates it with a fresh baseline. *)
let existing db watch =
  match query db "SELECT active,activation FROM watches WHERE id=?" [ text watch ] with
  | [ [| Db.Data.INT 1L; Db.Data.INT generation |] ] -> `Active generation
  | [ [| Db.Data.INT 0L; Db.Data.INT _ |] ] -> `Stopped
  | [] -> `Absent
  | _ -> raise (Failure Storage)

(* The granted decision for the pair and its current activation, inside the
   caller's transaction: a pending, refused, revoked or purged pair has no
   watch. *)
let granted_key db ~recipient_key ~binding =
  match
    query db
      "SELECT id,activation FROM grants WHERE recipient_key=? AND binding=? AND \
       state='granted'"
      [ text recipient_key; text binding ]
  with
  | [ [| Db.Data.TEXT grant; Db.Data.INT activation |] ] -> (grant, activation)
  | [] -> raise (Failure Revoked)
  | _ -> raise (Failure Storage)

let find t ~recipient ~binding =
  transaction t (fun db ->
      let recipient_key = recipient_key recipient in
      let grant, activation = granted_key db ~recipient_key ~binding in
      let watch = watch_for_grant db ~recipient_key ~binding ~grant in
      match existing db watch with
      | `Active generation -> `Watching { wid = watch; generation }
      | `Stopped | `Absent -> `Approved (grant, activation))

let save_title db watch = function
  | None -> exec db "DELETE FROM watch_titles WHERE watch=?" [text watch]
  | Some { grant; title } ->
      if not (bounded 1024 title && String.is_valid_utf_8 title && bounded 64 grant)
      then raise (Failure Invalid);
      exec db
        "INSERT INTO watch_titles(watch,grant_key,title) VALUES(?,?,?) ON CONFLICT(watch) \
         DO UPDATE SET grant_key=excluded.grant_key,title=excluded.title"
        [ text watch; text grant; text title ]

(* Rows stay bounded: stopped watches are kept for their history, and can be
   resumed, until the table is full; then the oldest ones go, with their
   events, notices and title, to make room for a new watch. Their grant row
   stays stopped: Session Info no longer offers to resume them, and a new
   request of the agent waits for the owner. *)
let evict_inactive db =
  let excess =
    Int64.sub (count db "SELECT count(*) FROM watches" []) (Int64.pred max_watch_count)
  in
  if excess > 0L then begin
    (* A resumed watch waits, inactive, for its fresh baseline: it keeps its
       history. When no other row can go, the new watch waits too. *)
    let evictable =
      query db
        "SELECT id FROM watches WHERE active=0 AND NOT EXISTS (SELECT 1 FROM \
         grants g WHERE g.id=watches.grant_id AND g.state='granted') AND NOT \
         (limit_reached=1 AND notice_consent=1 AND EXISTS (SELECT 1 FROM \
         notices n WHERE n.watch=watches.id AND n.acknowledged=0)) ORDER BY rowid LIMIT ?"
        [ Db.Data.INT excess ]
    in
    if Int64.of_int (List.length evictable) < excess then raise (Failure Limit);
    evictable
    |> List.iter (function
      | [| Db.Data.TEXT watch |] -> delete_watch db watch
      | _ -> raise (Failure Storage))
  end

let delivery_id watch key = digest [ `String watch; `String key ]

let delivery watch event = { id = delivery_id watch event.key; event }

let limit_notice_text binding =
  let url =
    match Mesh_forge_watch_api.selection binding with
    | Some (url, _) -> url
    | None -> binding
  in
  "Forge watch stopped: event history limit reached for " ^ url

(* The events of [watch] went past the cap: stop it, inside the caller's
   transaction, after the events were rolled back. The watch becomes
   inactive and marked [limit_reached], its grant (granted when the events
   were read) stopped as by the owner, so that a new request of the agent
   waits for the owner. The agent gets one notice saying so, recorded as an
   accepted event of the watch (a key no forge event has), once per
   activation; the notices of the watch, this one and those accepted before
   the stop, stay readable until acknowledged. *)
let stop_at_limit_in db ~watch ~grant ~binding ~activation =
  prune_stop_notices db ~watch ~withdrawn:false;
  exec db "UPDATE watches SET active=0,limit_reached=1,notice_consent=1 WHERE id=?"
    [ text watch ];
  exec db
    "UPDATE grants SET state='revoked',stopped=?,decided=? WHERE id=? AND \
     state='granted'"
    [ Db.Data.INT not_stopped; Db.Data.FLOAT (Unix.gettimeofday ()); text grant ];
  let notice =
    delivery watch
      {
        key = stop_notice_prefix ^ Int64.to_string activation;
        text = limit_notice_text binding;
      }
  in
  exec db
    "INSERT INTO events(watch,key,message,state) VALUES(?,?,?,2) ON CONFLICT \
     DO NOTHING"
    [ text watch; text notice.event.key; text notice.event.text ];
  exec db "INSERT INTO notices(id,watch,key) VALUES(?,?,?) ON CONFLICT DO NOTHING"
    [ text notice.id; text watch; text notice.event.key ]

let due t watch ~now =
  transaction t (fun db ->
      match
        query db
          "SELECT next_poll FROM watches WHERE id=? AND active=1 AND activation=?"
          [ text watch.wid; Db.Data.INT watch.generation ]
      with
      | [ [| Db.Data.FLOAT deadline |] ] -> finite now >= deadline
      | [] -> raise (Failure Revoked)
      | _ -> raise (Failure Storage))

(* Called in the same transaction as the events. A fresh baseline after
   a pause always starts a new schedule, even if the request is unchanged. *)
let schedule db watch ~baseline ~changed activity =
  let fingerprint, seconds, deadline =
    match activity with
    | None -> ("", 0L, 0.)
    | Some { closed; fingerprint; now } ->
        if not (bounded 128 fingerprint) then raise (Failure Invalid);
        let seconds =
          if closed then 3600L
          else if baseline || changed then 60L
          else
            match
              query db "SELECT fingerprint,poll_seconds FROM watches WHERE id=?"
                [ text watch ]
            with
            | [ [| Db.Data.TEXT previous; Db.Data.INT interval |] ] ->
                if previous = fingerprint then min 3600L (Int64.mul 2L interval)
                else 60L
            | _ -> raise (Failure Storage)
        in
        (fingerprint, seconds, finite now +. Int64.to_float seconds)
  in
  exec db
    "UPDATE watches SET fingerprint=?,poll_seconds=?,next_poll=? WHERE id=?"
    [ text fingerprint; Db.Data.INT seconds; Db.Data.FLOAT deadline; text watch ]

module Signals = Mesh_forge_signals
module Signal_ids = Map.Make (String)

let observe_signals db watch ~baseline (signals : Signals.t) =
  if baseline then exec db "DELETE FROM watch_signals WHERE watch=?" [ text watch.wid ];
  let changed = ref false in
  let events = List.concat_map
    (fun (stream, samples) ->
      let label = Signals.name stream in
      let revision, previous =
        match
          query db "SELECT revision,snapshot FROM watch_signals WHERE watch=? AND stream=?"
            [ text watch.wid; text label ]
        with
        | [] -> (0L, None)
        | [ [| Db.Data.INT revision; Db.Data.TEXT snapshot |] ] ->
            let previous =
              match Yojson.Safe.from_string snapshot with
              | `List items ->
                  List.fold_left
                    (fun acc -> function
                      | `List [ `String id; `String value ] -> Signal_ids.add id value acc
                      | _ -> raise (Failure Storage))
                    Signal_ids.empty items
              | _ -> raise (Failure Storage)
              | exception Yojson.Json_error _ -> raise (Failure Storage)
            in
            (revision, Some previous)
        | _ -> raise (Failure Storage)
      in
      if List.length samples > Signals.max_samples then raise (Failure Invalid);
      let current =
        List.fold_left
          (fun acc ({ id; value; _ } : Signals.sample) ->
            if not (bounded 128 id && bounded 1024 value) || Signal_ids.mem id acc
            then raise (Failure Invalid);
            Signal_ids.add id value acc)
          Signal_ids.empty samples
      in
      let next = Int64.succ revision in
      Option.iter
        (fun previous ->
          let different =
            match stream with
            | Signals.Github_workflows ->
                Signal_ids.exists (fun id value -> Signal_ids.find_opt id previous <> Some value) current
            | _ -> not (Signal_ids.equal String.equal current previous)
          in
          if different then changed := true)
        previous;
      let events =
        match previous with
        | None -> []
        | Some previous ->
            List.filter_map
              (fun ({ id; value; message } : Signals.sample) ->
                if Signal_ids.find_opt id previous = Some value then None
                else
                  Option.map
                    (fun text ->
                      let suffix =
                        match stream with
                        | Signals.Github_approvals -> id
                        | Signals.Github_workflows -> id ^ "/" ^ value
                        | _ ->
                            Printf.sprintf "%Ld/%Ld/%s" watch.generation next id
                      in
                      { key = "mesh/signal/" ^ label ^ "/" ^ suffix; text })
                    message)
              samples
      in
      let prior =
        match stream, previous with
        | Signals.Github_workflows, Some previous ->
            (* Workflow runs follow the current head. Keep earlier IDs across
               a force-push back to that head, prioritizing the current read. *)
            Signal_ids.filter (fun id _ -> not (Signal_ids.mem id current)) previous
            |> Signal_ids.bindings
            |> List.rev
            |> List.take (Signals.max_samples - List.length samples)
        | _ -> []
      in
      let snapshot =
        `List
          (List.map (fun (id, value) -> `List [ `String id; `String value ])
             (Signal_ids.bindings current @ prior))
        |> Yojson.Safe.to_string
      in
      let revision = if events = [] then revision else next in
      exec db
        "INSERT INTO watch_signals(watch,stream,revision,snapshot) VALUES(?,?,?,?) \
         ON CONFLICT(watch,stream) DO UPDATE SET revision=excluded.revision,snapshot=excluded.snapshot \
         WHERE revision<>excluded.revision OR snapshot<>excluded.snapshot"
        [ text watch.wid; text label; Db.Data.INT revision; text snapshot ];
      events)
    signals
  in
  (events, !changed)

let register ?activity ?display_title ?approval ?(signals = []) t ~recipient ~binding ~baseline =
  Result.join @@ transaction t (fun db ->
      let recipient_json = Mesh_mail_ids.Identity.to_json recipient in
      let recipient_key = recipient_key recipient in
      let grant, activation = granted_key db ~recipient_key ~binding in
      (* A baseline read for an earlier activation: the owner stopped and
         resumed the watch since, and only the read started by that resume
         may reactivate it. *)
      if Option.fold ~none:false ~some:(fun a -> a <> (grant, activation)) approval then
        raise (Failure Revoked);
      let watch = watch_for_grant db ~recipient_key ~binding ~grant in
      let room () =
        if count db "SELECT count(*) FROM watches WHERE active=1" [] >= max_watch_count
        then raise (Failure Limit)
      in
      (* The baseline, then the title; a baseline past the event cap stops
         the watch, kept inactive so that Session Info shows why, and the
         agent's register answers [Limit]. *)
      let record () =
        let within = within_history_cap db (fun () -> insert_events db watch ~state:3L baseline) in
        if within then (
          ignore (observe_signals db { wid = watch; generation = activation } ~baseline:true signals);
          schedule db watch ~baseline:true ~changed:false activity;
          exec db "UPDATE watches SET limit_reached=0 WHERE id=?" [ text watch ])
        else stop_at_limit_in db ~watch ~grant ~binding ~activation;
        save_title db watch display_title;
        if within then Ok { wid = watch; generation = activation } else Error Limit
      in
      match existing db watch with
      | `Active generation -> Ok { wid = watch; generation }
      | `Stopped ->
          (* Resumed: the baseline read now hides what happened during the
             pause; events recorded before the stop keep their state. *)
          room ();
          exec db "UPDATE watches SET active=1,activation=? WHERE id=?"
            [ Db.Data.INT activation; text watch ];
          record ()
      | `Absent ->
          room ();
          evict_inactive db;
          exec db
            "INSERT INTO watches(id,active,recipient,recipient_key,binding,\
             grant_id,activation) VALUES(?,1,?,?,?,?,?)"
            [
              text watch;
              text (Yojson.Safe.to_string recipient_json);
              text recipient_key;
              text binding;
              text grant;
              Db.Data.INT activation;
            ];
          record ())

(* Poll delivery and receipt reconciliation write to this same mailbox.
   Complete its earlier pending and claimed deliveries before the stop
   notice, in the same commit, using their original IDs. *)
let stop_poll_at_limit db watch =
  require_active db watch;
  match
    query db
      ("SELECT g.id,w.binding FROM watches w JOIN grants g ON g.id=w.grant_id " ^
       "WHERE w.id=? AND g.state='granted' AND g.activation=w.activation")
      [ text watch.wid ]
  with
  | [ [| Db.Data.TEXT grant; Db.Data.TEXT binding |] ] ->
      query db "SELECT key FROM events WHERE watch=? AND state IN (0,1) ORDER BY rowid"
        [ text watch.wid ]
      |> List.iter (function
          | [| Db.Data.TEXT key |] ->
              let notice_id = delivery_id watch.wid key in
              exec db "INSERT INTO notices(id,watch,key) VALUES(?,?,?) ON CONFLICT DO NOTHING"
                [ text notice_id; text watch.wid; text key ]
          | _ -> raise (Failure Storage));
      exec db "UPDATE events SET state=2 WHERE watch=? AND state IN (0,1)" [ text watch.wid ];
      stop_at_limit_in db ~watch:watch.wid ~grant ~binding ~activation:watch.generation
  | _ -> raise (Failure Revoked)

let observe ?activity ?display_title ?(signals = []) t watch events =
  Result.join @@ transaction t (fun db ->
      require_active db watch;
      let within =
        within_history_cap db (fun () ->
            let signal_events, changed = observe_signals db watch ~baseline:false signals in
            insert_events db watch.wid ~state:0L (events @ signal_events);
            schedule db watch.wid ~baseline:false ~changed activity;
            save_title db watch.wid display_title)
      in
      if within then Ok ()
      else (
        stop_poll_at_limit db watch;
        Error Limit))

let stop_at_limit t watch =
  transaction t (fun db -> stop_poll_at_limit db watch)

type display = {
  url : string;
  grant_ref : string;
  auto : bool;
  stopped : bool;
  restart_pending : bool;
  watching : bool;
  limit_reached : bool;
  cached : display_title option;
}

(* The granted rows, whether their watch is active or still waits for a
   baseline read (a first one, or the fresh one of a resumed watch, pending or
   failed): the owner can stop them all. Then the kept stopped watches,
   including those awaiting a new owner decision after a restart refusal. *)
let display_query db ~recipient =
  query db
    "SELECT g.binding,g.id,g.auto,g.state,w.active,w.limit_reached,t.grant_key,t.title \
     FROM grants g \
     LEFT JOIN watches w ON w.grant_id=g.id \
     LEFT JOIN watch_titles t ON t.watch=w.id \
     WHERE g.recipient_key=? AND (g.state='granted' \
     OR (w.active=0 AND (g.state='revoked' OR \
     (g.state='pending' AND g.stopped=?)))) ORDER BY g.binding"
    [ text (recipient_key recipient); Db.Data.INT asked_after_stop_refusal ]
  |> List.map (function
    | [| Db.Data.TEXT url; Db.Data.TEXT grant_ref; Db.Data.INT auto; Db.Data.TEXT state;
         active; limit_reached; title_grant; title |] ->
        let stopped = state <> "granted" in
        let limit_reached = stopped && limit_reached = Db.Data.INT 1L in
        (* a granted row whose watch is missing or inactive: its baseline read
           is running, or failed and waits for the agent's next register *)
        let watching = (not stopped) && active = Db.Data.INT 1L in
        let cached =
          match (title_grant, title) with
          | Db.Data.NULL, Db.Data.NULL -> None
          | Db.Data.TEXT grant, Db.Data.TEXT title -> Some { grant; title }
          | _ -> raise (Failure Storage)
        in
        { url; grant_ref; auto = auto = 1L && not stopped; stopped; watching;
          restart_pending = state = "pending";
          limit_reached; cached }
    | _ -> raise (Failure Storage))

let displays t ~recipient =
  protected (fun () -> Mutex.protect t.lock (fun () -> display_query t.db ~recipient))

let displays_current t ~recipient prepared =
  (* Publication runs without yielding to another fiber. If another transaction
     owns the connection or SQLite is busy, the next refresh can try again. *)
  if not (Mutex.try_lock t.lock) then false
  else
    Fun.protect ~finally:(fun () -> Mutex.unlock t.lock) (fun () ->
      protected (fun () ->
        Db.busy_timeout t.db 0;
        Fun.protect ~finally:(fun () -> Db.busy_timeout t.db 1000)
          (fun () -> display_query t.db ~recipient)) = Ok prepared)

let subscription_rows db where =
  query db
    ("SELECT id,recipient,binding,activation,next_poll FROM watches WHERE " ^ where
   ^ " ORDER BY rowid")
    []
  |> List.map (function
        | [| Db.Data.TEXT wid; Db.Data.TEXT json; Db.Data.TEXT binding;
             Db.Data.INT generation; Db.Data.FLOAT next_poll |] -> (
            match
              Mesh_mail_ids.Identity.of_json (Yojson.Safe.from_string json)
            with
            | Some recipient -> { watch = { wid; generation }; recipient; binding; next_poll }
            | None -> raise (Failure Storage))
        | _ -> raise (Failure Storage))

let subscriptions t = transaction t (fun db -> subscription_rows db "active=1")

let limit_stopped = "active=0 AND limit_reached=1 AND notice_consent=1"

let limit_subscriptions t =
  transaction t (fun db ->
      subscription_rows db
        (limit_stopped
       ^ " AND EXISTS (SELECT 1 FROM notices n WHERE n.watch=watches.id AND \
          n.acknowledged=0)"))

(* A watch whose notices may be read and woken for: active in the
   activation of the handle, or stopped because its event history is full. *)
let require_notifiable db watch =
  match
    query db "SELECT active,limit_reached,activation FROM watches WHERE id=?"
      [ text watch.wid ]
  with
  | [ [| Db.Data.INT active; Db.Data.INT limit; Db.Data.INT generation |] ]
    when generation = watch.generation && (active = 1L || limit = 1L) -> ()
  | _ -> raise (Failure Revoked)

let batch t watch state =
  transaction t (fun db ->
      require_active db watch;
      let watch = watch.wid in
      query db
        "SELECT key,message FROM events WHERE watch=? AND state=? ORDER BY \
         rowid LIMIT 64"
        [ text watch; Db.Data.INT state ]
      |> List.map (function
        | [| Db.Data.TEXT key; Db.Data.TEXT text |] ->
            delivery watch { key; text }
        | _ -> raise (Failure Storage)))

let pending t watch = batch t watch 0L
let claimed t watch = batch t watch 1L

let transition t watch d ~before ~after =
  transaction t (fun db ->
      require_active db watch;
      let watch = watch.wid in
      if (delivery watch d.event).id <> d.id then false
      else (
        exec db
          "UPDATE events SET state=? WHERE watch=? AND key=? AND message=? AND \
           state=?"
          [
            Db.Data.INT after;
            text watch;
            text d.event.key;
            text d.event.text;
            Db.Data.INT before;
          ];
        Db.changes db = 1))

let claim t watch d = transition t watch d ~before:0L ~after:1L

let resolve t watch d = function
  | `Accepted -> transition t watch d ~before:1L ~after:2L
  | `Not_delivered -> transition t watch d ~before:1L ~after:0L

let revoke t watch =
  transaction t (fun db ->
      exec db "UPDATE watches SET active=0 WHERE id=? AND activation=?"
        [ text watch.wid; Db.Data.INT watch.generation ];
      if Db.changes db <> 1 then raise (Failure Revoked))

let accept_notice t watch d =
  transaction t (fun db ->
      require_active db watch;
      let watch = watch.wid in
      if (delivery watch d.event).id <> d.id then false
      else
        let event_key = [ text watch; text d.event.key; text d.event.text ] in
        match
          query db
            "SELECT state FROM events WHERE watch=? AND key=? AND message=?"
            event_key
        with
        | [ [| Db.Data.INT 1L |] ] ->
            exec db "INSERT INTO notices(id,watch,key) VALUES(?,?,?)"
              [ text d.id; text watch; text d.event.key ];
            exec db
              "UPDATE events SET state=2 WHERE watch=? AND key=? AND message=?"
              event_key;
            true
        | [ [| Db.Data.INT 2L |] ] ->
            count db "SELECT count(*) FROM notices WHERE id=?" [ text d.id ]
            = 1L
        | _ -> false)

let decide_notices t watch ~allow =
  transaction t (fun db ->
      require_active db watch;
      let watch = watch.wid in
      exec db "UPDATE watches SET notice_consent=? WHERE id=?"
        [ Db.Data.INT (if allow then 1L else 0L); text watch ])

let filter_bindings = function
  | None -> ("", [])
  | Some [] -> (" AND 0", [])
  | Some bindings ->
      ( " AND w.binding IN ("
        ^ String.concat "," (List.map (fun _ -> "?") bindings)
        ^ ")",
        List.map text bindings )

let notices_with_binding t ~recipient ~bindings =
  transaction t (fun db ->
      let clause, args = filter_bindings (Some bindings) in
      query db
        ("SELECT n.id,e.key,e.message,w.binding FROM notices n JOIN watches w \
          ON w.id=n.watch JOIN events e ON e.watch=n.watch AND e.key=n.key \
          WHERE w.recipient_key=? AND w.active=1 AND w.notice_consent=1 AND \
          n.acknowledged=0" ^ clause ^ " ORDER BY n.rowid LIMIT 64")
        (text (recipient_key recipient) :: args)
      |> List.map (function
        | [|
            Db.Data.TEXT id;
            Db.Data.TEXT key;
            Db.Data.TEXT text;
            Db.Data.TEXT binding;
          |] ->
            (binding, { id; event = { key; text } })
        | _ -> raise (Failure Storage)))

let limit_notices_with_binding t ~recipient =
  transaction t (fun db ->
      query db
        "SELECT n.id,e.key,e.message,w.binding FROM notices n JOIN watches w ON \
         w.id=n.watch JOIN events e ON e.watch=n.watch AND e.key=n.key WHERE \
         w.recipient_key=? AND w.active=0 AND w.limit_reached=1 AND \
         w.notice_consent=1 AND n.acknowledged=0 ORDER BY n.rowid LIMIT 64"
        [ text (recipient_key recipient) ]
      |> List.map (function
        | [| Db.Data.TEXT id; Db.Data.TEXT key; Db.Data.TEXT text; Db.Data.TEXT binding |] ->
            (binding, { id; event = { key; text } })
        | _ -> raise (Failure Storage)))

let limit_notices t ~recipient =
  Result.map (List.map snd) (limit_notices_with_binding t ~recipient)

let notices t ~recipient =
  let ( let* ) = Result.bind in
  let* subs = subscriptions t in
  let bindings =
    List.filter_map
      (fun sub ->
        if Mesh_mail_ids.Identity.equal sub.recipient recipient then
          Some sub.binding
        else None)
      subs
  in
  let* active = notices_with_binding t ~recipient ~bindings in
  let* stopped = limit_notices t ~recipient in
  Ok (List.map snd active @ stopped)

let acknowledge_notice ?bindings t ~recipient ~id =
  transaction t (fun db ->
      let clause, args = filter_bindings bindings in
      let key = text (recipient_key recipient) in
      exec db
        ("UPDATE notices SET acknowledged=1 WHERE id=? AND acknowledged=0 AND \
          (watch IN (SELECT w.id FROM watches w WHERE w.recipient_key=? AND \
          w.active=1 AND w.notice_consent=1" ^ clause ^ ") OR watch IN (SELECT \
          w.id FROM watches w WHERE w.recipient_key=? AND w.active=0 AND \
          w.limit_reached=1 AND w.notice_consent=1))")
        ((text id :: key :: args) @ [ key ]);
      let acknowledged = Db.changes db = 1 in
      if acknowledged then (
        match query db "SELECT watch,key FROM notices WHERE id=? AND key GLOB ?"
          [ text id; text stop_notice_pattern ] with
        | [ [| Db.Data.TEXT watch; Db.Data.TEXT event_key |] ] ->
            exec db "DELETE FROM notices WHERE id=?" [ text id ];
            exec db "DELETE FROM events WHERE watch=? AND key=?" [ text watch; text event_key ]
        | [] -> ()
        | _ -> raise (Failure Storage));
      acknowledged)

let claim_notice_wake t watch ~now =
  if not (Float.is_finite now) then Error Invalid
  else
    transaction t (fun db ->
        require_notifiable db watch;
        let watch = watch.wid in
        let eligible =
          " FROM notices n JOIN watches w ON w.id=n.watch WHERE \
           n.watch=? AND w.notice_consent=1 AND n.acknowledged=0 AND \
           (n.wake_claimed=0 OR n.wake_claimed_until<=?)"
        in
        let args = [ text watch; Db.Data.FLOAT now ] in
        let order = "n.wake_claim_generation,n.wake_claimed_until,n.rowid" in
        let first =
          (* Offer fresh stop notices first, then fresh ordinary notices.
             Within retries, serve the least retried and oldest claims first. *)
          query db
            ("SELECT n.id,n.wake_claim_generation,n.key GLOB ?,n.wake_claim_token" ^ eligible
             ^ " ORDER BY CASE WHEN n.wake_claim_generation=0 THEN n.key NOT GLOB ? ELSE 2 END,"
             ^ order ^ " LIMIT 1")
            (text stop_notice_pattern :: args @ [ text stop_notice_pattern ])
        in
        match first with
        | [] -> None
        | [ [| Db.Data.TEXT first_id; Db.Data.INT generation; Db.Data.INT terminal;
               Db.Data.TEXT prior_token |] ] ->
            let ids =
              (* Stops keep a singleton identity. A retry of a prior
                 reservation can claim only members of that same lease. *)
              if terminal = 1L then [ first_id ]
              else
                query db
                  ("SELECT n.id" ^ eligible ^ " AND n.key NOT GLOB ? AND n.wake_claim_token=? \
                   AND (n.wake_claim_generation=0)=? ORDER BY " ^ order ^ " LIMIT 64")
                  (args @ [ text stop_notice_pattern; text prior_token;
                            Db.Data.INT (if generation = 0L then 1L else 0L) ])
                |> List.map (function
                    | [| Db.Data.TEXT id |] -> id
                    | _ -> raise (Failure Storage))
            in
            let token =
              digest
                [
                  `String watch;
                  `Float now;
                  `Intlit (Int64.to_string generation);
                  `List (List.map (fun id -> `String id) ids);
                ]
            in
            List.iter
              (fun id ->
                exec db
                  "UPDATE notices SET wake_claimed=1,wake_claimed_until=?, \
                   wake_claim_token=?,wake_claim_generation= \
                     wake_claim_generation+1 WHERE id=? AND watch=?"
                  [
                    Db.Data.FLOAT (now +. wake_claim_lease_seconds);
                    text token;
                    text id;
                    text watch;
                  ])
              ids;
            Some (first_id, ids, token)
        | _ -> raise (Failure Storage))

let defer_notice_wake t watch ~token ids =
  transaction t (fun db ->
      require_notifiable db watch;
      let watch = watch.wid in
      List.iter
        (fun id ->
          exec db
            "UPDATE notices SET wake_claimed=0,wake_claimed_until=0, \
             wake_claim_token='' WHERE id=? AND watch=? AND \
             wake_claim_token=?"
            [ text id; text watch; text token ])
        ids)
