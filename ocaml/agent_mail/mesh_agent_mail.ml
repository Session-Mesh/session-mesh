(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_mail_ids
open Mesh_mail_fs

let max_messages = 256
let max_inbox = 32
let max_owner_mailbox = 64
let max_wake_batches = 256
let max_consent_requests = 256
let max_always_policies = 256

type error =
  | Invalid_request of string
  | Not_live
  | Not_found
  | Full
  | Storage of string
  | Consent_pending of consent_request
  | Not_claimed

and consent_state = Pending | Granted

and consent_request = {
  id : Hex32.t;
  message_id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  created : Stamp.t;
  state : consent_state;
}

let error_message = function
  | Invalid_request m -> m
  | Not_live -> "Not live"
  | Not_found -> "Not found"
  | Full -> "Mailbox full"
  | Storage m -> m
  | Consent_pending _ -> "Owner authorization required"
  | Not_claimed -> "Notification not claimed"

type policy = {
  id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  created : Stamp.t;
}

type wake_state = Wake_pending | Wake_claimed | Wake_injected

type wake = {
  notification_id : Hex32.t;
  target : Identity.t;
  state : wake_state;
  seqs : int list;
  from_seq : int;
  through_seq : int;
  count : int;
}

type message = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  target : Identity.t;
  kind : kind;
  text : Text.t;
  created : Stamp.t;
  seq : int;
}

type message_view = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  kind : kind;
  text : Text.t;
  created : Stamp.t;
  seq : int;
}

type receipt = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  target : Identity.t;
  kind : kind;
  created : Stamp.t;
  seq : int;
}

type authorization = Always | Once | Awaiting_owner | Undecided

type inbox_entry = {
  id : Hex32.t;
  conversation_id : Hex32.t;
  source : Identity.t;
  kind : kind;
  created : Stamp.t;
  seq : int;
  authorization : authorization;
}

type env = {
  file : string;
  now : unit -> float;
  token : unit -> Hex32.t;
  offers : unit -> Identity.t list option;
}

let default_token () =
  let ic = open_in_bin "/dev/urandom" in
  let raw =
    Fun.protect
      ~finally:(fun () -> close_in ic)
      (fun () -> really_input_string ic 16)
  in
  let hex =
    String.concat ""
      (List.map
         (fun c -> Printf.sprintf "%02x" (Char.code c))
         (List.of_seq (String.to_seq raw)))
  in
  match Hex32.of_string hex with Some h -> h | None -> assert false

type t = { env : env; mutex : Mutex.t; mutable pruning_held : bool }

let create env = { env; mutex = Mutex.create (); pruning_held = false }

exception Fail of error

let fail e = raise (Fail e)
let ( let* ) = Option.bind
let identity_eq = Identity.equal

(* The state of the file; loaded afresh by every operation. *)
type state = {
  mutable next_seq : int;
  mutable messages : message list;
  mutable wakes : wake list;
  mutable consents : consent_request list;
  mutable policies : policy list;
}

let empty_state () =
  { next_seq = 1; messages = []; wakes = []; consents = []; policies = [] }

module Live = struct
  type t = { identities : Identity.t list; listed_at : float }

  let make ~listed_at identities = { identities; listed_at }

  let of_json_list ~listed_at l =
    make ~listed_at (List.filter_map Identity.of_json l)

  let identities t = t.identities
  let listed_at t = t.listed_at
end

(* ---- JSON of the file ---- *)

let hex_json h = `String (Hex32.to_string h)

let message_json (m : message) =
  `Assoc
    [
      ("id", hex_json m.id);
      ("conversation_id", hex_json m.conversation_id);
      ("source", Identity.to_json m.source);
      ("target", Identity.to_json m.target);
      ("kind", `String (kind_to_string m.kind));
      ("text", `String (Text.to_string m.text));
      ("created", Stamp.to_json m.created);
      ("seq", `Int m.seq);
    ]

let wake_state_string = function
  | Wake_pending -> "pending"
  | Wake_claimed -> "claimed"
  | Wake_injected -> "injected"

let wake_json (w : wake) =
  `Assoc
    [
      ("notification_id", hex_json w.notification_id);
      ("target", Identity.to_json w.target);
      ("state", `String (wake_state_string w.state));
      ("seqs", `List (List.map (fun s -> `Int s) w.seqs));
      ("from_seq", `Int w.from_seq);
      ("through_seq", `Int w.through_seq);
      ("count", `Int w.count);
    ]

let consent_state_string = function
  | Pending -> "pending"
  | Granted -> "granted"

let consent_json (c : consent_request) =
  `Assoc
    [
      ("id", hex_json c.id);
      ("message_id", hex_json c.message_id);
      ("source", Identity.to_json c.source);
      ("target", Identity.to_json c.target);
      ("created", Stamp.to_json c.created);
      ("state", `String (consent_state_string c.state));
    ]

let policy_json (p : policy) =
  `Assoc
    [
      ("id", hex_json p.id);
      ("source", Identity.to_json p.source);
      ("target", Identity.to_json p.target);
      ("created", Stamp.to_json p.created);
    ]

let state_json st =
  `Assoc
    [
      ("version", `Int 4);
      ("next_seq", `Int st.next_seq);
      ("messages", `List (List.map message_json st.messages));
      ("wakes", `List (List.map wake_json st.wakes));
      ("consent_requests", `List (List.map consent_json st.consents));
      ("always_policies", `List (List.map policy_json st.policies));
    ]

let keys_are l expected =
  List.sort compare (List.map fst l) = List.sort compare expected

let str_hex = function `String s -> Hex32.of_string s | _ -> None
let int_of = function `Int i -> Some i | _ -> None

let message_of_assoc l : message option =
  if
    not
      (keys_are l
         [
           "id";
           "conversation_id";
           "source";
           "target";
           "kind";
           "text";
           "created";
           "seq";
         ])
  then None
  else
    let g k = List.assoc k l in
    let* id = str_hex (g "id") in
    let* conversation_id = str_hex (g "conversation_id") in
    let* source = Identity.of_json (g "source") in
    let* target = Identity.of_json (g "target") in
    let* kind =
      match g "kind" with `String s -> kind_of_string s | _ -> None
    in
    let* text =
      match g "text" with `String s -> Text.of_string s | _ -> None
    in
    let* created = Stamp.of_json (g "created") in
    let* seq = match g "seq" with `Int s when s > 0 -> Some s | _ -> None in
    Some { id; conversation_id; source; target; kind; text; created; seq }

let wake_of_json ~legacy j : wake option =
  match j with
  | `Assoc l ->
      let required =
        [
          "notification_id";
          "target";
          "from_seq";
          "through_seq";
          "count";
          "state";
        ]
      in
      if not (keys_are l (if legacy then required else "seqs" :: required)) then
        None
      else
        let g k = List.assoc k l in
        let* notification_id = str_hex (g "notification_id") in
        let* target = Identity.of_json (g "target") in
        let* from_seq = int_of (g "from_seq") in
        let* through_seq = int_of (g "through_seq") in
        let* count = int_of (g "count") in
        let* state =
          match g "state" with
          | `String "pending" -> Some Wake_pending
          | `String "claimed" -> Some Wake_claimed
          | `String "injected" -> Some Wake_injected
          | _ -> None
        in
        if
          not
            (0 < from_seq && from_seq <= through_seq && 0 < count
            && count <= if legacy then max_messages else max_inbox)
        then None
        else if legacy then
          Some
            {
              notification_id;
              target;
              state;
              seqs = [];
              from_seq;
              through_seq;
              count;
            }
        else
          let* seqs =
            match g "seqs" with
            | `List xs ->
                List.fold_right
                  (fun x acc ->
                    let* a = acc in
                    let* i = int_of x in
                    Some (i :: a))
                  xs (Some [])
            | _ -> None
          in
          let n = List.length seqs in
          if n > max_inbox then None
          else if seqs = [] then
            if state <> Wake_injected then None
            else
              Some
                {
                  notification_id;
                  target;
                  state;
                  seqs;
                  from_seq;
                  through_seq;
                  count;
                }
          else if
            seqs <> List.sort_uniq compare seqs
            || n <> count
            || List.hd seqs <> from_seq
            || List.nth seqs (n - 1) <> through_seq
          then None
          else
            Some
              {
                notification_id;
                target;
                state;
                seqs;
                from_seq;
                through_seq;
                count;
              }
  | _ -> None

let consent_of_json j : consent_request option =
  match j with
  | `Assoc l
    when keys_are l
           [ "id"; "message_id"; "source"; "target"; "created"; "state" ] ->
      let g k = List.assoc k l in
      let* id = str_hex (g "id") in
      let* message_id = str_hex (g "message_id") in
      let* source = Identity.of_json (g "source") in
      let* target = Identity.of_json (g "target") in
      let* created = Stamp.of_json (g "created") in
      let* state =
        match g "state" with
        | `String "pending" -> Some Pending
        | `String "granted" -> Some Granted
        | _ -> None
      in
      Some { id; message_id; source; target; created; state }
  | _ -> None

let policy_of_json j : policy option =
  match j with
  | `Assoc l when keys_are l [ "id"; "source"; "target"; "created" ] ->
      let g k = List.assoc k l in
      let* id = str_hex (g "id") in
      let* source = Identity.of_json (g "source") in
      let* target = Identity.of_json (g "target") in
      let* created = Stamp.of_json (g "created") in
      Some { id; source; target; created }
  | _ -> None

(* ---- files and locks ---- *)

(* The BSD flock(2) that Python's fcntl.flock takes, through the binding mesh_worklog links:
   Unix.lockf is a different lock on Linux and would not exclude the Python writer. *)
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

let locked t f =
  Mutex.lock t.mutex;
  Fun.protect
    ~finally:(fun () -> Mutex.unlock t.mutex)
    (fun () ->
      let storage () = fail (Storage "Agent message storage unavailable") in
      let fd =
        try
          mkdir_p (Filename.dirname t.env.file);
          Unix.openfile (t.env.file ^ ".lock")
            [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_APPEND; Unix.O_CLOEXEC ]
            0o600
        with Unix.Unix_error _ | Sys_error _ -> storage ()
      in
      (try
         while not (flock_try fd) do
           Unix.sleepf 0.005
         done
       with Unix.Unix_error _ ->
         Unix.close fd;
         storage ());
      (* closing the descriptor releases the flock *)
      Fun.protect ~finally:(fun () -> Unix.close fd) f)

let save t st =
  try write_atomic t.env.file (Yojson.Safe.to_string (state_json st))
  with Unix.Unix_error _ | Sys_error _ ->
    fail (Storage "Could not save agent messages")

let corrupt t =
  let ns = Int64.of_float (Unix.gettimeofday () *. 1e9) in
  (try Unix.rename t.env.file (Printf.sprintf "%s.corrupt-%Ld" t.env.file ns)
   with Unix.Unix_error _ ->
     fail (Storage "Agent messages corrupted, cannot save"));
  empty_state ()

(* ---- helpers on the state ---- *)

let same_pair ~(s1 : Identity.t) ~(t1 : Identity.t) ~(s2 : Identity.t)
    ~(t2 : Identity.t) =
  identity_eq s1 s2 && identity_eq t1 t2

let has_policy st (m : message) =
  List.exists
    (fun (p : policy) ->
      same_pair ~s1:p.source ~t1:p.target ~s2:m.source ~t2:m.target)
    st.policies

let set_members (w : wake) members =
  let members = List.sort compare members in
  {
    w with
    seqs = members;
    from_seq = List.hd members;
    through_seq = List.nth members (List.length members - 1);
    count = List.length members;
  }

let request_consent t st (m : message) now =
  if List.length st.consents >= max_consent_requests then fail Full;
  let r : consent_request =
    {
      id = t.env.token ();
      message_id = m.id;
      source = m.source;
      target = m.target;
      created = now;
      state = Pending;
    }
  in
  st.consents <- st.consents @ [ r ];
  r

let rec chunks n = function
  | [] -> []
  | l ->
      let rec take k acc = function
        | x :: tl when k > 0 -> take (k - 1) (x :: acc) tl
        | rest -> (List.rev acc, rest)
      in
      let a, b = take n [] l in
      a :: chunks n b

let upgrade_delivery t st ~suppressed =
  let requests = st.consents in
  let request_of (m : message) =
    List.find_opt
      (fun (r : consent_request) -> Hex32.equal r.message_id m.id)
      (List.rev requests)
  in
  let allowed = Hashtbl.create 16 in
  List.iter
    (fun (m : message) ->
      match request_of m with
      | _ when has_policy st m -> Hashtbl.replace allowed m.seq ()
      | Some { state = Granted; _ } -> Hashtbl.replace allowed m.seq ()
      | None -> ignore (request_consent t st m m.created)
      | Some _ -> ())
    st.messages;
  let in_range (w : wake) (m : message) =
    identity_eq m.target w.target
    && w.from_seq <= m.seq && m.seq <= w.through_seq
  in
  let handled =
    List.filter
      (fun (w : wake) -> List.exists (Hex32.equal w.notification_id) suppressed)
      st.wakes
  in
  List.iter
    (fun (m : message) ->
      if List.exists (fun w -> in_range w m) handled then
        Hashtbl.remove allowed m.seq)
    st.messages;
  let ids = ref (List.map (fun (w : wake) -> w.notification_id) st.wakes) in
  let retained = ref [] in
  List.iter
    (fun (w : wake) ->
      let seqs =
        List.filter_map
          (fun (m : message) ->
            if Hashtbl.mem allowed m.seq && in_range w m then Some m.seq
            else None)
          st.messages
      in
      if w.state = Wake_injected || (w.state = Wake_claimed && seqs = []) then
        retained :=
          {
            w with
            state = Wake_injected;
            seqs = [];
            count = min w.count max_inbox;
          }
          :: !retained
      else if seqs <> [] then (
        List.iter (Hashtbl.remove allowed) seqs;
        let batches = chunks max_inbox seqs in
        if w.state = Wake_claimed && List.length batches > 1 then
          fail (Storage "Oversized claimed legacy wake needs explicit recovery");
        List.iteri
          (fun index members ->
            let batch =
              if index = 0 then w
              else
                let rec fresh n =
                  if n = 0 then
                    fail (Storage "Could not allocate a unique migration wake")
                  else
                    let id = t.env.token () in
                    if List.exists (Hex32.equal id) !ids then fresh (n - 1)
                    else (
                      ids := id :: !ids;
                      id)
                in
                { w with notification_id = fresh 16; state = Wake_pending }
            in
            retained := set_members batch members :: !retained)
          batches)
      else ())
    st.wakes;
  if List.length !retained > max_wake_batches then
    fail (Storage "Too many legacy wake batches to migrate");
  st.wakes <- List.rev !retained;
  save t st;
  st

(* ---- loading, with the legacy versions ---- *)

let set_key l k v =
  if List.mem_assoc k l then
    List.map (fun (k', v') -> if k' = k then (k, v) else (k', v')) l
  else l @ [ (k, v) ]

let rec json_equal a b =
  match (a, b) with
  | `Int x, `Float y | `Float y, `Int x -> float_of_int x = y
  | `Int x, `Int y -> x = y
  | `Float x, `Float y -> x = y
  | `String x, `String y -> x = y
  | `Bool x, `Bool y -> x = y
  | `Null, `Null -> true
  | `List x, `List y ->
      List.length x = List.length y && List.for_all2 json_equal x y
  | `Assoc x, `Assoc y ->
      List.length x = List.length y
      && List.for_all
           (fun (k, v) ->
             match List.assoc_opt k y with
             | Some v' -> json_equal v v'
             | None -> false)
           x
  | _ -> false

let migrate_v1 raw =
  match raw with
  | `Assoc l
    when keys_are l [ "version"; "messages" ] && List.assoc "version" l = `Int 1
    -> (
      match List.assoc "messages" l with
      | `List olds when List.length olds <= max_messages ->
          let rec go seq acc = function
            | [] -> Some (List.rev acc)
            | `Assoc o :: tl -> (
                match message_of_assoc (set_key o "seq" (`Int seq)) with
                | Some m -> go (seq + 1) (m :: acc) tl
                | None -> None)
            | _ -> None
          in
          let* messages = go 1 [] olds in
          let ids =
            List.map (fun (m : message) -> Hex32.to_string m.id) messages
          in
          if List.length (List.sort_uniq compare ids) <> List.length ids then
            None
          else
            Some
              {
                (empty_state ()) with
                next_seq = List.length messages + 1;
                messages;
              }
      | _ -> None)
  | _ -> None

let migrate_v2_wakes raw_l =
  let messages =
    match List.assoc_opt "messages" raw_l with Some (`List m) -> m | _ -> []
  in
  let wakes =
    match List.assoc_opt "wakes" raw_l with Some (`List w) -> w | _ -> []
  in
  List.filter_map
    (fun w ->
      match w with
      | `Assoc wl ->
          let target = List.assoc_opt "target" wl in
          let int_field k =
            match List.assoc_opt k wl with Some (`Int i) -> Some i | _ -> None
          in
          let count =
            List.length
              (List.filter
                 (function
                   | `Assoc ml -> (
                       let mt = List.assoc_opt "target" ml in
                       let same =
                         match (mt, target) with
                         | None, None -> true
                         | Some a, Some b -> json_equal a b
                         | _ -> false
                       in
                       match
                         ( List.assoc_opt "seq" ml,
                           int_field "from_seq",
                           int_field "through_seq" )
                       with
                       | Some (`Int s), Some f, Some th ->
                           same && f <= s && s <= th
                       | _ -> false)
                   | _ -> false)
                 messages)
          in
          let state = List.assoc_opt "state" wl in
          if count > 0 then Some (`Assoc (set_key wl "count" (`Int count)))
          else if
            state = Some (`String "claimed")
            || state = Some (`String "injected")
          then Some (`Assoc (set_key wl "count" (`Int 1)))
          else if state <> Some (`String "pending") then
            Some (`Assoc (set_key wl "count" (`Int 0)))
          else None
      | other -> Some other)
    wakes

let decode_file contents =
  Mesh_jsonl_value.decode
    {
      Mesh_jsonl_value.max_bytes = 64 * 1024 * 1024;
      max_depth = 128;
      invalid_utf8 = Mesh_jsonl_value.Reject;
    }
    contents

let all_some l =
  if List.for_all Option.is_some l then Some (List.filter_map Fun.id l)
  else None

let unique l = List.length (List.sort_uniq compare l) = List.length l

let current_version = 4

(* The durability step of the backup. The tests in fault_tests/ make it a
   ppx_hook fault-injection point in a copy of this file; here it is plain. *)
let fsync_backup fd = Unix.fsync fd

(* The file as it was before its first migration, as [<file>.v<N>.bak] (0600).
   The copy is written and synced under a temporary name, then linked to its
   final name, so a backup under the final name is always complete. An existing
   backup is kept: it holds the oldest copy. A stale temporary left by an
   interrupted call is replaced. A failure refuses the migration. *)
let backup_before_migration t contents version =
  let backup = Printf.sprintf "%s.v%d.bak" t.env.file version in
  let temporary = backup ^ ".tmp" in
  let unlink_quietly path = try Unix.unlink path with Unix.Unix_error _ -> () in
  let write_temporary () =
    let fd =
      Unix.openfile temporary
        [ Unix.O_WRONLY; Unix.O_CREAT; Unix.O_EXCL; Unix.O_CLOEXEC ]
        0o600
    in
    Fun.protect
      ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
      (fun () ->
        let n = Unix.write_substring fd contents 0 (String.length contents) in
        if n <> String.length contents then
          raise (Unix.Unix_error (Unix.EIO, "write", temporary));
        fsync_backup fd)
  in
  let sync_directory () =
    let fd = Unix.openfile (Filename.dirname backup) [ Unix.O_RDONLY; Unix.O_CLOEXEC ] 0 in
    Fun.protect
      ~finally:(fun () -> try Unix.close fd with Unix.Unix_error _ -> ())
      (fun () -> Unix.fsync fd)
  in
  let result =
    try
      unlink_quietly temporary;
      if Sys.file_exists backup then Ok ()
      else begin
        write_temporary ();
        (try Unix.link temporary backup
         with Unix.Unix_error (Unix.EEXIST, _, _) -> ());
        sync_directory ();
        Ok ()
      end
    with Unix.Unix_error _ -> Error ()
  in
  unlink_quietly temporary;
  match result with
  | Ok () -> ()
  | Error () -> fail (Storage "Could not back up agent messages before migration")

let load ?recovery_ids ?expected_digest t =
  let invalid () =
    match recovery_ids with
    | Some _ -> fail (Storage "Legacy recovery refused: invalid mailbox")
    | None -> corrupt t
  in
  let parsed =
    match read_all t.env.file with
    | `Missing -> (
        match recovery_ids with
        | Some _ -> fail (Storage "Legacy recovery refused: mailbox missing")
        | None -> `Empty)
    | `Unreadable -> `Invalid
    | `Contents contents -> (
        (match expected_digest with
        | Some d when Digestif.SHA256.(to_hex (digest_string contents)) <> d ->
            fail (Storage "Legacy recovery refused: mailbox changed")
        | _ -> ());
        match decode_file contents with
        | Ok j -> `Json (j, contents)
        | Error _ -> `Invalid)
  in
  match parsed with
  | `Empty -> empty_state ()
  | `Invalid -> invalid ()
  | `Json (raw, contents) -> (
      let version =
        match raw with `Assoc l -> List.assoc_opt "version" l | _ -> None
      in
      (* Written by a newer Mesh: never read as corrupt, never moved aside or
         overwritten. *)
      (match version with
      | Some (`Int v) when v > current_version ->
          fail
            (Storage
               "Agent messages were written by a newer version, refusing to change them")
      | _ -> ());
      (match recovery_ids with
      | Some _ when not (version = Some (`Int 2) || version = Some (`Int 3)) ->
          fail (Storage "Legacy recovery refused: mailbox is not legacy")
      | _ -> ());
      (match version with
      | Some (`Int (1 | 2 | 3 as v)) -> backup_before_migration t contents v
      | _ -> ());
      let suppressed = match recovery_ids with Some ids -> ids | None -> [] in
      if version = Some (`Int 1) then
        match migrate_v1 raw with
        | None -> invalid ()
        | Some st -> upgrade_delivery t st ~suppressed:[]
      else
        let raw =
          match (raw, version) with
          | `Assoc l, Some (`Int 2) ->
              let wakes = migrate_v2_wakes l in
              `Assoc
                (set_key
                   (set_key
                      (set_key
                         (set_key l "version" (`Int 3))
                         "wakes" (`List wakes))
                      "consent_requests" (`List []))
                   "always_policies" (`List []))
          | _ -> raw
        in
        match raw with
        | `Assoc l
          when keys_are l
                 [
                   "version";
                   "next_seq";
                   "messages";
                   "wakes";
                   "consent_requests";
                   "always_policies";
                 ] -> (
            let g k = List.assoc k l in
            match
              ( g "version",
                g "next_seq",
                g "messages",
                g "wakes",
                g "consent_requests",
                g "always_policies" )
            with
            | ( (`Int (3 | 4) as v),
                `Int next_seq,
                `List messages,
                `List wakes,
                `List consents,
                `List policies )
              when next_seq >= 1
                   && List.length messages <= max_messages
                   && List.length wakes <= max_wake_batches
                   && List.length consents <= max_consent_requests
                   && List.length policies <= max_always_policies -> (
                let legacy = v = `Int 3 in
                let parsed =
                  let* messages =
                    all_some
                      (List.map
                         (function `Assoc l -> message_of_assoc l | _ -> None)
                         messages)
                  in
                  let* wakes =
                    all_some (List.map (wake_of_json ~legacy) wakes)
                  in
                  let* consents =
                    all_some (List.map consent_of_json consents)
                  in
                  let* policies = all_some (List.map policy_of_json policies) in
                  Some (messages, wakes, consents, policies)
                in
                match parsed with
                | None -> invalid ()
                | Some (messages, wakes, consents, policies) ->
                    let mid (m : message) = Hex32.to_string m.id in
                    let seqs = List.map (fun (m : message) -> m.seq) messages in
                    let consistent =
                      unique (List.map mid messages)
                      && unique seqs
                      && List.for_all (fun s -> s < next_seq) seqs
                      && List.for_all
                           (fun (w : wake) -> w.through_seq < next_seq)
                           wakes
                      && unique
                           (List.map
                              (fun (w : wake) ->
                                Hex32.to_string w.notification_id)
                              wakes)
                      && unique
                           (List.map
                              (fun (c : consent_request) ->
                                Hex32.to_string c.id)
                              consents)
                      && unique
                           (List.map
                              (fun (c : consent_request) ->
                                Hex32.to_string c.message_id)
                              consents)
                      && unique
                           (List.map
                              (fun (p : policy) -> Hex32.to_string p.id)
                              policies)
                      && List.for_all
                           (fun (c : consent_request) ->
                             match
                               List.find_opt
                                 (fun (m : message) ->
                                   Hex32.equal m.id c.message_id)
                                 messages
                             with
                             | Some m ->
                                 identity_eq m.source c.source
                                 && identity_eq m.target c.target
                             | None -> false)
                           consents
                      && List.for_all
                           (fun (w : wake) ->
                             let checked =
                               if legacy then w.state = Wake_pending
                               else w.state <> Wake_injected
                             in
                             (not checked)
                             ||
                             let n =
                               List.length
                                 (List.filter
                                    (fun (m : message) ->
                                      identity_eq m.target w.target
                                      &&
                                      if legacy then
                                        w.from_seq <= m.seq
                                        && m.seq <= w.through_seq
                                      else List.mem m.seq w.seqs)
                                    messages)
                             in
                             w.count = n)
                           wakes
                    in
                    if not consistent then invalid ()
                    else
                      let st =
                        { next_seq; messages; wakes; consents; policies }
                      in
                      (match recovery_ids with
                      | Some ids ->
                          let chosen =
                            List.filter
                              (fun (w : wake) ->
                                List.exists (Hex32.equal w.notification_id) ids)
                              st.wakes
                          in
                          if
                            List.length chosen <> List.length ids
                            || List.exists
                                 (fun (w : wake) -> w.state = Wake_injected)
                                 chosen
                          then
                            fail
                              (Storage
                                 "Legacy recovery refused: notification \
                                  selection changed");
                          st.wakes <-
                            List.map
                              (fun (w : wake) ->
                                if
                                  List.exists
                                    (Hex32.equal w.notification_id)
                                    ids
                                then { w with state = Wake_injected }
                                else w)
                              st.wakes
                      | None -> ());
                      if legacy then upgrade_delivery t st ~suppressed else st)
            | _ -> invalid ())
        | _ -> invalid ())

(* ---- pruning, liveness ---- *)

let live_table (live : Live.t) =
  List.fold_left
    (fun acc (i : Identity.t) ->
      let k = Name.to_string i.name in
      if List.mem_assoc k acc then
        List.map (fun (k', v) -> if k' = k then (k, i) else (k', v)) acc
      else acc @ [ (k, i) ])
    [] live.Live.identities

let live_identities live = List.map snd (live_table live)

let require_live (id : Identity.t) live =
  match List.assoc_opt (Name.to_string id.name) (live_table live) with
  | Some found when Identity.equal found id -> ()
  | _ -> fail Not_live

let prune t st live =
  if t.pruning_held then false
  else
    match t.env.offers () with
    | None -> false
    | Some offers ->
        let kept = live_identities live @ offers in
        (* Deviation from agentmail.py, which judges by a listing read before
           the lock: an incarnation created at or after that read cannot be in
           it, so its absence proves nothing and it is kept for a later pass
           (a message may already have been sent to it in between). *)
        let keep (i : Identity.t) =
          Stamp.to_float i.created >= live.listed_at
          || List.exists (identity_eq i) kept
        in
        let m0 = st.messages and w0 = st.wakes and c0 = st.consents in
        st.messages <- List.filter (fun (m : message) -> keep m.target) m0;
        st.wakes <- List.filter (fun (w : wake) -> keep w.target) w0;
        st.consents <-
          List.filter
            (fun (c : consent_request) ->
              List.exists
                (fun (m : message) -> Hex32.equal m.id c.message_id)
                st.messages)
            c0;
        List.length m0 <> List.length st.messages
        || List.length w0 <> List.length st.wakes
        || List.length c0 <> List.length st.consents

let hex_arg what s =
  match Hex32.of_string s with
  | Some h -> h
  | None -> fail (Invalid_request what)

let finite_now t = function Some f -> f | None -> t.env.now ()

let stamp_now t what now =
  match Stamp.of_float (finite_now t now) with
  | Some s -> s
  | None -> fail (Invalid_request what)

let wrap f = try Ok (f ()) with Fail e -> Error e

let find_msg st id target =
  List.find_opt
    (fun (m : message) -> Hex32.equal m.id id && identity_eq m.target target)
    st.messages

(* ---- wake bookkeeping ---- *)

let withdraw_wake_members st (seqs : int list) =
  if seqs <> [] then
    st.wakes <-
      List.filter_map
        (fun (w : wake) ->
          if w.state = Wake_injected then Some w
          else
            let remaining =
              List.filter (fun s -> not (List.mem s seqs)) w.seqs
            in
            if remaining = [] then None
            else if List.length remaining < w.count then
              Some (set_members w remaining)
            else Some w)
        st.wakes

let drop_message st mid =
  withdraw_wake_members st
    (List.filter_map
       (fun (m : message) -> if Hex32.equal m.id mid then Some m.seq else None)
       st.messages);
  st.messages <-
    List.filter (fun (m : message) -> not (Hex32.equal m.id mid)) st.messages;
  st.consents <-
    List.filter
      (fun (c : consent_request) -> not (Hex32.equal c.message_id mid))
      st.consents

let queue_wake t st (m : message) =
  let active =
    List.filter
      (fun (w : wake) ->
        identity_eq w.target m.target && w.state <> Wake_injected)
      st.wakes
  in
  if List.exists (fun (w : wake) -> List.mem m.seq w.seqs) active then ()
  else
    let pending =
      List.find_opt (fun (w : wake) -> w.state = Wake_pending) (List.rev active)
    in
    match pending with
    | Some p when p.count < max_inbox ->
        st.wakes <-
          List.map
            (fun (w : wake) ->
              if Hex32.equal w.notification_id p.notification_id then
                set_members w (w.seqs @ [ m.seq ])
              else w)
            st.wakes
    | _ ->
        (if List.length st.wakes >= max_wake_batches then
           match
             List.find_opt (fun (w : wake) -> w.state = Wake_injected) st.wakes
           with
           | None -> fail Full
           | Some old -> st.wakes <- List.filter (fun w -> w != old) st.wakes);
        let w =
          {
            notification_id = t.env.token ();
            target = m.target;
            state = Wake_pending;
            seqs = [];
            from_seq = 0;
            through_seq = 0;
            count = 0;
          }
        in
        st.wakes <- st.wakes @ [ set_members w [ m.seq ] ]

let remove_policy t st (p : policy) now =
  st.policies <-
    List.filter (fun (q : policy) -> not (Hex32.equal q.id p.id)) st.policies;
  let held = ref [] in
  List.iter
    (fun (m : message) ->
      if
        same_pair ~s1:m.source ~t1:m.target ~s2:p.source ~t2:p.target
        && not (has_policy st m)
      then
        let request =
          List.find_opt
            (fun (r : consent_request) -> Hex32.equal r.message_id m.id)
            (List.rev st.consents)
        in
        match request with
        | None ->
            ignore (request_consent t st m now);
            held := m.seq :: !held
        | Some { state = Granted; _ } -> ()
        | Some _ -> held := m.seq :: !held)
    st.messages;
  withdraw_wake_members st !held

(* ---- append ---- *)

let append t st ~source ~target ~kind ~text ~conversation_id ~now : receipt =
  if
    List.length st.messages >= max_messages
    || List.length
         (List.filter
            (fun (m : message) -> identity_eq m.target target)
            st.messages)
       >= max_inbox
  then fail Full;
  let seq = st.next_seq in
  let m : message =
    {
      id = t.env.token ();
      conversation_id;
      source;
      target;
      kind;
      text;
      created = now;
      seq;
    }
  in
  if has_policy st m then queue_wake t st m
  else ignore (request_consent t st m now);
  st.messages <- st.messages @ [ m ];
  st.next_seq <- st.next_seq + 1;
  { id = m.id; conversation_id; target; kind; created = now; seq }

let text_arg s =
  match Text.of_string s with
  | Some x -> x
  | None -> fail (Invalid_request "Invalid agent message text")

let kind_arg s =
  match kind_of_string s with
  | Some k -> k
  | None -> fail (Invalid_request "Invalid agent message type")

let with_state t f = locked t (fun () -> f (load t))
let save_if_pruned t st pruned = if pruned then save t st

module Agent = struct
  let peers _t ~(source : Identity.t) ~live =
    wrap (fun () ->
        require_live source live;
        List.filter
          (fun i -> not (Identity.equal i source))
          (live_identities live))

  let inbox t ~(target : Identity.t) ~live =
    wrap (fun () ->
        require_live target live;
        with_state t (fun st ->
            save_if_pruned t st (prune t st live);
            List.filter_map
              (fun (m : message) ->
                if not (identity_eq m.target target) then None
                else
                  let request =
                    List.find_opt
                      (fun (r : consent_request) ->
                        Hex32.equal r.message_id m.id)
                      (List.rev st.consents)
                  in
                  let authorization =
                    if has_policy st m then Always
                    else
                      match request with
                      | Some { state = Granted; _ } -> Once
                      | Some { state = Pending; _ } -> Awaiting_owner
                      | None -> Undecided
                  in
                  Some
                    {
                      id = m.id;
                      conversation_id = m.conversation_id;
                      source = m.source;
                      kind = m.kind;
                      created = m.created;
                      seq = m.seq;
                      authorization;
                    })
              st.messages))

  let read t ~(target : Identity.t) ~message_id ~live ?now () =
    wrap (fun () ->
        require_live target live;
        let mid = hex_arg "Invalid agent message ID" message_id in
        with_state t (fun st ->
            save_if_pruned t st (prune t st live);
            match find_msg st mid target with
            | None -> fail Not_found
            | Some m ->
                let always = has_policy st m in
                let request =
                  List.find_opt
                    (fun (r : consent_request) -> Hex32.equal r.message_id mid)
                    st.consents
                in
                (match request with
                | Some { state = Granted; _ } -> ()
                | _ when always -> ()
                | None ->
                    let created =
                      stamp_now t "Invalid authorization request date" now
                    in
                    let r = request_consent t st m created in
                    save t st;
                    fail (Consent_pending r)
                | Some r -> fail (Consent_pending r));
                (match request with
                | Some r ->
                    st.consents <-
                      List.filter
                        (fun (c : consent_request) ->
                          not (Hex32.equal c.id r.id))
                        st.consents;
                    save t st
                | None -> ());
                {
                  id = m.id;
                  conversation_id = m.conversation_id;
                  source = m.source;
                  kind = m.kind;
                  text = m.text;
                  created = m.created;
                  seq = m.seq;
                }))

  let send t ~(source : Identity.t) ~(target : Identity.t) ~kind ~text ~live
      ?now () =
    wrap (fun () ->
        require_live source live;
        require_live target live;
        if identity_eq source target then
          fail (Invalid_request "An agent cannot send a message to itself");
        let kind = kind_arg kind in
        let text = text_arg text in
        let now = stamp_now t "Invalid agent message date" now in
        locked t (fun () ->
            let st = load t in
            let pruned = prune t st live in
            match
              append t st ~source ~target ~kind ~text
                ~conversation_id:(t.env.token ()) ~now
            with
            | receipt ->
                save t st;
                receipt
            | exception Fail e ->
                save_if_pruned t st pruned;
                fail e))

  let reply t ~(target : Identity.t) ~reply_to ~kind ~text ~live ?now () =
    wrap (fun () ->
        require_live target live;
        let rid = hex_arg "Invalid agent message ID" reply_to in
        let kind = kind_arg kind in
        let text = text_arg text in
        let now = stamp_now t "Invalid agent message date" now in
        locked t (fun () ->
            let st = load t in
            let pruned = prune t st live in
            match find_msg st rid target with
            | None ->
                save_if_pruned t st pruned;
                fail Not_found
            | Some original -> (
                require_live original.source live;
                match
                  append t st ~source:target ~target:original.source ~kind ~text
                    ~conversation_id:original.conversation_id ~now
                with
                | receipt ->
                    save t st;
                    receipt
                | exception Fail e ->
                    save_if_pruned t st pruned;
                    fail e)))

  let acknowledge t ~(target : Identity.t) ~ids ~live =
    wrap (fun () ->
        require_live target live;
        let n = List.length ids in
        if not (n >= 1 && n <= max_inbox) then
          fail (Invalid_request "Invalid agent message IDs");
        let hexes =
          List.map
            (fun s ->
              match Hex32.of_string s with
              | Some h -> h
              | None -> fail (Invalid_request "Invalid agent message IDs"))
            ids
        in
        let hexes = List.sort_uniq Hex32.compare hexes in
        with_state t (fun st ->
            ignore (prune t st live);
            let owned =
              List.filter_map
                (fun (m : message) ->
                  if identity_eq m.target target then Some m.id else None)
                st.messages
            in
            if
              not
                (List.for_all
                   (fun h -> List.exists (Hex32.equal h) owned)
                   hexes)
            then fail Not_found;
            List.iter (drop_message st) hexes;
            save t st;
            List.map Hex32.to_string hexes))
end

module Owner = struct
  type decision = No | Yes | Always_trust

  let decision_of_string = function
    | "no" -> Some No
    | "yes" -> Some Yes
    | "always" -> Some Always_trust
    | _ -> None

  type decided = {
    request : consent_request;
    decision : decision;
    policy : policy option;
  }

  type projection = { requests : consent_request list; always : policy list }

  let consent_projection t =
    wrap (fun () ->
        with_state t (fun st ->
            {
              requests =
                List.filter
                  (fun (c : consent_request) -> c.state = Pending)
                  st.consents;
              always = st.policies;
            }))

  type overview = {
    identity : Identity.t;
    inbox_count : int;
    outbox_count : int;
    always : policy list;
  }

  let retained st live =
    let table = live_table live in
    List.filter
      (fun (m : message) ->
        match List.assoc_opt (Name.to_string m.target.name) table with
        | Some i -> identity_eq i m.target
        | None -> false)
      st.messages

  let involves (i : Identity.t) (p : policy) =
    identity_eq p.source i || identity_eq p.target i

  let overview t ~live =
    wrap (fun () ->
        with_state t (fun st ->
            let kept = retained st live in
            List.map
              (fun (identity : Identity.t) ->
                {
                  identity;
                  inbox_count =
                    List.length
                      (List.filter
                         (fun (m : message) -> identity_eq m.target identity)
                         kept);
                  outbox_count =
                    List.length
                      (List.filter
                         (fun (m : message) -> identity_eq m.source identity)
                         kept);
                  always = List.filter (involves identity) st.policies;
                })
              (live_identities live)))

  type mailbox = {
    identity : Identity.t;
    received : message list;
    sent : message list;
    truncated : bool;
    requests : consent_request list;
    always : policy list;
  }

  let last n l =
    let len = List.length l in
    if len <= n then l else List.filteri (fun i _ -> i >= len - n) l

  let mailbox t ~(identity : Identity.t) ~live =
    wrap (fun () ->
        (match
           List.assoc_opt (Name.to_string identity.name) (live_table live)
         with
        | Some i when identity_eq i identity -> ()
        | _ -> fail Not_live);
        with_state t (fun st ->
            let kept = retained st live in
            let received =
              List.filter
                (fun (m : message) -> identity_eq m.target identity)
                kept
            in
            let sent =
              List.filter
                (fun (m : message) -> identity_eq m.source identity)
                kept
            in
            {
              identity;
              received = last max_owner_mailbox received;
              sent = last max_owner_mailbox sent;
              truncated =
                List.length received > max_owner_mailbox
                || List.length sent > max_owner_mailbox;
              requests =
                List.filter
                  (fun (c : consent_request) ->
                    c.state = Pending
                    && (identity_eq c.source identity
                       || identity_eq c.target identity))
                  st.consents;
              always = List.filter (involves identity) st.policies;
            }))

  let decide t ~request_id ~decision ?now () =
    wrap (fun () ->
        let rid = hex_arg "Invalid authorization request ID" request_id in
        let decision =
          match decision_of_string decision with
          | Some d -> d
          | None -> fail (Invalid_request "Invalid authorization decision")
        in
        let now = stamp_now t "Invalid authorization decision date" now in
        with_state t (fun st ->
            let request =
              match
                List.find_opt
                  (fun (c : consent_request) ->
                    Hex32.equal c.id rid && c.state = Pending)
                  st.consents
              with
              | Some r -> r
              | None -> fail Not_found
            in
            let message_of id =
              List.find (fun (m : message) -> Hex32.equal m.id id) st.messages
            in
            let result =
              match decision with
              | No ->
                  drop_message st request.message_id;
                  { request; decision; policy = None }
              | Yes ->
                  st.consents <-
                    List.map
                      (fun (c : consent_request) ->
                        if Hex32.equal c.id request.id then
                          { c with state = Granted }
                        else c)
                      st.consents;
                  queue_wake t st (message_of request.message_id);
                  { request; decision; policy = None }
              | Always_trust ->
                  let pair (p : policy) =
                    same_pair ~s1:p.source ~t1:p.target ~s2:request.source
                      ~t2:request.target
                  in
                  let policy =
                    match List.find_opt pair st.policies with
                    | Some p -> p
                    | None ->
                        (if List.length st.policies >= max_always_policies then
                           let key (p : policy) =
                             (Stamp.to_float p.created, Hex32.to_string p.id)
                           in
                           let old =
                             List.fold_left
                               (fun a b -> if key b < key a then b else a)
                               (List.hd st.policies) st.policies
                           in
                           remove_policy t st old now);
                        let p : policy =
                          {
                            id = t.env.token ();
                            source = request.source;
                            target = request.target;
                            created = now;
                          }
                        in
                        st.policies <- st.policies @ [ p ];
                        p
                  in
                  let approved =
                    List.filter
                      (fun (c : consent_request) ->
                        c.state = Pending
                        && same_pair ~s1:c.source ~t1:c.target
                             ~s2:request.source ~t2:request.target)
                      st.consents
                  in
                  st.consents <-
                    List.filter
                      (fun c -> not (List.memq c approved))
                      st.consents;
                  List.iter
                    (fun (c : consent_request) ->
                      queue_wake t st (message_of c.message_id))
                    approved;
                  { request; decision; policy = Some policy }
            in
            save t st;
            result))

  let revoke t ~policy_id =
    wrap (fun () ->
        let pid = hex_arg "Invalid authorization policy ID" policy_id in
        with_state t (fun st ->
            match
              List.find_opt
                (fun (p : policy) -> Hex32.equal p.id pid)
                st.policies
            with
            | None -> fail Not_found
            | Some p ->
                (match Stamp.of_float (t.env.now ()) with
                | Some now -> remove_policy t st p now
                | None -> fail (Invalid_request "Invalid time"));
                save t st;
                p))
end

module Dispatch = struct
  let claim_wake t ~(target : Identity.t) ~live =
    wrap (fun () ->
        require_live target live;
        with_state t (fun st ->
            let changed = prune t st live in
            match
              List.find_opt
                (fun (w : wake) ->
                  identity_eq w.target target && w.state <> Wake_injected)
                st.wakes
            with
            | None ->
                save_if_pruned t st changed;
                None
            | Some w ->
                let w' =
                  if w.state = Wake_pending then { w with state = Wake_claimed }
                  else w
                in
                if w.state = Wake_pending then
                  st.wakes <-
                    List.map (fun x -> if x == w then w' else x) st.wakes;
                save_if_pruned t st (changed || w.state = Wake_pending);
                Some w'))

  let mark_injected t ~(target : Identity.t) ~notification_id ~live =
    wrap (fun () ->
        require_live target live;
        let nid = hex_arg "Invalid agent notification ID" notification_id in
        with_state t (fun st ->
            let changed = prune t st live in
            match
              List.find_opt
                (fun (w : wake) ->
                  Hex32.equal w.notification_id nid
                  && identity_eq w.target target)
                st.wakes
            with
            | None ->
                save_if_pruned t st changed;
                fail Not_found
            | Some w -> (
                match w.state with
                | Wake_pending -> fail Not_claimed
                | Wake_claimed ->
                    let w' = { w with state = Wake_injected } in
                    st.wakes <-
                      List.map (fun x -> if x == w then w' else x) st.wakes;
                    save t st;
                    w'
                | Wake_injected ->
                    save_if_pruned t st changed;
                    w)))
end

module Maintenance = struct
  let hold_pruning t = t.pruning_held <- true
  let release_pruning t = t.pruning_held <- false

  let transfer_incarnation t ~old_ ~new_ =
    wrap (fun () ->
        if old_.Identity.agent <> new_.Identity.agent then
          fail (Invalid_request "Invalid incarnation mapping");
        if identity_eq old_ new_ then false
        else
          with_state t (fun st ->
              let changed = ref false in
              let move (i : Identity.t) =
                if identity_eq i old_ then (
                  changed := true;
                  new_)
                else i
              in
              st.messages <-
                List.map
                  (fun (m : message) ->
                    { m with source = move m.source; target = move m.target })
                  st.messages;
              st.wakes <-
                List.map
                  (fun (w : wake) -> { w with target = move w.target })
                  st.wakes;
              st.consents <-
                List.map
                  (fun (c : consent_request) ->
                    { c with source = move c.source; target = move c.target })
                  st.consents;
              st.policies <-
                List.map
                  (fun (p : policy) ->
                    { p with source = move p.source; target = move p.target })
                  st.policies;
              if !changed then (
                let sorted =
                  List.stable_sort
                    (fun (a : policy) (b : policy) ->
                      compare
                        (Stamp.to_float a.created, Hex32.to_string a.id)
                        (Stamp.to_float b.created, Hex32.to_string b.id))
                    st.policies
                in
                let oldest =
                  List.fold_left
                    (fun acc (p : policy) ->
                      if
                        List.exists
                          (fun (q : policy) ->
                            same_pair ~s1:q.source ~t1:q.target ~s2:p.source
                              ~t2:p.target)
                          acc
                      then acc
                      else acc @ [ p ])
                    [] sorted
                in
                st.policies <-
                  List.filter (fun p -> List.memq p oldest) st.policies;
                save t st);
              !changed))

  let is_hex64 s =
    String.length s = 64
    && String.for_all
         (fun c -> (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))
         s

  let recover_legacy_wakes t ~notification_ids ~expected_digest
      ~acknowledge_manual_handling =
    wrap (fun () ->
        let refuse () =
          fail
            (Invalid_request
               "Explicit manual handling and exact recovery evidence required")
        in
        if (not acknowledge_manual_handling) || not (is_hex64 expected_digest)
        then refuse ();
        let n = List.length notification_ids in
        if n = 0 || n > max_wake_batches then refuse ();
        let ids =
          List.map
            (fun s ->
              match Hex32.of_string s with Some h -> h | None -> refuse ())
            notification_ids
        in
        if List.length (List.sort_uniq Hex32.compare ids) <> n then refuse ();
        locked t (fun () ->
            let st = load ~recovery_ids:ids ~expected_digest t in
            (n, List.length st.messages)))
end

module Json = struct
  let consent_request = consent_json
  let policy = policy_json
  let wake = wake_json

  let receipt (r : receipt) =
    `Assoc
      [
        ("id", hex_json r.id);
        ("conversation_id", hex_json r.conversation_id);
        ("target", Identity.to_json r.target);
        ("kind", `String (kind_to_string r.kind));
        ("created", Stamp.to_json r.created);
        ("seq", `Int r.seq);
      ]

  let message_view (m : message_view) =
    `Assoc
      [
        ("id", hex_json m.id);
        ("conversation_id", hex_json m.conversation_id);
        ("source", Identity.to_json m.source);
        ("kind", `String (kind_to_string m.kind));
        ("text", `String (Text.to_string m.text));
        ("created", Stamp.to_json m.created);
        ("seq", `Int m.seq);
      ]

  let message = message_json

  let inbox_entry (e : inbox_entry) =
    `Assoc
      ([
         ("id", hex_json e.id);
         ("conversation_id", hex_json e.conversation_id);
         ("source", Identity.to_json e.source);
         ("kind", `String (kind_to_string e.kind));
         ("created", Stamp.to_json e.created);
         ("seq", `Int e.seq);
       ]
      @
      match e.authorization with
      | Always -> [ ("authorization", `String "always") ]
      | Once -> [ ("authorization", `String "once") ]
      | Awaiting_owner -> [ ("authorization_pending", `Bool true) ]
      | Undecided -> [])

  let decided (d : Owner.decided) =
    let (`Assoc base) = consent_json d.request in
    let name =
      match d.decision with
      | Owner.No -> "no"
      | Yes -> "yes"
      | Always_trust -> "always"
    in
    `Assoc
      (base
      @ [ ("decision", `String name) ]
      @
      match d.policy with
      | Some p -> [ ("policy", policy_json p) ]
      | None -> [])

  let projection (p : Owner.projection) =
    `Assoc
      [
        ("requests", `List (List.map consent_json p.requests));
        ("always", `List (List.map policy_json p.always));
      ]

  let overview (o : Owner.overview) =
    `Assoc
      [
        ("identity", Identity.to_json o.identity);
        ("inbox_count", `Int o.inbox_count);
        ("outbox_count", `Int o.outbox_count);
        ("always", `List (List.map policy_json o.always));
      ]

  let mailbox (m : Owner.mailbox) =
    `Assoc
      [
        ("identity", Identity.to_json m.identity);
        ("received", `List (List.map message_json m.received));
        ("sent", `List (List.map message_json m.sent));
        ("truncated", `Bool m.truncated);
        ("requests", `List (List.map consent_json m.requests));
        ("always", `List (List.map policy_json m.always));
      ]
end
