(******************************************************************************)
(*                                                                            *)
(* SPDX-License-Identifier: AGPL-3.0-or-later                                 *)
(* Copyright (c) 2026 Atacama <contact@atacama.tech>                          *)
(*                                                                            *)
(******************************************************************************)

(* The session-request store (Session_request_db) and the execution of an approved request
   (Front_session_actions.run_scheduled):

   - every operation of the SQLite store against the state machine of Mesh_server_state.Session_requests,
     itself checked against sessionrequests.py: the same scripted calls with the same clock, ids and lease
     secrets, compared answer by answer and listing by listing;
   - the custody checks, the set-aside of a damaged database and the restart barrier on open;
   - the tasks, with a scripted PTY host and a double of the effects that are not native yet (a launch that
     succeeds, a listing with no agent): an approved create runs once and completes, a restart without its
     agent fails as server.py records it, and on Unwired an approval fails closed. *)

module Db = Session_request_db
module SR = Mesh_server_state.Session_requests

type json = Yojson.Safe.t

let scratch () =
  let dir = Filename.temp_dir "session-requests-" "" in
  Unix.chmod dir 0o700;
  dir

let rec remove path =
  match Unix.lstat path with
  | { st_kind = Unix.S_DIR; _ } ->
      Array.iter (fun n -> remove (Filename.concat path n)) (Sys.readdir path);
      Unix.rmdir path
  | _ -> Unix.unlink path
  | exception Unix.Unix_error _ -> ()

let json = Alcotest.testable (fun f j -> Format.pp_print_string f (Yojson.Safe.to_string j)) ( = )

(* ---- the store against the state machine ---- *)

type world = {
  db : Db.t;
  mutable oracle : SR.t;
  clock : float ref;
  next : string ref;  (* the token both draw next *)
  mutable count : int;
}

let token_of i n = (* deterministic URL-safe tokens of the right lengths *) Printf.sprintf "t%0*d" (n - 1) i

let fresh w n =
  w.count <- w.count + 1;
  w.next := token_of w.count n;
  !(w.next)

let now w = Option.get (Mesh_server_state.Instant.of_seconds !(w.clock))
let public = G7b_action_routes.public
let view_json v = SR.public_to_yojson v

let source id created agent =
  `Assoc [ ("agent", `String agent); ("created", `Float created); ("cwd", `String "/home/u"); ("id", `String id) ]

let src v = Option.get (SR.Source.of_yojson v)
let enabled = [ "claude"; "codex"; "pi"; "opencode"; "codex-yolo" ]
let resumable = [ "claude"; "codex"; "opencode" ]

let compare_lists w label =
  let db = List.map public (Db.pending w.db) in
  let o, views = SR.pending w.oracle ~now:(now w) in
  w.oracle <- o;
  Alcotest.check (Alcotest.list json) (label ^ ": pending") (List.map view_json views) db;
  let db = List.map public (Db.approved w.db) in
  let o, views = SR.approved w.oracle ~now:(now w) in
  w.oracle <- o;
  Alcotest.check (Alcotest.list json) (label ^ ": approved") (List.map view_json views) db

let opt_view = function Some v -> view_json v | None -> `Null
let opt_row = function Some r -> public r | None -> `Null

let create w label ?current ?conversation ?binding ?(unique = false) s body =
  let id = fresh w 24 in
  let db =
    Db.create w.db ~source:s body ~enabled_agent:(fun p -> List.mem p enabled) ~resumable:(fun a -> List.mem a resumable)
      ?current_account:current ?conversation ?switch_binding:binding ~unique_active_switch:unique ()
  in
  let oracle =
    SR.create w.oracle ~now:(now w) ~id:(Option.get (SR.Request_id.of_token id)) ~source:(src s) ~body
      ~enabled_agents:enabled ~resumable
      ?current_account:(Option.bind current SR.Account.of_string)
      ?conversation ?switch_binding:binding ~unique_active_switch:unique ()
  in
  (match (db, oracle) with
  | Ok row, Ok (o, v) ->
      w.oracle <- o;
      Alcotest.check json (label ^ ": created") (view_json v) (public row)
  | Error m, Error e -> Alcotest.(check string) (label ^ ": refused") (SR.error_message e) m
  | Ok row, Error e -> Alcotest.failf "%s: the store created %s, the machine refused %s" label (Yojson.Safe.to_string row) (SR.error_message e)
  | Error m, Ok _ -> Alcotest.failf "%s: the store refused %s, the machine created" label m);
  compare_lists w label;
  match db with Ok row -> (match G7b_py.item row "id" with `String id -> id | _ -> "") | Error _ -> ""

let status w label id =
  let o, v = SR.status w.oracle ~now:(now w) ~id:(SR.Request_id.key id) in
  w.oracle <- o;
  Alcotest.check json (label ^ ": status") (opt_view v) (opt_row (Db.status w.db id))

let own w label id s =
  let o, v = SR.own w.oracle ~now:(now w) ~id:(SR.Request_id.key id) ~source:(src s) in
  w.oracle <- o;
  Alcotest.check json (label ^ ": own") (opt_view v) (opt_row (Db.own w.db id s))

(* the secret a claim draws, or the one presented for a renewal *)
let claim w label id tab ?nonce () =
  let secret = fresh w 32 in
  let db = Db.claim w.db id ~tab_nonce:tab ~claim_nonce:nonce in
  match SR.Tab_nonce.of_string tab with
  | None ->
      Alcotest.(check bool) (label ^ ": tab refused") true (db = Error "Invalid tab identity");
      None
  | Some tab_nonce ->
      let o, grant =
        SR.claim w.oracle ~now:(now w) ~id:(SR.Request_id.key id) ~tab_nonce
          ?claim_nonce:(Option.map SR.Lease_secret.key nonce) ~fresh:(Option.get (SR.Lease_secret.of_token secret)) ()
      in
      w.oracle <- o;
      let expected =
        match grant with
        | Some g ->
            `Assoc
              [
                ("request", view_json g.request); ("tab_nonce", `String tab);
                ("claim_nonce", `String (SR.Lease_secret.to_string g.claim_nonce));
                ("lease_expires_at", `Float g.lease_expires_at);
              ]
        | None -> `Null
      in
      let got =
        match db with
        | Ok (Some c) -> (
            match Db.claim_json c with
            | `Assoc l -> `Assoc (List.map (fun (k, v) -> if k = "request" then (k, public v) else (k, v)) l)
            | j -> j)
        | Ok None -> `Null
        | Error m -> `String m
      in
      Alcotest.check json (label ^ ": claim") expected got;
      compare_lists w label;
      Option.map (fun (g : SR.grant) -> SR.Lease_secret.to_string g.claim_nonce) grant

let refusal_name = function
  | `Missing -> "missing"
  | `Lease_lost -> "lease-lost"
  | `Conflict -> "decision-conflict"
  | `Invalid -> "decision-invalid"

(* [refused]: the reason the store must give when it declines the decision, [None] when it records it *)
let decide w label id ~approve nonce ?options ?revision ?refused () =
  let o, v =
    SR.decide w.oracle ~now:(now w) ~id:(SR.Request_id.key id) ~approve ~claim_nonce:(SR.Lease_secret.key nonce)
      ?approved_options:options ?options_revision:revision ()
  in
  w.oracle <- o;
  let db =
    Db.decide w.db id ~approve ~claim_nonce:nonce ~approved_options:options
      ~options_revision:(match revision with Some r -> `String r | None -> `Null)
  in
  Alcotest.(check (option string)) (label ^ ": refusal") refused (match db with Ok _ -> None | Error r -> Some (refusal_name r));
  Alcotest.check json (label ^ ": decide") (opt_view v) (opt_row (Result.to_option db));
  let o, v = SR.existing_decision w.oracle ~now:(now w) ~id:(SR.Request_id.key id) ~approve ~claim_nonce:(SR.Lease_secret.key nonce) in
  w.oracle <- o;
  Alcotest.check json (label ^ ": existing decision") (opt_view v) (opt_row (Db.existing_decision w.db id ~approve ~claim_nonce:nonce));
  compare_lists w label

let execute w label id ?result ?error ?(detail = []) () =
  let o, v = SR.begin_execution w.oracle ~now:(now w) ~id:(SR.Request_id.key id) in
  w.oracle <- o;
  let db = Db.begin_execution w.db id in
  Alcotest.check json (label ^ ": begin") (opt_view (Option.map fst v))
    (opt_row (Option.map (function `Assoc l -> `Assoc (List.remove_assoc "_approved_options" l) | j -> j) db));
  (match (v, db) with
  | Some (_, Some options), Some row ->
      Alcotest.check json (label ^ ": the approved options")
        (`List (List.map (fun s -> `String s) options))
        (G7b_py.item row "_approved_options")
  | _ -> ());
  let o, v = SR.finish w.oracle ~now:(now w) ~id:(SR.Request_id.key id) ?result ?error ~detail () in
  w.oracle <- o;
  Alcotest.check json (label ^ ": finish") (opt_view v) (opt_row (Db.finish w.db id ~result ~error ~detail));
  compare_lists w label

let with_world f =
  let dir = scratch () in
  let clock = ref 1_700_000_000.25 and next = ref "" in
  let db =
    match
      Db.open_store ~clock:(fun () -> !clock) ~token:(fun _ -> !next) ~retain_terminal:(fun _ -> false)
        (Filename.concat dir "session-requests.sqlite3")
    with
    | Ok db -> db
    | Error _ -> Alcotest.fail "open"
  in
  Fun.protect
    ~finally:(fun () ->
      Db.close db;
      remove dir)
    (fun () -> f { db; oracle = SR.empty (); clock; next; count = 0 })

let tab c = String.make 32 c
let rev c = String.make 64 c

let binding ?(backend = "claude") ?(conversation = "11111111-2222-4333-8444-555555555555") ?initiator ~from ~target () =
  `Assoc
    ([
       ("backend", `String backend); ("conversation", `String conversation); ("agent_pid", `Int 42);
       ("agent_start", `String "1234");
       ("source", `Assoc [ ("id", `String from); ("context_revision", `String (rev 'a')) ]);
       ("target", `Assoc [ ("id", `String target); ("context_revision", `String (rev 'b')) ]);
     ]
    @ match initiator with Some i -> [ ("initiator", `String i) ] | None -> [])

let against_the_machine () =
  with_world @@ fun w ->
  let a1 = source "agent1" 1_700_000_000.5 "claude" and a2 = source "agent2" 1_700_000_001. "codex" in
  let pi = source "pi1" 1_700_000_002. "pi" and oc = source "oc1" 1_700_000_003. "opencode" in
  let shell = source "sh1" 1_700_000_004. "shell" in
  let b l = `Assoc l and s x = `String x in
  (* every refusal of the body, in Python's order *)
  List.iteri
    (fun i (who, body, current, conversation, bind) ->
      ignore (create w (Printf.sprintf "refusal %d" i) ?current ?conversation ?binding:bind who body))
    [
      (a1, `List [], None, None, None); (a1, b [ ("action", s "restart"); ("x", `Int 1) ], None, None, None);
      (a1, b [ ("action", s "explode") ], None, None, None); (a1, b [], None, None, None);
      (a1, b [ ("action", s "switch_account"); ("account", s "work"); ("model", s "m") ], Some "default", None, None);
      (a1, b [ ("action", s "switch_account"); ("account", s "Work") ], Some "default", None, None);
      (shell, b [ ("action", s "switch_account"); ("account", s "work") ], Some "default", None, None);
      (a1, b [ ("action", s "switch_account"); ("account", s "work") ], None, None, None);
      (a1, b [ ("action", s "switch_account"); ("account", s "work") ], Some "work", None, None);
      (pi, b [ ("action", s "switch_account"); ("account", s "work") ], Some "default", None, None);
      (oc, b [ ("action", s "switch_account"); ("account", s "work") ], Some "other", None, None);
      ( a1, b [ ("action", s "switch_account"); ("account", s "work") ], Some "default", None,
        Some (binding ~from:"default" ~target:"elsewhere" ()) );
      ( a1, b [ ("action", s "switch_account"); ("account", s "work") ], Some "default", None,
        Some (binding ~initiator:"agent" ~from:"default" ~target:"work" ()) );
      ( oc, b [ ("action", s "switch_account"); ("account", s "work") ], Some "other", None,
        Some (binding ~backend:"opencode" ~from:"other" ~target:"work" ()) );
      (a1, b [ ("action", s "restart"); ("account", s "work") ], None, None, None);
      (a1, b [ ("action", s "restart") ], None, None, Some (binding ~from:"default" ~target:"work" ()));
      (a1, b [ ("action", s "restart"); ("model", s "-bad") ], None, None, None);
      (a1, b [ ("action", s "restart"); ("model", `Int 3) ], None, None, None);
      (a1, b [ ("action", s "settings"); ("model", s "m") ], None, None, None);
      (pi, b [ ("action", s "settings"); ("model", s "m") ], None, Some "c", None);
      (a1, b [ ("action", s "settings"); ("model", s "m"); ("name", s "x") ], None, Some "c", None);
      (a1, b [ ("action", s "settings"); ("effort", s "max") ], None, Some "c", None);
      (a1, b [ ("action", s "settings"); ("model", `Null) ], None, Some "c", None);
      (a1, b [ ("action", s "settings") ], None, Some "c", None);
      (a1, b [ ("action", s "restart"); ("effort", s "low") ], None, None, None);
      (a1, b [ ("action", s "create"); ("preset", `List []) ], None, None, None);
      (a1, b [ ("action", s "create"); ("preset", s "codex-yolo"); ("command", s "echo hi") ], None, None, None);
      (a1, b [ ("action", s "create"); ("preset", s "nope") ], None, None, None);
      (a1, b [ ("action", s "create"); ("preset", s "claude"); ("name", s "bad name") ], None, None, None);
      (a1, b [ ("action", s "restart"); ("preset", s "claude") ], None, None, None);
      (pi, b [ ("action", s "restart") ], None, None, None);
    ];
  (* each kind of request *)
  let restart = create w "restart" a1 (b [ ("action", s "restart"); ("model", s "opus") ]) in
  let created = create w "create" a1 (b [ ("action", s "create"); ("preset", s "codex"); ("name", s "helper") ]) in
  let settings = create w "settings" a2 ~conversation:"conv-1" (b [ ("action", s "settings"); ("effort", s "high") ]) in
  let legacy = create w "legacy switch" a2 ~current:"default" (b [ ("action", s "switch_account"); ("account", s "work") ]) in
  let native =
    create w "native switch" a1 ~current:"default" ~unique:true
      ~binding:(binding ~initiator:"operator" ~from:"default" ~target:"work" ())
      (b [ ("action", s "switch_account"); ("account", s "work") ])
  in
  ignore
    (create w "second switch" a1 ~current:"default" ~unique:true
       ~binding:(binding ~from:"default" ~target:"work" ())
       (b [ ("action", s "switch_account"); ("account", s "work") ]));
  own w "own" restart a1;
  own w "own, another source" restart a2;
  own w "own, created as an int" restart (source "agent1" 1_700_000_000.5 "claude");
  status w "status unknown" "nobody";
  (* leases *)
  ignore (claim w "bad tab" restart "ABC" ());
  let secret = Option.get (claim w "claim" restart (tab 'a') ()) in
  ignore (claim w "claim again" restart (tab 'a') ());
  ignore (claim w "renew, other tab" restart (tab 'b') ~nonce:secret ());
  ignore (claim w "renew, wrong secret" restart (tab 'a') ~nonce:"x" ());
  ignore (claim w "renew, non-ASCII" restart (tab 'a') ~nonce:"\xc3\xa9" ());
  ignore (claim w "renew" restart (tab 'a') ~nonce:secret ());
  ignore (claim w "secret for a pending request" created (tab 'a') ~nonce:secret ());
  decide w "decide on a pending request" created ~approve:true "nope" ~refused:"lease-lost" ();
  decide w "decide on a request that is not there" "nobody" ~approve:true "nope" ~refused:"missing" ();
  decide w "decide with another secret" restart ~approve:true "nope" ~refused:"lease-lost" ();
  decide w "approve" restart ~approve:true secret ();
  decide w "approve again" restart ~approve:true secret ();
  decide w "reject after the approval" restart ~approve:false secret ~refused:"decision-conflict" ();
  decide w "another secret after the approval" restart ~approve:true "nope" ~refused:"decision-conflict" ();
  execute w "restart runs" restart ~result:(`Assoc [ ("id", s "agent1") ]) ();
  execute w "runs once" restart ~result:(`Assoc [ ("id", s "x") ]) ();
  let c = Option.get (claim w "claim create" created (tab 'c') ()) in
  decide w "approve a create without options" created ~approve:true c ~refused:"decision-invalid" ();
  decide w "approve a create without a revision" created ~approve:true c ~options:[ "--x" ] ~refused:"decision-invalid" ();
  decide w "approve a create" created ~approve:true c ~options:[ "--x"; "é" ] ~revision:"r1" ();
  execute w "create fails" created ~error:"Action failed"
    ~detail:[ ("code", s "c"); ("error", s "first"); ("id", s "n") ] ();
  let st = Option.get (claim w "claim settings" settings (tab 'd') ()) in
  decide w "approve settings" settings ~approve:true st ();
  status w "settings approved" settings;
  let n = Option.get (claim w "claim native" native (tab 'e') ()) in
  decide w "approve native" native ~approve:true n ();
  status w "native approved" native;
  let l = Option.get (claim w "claim legacy" legacy (tab 'f') ()) in
  decide w "reject legacy" legacy ~approve:false l ();
  status w "legacy rejected" legacy;
  (* time: a lease expires, an approval expires, pending requests expire, terminal ones too *)
  let late = create w "late" a2 (b [ ("action", s "restart") ]) in
  let lease = Option.get (claim w "claim late" late (tab '1') ()) in
  w.clock := !(w.clock) +. 46.;
  status w "lease expired" late;
  decide w "decide on an expired lease" late ~approve:true lease ~refused:"lease-lost" ();
  w.clock := !(w.clock) +. 900.;
  status w "approval expired" settings;
  status w "native expired" native;
  status w "pending expired" late;
  w.clock := !(w.clock) +. 901.;
  status w "terminal expired" restart;
  (* quotas *)
  for i = 0 to 16 do
    ignore (create w (Printf.sprintf "quota %d" i) a1 (b [ ("action", s "restart") ]))
  done;
  for i = 0 to 120 do
    let who = source (Printf.sprintf "s%d" i) 1_700_000_100. "codex" in
    ignore (create w (Printf.sprintf "global quota %d" i) who (b [ ("action", s "restart") ]))
  done

(* the terminal budget: 256 kept, the oldest evicted first *)
let terminal_budget () =
  with_world @@ fun w ->
  let ids =
    List.init 260 (fun i ->
        w.clock := !(w.clock) +. 0.5;
        let who = source (Printf.sprintf "b%d" (i mod 100)) 1_700_000_000. "codex" in
        let id = create w (Printf.sprintf "budget %d" i) who (`Assoc [ ("action", `String "restart") ]) in
        let secret = Option.get (claim w "budget claim" id (tab 'a') ()) in
        decide w "budget reject" id ~approve:false secret ();
        id)
  in
  List.iteri (fun i id -> if i < 6 || i > 254 then status w (Printf.sprintf "budget status %d" i) id) ids

let terminal_result_is_retained_when_fence_storage_is_inaccessible () =
  let check_case ~error block =
    let dir = scratch () in
    Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
    let conf_dir = Lifecycle_stores.conf_dir dir in
    let now = ref 10. in
    let retain_terminal = Front_session_actions.retain_terminal conf_dir in
    let store =
      match Db.open_store ~clock:(fun () -> !now) ~retain_terminal (Db.file conf_dir) with
      | Ok store -> store
      | Error (Db.Refused msg | Db.Unusable msg | Db.Held msg) -> Alcotest.fail msg
    in
    Fun.protect ~finally:(fun () -> Db.close store) @@ fun () ->
    let row =
      match
        Db.create store ~source:(source "source" 1. "codex")
          (`Assoc [ ("action", `String "restart") ])
          ~enabled_agent:(String.equal "codex") ~resumable:(String.equal "codex") ()
      with
      | Ok row -> row
      | Error msg -> Alcotest.fail msg
    in
    let id = match G7b_py.item row "id" with `String id -> id | _ -> Alcotest.fail "created request ID" in
    let claim = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
    let terminal =
      Result.get_ok
        (Db.decide store id ~approve:false ~claim_nonce:claim.claim_nonce
           ~approved_options:None ~options_revision:`Null)
    in
    Alcotest.check json "the rejection is terminal" (`String "rejected") (G7b_py.item terminal "state");
    Alcotest.check (Alcotest.option json) "terminal rejection is stored" (Some terminal) (Db.status store id);
    Alcotest.(check bool) "missing fence evidence is unprotected" false (retain_terminal id);
    let storage = Filename.concat dir "switch-fences" in
    block storage (fun () ->
        (match Unix.lstat (Filename.concat storage "probe.json") with
        | exception Unix.Unix_error (actual, _, _) ->
            Alcotest.(check string) "fence storage lookup error"
              (Unix.error_message error) (Unix.error_message actual)
        | _ -> Alcotest.fail "fence lookup should fail");
        now := !now +. 16. *. 60.;
        Alcotest.check (Alcotest.option json) "pruning retains the result"
          (Some terminal) (Db.status store id));
    Alcotest.check (Alcotest.option json) "pruning can resume after the storage is repaired"
      None (Db.status store id)
  in
  check_case ~error:Unix.ENOTDIR (fun path f ->
      Out_channel.with_open_bin path (fun oc -> output_string oc "unexpected file\n");
      Fun.protect ~finally:(fun () -> Unix.unlink path) f);
  if Unix.geteuid () <> 0 then
    check_case ~error:Unix.EACCES (fun path f ->
        Unix.mkdir path 0o000;
        Fun.protect
          ~finally:(fun () -> Unix.chmod path 0o700)
          f)

(* ---- opening ---- *)

let open_at path = Db.open_store ~retain_terminal:(fun _ -> false) path

let operator_restart_states () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "session-requests.sqlite3" in
  let with_store f =
    match open_at path with
    | Error _ -> Alcotest.fail "open"
    | Ok store -> Fun.protect ~finally:(fun () -> Db.close store) (fun () -> f store)
  in
  let id =
    with_store (fun store ->
        let resumable = String.equal "codex" in
        let source = `Assoc [ ("id", `String "a1"); ("created", `Float 1.); ("agent", `String "codex") ] in
        ignore (Result.get_ok (Db.create store ~source (`Assoc [ ("action", `String "restart") ])
          ~enabled_agent:resumable ~resumable ()));
        let row = Result.get_ok (Db.approve_operator_restart store ~source ~resumable) in
        Alcotest.(check int) "only the agent request is pending" 1 (List.length (Db.pending store));
        Alcotest.(check bool) "second operator restart refused" true
          (Result.is_error (Db.approve_operator_restart store ~source ~resumable));
        Alcotest.(check (list json)) "approved for startup" [ row ] (Db.approved store);
        match G7b_py.item row "id" with `String id -> id | _ -> Alcotest.fail "missing request id")
  in
  let stored_state expected =
    let db = Sqlite3.db_open ~mode:`READONLY path in
    Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) @@ fun () ->
    let states = ref [] in
    let result =
      Sqlite3.exec db
        ~cb:(fun row _ -> states := row.(0) :: !states)
        "SELECT state FROM session_requests WHERE state <> 'pending'"
    in
    Alcotest.(check bool) "state query succeeded" true (Sqlite3.Rc.is_success result);
    Alcotest.(check (list (option string))) "on-disk state" [ Some expected ] !states
  in
  stored_state "operator_restart_approved";
  with_store (fun store ->
      Alcotest.(check int) "reopened approval is scheduled once" 1 (List.length (Db.approved store));
      Alcotest.(check bool) "execution begins" true (Option.is_some (Db.begin_execution store id)));
  stored_state "operator_restart_executing";
  with_store (fun store ->
      let row = Option.get (Db.status store id) in
      Alcotest.check json "interrupted restart is uncertain" (`String "execution_unknown") (G7b_py.item row "state"))

let refused label expected path =
  match open_at path with
  | Error (Db.Refused m) -> Alcotest.(check string) label expected m
  | Error (Db.Unusable m) -> Alcotest.failf "%s: unusable %s" label m
  | Error (Db.Held m) -> Alcotest.failf "%s: held %s" label m
  | Ok db ->
      Db.close db;
      Alcotest.failf "%s: opened" label

let custody () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "session-requests.sqlite3" in
  Unix.chmod dir 0o755;
  refused "a shared directory" ("Configuration directory is not private: " ^ dir) path;
  Unix.chmod dir 0o700;
  Unix.symlink "/etc/hostname" path;
  refused "a symbolic link" ("Request storage is not a regular file: " ^ path) path;
  Unix.unlink path;
  Out_channel.with_open_gen [ Open_creat; Open_wronly ] 0o644 path ignore;
  Unix.chmod path 0o644;
  refused "a shared file" ("Request storage is not private: " ^ path) path;
  Unix.chmod path 0o600;
  (match open_at path with Ok db -> Db.close db | Error _ -> Alcotest.fail "an empty private file");
  Alcotest.(check int) "the file private" 0o600 (Unix.stat path).st_perm;
  (* a file that is not a database: set aside once, a new store made *)
  Out_channel.with_open_gen [ Open_trunc; Open_wronly ] 0o600 path (fun oc -> output_string oc (String.make 4096 'x'));
  (match open_at path with Ok db -> Db.close db | Error _ -> Alcotest.fail "a damaged file");
  let aside = Array.to_list (Sys.readdir dir) |> List.filter (String.starts_with ~prefix:"session-requests.sqlite3.corrupt-") in
  Alcotest.(check int) "set aside" 1 (List.length aside);
  (* the restart barrier: an execution in flight is unknown, a settings approval of an older server failed *)
  let db = Sqlite3.db_open path in
  let exec sql = ignore (Sqlite3.exec db sql) in
  exec
    "INSERT INTO session_requests (id, action, source_json, state, created_at) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaa', \
     'restart', '{}', 'executing', 1e10), ('bbbbbbbbbbbbbbbbbbbbbbbb', 'switch_account', '{}', 'pending', 1e10)";
  exec "DROP TRIGGER settings_legacy_insert";
  exec "INSERT INTO session_requests (id, action, source_json, state, created_at) VALUES ('cccccccccccccccccccccccc', 'settings', '{}', 'approved', 1e10)";
  ignore (Sqlite3.db_close db);
  match open_at path with
  | Error _ -> Alcotest.fail "reopen"
  | Ok store ->
      Fun.protect ~finally:(fun () -> Db.close store) @@ fun () ->
      let state id = G7b_py.item (Option.get (Db.status store id)) "state" and result id = G7b_py.item (Option.get (Db.status store id)) "result" in
      Alcotest.check json "unknown" (`String "execution_unknown") (state "aaaaaaaaaaaaaaaaaaaaaaaa");
      Alcotest.check json "unknown's result" (`Assoc [ ("error", `String "Execution result unknown after restart") ]) (result "aaaaaaaaaaaaaaaaaaaaaaaa");
      Alcotest.check json "pending kept" (`String "pending") (state "bbbbbbbbbbbbbbbbbbbbbbbb");
      Alcotest.check json "upgrade" (`Assoc [ ("error", `String "Settings approval invalidated during upgrade") ]) (result "cccccccccccccccccccccccc")

(* ---- the owner lock: one opener at a time, the restart barrier only by the owner ---- *)

let row_state path id =
  let db = Sqlite3.db_open ~mode:`READONLY path in
  Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) @@ fun () ->
  let found = ref None in
  ignore
    (Sqlite3.exec_not_null_no_headers db
       ~cb:(fun row -> found := Some row.(0))
       ("SELECT state FROM session_requests WHERE id = '" ^ id ^ "'"));
  !found

let set_executing path id =
  let db = Sqlite3.db_open path in
  Sqlite3.busy_timeout db 5000;
  Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) @@ fun () ->
  match
    Sqlite3.exec db
      ("INSERT INTO session_requests (id, action, source_json, state, created_at) VALUES ('" ^ id
     ^ "', 'restart', '{}', 'executing', 1e10)")
  with
  | Sqlite3.Rc.OK -> ()
  | rc -> Alcotest.failf "insert: %s" (Sqlite3.Rc.to_string rc)

let held label path =
  match open_at path with
  | Error (Db.Held m) ->
      Alcotest.(check string) label
        ("another process owns the session-request store (lock " ^ Db.lock_file path ^ " is held)")
        m
  | Error (Db.Refused m | Db.Unusable m) -> Alcotest.failf "%s: %s" label m
  | Ok db ->
      Db.close db;
      Alcotest.failf "%s: a second owner opened the store" label

let single_owner () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "session-requests.sqlite3" and id = "dddddddddddddddddddddddd" in
  let first = match open_at path with Ok db -> db | Error _ -> Alcotest.fail "first open" in
  Alcotest.(check int) "the lock private" 0o600 (Unix.stat (Db.lock_file path)).st_perm;
  set_executing path id;
  (* a second opener, here in the same process, is refused and rewrites nothing *)
  held "a second opener" path;
  Alcotest.(check (option string)) "the execution left alone" (Some "executing") (row_state path id);
  (* closing releases the lock; the next owner applies the barrier *)
  Db.close first;
  (match open_at path with Ok db -> Db.close db | Error _ -> Alcotest.fail "after close");
  Alcotest.(check (option string)) "the next owner's barrier" (Some "execution_unknown") (row_state path id);
  (* the end of the holding process releases it too: no stale lock *)
  let ready_r, ready_w = Unix.pipe ~cloexec:true () in
  match Unix.fork () with
  | 0 ->
      (match open_at path with
      | Ok _ -> ignore (Unix.write_substring ready_w "o" 0 1)
      | Error _ -> ignore (Unix.write_substring ready_w "e" 0 1));
      Unix.sleepf 60.;
      Unix._exit 0
  | child ->
      Unix.close ready_w;
      let b = Bytes.create 1 in
      let n = Unix.read ready_r b 0 1 in
      Unix.close ready_r;
      Alcotest.(check string) "the child owns the store" "o" (Bytes.sub_string b 0 n);
      held "while another process owns it" path;
      Unix.kill child Sys.sigkill;
      ignore (Unix.waitpid [] child);
      (match open_at path with Ok db -> Db.close db | Error _ -> Alcotest.fail "after the holder was killed");
      Alcotest.(check bool) "the lock file stays" true (Sys.file_exists (Db.lock_file path))

external flock_try : Unix.file_descr -> bool = "mesh_worklog_flock_try"

(* the lock comes before anything else: a refused opener does not even set a damaged database aside *)
let held_before_set_aside () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "session-requests.sqlite3" in
  let garbage = String.make 4096 'x' in
  Out_channel.with_open_gen [ Open_creat; Open_wronly ] 0o600 path (fun oc -> output_string oc garbage);
  let fd = Unix.openfile (Db.lock_file path) [ O_RDWR; O_CREAT; O_CLOEXEC ] 0o600 in
  Fun.protect ~finally:(fun () -> Unix.close fd) @@ fun () ->
  Alcotest.(check bool) "another holder" true (flock_try fd);
  held "a damaged store another process owns" path;
  Alcotest.(check string) "the file untouched" garbage (In_channel.with_open_bin path In_channel.input_all);
  Alcotest.(check bool) "nothing set aside" false
    (Array.exists (String.starts_with ~prefix:"session-requests.sqlite3.corrupt-") (Sys.readdir dir))

let lock_custody () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let path = Filename.concat dir "session-requests.sqlite3" in
  let lock = Db.lock_file path in
  Unix.symlink (Filename.concat dir "missing") lock;
  refused "a dangling link" ("Request storage lock is not a regular file: " ^ lock) path;
  Alcotest.(check bool) "the link not followed" false (Sys.file_exists (Filename.concat dir "missing"));
  Unix.unlink lock;
  Out_channel.with_open_gen [ Open_creat; Open_wronly ] 0o600 (Filename.concat dir "other") ignore;
  Unix.symlink (Filename.concat dir "other") lock;
  refused "a link to a private file" ("Request storage lock is not a regular file: " ^ lock) path;
  Unix.unlink lock;
  Unix.link (Filename.concat dir "other") lock;
  refused "a hard link" ("Request storage lock is not a regular file: " ^ lock) path;
  Unix.unlink lock;
  Out_channel.with_open_gen [ Open_creat; Open_wronly ] 0o600 lock ignore;
  Unix.chmod lock 0o644;
  refused "a shared lock" ("Request storage lock is not private: " ^ lock) path;
  Alcotest.(check bool) "no database made" false (Sys.file_exists path);
  Unix.chmod lock 0o600;
  match open_at path with Ok db -> Db.close db | Error _ -> Alcotest.fail "a private lock"

(* ---- the tasks, on a scripted host and a double of the pending effects ---- *)

let listed = ref (`List [])

module Transport = struct
  let request ?timeout:_ body =
    match G7b_py.get_or_null body "op" with `String "list" -> Ok !listed | _ -> Ok (`Assoc [ ("ok", `Bool true) ])
end

module Host = G7b_host.Make (Transport)

let launched = ref []

module Double (H : G7b_host.HOST) : Front_session_actions.PENDING = struct
  include Front_session_actions.Unwired (H)

  let describe _ = `Assoc [ ("mesh", `List []); ("external", `List []) ]
  let is_dir _ = true
  let allows_cwd _ = true
  let agent_enabled p = p = "codex"
  let resumable a = a = "codex"
  let stored_options _ = Ok []
  let agent_type p = Ok p
  let effective_launch _ options = Ok ("codex" :: options)
  let client_policy = Client_registry.policy Mesh_clients.registry
  let choose_session = Client_registry.choose_session Mesh_clients.registry

  let new_session (start : G7b_launch.start) =
    launched := start.base :: !launched;
    listed :=
      `List
        [
          `Assoc
            [
              ("name", `String start.base); ("pid", `Int 7); ("cwd", `String "/w"); ("created", `Float 5.);
              ("activity", `Float 5.); ("attached", `Int 0); ("meta", `Assoc [ ("nonce", Option.fold ~none:`Null ~some:(fun n -> `String n) start.nonce) ]);
            ];
        ];
    Ok start.base

  let flow_record _ = Ok ()
end

let configured_launch () =
  let started = ref None in
  let described = ref [] in
  let module P = struct
    include Double (Host)

    let describe _ = `Assoc [ ("mesh", `List !described) ]
    let is_dir path = path <> "/missing"
    let allows_cwd path = path <> "/outside"
    let agent_enabled preset = List.mem preset [ "codex"; "claude"; "pi"; "copilot"; "opencode" ]
    let effective_launch preset options = Ok (preset :: options)
    let declared_accounts () = Ok ()
    let accounts_projection () =
      [ `Assoc [ ("id", `String "work"); ("codex", `Bool true); ("claude", `Bool false) ] ]
    let new_uuid () = "22222222-3333-4444-8555-666666666666"
    let new_session (start : G7b_launch.start) =
      started := Some start;
      Ok start.base
  end in
  let module Action = G7b_switch.Make (P) in
  let item ?(source_agent = "codex") preset options extras =
    let source = `Assoc [ ("id", `String "source"); ("created", `Float 1.); ("agent", `String source_agent) ] in
    `Assoc
      ([ ("action", `String "create"); ("source", source); ("preset", `String preset);
         ("name", `Null); ("_approved_options", `List (List.map (fun x -> `String x) options)) ]
      @ extras)
  in
  let execute item =
    listed := `List [ `Assoc [ ("name", `String "source"); ("created", `Float 1.); ("cwd", `String "/source") ] ];
    Action.execute item ~create_nonce:(Some "nonce")
  in
  let approved item =
    Alcotest.check json "requested" `Null
      (match Action.validate_create item with Ok () -> `Null | Error e -> `String (G7b_error.message e));
    (match execute item with Ok _ -> () | Error e -> Alcotest.fail (G7b_error.message e));
    let launch = Option.get !started in
    started := None;
    launch
  in
  let refuse item expected =
    let message = function Ok _ -> Alcotest.fail "request was not refused" | Error e -> G7b_error.message e in
    Alcotest.(check string) "refusal while requesting" expected (message (Action.validate_create item));
    Alcotest.(check string) "refusal while executing" expected (message (execute item));
    Alcotest.(check bool) "no launch" true (!started = None)
  in
  let prompt = "--new\nquote ' and a tab\t$(exit 27)\n" in
  let codex =
    approved
      (item "codex" [ "--cd"; "/a"; "--cd=/b"; "-C"; "/c"; "-C=/d"; "-C/e"; "--add-dir"; "/extra";
                       "-c"; "model_reasoning_effort=low" ]
         [ ("cwd", `String "/destination"); ("account", `String "work"); ("model", `String "model-new");
           ("effort", `String "high"); ("initial_prompt", `String prompt) ])
  in
  Alcotest.(check string) "request selects the launch directory" "/destination" codex.cwd;
  Alcotest.(check (option string)) "selected account" (Some "work") codex.account;
  Alcotest.(check (option string)) "same nonce" (Some "nonce") codex.nonce;
  Alcotest.(check (option string)) "effective launch options"
    (Some {|codex --add-dir /extra --model model-new -c 'model_reasoning_effort="high"'|}) codex.command;
  Alcotest.(check (list string)) "one startup prompt argument" [ "--"; prompt ] codex.startup_arguments;
  let inherited = approved (item "codex" [ "--cd=/saved" ] []) in
  Alcotest.(check (option string)) "saved directory with omitted cwd" (Some "codex --cd=/saved") inherited.command;
  let claude = approved (item "claude" [] [ ("account", `String "default") ]) in
  Alcotest.(check string) "fallback directory" "/source" claude.cwd;
  Alcotest.(check (option string)) "explicit default account uses default launch" None claude.account;
  let copilot = approved (item "copilot" [ "--reasoning-effort=low" ] [ ("effort", `String "medium") ]) in
  Alcotest.(check (option string)) "Copilot launch effort"
    (Some "copilot --reasoning-effort medium") copilot.command;
  let pi = approved (item "pi" [ "--thinking"; "low" ] [ ("effort", `String "high") ]) in
  Alcotest.(check (option string)) "Pi launch effort"
    (Some "pi --thinking low --thinking high") pi.command;
  let command = approved (item "codex" [] [ ("command", `String "printf hello") ]) in
  Alcotest.(check (option string)) "custom shell command" (Some "printf hello") command.command;
  Alcotest.(check (option string)) "no agent identity for a custom command" None command.known_agent;
  refuse (item "claude" [] [ ("account", `String "work") ]) "Account work is unavailable for claude";
  refuse (item "codex" [] [ ("cwd", `String "/missing") ]) "Working directory is missing or inaccessible";
  refuse (item "codex" [] [ ("cwd", `String "/outside") ]) G7b_launch.outside_workspace_roots;
  refuse (item "codex" [] [ ("effort", `String "bogus") ]) "Unsupported reasoning effort";
  refuse (item "opencode" [] [ ("effort", `String "high") ]) "Reasoning effort is unsupported for opencode";
  refuse (item "pi" [] [ ("initial_prompt", `String "@example.md") ]) "Initial prompts are unsupported for pi";
  refuse (item "claude" [] [ ("initial_prompt", `String "purge") ])
    "Initial prompt is ambiguous with a CLI command";
  refuse (item "codex" [] [ ("command", `String "echo hi"); ("initial_prompt", `String prompt) ])
    "A custom command cannot select a backend account, model, effort or initial prompt";
  refuse (item "codex" [] [ ("command", `String (String.make 4001 'x')) ])
    "The custom command is too long for the terminal";
  (match execute (item "opencode" [ "--prompt=previous" ] [ ("initial_prompt", `String prompt) ]) with
  | Ok _ -> Alcotest.fail "launch options can send a different initial prompt"
  | Error e ->
      Alcotest.(check string) "refuse competing prompt"
        "Launch options already supply a prompt or select a non-interactive launch" (G7b_error.message e));
  Alcotest.(check bool) "no competing prompt got through" true (!started = None)

let tasks () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  let make ?(host = (module Host : G7b_host.HOST)) pending =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host ~conf_dir ~store
      ~pending
  in
  let double = make (fun h -> let module H = (val h : G7b_host.HOST) in (module Double (H) : Front_session_actions.PENDING)) in
  let unwired = make (fun h -> let module H = (val h : G7b_host.HOST) in (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING)) in
  let source = `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let initial =
    `List
      [
        `Assoc
          [
            ("name", `String "a1"); ("pid", `Int 3); ("cwd", `String "/w"); ("created", `Float 1.); ("activity", `Float 1.);
            ("attached", `Int 0); ("meta", `Assoc [ ("known_agent", `String "codex") ]);
          ];
      ]
  in
  listed := initial;
  let approved body ?options ?(approve = true) () =
    let id =
      match
        Db.create store ~source body ~enabled_agent:(fun p -> p = "codex") ~resumable:(fun a -> a = "codex") ()
      with
      | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
      | Error m -> Alcotest.fail m
    in
    let c = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
    ignore (Db.decide store id ~approve ~claim_nonce:c.claim_nonce ~approved_options:options ~options_revision:(`String ""));
    id
  in
  let state r = G7b_py.item r "state" and result r = G7b_py.item r "result" in
  let attempts = ref [] in
  let module Lost = struct
    include Double (Host)
    let new_session (start : G7b_launch.start) =
      attempts := start.startup_arguments :: !attempts;
      Error (G7b_error.http ~cls:Creation_uncertain G7b_error.Service_unavailable)
  end in
  let uncertain = make (fun _ -> (module Lost : Front_session_actions.PENDING)) in
  let lost = approved (`Assoc [ ("action", `String "create"); ("preset", `String "codex");
                                ("initial_prompt", `String "work") ]) ~options:[] () in
  let invoke () = Result.get_ok (Front_session_actions.run_scheduled uncertain lost) in
  let before = invoke () in
  let after = invoke () in
  Alcotest.check json "same result on retry" before after;
  Alcotest.(check (list (list string))) "one prompt submitted" [ ["--"; "work"] ] !attempts;
  Alcotest.check json "lost host reply" (`String "execution_unknown") (state before);
  (* a restart whose agent the listing does not show: server.py's refusal, recorded *)
  let restart = approved (`Assoc [ ("action", `String "restart") ]) () in
  (match Front_session_actions.run_scheduled double restart with
  | Ok r ->
      Alcotest.check json "restart failed" (`String "failed") (state r);
      Alcotest.check json "its error" (`Assoc [ ("error", `String "Agent to resume unavailable") ]) (result r)
  | Error e -> Alcotest.fail (G7b_error.message e));
  (* an approved create, asked twice at once: one launch, completed *)
  let create = approved (`Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("name", `String "helper") ]) ~options:[] () in
  let both = Eio.Fiber.pair (fun () -> Front_session_actions.run_scheduled double create) (fun () -> Front_session_actions.run_scheduled double create) in
  (match both with
  | Ok a, Ok b ->
      Alcotest.check json "the same outcome" a b;
      Alcotest.check json "completed" (`String "completed") (state a);
      Alcotest.check json "its result" (`Assoc [ ("id", `String "helper") ]) (result a)
  | _ -> Alcotest.fail "create");
  Alcotest.(check (list string)) "one launch" [ "helper" ] !launched;
  (* once finished, asking again does not run it again *)
  ignore (Front_session_actions.run_scheduled double create);
  Alcotest.(check (list string)) "still one launch" [ "helper" ] !launched;
  let organize op fields =
    let body = `Assoc (("op", `String op) :: fields) in
    match Lifecycle_stores.Organize.apply conf_dir body [ ("a1", `Float 1.) ] with
    | Ok _ -> ()
    | Error _ -> Alcotest.fail "organize"
  in
  let destination name = `Assoc [ ("action", `String "assign_folder"); ("folder", `String name) ] in
  let arrangement () = Lifecycle_stores.Organize.arrangement conf_dir ~name:"a1" ~created:(`Float 1.) in
  let run id =
    match Front_session_actions.run_scheduled unwired id with Ok row -> row | Error e -> Alcotest.fail (G7b_error.message e)
  in
  listed := initial;
  organize "folder-add" [ ("name", `String "Planning") ];
  let declined = approved (destination "Planning") ~approve:false () in
  Alcotest.check json "declined" (`String "rejected") (state (run declined));
  Alcotest.(check bool) "decline leaves organization unchanged" true (arrangement () = None);
  let move = approved (destination "Planning") () in
  Alcotest.check json "public request shows destination" (`String "Planning")
    (Option.get (Db.status store move) |> public |> Fun.flip G7b_py.item "folder");
  Alcotest.check json "folder assignment completed" (`String "completed") (state (run move));
  Alcotest.check json "organization updated" (`String "Planning") (Option.get (arrangement ())).a_folder;
  organize "folder-add" [ ("name", `String "Temporary") ];
  let stale = approved (destination "Temporary") () in
  organize "folder-remove" [ ("name", `String "Temporary") ];
  Alcotest.check json "stale folder refused" (`String "failed") (state (run stale));
  Alcotest.check json "stale folder leaves current assignment" (`String "Planning") (Option.get (arrangement ())).a_folder;
  let replaced = approved (destination "Planning") () in
  listed := `List [ `Assoc [ ("name", `String "a1"); ("pid", `Int 5); ("cwd", `String "/w");
                              ("created", `Float 2.); ("activity", `Float 2.); ("attached", `Int 0); ("meta", `Assoc []) ] ];
  Alcotest.check json "replacement session refused" (`String "failed") (state (run replaced));
  Alcotest.check json "replacement leaves current assignment" (`String "Planning") (Option.get (arrangement ())).a_folder;
  (* on Unwired, an approval fails closed: nothing launched *)
  listed := initial;
  let other = approved (`Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("name", `String "other") ]) ~options:[] () in
  (match Front_session_actions.run_scheduled unwired other with
  | Ok r ->
      Alcotest.check json "failed" (`String "failed") (state r);
      Alcotest.check json "Action failed" (`Assoc [ ("error", `String "Action failed") ]) (result r)
  | Error e -> Alcotest.fail (G7b_error.message e));
  Alcotest.(check (list string)) "nothing launched" [ "helper" ] !launched;
  let events = ref [] in
  let module Record = struct
    include Double (Host)
    let flow_record event =
      events := event :: !events;
      Ok ()
  end in
  let shell = approved (`Assoc [ ("action", `String "create"); ("preset", `String "codex");
                                ("command", `String "printf hello") ]) ~options:[] () in
  let record = make (fun _ -> (module Record : Front_session_actions.PENDING)) in
  Alcotest.check json "shell launch completed" (`String "completed")
    (state (Result.get_ok (Front_session_actions.run_scheduled record shell)));
  Alcotest.check json "shell target in flow" (`List [ `String "shell" ])
    (`List (List.map (fun event -> G7b_py.item (G7b_py.item event "target") "agent") !events));
  organize "folder-add" [ ("name", `String "Next") ];
  let racing = approved (destination "Next") () in
  let module Carrying_host = G7b_host.Make (struct
    let request ?timeout:_ _ =
      let carried =
        Lifecycle_stores.Organize.carry conf_dir ~source:("a1", `Float 1.)
          ~target:("a1", `Float 2.) ~saved:`Null
      in
      (match carried with Ok () -> () | Error message -> Alcotest.fail message);
      Ok initial
  end) in
  let racing_front = make ~host:(module Carrying_host) (fun h ->
    let module H = (val h : G7b_host.HOST) in
    (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING))
  in
  Alcotest.check json "carry outruns the listing" (`String "failed")
    (state (Result.get_ok (Front_session_actions.run_scheduled racing_front racing)));
  let carried = Lifecycle_stores.Organize.arrangement conf_dir ~name:"a1" ~created:(`Float 2.) in
  Alcotest.check json "replacement keeps its carried folder" (`String "Planning") (Option.get carried).a_folder;
  listed := initial;
  let launches = ref 0 in
  let module Titled = struct
    include Double (Host)
    let new_session (start : G7b_launch.start) =
      incr launches;
      let id = start.base ^ "-2" in
      let nonce = if start.base = "named" then Option.get start.nonce else "replacement" in
      listed :=
        `List
          (`Assoc
             [ ("name", `String id); ("pid", `Int 8); ("cwd", `String "/w"); ("created", `Float 9.);
               ("activity", `Float 9.); ("attached", `Int 0); ("meta", `Assoc [ ("nonce", `String nonce) ]) ]
           :: G7b_py.list_items initial);
      Ok id
  end in
  let titled = make (fun _ -> (module Titled : Front_session_actions.PENDING)) in
  let request identifier =
    approved
      (`Assoc [ ("action", `String "create"); ("preset", `String "codex");
                ("identifier", `String identifier); ("title", `String " Équipe  réseau ") ])
      ~options:[] ()
  in
  let run_title id = Result.get_ok (Front_session_actions.run_scheduled titled id) in
  let id = request "named" in
  let saved = run_title id in
  Alcotest.check json "actual created identifier and normalized title"
    (`Assoc [ ("id", `String "named-2"); ("title", `String "Équipe réseau") ]) (result saved);
  let title_for name = Lifecycle_stores.Organize.arrangement conf_dir ~name ~created:(`Float 9.) in
  Alcotest.check json "saved display label" (`String "Équipe réseau") (Option.get (title_for "named-2")).a_label;
  let registry = Filename.concat dir "conversation-names.json" in
  let names = Yojson.Safe.from_file registry in
  Alcotest.(check bool) "rename recorded in the conversation registry" true
    (List.exists (fun row -> G7b_py.get_or_null row "label" = `String "Équipe réseau") (G7b_py.list_items names));
  Alcotest.check json "replay reads the same result" saved (run_title id);
  let id = request "unverified" in
  let warning = run_title id in
  Alcotest.check json "title failure keeps creation completed" (`String "completed") (state warning);
  Alcotest.(check bool) "title error persisted" true (G7b_py.get_or_null (result warning) "title_error" <> `Null);
  Alcotest.(check bool) "unverified incarnation was not relabeled" true (title_for "unverified-2" = None);
  Alcotest.check json "failed title does not relaunch" warning (run_title id);
  (* Fail only the intermediate receipt write. The terminal transaction still works. *)
  let id = request "receipt" in
  let db = Sqlite3.db_open (Db.file conf_dir) in
  let rc = Sqlite3.exec db
      "CREATE TRIGGER reject_receipt BEFORE UPDATE OF result_json ON session_requests \
       WHEN NEW.state = 'titled_executing' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END"
  in
  ignore (Sqlite3.db_close db);
  Alcotest.(check bool) "receipt failure installed" true (Sqlite3.Rc.is_success rc);
  let receipt = run_title id in
  Alcotest.check json "launch survives receipt failure" (`String "completed") (state receipt);
  Alcotest.check json "known identifier retained" (`String "receipt-2") (G7b_py.get_or_null (result receipt) "id");
  Alcotest.(check bool) "unconfirmed title" true (G7b_py.get_or_null (result receipt) "title_error" <> `Null);
  Alcotest.check json "receipt failure does not relaunch" receipt (run_title id);
  Alcotest.(check int) "one launch per approval" 3 !launches;
  Db.close store;
  let reopened = Result.get_ok (Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir)) in
  Fun.protect ~finally:(fun () -> Db.close reopened) @@ fun () ->
  Alcotest.check json "lost reply result survives reopening" before (Option.get (Db.status reopened lost));
  Alcotest.(check (option json)) "reopening cannot re-execute" None (Db.begin_execution reopened lost)

(* #899: an approved create names an existing session-list folder for the new session *)
let placed_launch () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  Fun.protect ~finally:(fun () -> Db.close store) @@ fun () ->
  let source = `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let initial =
    `List
      [
        `Assoc
          [
            ("name", `String "a1"); ("pid", `Int 3); ("cwd", `String "/w"); ("created", `Float 1.); ("activity", `Float 1.);
            ("attached", `Int 0); ("meta", `Assoc [ ("known_agent", `String "codex") ]);
          ];
      ]
  in
  listed := initial;
  let organize op fields =
    match Lifecycle_stores.Organize.apply conf_dir (`Assoc (("op", `String op) :: fields)) [ ("a1", `Float 1.) ] with
    | Ok _ -> ()
    | Error _ -> Alcotest.fail "organize"
  in
  let launches = ref [] in
  (* the launch may remove a folder, as an owner could in the page while the host starts the session *)
  let during_launch = ref (fun () -> ()) in
  let module Placed = struct
    include Double (Host)
    let new_session (start : G7b_launch.start) =
      launches := start.base :: !launches;
      !during_launch ();
      listed :=
        `List
          (`Assoc
             [ ("name", `String start.base); ("pid", `Int 8); ("cwd", `String "/w"); ("created", `Float 9.);
               ("activity", `Float 9.); ("attached", `Int 0);
               ("meta", `Assoc [ ("nonce", `String (Option.get start.nonce)) ]) ]
           :: G7b_py.list_items initial);
      Ok start.base
  end in
  let front =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Host)
      ~conf_dir ~store ~pending:(fun _ -> (module Placed : Front_session_actions.PENDING))
  in
  let approved ?title name folder =
    let body =
      `Assoc
        ([ ("action", `String "create"); ("preset", `String "codex"); ("identifier", `String name);
           ("folder", `String folder) ]
        @ match title with None -> [] | Some t -> [ ("title", `String t) ])
    in
    let id =
      match Db.create store ~source body ~enabled_agent:(fun p -> p = "codex") ~resumable:(fun a -> a = "codex") () with
      | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
      | Error m -> Alcotest.fail m
    in
    let c = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
    ignore (Db.decide store id ~approve:true ~claim_nonce:c.claim_nonce ~approved_options:(Some [])
              ~options_revision:(`String ""));
    id
  in
  let run id = Result.get_ok (Front_session_actions.run_scheduled front id) in
  let state r = G7b_py.item r "state" and result r = G7b_py.item r "result" in
  let folder_of name =
    Option.bind (Lifecycle_stores.Organize.arrangement conf_dir ~name ~created:(`Float 9.)) (fun a ->
        match a.a_folder with `String f -> Some f | _ -> None)
  in
  organize "folder-add" [ ("name", `String "Planning") ];
  let placed = approved "placed" "Planning" in
  Alcotest.check json "approval shows the folder" (`String "Planning")
    (G7b_py.item (public (Option.get (Db.status store placed))) "folder");
  let done_ = run placed in
  Alcotest.check json "placed launch completed" (`String "completed") (state done_);
  Alcotest.check json "result names the folder"
    (`Assoc [ ("folder", `String "Planning"); ("id", `String "placed") ]) (result done_);
  Alcotest.(check (option string)) "new session is in the folder" (Some "Planning") (folder_of "placed");
  Alcotest.(check (option string)) "the requesting session is not moved" None
    (Option.bind (Lifecycle_stores.Organize.arrangement conf_dir ~name:"a1" ~created:(`Float 1.)) (fun a ->
         match a.a_folder with `String f -> Some f | _ -> None));
  Alcotest.check json "replay reads the same result" done_ (run placed);
  (* titled and placed together *)
  let both = run (approved ~title:"Équipe" "both" "Planning") in
  Alcotest.check json "title and folder applied"
    (`Assoc [ ("folder", `String "Planning"); ("id", `String "both"); ("title", `String "Équipe") ]) (result both);
  Alcotest.(check (option string)) "titled session is in the folder" (Some "Planning") (folder_of "both");
  (* the folder is removed after approval: the request fails and nothing starts *)
  organize "folder-add" [ ("name", `String "Gone") ];
  let gone = approved "gone" "Gone" in
  organize "folder-remove" [ ("name", `String "Gone") ];
  let before = List.length !launches in
  let refused = run gone in
  Alcotest.check json "missing folder fails the request" (`String "failed") (state refused);
  Alcotest.check json "the failure names the folder"
    (`String "Session list folder no longer exists: Gone") (G7b_py.item (result refused) "error");
  Alcotest.(check int) "no session launched" before (List.length !launches);
  (* the folder disappears during the launch: the session exists, unfiled, and the result says so *)
  organize "folder-add" [ ("name", `String "Brief") ];
  let racing = approved "racing" "Brief" in
  during_launch := (fun () -> organize "folder-remove" [ ("name", `String "Brief") ]);
  let raced = run racing in
  during_launch := (fun () -> ());
  Alcotest.check json "launched session completes" (`String "completed") (state raced);
  Alcotest.check json "known identifier retained" (`String "racing") (G7b_py.get_or_null (result raced) "id");
  Alcotest.(check bool) "folder error reported" true (G7b_py.get_or_null (result raced) "folder_error" <> `Null);
  Alcotest.check json "no folder claimed" `Null (G7b_py.get_or_null (result raced) "folder");
  Alcotest.(check (option string)) "not placed in another folder" None (folder_of "racing");
  Alcotest.check json "placement failure does not relaunch" raced (run racing);
  Alcotest.(check (list string)) "one launch per approval" [ "racing"; "both"; "placed" ] !launches

(* the launch of [Blocking] never returns: the execution is in flight until it is cancelled *)
module Blocking (H : G7b_host.HOST) : Front_session_actions.PENDING = struct
  include Double (H)

  let new_session (start : G7b_launch.start) =
    launched := start.base :: !launched;
    Eio.Fiber.await_cancel ()
end

let open_dir conf_dir =
  match Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir) with
  | Ok s -> s
  | Error _ -> Alcotest.fail "open"

(* [stop_session_actions] on SIGTERM: the execution in flight is cancelled and awaited, within a bound; it never
   reaches finish, so its row stays executing and the next open reports it execution_unknown; nothing launches again *)
let stop_cancels () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store = open_dir conf_dir in
  launched := [];
  listed :=
    `List
      [
        `Assoc
          [
            ("name", `String "a1"); ("pid", `Int 3); ("cwd", `String "/w"); ("created", `Float 1.); ("activity", `Float 1.);
            ("attached", `Int 0); ("meta", `Assoc [ ("known_agent", `String "codex") ]);
          ];
      ];
  let source = `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let body = `Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("name", `String "blocked") ] in
  let id =
    match Db.create store ~source body ~enabled_agent:(fun p -> p = "codex") ~resumable:(fun a -> a = "codex") () with
    | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
    | Error m -> Alcotest.fail m
  in
  let c = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
  ignore (Db.decide store id ~approve:true ~claim_nonce:c.claim_nonce ~approved_options:(Some []) ~options_revision:(`String ""));
  let state () = G7b_py.item (Option.get (Db.status store id)) "state" in
  Eio_main.run (fun env ->
      let clock = Eio.Stdenv.clock env in
      Eio.Switch.run @@ fun sw ->
      let t =
        Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep clock) ~host:(module Host) ~conf_dir ~store
          ~pending:(fun h ->
            let module H = (val h : G7b_host.HOST) in
            (module Blocking (H) : Front_session_actions.PENDING))
      in
      Alcotest.(check bool) "the start schedules" true (Front_session_actions.start t = Ok ());
      let rec until_launched n =
        if !launched = [] && n > 0 then (Eio.Time.sleep clock 0.01; until_launched (n - 1))
      in
      until_launched 500;
      Alcotest.(check (list string)) "the launch is in flight" [ "blocked" ] !launched;
      Alcotest.check json "executing" (`String "executing") (state ());
      (match Eio.Time.with_timeout clock 5. (fun () -> Ok (Front_session_actions.stop t)) with
      | Ok () -> ()
      | Error `Timeout -> Alcotest.fail "stop did not end the execution in flight");
      Alcotest.check json "still executing: never finished" (`String "executing") (state ());
      (match Front_session_actions.run_scheduled t id with
      | Error _ -> ()
      | Ok _ -> Alcotest.fail "a request scheduled after stop ran"));
  Alcotest.(check (list string)) "launched once" [ "blocked" ] !launched;
  Db.close store;
  let store = open_dir conf_dir in
  Alcotest.check json "execution_unknown at the next open" (`String "execution_unknown")
    (G7b_py.item (Option.get (Db.status store id)) "state");
  Db.close store

(* [start_session_actions] on a store it cannot read: an error, nothing scheduled, so the caller does not serve *)
let start_unreadable () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store = open_dir conf_dir in
  Eio_main.run (fun env ->
      Eio.Switch.run @@ fun sw ->
      let t =
        Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Host)
          ~conf_dir ~store
          ~pending:(fun h ->
            let module H = (val h : G7b_host.HOST) in
            (module Double (H) : Front_session_actions.PENDING))
      in
      Db.close store;
      match Front_session_actions.start t with
      | Error m ->
          Alcotest.(check bool) "the reason" true
            (String.starts_with ~prefix:"session actions: approved requests unreadable: " m)
      | Ok () -> Alcotest.fail "a start on an unreadable store succeeded")


let startup_recovers_approved_work () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let with_store f =
    match
      Db.open_store ~clock:(fun () -> 10.)
        ~retain_terminal:(Front_session_actions.retain_terminal conf_dir)
        (Db.file conf_dir)
    with
    | Error (Db.Refused msg | Db.Unusable msg | Db.Held msg) -> Alcotest.fail msg
    | Ok store -> Fun.protect ~finally:(fun () -> Db.close store) (fun () -> f store)
  in
  let approved, interrupted =
    with_store (fun store ->
        let is_codex = String.equal "codex" in
        let approve name =
          let body =
            `Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("name", `String name) ]
          in
          let row =
            match Db.create store ~source:(source name 1. "codex") body ~enabled_agent:is_codex ~resumable:is_codex () with
            | Ok row -> row
            | Error msg -> Alcotest.fail msg
          in
          let id = match G7b_py.item row "id" with `String id -> id | _ -> Alcotest.fail "created request ID" in
          let claim = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
          ignore
            (Db.decide store id ~approve:true ~claim_nonce:claim.claim_nonce
               ~approved_options:(Some [ "--before" ]) ~options_revision:(`String "before"));
          id
        in
        let approved = approve "approved" in
        let interrupted = approve "interrupted" in
        Alcotest.(check bool) "execution began before shutdown" true
          (Option.is_some (Db.begin_execution store interrupted));
        (approved, interrupted))
  in
  let launches = ref [] in
  let raw name = `Assoc [ ("name", `String name); ("created", `Float 1.); ("cwd", `String "/home/u") ] in
  let module Startup_host = G7b_host.Make (struct
    let request ?timeout:_ _ = Ok (`List [ raw "approved"; raw "interrupted" ])
  end) in
  let pending host =
    let module H = (val host : G7b_host.HOST) in
    (module struct
      include Double (H)

      let stored_options _ = Ok [ "--after" ]

      let new_session (start : G7b_launch.start) =
        launches := (start.base, start.command, Option.is_some start.nonce) :: !launches;
        Ok start.base
    end : Front_session_actions.PENDING)
  in
  with_store @@ fun store ->
  let status id = Option.get (Db.status store id) in
  let unknown = status interrupted in
  Alcotest.check json "the approved request survives reopening" (`String "approved")
    (G7b_py.item (status approved) "state");
  Alcotest.check json "the interrupted execution survives reopening as unknown"
    (`String "execution_unknown") (G7b_py.item unknown "state");
  Eio_main.run @@ fun env ->
  let start () =
    Eio.Switch.run @@ fun sw ->
    let actions =
      Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env))
        ~host:(module Startup_host) ~conf_dir ~store ~pending
    in
    match Front_session_actions.start actions with
    | Ok () -> ()
    | Error message -> Alcotest.fail message
  in
  start ();
  let completed = status approved in
  Alcotest.check json "the approved request completes at startup"
    (`String "completed") (G7b_py.item completed "state");
  Alcotest.check json "completion stores the launcher response"
    (`Assoc [ ("id", `String "approved") ]) (G7b_py.item completed "result");
  start ();
  Alcotest.check json "a second startup preserves the completed request" completed (status approved);
  Alcotest.check json "startup preserves the uncertain request" unknown (status interrupted);
  Alcotest.(check (list (triple string (option string) bool)))
    "one launch with the persisted options and a creation nonce"
    [ ("approved", Some "codex --before", true) ] !launches

(* ---- the owner's fence recovery, on a scripted host ---- *)

module Auth = Mesh_server_auth.Auth

(* an owner proof, made as admission makes it (a machine bearer) *)
module Owner_double = struct
  type t = Auth.owner_evidence option

  let prove t _ = t

  type sign_in_proof = unit

  let sign_in _ ~scheme:_ () = Ok []
  let sign_out_cookies = []
  let revoke_browser_sessions _ = Ok ()
end

module Admit = Auth.Admit (Owner_double)

let owner_proof target =
  let master =
    match Mesh_server_auth.Master_token.of_file_text (String.make 43 'm' ^ "\n") with
    | Ok t -> t
    | Error _ -> Alcotest.fail "master"
  in
  let view =
    match Mesh_server_auth.Request_target.parse target with
    | Error `Bad_target -> Alcotest.fail target
    | Ok target -> (
        match
          Mesh_server_auth.Request_view.make ~meth:Mesh_server_auth.Http_method.Post ~target ~headers:[ ("Host", "h") ]
            ~peer:Mesh_server_auth.Request_view.Loopback ~scheme:Mesh_server_auth.Request_view.Http
        with
        | Ok v -> v
        | Error _ -> Alcotest.fail "view")
  in
  match
    Result.bind
      (Admit.decide
         { Auth.session_key = master; proxy_trust = Mesh_server_auth.Origin.Keep_host_proxies_only }
         (Some Auth.Machine_bearer)
         ~list_sessions:(fun () -> Error `Unavailable)
         view)
      (Auth.guard Auth.Owner)
  with
  | Ok proof -> proof
  | Error _ -> Alcotest.fail "owner proof"

let decision_replays_one_approved_launch () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let clock = Eio.Stdenv.clock env in
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match Db.open_store ~retain_terminal:(fun _ -> false) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  Fun.protect ~finally:(fun () -> Db.close store) @@ fun () ->
  let entered, enter = Eio.Promise.create () in
  let released, release = Eio.Promise.create () in
  let revision = ref "before" and saved_options = ref (Ok [ "--before" ]) in
  let commands = ref [] in
  let source =
    `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ]
  in
  listed :=
    `List [ `Assoc [ ("name", `String "a1"); ("created", `Float 1.); ("cwd", `String "/w");
                    ("meta", `Assoc [ ("known_agent", `String "codex") ]) ] ];
  let t =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep clock)
      ~host:(module Host) ~conf_dir ~store ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module struct
          include Double (H)

          let launch_options () =
            let snapshot = !saved_options in
            (!revision, fun _ -> snapshot)

          let new_session (start : G7b_launch.start) =
            commands := start.command :: !commands;
            if not (Eio.Promise.is_resolved entered) then Eio.Promise.resolve enter ();
            Eio.Promise.await released;
            Ok start.base
        end : Front_session_actions.PENDING))
  in
  let id =
    match
      Db.create store ~source
        (`Assoc [ ("action", `String "create"); ("preset", `String "codex"); ("name", `String "helper") ])
        ~enabled_agent:(String.equal "codex") ~resumable:(String.equal "codex") ()
    with
    | Error m -> Alcotest.fail m
    | Ok row -> Yojson.Safe.Util.to_string (G7b_py.item row "id")
  in
  let claim = Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None)) in
  let target = "/api/session-actions/" ^ id ^ "/decision" in
  let decision ?revision () =
    let fields = [ ("approve", `Bool true); ("claim_nonce", `String claim.claim_nonce) ] in
    let fields = match revision with None -> fields | Some r -> ("options_revision", `String r) :: fields in
    Front_session_actions.decision t (owner_proof target)
      { G7b_action_routes.meth = "POST"; query = []; headers = [ ("Host", "h") ];
        body = Yojson.Safe.to_string (`Assoc fields); match_info = [ ("request_id", id) ] }
  in
  Alcotest.check json "a revision is required on the first decision"
    (`Assoc [ ("status", `Int 400); ("text", `String "Launch options revision required") ])
    (G7b_body.reply_json (decision ()));
  let approval, replay =
    Eio.Fiber.pair
      (fun () -> decision ~revision:"before" ())
      (fun () ->
        Fun.protect ~finally:(fun () -> Eio.Promise.resolve release ()) @@ fun () ->
        Eio.Time.with_timeout_exn clock 5. @@ fun () ->
        Eio.Promise.await entered;
        revision := "after";
        saved_options := Error (G7b_error.bad_request "stored options unavailable");
        decision ~revision:"before" ())
  in
  let check label status state = function
    | Error error -> Alcotest.failf "%s: %s" label (G7b_error.message error)
    | Ok (reply : G7b_body.reply) ->
        Alcotest.(check int) label status reply.status;
        let request = G7b_py.item reply.body "request" in
        Alcotest.check json (label ^ " state") (`String state) (G7b_py.item request "state");
        request
  in
  ignore (check "a replay during execution" 202 "executing" replay);
  let first = check "the first decision" 200 "completed" approval in
  let last = check "a replay after completion" 200 "completed" (decision ~revision:"before" ()) in
  Alcotest.check json "the same completed request" first last;
  Alcotest.check json "the launch result" (`Assoc [ ("id", `String "helper") ])
    (G7b_py.item last "result");
  Alcotest.(check (list (option string))) "one launch with the approved options"
    [ Some "codex --before" ] !commands

(* the host's answers to list_bound and to each switch_input_release, in order *)
let bound = ref (`List [])
let releases : json list ref = ref []
let sent : json list ref = ref []

module Fence_transport = struct
  let request ?timeout:_ body =
    sent := body :: !sent;
    match G7b_py.get_or_null body "op" with
    | `String "list_bound" -> Ok !bound
    | `String "switch_input_release" -> (
        match !releases with
        | r :: rest ->
            releases := rest;
            Ok r
        | [] -> Ok (`Assoc [ ("ok", `Bool true) ]))
    | _ -> Ok (`List [])
end

module Fence_host = G7b_host.Make (Fence_transport)

let fences () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  let t =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Fence_host)
      ~conf_dir ~store ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module Front_session_actions.Unwired (H) : Front_session_actions.PENDING))
  in
  let source = `Assoc [ ("agent", `String "claude"); ("created", `Float 7.5); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let switch =
    match
      Db.create store ~source
        (`Assoc [ ("action", `String "switch_account"); ("account", `String "work") ])
        ~enabled_agent:(fun _ -> true) ~resumable:(fun a -> a = "claude") ~current_account:"default" ()
    with
    | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
    | Error m -> Alcotest.fail m
  in
  let restart =
    match
      Db.create store ~source (`Assoc [ ("action", `String "restart") ]) ~enabled_agent:(fun _ -> true)
        ~resumable:(fun a -> a = "claude") ()
    with
    | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
    | Error m -> Alcotest.fail m
  in
  let fences = Filename.concat dir "switch-fences" in
  Unix.mkdir fences 0o700;
  let evidence_path id = Filename.concat fences (Digestif.SHA256.(to_hex (digest_string id)) ^ ".json") in
  let write path text = Out_channel.with_open_bin path (fun oc -> output_string oc text) in
  let evidence ?(name = "a1") ?(created = "7.5") id =
    write (evidence_path id)
      (Printf.sprintf {|{"name": "%s", "created": %s, "creation_receipt": "r-1", "fence_id": "f-1"}|} name created)
  in
  let recover ?(body = {|{"action": "release_fence"}|}) id =
    let target = "/api/session-actions/" ^ id ^ "/recover-fence" in
    let r = { G7b_action_routes.meth = "POST"; query = []; headers = [ ("Host", "h") ]; body; match_info = [ ("request_id", id) ] } in
    G7b_body.reply_json (Front_session_actions.recover_fence t (owner_proof target) r)
  in
  let reply ?(status = 409) text = `Assoc [ ("status", `Int status); ("text", `String text) ] in
  let ok = `Assoc [ ("status", `Int 200); ("body", `Assoc [ ("ok", `Bool true) ]); ("no_store", `Bool true) ] in
  let terminal = `Assoc [ ("name", `String "a1"); ("creation_receipt", `String "r-1"); ("created", `Float 9.25) ] in
  Alcotest.check json "a body other than an explicit release" (reply ~status:400 "Explicit fence release required")
    (recover ~body:{|{"action": "release_fence", "x": 1}|} switch);
  Alcotest.check json "no evidence" (reply ~status:404 "No recoverable fence evidence") (recover switch);
  Alcotest.check json "not a switch" (reply ~status:404 "404: Not Found") (recover restart);
  evidence ~name:"other" switch;
  Alcotest.check json "evidence of another session" (reply "Fence evidence does not match the request") (recover switch);
  evidence switch;
  bound := `List [];
  Alcotest.check json "the terminal gone" (reply "Original terminal not found; fence was not released") (recover switch);
  bound := `List [ terminal; terminal ];
  Alcotest.check json "two terminals" (reply "Original terminal not found; fence was not released") (recover switch);
  bound := `List [ terminal ];
  releases := [ `Assoc [ ("ok", `Bool false); ("reason", `String "fence_mismatch") ] ];
  Alcotest.check json "released by another owner"
    (reply "Fence may already be released or held by another owner; inspect before another action")
    (recover switch);
  releases := [ `Assoc [ ("ok", `Bool false); ("reason", `String "nope") ] ];
  Alcotest.check json "release refused"
    (reply ~status:503 "Fence release could not be confirmed; inspect before another action")
    (recover switch);
  Alcotest.(check bool) "the evidence kept" true (Sys.file_exists (evidence_path switch));
  (* an OpenCode checkpoint: its repair is not native, so the fence is kept *)
  let checkpoint = Filename.remove_extension (evidence_path switch) ^ ".checkpoint" in
  write checkpoint {|{"fence_id": "f-1", "created": 9.25}|};
  Alcotest.check json "a checkpoint to repair (not native: refused)"
    (reply "OpenCode target checkpoint could not be repaired; fence was not released")
    (recover switch);
  Alcotest.check json "abandon a checkpoint (not native: refused)"
    (reply "OpenCode target exit could not be confirmed; fence was not released")
    (recover ~body:{|{"action": "abandon_opencode_checkpoint"}|} switch);
  Sys.remove checkpoint;
  (* released after the host drained its control input: the evidence deleted, the created time the terminal's *)
  sent := [];
  releases := [ `Assoc [ ("ok", `Bool false); ("reason", `String "control_pending") ]; `Assoc [ ("ok", `Bool true) ] ];
  Alcotest.check json "released" ok (recover switch);
  Alcotest.(check bool) "the evidence deleted" false (Sys.file_exists (evidence_path switch));
  Alcotest.check json "the release names the terminal's incarnation"
    (`Assoc
      [
        ("op", `String "switch_input_release"); ("name", `String "a1"); ("created", `Float 9.25);
        ("creation_receipt", `String "r-1"); ("fence_id", `String "f-1");
      ])
    (List.hd !sent);
  Alcotest.check json "released once" (reply ~status:404 "No recoverable fence evidence") (recover switch);
  (* abandoned: the target process is gone (no such pid), the checkpoint kept as the Python keeps it *)
  evidence switch;
  write checkpoint {|{"fence_id": "f-1", "created": 9.25, "peer": {"process_pid": 4194303, "process_start": "1"}}|};
  Alcotest.check json "abandoned, the target gone" ok (recover ~body:{|{"action": "abandon_opencode_checkpoint"}|} switch);
  Alcotest.(check bool) "the checkpoint kept" true (Sys.file_exists checkpoint);
  Alcotest.(check bool) "the evidence deleted after the abandon" false (Sys.file_exists (evidence_path switch));
  (* this very process, with its own start time: it may still be live (the start time is read from /proc, Linux only) *)
  if Sys.file_exists "/proc/self/stat" then begin
    evidence switch;
    let own_start =
      let text = In_channel.with_open_bin "/proc/self/stat" In_channel.input_all in
      let rest = String.sub text (String.rindex text ')' + 1) (String.length text - String.rindex text ')' - 1) in
      List.nth (List.filter (fun f -> f <> "") (String.split_on_char ' ' rest)) 19
    in
    write checkpoint
      (Printf.sprintf {|{"fence_id": "f-1", "created": 9.25, "peer": {"process_pid": %d, "process_start": "%s"}}|} (Unix.getpid ()) own_start);
    Alcotest.check json "abandon refused, the target live"
      (reply "OpenCode target exit could not be confirmed; fence was not released")
      (recover ~body:{|{"action": "abandon_opencode_checkpoint"}|} switch);
    Alcotest.(check bool) "the checkpoint kept after the refusal" true (Sys.file_exists checkpoint);
    Alcotest.(check bool) "the evidence kept after the refusal" true (Sys.file_exists (evidence_path switch));
    Sys.remove (evidence_path switch)
  end;
  (* the checkpoint is there either way: kept by the abandon above, or by the refusal *)
  Sys.remove checkpoint;
  (* an orphan: evidence named by its hash, no request *)
  let orphan = String.make 64 'a' in
  write (Filename.concat fences (orphan ^ ".json")) {|{"name": "zz", "created": 1, "creation_receipt": "r-1", "fence_id": "f-2"}|};
  bound := `List [ `Assoc [ ("name", `String "zz"); ("creation_receipt", `String "r-1"); ("created", `Int 3) ] ];
  Alcotest.check json "an orphan released" ok (recover ("sha256-" ^ orphan));
  Db.close store

(* ---- the decision of a create: one reading of the launch options ---- *)

(* The options file is saved again right after each reading (another fibre's POST /api/config/options): the
   revision the owner approved must name the tokens the approval stores, never the newer ones. *)
let saved = ref 0
let revision_of_save n = String.make 64 (Char.chr (Char.code 'a' + n))

module Saving_options (H : G7b_host.HOST) : Front_session_actions.PENDING = struct
  include Double (H)

  let launch_options () =
    let n = !saved in
    incr saved;
    (revision_of_save n, fun _ -> Ok [ Printf.sprintf "--save-%d" n ])
end

let one_options_reading () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let store =
    match Db.open_store ~retain_terminal:(Front_session_actions.retain_terminal conf_dir) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  let t =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Host)
      ~conf_dir ~store ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module Saving_options (H) : Front_session_actions.PENDING))
  in
  let source = `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let claimed ?(details = []) name =
    let id =
      match
        Db.create store ~source
          (`Assoc ([ ("action", `String "create"); ("preset", `String "codex"); ("name", `String name) ] @ details))
          ~enabled_agent:(fun p -> p = "codex") ~resumable:(fun a -> a = "codex") ()
      with
      | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
      | Error m -> Alcotest.fail m
    in
    (id, (Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab 'a') ~claim_nonce:None))).claim_nonce)
  in
  let decide ?(reviewed = false) ?title ?folder id nonce revision =
    let target = "/api/session-actions/" ^ id ^ "/decision" in
    let body =
      Yojson.Safe.to_string
        (`Assoc
           ([ ("approve", `Bool true); ("claim_nonce", `String nonce); ("options_revision", `String revision) ]
            @ (if reviewed then [ ("reviewed_details", `Bool true) ] else [])
            @ (match title with None -> [] | Some title -> [ ("reviewed_title", `String title) ])
            @ (match folder with None -> [] | Some folder -> [ ("reviewed_folder", `String folder) ])))
    in
    let r = { G7b_action_routes.meth = "POST"; query = []; headers = [ ("Host", "h") ]; body; match_info = [ ("request_id", id) ] } in
    G7b_body.reply_json (Front_session_actions.decision t (owner_proof target) r)
  in
  let stored id =
    let db = Sqlite3.db_open ~mode:`READONLY (Db.file conf_dir) in
    Fun.protect ~finally:(fun () -> ignore (Sqlite3.db_close db)) @@ fun () ->
    let st = Sqlite3.prepare db "SELECT approved_options_json, approved_options_revision FROM session_requests WHERE id = ?" in
    ignore (Sqlite3.bind_text st 1 id);
    ignore (Sqlite3.step st);
    let text i = match Sqlite3.column st i with Sqlite3.Data.TEXT s -> s | _ -> "<none>" in
    let row = (text 0, text 1) in
    ignore (Sqlite3.finalize st);
    row
  in
  let status = function `Assoc l -> List.assoc_opt "status" l | _ -> None in
  (* the revision of the first reading, approved: the tokens of that reading are stored, with it *)
  saved := 0;
  let id, nonce = claimed "seen" in
  let reply = decide id nonce (revision_of_save 0) in
  Alcotest.(check bool) "approved" true (List.mem (status reply) [ Some (`Int 200); Some (`Int 202) ]);
  Alcotest.(check (pair string string)) "the tokens of the revision approved" ({|["--save-0"]|}, revision_of_save 0) (stored id);
  Alcotest.(check int) "one reading" 1 !saved;
  (* a revision older than the reading: 409, nothing stored *)
  let id, nonce = claimed "later" in
  Alcotest.check json "stale"
    (`Assoc
      [
        ("status", `Int 409);
        ("body", `Assoc [ ("error", `String "stale-options"); ("revision", `String (revision_of_save 1)) ]);
        ("no_store", `Bool true);
      ])
    (decide id nonce (revision_of_save 0));
  Alcotest.(check (pair string string)) "nothing stored" ("<none>", "<none>") (stored id);
  let id, nonce = claimed ~details:[ ("cwd", `String "/w") ] "configured" in
  let revision = revision_of_save !saved in
  Alcotest.(check bool) "a legacy browser cannot approve unseen details" true
    (status (decide id nonce revision) = Some (`Int 400));
  Alcotest.check json "request remains claimed" (`String "claimed")
    (G7b_py.item (Option.get (Db.status store id)) "state");
  Alcotest.(check bool) "detailed confirmation can decide the same claim" true
    (List.mem (status (decide ~reviewed:true id nonce revision)) [ Some (`Int 200); Some (`Int 202) ]);
  let id, nonce = claimed ~details:[ ("cwd", `String "/w"); ("title", `String "Équipe réseau") ] "titled" in
  let revision = revision_of_save !saved in
  Alcotest.(check bool) "old detailed approval omits title" true
    (status (decide ~reviewed:true id nonce revision) = Some (`Int 400));
  Alcotest.(check bool) "wrong title refused" true
    (status (decide ~reviewed:true ~title:"Other" id nonce revision) = Some (`Int 400));
  Alcotest.(check bool) "matching title accepted" true
    (List.mem (status (decide ~reviewed:true ~title:"Équipe réseau" id nonce revision)) [ Some (`Int 200); Some (`Int 202) ]);
  let id, nonce = claimed ~details:[ ("folder", `String "Planning") ] "placed" in
  let revision = revision_of_save !saved in
  Alcotest.(check bool) "detailed approval that never showed the folder is refused" true
    (status (decide ~reviewed:true id nonce revision) = Some (`Int 400));
  Alcotest.(check bool) "another folder refused" true
    (status (decide ~reviewed:true ~folder:"Other" id nonce revision) = Some (`Int 400));
  Alcotest.check json "request remains claimed after a folder mismatch" (`String "claimed")
    (G7b_py.item (Option.get (Db.status store id)) "state");
  Alcotest.(check bool) "matching folder accepted" true
    (List.mem (status (decide ~reviewed:true ~folder:"Planning" id nonce revision)) [ Some (`Int 200); Some (`Int 202) ]);
  (* once the server stops, no approval is written (its execution would wait for the next start): 503, the request
     still claimed *)
  Front_session_actions.stop t;
  let id, nonce = claimed "stopping" in
  let reply = decide id nonce (revision_of_save !saved) in
  Alcotest.(check bool) "unavailable" true (status reply = Some (`Int 503));
  Alcotest.check json "still claimed" (`String "claimed") (G7b_py.item (Option.get (Db.status store id)) "state");
  Db.close store



(* ---- the refusals of a decision: the 409 names the conflict ---- *)

let decision_refusals () =
  let dir = scratch () in
  Fun.protect ~finally:(fun () -> remove dir) @@ fun () ->
  Eio_main.run @@ fun env ->
  Eio.Switch.run @@ fun sw ->
  let conf_dir = Lifecycle_stores.conf_dir dir in
  let clock = ref 1_700_000_000.25 in
  let store =
    match Db.open_store ~clock:(fun () -> !clock) ~retain_terminal:(fun _ -> false) (Db.file conf_dir) with
    | Ok s -> s
    | Error _ -> Alcotest.fail "open"
  in
  let t =
    Front_session_actions.create_on_host ~sw ~sleep:(Eio.Time.sleep (Eio.Stdenv.clock env)) ~host:(module Host)
      ~conf_dir ~store ~pending:(fun h ->
        let module H = (val h : G7b_host.HOST) in
        (module Saving_options (H) : Front_session_actions.PENDING))
  in
  let source = `Assoc [ ("agent", `String "codex"); ("created", `Float 1.); ("cwd", `String "/w"); ("id", `String "a1") ] in
  let request () =
    match
      Db.create store ~source
        (`Assoc [ ("action", `String "restart") ])
        ~enabled_agent:(fun p -> p = "codex") ~resumable:(fun a -> a = "codex") ()
    with
    | Ok row -> (match G7b_py.item row "id" with `String i -> i | _ -> "")
    | Error m -> Alcotest.fail m
  in
  let claim id c = (Option.get (Result.get_ok (Db.claim store id ~tab_nonce:(tab c) ~claim_nonce:None))).claim_nonce in
  let decide ?(approve = false) id nonce =
    let target = "/api/session-actions/" ^ id ^ "/decision" in
    let body = Yojson.Safe.to_string (`Assoc [ ("approve", `Bool approve); ("claim_nonce", `String nonce) ]) in
    let r = { G7b_action_routes.meth = "POST"; query = []; headers = [ ("Host", "h") ]; body; match_info = [ ("request_id", id) ] } in
    G7b_body.reply_json (Front_session_actions.decision t (owner_proof target) r)
  in
  let field name = function `Assoc l -> List.assoc_opt name l | _ -> None in
  let check label status code reply =
    Alcotest.(check (option json)) (label ^ ": status") (Some (`Int status)) (field "status" reply);
    let body = Option.value (field "body" reply) ~default:`Null in
    Alcotest.(check (option json)) (label ^ ": code") (Some (`String code)) (field "error" body);
    Alcotest.(check bool) (label ^ ": a message for people") true
      (match field "message" body with Some (`String m) -> m <> "" | _ -> false)
  in
  let nonce = String.make 24 'x' in
  check "missing" 404 "request-missing" (decide "no-such-request" nonce);
  (* never claimed: no lease is held *)
  check "claimed by nobody" 409 "lease-lost" (decide (request ()) nonce);
  (* another page holds the claim: this nonce differs *)
  let held = request () in
  ignore (claim held 'a');
  check "claimed elsewhere" 409 "lease-lost" (decide held nonce);
  (* the lease lapsed *)
  let lapsed = request () in
  let lapsed_nonce = claim lapsed 'b' in
  clock := !clock +. 46.;
  check "lease expired" 409 "lease-lost" (decide lapsed lapsed_nonce);
  (* a rejection is recorded, then the same lease approves: it conflicts with the recorded decision *)
  let decided = request () in
  let decided_nonce = claim decided 'c' in
  Alcotest.(check (option json)) "rejected" (Some (`Int 200)) (field "status" (decide decided decided_nonce));
  check "conflicting decision" 409 "decision-conflict" (decide ~approve:true decided decided_nonce);
  check "decided by another lease" 409 "decision-conflict" (decide decided nonce);
  Db.close store

let () =
  Alcotest.run "session_actions"
    [
      ( "store",
        [
          Alcotest.test_case "against the state machine" `Quick against_the_machine;
          Alcotest.test_case "terminal budget" `Quick terminal_budget;
          Alcotest.test_case "terminal result survives an inaccessible fence store" `Quick
            terminal_result_is_retained_when_fence_storage_is_inaccessible;
          Alcotest.test_case "custody and reopening" `Quick custody;
          Alcotest.test_case "a single owner" `Quick single_owner;
          Alcotest.test_case "held before the set-aside" `Quick held_before_set_aside;
          Alcotest.test_case "the owner lock's custody" `Quick lock_custody;
        ] );
      ( "tasks",
        [
          Alcotest.test_case "configure an approved launch" `Quick configured_launch;
          Alcotest.test_case "run once, on doubles" `Quick tasks;
          Alcotest.test_case "place an approved launch in a session-list folder" `Quick placed_launch;
          Alcotest.test_case "stop cancels the execution in flight" `Quick stop_cancels;
          Alcotest.test_case "a start on an unreadable store fails" `Quick start_unreadable;
        ] );
      ("fences", [ Alcotest.test_case "recovery, on a scripted host" `Quick fences ]);
      ( "decision",
        [
          Alcotest.test_case "one reading of the launch options" `Quick one_options_reading;
          Alcotest.test_case "replays one approved launch" `Quick decision_replays_one_approved_launch;
          Alcotest.test_case "a refusal names its conflict" `Quick decision_refusals;
        ] );
      ("startup",
       [ Alcotest.test_case "recovers approved work" `Quick startup_recovers_approved_work;
         Alcotest.test_case "operator restart states survive reopen" `Quick operator_restart_states ]);
    ]
