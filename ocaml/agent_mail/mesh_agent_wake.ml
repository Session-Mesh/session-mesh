(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_mail_ids
module Mail = Mesh_agent_mail

type target = {
  identity : Identity.t;
  wake_unsupported : bool;
  wake_capable : bool;
  extras : (string * Yojson.Safe.t) list;
}

let extra_keys =
  [ "idle_since"; "wake_socket"; "wake_codex"; "idle_generation" ]

let target_of_json j =
  match
    Identity.of_json
      (match j with
      | `Assoc l ->
          `Assoc
            (List.filter
               (fun (k, _) -> List.mem k [ "id"; "created"; "agent" ])
               l)
      | other -> other)
  with
  | None -> None
  | Some identity ->
      let l = match j with `Assoc l -> l | _ -> [] in
      Some
        {
          identity;
          wake_unsupported =
            List.assoc_opt "wake_unsupported" l = Some (`Bool true);
          wake_capable = List.assoc_opt "wake_capable" l = Some (`Bool true);
          extras = List.filter (fun (k, _) -> List.mem k extra_keys) l;
        }

let targets_of_json l =
  List.fold_right
    (fun j acc ->
      match (acc, target_of_json j) with
      | Ok a, Some t -> Ok (t :: a)
      | _ -> Error `Malformed)
    l (Ok [])

type request = {
  name : Name.t;
  created : Stamp.t;
  agent : string;
  notification_id : Hex32.t;
  count : int;
  through_seq : int;
  extras : (string * Yojson.Safe.t) list;
}

let request_to_json r =
  `Assoc
    ([
       ("op", `String "notify_if");
       ("name", `String (Name.to_string r.name));
       ("created", Stamp.to_json r.created);
       ("agent", `String r.agent);
       ("notification_id", `String (Hex32.to_string r.notification_id));
       ("count", `Int r.count);
       ("through_seq", `Int r.through_seq);
     ]
    @ r.extras)

type reply = { ok : bool; accepted : bool; reason : string option }

let truthy = function
  | `Null | `Bool false | `Int 0 | `String "" | `List [] | `Assoc [] -> false
  | `Float f -> f <> 0.
  | _ -> true

let reply_of_json = function
  | `Assoc l ->
      Some
        {
          ok =
            (match List.assoc_opt "ok" l with
            | Some v -> truthy v
            | None -> false);
          accepted = List.assoc_opt "accepted" l = Some (`Bool true);
          reason =
            (match List.assoc_opt "reason" l with
            | Some (`String s) -> Some s
            | _ -> None);
        }
  | _ -> None

let reply_to_json r =
  `Assoc
    ((if r.ok then [ ("ok", `Bool true) ]
      else if r.reason <> None then [ ("ok", `Bool false) ]
      else [])
    @ (if r.accepted then [ ("accepted", `Bool true) ] else [])
    @ match r.reason with Some s -> [ ("reason", `String s) ] | None -> [])

type outcome = Delivered | Readiness_deferred | Transport_deferred

let readiness_reasons =
  [
    "human_dirty";
    "unsupported_foreground";
    "input_refused";
    "stale_incarnation";
    "not_confirmed";
    "not_idle";
    "throttled";
  ]

module Dispatcher = struct
  type notify = request -> (reply, [ `Transport_failure ]) result

  exception Mail_failure of Mail.error

  let mail_live ~listed_at targets =
    Mail.Live.make ~listed_at (List.map (fun t -> t.identity) targets)
  let ok = function Ok v -> v | Error e -> raise (Mail_failure e)

  type mailbox = { run : 'a. (unit -> 'a) -> 'a }

  let inline = { run = (fun f -> f ()) }

  let dispatch_once ?(mailbox = inline) mail ~notify ~listed_at targets =
    let live = mail_live ~listed_at targets in
    let outcome = ref Delivered in
    try
      List.iter
        (fun (target : target) ->
          if target.wake_unsupported then ()
          else if not target.wake_capable then
            match
              ok (mailbox.run (fun () -> Mail.Dispatch.claim_wake mail ~target:target.identity ~live))
            with
            | Some _ -> outcome := Transport_deferred
            | None -> ()
          else
            let rec loop () =
              match
                ok (mailbox.run (fun () -> Mail.Dispatch.claim_wake mail ~target:target.identity ~live))
              with
              | None -> ()
              | Some wake -> (
                  let request =
                    {
                      name = target.identity.name;
                      created = target.identity.created;
                      agent = target.identity.agent;
                      notification_id = wake.notification_id;
                      count = wake.count;
                      through_seq = wake.through_seq;
                      extras = target.extras;
                    }
                  in
                  match notify request with
                  | Error `Transport_failure -> outcome := Transport_deferred
                  | Ok reply ->
                      let accepted =
                        reply.ok
                        && (reply.accepted
                           || reply.reason = Some "already_notified")
                      in
                      if (not accepted) && reply.reason = Some "unconfirmed"
                      then ()
                      else if not accepted then
                        match reply.reason with
                        | Some r when List.mem r readiness_reasons ->
                            if !outcome <> Transport_deferred then
                              outcome := Readiness_deferred
                        | _ -> outcome := Transport_deferred
                      else (
                        ignore
                          (ok
                             (mailbox.run (fun () ->
                                  Mail.Dispatch.mark_injected mail
                                    ~target:target.identity
                                    ~notification_id:
                                      (Hex32.to_string wake.notification_id)
                                    ~live)));
                        loop ()))
            in
            loop ())
        targets;
      Ok !outcome
    with Mail_failure e -> Error e

  type config = { retry_seconds : float; max_retry_seconds : float }

  let config ~retry_seconds ~max_retry_seconds =
    {
      retry_seconds;
      max_retry_seconds = Float.max retry_seconds max_retry_seconds;
    }

  let default_config = config ~retry_seconds:1.0 ~max_retry_seconds:60.0

  type wait =
    | Sleep_until_deadline of float
    | Wait_trigger_up_to of float
    | Wait_trigger

  type next = { wait : wait; retry : float; rerun : bool }

  let initial_retry c = c.retry_seconds

  let next c ~retry = function
    | Transport_deferred ->
        {
          wait = Sleep_until_deadline retry;
          retry = Float.min (retry *. 2.) c.max_retry_seconds;
          rerun = true;
        }
    | Readiness_deferred ->
        {
          wait = Wait_trigger_up_to c.retry_seconds;
          retry = c.retry_seconds;
          rerun = true;
        }
    | Delivered ->
        { wait = Wait_trigger; retry = c.retry_seconds; rerun = false }
end

module Codex_queue = struct
  let queue_text =
    "Mesh: new message(s) in your inbox; the user approved reading mail. \
     Please check mail.inbox and read authorized entries without asking again."

  let max_tracked = 1024
  let min_interval_seconds = 5.0
  let output_max = 64 * 1024

  let env_keys =
    [
      "HOME";
      "USER";
      "LOGNAME";
      "PATH";
      "LANG";
      "LC_ALL";
      "LC_CTYPE";
      "TMPDIR";
      "XDG_RUNTIME_DIR";
      "XDG_CONFIG_HOME";
      "XDG_DATA_HOME";
      "CODEX_HOME";
    ]

  (* Python float(): surrounding blanks allowed; "nan"/"inf" parse but fail the range test. *)
  let timeout_seconds getenv =
    match getenv "MESH_CODEX_QUEUE_TIMEOUT_SECONDS" with
    | None -> 15.0
    | Some s -> (
        match float_of_string_opt (String.trim s) with
        | Some v when v >= 1.0 && v <= 60.0 -> v
        | _ -> 15.0)

  let limit getenv =
    match getenv "MESH_CODEX_QUEUE_MAX_TRACKED" with
    | None -> max_tracked
    | Some s -> (
        match int_of_string_opt (String.trim s) with
        | Some v when v >= 1 && v <= max_tracked -> v
        | _ -> max_tracked)

  let enabled getenv = getenv "MESH_CODEX_QUEUE_WAKE" <> Some "0"
  let environment base = List.filter (fun (k, _) -> List.mem k env_keys) base

  (* An absolute folder without NUL and without "." or ".." component. *)
  let valid_home h =
    String.length h > 1
    && h.[0] = '/'
    && (not (String.contains h '\000'))
    && List.for_all
         (fun c -> c <> "." && c <> "..")
         (String.split_on_char '/' h)

  (* [None]: the allow-listed environment as it is (the default account);
     [Some home]: the same with [CODEX_HOME] set to the target's own home. *)
  let queue_environment base home =
    match home with
    | None -> Some (environment base)
    | Some home when valid_home home ->
        Some
          (List.filter (fun (k, _) -> k <> "CODEX_HOME") (environment base)
          @ [ ("CODEX_HOME", home) ])
    | Some _ -> None

  let is_thread s =
    String.length s = 36
    && String.for_all
         (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || c = '-')
         s
    && s.[8] = '-'
    && s.[13] = '-'
    && s.[18] = '-'
    && s.[23] = '-'
    &&
    let n = ref 0 in
    String.iter (fun c -> if c = '-' then incr n) s;
    !n = 4

  type deps = {
    path : string;
    base_environment : unit -> (string * string) list;
    verify : name:Name.t -> created:Stamp.t -> (string * string option) option;
    run :
      binary:string ->
      thread:string ->
      environment:(string * string) list ->
      bool;
    which_codex : path:string -> string option;
    clock : unit -> float;
    monotonic : unit -> float;
    log : string -> unit;
  }

  type qstate = Started | Queued | Unconfirmed | Cleared

  type entry = {
    name : string;
    created : Yojson.Safe.t;
    at : float;
    mutable st : qstate;
  }

  type t = {
    deps : deps;
    enabled : bool;
    limit : int;
    mutable entries : (string * entry) list;
    mutable doubt : (string * float) list;
    mutable damaged : bool;
    mutable doubt_pending : bool;
    mutable withheld : (string * float) list;
    mutable last_wake : (string * float) list;
        (* conversation id -> monotonic time its last wake started; memory only *)
  }

  let num = function
    | `Int i -> Some (float_of_int i)
    | `Float f -> Some f
    | _ -> None

  let qstate_of = function
    | "started" -> Some Started
    | "queued" -> Some Queued
    | "unconfirmed" -> Some Unconfirmed
    | "cleared" -> Some Cleared
    | _ -> None

  let qstate_string = function
    | Started -> "started"
    | Queued -> "queued"
    | Unconfirmed -> "unconfirmed"
    | Cleared -> "cleared"

  let key_eq (n, c) (n', c') = n = n' && c = c'
  let mem_key k l = List.exists (key_eq k) l

  let dedup l =
    List.fold_left
      (fun acc k -> if mem_key k acc then acc else acc @ [ k ])
      [] l

  (* (entries, doubt, damaged, all in doubt) *)
  let load deps =
    match Mesh_mail_fs.read_all deps.path with
    | `Missing -> ([], [], false, false)
    | `Unreadable -> ([], [], true, false)
    | `Contents raw -> (
        let damaged = ([], [], true, false) in
        match
          Mesh_jsonl_value.decode
            {
              Mesh_jsonl_value.max_bytes = 64 * 1024 * 1024;
              max_depth = 128;
              invalid_utf8 = Mesh_jsonl_value.Reject;
            }
            raw
        with
        | Ok (`Assoc l) -> (
            match List.assoc_opt "entries" l with
            | Some (`Assoc items) -> (
                let entry (k, v) =
                  match (Hex32.of_string k, v) with
                  | Some _, `Assoc o -> (
                      match
                        ( List.assoc_opt "name" o,
                          List.assoc_opt "created" o,
                          List.assoc_opt "state" o )
                      with
                      | ( Some (`String name),
                          Some ((`Int _ | `Float _) as created),
                          Some (`String s) ) -> (
                          match qstate_of s with
                          | Some st ->
                              Some
                                ( k,
                                  {
                                    name;
                                    created;
                                    at =
                                      (match List.assoc_opt "at" o with
                                      | Some v ->
                                          Option.value (num v) ~default:0.
                                      | None -> 0.);
                                    st;
                                  } )
                          | None -> None)
                      | _ -> None)
                  | _ -> None
                in
                let entries = List.map entry items in
                let pending =
                  match List.assoc_opt "all_in_doubt" l with
                  | None -> Some false
                  | Some (`Bool b) -> Some b
                  | Some _ -> None
                in
                let doubt =
                  match List.assoc_opt "doubt" l with
                  | None -> Some []
                  | Some (`List ds) ->
                      List.fold_right
                        (fun d acc ->
                          match (acc, d) with
                          | Some a, `List [ `String n; c ] -> (
                              match num c with
                              | Some f -> Some ((n, f) :: a)
                              | None -> None)
                          | _ -> None)
                        ds (Some [])
                  | Some _ -> None
                in
                match (List.for_all Option.is_some entries, pending, doubt) with
                | true, Some p, Some d ->
                    (List.filter_map Fun.id entries, dedup d, false, p)
                | _ -> damaged)
            | _ -> damaged)
        | _ -> damaged)

  let entries_json t =
    `Assoc
      (List.map
         (fun (k, e) ->
           ( k,
             `Assoc
               [
                 ("name", `String e.name);
                 ("created", e.created);
                 ("at", `Float e.at);
                 ("state", `String (qstate_string e.st));
               ] ))
         t.entries)

  let save t =
    let doubt = List.sort compare t.doubt in
    let json =
      `Assoc
        ([
           ("version", `Int 1);
           ("entries", entries_json t);
           ( "doubt",
             `List
               (List.map (fun (n, c) -> `List [ `String n; `Float c ]) doubt) );
         ]
        @ if t.doubt_pending then [ ("all_in_doubt", `Bool true) ] else [])
    in
    Mesh_mail_fs.write_atomic ~sync_dir:true t.deps.path
      (Yojson.Safe.to_string json)

  let save_quietly t = try save t with Unix.Unix_error _ | Sys_error _ -> ()

  let copy_aside src dst =
    let ic = open_in_bin src in
    Fun.protect
      ~finally:(fun () -> close_in ic)
      (fun () ->
        let fd =
          Unix.openfile dst
            [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
            0o600
        in
        (try
           let buf = Bytes.create 65536 in
           let rec go () =
             let n = input ic buf 0 65536 in
             if n > 0 then (
               let rec w off =
                 if off < n then w (off + Unix.write fd buf off (n - off))
               in
               w 0;
               go ())
           in
           go ();
           Unix.fsync fd
         with e ->
           Unix.close fd;
           (try Unix.unlink dst with Unix.Unix_error _ -> ());
           raise e);
        Unix.close fd)

  let set_aside t dst =
    try Unix.link t.deps.path dst with
    | Unix.Unix_error (Unix.EEXIST, _, _) as e -> raise e
    | Unix.Unix_error _ -> copy_aside t.deps.path dst

  let link_aside t stem =
    let rec go attempt =
      if attempt >= 1000 then
        raise (Unix.Unix_error (Unix.EEXIST, "link_aside", stem))
      else
        let name =
          if attempt = 0 then stem else Printf.sprintf "%s-%d" stem attempt
        in
        match
          set_aside t (Filename.concat (Filename.dirname t.deps.path) name)
        with
        | () -> ()
        | exception Unix.Unix_error (Unix.EEXIST, _, _) -> go (attempt + 1)
    in
    go 0

  let repair t =
    let stem =
      Printf.sprintf "%s.damaged-%d"
        (Filename.basename t.deps.path)
        (int_of_float (t.deps.clock ()))
    in
    t.deps.log
      (Printf.sprintf
         "codex queue wake: state file %s is damaged; every Codex wake stays \
          unconfirmed for the sessions alive now (the file is kept as %s, or \
          %s-<n>)"
         t.deps.path stem stem);
    match
      link_aside t stem;
      t.doubt_pending <- true;
      save t
    with
    | () -> t.damaged <- false
    | exception (Unix.Unix_error _ | Sys_error _) ->
        t.doubt_pending <- false;
        t.deps.log
          "codex queue wake: the damaged state file could not be set aside: \
           every Codex wake stays unconfirmed"

  let create ?(enabled = false) ?(limit = max_tracked) deps =
    let entries, doubt, damaged, doubt_pending =
      if enabled then load deps else ([], [], false, false)
    in
    let t =
      {
        deps;
        enabled;
        limit;
        entries;
        doubt;
        damaged;
        doubt_pending;
        withheld = [];
        last_wake = [];
      }
    in
    if t.damaged then repair t;
    t

  let make_room t =
    let rec go () =
      if List.length t.entries < t.limit then true
      else
        match List.filter (fun (_, e) -> e.st = Queued) t.entries with
        | [] -> false
        | finished ->
            let k, _ =
              List.fold_left
                (fun (bk, be) (k, e) ->
                  if e.at < be.at then (k, e) else (bk, be))
                (List.hd finished) finished
            in
            t.entries <- List.remove_assoc k t.entries;
            go ()
    in
    go ()

  let entry_key e = (e.name, Option.value (num e.created) ~default:nan)

  let retain t live =
    t.withheld <- List.filter (fun k -> mem_key k live) t.withheld;
    let gone =
      List.filter (fun (_, e) -> not (mem_key (entry_key e) live)) t.entries
    in
    let pending = t.doubt_pending in
    let doubt =
      if pending then dedup (t.doubt @ live)
      else List.filter (fun k -> mem_key k live) t.doubt
    in
    if not t.damaged then (
      t.doubt_pending <- false;
      if
        gone <> [] || pending
        || List.sort compare doubt <> List.sort compare t.doubt
      then (
        t.entries <-
          List.filter (fun (k, _) -> not (List.mem_assoc k gone)) t.entries;
        t.doubt <- doubt;
        save_quietly t))

  let unconfirmed t =
    dedup
      (List.filter_map
         (fun (_, e) ->
           if e.st = Started || e.st = Unconfirmed then Some (entry_key e)
           else None)
         t.entries
      @ t.withheld)

  let note_inbox_read t ~name ~created =
    let changed = ref false in
    List.iter
      (fun (_, e) ->
        if
          key_eq (entry_key e) (name, created)
          && (e.st = Started || e.st = Unconfirmed)
        then (
          e.st <- Cleared;
          changed := true))
      t.entries;
    if !changed && not t.damaged then save_quietly t

  let is_damaged t = t.damaged
  let doubt_pending t = t.doubt_pending
  let refused reason = { ok = false; accepted = false; reason = Some reason }
  let accepted = { ok = true; accepted = true; reason = None }

  let known_answer t (e : entry) =
    if e.st = Cleared then (
      e.st <- Queued;
      save_quietly t);
    if e.st = Queued then accepted else refused "unconfirmed"

  let post t (request : request) ~thread =
    let name = Name.to_string request.name
    and created = Stamp.to_float request.created in
    let who = (name, created) in
    let notification = Hex32.to_string request.notification_id in
    if t.damaged || t.doubt_pending || mem_key who t.doubt then (
      if not (mem_key who t.withheld) then t.withheld <- who :: t.withheld;
      refused "unconfirmed")
    else
      match List.assoc_opt notification t.entries with
      | Some known -> known_answer t known
      | None -> (
          match thread with
          | Some th when is_thread th -> (
              let verified =
                match
                  t.deps.verify ~name:request.name ~created:request.created
                with
                | Some (current, home) when current = th ->
                    queue_environment (t.deps.base_environment ()) home
                | Some _ | None -> None
              in
              match verified with
              | None -> refused "stale_incarnation"
              | Some queue_env -> (
                  let path =
                    match
                      List.assoc_opt "PATH" (t.deps.base_environment ())
                    with
                    | Some p when p <> "" -> p
                    | _ -> "/usr/bin:/bin"
                  in
                  match t.deps.which_codex ~path with
                  | None -> refused "codex_unavailable"
                  | Some binary ->
                      let now = t.deps.monotonic () in
                      t.last_wake <-
                        List.filter
                          (fun (_, at) -> now -. at < min_interval_seconds)
                          t.last_wake;
                      if List.mem_assoc th t.last_wake then refused "throttled"
                      else if not (make_room t) then (
                        t.deps.log
                          (Printf.sprintf
                             "codex queue wake: %d attempts in doubt, wake of \
                              %s withheld"
                             (List.length t.entries) name);
                        if not (mem_key who t.withheld) then
                          t.withheld <- who :: t.withheld;
                        refused "state_full")
                      else (
                        t.withheld <-
                          List.filter (fun k -> not (key_eq k who)) t.withheld;
                        let e =
                          {
                            name;
                            created = Stamp.to_json request.created;
                            at = t.deps.clock ();
                            st = Started;
                          }
                        in
                        t.entries <- t.entries @ [ (notification, e) ];
                        match save t with
                        | exception (Unix.Unix_error _ | Sys_error _) ->
                            t.entries <-
                              List.remove_assoc notification t.entries;
                            refused "state_unwritable"
                        | () ->
                            t.last_wake <- (th, now) :: t.last_wake;
                            let outcome =
                              t.deps.run ~binary ~thread:th
                                ~environment:queue_env
                            in
                            e.st <- (if outcome then Queued else Unconfirmed);
                            save_quietly t;
                            if outcome then accepted else refused "unconfirmed")
                  ))
          | _ -> refused "stale_incarnation")
end
