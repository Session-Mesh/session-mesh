(* SPDX-License-Identifier: AGPL-3.0-or-later *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech> *)

module Db = Sqlite3

type error = Invalid | Storage | Limit | Revoked
type occurrence = { key : string; text : string }
type display_title = { grant : string; title : string }
type delivery = { id : string; event : occurrence }
type watch = string

type subscription = {
  watch : watch;
  recipient : Mesh_mail_ids.Identity.t;
  binding : string;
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
   stored under the former per-file keys are dropped. *)
let migrate_v2 =
  "CREATE TABLE grants (id TEXT PRIMARY KEY, recipient TEXT NOT NULL, \
   recipient_key TEXT NOT NULL, binding TEXT NOT NULL, state TEXT NOT NULL \
   CHECK (state IN ('pending','granted','refused','revoked')), auto INTEGER \
   NOT NULL DEFAULT 0, created REAL NOT NULL, decided REAL, UNIQUE \
   (recipient_key, binding));ALTER TABLE watches ADD COLUMN grant_id \
   TEXT;CREATE TABLE IF NOT EXISTS watch_titles (watch TEXT PRIMARY KEY \
   REFERENCES watches(id), grant_key TEXT NOT NULL, title TEXT NOT \
   NULL);DELETE FROM watch_titles;PRAGMA user_version=3"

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
  | [ [| Db.Data.INT 3L |] ] -> ()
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
let id watch = watch

let digest parts =
  `List parts |> Yojson.Safe.to_string |> Digestif.SHA256.digest_string
  |> Digestif.SHA256.to_hex

let max_watch_count = 128L
let max_event_count = 20000L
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
          && String.is_valid_utf_8 e.key
          && bounded 2048 e.text
          && String.is_valid_utf_8 e.text))
      events
  then raise (Failure Invalid)

let require_active db watch =
  match query db "SELECT active FROM watches WHERE id=?" [ text watch ] with
  | [ [| Db.Data.INT 1L |] ] -> ()
  | _ -> raise (Failure Revoked)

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
    count db "SELECT count(*) FROM events WHERE watch=?" [ text watch ]
    > max_event_count
  then raise (Failure Limit)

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

let grant_columns = "id,recipient,binding,state,auto,created"

let grant_of_row = function
  | [|
      Db.Data.TEXT grant_id;
      Db.Data.TEXT recipient;
      Db.Data.TEXT request;
      Db.Data.TEXT state;
      Db.Data.INT auto;
      Db.Data.FLOAT requested;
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

let pair_granted db ~recipient_key ~binding =
  match pair_grant db ~recipient_key ~binding with
  | Some ({ state = `Granted; _ } as grant) -> Some grant
  | Some _ | None -> None

let finite now = if Float.is_finite now then now else raise (Failure Invalid)

(* Compare-and-set from the state [grant] was read in, the decision time
   recorded; [None] when the row is no longer in that state. *)
let move db (grant : grant) ~state ~automatic ~now =
  exec db "UPDATE grants SET state=?,auto=?,decided=? WHERE id=? AND state=?"
    [
      text (state_text state);
      Db.Data.INT (if automatic then 1L else 0L);
      Db.Data.FLOAT now;
      text grant.grant_id;
      text (state_text grant.state);
    ];
  if Db.changes db = 1 then Some { grant with state; automatic } else None

let request t ~recipient ~binding ~auto ~now =
  transaction t (fun db ->
      let now = finite now in
      if not (bounded 1024 binding) then raise (Failure Invalid);
      let recipient_key = recipient_key recipient in
      let grant_auto grant =
        match move db grant ~state:`Granted ~automatic:true ~now with
        | Some grant -> Allowed grant
        | None -> raise (Failure Storage)
      in
      match pair_grant db ~recipient_key ~binding with
      | Some ({ state = `Granted; _ } as grant) -> Allowed grant
      | Some { state = `Revoked; _ } -> Refused
      | Some ({ state = `Refused; _ } as grant) ->
          (* A refusal is reported once; the next request asks again. *)
          exec db "DELETE FROM grants WHERE id=?" [ text grant.grant_id ];
          Refused
      | Some ({ state = `Pending; _ } as grant) ->
          if auto then grant_auto grant else Awaiting_owner grant
      | None ->
          let state = if auto then `Granted else `Pending in
          (* rows of the [rows] states: at most [per_recipient] for the
             recipient, [total] in all *)
          let full rows ~per_recipient ~total =
            let rows =
              match rows with
              | `Pending -> "SELECT count(*) FROM grants WHERE state='pending'"
              | `Pending_or_granted ->
                  "SELECT count(*) FROM grants WHERE state IN ('pending','granted')"
            in
            count db (rows ^ " AND recipient_key=?") [ text recipient_key ]
            >= per_recipient
            || count db rows [] >= total
          in
          if
            full `Pending_or_granted ~per_recipient:max_grants_per_recipient
              ~total:max_grants
            || ((not auto)
               && full `Pending ~per_recipient:max_pending_per_recipient
                    ~total:max_pending)
          then raise (Failure Limit);
          let grant =
            {
              grant_id = fresh_id ();
              incarnation = recipient;
              request = binding;
              state;
              automatic = auto;
              requested = now;
            }
          in
          exec db
            "INSERT INTO grants(id,recipient,recipient_key,binding,state,auto,\
             created,decided) VALUES(?,?,?,?,?,?,?,?)"
            [
              text grant.grant_id;
              text (Yojson.Safe.to_string (Mesh_mail_ids.Identity.to_json recipient));
              text recipient_key;
              text binding;
              text (state_text state);
              Db.Data.INT (if auto then 1L else 0L);
              Db.Data.FLOAT now;
              (if auto then Db.Data.FLOAT now else Db.Data.NULL);
            ];
          if auto then Allowed grant else Awaiting_owner grant)

let granted t ~recipient ~binding =
  transaction t (fun db ->
      pair_granted db ~recipient_key:(recipient_key recipient) ~binding)

let awaiting t ~id = transaction t (fun db -> grant_in db ~id `Pending)

let decide t ~id ~allow ~now =
  transaction t (fun db ->
      let now = finite now in
      Option.bind (grant_in db ~id `Pending) (fun grant ->
          let state = if allow then `Granted else `Refused in
          move db grant ~state ~automatic:false ~now))

let revoke_grant t ~id ~now =
  transaction t (fun db ->
      let now = finite now in
      Option.bind (grant_in db ~id `Granted) (fun grant ->
          let revoked = move db grant ~state:`Revoked ~automatic:grant.automatic ~now in
          exec db "UPDATE watches SET active=0 WHERE grant_id=?" [ text id ];
          revoked))

let requests t =
  transaction t (fun db ->
      grant_where db "state='pending' ORDER BY created,rowid" [])

let grants t =
  transaction t (fun db ->
      grant_where db "state='granted' ORDER BY created,rowid" [])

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
      query db "SELECT id,recipient FROM watches WHERE active=1" []
      |> List.iter (function
        | [| Db.Data.TEXT watch; Db.Data.TEXT json |] -> (
            match
              Mesh_mail_ids.Identity.of_json (Yojson.Safe.from_string json)
            with
            | Some recipient when present recipient -> ()
            | Some _ | None ->
                exec db "UPDATE watches SET active=0 WHERE id=?" [ text watch ])
        | _ -> raise (Failure Storage));
      List.filter (fun g -> g.state = `Granted) removed)

(* ------------------------------------------------------------ watches *)

(* A watch belongs to the grant that allowed it: a watch revoked with an
   earlier grant (or before grants existed) never blocks a later one. *)
let watch_key ~recipient_key ~binding ~grant =
  if not (bounded 1024 binding) then raise (Failure Invalid);
  digest [ `String recipient_key; `String binding; `String grant ]

let existing db watch =
  match query db "SELECT active FROM watches WHERE id=?" [ text watch ] with
  | [ [| Db.Data.INT 1L |] ] -> Some watch
  | [] -> None
  | _ -> raise (Failure Revoked)

(* The granted decision for the pair, inside the caller's transaction: a
   pending, refused, revoked or purged pair has no watch. *)
let granted_key db ~recipient_key ~binding =
  match pair_granted db ~recipient_key ~binding with
  | Some grant -> grant.grant_id
  | None -> raise (Failure Revoked)

let find t ~recipient ~binding =
  transaction t (fun db ->
      let recipient_key = recipient_key recipient in
      let grant = granted_key db ~recipient_key ~binding in
      existing db (watch_key ~recipient_key ~binding ~grant))

let save_title db watch = function
  | None -> exec db "DELETE FROM watch_titles WHERE watch=?" [text watch]
  | Some { grant; title } ->
      if not (bounded 1024 title && String.is_valid_utf_8 title && bounded 64 grant)
      then raise (Failure Invalid);
      exec db
        "INSERT INTO watch_titles(watch,grant_key,title) VALUES(?,?,?) ON CONFLICT(watch) \
         DO UPDATE SET grant_key=excluded.grant_key,title=excluded.title"
        [ text watch; text grant; text title ]

(* Rows stay bounded: revoked watches are kept for their history until the
   table is full, then the oldest ones go, with their events, notices and
   title, to make room for a new watch. *)
let evict_inactive db =
  let excess =
    Int64.sub (count db "SELECT count(*) FROM watches" []) (Int64.pred max_watch_count)
  in
  if excess > 0L then
    query db "SELECT id FROM watches WHERE active=0 ORDER BY rowid LIMIT ?"
      [ Db.Data.INT excess ]
    |> List.iter (function
      | [| Db.Data.TEXT watch |] ->
          List.iter
            (fun table ->
              exec db (Printf.sprintf "DELETE FROM %s WHERE watch=?" table) [ text watch ])
            [ "notices"; "events"; "watch_titles" ];
          exec db "DELETE FROM watches WHERE id=?" [ text watch ]
      | _ -> raise (Failure Storage))

let register ?display_title t ~recipient ~binding ~baseline =
  transaction t (fun db ->
      let recipient_json = Mesh_mail_ids.Identity.to_json recipient in
      let recipient_key = recipient_key recipient in
      let grant = granted_key db ~recipient_key ~binding in
      let watch = watch_key ~recipient_key ~binding ~grant in
      (match existing db watch with
      | Some _ -> ()
      | None ->
          if
            count db "SELECT count(*) FROM watches WHERE active=1" []
            >= max_watch_count
          then raise (Failure Limit);
          evict_inactive db;
          exec db
            "INSERT INTO watches(id,active,recipient,recipient_key,binding,\
             grant_id) VALUES(?,1,?,?,?,?)"
            [
              text watch;
              text (Yojson.Safe.to_string recipient_json);
              text recipient_key;
              text binding;
              text grant;
            ];
          insert_events db watch ~state:3L baseline;
          save_title db watch display_title);
      watch)

let observe ?display_title t watch events =
  transaction t (fun db ->
      require_active db watch;
      insert_events db watch ~state:0L events;
      save_title db watch display_title)

type display = {
  url : string;
  grant_ref : string;
  auto : bool;
  cached : display_title option;
}

let display_query db ~recipient =
  query db
    "SELECT w.binding,g.id,g.auto,t.grant_key,t.title FROM watches w \
     JOIN grants g ON g.id=w.grant_id AND g.state='granted' \
     LEFT JOIN watch_titles t ON t.watch=w.id \
     WHERE w.active=1 AND w.recipient_key=? ORDER BY w.binding"
    [ text (recipient_key recipient) ]
  |> List.map (function
    | [| Db.Data.TEXT url; Db.Data.TEXT grant_ref; Db.Data.INT auto; Db.Data.NULL; Db.Data.NULL |] ->
        { url; grant_ref; auto = auto = 1L; cached = None }
    | [| Db.Data.TEXT url; Db.Data.TEXT grant_ref; Db.Data.INT auto;
         Db.Data.TEXT grant; Db.Data.TEXT title |] ->
        { url; grant_ref; auto = auto = 1L; cached = Some { grant; title } }
    | _ -> raise (Failure Storage))

let active_displays t ~recipient =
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

let delivery watch event =
  { id = digest [ `String watch; `String event.key ]; event }

let subscriptions t =
  transaction t (fun db ->
      query db
        "SELECT id,recipient,binding FROM watches WHERE active=1 ORDER BY rowid"
        []
      |> List.map (function
        | [| Db.Data.TEXT watch; Db.Data.TEXT json; Db.Data.TEXT binding |] -> (
            match
              Mesh_mail_ids.Identity.of_json (Yojson.Safe.from_string json)
            with
            | Some recipient -> { watch; recipient; binding }
            | None -> raise (Failure Storage))
        | _ -> raise (Failure Storage)))

let batch t watch state =
  transaction t (fun db ->
      require_active db watch;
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
      exec db "UPDATE watches SET active=0 WHERE id=?" [ text watch ])

let accept_notice t watch d =
  transaction t (fun db ->
      require_active db watch;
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
  notices_with_binding t ~recipient ~bindings |> Result.map (List.map snd)

let acknowledge_notice ?bindings t ~recipient ~id =
  transaction t (fun db ->
      let clause, args = filter_bindings bindings in
      exec db
        ("UPDATE notices SET acknowledged=1 WHERE id=? AND acknowledged=0 AND \
          watch IN (SELECT w.id FROM watches w WHERE w.recipient_key=? AND \
          w.active=1 AND w.notice_consent=1" ^ clause ^ ")")
        (text id :: text (recipient_key recipient) :: args);
      Db.changes db = 1)

let claim_notice_wake t watch ~now =
  if not (Float.is_finite now) then Error Invalid
  else
    transaction t (fun db ->
        require_active db watch;
        match
          query db
            "SELECT n.id,n.wake_claim_generation FROM notices n JOIN \
             watches w ON w.id=n.watch WHERE \
             n.watch=? AND w.notice_consent=1 AND n.acknowledged=0 AND \
             (n.wake_claimed=0 OR n.wake_claimed_until<=?) \
             ORDER BY n.rowid LIMIT 64"
            [ text watch; Db.Data.FLOAT now ]
        with
        | [] -> None
        | first :: _ as rows ->
            let get = function
              | [| Db.Data.TEXT id; Db.Data.INT generation |] -> (id, generation)
              | _ -> raise (Failure Storage)
            in
            let decoded = List.map get rows in
            let ids = List.map fst decoded in
            let first_id, generation = get first in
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
            Some (first_id, ids, token))

let defer_notice_wake t watch ~token ids =
  transaction t (fun db ->
      require_active db watch;
      List.iter
        (fun id ->
          exec db
            "UPDATE notices SET wake_claimed=0,wake_claimed_until=0, \
             wake_claim_token='' WHERE id=? AND watch=? AND \
             wake_claim_token=?"
            [ text id; text watch; text token ])
        ids)
