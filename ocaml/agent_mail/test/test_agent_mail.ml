(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

open Mesh_mail_ids
module Mail = Mesh_agent_mail
external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"
module Wake = Mesh_agent_wake
module Pi = Mesh_pi_wake

(* ---- JSON helpers ---- *)

let rec norm = function
  | `Int i -> `Float (float_of_int i)
  | `Intlit s -> `Float (float_of_string s)
  | `Assoc l ->
      `Assoc (List.sort compare (List.map (fun (k, v) -> (k, norm v)) l))
  | `List l -> `List (List.map norm l)
  | other -> other

let show = Yojson.Safe.to_string
let hex n = Printf.sprintf "%032x" n

let rec sub = function
  | `String s
    when String.length s >= 2
         && s.[0] = '#'
         && String.for_all
              (fun c -> c >= '0' && c <= '9')
              (String.sub s 1 (String.length s - 1)) ->
      `String (hex (int_of_string (String.sub s 1 (String.length s - 1))))
  | `List l -> `List (List.map sub l)
  | `Assoc l -> `Assoc (List.map (fun (k, v) -> (k, sub v)) l)
  | other -> other

let member k = function
  | `Assoc l -> ( match List.assoc_opt k l with Some v -> v | None -> `Null)
  | _ -> `Null

let mem k j = match j with `Assoc l -> List.mem_assoc k l | _ -> false
let to_list = function `List l -> l | _ -> []

let to_float = function
  | `Int i -> float_of_int i
  | `Float f -> f
  | _ -> failwith "number"

let opt_float j k =
  match member k j with `Null -> None | v -> Some (to_float v)

let str = function `String s -> s | _ -> failwith "string"

let ident j =
  match Identity.of_json j with
  | Some i -> i
  | None -> failwith ("identity " ^ show j)

(* The vectors come from agentmail.py, which judges by the listing alone: no
   incarnation is newer than their listing. *)
let live ?(listed_at = infinity) j =
  Mail.Live.of_json_list ~listed_at (to_list j)

let live_list l = Mail.Live.make ~listed_at:infinity l
let ok j = `Assoc [ ("ok", j) ]
let error s = `Assoc [ ("error", `String s) ]

let tmpdir () =
  let d = Filename.temp_file "agent-mail-test" "" in
  Sys.remove d;
  Unix.mkdir d 0o700;
  d

let slurp path = In_channel.with_open_bin path In_channel.input_all

let read_json path =
  match
    Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits (slurp path)
  with
  | Ok j -> j
  | Error _ -> failwith ("vector file " ^ path)

let list_dir d = List.sort compare (Array.to_list (Sys.readdir d))

(* "x.corrupt-123" -> "x.corrupt-N", likewise for the other marker. *)
let normalise name marker =
  let n = String.length name and m = String.length marker in
  let rec find i =
    if i + m > n then None
    else if String.sub name i m = marker then Some i
    else find (i + 1)
  in
  match find 0 with
  | None -> name
  | Some i ->
      let j = ref (i + m) in
      while !j < n && name.[!j] >= '0' && name.[!j] <= '9' do
        incr j
      done;
      if !j = i + m then name
      else String.sub name 0 (i + m) ^ "N" ^ String.sub name !j (n - !j)

(* ---- mail ---- *)

let error_json = function
  | Mail.Invalid_request _ -> error "invalid"
  | Not_live -> error "not_live"
  | Not_found -> error "not_found"
  | Full -> error "full"
  | Storage _ -> error "storage"
  | Consent_pending r ->
      `Assoc
        [
          ("error", `String "consent_pending");
          ("request", Mail.Json.consent_request r);
        ]
  | Not_claimed -> error "not_claimed"

let res f = function Ok v -> ok (f v) | Error e -> error_json e

let make_mail root =
  let counter = ref 0 in
  let offers = ref (Some []) in
  let token () =
    incr counter;
    match Hex32.of_string (hex !counter) with
    | Some h -> h
    | None -> assert false
  in
  let file = Filename.concat (Filename.concat root "conf") "agent-mail.json" in
  let mail =
    Mail.create
      {
        Mail.file;
        now = (fun () -> 1000.0);
        token;
        offers = (fun () -> !offers);
      }
  in
  (mail, file, offers, token)

let write_file file text =
  Mesh_mail_fs.mkdir_p (Filename.dirname file);
  Out_channel.with_open_bin file (fun oc -> output_string oc text)

let mail_op (mail, file, offers, _token) op =
  let live_ = live (member "live" op) in
  let now = opt_float op "now" in
  let t = member "target" op and s = member "source" op in
  match str (member "call" op) with
  | "send" ->
      res Mail.Json.receipt
        (Mail.Agent.send mail ~source:(ident s) ~target:(ident t)
           ~kind:(str (member "kind" op))
           ~text:(str (member "text" op))
           ~live:live_ ?now ())
  | "reply" ->
      res Mail.Json.receipt
        (Mail.Agent.reply mail ~target:(ident t)
           ~reply_to:(str (member "reply_to" op))
           ~kind:(str (member "kind" op))
           ~text:(str (member "text" op))
           ~live:live_ ?now ())
  | "read" ->
      res Mail.Json.message_view
        (Mail.Agent.read mail ~target:(ident t)
           ~message_id:(str (member "message_id" op))
           ~live:live_ ?now ())
  | "inbox" ->
      res
        (fun l -> `List (List.map Mail.Json.inbox_entry l))
        (Mail.Agent.inbox mail ~target:(ident t) ~live:live_)
  | "peers" ->
      res
        (fun l -> `List (List.map Identity.to_json l))
        (Mail.Agent.peers mail ~source:(ident s) ~live:live_)
  | "acknowledge" ->
      res
        (fun l -> `List (List.map (fun s -> `String s) l))
        (Mail.Agent.acknowledge mail ~target:(ident t)
           ~ids:(List.map str (to_list (member "ids" op)))
           ~live:live_)
  | "claim_wake" ->
      res
        (function Some w -> Mail.Json.wake w | None -> `Null)
        (Mail.Dispatch.claim_wake mail ~target:(ident t) ~live:live_)
  | "mark_injected" ->
      res Mail.Json.wake
        (Mail.Dispatch.mark_injected mail ~target:(ident t)
           ~notification_id:(str (member "notification_id" op))
           ~live:live_)
  | "decide" ->
      res Mail.Json.decided
        (Mail.Owner.decide mail
           ~request_id:(str (member "request_id" op))
           ~decision:(str (member "decision" op))
           ?now ())
  | "revoke" ->
      res Mail.Json.policy
        (Mail.Owner.revoke mail ~policy_id:(str (member "policy_id" op)))
  | "projection" ->
      res Mail.Json.projection (Mail.Owner.consent_projection mail)
  | "overview" ->
      res
        (fun l -> `List (List.map Mail.Json.overview l))
        (Mail.Owner.overview mail ~live:live_)
  | "mailbox" ->
      res Mail.Json.mailbox
        (Mail.Owner.mailbox mail
           ~identity:(ident (member "identity" op))
           ~live:live_)
  | "transfer" ->
      res
        (fun b -> `Bool b)
        (Mail.Maintenance.transfer_incarnation mail
           ~old_:(ident (member "old" op))
           ~new_:(ident (member "new" op)))
  | "recover" ->
      let digest =
        match str (member "digest" op) with
        | "$file" -> Digestif.SHA256.(to_hex (digest_string (slurp file)))
        | d -> d
      in
      res
        (fun (c, m) -> `Assoc [ ("completed", `Int c); ("messages", `Int m) ])
        (Mail.Maintenance.recover_legacy_wakes mail
           ~notification_ids:(List.map str (to_list (member "ids" op)))
           ~expected_digest:digest
           ~acknowledge_manual_handling:(member "ack" op = `Bool true))
  | "hold" ->
      Mail.Maintenance.hold_pruning mail;
      ok `Null
  | "release" ->
      Mail.Maintenance.release_pruning mail;
      ok `Null
  | "offers" ->
      (offers :=
         match member "value" op with
         | `Null -> None
         | v -> Some (List.map ident (to_list v)));
      ok `Null
  | "write_file" ->
      write_file file (show (member "json" op));
      ok `Null
  | "write_named" ->
      write_file
        (Filename.concat (Filename.dirname file) (str (member "name" op)))
        (str (member "text" op));
      ok `Null
  | "read_named" ->
      ok
        (`String
           (In_channel.with_open_bin
              (Filename.concat (Filename.dirname file) (str (member "name" op)))
              In_channel.input_all))
  | "state" -> if Sys.file_exists file then ok (read_json file) else ok `Null
  | "files" ->
      ok
        (`List
           (List.map
              (fun n -> `String (normalise n "corrupt-"))
              (List.filter
                 (fun n -> n <> "agent-mail.json.lock")
                 (list_dir (Filename.dirname file)))))
  | c -> failwith ("unknown call " ^ c)

let run_mail ops =
  let m = make_mail (tmpdir ()) in
  List.map (fun op -> mail_op m (sub op)) ops

(* ---- dispatcher ---- *)

let outcome_string = function
  | Wake.Delivered -> "delivered"
  | Readiness_deferred -> "readiness-deferred"
  | Transport_deferred -> "transport-deferred"

let wait_json = function
  | Wake.Dispatcher.Sleep_until_deadline d ->
      `List [ `String "deadline"; `Float d ]
  | Wait_trigger_up_to d -> `List [ `String "trigger_up_to"; `Float d ]
  | Wait_trigger -> `List [ `String "trigger" ]

(* every mailbox call of a pass goes through its runner (a thread in the
   front), and the notice is sent outside it. The mailbox file may change only
   inside the runner: a claim or a mark that bypasses it changes the file
   between two runner calls, which the next call, the notice or the end of the
   pass sees. *)
let mailbox_runs = ref 0
let in_mailbox = ref false
let mailbox_file = ref ""
let mailbox_seen = ref None

let read_mailbox () =
  if Sys.file_exists !mailbox_file then
    Some (In_channel.with_open_bin !mailbox_file In_channel.input_all)
  else None

let check_mailbox where =
  if read_mailbox () <> !mailbox_seen then
    failwith ("the mailbox changed outside the runner, seen " ^ where)

let mailbox =
  {
    Wake.Dispatcher.run =
      (fun f ->
        check_mailbox "at a mailbox call";
        incr mailbox_runs;
        in_mailbox := true;
        Fun.protect
          ~finally:(fun () ->
            in_mailbox := false;
            mailbox_seen := read_mailbox ())
          f);
  }

let run_dispatch ops =
  let root = tmpdir () in
  let ((mail, _, _, _) as m) = make_mail root in
  mailbox_file := Filename.concat (Filename.concat root "conf") "agent-mail.json";
  List.map
    (fun op ->
      let op = sub op in
      match str (member "call" op) with
      | "dispatch" ->
          let replies = ref (to_list (member "replies" op)) in
          let requests = ref [] in
          let notify req =
            if !in_mailbox then failwith "notify ran inside a mailbox call";
            check_mailbox "at a notice";
            requests := Wake.request_to_json req :: !requests;
            let r =
              match !replies with
              | [] -> `Assoc [ ("ok", `Bool true); ("accepted", `Bool true) ]
              | r :: tl ->
                  replies := tl;
                  r
            in
            if r = `String "fail" then Error `Transport_failure
            else
              match Wake.reply_of_json r with
              | Some reply -> Ok reply
              | None -> Error `Transport_failure
          in
          let targets =
            match Wake.targets_of_json (to_list (member "targets" op)) with
            | Ok t -> t
            | Error `Malformed -> failwith "targets"
          in
          let outcome =
            let before = !mailbox_runs in
            mailbox_seen := read_mailbox ();
            let outcome = Wake.Dispatcher.dispatch_once ~mailbox mail ~notify
                ~listed_at:infinity targets in
            check_mailbox "at the end of the pass";
            if !requests <> [] && !mailbox_runs = before then
              failwith "a notice was claimed outside the mailbox runner";
            match outcome with
            | Ok o -> outcome_string o
            | Error _ -> "error"
          in
          ok
            (`Assoc
               [
                 ("outcome", `String outcome);
                 ("requests", `List (List.rev !requests));
               ])
      | "plan" ->
          let cfg =
            Wake.Dispatcher.config
              ~retry_seconds:(to_float (member "retry_seconds" op))
              ~max_retry_seconds:(to_float (member "max_retry_seconds" op))
          in
          let outcome =
            match str (member "outcome" op) with
            | "transport-deferred" -> Wake.Transport_deferred
            | "readiness-deferred" -> Readiness_deferred
            | _ -> Delivered
          in
          let n =
            Wake.Dispatcher.next cfg
              ~retry:(to_float (member "retry" op))
              outcome
          in
          ok
            (`Assoc
               [
                 ("wait", wait_json n.wait);
                 ("retry", `Float n.retry);
                 ("rerun", `Bool n.rerun);
               ])
      | "send" | "decide" | "claim_wake" | "revoke" | "acknowledge" -> (
          match mail_op m op with
          | `Assoc
              [
                ( "error",
                  `String
                    ("not_live" | "invalid" | "not_found" | "full" | "storage")
                );
              ] ->
              error "mail"
          | other -> other)
      | c -> failwith ("unknown call " ^ c))
    ops

(* ---- Codex queue ---- *)

let run_codex ops =
  let root = tmpdir () in
  let state_path = Filename.concat root "codex-queue.json" in
  let clock = ref 99.0 in
  let mono_auto = ref 0.0 and mono_fixed = ref None in
  let verify_map = ref []
  and run_queue = ref []
  and exe = ref (Some "/usr/bin/codex") in
  let runs = ref [] and logs = ref 0 in
  let queue = ref None in
  let get () = Option.get !queue in
  let make op =
    let limit =
      match member "limit" op with
      | `Null -> None
      | v -> Some (int_of_float (to_float v))
    in
    let enabled = match member "enabled" op with `Bool b -> b | _ -> true in
    let deps =
      {
        Wake.Codex_queue.path = state_path;
        base_environment =
          (fun () -> [ ("PATH", "/usr/bin"); ("HOME", "/h"); ("MESH_X", "no") ]);
        verify =
          (fun ~name ~created:_ ->
            Option.map
              (fun thread -> (thread, None))
              (List.assoc_opt (Name.to_string name) !verify_map));
        run =
          (fun ~binary ~thread ~environment:_ ->
            runs := `List [ `String binary; `String thread ] :: !runs;
            match !run_queue with
            | [] -> true
            | b :: tl ->
                run_queue := tl;
                b);
        which_codex = (fun ~path:_ -> !exe);
        clock =
          (fun () ->
            clock := !clock +. 1.0;
            !clock);
        (* automatic: 10 s further at every read, so only a fixed time can throttle *)
        monotonic =
          (fun () ->
            match !mono_fixed with
            | Some v -> v
            | None ->
                mono_auto := !mono_auto +. 10.0;
                !mono_auto);
        log = (fun _ -> incr logs);
      }
    in
    queue := Some (Wake.Codex_queue.create ~enabled ?limit deps)
  in
  List.map
    (fun op ->
      let op = sub op in
      match str (member "call" op) with
      | "write_file" ->
          write_file state_path (str (member "text" op));
          ok `Null
      | "block_state" ->
          (* a directory where the file goes: every save fails *)
          Mesh_mail_fs.mkdir_p (Filename.dirname state_path);
          Unix.mkdir state_path 0o700;
          ok `Null
      | "unblock_state" ->
          Unix.rmdir state_path;
          ok `Null
      | "create" ->
          make op;
          ok
            (`Assoc
               [
                 ("damaged", `Bool (Wake.Codex_queue.is_damaged (get ())));
                 ("pending", `Bool (Wake.Codex_queue.doubt_pending (get ())));
               ])
      | "set" ->
          (match member "verify" op with
          | `Assoc l -> verify_map := List.map (fun (k, v) -> (k, str v)) l
          | _ -> ());
          (match member "run" op with
          | `List l -> run_queue := List.map (fun b -> b = `Bool true) l
          | _ -> ());
          (if mem "exe" op then
             exe := match member "exe" op with `String s -> Some s | _ -> None);
          ok `Null
      | "mono" ->
          (mono_fixed :=
             match member "now" op with
             | `Null -> None
             | v -> Some (to_float v));
          ok `Null
      | "retain" ->
          Wake.Codex_queue.retain (get ())
            (List.map
               (fun p ->
                 match to_list p with
                 | [ n; c ] -> (str n, to_float c)
                 | _ -> failwith "live")
               (to_list (member "live" op)));
          ok `Null
      | "post" ->
          let thread =
            match member "thread" op with `String s -> Some s | _ -> None
          in
          let name = Option.get (Name.of_string (str (member "name" op))) in
          let created =
            Option.get (Stamp.of_float (to_float (member "created" op)))
          in
          let request =
            {
              Wake.name;
              created;
              agent = "codex";
              notification_id =
                Option.get (Hex32.of_string (str (member "notification_id" op)));
              count = 1;
              through_seq = 1;
              extras = [];
            }
          in
          let r = Wake.Codex_queue.post (get ()) request ~thread in
          ok (Wake.reply_to_json r)
      | "unconfirmed" ->
          ok
            (`List
               (List.map
                  (fun (n, c) -> `List [ `String n; `Float c ])
                  (List.sort compare (Wake.Codex_queue.unconfirmed (get ())))))
      | "read_inbox" ->
          Wake.Codex_queue.note_inbox_read (get ())
            ~name:(str (member "name" op))
            ~created:(to_float (member "created" op));
          ok `Null
      | "state" ->
          if Sys.file_exists state_path then
            let text = slurp state_path in
            match
              Mesh_jsonl_value.decode Mesh_jsonl_value.default_limits text
            with
            | Ok j -> ok j
            | Error _ -> ok (`Assoc [ ("raw", `String text) ])
          else ok `Null
      | "files" ->
          ok
            (`List
               (List.map
                  (fun n -> `String (normalise n "damaged-"))
                  (list_dir root)))
      | "runs" -> ok (`List (List.rev !runs))
      | "logs" -> ok (`Int !logs)
      | c -> failwith ("unknown call " ^ c))
    ops

(* ---- Pi wake ---- *)

let run_pi ops =
  let changes = ref 0 in
  let t = Pi.create ~changed:(fun () -> incr changes) in
  let now = ref 0.0 in
  (* what the stream task would have written: per connection, its lines and whether it ended *)
  let streams :
      ( string * float,
        Pi.connection * Yojson.Safe.t list ref * bool ref * int ref * bool ref
      )
      Hashtbl.t =
    Hashtbl.create 4
  in
  let drain () =
    Hashtbl.iter
      (fun _ (c, lines, ended, _, _) ->
        if not !ended then
          match Pi.take c with
          | None -> ()
          | Some (Pi.Notice { notification_id; count }) ->
              lines :=
                !lines
                @ [
                    `Assoc
                      [
                        ( "notification_id",
                          `String (Hex32.to_string notification_id) );
                        ("count", `Int count);
                      ];
                  ]
          | Some Pi.Close ->
              ended := true;
              Pi.disconnect t c)
      streams
  in
  let key i = (str (member "id" i), to_float (member "created" i)) in
  let ident_of i =
    Option.get
      (Identity.make
         ~name:(Option.get (Name.of_string (str (member "id" i))))
         ~created:(Option.get (Stamp.of_float (to_float (member "created" i))))
         ~agent:"pi")
  in
  let results =
    List.map
      (fun op ->
        let op = sub op in
        let id = member "identity" op in
        let r =
          match str (member "call" op) with
          | "connect" -> (
              match Pi.connect t (ident_of id) with
              | Ok c ->
                  Hashtbl.replace streams (key id)
                    ( c,
                      ref [ `Assoc [ ("ready", `Bool true) ] ],
                      ref false,
                      ref 0,
                      ref false );
                  `String "connected"
              | Error `Closing -> `String "closing"
              | Error `Already_connected -> `String "already_connected")
          | "take" ->
              drain ();
              let _, lines, ended, seen, _ = Hashtbl.find streams (key id) in
              let fresh = List.filteri (fun i _ -> i >= !seen) !lines in
              seen := List.length !lines;
              `Assoc [ ("lines", `List fresh); ("ended", `Bool !ended) ]
          | "disconnect" ->
              let c, _, ended, _, _ = Hashtbl.find streams (key id) in
              ended := true;
              Pi.disconnect t c;
              `Null
          | "close" ->
              Pi.close t;
              `Null
          | "notify" -> (
              let name = Option.get (Name.of_string (str (member "name" op))) in
              let created =
                Option.get (Stamp.of_float (to_float (member "created" op)))
              in
              match
                Pi.notify t ~now:!now ~name ~created
                  ~notification_id:
                    (Option.get
                       (Hex32.of_string (str (member "notification_id" op))))
                  ~count:(int_of_float (to_float (member "count" op)))
              with
              | Pi.Not_connected ->
                  `Assoc [ ("reason", `String "not_connected") ]
              | Not_confirmed -> `Assoc [ ("reason", `String "not_confirmed") ]
              | Accepted ->
                  `Assoc [ ("ok", `Bool true); ("accepted", `Bool true) ])
          | "ack" ->
              `Bool
                (Pi.acknowledge t ~now:!now (ident_of id)
                   (Option.get
                      (Hex32.of_string (str (member "notification_id" op)))))
          | "expire" ->
              now := !now +. Pi.ttl_seconds +. 1.0;
              `Null
          | "connected" -> `Bool (Pi.connected t (ident_of id))
          | "changes" -> `Int !changes
          | c -> failwith ("unknown call " ^ c)
        in
        (* the consumer task runs, and the timers fire *)
        drain ();
        Pi.sweep t ~now:!now;
        ok r)
      ops
  in
  results

(* ---- running the vector files ---- *)

let scenarios file =
  let doc = read_json file in
  let runner =
    match str (member "kind" doc) with
    | "mail" -> run_mail
    | "dispatch" -> run_dispatch
    | "codex" -> run_codex
    | "pi" -> run_pi
    | k -> failwith k
  in
  List.map
    (fun sc ->
      let name = str (member "name" sc) in
      ( name,
        `Quick,
        fun () ->
          let ops = to_list (member "ops" sc)
          and expect = to_list (member "expect" sc) in
          let got = runner ops in
          Alcotest.(check int)
            (name ^ ": results") (List.length expect) (List.length got);
          List.iteri
            (fun i (e, g) ->
              if norm e <> norm g then
                Alcotest.failf "%s, op %d (%s):\nexpected %s\ngot      %s" name
                  i
                  (show (List.nth ops i))
                  (show e) (show g))
            (List.combine expect got) ))
    (to_list (member "scenarios" doc))

let alpha =
  ident
    (`Assoc
       [
         ("id", `String "alpha");
         ("created", `Float 1.0);
         ("agent", `String "codex");
       ])

let beta =
  ident
    (`Assoc
       [
         ("id", `String "beta");
         ("created", `Float 2.0);
         ("agent", `String "claude");
       ])

let test_private_files () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  ignore
    (Mail.Agent.send mail ~source:alpha ~target:beta ~kind:"message" ~text:"x"
       ~live:(live_list [ alpha; beta ]) ());
  let mode p = (Unix.stat p).Unix.st_perm in
  Alcotest.(check int) "file 0600" 0o600 (mode file);
  Alcotest.(check int) "dir 0700" 0o700 (mode (Filename.dirname file));
  Alcotest.(check (list string))
    "no temporary file left"
    [ "agent-mail.json"; "agent-mail.json.lock" ]
    (list_dir (Filename.dirname file))

let test_storage_unavailable () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  Mesh_mail_fs.mkdir_p (Filename.dirname file);
  Unix.chmod (Filename.dirname file) 0o500;
  Fun.protect
    ~finally:(fun () -> Unix.chmod (Filename.dirname file) 0o700)
    (fun () ->
      if Unix.geteuid () <> 0 then
        match
          Mail.Agent.send mail ~source:alpha ~target:beta ~kind:"message"
            ~text:"x" ~live:(live_list [ alpha; beta ]) ()
        with
        | Error (Mail.Storage _) -> ()
        | _ -> Alcotest.fail "expected a storage error")

let test_global_capacity () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  let recipient n =
    ident
      (`Assoc
         [
           ("id", `String (Printf.sprintf "recipient-%d" n));
           ("created", `Int (n + 2));
           ("agent", `String "claude");
         ])
  in
  let filled = List.init 8 recipient and spare = recipient 8 in
  let live = live_list (alpha :: spare :: filled) in
  let checked = function
    | Ok value -> value
    | Error error -> Alcotest.fail (Mail.error_message error)
  in
  let send target text =
    Mail.Agent.send mail ~source:alpha ~target ~kind:"message" ~text ~live ()
  in
  let read target (receipt : Mail.receipt) =
    Mail.Agent.read mail ~target
      ~message_id:(Hex32.to_string receipt.id)
      ~live ()
  in
  Fun.protect
    ~finally:(fun () ->
      let config = Filename.dirname file in
      if Sys.file_exists config then (
        Array.iter
          (fun name -> Sys.remove (Filename.concat config name))
          (Sys.readdir config);
        Unix.rmdir config);
      Unix.rmdir root)
    (fun () ->
      let receipts =
        List.map
          (fun target ->
            let first = checked (send target "first") in
            let pending =
              match read target first with
              | Error (Mail.Consent_pending pending) -> pending
              | _ -> Alcotest.fail "expected a pending consent request"
            in
            (* Give each pair a policy so the consent limit cannot refuse the
               final send independently of the global message limit. *)
            ignore
              (checked
                 (Mail.Owner.decide mail
                    ~request_id:(Hex32.to_string pending.id)
                    ~decision:"always" ()));
            let rest =
              List.init 31 (fun i ->
                  checked (send target (Printf.sprintf "message %d" (i + 2))))
            in
            (target, first :: rest))
          filled
      in
      let before = slurp file in
      Alcotest.(check bool)
        "257th message, to an empty inbox, is refused" true
        (send spare "over the global limit" = Error Mail.Full);
      Alcotest.(check string)
        "the refusal leaves the file intact" before (slurp file);
      List.iter
        (fun (target, sent) ->
          let inbox = checked (Mail.Agent.inbox mail ~target ~live) in
          Alcotest.(check (list string))
            "each full inbox retains all its messages"
            (List.map (fun (m : Mail.receipt) -> Hex32.to_string m.id) sent)
            (List.map
               (fun (m : Mail.inbox_entry) -> Hex32.to_string m.id)
               inbox))
        receipts;
      let target, sent = List.hd receipts in
      let first = List.hd sent in
      Alcotest.(check string)
        "the oldest text is still readable" "first"
        (Text.to_string (checked (read target first)).text);
      let id = Hex32.to_string first.id in
      Alcotest.(check (list string))
        "acknowledging one message releases a slot" [ id ]
        (checked (Mail.Agent.acknowledge mail ~target ~ids:[ id ] ~live));
      let accepted = checked (send spare "now there is room") in
      Alcotest.(check int)
        "the refused send consumed no sequence" 257 accepted.seq)

let test_default_token () =
  let a = Mail.default_token () and b = Mail.default_token () in
  Alcotest.(check bool)
    "32 hex digits, distinct" true
    (String.length (Hex32.to_string a) = 32 && not (Hex32.equal a b))

let test_consent_refuses_newer_mailbox () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  let dir = Filename.dirname file in
  let bytes = "{\"version\": 99, \"future\": []}\n" in
  write_file file bytes;
  Fun.protect
    ~finally:(fun () ->
      Array.iter
        (fun name -> Unix.unlink (Filename.concat dir name))
        (Sys.readdir dir);
      Unix.rmdir dir;
      Unix.rmdir root)
    (fun () ->
      (match Mail.Owner.consent_projection mail with
      | Error (Mail.Storage message) ->
          Alcotest.(check string)
            "newer version refusal"
            "Agent messages were written by a newer version, refusing to \
             change them"
            message
      | _ -> Alcotest.fail "expected a storage refusal");
      Alcotest.(check string) "original bytes remain" bytes (slurp file))

let test_smart_constructors () =
  Alcotest.(check bool)
    "upper-case hex refused" true
    (Hex32.of_string (String.uppercase_ascii (hex 255)) = None);
  Alcotest.(check bool)
    "name of 49 characters refused" true
    (Name.of_string (String.make 49 'a') = None);
  Alcotest.(check bool)
    "NaN is not a stamp" true
    (Stamp.of_float nan = None && Stamp.of_json (`Float infinity) = None);
  Alcotest.(check bool)
    "integer stamp equals its float" true
    (Stamp.equal
       (Option.get (Stamp.of_json (`Int 2)))
       (Option.get (Stamp.of_float 2.0)));
  Alcotest.(check bool)
    "text of 8193 bytes refused" true
    (Text.of_string (String.make 8193 'a') = None);
  Alcotest.(check bool)
    "invalid UTF-8 text refused" true
    (Text.of_string "\xff" = None);
  Alcotest.(check bool)
    "identity with an extra key refused" true
    (Identity.of_json
       (`Assoc
          [
            ("id", `String "a");
            ("created", `Int 1);
            ("agent", `String "x");
            ("nonce", `Null);
          ])
    = None)

let test_codex_queue_settings () =
  let module Q = Wake.Codex_queue in
  let values = ref [] in
  let getenv key = List.assoc_opt key !values in
  let check_settings limit timeout =
    Alcotest.(check int) "tracked" limit (Q.limit getenv);
    Alcotest.(check (float 0.)) "timeout" timeout (Q.timeout_seconds getenv)
  in
  check_settings 1024 15.;
  let set limit timeout =
    values :=
      [ ("MESH_CODEX_QUEUE_MAX_TRACKED", limit);
        ("MESH_CODEX_QUEUE_TIMEOUT_SECONDS", timeout) ]
  in
  set " 12 " " 2.5 ";
  check_settings 12 2.5;
  set "" "nan";
  check_settings 1024 15.;
  set "1025" "60";
  check_settings 1024 60.

let test_codex_queue_enabled () =
  let enabled v = Wake.Codex_queue.enabled (fun _ -> v) in
  Alcotest.(check bool) "unset" true (enabled None);
  Alcotest.(check bool) "0 turns it off" false (enabled (Some "0"));
  List.iter
    (fun v ->
      Alcotest.(check bool)
        (Printf.sprintf "%S leaves it on" v)
        true
        (enabled (Some v)))
    [ "false"; "1"; ""; " 0" ]

(* The account home [verify] returns is the CODEX_HOME [codex queue] runs
   with: none for the default account (the environment as it is), the
   target's own home for an alias, and nothing run for a home that is not a
   plain absolute folder. *)
let test_codex_queue_account_home () =
  let root = tmpdir () in
  let thread = "0e6c0000-1111-4222-8333-444444444444" in
  let homes = ref [] and runs = ref [] in
  let queue =
    Wake.Codex_queue.create
      {
        Wake.Codex_queue.path = Filename.concat root "codex-queue.json";
        base_environment =
          (fun () ->
            [
              ("PATH", "/usr/bin");
              ("HOME", "/h");
              ("CODEX_HOME", "/h/server-codex");
              ("MESH_X", "no");
            ]);
        verify =
          (fun ~name ~created:_ ->
            Option.map
              (fun home -> (thread, home))
              (List.assoc_opt (Name.to_string name) !homes));
        run =
          (fun ~binary:_ ~thread:_ ~environment ->
            runs := environment :: !runs;
            true);
        which_codex = (fun ~path:_ -> Some "/usr/bin/codex");
        clock = (fun () -> 100.);
        (* 10 s further at every read: never throttled *)
        monotonic =
          (let t = ref 0. in
           fun () ->
             t := !t +. 10.;
             !t);
        log = ignore;
      }
  in
  let post name n =
    Wake.Codex_queue.post queue
      {
        Wake.name = Option.get (Name.of_string name);
        created = Option.get (Stamp.of_float 2.0);
        agent = "codex";
        notification_id = Option.get (Hex32.of_string (hex n));
        count = 1;
        through_seq = n;
        extras = [];
      }
      ~thread:(Some thread)
  in
  homes :=
    [
      ("default", None);
      ("work", Some "/accounts/work/.codex");
      ("relative", Some "accounts/work/.codex");
      ("dotted", Some "/accounts/../other/.codex");
    ];
  let accepted (r : Wake.reply) = r.ok && r.accepted in
  Alcotest.(check bool)
    "default target woken" true
    (accepted (post "default" 1));
  Alcotest.(check (list (pair string string)))
    "default target: the allow-listed environment as it is"
    [ ("PATH", "/usr/bin"); ("HOME", "/h"); ("CODEX_HOME", "/h/server-codex") ]
    (List.hd !runs);
  Alcotest.(check bool) "alias target woken" true (accepted (post "work" 2));
  Alcotest.(check (list (pair string string)))
    "alias target: its own home in place of any other"
    [
      ("PATH", "/usr/bin");
      ("HOME", "/h");
      ("CODEX_HOME", "/accounts/work/.codex");
    ]
    (List.hd !runs);
  List.iteri
    (fun i name ->
      let r = post name (3 + i) in
      Alcotest.(check (option string))
        (name ^ " home refused") (Some "stale_incarnation") r.reason)
    [ "relative"; "dotted"; "unknown" ];
  Alcotest.(check int) "nothing run for a refused home" 2 (List.length !runs)

(* A listing read before an incarnation was created cannot show it: pruning
   by that listing keeps its mail, and still drops the mail of an incarnation
   that existed then and is gone. *)
let test_prune_keeps_newer_than_listing () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  let session id created =
    ident
      (`Assoc
         [
           ("id", `String id);
           ("created", `Float created);
           ("agent", `String "claude");
         ])
  in
  let gone = session "gone" 3.0 and newer = session "newer" 50.0 in
  (* every fixture incarnation is live while the mail is sent: nothing is
     pruned before the finite-cutoff call *)
  let all_live = live_list [ alpha; gone; newer ] in
  let send target =
    match
      Mail.Agent.send mail ~source:alpha ~target ~kind:"message" ~text:"x"
        ~live:all_live ()
    with
    | Ok _ -> ()
    | Error e -> Alcotest.fail (Mail.error_message e)
  in
  send gone;
  send newer;
  (* the listing of a concurrent request, read at 10.0 before [newer] was
     created, prunes when it gets the lock *)
  (match
     Mail.Agent.inbox mail ~target:alpha
       ~live:(Mail.Live.make ~listed_at:10.0 [ alpha ])
   with
  | Ok _ -> ()
  | Error e -> Alcotest.fail (Mail.error_message e));
  (* the file as that call left it, without another pruning operation *)
  let targets =
    match Yojson.Safe.from_file file with
    | `Assoc fields -> (
        match List.assoc_opt "messages" fields with
        | Some (`List l) ->
            List.map
              (fun m ->
                match m with
                | `Assoc f -> (
                    match List.assoc_opt "target" f with
                    | Some (`Assoc t) -> (
                        match List.assoc_opt "id" t with
                        | Some (`String id) -> id
                        | _ -> Alcotest.fail "target without id")
                    | _ -> Alcotest.fail "message without target")
                | _ -> Alcotest.fail "message not an object")
              l
        | _ -> Alcotest.fail "no messages list")
    | _ -> Alcotest.fail "mail file not an object"
  in
  Alcotest.(check (list string))
    "the newer incarnation keeps its message, the gone one's is pruned"
    [ "newer" ] targets

let test_transfer_waits_for_mail_lock () =
  let root = tmpdir () in
  let mail, file, _, _ = make_mail root in
  let old_ = ident (`Assoc [ ("id", `String "old"); ("created", `Int 3); ("agent", `String "claude") ]) in
  let new_ = ident (`Assoc [ ("id", `String "new"); ("created", `Int 4); ("agent", `String "claude") ]) in
  (match
     Mail.Agent.send mail ~source:alpha ~target:old_ ~kind:"message" ~text:"x"
       ~live:(live_list [ alpha; old_ ]) ()
   with
  | Ok _ -> ()
  | Error e -> Alcotest.fail (Mail.error_message e));
  let lock_fd =
    Unix.openfile (file ^ ".lock") [ Unix.O_RDWR; Unix.O_CREAT; Unix.O_CLOEXEC ] 0o600
  in
  Alcotest.(check bool) "test owns the mailbox flock" true (flock_try lock_fd);
  let contention_r, contention_w = Unix.pipe ()
  and result_r, result_w = Unix.pipe () in
  let spawn_transfer () =
    match Unix.fork () with
    | 0 ->
        Unix.close contention_r;
        Unix.close result_r;
        (* The child must not keep the parent's locked open file description alive. *)
        Unix.close lock_fd;
        let probe =
          Unix.openfile (file ^ ".lock") [ Unix.O_RDWR; Unix.O_CLOEXEC ] 0
        in
        let contended = not (flock_try probe) in
        Unix.close probe;
        ignore (Unix.write_substring contention_w (if contended then "b" else "u") 0 1);
        let result =
          match Mail.Maintenance.transfer_incarnation mail ~old_ ~new_ with
          | Ok true -> "1"
          | Ok false -> "0"
          | Error _ -> "e"
        in
        ignore (Unix.write_substring result_w result 0 1);
        Unix._exit 0
    | pid -> pid
  in
  let children = [ spawn_transfer (); spawn_transfer () ] in
  Unix.close contention_w;
  Unix.close result_w;
  let read_with_timeout fd timeout label =
    let ready, _, _ = Unix.select [ fd ] [] [] timeout in
    Alcotest.(check bool) label true (ready <> []);
    let byte = Bytes.create 1 in
    Alcotest.(check int) (label ^ " byte") 1 (Unix.read fd byte 0 1);
    Bytes.get byte 0
  in
  let wait_child pid =
    let deadline = Unix.gettimeofday () +. 2. in
    let rec poll () =
      match Unix.waitpid [ Unix.WNOHANG ] pid with
      | exception Unix.Unix_error (Unix.EINTR, _, _) -> poll ()
      | found, status ->
          if found <> 0 then status
          else if Unix.gettimeofday () < deadline then (
            Unix.sleepf 0.01;
            poll ())
          else (
            Unix.kill pid Sys.sigkill;
            snd (Unix.waitpid [] pid))
    in
    poll ()
  in
  Fun.protect
    ~finally:(fun () ->
      (try Unix.close lock_fd with _ -> ());
      List.iter (fun pid -> try ignore (wait_child pid) with _ -> ()) children;
      List.iter (fun fd -> try Unix.close fd with _ -> ()) [ contention_r; result_r ])
    (fun () ->
      let acknowledgements =
        [ read_with_timeout contention_r 2. "first child observed flock contention";
          read_with_timeout contention_r 2. "second child observed flock contention" ]
      in
      Alcotest.(check (list char)) "both child transfers saw the held lock"
        [ 'b'; 'b' ] (List.sort compare acknowledgements);
      Unix.sleepf 0.05;
      let ready, _, _ = Unix.select [ result_r ] [] [] 0. in
      Alcotest.(check bool)
        "transfer remains blocked while another process owns the lock" false
        (ready <> []);
      Unix.close lock_fd;
      let outcomes =
        [ read_with_timeout result_r 2. "first transfer finishes after release";
          read_with_timeout result_r 2. "second transfer finishes after release" ]
      in
      Alcotest.(check (list char)) "serialized transfers have one change and one no-op"
        [ '0'; '1' ] (List.sort compare outcomes);
      match Yojson.Safe.from_file file with
      | `Assoc fields -> (
          match List.assoc_opt "messages" fields with
          | Some (`List [ `Assoc message ]) ->
              Alcotest.(check bool) "the old identity was replaced under the lock" true
                (List.assoc_opt "target" message = Some (Identity.to_json new_))
          | _ -> Alcotest.fail "expected one transferred message")
      | _ -> Alcotest.fail "invalid mailbox state")

let () =
  Alcotest.run "agent_mail"
    (( "properties",
       [
         ("private files", `Quick, test_private_files);
         ("storage unavailable", `Quick, test_storage_unavailable);
         ( "consent refuses a newer mailbox",
           `Quick,
           test_consent_refuses_newer_mailbox );
         ("global capacity across inboxes", `Quick, test_global_capacity);
         ( "pruning keeps incarnations newer than the listing",
           `Quick,
           test_prune_keeps_newer_than_listing );
         ( "concurrent transfers serialize on the cross-process mailbox lock",
           `Quick,
           test_transfer_waits_for_mail_lock );
         ("default token", `Quick, test_default_token);
         ("smart constructors", `Quick, test_smart_constructors);
         ("codex queue enabled flag", `Quick, test_codex_queue_enabled);
         ("codex queue settings", `Quick, test_codex_queue_settings);
         ("codex queue account home", `Quick, test_codex_queue_account_home);
       ] )
    :: List.map
         (fun f -> ("vectors " ^ f, scenarios (Filename.concat "vectors" f)))
         [ "mail.json"; "dispatch.json"; "codex-queue.json"; "pi-wake.json" ])
